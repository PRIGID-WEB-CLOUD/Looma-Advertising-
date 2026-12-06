import test from 'node:test';
import assert from 'node:assert/strict';
import { getDb } from '../db';
import { seedDatabaseIfEmpty } from '../seed';
import {
  evaluateCampaignCompletion,
  minRequiredReserveForCampaign,
  syncFinishedCampaigns,
  syncSingleCampaignCompletionInTx,
} from './campaignLifecycle';
import { withTransaction } from '../db/postgres';

test('minRequiredReserveForCampaign computes correct minimum unit charge across pricing models', () => {
  assert.equal(minRequiredReserveForCampaign('CPC', 1_500_000), 1_500_000);
  assert.equal(minRequiredReserveForCampaign('CPM', 5_000_000), 5_000);
  assert.equal(minRequiredReserveForCampaign('FIXED', 2_000_000), 2_000);
  assert.equal(minRequiredReserveForCampaign('CPM', 100), 1);
});

test('evaluateCampaignCompletion marks expired or budget-exhausted active campaigns as finished', () => {
  // Active within schedule and budget
  assert.deepEqual(
    evaluateCampaignCompletion({
      status: 'active',
      endDate: '2026-12-31',
      pricingModel: 'CPC',
      totalBudgetMicros: 10_000_000,
      spentTotalMicros: 8_000_000,
      maxBidMicros: 1_500_000,
      activeReservedMicros: 0,
      todayUtc: '2026-12-03',
    }),
    { shouldFinish: false }
  );

  // End date passed
  assert.deepEqual(
    evaluateCampaignCompletion({
      status: 'active',
      endDate: '2026-12-02',
      pricingModel: 'CPC',
      totalBudgetMicros: 10_000_000,
      spentTotalMicros: 0,
      maxBidMicros: 1_500_000,
      activeReservedMicros: 0,
      todayUtc: '2026-12-03',
    }),
    { shouldFinish: true, reason: 'end_date_passed' }
  );

  // Remaining total budget cannot cover another click & no active reservation
  assert.deepEqual(
    evaluateCampaignCompletion({
      status: 'active',
      endDate: '2026-12-31',
      pricingModel: 'CPC',
      totalBudgetMicros: 10_000_000,
      spentTotalMicros: 9_000_000,
      maxBidMicros: 1_500_000,
      activeReservedMicros: 0,
      todayUtc: '2026-12-03',
    }),
    { shouldFinish: true, reason: 'budget_exhausted' }
  );

  // Do not finish while an active reservation is in flight
  assert.deepEqual(
    evaluateCampaignCompletion({
      status: 'active',
      endDate: '2026-12-31',
      pricingModel: 'CPC',
      totalBudgetMicros: 10_000_000,
      spentTotalMicros: 9_000_000,
      maxBidMicros: 1_500_000,
      activeReservedMicros: 1_000_000,
      todayUtc: '2026-12-03',
    }),
    { shouldFinish: false }
  );

  // Non-active campaigns stay untouched
  assert.deepEqual(
    evaluateCampaignCompletion({
      status: 'paused',
      endDate: '2020-01-01',
      pricingModel: 'CPC',
      totalBudgetMicros: 10_000_000,
      spentTotalMicros: 10_000_000,
      maxBidMicros: 1_500_000,
      activeReservedMicros: 0,
      todayUtc: '2026-12-03',
    }),
    { shouldFinish: false }
  );
});

test('syncFinishedCampaigns and syncSingleCampaignCompletionInTx transition campaigns to finished in DB', async () => {
  const db = await getDb(':memory:');
  await seedDatabaseIfEmpty(db);

  try {
    // Exhaust cmp_1 budget
    await db.execute(
      `UPDATE campaign_budgets SET spent_total_micros = total_budget_micros WHERE campaign_id = 'cmp_1'`
    );
    // Expire cmp_2 end date
    await db.execute(`UPDATE campaigns SET end_date = '2020-01-01' WHERE id = 'cmp_2'`);

    const single = await withTransaction(db, (tx) => syncSingleCampaignCompletionInTx(tx, 'cmp_1'));
    assert.equal(single.finished, true);
    assert.equal(single.reason, 'budget_exhausted');

    const batch = await syncFinishedCampaigns(db);
    assert.equal(batch.finishedCount, 1);
    assert.deepEqual(batch.finishedCampaignIds, ['cmp_2']);

    const cmp1 = await db.queryOne<{ status: string }>(`SELECT status FROM campaigns WHERE id = 'cmp_1'`);
    const cmp2 = await db.queryOne<{ status: string }>(`SELECT status FROM campaigns WHERE id = 'cmp_2'`);
    const cmp3 = await db.queryOne<{ status: string }>(`SELECT status FROM campaigns WHERE id = 'cmp_3'`);
    assert.equal(cmp1?.status, 'finished');
    assert.equal(cmp2?.status, 'finished');
    assert.equal(cmp3?.status, 'active');
  } finally {
    await db.close();
  }
});
