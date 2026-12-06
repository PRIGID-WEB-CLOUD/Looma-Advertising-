import crypto from 'node:crypto';
import { SUPER_ADMIN_EMAIL, SUPER_ADMIN_USER_ID } from '../auth';
import { withTransaction, type DbClient } from '../db/postgres';
import { ensureSuperAdminPortalAccounts } from './superAdminAccounts';

export const SUPER_ADMIN_ONE_MILLION_USD = 1_000_000;
export const SUPER_ADMIN_ONE_MILLION_MICROS = 1_000_000_000_000;

export const SUPER_ADMIN_ADV_DEPOSIT_IDEM_KEY = 'idem_super_admin_grant_1m_adv_v1';
export const SUPER_ADMIN_PUB_DEPOSIT_IDEM_KEY = 'idem_super_admin_grant_1m_pub_v1';

export interface SuperAdminDepositResult {
  applied: boolean;
  advertiserCredited: boolean;
  publisherCredited: boolean;
  advertiserId?: string;
  publisherId?: string;
  advertiserBalanceMicros?: number;
  publisherBalanceMicros?: number;
}

const inFlightDeposits = new WeakMap<DbClient, Promise<SuperAdminDepositResult>>();

export function ensureSuperAdminOneMillionDeposits(db: DbClient): Promise<SuperAdminDepositResult> {
  const active = inFlightDeposits.get(db);
  if (active) return active;
  const run = runEnsureSuperAdminOneMillionDeposits(db).finally(() => {
    if (inFlightDeposits.get(db) === run) {
      inFlightDeposits.delete(db);
    }
  });
  inFlightDeposits.set(db, run);
  return run;
}

async function runEnsureSuperAdminOneMillionDeposits(db: DbClient): Promise<SuperAdminDepositResult> {
  const superAdmin = await db.queryOne<{ id: string; email: string }>(
    `SELECT u.id, u.email
     FROM users u
     JOIN roles r ON r.id = u.role_id
     WHERE r.name = 'admin'
       AND u.status = 'active'
       AND (u.id = ? OR LOWER(u.email) = ?)
     ORDER BY CASE WHEN LOWER(u.email) = ? THEN 0 ELSE 1 END,
              CASE WHEN u.id = ? THEN 0 ELSE 1 END
     LIMIT 1`,
    [SUPER_ADMIN_USER_ID, SUPER_ADMIN_EMAIL, SUPER_ADMIN_EMAIL, SUPER_ADMIN_USER_ID]
  );

  if (!superAdmin) {
    return { applied: false, advertiserCredited: false, publisherCredited: false };
  }

  const { advertiserId, publisherId } = await ensureSuperAdminPortalAccounts(db, {
    userId: superAdmin.id,
    email: superAdmin.email,
  });

  const existingAdvDep = await db.queryOne<{ id: string }>(
    'SELECT id FROM deposits WHERE idempotency_key = ?',
    [SUPER_ADMIN_ADV_DEPOSIT_IDEM_KEY]
  );
  const existingPubLed = await db.queryOne<{ id: string }>(
    'SELECT id FROM financial_ledger WHERE idempotency_key = ?',
    [SUPER_ADMIN_PUB_DEPOSIT_IDEM_KEY]
  );

  if (existingAdvDep && existingPubLed) {
    const advWal = await db.queryOne<{ available_micros: number }>(
      'SELECT available_micros FROM advertiser_wallets WHERE advertiser_id = ?',
      [advertiserId]
    );
    const pubWal = await db.queryOne<{ available_micros: number }>(
      'SELECT available_micros FROM publisher_wallets WHERE publisher_id = ?',
      [publisherId]
    );
    return {
      applied: false,
      advertiserCredited: false,
      publisherCredited: false,
      advertiserId,
      publisherId,
      advertiserBalanceMicros: Number(advWal?.available_micros ?? 0),
      publisherBalanceMicros: Number(pubWal?.available_micros ?? 0),
    };
  }

  return withTransaction(db, async (tx) => {
    const nowIso = new Date().toISOString();
    let advertiserCredited = false;
    let publisherCredited = false;

    const depId = `dep_sa_1m_${crypto.randomUUID().slice(0, 8)}`;
    const depClaim = await tx.execute(
      `INSERT INTO deposits (id, advertiser_id, provider, provider_ref, idempotency_key, amount_micros, currency, status)
       VALUES (?, ?, 'looma_pay', 'LOOMA-SA-GRANT-1M', ?, ?, 'USD', 'completed')
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [depId, advertiserId, SUPER_ADMIN_ADV_DEPOSIT_IDEM_KEY, SUPER_ADMIN_ONE_MILLION_MICROS]
    );

    if (depClaim.rowCount > 0) {
      await tx.execute(
        `UPDATE advertiser_wallets
         SET available_micros = available_micros + ?,
             lifetime_deposited_micros = lifetime_deposited_micros + ?,
             updated_at = ?
         WHERE advertiser_id = ?`,
        [SUPER_ADMIN_ONE_MILLION_MICROS, SUPER_ADMIN_ONE_MILLION_MICROS, nowIso, advertiserId]
      );

      const updatedAdvWal = (await tx.queryOne<{ id: string; available_micros: number }>(
        'SELECT id, available_micros FROM advertiser_wallets WHERE advertiser_id = ?',
        [advertiserId]
      ))!;

      const invNumber = `LOOMA-INV-SA-1M-${crypto.randomUUID().slice(0, 6).toUpperCase()}`;
      await tx.execute(
        `INSERT INTO invoices (id, advertiser_id, invoice_number, deposit_id, amount_micros, currency, status)
         VALUES (?, ?, ?, ?, ?, 'USD', 'paid')
         ON CONFLICT (invoice_number) DO NOTHING`,
        [`inv_sa_1m_${crypto.randomUUID().slice(0, 8)}`, advertiserId, invNumber, depId, SUPER_ADMIN_ONE_MILLION_MICROS]
      );

      await tx.execute(
        `INSERT INTO financial_ledger
           (id, idempotency_key, account_type, account_id, entry_type, direction, amount_micros, balance_after_micros, currency, reference_type, reference_id, description)
         VALUES (?, ?, 'advertiser_wallet', ?, 'deposit', 'credit', ?, ?, 'USD', 'deposit', ?, ?)
         ON CONFLICT (idempotency_key) DO NOTHING`,
        [
          `led_sa_adv_${crypto.randomUUID().slice(0, 8)}`,
          `${SUPER_ADMIN_ADV_DEPOSIT_IDEM_KEY}_led`,
          updatedAdvWal.id,
          SUPER_ADMIN_ONE_MILLION_MICROS,
          Number(updatedAdvWal.available_micros),
          depId,
          'Super Admin prepaid treasury deposit ($1,000,000.00)',
        ]
      );

      advertiserCredited = true;
    }

    const pubWalRow = (await tx.queryOne<{ id: string }>(
      'SELECT id FROM publisher_wallets WHERE publisher_id = ?',
      [publisherId]
    ))!;

    const pubClaim = await tx.execute(
      `INSERT INTO financial_ledger
         (id, idempotency_key, account_type, account_id, entry_type, direction, amount_micros, balance_after_micros, currency, reference_type, reference_id, description)
       VALUES (?, ?, 'publisher_wallet', ?, 'deposit', 'credit', ?, ?, 'USD', 'admin_grant', 'grant_super_admin_pub_1m', ?)
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [
        `led_sa_pub_${crypto.randomUUID().slice(0, 8)}`,
        SUPER_ADMIN_PUB_DEPOSIT_IDEM_KEY,
        pubWalRow.id,
        SUPER_ADMIN_ONE_MILLION_MICROS,
        SUPER_ADMIN_ONE_MILLION_MICROS,
        'Super Admin publisher wallet treasury deposit ($1,000,000.00)',
      ]
    );

    if (pubClaim.rowCount > 0) {
      await tx.execute(
        `UPDATE publisher_wallets
         SET available_micros = available_micros + ?,
             lifetime_earned_micros = lifetime_earned_micros + ?,
             updated_at = ?
         WHERE publisher_id = ?`,
        [SUPER_ADMIN_ONE_MILLION_MICROS, SUPER_ADMIN_ONE_MILLION_MICROS, nowIso, publisherId]
      );

      const updatedPubWal = (await tx.queryOne<{ available_micros: number }>(
        'SELECT available_micros FROM publisher_wallets WHERE id = ?',
        [pubWalRow.id]
      ))!;

      await tx.execute(
        'UPDATE financial_ledger SET balance_after_micros = ? WHERE idempotency_key = ?',
        [Number(updatedPubWal.available_micros), SUPER_ADMIN_PUB_DEPOSIT_IDEM_KEY]
      );

      publisherCredited = true;
    }

    const finalAdvWal = await tx.queryOne<{ available_micros: number }>(
      'SELECT available_micros FROM advertiser_wallets WHERE advertiser_id = ?',
      [advertiserId]
    );
    const finalPubWal = await tx.queryOne<{ available_micros: number }>(
      'SELECT available_micros FROM publisher_wallets WHERE publisher_id = ?',
      [publisherId]
    );

    return {
      applied: advertiserCredited || publisherCredited,
      advertiserCredited,
      publisherCredited,
      advertiserId,
      publisherId,
      advertiserBalanceMicros: Number(finalAdvWal?.available_micros ?? 0),
      publisherBalanceMicros: Number(finalPubWal?.available_micros ?? 0),
    };
  });
}
