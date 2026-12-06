import crypto from 'node:crypto';
import { type DbClient, withTransaction } from '../db/postgres';
import type { PricingModel } from '../engine';

export type CampaignCompletionReason = 'end_date_passed' | 'budget_exhausted';

export function minRequiredReserveForCampaign(pricingModel: PricingModel | string, maxBidMicros: number): number {
  const safeBid = Math.max(0, Math.round(Number(maxBidMicros) || 0));
  if (pricingModel === 'CPM' || pricingModel === 'FIXED') {
    return Math.max(1, Math.round(safeBid / 1000));
  }
  return Math.max(1, safeBid);
}

export function evaluateCampaignCompletion(input: {
  status: string;
  endDate: string;
  pricingModel: PricingModel | string;
  totalBudgetMicros: number;
  spentTotalMicros: number;
  maxBidMicros: number;
  activeReservedMicros: number;
  todayUtc?: string;
}): { shouldFinish: boolean; reason?: CampaignCompletionReason } {
  if (input.status !== 'active') {
    return { shouldFinish: false };
  }

  const todayUtc = input.todayUtc || new Date().toISOString().slice(0, 10);
  if (input.endDate && input.endDate < todayUtc) {
    return { shouldFinish: true, reason: 'end_date_passed' };
  }

  const remainingTotal = Number(input.totalBudgetMicros) - Number(input.spentTotalMicros);
  const minReserve = minRequiredReserveForCampaign(input.pricingModel, input.maxBidMicros);
  if (remainingTotal < minReserve && Number(input.activeReservedMicros || 0) <= 0) {
    return { shouldFinish: true, reason: 'budget_exhausted' };
  }

  return { shouldFinish: false };
}

export async function syncSingleCampaignCompletionInTx(
  tx: DbClient,
  campaignId: string,
  nowIso = new Date().toISOString()
): Promise<{ finished: boolean; reason?: CampaignCompletionReason }> {
  const row = await tx.queryOne<{
    id: string;
    status: string;
    end_date: string;
    pricing_model: string;
    total_budget_micros: number;
    spent_total_micros: number;
    max_bid_micros: number;
    advertiser_id: string;
    name: string;
  }>(
    `SELECT c.id, c.status, c.end_date, c.pricing_model, c.advertiser_id, c.name,
            b.total_budget_micros, b.spent_total_micros, b.max_bid_micros
     FROM campaigns c
     JOIN campaign_budgets b ON b.campaign_id = c.id
     WHERE c.id = ?`,
    [campaignId]
  );

  if (!row || row.status !== 'active') {
    return { finished: false };
  }

  const resvRow = await tx.queryOne<{ active_reserved: number }>(
    `SELECT COALESCE(SUM(amount_micros), 0) AS active_reserved
     FROM budget_reservations
     WHERE campaign_id = ? AND status = 'active' AND expires_at >= ?`,
    [campaignId, nowIso]
  );

  const check = evaluateCampaignCompletion({
    status: row.status,
    endDate: row.end_date,
    pricingModel: row.pricing_model,
    totalBudgetMicros: Number(row.total_budget_micros),
    spentTotalMicros: Number(row.spent_total_micros),
    maxBidMicros: Number(row.max_bid_micros),
    activeReservedMicros: Number(resvRow?.active_reserved ?? 0),
    todayUtc: nowIso.slice(0, 10),
  });

  if (!check.shouldFinish || !check.reason) {
    return { finished: false };
  }

  const upd = await tx.execute(
    `UPDATE campaigns
     SET status = 'finished', updated_at = ?
     WHERE id = ? AND status = 'active'`,
    [nowIso, campaignId]
  );

  if (upd.rowCount === 0) {
    return { finished: false };
  }

  await tx.execute(
    `INSERT INTO event_logs (id, event_type, entity_type, entity_id, payload_json)
     VALUES (?, 'campaign_finished', 'campaign', ?, ?)`,
    [
      `evt_${crypto.randomUUID().slice(0, 12)}`,
      campaignId,
      JSON.stringify({
        reason: check.reason,
        spentTotalMicros: Number(row.spent_total_micros),
        totalBudgetMicros: Number(row.total_budget_micros),
        endDate: row.end_date,
      }),
    ]
  );

  return { finished: true, reason: check.reason };
}

export async function syncFinishedCampaigns(
  db: DbClient,
  nowIso = new Date().toISOString()
): Promise<{ finishedCount: number; finishedCampaignIds: string[] }> {
  const activeRows = await db.query<{
    id: string;
    status: string;
    end_date: string;
    pricing_model: string;
    total_budget_micros: number;
    spent_total_micros: number;
    max_bid_micros: number;
    active_reserved: number;
  }>(
    `SELECT c.id, c.status, c.end_date, c.pricing_model,
            b.total_budget_micros, b.spent_total_micros, b.max_bid_micros,
            COALESCE(
              (SELECT SUM(r.amount_micros)
               FROM budget_reservations r
               WHERE r.campaign_id = c.id AND r.status = 'active' AND r.expires_at >= ?),
              0
            ) AS active_reserved
     FROM campaigns c
     JOIN campaign_budgets b ON b.campaign_id = c.id
     WHERE c.status = 'active'`,
    [nowIso]
  );

  const todayUtc = nowIso.slice(0, 10);
  const toFinish: Array<{ id: string; reason: CampaignCompletionReason }> = [];

  for (const row of activeRows) {
    const check = evaluateCampaignCompletion({
      status: row.status,
      endDate: row.end_date,
      pricingModel: row.pricing_model,
      totalBudgetMicros: Number(row.total_budget_micros),
      spentTotalMicros: Number(row.spent_total_micros),
      maxBidMicros: Number(row.max_bid_micros),
      activeReservedMicros: Number(row.active_reserved ?? 0),
      todayUtc,
    });
    if (check.shouldFinish && check.reason) {
      toFinish.push({ id: row.id, reason: check.reason });
    }
  }

  if (toFinish.length === 0) {
    return { finishedCount: 0, finishedCampaignIds: [] };
  }

  const finishedCampaignIds: string[] = [];
  await withTransaction(db, async (tx) => {
    for (const item of toFinish) {
      const res = await syncSingleCampaignCompletionInTx(tx, item.id, nowIso);
      if (res.finished) {
        finishedCampaignIds.push(item.id);
      }
    }
  });

  return { finishedCount: finishedCampaignIds.length, finishedCampaignIds };
}
