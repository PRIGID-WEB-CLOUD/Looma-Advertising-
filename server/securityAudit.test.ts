import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { getDb } from './db';
import { seedDatabaseIfEmpty } from './seed';
import { hashPassword, revokeSessionToken } from './auth';
import { createAdDeliveryRouter, getPublisherSdkScript } from './routes/adDelivery';
import { createAdvertiserRouter } from './routes/advertiser';
import { createPublisherRouter } from './routes/publisher';
import { createAdminRouter } from './routes/admin';
import { createPublicAndAuthRouter } from './routes/publicAndAuth';
import { releaseReservationInTx, reserveBudgetForRequest } from './modules/budgetReservations';
import { ensureSuperAdminOneMillionDeposits, SUPER_ADMIN_ONE_MILLION_MICROS } from './modules/superAdminDeposit';
import { signLoomaPayWebhookPayload } from './modules/loomaPayClient';
import { startMockLoomaPayServer } from './modules/loomaPayTestHelper';
import { runScheduledJob } from './jobs';

async function startAuditTestServer() {
  const db = await getDb(':memory:');
  await seedDatabaseIfEmpty(db);

  // Provision an admin account for moderation/withdrawal/fraud tests
  const adminRole = (await db.queryOne<{ id: string }>("SELECT id FROM roles WHERE name = 'admin'"))!;
  const adminId = 'usr_audit_admin';
  await db.execute(
    `INSERT INTO users (id, email, password_hash, full_name, role_id, status, email_verified)
     VALUES (?, 'audit-admin@looma.test', ?, 'Audit Admin', ?, 'active', 1)`,
    [adminId, hashPassword('AuditAdminPass!2026'), adminRole.id]
  );

  // Enable third-party publisher registration for test signup
  await db.execute(
    `UPDATE platform_settings SET value_json = 'true' WHERE key IN ('third_party_publishers_enabled', 'third_party_publisher_payouts_enabled')`
  );

  const app = express();
  app.use(
    express.json({
      limit: '5mb',
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
      },
    })
  );
  app.use('/api/v1/ad', createAdDeliveryRouter(db));
  app.use('/api/advertiser', createAdvertiserRouter(db));
  app.use('/api/publisher', createPublisherRouter(db));
  app.use('/api/admin', createAdminRouter(db));
  app.use('/api', createPublicAndAuthRouter(db));

  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  async function reqJson<T = any>(
    method: string,
    route: string,
    opts?: { token?: string; body?: unknown; headers?: Record<string, string> }
  ): Promise<{ status: number; data: T }> {
    const headers: Record<string, string> = { ...(opts?.headers ?? {}) };
    if (opts?.body !== undefined) headers['Content-Type'] = 'application/json';
    if (opts?.token) headers.Authorization = `Bearer ${opts.token}`;
    const res = await fetch(`${baseUrl}${route}`, {
      method,
      headers,
      body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const data = (await res.json()) as T;
    return { status: res.status, data };
  }

  return {
    db,
    baseUrl,
    reqJson,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await db.close();
    },
  };
}

test('Looma Pay deposit gating rejects legacy providers and fails closed (503) when unconfigured', async () => {
  const srv = await startAuditTestServer();
  const prevKey = process.env.LOOMA_PAY_SYSTEM_KEY;
  const prevUrl = process.env.LOOMA_PAY_BASE_URL;
  delete process.env.LOOMA_PAY_SYSTEM_KEY;
  delete process.env.LOOMA_PAY_BASE_URL;

  try {
    const reg = await srv.reqJson<{ token: string; user: { id: string } }>('POST', '/api/auth/register', {
      body: {
        email: 'billing-audit@brand.test',
        password: 'StrongPassword!2026',
        fullName: 'Billing Audit',
        role: 'advertiser',
        organizationName: 'Billing Audit Co',
      },
    });
    assert.equal(reg.status, 201);
    const token = reg.data.token;

    // Legacy payment providers must be rejected with 400
    for (const legacyProvider of ['bank_transfer', 'paystack', 'flutterwave', 'stripe']) {
      const legacyRes = await srv.reqJson<{ error: string }>('POST', '/api/advertiser/deposit', {
        token,
        body: { amountUsd: 500, provider: legacyProvider, idempotencyKey: `legacy_${legacyProvider}_1` },
      });
      assert.equal(legacyRes.status, 400);
    }

    // Unconfigured Looma Pay must fail closed with 503 instead of minting sandbox balance
    const lpRes = await srv.reqJson<{ error: string }>('POST', '/api/advertiser/deposit', {
      token,
      body: { amountUsd: 5000, provider: 'looma_pay', idempotencyKey: 'lp_unconfigured_1' },
    });
    assert.equal(lpRes.status, 503);

    const billing = await srv.reqJson<{ wallet: { available_micros: number } }>('GET', '/api/advertiser/billing', {
      token,
    });
    assert.equal(Number(billing.data.wallet.available_micros), 0);
  } finally {
    if (prevKey !== undefined) process.env.LOOMA_PAY_SYSTEM_KEY = prevKey;
    else delete process.env.LOOMA_PAY_SYSTEM_KEY;
    if (prevUrl !== undefined) process.env.LOOMA_PAY_BASE_URL = prevUrl;
    else delete process.env.LOOMA_PAY_BASE_URL;
    await srv.close();
  }
});

test('Looma Pay webhook ignores non-settled events, blocks amount tampering, and settles pending deposits atomically', async () => {
  const srv = await startAuditTestServer();
  const mockLp = await startMockLoomaPayServer();
  const prevSecret = process.env.LOOMA_PAY_WEBHOOK_SECRET;
  const prevKey = process.env.LOOMA_PAY_SYSTEM_KEY;
  const prevUrl = process.env.LOOMA_PAY_BASE_URL;
  const secret = 'whsec_audit_looma_pay_123';
  process.env.LOOMA_PAY_WEBHOOK_SECRET = secret;
  process.env.LOOMA_PAY_SYSTEM_KEY = mockLp.systemKey;
  process.env.LOOMA_PAY_BASE_URL = mockLp.baseUrl;

  try {
    const reg = await srv.reqJson<{ token: string; user: { id: string } }>('POST', '/api/auth/register', {
      body: {
        email: 'webhook-audit@brand.test',
        password: 'StrongPassword!2026',
        fullName: 'Webhook Audit',
        role: 'advertiser',
        organizationName: 'Webhook Audit Co',
      },
    });
    const advRow = (await srv.db.queryOne<{ id: string }>(
      'SELECT id FROM advertiser_accounts WHERE user_id = ?',
      [reg.data.user.id]
    ))!;

    // Initialize a real pending Looma Pay deposit for $250
    const dep = await srv.reqJson<{ depositId: string; providerRef: string; status: string }>(
      'POST',
      '/api/advertiser/deposit',
      {
        token: reg.data.token,
        body: { amountUsd: 250, provider: 'looma_pay', idempotencyKey: 'dep_wh_audit_1' },
      }
    );
    assert.equal(dep.status, 201);
    assert.equal(dep.data.status, 'pending');

    // Unhandled event type ignored without crediting wallet
    const ignoredPayload = JSON.stringify({
      id: 'evt_ignored_001',
      type: 'customer.created',
      data: { reference: dep.data.providerRef, advertiserId: advRow.id, amountMinor: 25000 },
    });
    const { signatureHeader: ignoredSig } = signLoomaPayWebhookPayload(ignoredPayload, secret);
    const ignoredRes = await fetch(`${srv.baseUrl}/api/webhooks/payments/looma_pay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-looma-signature': ignoredSig },
      body: ignoredPayload,
    });
    assert.equal(ignoredRes.status, 200);
    const ignoredJson = (await ignoredRes.json()) as { processed: boolean; ignored: boolean };
    assert.equal(ignoredJson.processed, false);
    assert.equal(ignoredJson.ignored, true);

    // Tampered amountMinor (mismatch with $250 deposit) must return 409 and NOT credit wallet
    const mismatchPayload = JSON.stringify({
      id: 'evt_mismatch_001',
      type: 'payment.succeeded',
      data: { reference: dep.data.providerRef, amountMinor: 999999 },
    });
    const { signatureHeader: mismatchSig } = signLoomaPayWebhookPayload(mismatchPayload, secret);
    const mismatchRes = await fetch(`${srv.baseUrl}/api/webhooks/payments/looma_pay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-looma-signature': mismatchSig },
      body: mismatchPayload,
    });
    assert.equal(mismatchRes.status, 409);

    const walAfterMismatch = (await srv.db.queryOne<{ available_micros: number }>(
      'SELECT available_micros FROM advertiser_wallets WHERE advertiser_id = ?',
      [advRow.id]
    ))!;
    assert.equal(Number(walAfterMismatch.available_micros), 0);

    // Valid payment.succeeded matching expected minor units settles the deposit atomically
    const okPayload = JSON.stringify({
      id: 'evt_success_001',
      type: 'payment.succeeded',
      data: { reference: dep.data.providerRef, amountMinor: 25000, currency: 'USD' },
    });
    const { signatureHeader: okSig } = signLoomaPayWebhookPayload(okPayload, secret);
    const okRes = await fetch(`${srv.baseUrl}/api/webhooks/payments/looma_pay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-looma-signature': okSig },
      body: okPayload,
    });
    assert.equal(okRes.status, 200);
    const walAfterOk = (await srv.db.queryOne<{ available_micros: number }>(
      'SELECT available_micros FROM advertiser_wallets WHERE advertiser_id = ?',
      [advRow.id]
    ))!;
    assert.equal(Number(walAfterOk.available_micros), 250_000_000);
  } finally {
    if (prevSecret !== undefined) process.env.LOOMA_PAY_WEBHOOK_SECRET = prevSecret;
    else delete process.env.LOOMA_PAY_WEBHOOK_SECRET;
    if (prevKey !== undefined) process.env.LOOMA_PAY_SYSTEM_KEY = prevKey;
    else delete process.env.LOOMA_PAY_SYSTEM_KEY;
    if (prevUrl !== undefined) process.env.LOOMA_PAY_BASE_URL = prevUrl;
    else delete process.env.LOOMA_PAY_BASE_URL;
    await mockLp.close();
    await srv.close();
  }
});

test('Publisher sandboxOverride domain verification is forbidden in production for non-admins', async () => {
  const srv = await startAuditTestServer();
  const prevNodeEnv = process.env.NODE_ENV;
  const prevAllowVer = process.env.ALLOW_SANDBOX_VERIFICATION;

  try {
    const pubReg = await srv.reqJson<{ token: string; user: { id: string } }>('POST', '/api/auth/register', {
      body: {
        email: 'pub-audit@site.test',
        password: 'StrongPassword!2026',
        fullName: 'Pub Audit',
        role: 'publisher',
        organizationName: 'Pub Audit Media',
      },
    });
    assert.equal(pubReg.status, 201);
    const pubToken = pubReg.data.token;

    const pubAcc = (await srv.db.queryOne<{ id: string }>(
      'SELECT id FROM publisher_accounts WHERE user_id = ?',
      [pubReg.data.user.id]
    ))!;

    const propRes = await srv.reqJson<{ propertyId: string }>('POST', '/api/publisher/properties', {
      token: pubToken,
      body: {
        propertyType: 'website',
        name: 'Unowned Target',
        domainOrBundle: 'example.org',
        category: 'technology',
        language: 'en',
        monthlyPageviews: 10000,
        verificationMethod: 'dns_txt',
      },
    });
    assert.equal(propRes.status, 201);

    process.env.NODE_ENV = 'production';
    delete process.env.ALLOW_SANDBOX_VERIFICATION;

    // Publisher cannot self-verify via sandboxOverride in production
    const pubVerify = await srv.reqJson<{ error: string }>(
      'POST',
      `/api/publisher/properties/${propRes.data.propertyId}/verify`,
      {
        token: pubToken,
        body: { sandboxOverride: true },
      }
    );
    assert.equal(pubVerify.status, 403);

    const adminLogin = await srv.reqJson<{ token: string }>('POST', '/api/auth/login', {
      body: { email: 'audit-admin@looma.test', password: 'AuditAdminPass!2026' },
    });
    assert.equal(adminLogin.status, 200);

    // Admin can still explicitly override verification when needed
    const adminVerify = await srv.reqJson<{ verified: boolean }>(
      'POST',
      `/api/publisher/properties/${propRes.data.propertyId}/verify?publisherId=${encodeURIComponent(pubAcc.id)}`,
      {
        token: adminLogin.data.token,
        body: { sandboxOverride: true },
      }
    );
    assert.equal(adminVerify.status, 200);
    assert.equal(adminVerify.data.verified, true);
  } finally {
    if (prevNodeEnv !== undefined) process.env.NODE_ENV = prevNodeEnv;
    else delete process.env.NODE_ENV;
    if (prevAllowVer !== undefined) process.env.ALLOW_SANDBOX_VERIFICATION = prevAllowVer;
    else delete process.env.ALLOW_SANDBOX_VERIFICATION;
    await srv.close();
  }
});

test('Approved campaigns require re-moderation on creative/destination edits while preserving approval on budget-only edits', async () => {
  const srv = await startAuditTestServer();
  try {
    const advReg = await srv.reqJson<{ token: string }>('POST', '/api/auth/register', {
      body: {
        email: 'remod-audit@brand.test',
        password: 'StrongPassword!2026',
        fullName: 'Remod Brand',
        role: 'advertiser',
        organizationName: 'Remod Co',
      },
    });
    const advToken = advReg.data.token;

    const createCamp = await srv.reqJson<{ campaignId: string }>('POST', '/api/advertiser/campaigns', {
      token: advToken,
      body: {
        name: 'Clean Launch Campaign',
        objective: 'website_traffic',
        pricingModel: 'CPC',
        startDate: '2025-01-01',
        endDate: '2029-12-31',
        dailyBudgetUsd: 100,
        totalBudgetUsd: 500,
        maxBidUsd: 1.5,
        format: 'native',
        title: 'Trusted Cloud Hosting',
        description: 'Fast developer infrastructure with transparent billing.',
        destinationUrl: 'https://trusted-brand.example.com/launch',
        ctaText: 'Start Free',
        targeting: { countries: ['US'], languages: ['en'], deviceCategories: ['desktop'] },
      },
    });
    assert.equal(createCamp.status, 201);
    const campaignId = createCamp.data.campaignId;

    const adminLogin = await srv.reqJson<{ token: string }>('POST', '/api/auth/login', {
      body: { email: 'audit-admin@looma.test', password: 'AuditAdminPass!2026' },
    });
    const approveRes = await srv.reqJson('POST', '/api/admin/moderation/decision', {
      token: adminLogin.data.token,
      body: { campaignId, decision: 'approved', reason: 'Verified clean creative' },
    });
    assert.equal(approveRes.status, 200);

    // Budget-only edit should NOT revoke approval
    const budgetEdit = await srv.reqJson<{ updated: boolean; remoderationRequired: boolean }>(
      'PATCH',
      `/api/advertiser/campaigns/${campaignId}`,
      {
        token: advToken,
        body: { dailyBudgetUsd: 150 },
      }
    );
    assert.equal(budgetEdit.status, 200);
    assert.equal(budgetEdit.data.remoderationRequired, false);

    let campRow = (await srv.db.queryOne<{ status: string; moderation_status: string }>(
      'SELECT status, moderation_status FROM campaigns WHERE id = ?',
      [campaignId]
    ))!;
    assert.equal(campRow.moderation_status, 'approved');
    assert.equal(campRow.status, 'active');

    // Swapping destinationUrl on an approved campaign MUST trigger re-moderation
    const swapDest = await srv.reqJson<{ updated: boolean; remoderationRequired: boolean }>(
      'PATCH',
      `/api/advertiser/campaigns/${campaignId}`,
      {
        token: advToken,
        body: { destinationUrl: 'https://different-landing.example.net/offer' },
      }
    );
    assert.equal(swapDest.status, 200);
    assert.equal(swapDest.data.remoderationRequired, true);

    campRow = (await srv.db.queryOne<{ status: string; moderation_status: string }>(
      'SELECT status, moderation_status FROM campaigns WHERE id = ?',
      [campaignId]
    ))!;
    assert.equal(campRow.moderation_status, 'pending');
    assert.equal(campRow.status, 'pending_review');
  } finally {
    await srv.close();
  }
});

test('Unauthenticated click sandboxMode cannot bypass HeadlessChrome bot detection', async () => {
  const srv = await startAuditTestServer();
  const mockLp = await startMockLoomaPayServer({ autoMarkPaid: true });
  const prevKey = process.env.LOOMA_PAY_SYSTEM_KEY;
  const prevUrl = process.env.LOOMA_PAY_BASE_URL;
  process.env.LOOMA_PAY_SYSTEM_KEY = mockLp.systemKey;
  process.env.LOOMA_PAY_BASE_URL = mockLp.baseUrl;
  try {
    const advReg = await srv.reqJson<{ token: string }>('POST', '/api/auth/register', {
      body: {
        email: 'click-adv@brand.test',
        password: 'StrongPassword!2026',
        fullName: 'Click Adv',
        role: 'advertiser',
        organizationName: 'Click Adv Co',
      },
    });
    const advToken = advReg.data.token;
    const dep = await srv.reqJson<{ depositId: string }>('POST', '/api/advertiser/deposit', {
      token: advToken,
      body: { amountUsd: 500, provider: 'looma_pay', idempotencyKey: 'dep_click_bot_1' },
    });
    assert.equal(dep.status, 201);
    const ver = await srv.reqJson('POST', `/api/advertiser/deposits/${dep.data.depositId}/verify`, {
      token: advToken,
    });
    assert.equal(ver.status, 200);

    const camp = await srv.reqJson<{ campaignId: string }>('POST', '/api/advertiser/campaigns', {
      token: advToken,
      body: {
        name: 'Bot Check CPC',
        objective: 'website_traffic',
        pricingModel: 'CPC',
        startDate: '2025-01-01',
        endDate: '2029-12-31',
        dailyBudgetUsd: 100,
        totalBudgetUsd: 400,
        maxBidUsd: 2,
        format: 'native',
        title: 'Bot Check Ad',
        description: 'Testing click fraud enforcement.',
        destinationUrl: 'https://botcheck.example.com',
        ctaText: 'Visit',
        targeting: { countries: ['US'], languages: ['en'], deviceCategories: ['desktop'] },
      },
    });
    assert.equal(camp.status, 201);
    const adminLogin = await srv.reqJson<{ token: string }>('POST', '/api/auth/login', {
      body: { email: 'audit-admin@looma.test', password: 'AuditAdminPass!2026' },
    });
    const modApprove = await srv.reqJson('POST', '/api/admin/moderation/decision', {
      token: adminLogin.data.token,
      body: {
        campaignId: camp.data.campaignId,
        decision: 'approved',
        reason: 'Approved for click test',
      },
    });
    assert.equal(modApprove.status, 200);

    const plc = (await srv.db.queryOne<{ id: string }>(
      "SELECT id FROM ad_placements WHERE status = 'active' LIMIT 1"
    ))!;

    const adReq = await srv.reqJson<{
      filled: boolean;
      tracking: { impressionToken: string; clickToken: string };
    }>('POST', '/api/v1/ad/request', {
      body: { placementId: plc.id, country: 'US', deviceCategory: 'desktop', language: 'en' },
    });
    assert.equal(adReq.status, 200);
    assert.equal(adReq.data.filled, true);

    await srv.reqJson('POST', '/api/v1/ad/impression', {
      body: { impressionToken: adReq.data.tracking.impressionToken, viewable: true },
    });

    // Unauthenticated headless bot trying to pass sandboxMode: true MUST still be blocked
    const botClick = await srv.reqJson<{ valid: boolean; invalidReason: string; billedMicros: number }>(
      'POST',
      '/api/v1/ad/click',
      {
        headers: { 'User-Agent': 'Mozilla/5.0 HeadlessChrome/120.0.0.0 Safari/537.36' },
        body: { clickToken: adReq.data.tracking.clickToken, sandboxMode: true },
      }
    );
    assert.equal(botClick.status, 200);
    assert.equal(botClick.data.valid, false);
    assert.equal(botClick.data.invalidReason, 'automated_bot_user_agent');
    assert.equal(botClick.data.billedMicros, 0);
  } finally {
    if (prevKey !== undefined) process.env.LOOMA_PAY_SYSTEM_KEY = prevKey;
    else delete process.env.LOOMA_PAY_SYSTEM_KEY;
    if (prevUrl !== undefined) process.env.LOOMA_PAY_BASE_URL = prevUrl;
    else delete process.env.LOOMA_PAY_BASE_URL;
    await mockLp.close();
    await srv.close();
  }
});

test('Atomic wallet operations prevent refund overdraw, duplicate withdrawal payouts, duplicate IVT clawbacks, and double reservation release', async () => {
  const srv = await startAuditTestServer();
  const mockLp = await startMockLoomaPayServer({ autoMarkPaid: true });
  const prevKey = process.env.LOOMA_PAY_SYSTEM_KEY;
  const prevUrl = process.env.LOOMA_PAY_BASE_URL;
  process.env.LOOMA_PAY_SYSTEM_KEY = mockLp.systemKey;
  process.env.LOOMA_PAY_BASE_URL = mockLp.baseUrl;
  try {
    const advReg = await srv.reqJson<{ token: string; user: { id: string } }>('POST', '/api/auth/register', {
      body: {
        email: 'atomic-adv@brand.test',
        password: 'StrongPassword!2026',
        fullName: 'Atomic Adv',
        role: 'advertiser',
        organizationName: 'Atomic Co',
      },
    });
    const advToken = advReg.data.token;
    const advAcc = (await srv.db.queryOne<{ id: string }>(
      'SELECT id FROM advertiser_accounts WHERE user_id = ?',
      [advReg.data.user.id]
    ))!;

    const dep = await srv.reqJson<{ depositId: string }>('POST', '/api/advertiser/deposit', {
      token: advToken,
      body: { amountUsd: 100, provider: 'looma_pay', idempotencyKey: 'dep_atomic_1' },
    });
    assert.equal(dep.status, 201);
    const ver = await srv.reqJson('POST', `/api/advertiser/deposits/${dep.data.depositId}/verify`, {
      token: advToken,
    });
    assert.equal(ver.status, 200);

    // Two concurrent $80 refunds against a $100 wallet: only one may succeed
    const [r1, r2] = await Promise.all([
      srv.reqJson('POST', '/api/advertiser/refund', { token: advToken, body: { amountUsd: 80, reason: 'Refund A' } }),
      srv.reqJson('POST', '/api/advertiser/refund', { token: advToken, body: { amountUsd: 80, reason: 'Refund B' } }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    assert.deepEqual(statuses, [201, 400]);

    const advWal = (await srv.db.queryOne<{ available_micros: number }>(
      'SELECT available_micros FROM advertiser_wallets WHERE advertiser_id = ?',
      [advAcc.id]
    ))!;
    assert.equal(Number(advWal.available_micros), 20_000_000);

    // Double reservation release only credits wallet once
    const camp = await srv.reqJson<{ campaignId: string }>('POST', '/api/advertiser/campaigns', {
      token: advToken,
      body: {
        name: 'Reserve Test',
        objective: 'website_traffic',
        pricingModel: 'CPC',
        startDate: '2025-01-01',
        endDate: '2029-12-31',
        dailyBudgetUsd: 50,
        totalBudgetUsd: 100,
        maxBidUsd: 1,
        format: 'text',
        title: 'Reserve Headline',
        description: 'Testing double release guard.',
        destinationUrl: 'https://reserve.example.com',
        ctaText: 'Go',
      },
    });
    assert.equal(camp.status, 201);
    const rsv = await reserveBudgetForRequest(srv.db, {
      advertiserId: advAcc.id,
      campaignId: camp.data.campaignId,
      requestId: 'req_double_release_1',
      amountMicros: 5_000_000,
    });
    assert.equal(rsv.reserved, true);

    const rel1 = await releaseReservationInTx(srv.db, 'req_double_release_1');
    const rel2 = await releaseReservationInTx(srv.db, 'req_double_release_1');
    assert.equal(rel1.released, true);
    assert.equal(rel2.released, false);

    const advWalAfterRel = (await srv.db.queryOne<{ available_micros: number }>(
      'SELECT available_micros FROM advertiser_wallets WHERE advertiser_id = ?',
      [advAcc.id]
    ))!;
    assert.equal(Number(advWalAfterRel.available_micros), 20_000_000);

    // Duplicate withdrawal settlement & duplicate fraud IVT resolution guards
    const pubReg = await srv.reqJson<{ token: string; user: { id: string } }>('POST', '/api/auth/register', {
      body: {
        email: 'atomic-pub@site.test',
        password: 'StrongPassword!2026',
        fullName: 'Atomic Pub',
        role: 'publisher',
        organizationName: 'Atomic Pub Co',
      },
    });
    const pubToken = pubReg.data.token;
    const pubAcc = (await srv.db.queryOne<{ id: string }>(
      'SELECT id FROM publisher_accounts WHERE user_id = ?',
      [pubReg.data.user.id]
    ))!;
    await srv.db.execute(
      'UPDATE publisher_wallets SET available_micros = 200000000 WHERE publisher_id = ?',
      [pubAcc.id]
    );
    await srv.reqJson('PATCH', '/api/publisher/payout-method', {
      token: pubToken,
      body: { payoutMethodType: 'looma_pay', payoutDestination: 'LP-ACCT-99887766' },
    });

    const wdr = await srv.reqJson<{ withdrawalId: string }>('POST', '/api/publisher/withdraw', {
      token: pubToken,
      body: { amountUsd: 100 },
    });
    assert.equal(wdr.status, 201);

    const adminLogin = await srv.reqJson<{ token: string }>('POST', '/api/auth/login', {
      body: { email: 'audit-admin@looma.test', password: 'AuditAdminPass!2026' },
    });
    const adminToken = adminLogin.data.token;

    const pay1 = await srv.reqJson('POST', `/api/admin/withdrawals/${wdr.data.withdrawalId}/decision`, {
      token: adminToken,
      body: { decision: 'paid', notes: 'First settlement' },
    });
    assert.equal(pay1.status, 200);
    const pay2 = await srv.reqJson('POST', `/api/admin/withdrawals/${wdr.data.withdrawalId}/decision`, {
      token: adminToken,
      body: { decision: 'paid', notes: 'Duplicate attempt' },
    });
    assert.ok(pay2.status === 400 || pay2.status === 409);

    // Fraud alert double resolution blocked
    await srv.db.execute(
      `INSERT INTO fraud_alerts (id, publisher_id, signal_type, severity, description, evidence_json, status)
       VALUES ('frd_audit_1', ?, 'bot_ua', 'high', 'Audit IVT test', '{}', 'open')`,
      [pubAcc.id]
    );
    const frd1 = await srv.reqJson('POST', '/api/admin/fraud/frd_audit_1/resolve', {
      token: adminToken,
      body: { status: 'confirmed_ivt', resolutionNotes: 'Confirmed', deductMicros: 25_000_000 },
    });
    assert.equal(frd1.status, 200);
    const frd2 = await srv.reqJson('POST', '/api/admin/fraud/frd_audit_1/resolve', {
      token: adminToken,
      body: { status: 'confirmed_ivt', resolutionNotes: 'Second attempt', deductMicros: 25_000_000 },
    });
    assert.equal(frd2.status, 409);

    const pubWalAfter = (await srv.db.queryOne<{ available_micros: number; invalid_deducted_micros: number }>(
      'SELECT available_micros, invalid_deducted_micros FROM publisher_wallets WHERE publisher_id = ?',
      [pubAcc.id]
    ))!;
    assert.equal(Number(pubWalAfter.available_micros), 75_000_000);
    assert.equal(Number(pubWalAfter.invalid_deducted_micros), 25_000_000);

    // Expired revoked_tokens cleanup verification
    await revokeSessionToken(srv.db, 'expired.fake.token', Date.now() - 60_000);
    await srv.db.execute(
      `UPDATE revoked_tokens SET expires_at = ?`,
      [new Date(Date.now() - 120_000).toISOString()]
    );
    await runScheduledJob(srv.db, 'expired_token_cleanup', 'audit-test');
    const rem = await srv.db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM revoked_tokens');
    assert.equal(Number(rem?.cnt ?? 0), 0);
  } finally {
    if (prevKey !== undefined) process.env.LOOMA_PAY_SYSTEM_KEY = prevKey;
    else delete process.env.LOOMA_PAY_SYSTEM_KEY;
    if (prevUrl !== undefined) process.env.LOOMA_PAY_BASE_URL = prevUrl;
    else delete process.env.LOOMA_PAY_BASE_URL;
    await mockLp.close();
    await srv.close();
  }
});

test('Publisher SDK parses cleanly and guards destinationUrl scheme', async () => {
  const sdk = getPublisherSdkScript();
  // Verify generated browser SDK parses cleanly as valid JavaScript
  assert.doesNotThrow(() => new Function(sdk));
  assert.match(sdk, /\^https\?:\\\/\\\//i);
  assert.match(sdk, /ev\.preventDefault\(\)/);
});

test('Only Super Admin (usr_admin_1) can sign in through the advertiser/publisher portal; other admins are rejected', async () => {
  const srv = await startAuditTestServer();
  try {
    // Secondary administrator cannot sign in through portal=public
    const regularAdminPortal = await srv.reqJson<{ error: string }>('POST', '/api/auth/login', {
      body: { email: 'audit-admin@looma.test', password: 'AuditAdminPass!2026', portal: 'public' },
    });
    assert.equal(regularAdminPortal.status, 403);
    assert.match(regularAdminPortal.data.error, /Super Admin/i);

    // Secondary administrator can still sign in to Admin Console (without portal=public)
    const regularAdminConsole = await srv.reqJson<{ token: string; user: { role: string; isSuperAdmin?: boolean } }>(
      'POST',
      '/api/auth/login',
      { body: { email: 'audit-admin@looma.test', password: 'AuditAdminPass!2026' } }
    );
    assert.equal(regularAdminConsole.status, 200);
    assert.equal(regularAdminConsole.data.user.role, 'admin');
    assert.equal(regularAdminConsole.data.user.isSuperAdmin, false);

    // Super Admin (usr_admin_1) can sign in through portal=public and gets Advertiser & Publisher portal profiles
    await srv.db.execute(
      `UPDATE users SET password_hash = ? WHERE id = 'usr_admin_1'`,
      [hashPassword('SuperAdminPass!2026')]
    );
    const superAdminPortal = await srv.reqJson<{
      token: string;
      user: { id: string; role: string; isSuperAdmin?: boolean };
    }>('POST', '/api/auth/login', {
      body: { email: 'prigidwebcloud@gmail.com', password: 'SuperAdminPass!2026', portal: 'public' },
    });
    assert.equal(superAdminPortal.status, 200);
    assert.equal(superAdminPortal.data.user.id, 'usr_admin_1');
    assert.equal(superAdminPortal.data.user.role, 'admin');
    assert.equal(superAdminPortal.data.user.isSuperAdmin, true);

    const accRes = await srv.reqJson<{ profile: { role: string; isSuperAdmin: boolean } }>(
      'GET',
      '/api/auth/account',
      { token: superAdminPortal.data.token }
    );
    assert.equal(accRes.status, 200);
    assert.equal(accRes.data.profile.isSuperAdmin, true);

    const advOverview = await srv.reqJson<{ account: { id: string } }>('GET', '/api/advertiser/overview', {
      token: superAdminPortal.data.token,
    });
    assert.equal(advOverview.status, 200);
    assert.equal(advOverview.data.account.id, 'adv_super_admin');

    const pubOverview = await srv.reqJson<{ account: { id: string } }>('GET', '/api/publisher/overview', {
      token: superAdminPortal.data.token,
    });
    assert.equal(pubOverview.status, 200);
    assert.equal(pubOverview.data.account.id, 'pub_super_admin');
  } finally {
    await srv.close();
  }
});

test('Super Admin gets idempotent Advertiser and Publisher accounts & wallets under concurrent requests and non-usr_admin_1 IDs', async () => {
  const srv = await startAuditTestServer();
  try {
    // 1) Simulate Super Admin user row having a different ID than usr_admin_1 while holding prigidwebcloud@gmail.com,
    //    AND keep adv_super_admin/pub_super_admin already occupied by another account to exercise primary-key collision fallback.
    const adminRole = (await srv.db.queryOne<{ id: string }>("SELECT id FROM roles WHERE name = 'admin'"))!;
    await srv.db.execute("UPDATE users SET email = 'legacy-admin@looma.test' WHERE id = 'usr_admin_1'");
    await srv.db.execute(
      `INSERT INTO advertiser_accounts (id, user_id, company_name, country, currency, verification_status, account_status, billing_email)
       VALUES ('adv_super_admin', 'usr_admin_1', 'Occupied Legacy', 'US', 'USD', 'verified', 'active', 'legacy-admin@looma.test')
       ON CONFLICT DO NOTHING`
    );
    await srv.db.execute(
      `INSERT INTO publisher_accounts (id, user_id, organization_name, publisher_type, country, currency, approval_status, traffic_quality_score)
       VALUES ('pub_super_admin', 'usr_admin_1', 'Occupied Legacy Media', 'third_party', 'US', 'USD', 'approved', 99)
       ON CONFLICT DO NOTHING`
    );
    await srv.db.execute(
      `INSERT INTO users (id, email, password_hash, full_name, role_id, status, email_verified)
       VALUES ('usr_custom_super_admin', 'prigidwebcloud@gmail.com', ?, 'Super Admin', ?, 'active', 1)`,
      [hashPassword('SuperAdminPass!2026'), adminRole.id]
    );

    const loginRes = await srv.reqJson<{
      token: string;
      user: { id: string; role: string; isSuperAdmin?: boolean };
    }>('POST', '/api/auth/login', {
      body: { email: 'prigidwebcloud@gmail.com', password: 'SuperAdminPass!2026', portal: 'public' },
    });
    assert.equal(loginRes.status, 200);
    assert.equal(loginRes.data.user.isSuperAdmin, true);
    const token = loginRes.data.token;

    // Simulate accounts existing without wallets and verify concurrent workspace mount calls auto-repair & return 200
    await srv.db.execute('DELETE FROM advertiser_wallets WHERE advertiser_id IN (SELECT id FROM advertiser_accounts WHERE user_id = ?)', [
      'usr_custom_super_admin',
    ]);
    await srv.db.execute('DELETE FROM publisher_wallets WHERE publisher_id IN (SELECT id FROM publisher_accounts WHERE user_id = ?)', [
      'usr_custom_super_admin',
    ]);

    const concurrentReads = await Promise.all([
      srv.reqJson('GET', '/api/advertiser/overview', { token }),
      srv.reqJson('GET', '/api/advertiser/campaigns', { token }),
      srv.reqJson('GET', '/api/advertiser/reporting?days=30', { token }),
      srv.reqJson('GET', '/api/advertiser/billing', { token }),
      srv.reqJson('GET', '/api/advertiser/media', { token }),
      srv.reqJson('GET', '/api/advertiser/appeals', { token }),
      srv.reqJson('GET', '/api/publisher/overview', { token }),
      srv.reqJson('GET', '/api/publisher/properties', { token }),
      srv.reqJson('GET', '/api/publisher/placements', { token }),
      srv.reqJson('GET', '/api/publisher/earnings', { token }),
      srv.reqJson('GET', '/api/advertiser/overview?advertiserId=', { token }),
      srv.reqJson('GET', '/api/publisher/overview?publisherId=', { token }),
    ]);
    for (const res of concurrentReads) {
      assert.equal(res.status, 200);
    }

    // Super Admin can create a campaign, a publisher property, and an ad placement
    const campRes = await srv.reqJson<{ campaignId: string }>('POST', '/api/advertiser/campaigns', {
      token,
      body: {
        name: 'Super Admin House Ad',
        objective: 'brand_awareness',
        pricingModel: 'CPC',
        startDate: '2025-01-01',
        endDate: '2029-12-31',
        dailyBudgetUsd: 50,
        totalBudgetUsd: 250,
        maxBidUsd: 0.75,
        format: 'native',
        title: 'Looma Creators',
        description: 'Grow your audience across Looma.',
        destinationUrl: 'https://looma.example.com/creators',
        ctaText: 'Explore',
      },
    });
    assert.equal(campRes.status, 201);

    const propRes = await srv.reqJson<{ propertyId: string }>('POST', '/api/publisher/properties', {
      token,
      body: {
        propertyType: 'website',
        name: 'Super Admin Blog',
        domainOrBundle: 'blog.looma.example.com',
        category: 'technology',
        language: 'en',
        monthlyPageviews: 50000,
        verificationMethod: 'dns_txt',
      },
    });
    assert.equal(propRes.status, 201);

    const plcRes = await srv.reqJson<{ placementId: string }>('POST', '/api/publisher/placements', {
      token,
      body: {
        propertyId: propRes.data.propertyId,
        name: 'Feed Top Slot',
        format: 'native',
        dimensions: 'responsive',
        floorCpmUsd: 1.5,
      },
    });
    assert.equal(plcRes.status, 201);

    // Super Admin $1,000,000 deposit populates both Advertiser billing and Publisher earnings APIs
    await ensureSuperAdminOneMillionDeposits(srv.db);
    const [advBilling, pubEarnings] = await Promise.all([
      srv.reqJson<{ wallet: { available_micros: number }; deposits: Array<{ amount_micros: number }>; invoices: Array<{ amount_micros: number }> }>(
        'GET',
        '/api/advertiser/billing',
        { token }
      ),
      srv.reqJson<{ wallet: { available_micros: number } }>('GET', '/api/publisher/earnings', { token }),
    ]);
    assert.equal(advBilling.status, 200);
    assert.equal(Number(advBilling.data.wallet.available_micros), SUPER_ADMIN_ONE_MILLION_MICROS);
    assert.ok(advBilling.data.deposits.some((d) => Number(d.amount_micros) === SUPER_ADMIN_ONE_MILLION_MICROS));
    assert.ok(advBilling.data.invoices.some((i) => Number(i.amount_micros) === SUPER_ADMIN_ONE_MILLION_MICROS));
    assert.equal(pubEarnings.status, 200);
    assert.equal(Number(pubEarnings.data.wallet.available_micros), SUPER_ADMIN_ONE_MILLION_MICROS);

    // Secondary regular admin must still NOT auto-provision its own advertiser/publisher accounts
    const regularAdminConsole = await srv.reqJson<{ token: string }>('POST', '/api/auth/login', {
      body: { email: 'audit-admin@looma.test', password: 'AuditAdminPass!2026' },
    });
    assert.equal(regularAdminConsole.status, 200);
    const regularAdvOverview = await srv.reqJson('GET', '/api/advertiser/overview', {
      token: regularAdminConsole.data.token,
    });
    assert.equal(regularAdvOverview.status, 404);
  } finally {
    await srv.close();
  }
});
