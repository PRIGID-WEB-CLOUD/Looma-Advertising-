import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import express from 'express';
import cors from 'cors';
import { getDb } from './db';
import { seedDatabaseIfEmpty } from './seed';
import { createPublicAndAuthRouter } from './routes/publicAndAuth';
import { createAdvertiserRouter } from './routes/advertiser';
import { createAdminRouter } from './routes/admin';
import { createLoomaServeRouter } from './routes/loomaServe';
import { startMockLoomaPayServer } from './modules/loomaPayTestHelper';
import { hashPassword } from './auth';

async function startServeTestServer() {
  const db = await getDb(':memory:');
  await seedDatabaseIfEmpty(db);

  const adminPass = 'ServeAdminPass!2026';
  await db.execute(
    `INSERT INTO users (id, email, full_name, password_hash, role_id, status, email_verified)
     VALUES ('usr_serve_admin', 'serve-admin@looma.test', 'Serve Admin', ?, 'role_admin', 'active', 1)`,
    [hashPassword(adminPass)]
  );

  const app = express();
  app.use(express.json());
  app.use('/ads', cors({ origin: '*' }), createLoomaServeRouter(db));
  app.use('/api/advertiser', createAdvertiserRouter(db));
  app.use('/api/admin', createAdminRouter(db));
  app.use('/api', createPublicAndAuthRouter(db));

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  async function reqJson<T = Record<string, any>>(
    method: string,
    path: string,
    opts?: { body?: unknown; headers?: Record<string, string>; token?: string }
  ): Promise<{ status: number; data: T; headers: Headers }> {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(opts?.token ? { Authorization: `Bearer ${opts.token}` } : {}),
        ...(opts?.headers || {}),
      },
      body: opts?.body ? JSON.stringify(opts.body) : undefined,
    });
    const text = await res.text();
    let data: T;
    try {
      data = JSON.parse(text) as T;
    } catch {
      data = { raw: text } as unknown as T;
    }
    return { status: res.status, data, headers: res.headers };
  }

  return {
    db,
    baseUrl,
    reqJson,
    async close() {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      await db.close();
    },
  };
}

test('GET /ads/serve requires LOOMA_ADAPTER_KEY and serves active ads with absolute mediaUrl', async () => {
  const srv = await startServeTestServer();
  const prevKey = process.env.LOOMA_ADAPTER_KEY;
  process.env.LOOMA_ADAPTER_KEY = 'looma-secret-test-key-2026';

  try {
    const unauth = await srv.reqJson('GET', '/ads/serve');
    assert.equal(unauth.status, 401);

    const wrongKey = await srv.reqJson('GET', '/ads/serve', {
      headers: { 'x-looma-adapter-key': 'wrong-key' },
    });
    assert.equal(wrongKey.status, 401);

    const byHeader = await srv.reqJson<{
      filled: boolean;
      requestId: string;
      ad: { mediaUrl: string; sponsoredLabel: string; title: string };
      ads: unknown[];
      tracking: { impressionToken: string; clickToken: string };
    }>('GET', '/ads/serve?country=US&deviceCategory=mobile&category=business_finance', {
      headers: { 'x-looma-adapter-key': 'looma-secret-test-key-2026' },
    });
    assert.equal(byHeader.status, 200);
    assert.equal(byHeader.data.filled, true);
    assert.ok(byHeader.data.ad);
    assert.equal(byHeader.data.ad.sponsoredLabel, 'Sponsored');
    assert.match(byHeader.data.ad.mediaUrl, /^https?:\/\//);
    assert.ok(byHeader.data.tracking.impressionToken);
    assert.ok(byHeader.data.tracking.clickToken);

    const byBearer = await srv.reqJson<{ filled: boolean }>('GET', '/ads/serve?country=US&deviceCategory=mobile', {
      headers: { Authorization: 'Bearer looma-secret-test-key-2026' },
    });
    assert.equal(byBearer.status, 200);
    assert.equal(byBearer.data.filled, true);
  } finally {
    if (prevKey !== undefined) process.env.LOOMA_ADAPTER_KEY = prevKey;
    else delete process.env.LOOMA_ADAPTER_KEY;
    await srv.close();
  }
});

test('POST /ads/events tracks views/clicks, deduplicates, stops active campaign as finished when budget runs out', async () => {
  const srv = await startServeTestServer();
  const mockLp = await startMockLoomaPayServer({ autoMarkPaid: true });
  const prevKey = process.env.LOOMA_ADAPTER_KEY;
  const prevLpKey = process.env.LOOMA_PAY_SYSTEM_KEY;
  const prevLpUrl = process.env.LOOMA_PAY_BASE_URL;
  process.env.LOOMA_ADAPTER_KEY = 'looma-secret-events-2026';
  process.env.LOOMA_PAY_SYSTEM_KEY = mockLp.systemKey;
  process.env.LOOMA_PAY_BASE_URL = mockLp.baseUrl;

  try {
    // Pause seeded campaigns so only our controlled CPC test campaign competes
    await srv.db.execute("UPDATE campaigns SET status = 'paused'");

    const advReg = await srv.reqJson<{ token: string }>('POST', '/api/auth/register', {
      body: {
        email: `serve-adv-${crypto.randomUUID().slice(0, 6)}@brand.test`,
        password: 'StrongPassword!2026',
        fullName: 'Serve Advertiser',
        role: 'advertiser',
        organizationName: 'Serve Brand Co',
      },
    });
    assert.equal(advReg.status, 201);
    const advToken = advReg.data.token;

    const dep = await srv.reqJson<{ depositId: string }>('POST', '/api/advertiser/deposit', {
      token: advToken,
      body: { amountUsd: 50, provider: 'looma_pay', idempotencyKey: `dep_${crypto.randomUUID().slice(0, 8)}` },
    });
    assert.equal(dep.status, 201);
    const ver = await srv.reqJson('POST', `/api/advertiser/deposits/${dep.data.depositId}/verify`, {
      token: advToken,
    });
    assert.equal(ver.status, 200);

    const createCamp = await srv.reqJson<{ campaignId: string; status: string }>('POST', '/api/advertiser/campaigns', {
      token: advToken,
      body: {
        name: 'Limited $5 CPC Campaign',
        objective: 'website_traffic',
        pricingModel: 'CPC',
        startDate: '2025-01-01',
        endDate: '2029-12-31',
        dailyBudgetUsd: 5,
        totalBudgetUsd: 5,
        maxBidUsd: 2.5,
        format: 'native',
        title: 'Fresh Roast Coffee Subscription',
        description: 'Direct-trade beans roasted weekly and delivered.',
        mediaUrl: '/api/media/sample-coffee.png',
        destinationUrl: 'https://coffee.example.com/offer',
        ctaText: 'Order Now',
        targeting: { countries: ['ALL'], languages: ['ALL'], deviceCategories: ['mobile'], contextualCategories: ['ALL'] },
      },
    });
    assert.equal(createCamp.status, 201);
    assert.equal(createCamp.data.status, 'pending_review');
    const campaignId = createCamp.data.campaignId;

    const adminLogin = await srv.reqJson<{ token: string }>('POST', '/api/auth/login', {
      body: { email: 'serve-admin@looma.test', password: 'ServeAdminPass!2026' },
    });
    const adminToken = adminLogin.data.token;
    const approveRes = await srv.reqJson('POST', '/api/admin/moderation/decision', {
      token: adminToken,
      body: { campaignId, decision: 'approved', reason: 'Ready to run' },
    });
    assert.equal(approveRes.status, 200);

    // 1. First ad serve
    const serve1 = await srv.reqJson<{
      filled: boolean;
      requestId: string;
      ad: { campaignId: string; mediaUrl: string; sponsoredLabel: string };
      tracking: { impressionToken: string; clickToken: string };
    }>('GET', '/ads/serve?country=US&deviceCategory=mobile&sessionId=user_alpha', {
      headers: { 'x-looma-adapter-key': 'looma-secret-events-2026' },
    });
    assert.equal(serve1.status, 200);
    assert.equal(serve1.data.filled, true);
    assert.equal(serve1.data.ad.campaignId, campaignId);
    assert.equal(serve1.data.ad.mediaUrl, `${srv.baseUrl}/api/media/sample-coffee.png`);

    // Send view event
    const view1 = await srv.reqJson<{ recorded: boolean; duplicate: boolean; billedMicros: number }>(
      'POST',
      '/ads/events',
      {
        headers: { 'x-looma-adapter-key': 'looma-secret-events-2026' },
        body: { type: 'view', requestId: serve1.data.requestId, sessionId: 'user_alpha' },
      }
    );
    assert.equal(view1.status, 200);
    assert.equal(view1.data.recorded, true);
    assert.equal(view1.data.duplicate, false);
    assert.equal(view1.data.billedMicros, 0);

    // Duplicate view should not double count
    const viewDup = await srv.reqJson<{ recorded: boolean; duplicate: boolean }>('POST', '/ads/events', {
      headers: { 'x-looma-adapter-key': 'looma-secret-events-2026' },
      body: { type: 'view', token: serve1.data.tracking.impressionToken, sessionId: 'user_alpha' },
    });
    assert.equal(viewDup.data.recorded, false);
    assert.equal(viewDup.data.duplicate, true);

    // Send first click ($2.50 billed -> $2.50 left of $5 budget -> still active)
    const click1 = await srv.reqJson<{ recorded: boolean; valid: boolean; billedMicros: number; campaignStatus: string }>(
      'POST',
      '/ads/events',
      {
        headers: { 'x-looma-adapter-key': 'looma-secret-events-2026' },
        body: {
          type: 'click',
          requestId: serve1.data.requestId,
          sessionId: 'user_alpha',
          userAgent: 'Mozilla/5.0 LoomaApp/2.0',
        },
      }
    );
    assert.equal(click1.status, 200);
    assert.equal(click1.data.recorded, true);
    assert.equal(click1.data.valid, true);
    assert.equal(click1.data.billedMicros, 2_500_000);
    assert.equal(click1.data.campaignStatus, 'active');

    // 2. Second ad serve for a different user
    const serve2 = await srv.reqJson<{
      filled: boolean;
      requestId: string;
      tracking: { clickToken: string };
    }>('GET', '/ads/serve?country=US&deviceCategory=mobile&sessionId=user_beta', {
      headers: { 'x-looma-adapter-key': 'looma-secret-events-2026' },
    });
    assert.equal(serve2.status, 200);
    assert.equal(serve2.data.filled, true);

    // Fast tap click via signed token without prior view ping -> should backfill view, bill $2.50, and auto-finish campaign!
    const click2 = await srv.reqJson<{ recorded: boolean; valid: boolean; billedMicros: number; campaignStatus: string }>(
      'POST',
      '/ads/events',
      {
        headers: { 'x-looma-adapter-key': 'looma-secret-events-2026' },
        body: {
          type: 'click',
          token: serve2.data.tracking.clickToken,
          sessionId: 'user_beta',
          userAgent: 'Mozilla/5.0 LoomaApp/2.0',
        },
      }
    );
    assert.equal(click2.status, 200);
    assert.equal(click2.data.recorded, true);
    assert.equal(click2.data.valid, true);
    assert.equal(click2.data.billedMicros, 2_500_000);
    assert.equal(click2.data.campaignStatus, 'finished');

    // 3. Subsequent /ads/serve must NOT serve the finished campaign
    const serve3 = await srv.reqJson<{ filled: boolean; ad: null }>('GET', '/ads/serve?country=US&deviceCategory=mobile&sessionId=user_gamma', {
      headers: { 'x-looma-adapter-key': 'looma-secret-events-2026' },
    });
    assert.equal(serve3.status, 200);
    assert.equal(serve3.data.filled, false);
    assert.equal(serve3.data.ad, null);

    // 4. Attempting to reactivate a finished campaign without increasing budget must fail validation
    const badReactivate = await srv.reqJson<{ error: string }>('PATCH', `/api/advertiser/campaigns/${campaignId}`, {
      token: advToken,
      body: { status: 'active' },
    });
    assert.equal(badReactivate.status, 400);

    // Top up daily and total budget to $10 -> returns to active and serves again today
    const goodReactivate = await srv.reqJson<{ updated: boolean }>('PATCH', `/api/advertiser/campaigns/${campaignId}`, {
      token: advToken,
      body: { dailyBudgetUsd: 10, totalBudgetUsd: 10, status: 'active' },
    });
    assert.equal(goodReactivate.status, 200);
    const campRow = await srv.db.queryOne<{ status: string }>('SELECT status FROM campaigns WHERE id = ?', [campaignId]);
    assert.equal(campRow?.status, 'active');

    // 5. Simulate bot click -> flagged invalid, zero billed, reservation released
    const serveBot = await srv.reqJson<{ filled: boolean; requestId: string }>('GET', '/ads/serve?country=US&deviceCategory=mobile&sessionId=user_bot', {
      headers: { 'x-looma-adapter-key': 'looma-secret-events-2026' },
    });
    assert.equal(serveBot.data.filled, true);
    const botClick = await srv.reqJson<{ valid: boolean; billedMicros: number }>('POST', '/ads/events', {
      headers: { 'x-looma-adapter-key': 'looma-secret-events-2026' },
      body: { type: 'click', requestId: serveBot.data.requestId, simulateBot: true },
    });
    assert.equal(botClick.status, 200);
    assert.equal(botClick.data.valid, false);
    assert.equal(botClick.data.billedMicros, 0);
  } finally {
    if (prevKey !== undefined) process.env.LOOMA_ADAPTER_KEY = prevKey;
    else delete process.env.LOOMA_ADAPTER_KEY;
    if (prevLpKey !== undefined) process.env.LOOMA_PAY_SYSTEM_KEY = prevLpKey;
    else delete process.env.LOOMA_PAY_SYSTEM_KEY;
    if (prevLpUrl !== undefined) process.env.LOOMA_PAY_BASE_URL = prevLpUrl;
    else delete process.env.LOOMA_PAY_BASE_URL;
    await mockLp.close();
    await srv.close();
  }
});

test('auto_approve_funded_campaigns flag lets funded clean ads go live immediately and expired end_date stops serving', async () => {
  const srv = await startServeTestServer();
  const mockLp = await startMockLoomaPayServer({ autoMarkPaid: true });
  const prevKey = process.env.LOOMA_ADAPTER_KEY;
  const prevLpKey = process.env.LOOMA_PAY_SYSTEM_KEY;
  const prevLpUrl = process.env.LOOMA_PAY_BASE_URL;
  process.env.LOOMA_ADAPTER_KEY = 'looma-secret-autoapprove-2026';
  process.env.LOOMA_PAY_SYSTEM_KEY = mockLp.systemKey;
  process.env.LOOMA_PAY_BASE_URL = mockLp.baseUrl;

  try {
    await srv.db.execute("UPDATE campaigns SET status = 'paused'");

    const adminLogin = await srv.reqJson<{ token: string }>('POST', '/api/auth/login', {
      body: { email: 'serve-admin@looma.test', password: 'ServeAdminPass!2026' },
    });
    const adminToken = adminLogin.data.token;

    const enableAutoApprove = await srv.reqJson('PUT', '/api/admin/settings', {
      token: adminToken,
      body: { settings: { auto_approve_funded_campaigns: true } },
    });
    assert.equal(enableAutoApprove.status, 200);

    const advReg = await srv.reqJson<{ token: string }>('POST', '/api/auth/register', {
      body: {
        email: `auto-adv-${crypto.randomUUID().slice(0, 6)}@brand.test`,
        password: 'StrongPassword!2026',
        fullName: 'Auto Adv',
        role: 'advertiser',
        organizationName: 'Auto Launch Co',
      },
    });
    const advToken = advReg.data.token;

    const dep = await srv.reqJson<{ depositId: string }>('POST', '/api/advertiser/deposit', {
      token: advToken,
      body: { amountUsd: 40, provider: 'looma_pay', idempotencyKey: `dep_auto_${crypto.randomUUID().slice(0, 6)}` },
    });
    assert.equal(dep.status, 201);
    const ver = await srv.reqJson('POST', `/api/advertiser/deposits/${dep.data.depositId}/verify`, {
      token: advToken,
    });
    assert.equal(ver.status, 200);

    const createAuto = await srv.reqJson<{ campaignId: string; status: string; autoApproved: boolean }>(
      'POST',
      '/api/advertiser/campaigns',
      {
        token: advToken,
        body: {
          name: 'Instant Launch Auto Campaign',
          objective: 'brand_awareness',
          pricingModel: 'CPM',
          startDate: '2025-01-01',
          endDate: '2029-12-31',
          dailyBudgetUsd: 15,
          totalBudgetUsd: 30,
          maxBidUsd: 2.5,
          format: 'native',
          title: 'Instant Live Product',
          description: 'Goes live immediately when wallet is funded.',
          destinationUrl: 'https://instant.example.com',
          ctaText: 'Explore',
          targeting: { countries: ['ALL'], languages: ['ALL'], deviceCategories: ['mobile'], contextualCategories: ['ALL'] },
        },
      }
    );
    assert.equal(createAuto.status, 201);
    assert.equal(createAuto.data.status, 'active');
    assert.equal(createAuto.data.autoApproved, true);

    const serveAuto = await srv.reqJson<{ filled: boolean; ad: { campaignId: string } }>(
      'GET',
      '/ads/serve?country=US&deviceCategory=mobile',
      { headers: { 'x-looma-adapter-key': 'looma-secret-autoapprove-2026' } }
    );
    assert.equal(serveAuto.data.filled, true);
    assert.equal(serveAuto.data.ad.campaignId, createAuto.data.campaignId);

    // Expire end_date and call GET /ads/serve -> transitions campaign to finished and stops serving
    await srv.db.execute("UPDATE campaigns SET end_date = '2020-01-01' WHERE id = ?", [createAuto.data.campaignId]);
    const serveExpired = await srv.reqJson<{ filled: boolean }>(
      'GET',
      '/ads/serve?country=US&deviceCategory=mobile',
      { headers: { 'x-looma-adapter-key': 'looma-secret-autoapprove-2026' } }
    );
    assert.equal(serveExpired.data.filled, false);
    const campAfter = await srv.db.queryOne<{ status: string }>('SELECT status FROM campaigns WHERE id = ?', [
      createAuto.data.campaignId,
    ]);
    assert.equal(campAfter?.status, 'finished');
  } finally {
    if (prevKey !== undefined) process.env.LOOMA_ADAPTER_KEY = prevKey;
    else delete process.env.LOOMA_ADAPTER_KEY;
    if (prevLpKey !== undefined) process.env.LOOMA_PAY_SYSTEM_KEY = prevLpKey;
    else delete process.env.LOOMA_PAY_SYSTEM_KEY;
    if (prevLpUrl !== undefined) process.env.LOOMA_PAY_BASE_URL = prevLpUrl;
    else delete process.env.LOOMA_PAY_BASE_URL;
    await mockLp.close();
    await srv.close();
  }
});
