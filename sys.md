# Looma Pay System-to-System Integration Contract (`looma-ads` ↔ `looma-pay`)

This document specifies the exact HTTP API, Service Binding, and webhook contract expected by **Looma Advertising** (`looma-ads` and `looma-ads-admin`) when integrating with **Looma Pay** (`looma-pay`).

---

## 1. Transport & Authentication (`looma-ads` → `looma-pay`)

- **Production transport:** Cloudflare Worker Service Binding (`env.LOOMA_PAY` → Worker `looma-pay`), or HTTPS via `LOOMA_PAY_BASE_URL` outside Cloudflare Workers.
- **Request timeout:** `10000` ms (10 seconds).
- **Headers sent on every `/api/system/*` request:**
  - `Accept: application/json`
  - `Content-Type: application/json` *(on `POST` requests)*
  - `X-Looma-System-Key: <LOOMA_PAY_SYSTEM_KEY>`
  - `X-Looma-Service: looma-ads`
- **Authentication rule:** Reject requests with missing or invalid `X-Looma-System-Key` (using constant-time comparison) or unexpected `X-Looma-Service` with `401 Unauthorized`.
- **Error response format:** Return a non-2xx HTTP status with JSON `{ "error": "Human-readable error message" }` (or `{ "message": "..." }`).
- **Monetary unit:** All amounts are **integer minor units** (e.g., `$250.00 USD` = `25000`).
- **Response envelope:** Response fields may be returned at the top level or wrapped inside `{ "data": { ... } }`.

---

## 2. System Endpoints Required on `looma-pay`

### A. Create Hosted Checkout Session

`POST /api/system/payments/checkout`

**Request Body:**
```json
{
  "reference": "dep_a1b2c3d4e5",
  "amountMinor": 25000,
  "currency": "USD",
  "email": "billing@advertiser.com",
  "callbackUrl": "https://looma-ads.prigidcollection.workers.dev/?loomaPayRef=dep_a1b2c3d4e5&loomaPayStatus=return",
  "cancelUrl": "https://looma-ads.prigidcollection.workers.dev/?loomaPayRef=dep_a1b2c3d4e5&loomaPayStatus=cancelled",
  "description": "Looma Advertising Prepaid Wallet Deposit",
  "metadata": {
    "advertiserId": "adv_123",
    "depositId": "dep_a1b2c3d4e5",
    "idempotencyKey": "idem_..."
  }
}
```

**Success Response (`200` or `201`):**
```json
{
  "reference": "dep_a1b2c3d4e5",
  "sessionId": "lp_sess_987654",
  "checkoutUrl": "https://looma-pay.prigidcollection.workers.dev/checkout/lp_sess_987654",
  "status": "pending"
}
```

**Rules:**
- `checkoutUrl` is **required** and must be a valid `https://` (or `http://` in local dev) URL.
- `reference` should echo the requested `reference` (or return a stable Looma Pay reference that is used consistently across status checks, refunds, and webhooks).
- After payment completes in the browser, redirect the user to `callbackUrl`; if cancelled, redirect to `cancelUrl`.

---

### B. Verify Payment Status

`GET /api/system/payments/status/:reference`

**Success Response (`200`):**
```json
{
  "reference": "dep_a1b2c3d4e5",
  "status": "paid",
  "paid": true,
  "amountMinor": 25000,
  "currency": "USD",
  "transactionId": "lp_tx_123456"
}
```

**Rules:**
- **Settled states:** `paid: true` (or `verified: true`, or `status` in `"paid" | "succeeded" | "completed"`).
- **Failed states:** `status` in `"failed" | "cancelled" | "expired"` (marks the pending deposit as `failed`).
- **Pending states:** `status: "pending"` with `paid: false`.
- `amountMinor` **must** match the exact integer minor units paid; Looma Ads rejects mismatches with `409 Conflict`.

---

### C. Refund a Payment

`POST /api/system/payments/refund`

**Request Body:**
```json
{
  "reference": "dep_a1b2c3d4e5",
  "amountMinor": 2500,
  "currency": "USD",
  "reason": "Unused prepaid balance refund",
  "idempotencyKey": "rfd_1a2b3c4d5e",
  "metadata": {
    "advertiserId": "adv_123",
    "depositId": "dep_a1b2c3d4e5",
    "refundId": "rfd_1a2b3c4d5e"
  }
}
```

**Success Response (`200` or `201`):**
```json
{
  "refunded": true,
  "status": "refunded",
  "reference": "dep_a1b2c3d4e5",
  "refundReference": "lp_rfd_567890"
}
```

**Rules:**
- Must be **idempotent** on `idempotencyKey`.
- Must support partial refunds up to the original payment's `amountMinor`.
- Considered confirmed when `refunded: true` or `status` is `"refunded" | "succeeded" | "completed"`.

---

### D. Disburse Publisher Payout

`POST /api/system/payouts/disburse`

**Request Body:**
```json
{
  "withdrawalId": "wdr_9f8e7d6c5b",
  "idempotencyKey": "wdr_9f8e7d6c5b",
  "amountMinor": 10000,
  "currency": "USD",
  "payoutMethod": "looma_pay",
  "destination": "LP-SETTLE-ACCOUNT-REF",
  "reason": "Looma Advertising Publisher Settlement",
  "metadata": {
    "publisherId": "pub_123",
    "withdrawalId": "wdr_9f8e7d6c5b"
  }
}
```

**Success Response (`200` or `201`):**
```json
{
  "transferRef": "lp_payout_445566",
  "status": "paid"
}
```

**Rules:**
- Must be **idempotent** on `idempotencyKey` / `withdrawalId` so retries never double-disburse.
- `transferRef` is **required** (non-empty string).

---

## 3. Webhooks (`looma-pay` → `looma-ads`)

- **Endpoint:** `POST https://looma-ads.prigidcollection.workers.dev/api/webhooks/payments/looma_pay`
- **Content-Type:** `application/json`
- **Signature Header (preferred, replay-protected):**
  ```text
  X-Looma-Signature: t=<unix_seconds>,v1=<hex_hmac_sha256>
  ```
  where:
  ```text
  v1 = HMAC_SHA256(key = LOOMA_PAY_WEBHOOK_SECRET, message = "<unix_seconds>.<exact_raw_json_body>")
  ```
  - Timestamp `t` must be within **±300 seconds** of current UTC time.
  - *(Alternate header also accepted: `X-Looma-Signature-256: <hex_hmac_sha256(LOOMA_PAY_WEBHOOK_SECRET, exact_raw_json_body)>`, optionally prefixed with `sha256=`.)*

**Payload Format:**
```json
{
  "id": "evt_lp_01JXYZ...",
  "type": "payment.succeeded",
  "data": {
    "reference": "dep_a1b2c3d4e5",
    "amountMinor": 25000,
    "currency": "USD",
    "advertiserId": "adv_123",
    "withdrawalId": "wdr_9f8e7d6c5b"
  }
}
```

**Handled Event Types:**

| Event `type` | Required `data` fields | Behavior in `looma-ads` |
|---|---|---|
| `payment.succeeded` | `reference`, `amountMinor`, `currency` | Atomically marks matching deposit `completed`, credits advertiser wallet, creates paid invoice & ledger entry (idempotent on `id` and `reference`) |
| `payment.failed` | `reference` | Marks matching `pending` deposit as `failed` |
| `payment.refunded` | `reference` | Marks matching `completed` deposit as `refunded` |
| `payout.completed` | `withdrawalId` | Records settled payout transaction |
| `payout.failed` | `withdrawalId` | Records failed payout and reverts `approved` withdrawal back to `pending` for retry |

**Webhook Responses from `looma-ads`:**
- `200 OK` — Processed, duplicate (idempotent), or unhandled event type (stop retrying).
- `401 Unauthorized` — Missing, invalid, or expired signature.
- `409 Conflict` — `amountMinor` does not match the recorded deposit amount.
- `503 Service Unavailable` — `LOOMA_PAY_WEBHOOK_SECRET` is not configured.

---

## 4. Shared Secrets Required Across Workers

Configure identical values on `looma-pay`, `looma-ads`, and `looma-ads-admin`:

1. `LOOMA_PAY_SYSTEM_KEY` — 32+ byte random secret used in `X-Looma-System-Key`.
2. `LOOMA_PAY_WEBHOOK_SECRET` — 32+ byte random secret used to sign and verify `X-Looma-Signature` webhooks.
