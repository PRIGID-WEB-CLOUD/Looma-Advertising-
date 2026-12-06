import crypto from 'node:crypto';
import { withTransaction, type DbClient } from '../db/postgres';

export interface LoomaPayFetcher {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface LoomaPayClientOptions {
  serviceBinding?: LoomaPayFetcher;
  baseUrl?: string;
  systemKey?: string;
  timeoutMs?: number;
}

export class LoomaPayConfigError extends Error {
  readonly status = 503;

  constructor(message: string) {
    super(message);
    this.name = 'LoomaPayConfigError';
  }
}

export class LoomaPayUpstreamError extends Error {
  readonly status = 502;
  readonly upstreamStatus?: number;

  constructor(message: string, upstreamStatus?: number) {
    super(message);
    this.name = 'LoomaPayUpstreamError';
    this.upstreamStatus = upstreamStatus;
  }
}

export interface LoomaPayCheckoutRequest {
  reference: string;
  amountMinor: number;
  currency?: string;
  email: string;
  callbackUrl: string;
  cancelUrl?: string;
  description?: string;
  metadata?: Record<string, string | number | boolean>;
}

export interface LoomaPayCheckoutResponse {
  reference: string;
  checkoutUrl: string;
  sessionId?: string;
  status: string;
}

export interface LoomaPayPaymentStatusResponse {
  reference: string;
  status: string;
  paid: boolean;
  amountMinor?: number;
  currency: string;
  transactionId?: string;
}

export interface LoomaPayRefundRequest {
  reference: string;
  amountMinor: number;
  currency?: string;
  reason: string;
  idempotencyKey: string;
  metadata?: Record<string, string | number | boolean>;
}

export interface LoomaPayRefundResponse {
  refunded: boolean;
  status: string;
  reference: string;
  refundReference: string;
}

export interface LoomaPayPayoutRequest {
  withdrawalId: string;
  idempotencyKey: string;
  amountMinor: number;
  currency?: string;
  payoutMethod: string;
  destination: string;
  reason?: string;
  metadata?: Record<string, string | number | boolean>;
}

export interface LoomaPayPayoutResponse {
  transferRef: string;
  status: string;
}

export function usdToMinorUnits(amountUsd: number): number {
  return Math.round(amountUsd * 100);
}

export function microsToMinorUnits(amountMicros: number): number {
  return Math.round(amountMicros / 10_000);
}

export function isLoomaPayConfigured(options?: LoomaPayClientOptions): boolean {
  const key = (options?.systemKey ?? process.env.LOOMA_PAY_SYSTEM_KEY ?? '').trim();
  if (!key) return false;
  if (options?.serviceBinding) return true;
  const baseUrl = (options?.baseUrl ?? process.env.LOOMA_PAY_BASE_URL ?? '').trim();
  return Boolean(baseUrl);
}

function resolveTransport(options?: LoomaPayClientOptions): {
  systemKey: string;
  serviceBinding?: LoomaPayFetcher;
  baseUrl: string;
  timeoutMs: number;
} {
  const systemKey = (options?.systemKey ?? process.env.LOOMA_PAY_SYSTEM_KEY ?? '').trim();
  if (!systemKey) {
    throw new LoomaPayConfigError('Looma Pay system integration is not configured (missing LOOMA_PAY_SYSTEM_KEY).');
  }

  const timeoutMs = options?.timeoutMs ?? 10_000;
  if (options?.serviceBinding) {
    return {
      systemKey,
      serviceBinding: options.serviceBinding,
      baseUrl: 'https://looma-pay.internal',
      timeoutMs,
    };
  }

  const rawBaseUrl = (options?.baseUrl ?? process.env.LOOMA_PAY_BASE_URL ?? '').trim();
  if (!rawBaseUrl) {
    throw new LoomaPayConfigError(
      'Looma Pay endpoint is not configured (bind LOOMA_PAY service or set LOOMA_PAY_BASE_URL).'
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(rawBaseUrl);
  } catch {
    throw new LoomaPayConfigError('LOOMA_PAY_BASE_URL must be a valid http(s) URL.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new LoomaPayConfigError('LOOMA_PAY_BASE_URL must use http or https protocol.');
  }

  return {
    systemKey,
    baseUrl: rawBaseUrl.replace(/\/+$/, ''),
    timeoutMs,
  };
}

async function callLoomaPaySystemApi<T extends Record<string, unknown>>(
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  options?: LoomaPayClientOptions
): Promise<T> {
  const transport = resolveTransport(options);
  const url = `${transport.baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'X-Looma-System-Key': transport.systemKey,
    'X-Looma-Service': 'looma-ads',
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const init: RequestInit = {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(transport.timeoutMs),
  };

  let res: Response;
  try {
    res = transport.serviceBinding
      ? await transport.serviceBinding.fetch(new Request(url, init))
      : await fetch(url, init);
  } catch (err) {
    throw new LoomaPayUpstreamError(
      `Unable to reach Looma Pay system API: ${err instanceof Error ? err.message : 'network error'}`
    );
  }

  let payload: Record<string, unknown> = {};
  const rawText = await res.text();
  if (rawText) {
    try {
      const parsed = JSON.parse(rawText);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      if (!res.ok) {
        throw new LoomaPayUpstreamError(`Looma Pay returned HTTP ${res.status}`, res.status);
      }
      throw new LoomaPayUpstreamError('Looma Pay returned a non-JSON response', res.status);
    }
  }

  if (!res.ok) {
    const errMessage =
      (typeof payload.error === 'string' && payload.error) ||
      (typeof payload.message === 'string' && payload.message) ||
      `Looma Pay system request failed (HTTP ${res.status})`;
    throw new LoomaPayUpstreamError(errMessage, res.status);
  }

  return payload as T;
}

function unwrapDataObject(payload: Record<string, unknown>): Record<string, unknown> {
  if (payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)) {
    return payload.data as Record<string, unknown>;
  }
  return payload;
}

function asHttpUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
  } catch {
    return null;
  }
  return null;
}

export async function createLoomaPayCheckout(
  params: LoomaPayCheckoutRequest,
  options?: LoomaPayClientOptions
): Promise<LoomaPayCheckoutResponse> {
  const raw = await callLoomaPaySystemApi(
    'POST',
    '/api/system/payments/checkout',
    {
      reference: params.reference,
      amountMinor: params.amountMinor,
      currency: params.currency || 'USD',
      email: params.email,
      callbackUrl: params.callbackUrl,
      cancelUrl: params.cancelUrl || params.callbackUrl,
      description: params.description || 'Looma Advertising Prepaid Wallet Deposit',
      metadata: params.metadata || {},
    },
    options
  );
  const data = unwrapDataObject(raw);
  const checkoutUrl =
    asHttpUrl(data.checkoutUrl) ||
    asHttpUrl(data.checkout_url) ||
    asHttpUrl(data.paymentUrl) ||
    asHttpUrl(data.url);

  if (!checkoutUrl) {
    throw new LoomaPayUpstreamError('Looma Pay checkout response did not include a valid checkoutUrl.');
  }

  const reference =
    (typeof data.reference === 'string' && data.reference.trim()) ||
    (typeof data.providerRef === 'string' && data.providerRef.trim()) ||
    params.reference;

  const sessionId =
    typeof data.sessionId === 'string'
      ? data.sessionId
      : typeof data.id === 'string'
        ? data.id
        : undefined;

  return {
    reference,
    checkoutUrl,
    sessionId,
    status: typeof data.status === 'string' ? data.status : 'pending',
  };
}

export async function getLoomaPayPaymentStatus(
  reference: string,
  options?: LoomaPayClientOptions
): Promise<LoomaPayPaymentStatusResponse> {
  const cleanRef = String(reference || '').trim();
  if (!cleanRef) {
    throw new LoomaPayUpstreamError('Payment reference is required.');
  }

  const raw = await callLoomaPaySystemApi(
    'GET',
    `/api/system/payments/status/${encodeURIComponent(cleanRef)}`,
    undefined,
    options
  );
  const data = unwrapDataObject(raw);
  const status = String(data.status || (data.paid === true || data.verified === true ? 'paid' : 'pending'))
    .trim()
    .toLowerCase();
  const paid =
    data.paid === true ||
    data.verified === true ||
    status === 'paid' ||
    status === 'succeeded' ||
    status === 'completed';

  let amountMinor: number | undefined;
  if (typeof data.amountMinor === 'number' && Number.isFinite(data.amountMinor)) {
    amountMinor = Math.round(data.amountMinor);
  } else if (typeof data.amount_minor === 'number' && Number.isFinite(data.amount_minor)) {
    amountMinor = Math.round(data.amount_minor);
  } else if (typeof data.amountUsd === 'number' && Number.isFinite(data.amountUsd)) {
    amountMinor = Math.round(data.amountUsd * 100);
  } else if (typeof data.amount === 'number' && Number.isFinite(data.amount)) {
    amountMinor = Math.round(data.amount * 100);
  }

  return {
    reference: (typeof data.reference === 'string' && data.reference.trim()) || cleanRef,
    status,
    paid,
    amountMinor,
    currency: typeof data.currency === 'string' && data.currency.trim() ? data.currency.trim().toUpperCase() : 'USD',
    transactionId:
      typeof data.transactionId === 'string'
        ? data.transactionId
        : typeof data.transaction_id === 'string'
          ? data.transaction_id
          : undefined,
  };
}

export async function refundLoomaPayPayment(
  params: LoomaPayRefundRequest,
  options?: LoomaPayClientOptions
): Promise<LoomaPayRefundResponse> {
  const raw = await callLoomaPaySystemApi(
    'POST',
    '/api/system/payments/refund',
    {
      reference: params.reference,
      amountMinor: params.amountMinor,
      currency: params.currency || 'USD',
      reason: params.reason,
      idempotencyKey: params.idempotencyKey,
      metadata: params.metadata || {},
    },
    options
  );
  const data = unwrapDataObject(raw);
  const status = String(data.status || (data.refunded === true ? 'refunded' : 'pending'))
    .trim()
    .toLowerCase();
  const refunded = data.refunded === true || status === 'refunded' || status === 'succeeded' || status === 'completed';
  if (!refunded) {
    throw new LoomaPayUpstreamError(`Looma Pay refund was not confirmed (status: ${status}).`);
  }

  const refundReference =
    (typeof data.refundReference === 'string' && data.refundReference.trim()) ||
    (typeof data.refund_reference === 'string' && data.refund_reference.trim()) ||
    (typeof data.refundId === 'string' && data.refundId.trim()) ||
    (typeof data.transactionId === 'string' && data.transactionId.trim()) ||
    (typeof data.id === 'string' && data.id.trim()) ||
    params.idempotencyKey;

  return {
    refunded: true,
    status,
    reference: (typeof data.reference === 'string' && data.reference.trim()) || params.reference,
    refundReference,
  };
}

export async function disburseLoomaPayPayout(
  params: LoomaPayPayoutRequest,
  options?: LoomaPayClientOptions
): Promise<LoomaPayPayoutResponse> {
  const raw = await callLoomaPaySystemApi(
    'POST',
    '/api/system/payouts/disburse',
    {
      withdrawalId: params.withdrawalId,
      idempotencyKey: params.idempotencyKey,
      amountMinor: params.amountMinor,
      currency: params.currency || 'USD',
      payoutMethod: params.payoutMethod,
      destination: params.destination,
      reason: params.reason || 'Looma Advertising Publisher Settlement',
      metadata: params.metadata || {},
    },
    options
  );
  const data = unwrapDataObject(raw);
  const transferRef =
    (typeof data.transferRef === 'string' && data.transferRef.trim()) ||
    (typeof data.transfer_ref === 'string' && data.transfer_ref.trim()) ||
    (typeof data.payoutId === 'string' && data.payoutId.trim()) ||
    (typeof data.reference === 'string' && data.reference.trim()) ||
    (typeof data.id === 'string' && data.id.trim());

  if (!transferRef) {
    throw new LoomaPayUpstreamError('Looma Pay payout disbursement did not return a transfer reference.');
  }

  return {
    transferRef,
    status: String(data.status || 'paid').trim().toLowerCase(),
  };
}

// ============================================================================
// CRYPTOGRAPHIC WEBHOOK SIGNING & VERIFICATION (HMAC-SHA256 + REPLAY WINDOW)
// ============================================================================
export function signLoomaPayWebhookPayload(
  rawBody: Buffer | string,
  secret: string,
  timestampSec = Math.floor(Date.now() / 1000)
): { signatureHeader: string; signature256Header: string } {
  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody;
  const v1 = crypto.createHmac('sha256', secret).update(`${timestampSec}.${bodyStr}`).digest('hex');
  const rawHex = crypto.createHmac('sha256', secret).update(Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(bodyStr, 'utf8')).digest('hex');
  return {
    signatureHeader: `t=${timestampSec},v1=${v1}`,
    signature256Header: rawHex,
  };
}

function timingSafeHexEqual(a: string, b: string): boolean {
  const normA = a.trim().toLowerCase();
  const normB = b.trim().toLowerCase();
  if (!normA || normA.length !== normB.length) return false;
  const bufA = Buffer.from(normA, 'utf8');
  const bufB = Buffer.from(normB, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

export function verifyLoomaPayWebhookSignature(
  rawBody: Buffer,
  headers: { signature?: string; signature256?: string },
  secret: string,
  toleranceSeconds = 300,
  nowSec = Math.floor(Date.now() / 1000)
): boolean {
  const cleanSecret = String(secret || '').trim();
  if (!cleanSecret) return false;

  if (headers.signature && headers.signature.trim()) {
    const rawHeader = headers.signature.trim();
    const parts = Object.fromEntries(
      rawHeader.split(',').map((kv) => {
        const idx = kv.indexOf('=');
        return idx > 0 ? [kv.slice(0, idx).trim(), kv.slice(idx + 1).trim()] : [kv.trim(), ''];
      })
    );
    const timestamp = Number(parts.t);
    const sigV1 = parts.v1;
    if (!Number.isFinite(timestamp) || !sigV1) return false;
    if (Math.abs(nowSec - timestamp) > toleranceSeconds) return false;

    const signedPayload = `${timestamp}.${rawBody.toString('utf8')}`;
    const expected = crypto.createHmac('sha256', cleanSecret).update(signedPayload).digest('hex');
    return timingSafeHexEqual(sigV1, expected);
  }

  if (headers.signature256 && headers.signature256.trim()) {
    const candidate = headers.signature256.trim().replace(/^sha256=/i, '');
    const expected = crypto.createHmac('sha256', cleanSecret).update(rawBody).digest('hex');
    return timingSafeHexEqual(candidate, expected);
  }

  return false;
}

// ============================================================================
// ATOMIC IDEMPOTENT DEPOSIT SETTLEMENT (SHARED BY WEBHOOK & STATUS VERIFY)
// ============================================================================
export type SettleDepositOutcome =
  | { status: 'not_found' }
  | { status: 'amount_mismatch'; expectedMinor: number; receivedMinor: number }
  | { status: 'invalid_state'; currentStatus: string }
  | {
      status: 'already_settled';
      depositId: string;
      advertiserId: string;
      amountMicros: number;
      balanceAfterMicros: number;
    }
  | {
      status: 'settled';
      depositId: string;
      advertiserId: string;
      amountMicros: number;
      balanceAfterMicros: number;
      invoiceNumber: string;
      billingEmail: string;
      providerRef: string;
    };

export async function settleLoomaPayDeposit(
  db: DbClient,
  params: {
    depositId?: string;
    reference?: string;
    verifiedAmountMinor?: number;
    source: 'webhook' | 'status_verify';
    eventRef?: string;
  }
): Promise<SettleDepositOutcome> {
  return withTransaction(db, async (tx) => {
    const dep = params.depositId
      ? await tx.queryOne<{
          id: string;
          advertiser_id: string;
          provider: string;
          provider_ref: string;
          amount_micros: number;
          status: string;
        }>('SELECT id, advertiser_id, provider, provider_ref, amount_micros, status FROM deposits WHERE id = ?', [
          params.depositId,
        ])
      : await tx.queryOne<{
          id: string;
          advertiser_id: string;
          provider: string;
          provider_ref: string;
          amount_micros: number;
          status: string;
        }>(
          'SELECT id, advertiser_id, provider, provider_ref, amount_micros, status FROM deposits WHERE provider_ref = ? OR id = ?',
          [String(params.reference || ''), String(params.reference || '')]
        );

    if (!dep) {
      return { status: 'not_found' };
    }

    const amountMicros = Number(dep.amount_micros);
    const expectedMinor = microsToMinorUnits(amountMicros);

    if (params.verifiedAmountMinor !== undefined && params.verifiedAmountMinor !== expectedMinor) {
      return {
        status: 'amount_mismatch',
        expectedMinor,
        receivedMinor: params.verifiedAmountMinor,
      };
    }

    const wallet = await tx.queryOne<{ id: string; available_micros: number; billing_email: string }>(
      `SELECT w.id, w.available_micros, a.billing_email
       FROM advertiser_wallets w
       JOIN advertiser_accounts a ON a.id = w.advertiser_id
       WHERE w.advertiser_id = ?`,
      [dep.advertiser_id]
    );
    if (!wallet) {
      return { status: 'not_found' };
    }

    if (dep.status === 'completed') {
      return {
        status: 'already_settled',
        depositId: dep.id,
        advertiserId: dep.advertiser_id,
        amountMicros,
        balanceAfterMicros: Number(wallet.available_micros),
      };
    }

    if (dep.status !== 'pending') {
      return {
        status: 'invalid_state',
        currentStatus: dep.status,
      };
    }

    const claim = await tx.execute(
      `UPDATE deposits SET status = 'completed' WHERE id = ? AND status = 'pending'`,
      [dep.id]
    );
    if (claim.rowCount === 0) {
      const latestWal = await tx.queryOne<{ available_micros: number }>(
        'SELECT available_micros FROM advertiser_wallets WHERE id = ?',
        [wallet.id]
      );
      return {
        status: 'already_settled',
        depositId: dep.id,
        advertiserId: dep.advertiser_id,
        amountMicros,
        balanceAfterMicros: Number(latestWal?.available_micros ?? wallet.available_micros),
      };
    }

    const nowIso = new Date().toISOString();
    await tx.execute(
      `UPDATE advertiser_wallets
       SET available_micros = available_micros + ?,
           lifetime_deposited_micros = lifetime_deposited_micros + ?,
           updated_at = ?
       WHERE id = ?`,
      [amountMicros, amountMicros, nowIso, wallet.id]
    );

    const updatedWal = (await tx.queryOne<{ available_micros: number }>(
      'SELECT available_micros FROM advertiser_wallets WHERE id = ?',
      [wallet.id]
    ))!;
    const newBalance = Number(updatedWal.available_micros);

    const invNumber = `LOOMA-INV-${new Date().getUTCFullYear()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    await tx.execute(
      `INSERT INTO invoices (id, advertiser_id, invoice_number, deposit_id, amount_micros, currency, status)
       VALUES (?, ?, ?, ?, ?, 'USD', 'paid')
       ON CONFLICT (invoice_number) DO NOTHING`,
      [`inv_${crypto.randomUUID().slice(0, 10)}`, dep.advertiser_id, invNumber, dep.id, amountMicros]
    );

    const ledgerDesc =
      params.source === 'webhook'
        ? `Prepaid wallet credit via Looma Pay webhook (${dep.provider_ref})`
        : `Prepaid wallet credit via Looma Pay (${dep.provider_ref})`;

    await tx.execute(
      `INSERT INTO financial_ledger
         (id, idempotency_key, account_type, account_id, entry_type, direction, amount_micros, balance_after_micros, currency, reference_type, reference_id, description)
       VALUES (?, ?, 'advertiser_wallet', ?, 'deposit', 'credit', ?, ?, 'USD', 'deposit', ?, ?)
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [
        `led_${crypto.randomUUID().slice(0, 12)}`,
        `led_dep_${dep.id}`,
        wallet.id,
        amountMicros,
        newBalance,
        dep.id,
        ledgerDesc,
      ]
    );

    return {
      status: 'settled',
      depositId: dep.id,
      advertiserId: dep.advertiser_id,
      amountMicros,
      balanceAfterMicros: newBalance,
      invoiceNumber: invNumber,
      billingEmail: wallet.billing_email,
      providerRef: dep.provider_ref,
    };
  });
}
