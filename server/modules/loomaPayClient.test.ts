import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LoomaPayConfigError,
  LoomaPayUpstreamError,
  createLoomaPayCheckout,
  disburseLoomaPayPayout,
  getLoomaPayPaymentStatus,
  isLoomaPayConfigured,
  refundLoomaPayPayment,
  signLoomaPayWebhookPayload,
  usdToMinorUnits,
  microsToMinorUnits,
  verifyLoomaPayWebhookSignature,
} from './loomaPayClient';
import { startMockLoomaPayServer } from './loomaPayTestHelper';

test('Looma Pay minor-unit conversions and unconfigured fail-closed errors', async () => {
  assert.equal(usdToMinorUnits(250), 25000);
  assert.equal(usdToMinorUnits(19.99), 1999);
  assert.equal(microsToMinorUnits(150_000_000), 15000);

  const prevKey = process.env.LOOMA_PAY_SYSTEM_KEY;
  const prevUrl = process.env.LOOMA_PAY_BASE_URL;
  delete process.env.LOOMA_PAY_SYSTEM_KEY;
  delete process.env.LOOMA_PAY_BASE_URL;

  try {
    assert.equal(isLoomaPayConfigured(), false);
    await assert.rejects(
      () =>
        createLoomaPayCheckout({
          reference: 'dep_missing_cfg',
          amountMinor: 5000,
          email: 'adv@example.com',
          callbackUrl: 'https://ads.example.com/?loomaPayRef=dep_missing_cfg',
        }),
      (err: unknown) => err instanceof LoomaPayConfigError && err.status === 503
    );

    process.env.LOOMA_PAY_SYSTEM_KEY = 'lp_test_only_key';
    assert.equal(isLoomaPayConfigured(), false);
    await assert.rejects(
      () => getLoomaPayPaymentStatus('dep_missing_url'),
      (err: unknown) => err instanceof LoomaPayConfigError && err.status === 503
    );
  } finally {
    if (prevKey !== undefined) process.env.LOOMA_PAY_SYSTEM_KEY = prevKey;
    else delete process.env.LOOMA_PAY_SYSTEM_KEY;
    if (prevUrl !== undefined) process.env.LOOMA_PAY_BASE_URL = prevUrl;
    else delete process.env.LOOMA_PAY_BASE_URL;
  }
});

test('Looma Pay webhook HMAC-SHA256 verification enforces signature integrity and replay window', () => {
  const secret = 'whsec_looma_pay_unit_test_secret';
  const rawBody = Buffer.from(
    JSON.stringify({
      id: 'evt_lp_001',
      type: 'payment.succeeded',
      data: { reference: 'dep_001', amountMinor: 25000, currency: 'USD' },
    }),
    'utf8'
  );
  const nowSec = 1_750_000_000;
  const { signatureHeader, signature256Header } = signLoomaPayWebhookPayload(rawBody, secret, nowSec);

  // Valid timestamped X-Looma-Signature
  assert.equal(
    verifyLoomaPayWebhookSignature(rawBody, { signature: signatureHeader }, secret, 300, nowSec + 10),
    true
  );

  // Expired replay window (> 300s old) rejected
  assert.equal(
    verifyLoomaPayWebhookSignature(rawBody, { signature: signatureHeader }, secret, 300, nowSec + 601),
    false
  );

  // Valid X-Looma-Signature-256 (with and without sha256= prefix)
  assert.equal(
    verifyLoomaPayWebhookSignature(rawBody, { signature256: signature256Header }, secret),
    true
  );
  assert.equal(
    verifyLoomaPayWebhookSignature(rawBody, { signature256: `sha256=${signature256Header}` }, secret),
    true
  );

  // Tampered payload rejected
  const tampered = Buffer.from(rawBody.toString('utf8').replace('25000', '99999'), 'utf8');
  assert.equal(
    verifyLoomaPayWebhookSignature(tampered, { signature: signatureHeader }, secret, 300, nowSec + 10),
    false
  );
  assert.equal(
    verifyLoomaPayWebhookSignature(tampered, { signature256: signature256Header }, secret),
    false
  );

  // Missing secret or missing headers rejected
  assert.equal(verifyLoomaPayWebhookSignature(rawBody, { signature: signatureHeader }, ''), false);
  assert.equal(verifyLoomaPayWebhookSignature(rawBody, {}, secret), false);
});

test('Looma Pay client executes checkout, status, refund, and payout over HTTP and Worker Service Binding', async () => {
  const mock = await startMockLoomaPayServer();
  try {
    // 1) Over HTTP baseUrl
    const checkout = await createLoomaPayCheckout(
      {
        reference: 'dep_http_001',
        amountMinor: 12500,
        currency: 'USD',
        email: 'billing@brand.test',
        callbackUrl: 'https://looma-ads.test/?loomaPayRef=dep_http_001',
      },
      { baseUrl: mock.baseUrl, systemKey: mock.systemKey }
    );
    assert.equal(checkout.reference, 'dep_http_001');
    assert.ok(checkout.checkoutUrl.startsWith('https://looma-pay.test/checkout/'));

    const pending = await getLoomaPayPaymentStatus('dep_http_001', {
      baseUrl: mock.baseUrl,
      systemKey: mock.systemKey,
    });
    assert.equal(pending.paid, false);
    assert.equal(pending.status, 'pending');

    mock.markPaid('dep_http_001');
    const paid = await getLoomaPayPaymentStatus('dep_http_001', {
      baseUrl: mock.baseUrl,
      systemKey: mock.systemKey,
    });
    assert.equal(paid.paid, true);
    assert.equal(paid.amountMinor, 12500);

    // 2) Over Worker Service Binding (Fetcher)
    const serviceBinding = mock.createServiceBinding();
    assert.equal(isLoomaPayConfigured({ serviceBinding, systemKey: mock.systemKey }), true);

    const refund = await refundLoomaPayPayment(
      {
        reference: 'dep_http_001',
        amountMinor: 2500,
        currency: 'USD',
        reason: 'Unused balance',
        idempotencyKey: 'rfd_unit_001',
      },
      { serviceBinding, systemKey: mock.systemKey }
    );
    assert.equal(refund.refunded, true);
    assert.ok(refund.refundReference.startsWith('lp_rfd_'));

    const payout = await disburseLoomaPayPayout(
      {
        withdrawalId: 'wdr_unit_001',
        idempotencyKey: 'wdr_unit_001',
        amountMinor: 7500,
        currency: 'USD',
        payoutMethod: 'looma_pay',
        destination: 'LP-SETTLE-001',
      },
      { serviceBinding, systemKey: mock.systemKey }
    );
    assert.ok(payout.transferRef.startsWith('lp_payout_'));

    // 3) Upstream error surfaces as LoomaPayUpstreamError (502)
    mock.setFailNextCall(500, 'Looma Pay ledger temporarily unavailable');
    await assert.rejects(
      () =>
        disburseLoomaPayPayout(
          {
            withdrawalId: 'wdr_unit_002',
            idempotencyKey: 'wdr_unit_002',
            amountMinor: 5000,
            currency: 'USD',
            payoutMethod: 'looma_pay',
            destination: 'LP-SETTLE-002',
          },
          { serviceBinding, systemKey: mock.systemKey }
        ),
      (err: unknown) => err instanceof LoomaPayUpstreamError && err.status === 502
    );
  } finally {
    await mock.close();
  }
});
