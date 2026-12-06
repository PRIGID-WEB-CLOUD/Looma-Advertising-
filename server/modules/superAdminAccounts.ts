import crypto from 'node:crypto';
import { SUPER_ADMIN_USER_ID } from '../auth';
import type { DbClient } from '../db/postgres';

export async function ensureSuperAdminAdvertiserAccount(
  db: DbClient,
  user: { userId: string; email: string }
): Promise<string> {
  const existing = await db.queryOne<{ id: string }>(
    'SELECT id FROM advertiser_accounts WHERE user_id = ?',
    [user.userId]
  );

  let advertiserId = existing?.id;
  if (!advertiserId) {
    const preferredId =
      user.userId === SUPER_ADMIN_USER_ID
        ? 'adv_super_admin'
        : `adv_super_${user.userId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
    const existingById = await db.queryOne<{ id: string; user_id: string }>(
      'SELECT id, user_id FROM advertiser_accounts WHERE id = ?',
      [preferredId]
    );
    const insertId =
      existingById && existingById.user_id !== user.userId
        ? `adv_super_${crypto.randomUUID().slice(0, 8)}`
        : preferredId;

    await db.execute(
      `INSERT INTO advertiser_accounts
         (id, user_id, company_name, country, currency, verification_status, account_status, billing_email)
       VALUES (?, ?, 'Looma Super Admin', 'US', 'USD', 'verified', 'active', ?)
       ON CONFLICT DO NOTHING`,
      [insertId, user.userId, user.email || 'prigidwebcloud@gmail.com']
    );

    const created = await db.queryOne<{ id: string }>(
      'SELECT id FROM advertiser_accounts WHERE user_id = ?',
      [user.userId]
    );
    if (!created?.id) {
      throw new Error('Failed to provision Super Admin advertiser account');
    }
    advertiserId = created.id;
  }

  const existingWallet = await db.queryOne<{ id: string }>(
    'SELECT id FROM advertiser_wallets WHERE advertiser_id = ?',
    [advertiserId]
  );
  if (!existingWallet) {
    const preferredWalletId =
      advertiserId === 'adv_super_admin'
        ? 'wal_adv_super_admin'
        : `wal_${advertiserId}`;
    const existingWalletById = await db.queryOne<{ id: string; advertiser_id: string }>(
      'SELECT id, advertiser_id FROM advertiser_wallets WHERE id = ?',
      [preferredWalletId]
    );
    const insertWalletId =
      existingWalletById && existingWalletById.advertiser_id !== advertiserId
        ? `wal_${crypto.randomUUID().slice(0, 10)}`
        : preferredWalletId;

    await db.execute(
      `INSERT INTO advertiser_wallets
         (id, advertiser_id, available_micros, reserved_micros, lifetime_deposited_micros, lifetime_spent_micros, currency)
       VALUES (?, ?, 0, 0, 0, 0, 'USD')
       ON CONFLICT DO NOTHING`,
      [insertWalletId, advertiserId]
    );
  }

  return advertiserId;
}

export async function ensureSuperAdminPublisherAccount(
  db: DbClient,
  user: { userId: string }
): Promise<string> {
  const existing = await db.queryOne<{ id: string }>(
    'SELECT id FROM publisher_accounts WHERE user_id = ?',
    [user.userId]
  );

  let publisherId = existing?.id;
  if (!publisherId) {
    const preferredId =
      user.userId === SUPER_ADMIN_USER_ID
        ? 'pub_super_admin'
        : `pub_super_${user.userId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
    const existingById = await db.queryOne<{ id: string; user_id: string }>(
      'SELECT id, user_id FROM publisher_accounts WHERE id = ?',
      [preferredId]
    );
    const insertId =
      existingById && existingById.user_id !== user.userId
        ? `pub_super_${crypto.randomUUID().slice(0, 8)}`
        : preferredId;

    await db.execute(
      `INSERT INTO publisher_accounts
         (id, user_id, organization_name, publisher_type, country, currency, approval_status, traffic_quality_score)
       VALUES (?, ?, 'Looma Super Admin Media', 'third_party', 'US', 'USD', 'approved', 99)
       ON CONFLICT DO NOTHING`,
      [insertId, user.userId]
    );

    const created = await db.queryOne<{ id: string }>(
      'SELECT id FROM publisher_accounts WHERE user_id = ?',
      [user.userId]
    );
    if (!created?.id) {
      throw new Error('Failed to provision Super Admin publisher account');
    }
    publisherId = created.id;
  }

  const existingWallet = await db.queryOne<{ id: string }>(
    'SELECT id FROM publisher_wallets WHERE publisher_id = ?',
    [publisherId]
  );
  if (!existingWallet) {
    const preferredWalletId =
      publisherId === 'pub_super_admin'
        ? 'wal_pub_super_admin'
        : `wal_${publisherId}`;
    const existingWalletById = await db.queryOne<{ id: string; publisher_id: string }>(
      'SELECT id, publisher_id FROM publisher_wallets WHERE id = ?',
      [preferredWalletId]
    );
    const insertWalletId =
      existingWalletById && existingWalletById.publisher_id !== publisherId
        ? `wal_${crypto.randomUUID().slice(0, 10)}`
        : preferredWalletId;

    await db.execute(
      `INSERT INTO publisher_wallets
         (id, publisher_id, estimated_micros, available_micros, pending_micros, lifetime_earned_micros, invalid_deducted_micros, currency)
       VALUES (?, ?, 0, 0, 0, 0, 0, 'USD')
       ON CONFLICT DO NOTHING`,
      [insertWalletId, publisherId]
    );
  }

  return publisherId;
}

export async function ensureSuperAdminPortalAccounts(
  db: DbClient,
  user: { userId: string; email: string }
): Promise<{ advertiserId: string; publisherId: string }> {
  const advertiserId = await ensureSuperAdminAdvertiserAccount(db, user);
  const publisherId = await ensureSuperAdminPublisherAccount(db, user);
  return { advertiserId, publisherId };
}
