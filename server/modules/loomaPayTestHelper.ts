import http from 'node:http';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { LoomaPayFetcher } from './loomaPayClient';

export interface MockLoomaPaySession {
  reference: string;
  sessionId: string;
  amountMinor: number;
  currency: string;
  email: string;
  status: 'pending' | 'paid' | 'failed' | 'cancelled' | 'refunded';
  transactionId?: string;
}

export interface MockLoomaPayServer {
  baseUrl: string;
  systemKey: string;
  sessions: Map<string, MockLoomaPaySession>;
  refunds: Array<{ reference: string; amountMinor: number; idempotencyKey: string; refundReference: string }>;
  payouts: Array<{ withdrawalId: string; amountMinor: number; destination: string; transferRef: string }>;
  markPaid: (reference: string, overrideAmountMinor?: number) => void;
  markFailed: (reference: string) => void;
  setFailNextCall: (statusCode: number | null, message?: string) => void;
  createServiceBinding: () => LoomaPayFetcher;
  close: () => Promise<void>;
}

/**
 * Ephemeral local test double for Looma Pay's /api/system/* endpoints.
 * Used exclusively by automated tests to verify real HTTP / Service Binding integration
 * without embedding any fallback behavior into production code.
 */
export async function startMockLoomaPayServer(
  options?: { systemKey?: string; autoMarkPaid?: boolean }
): Promise<MockLoomaPayServer> {
  const systemKey = options?.systemKey || `lp_sys_test_${crypto.randomBytes(8).toString('hex')}`;
  const autoMarkPaid = options?.autoMarkPaid ?? false;

  const sessions = new Map<string, MockLoomaPaySession>();
  const refunds: MockLoomaPayServer['refunds'] = [];
  const payouts: MockLoomaPayServer['payouts'] = [];
  let failNext: { statusCode: number; message: string } | null = null;

  async function handleRequest(
    method: string,
    pathname: string,
    headers: Record<string, string | undefined>,
    rawBody: string
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const incomingKey = headers['x-looma-system-key'];
    const incomingService = headers['x-looma-service'];
    if (incomingKey !== systemKey || incomingService !== 'looma-ads') {
      return { status: 401, body: { error: 'Unauthorized system request' } };
    }

    if (failNext) {
      const err = failNext;
      failNext = null;
      return { status: err.statusCode, body: { error: err.message } };
    }

    const body = rawBody ? (JSON.parse(rawBody) as Record<string, any>) : {};

    if (method === 'POST' && pathname === '/api/system/payments/checkout') {
      const reference = String(body.reference || `lp_ref_${crypto.randomUUID().slice(0, 8)}`);
      const sessionId = `lp_sess_${crypto.randomUUID().slice(0, 10)}`;
      const amountMinor = Number(body.amountMinor);
      const currency = String(body.currency || 'USD').toUpperCase();
      const session: MockLoomaPaySession = {
        reference,
        sessionId,
        amountMinor,
        currency,
        email: String(body.email || ''),
        status: autoMarkPaid ? 'paid' : 'pending',
        transactionId: autoMarkPaid ? `lp_tx_${crypto.randomUUID().slice(0, 8)}` : undefined,
      };
      sessions.set(reference, session);
      return {
        status: 201,
        body: {
          reference,
          sessionId,
          status: session.status,
          checkoutUrl: `https://looma-pay.test/checkout/${encodeURIComponent(sessionId)}`,
        },
      };
    }

    if (method === 'GET' && pathname.startsWith('/api/system/payments/status/')) {
      const reference = decodeURIComponent(pathname.slice('/api/system/payments/status/'.length));
      const session = sessions.get(reference);
      if (!session) {
        return { status: 404, body: { error: 'Payment reference not found' } };
      }
      return {
        status: 200,
        body: {
          reference: session.reference,
          status: session.status,
          paid: session.status === 'paid',
          amountMinor: session.amountMinor,
          currency: session.currency,
          transactionId: session.transactionId,
        },
      };
    }

    if (method === 'POST' && pathname === '/api/system/payments/refund') {
      const refundReference = `lp_rfd_${crypto.randomUUID().slice(0, 10)}`;
      refunds.push({
        reference: String(body.reference || ''),
        amountMinor: Number(body.amountMinor || 0),
        idempotencyKey: String(body.idempotencyKey || ''),
        refundReference,
      });
      return {
        status: 200,
        body: {
          refunded: true,
          status: 'refunded',
          reference: String(body.reference || ''),
          refundReference,
        },
      };
    }

    if (method === 'POST' && pathname === '/api/system/payouts/disburse') {
      const transferRef = `lp_payout_${crypto.randomUUID().slice(0, 10)}`;
      payouts.push({
        withdrawalId: String(body.withdrawalId || ''),
        amountMinor: Number(body.amountMinor || 0),
        destination: String(body.destination || ''),
        transferRef,
      });
      return {
        status: 200,
        body: {
          transferRef,
          status: 'paid',
        },
      };
    }

    return { status: 404, body: { error: 'Unknown Looma Pay system endpoint' } };
  }

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', async () => {
      try {
        const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
        const normalizedHeaders: Record<string, string | undefined> = {};
        for (const [k, v] of Object.entries(req.headers)) {
          normalizedHeaders[k.toLowerCase()] = Array.isArray(v) ? v[0] : v;
        }
        const out = await handleRequest(
          req.method || 'GET',
          parsedUrl.pathname,
          normalizedHeaders,
          Buffer.concat(chunks).toString('utf8')
        );
        res.statusCode = out.status;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(out.body));
      } catch (err) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'Mock server error' }));
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    systemKey,
    sessions,
    refunds,
    payouts,
    markPaid(reference: string, overrideAmountMinor?: number) {
      const session = sessions.get(reference);
      if (session) {
        session.status = 'paid';
        session.transactionId = `lp_tx_${crypto.randomUUID().slice(0, 8)}`;
        if (overrideAmountMinor !== undefined) {
          session.amountMinor = overrideAmountMinor;
        }
      }
    },
    markFailed(reference: string) {
      const session = sessions.get(reference);
      if (session) {
        session.status = 'failed';
      }
    },
    setFailNextCall(statusCode: number | null, message = 'Simulated Looma Pay upstream error') {
      failNext = statusCode ? { statusCode, message } : null;
    },
    createServiceBinding(): LoomaPayFetcher {
      return {
        async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
          const reqObj = input instanceof Request ? input : new Request(input, init);
          const url = new URL(reqObj.url);
          const hdrs: Record<string, string | undefined> = {};
          reqObj.headers.forEach((v, k) => {
            hdrs[k.toLowerCase()] = v;
          });
          const rawBody = reqObj.method === 'GET' || reqObj.method === 'HEAD' ? '' : await reqObj.text();
          const out = await handleRequest(reqObj.method, url.pathname, hdrs, rawBody);
          return new Response(JSON.stringify(out.body), {
            status: out.status,
            headers: { 'Content-Type': 'application/json' },
          });
        },
      };
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
