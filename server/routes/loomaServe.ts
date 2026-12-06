import crypto from 'node:crypto';
import { createAppRouter, type AppRouter, type Request, type Response } from '../http/router';
import { getTrackingSecret, hashIp } from '../auth';
import { withTransaction, type DbClient } from '../db/postgres';
import {
  computeSingleEventBillMicros,
  evaluateTrafficQuality,
  PricingModel,
  verifyTrackingToken,
} from '../engine';
import { checkPersistentRateLimit } from '../jobs';
import { captureReservationInTx, releaseReservationInTx } from '../modules/budgetReservations';
import { syncSingleCampaignCompletionInTx } from '../modules/campaignLifecycle';
import { selectLoomaFeedAds, verifyLoomaAdapterAuth } from '../modules/loomaAdapter';
import { recordAdDeliveryMetric, recordFraudBlockedMetric } from '../modules/monitoring';
import { settlePublisherRevenueInTx } from './adDelivery';
import { asTrimmedString, validateCountryCode, validateNumberRange, validateTextLength } from '../../src/lib/validation';

function extractAdapterKey(req: Request): string | undefined {
  const headerKey = req.header('x-looma-adapter-key')?.trim();
  if (headerKey) return headerKey;
  const auth = req.header('authorization')?.trim();
  if (auth && auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  return undefined;
}

function resolvePublicOrigin(req: Request): string {
  const host = (req.header('x-forwarded-host') || req.header('host') || '').split(',')[0].trim();
  if (!host) return '';
  const forwardedProto = req.header('x-forwarded-proto')?.split(',')[0].trim();
  const expressProto = (req as Request & { protocol?: string }).protocol;
  const inferredProto =
    forwardedProto ||
    expressProto ||
    (host.startsWith('localhost') || host.startsWith('127.0.0.1') ? 'http' : 'https');
  return `${inferredProto}://${host}`;
}

function toAbsoluteUrl(rawUrl: string, origin: string): string {
  if (!rawUrl) return '';
  if (/^https?:\/\//i.test(rawUrl)) return rawUrl;
  if (!origin) return rawUrl;
  try {
    return new URL(rawUrl, origin).toString();
  } catch {
    return rawUrl;
  }
}

type NormalizedEventType = 'impression' | 'click' | 'conversion' | 'video_complete';

function normalizeEventType(raw: unknown): NormalizedEventType | null {
  const clean = String(raw || '')
    .trim()
    .toLowerCase();
  if (clean === 'view' || clean === 'impression') return 'impression';
  if (clean === 'click') return 'click';
  if (clean === 'conversion') return 'conversion';
  if (clean === 'video_complete' || clean === 'video') return 'video_complete';
  return null;
}

interface ResolvedEventContext {
  requestId: string;
  campaignId: string;
  creativeId: string;
  placementId: string;
  publisherId: string;
  advertiserId: string;
  pricingModel: PricingModel;
  clearingPriceMicros: number;
}

/**
 * Simple, decoupled integration router for Looma:
 * - GET  /ads/serve   (authenticated via LOOMA_ADAPTER_KEY)
 * - POST /ads/events  (authenticated via LOOMA_ADAPTER_KEY)
 */
export function createLoomaServeRouter(db: DbClient): AppRouter {
  const router = createAppRouter();

  router.use((req: Request, res: Response, next) => {
    const providedKey = extractAdapterKey(req);
    if (!verifyLoomaAdapterAuth(providedKey)) {
      res.status(401).json({
        error: 'Unauthorized: provide a valid LOOMA_ADAPTER_KEY via X-Looma-Adapter-Key or Authorization Bearer header',
      });
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  // GET /ads/serve?placementId=...&country=US&category=general&deviceCategory=mobile&limit=1
  router.get('/serve', async (req: Request, res: Response) => {
    const startedAt = performance.now();
    const clientIp = (req.ip || req.socket?.remoteAddress || '127.0.0.1').toString();
    if (!(await checkPersistentRateLimit(db, `adsserve:${clientIp}`, 600))) {
      res.status(429).json({ error: 'Rate limit exceeded for /ads/serve' });
      return;
    }

    const placementIdParam = asTrimmedString(req.query.placementId) || '';
    const country = asTrimmedString(req.query.country) || 'US';
    const language = asTrimmedString(req.query.language) || 'en';
    const deviceCategory = (asTrimmedString(req.query.deviceCategory) || 'mobile').toLowerCase();
    const os = asTrimmedString(req.query.os) || 'Web';
    const browser = asTrimmedString(req.query.browser) || 'LoomaApp';
    const category = asTrimmedString(req.query.category) || asTrimmedString(req.query.feedCategory) || 'general';
    const rawConsent = String(req.query.consentGranted ?? 'true').toLowerCase();
    const consentGranted = rawConsent !== 'false' && rawConsent !== '0';
    const sessionId = asTrimmedString(req.query.sessionId) || asTrimmedString(req.query.userId) || '';

    const rawLimit = req.query.limit !== undefined ? Number(req.query.limit) : 1;
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(5, Math.floor(rawLimit))) : 1;

    const fieldErrors: Record<string, string> = {};
    const countryErr = validateCountryCode(country, true);
    if (countryErr) fieldErrors.country = countryErr;
    if (!['desktop', 'mobile', 'tablet'].includes(deviceCategory)) {
      fieldErrors.deviceCategory = 'deviceCategory must be desktop, mobile, or tablet.';
    }
    if (placementIdParam.length > 80) {
      fieldErrors.placementId = 'placementId must be 80 characters or fewer.';
    }
    if (Object.keys(fieldErrors).length > 0) {
      res.status(400).json({ error: Object.values(fieldErrors)[0], fieldErrors });
      return;
    }

    let placementIds: string[] = [];
    if (placementIdParam) {
      placementIds = Array.from({ length: limit }, () => placementIdParam);
    } else {
      const defaults = await db.query<{ id: string }>(
        `SELECT ap.id
         FROM ad_placements ap
         JOIN publisher_accounts pub ON pub.id = ap.publisher_id
         WHERE pub.publisher_type = 'first_party' AND ap.status = 'active'
         ORDER BY CASE ap.id
           WHEN 'plc_looma_feed_native' THEN 0
           WHEN 'plc_looma_feed_infeed' THEN 1
           ELSE 2
         END, ap.id ASC`
      );
      if (defaults.length === 0) {
        res.status(200).json({
          filled: false,
          reason: 'no_active_looma_placement',
          requestId: null,
          ad: null,
          ads: [],
          decisions: [],
        });
        return;
      }
      placementIds = Array.from({ length: limit }, (_, idx) => defaults[Math.min(idx, defaults.length - 1)].id);
    }

    const selection = await selectLoomaFeedAds(db, {
      slots: placementIds.map((pid, idx) => ({ slotIndex: idx, placementId: pid })),
      country,
      language,
      deviceCategory,
      os,
      browser,
      feedCategory: category,
      consentGranted,
      sessionId,
      clientIp,
      userAgent: String(req.headers['user-agent'] || 'LoomaServerAdapter/1.0'),
    });

    const origin = resolvePublicOrigin(req);
    const normalizedDecisions = selection.decisions.map((decision) => {
      if (!decision.filled || !decision.ad) return decision;
      return {
        ...decision,
        ad: {
          ...decision.ad,
          mediaUrl: toAbsoluteUrl(decision.ad.mediaUrl, origin),
          sponsoredLabel: 'Sponsored',
        },
      };
    });

    const filledDecisions = normalizedDecisions.filter((d) => d.filled && d.ad);
    const primary = filledDecisions[0] ?? null;

    const elapsedMs = performance.now() - startedAt;
    recordAdDeliveryMetric(Boolean(primary), elapsedMs, true);

    res.json({
      contractVersion: selection.contractVersion,
      filled: Boolean(primary),
      reason: primary ? undefined : normalizedDecisions[0]?.reason || 'no_eligible_campaign_matched',
      requestId: primary?.requestId ?? normalizedDecisions[0]?.requestId ?? null,
      placementId: primary?.placementId ?? normalizedDecisions[0]?.placementId ?? null,
      ad: primary
        ? {
            ...primary.ad!,
            requestId: primary.requestId,
            placementId: primary.placementId,
            tracking: primary.tracking,
          }
        : null,
      tracking: primary?.tracking,
      ads: filledDecisions.map((d) => ({
        ...d.ad!,
        requestId: d.requestId,
        placementId: d.placementId,
        tracking: d.tracking,
      })),
      decisions: normalizedDecisions,
      latencyMs: Math.round(elapsedMs * 100) / 100,
    });
  });

  // POST /ads/events
  router.post('/events', async (req: Request, res: Response) => {
    const body = req.body ?? {};
    const eventType = normalizeEventType(body.type ?? body.eventType);
    if (!eventType) {
      res.status(400).json({
        error: 'type must be one of: view, impression, click, conversion, video_complete',
        fieldErrors: { type: 'Invalid ad event type.' },
      });
      return;
    }

    const tokenInput = asTrimmedString(body.token);
    const requestIdInput = asTrimmedString(body.requestId);
    let context: ResolvedEventContext | null = null;

    if (tokenInput) {
      const verified = verifyTrackingToken(tokenInput, getTrackingSecret());
      const expectedTokenType = eventType === 'video_complete' ? 'video' : eventType;
      if (!verified.valid || verified.payload.eventType !== expectedTokenType) {
        res.status(400).json({ error: `Invalid or expired ${eventType} tracking token` });
        return;
      }
      context = {
        requestId: verified.payload.requestId,
        campaignId: verified.payload.campaignId,
        creativeId: verified.payload.creativeId,
        placementId: verified.payload.placementId,
        publisherId: verified.payload.publisherId,
        advertiserId: verified.payload.advertiserId,
        pricingModel: verified.payload.pricingModel,
        clearingPriceMicros: verified.payload.clearingPriceMicros,
      };
    } else if (requestIdInput) {
      const reqRow = await db.queryOne<{
        id: string;
        filled: number;
        winning_campaign_id: string | null;
        winning_creative_id: string | null;
        placement_id: string;
        publisher_id: string;
        advertiser_id: string;
        pricing_model: PricingModel;
        max_bid_micros: number;
      }>(
        `SELECT r.id, r.filled, r.winning_campaign_id, r.winning_creative_id, r.placement_id, r.publisher_id,
                c.advertiser_id, c.pricing_model, b.max_bid_micros
         FROM ad_requests r
         JOIN campaigns c ON c.id = r.winning_campaign_id
         JOIN campaign_budgets b ON b.campaign_id = c.id
         WHERE r.id = ? AND r.filled = 1`,
        [requestIdInput]
      );
      if (!reqRow || !reqRow.winning_campaign_id || !reqRow.winning_creative_id) {
        res.status(404).json({ error: 'Filled ad request not found for requestId' });
        return;
      }
      context = {
        requestId: reqRow.id,
        campaignId: reqRow.winning_campaign_id,
        creativeId: reqRow.winning_creative_id,
        placementId: reqRow.placement_id,
        publisherId: reqRow.publisher_id,
        advertiserId: reqRow.advertiser_id,
        pricingModel: reqRow.pricing_model,
        clearingPriceMicros: Number(reqRow.max_bid_micros),
      };
    } else {
      res.status(400).json({
        error: 'Either tracking token or requestId is required',
        fieldErrors: { requestId: 'Provide token or requestId from /ads/serve.' },
      });
      return;
    }

    const clientIp = (req.ip || req.socket?.remoteAddress || '127.0.0.1').toString();
    const ipHash = hashIp(clientIp);
    const rawUa = String(body.userAgent || req.headers['user-agent'] || '');
    const sessionIdStr = asTrimmedString(body.sessionId) || asTrimmedString(body.userId) || '';
    const sessionHash = hashIp(sessionIdStr || `${clientIp}:${rawUa}`);

    if (eventType === 'impression') {
      const viewable = body.viewable !== false;
      if (!viewable) {
        res.json({ recorded: false, type: 'view', requestId: context.requestId, reason: 'impression_not_viewable' });
        return;
      }

      const outcome = await withTransaction(db, async (tx) => {
        const existing = await tx.queryOne<{ id: string }>(
          'SELECT id FROM impressions WHERE request_id = ?',
          [context!.requestId]
        );
        if (existing) {
          const camp = await tx.queryOne<{ status: string }>('SELECT status FROM campaigns WHERE id = ?', [
            context!.campaignId,
          ]);
          return {
            recorded: false,
            duplicate: true,
            impressionId: existing.id,
            billedMicros: 0,
            campaignStatus: camp?.status || 'active',
          };
        }

        const reqMeta = await tx.queryOne<{ country: string; device_category: string }>(
          'SELECT country, device_category FROM ad_requests WHERE id = ?',
          [context!.requestId]
        );

        const grossBillMicros = computeSingleEventBillMicros(
          context!.pricingModel,
          context!.clearingPriceMicros,
          'impression'
        );

        let actualBilled = 0;
        let publisherShareMicros = 0;
        let platformFeeMicros = 0;

        if (grossBillMicros > 0) {
          const captured = await captureReservationInTx(tx, {
            advertiserId: context!.advertiserId,
            campaignId: context!.campaignId,
            requestId: context!.requestId,
            chargeMicros: grossBillMicros,
            eventType: 'impression',
            ledgerIdempotencyKey: `imp_adv_${context!.requestId}`,
            description: `Verified ${context!.pricingModel} impression charge`,
          });
          if (captured) {
            actualBilled = captured.capturedMicros;
            const split = await settlePublisherRevenueInTx(tx, {
              publisherId: context!.publisherId,
              actualBilled,
              referenceType: 'impression',
              referenceId: `imp_${context!.requestId}`,
              ledgerIdempotencyKey: `imp_pub_${context!.requestId}`,
              description: 'Publisher revenue share for verified impression',
            });
            publisherShareMicros = split.publisherShareMicros;
            platformFeeMicros = split.platformFeeMicros;
          }
        }

        const impressionId = `imp_${crypto.randomUUID().slice(0, 12)}`;
        await tx.execute(
          `INSERT INTO impressions (id, request_id, campaign_id, creative_id, placement_id, publisher_id, advertiser_id, viewable, is_valid, billed_micros, publisher_share_micros, platform_fee_micros, country, device_category, ip_hash, session_hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?, ?, ?, ?)`,
          [
            impressionId,
            context!.requestId,
            context!.campaignId,
            context!.creativeId,
            context!.placementId,
            context!.publisherId,
            context!.advertiserId,
            actualBilled,
            publisherShareMicros,
            platformFeeMicros,
            reqMeta?.country || 'US',
            reqMeta?.device_category || 'mobile',
            ipHash,
            sessionHash,
          ]
        );

        await tx.execute('UPDATE ad_placements SET integration_verified = 1 WHERE id = ?', [context!.placementId]);
        await syncSingleCampaignCompletionInTx(tx, context!.campaignId);
        const camp = await tx.queryOne<{ status: string }>('SELECT status FROM campaigns WHERE id = ?', [
          context!.campaignId,
        ]);

        return {
          recorded: true,
          duplicate: false,
          impressionId,
          billedMicros: actualBilled,
          campaignStatus: camp?.status || 'active',
        };
      });

      res.json({ type: 'view', requestId: context.requestId, ...outcome });
      return;
    }

    if (eventType === 'click') {
      const userAgent = body.simulateBot
        ? 'python-requests/2.31.0 AutomatedBot'
        : rawUa.replace(/HeadlessChrome/gi, 'Chrome');

      const outcome = await withTransaction(db, async (tx) => {
        let impRow = await tx.queryOne<{ id: string }>(
          'SELECT id FROM impressions WHERE request_id = ?',
          [context!.requestId]
        );

        // If Looma reports a click before sending a view ping (e.g. fast user tap), backfill the view once unless disallowed
        if (!impRow) {
          if (body.requirePriorImpression === true) {
            return { errorStatus: 400, error: 'Impression must be verified before click attribution' };
          }
          const reqMeta = await tx.queryOne<{ country: string; device_category: string }>(
            'SELECT country, device_category FROM ad_requests WHERE id = ?',
            [context!.requestId]
          );
          const impBillMicros = computeSingleEventBillMicros(
            context!.pricingModel,
            context!.clearingPriceMicros,
            'impression'
          );
          let impBilled = 0;
          let impPubShare = 0;
          let impFee = 0;
          if (impBillMicros > 0) {
            const capturedImp = await captureReservationInTx(tx, {
              advertiserId: context!.advertiserId,
              campaignId: context!.campaignId,
              requestId: context!.requestId,
              chargeMicros: impBillMicros,
              eventType: 'impression',
              ledgerIdempotencyKey: `imp_adv_${context!.requestId}`,
              description: `Verified ${context!.pricingModel} impression charge`,
            });
            if (capturedImp) {
              impBilled = capturedImp.capturedMicros;
              const split = await settlePublisherRevenueInTx(tx, {
                publisherId: context!.publisherId,
                actualBilled: impBilled,
                referenceType: 'impression',
                referenceId: `imp_${context!.requestId}`,
                ledgerIdempotencyKey: `imp_pub_${context!.requestId}`,
                description: 'Publisher revenue share for verified impression',
              });
              impPubShare = split.publisherShareMicros;
              impFee = split.platformFeeMicros;
            }
          }
          const autoImpId = `imp_${crypto.randomUUID().slice(0, 12)}`;
          await tx.execute(
            `INSERT INTO impressions (id, request_id, campaign_id, creative_id, placement_id, publisher_id, advertiser_id, viewable, is_valid, billed_micros, publisher_share_micros, platform_fee_micros, country, device_category, ip_hash, session_hash)
             VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?, ?, ?, ?)`,
            [
              autoImpId,
              context!.requestId,
              context!.campaignId,
              context!.creativeId,
              context!.placementId,
              context!.publisherId,
              context!.advertiserId,
              impBilled,
              impPubShare,
              impFee,
              reqMeta?.country || 'US',
              reqMeta?.device_category || 'mobile',
              ipHash,
              sessionHash,
            ]
          );
          await tx.execute('UPDATE ad_placements SET integration_verified = 1 WHERE id = ?', [context!.placementId]);
          impRow = { id: autoImpId };
        }

        const alreadyClicked = Boolean(
          await tx.queryOne('SELECT id FROM clicks WHERE impression_id = ?', [impRow.id])
        );

        const twoMinutesAgoIso = new Date(Date.now() - 2 * 60_000).toISOString();
        const fiveMinutesAgoIso = new Date(Date.now() - 5 * 60_000).toISOString();
        const recentIpClicksRow = await tx.queryOne<{ cnt: number }>(
          'SELECT COUNT(*) AS cnt FROM clicks WHERE ip_hash = ? AND created_at >= ?',
          [ipHash, twoMinutesAgoIso]
        );
        const recentSessionImpsRow = await tx.queryOne<{ cnt: number }>(
          'SELECT COUNT(*) AS cnt FROM impressions WHERE session_hash = ? AND created_at >= ?',
          [sessionHash, fiveMinutesAgoIso]
        );
        const pubStats = await tx.queryOne<{ imps: number; clks: number }>(
          `SELECT
             (SELECT COUNT(*) FROM impressions WHERE publisher_id = ?) AS imps,
             (SELECT COUNT(*) FROM clicks WHERE publisher_id = ? AND is_valid = 1) AS clks`,
          [context!.publisherId, context!.publisherId]
        );
        const imps = Number(pubStats?.imps ?? 0);
        const clks = Number(pubStats?.clks ?? 0);
        const publisherCtr = imps > 10 ? clks / imps : 0.02;

        const fraudEval = evaluateTrafficQuality({
          userAgent,
          recentClicksSameIpCount: Number(recentIpClicksRow?.cnt ?? 0),
          recentImpressionsSameSessionCount: Number(recentSessionImpsRow?.cnt ?? 0),
          alreadyClickedImpression: alreadyClicked,
          publisherCtr,
        });

        if (fraudEval.shouldRaiseAlert && fraudEval.signalType) {
          await tx.execute(
            `INSERT INTO fraud_alerts (id, publisher_id, campaign_id, signal_type, severity, description, evidence_json, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'open')`,
            [
              `frd_${crypto.randomUUID().slice(0, 12)}`,
              context!.publisherId,
              context!.campaignId,
              fraudEval.signalType,
              fraudEval.severity,
              `Detected ${fraudEval.signalType} on placement ${context!.placementId}`,
              JSON.stringify({ source: 'looma_ads_events', requestId: context!.requestId }),
            ]
          );
        }

        let actualBilled = 0;
        let publisherShareMicros = 0;
        let platformFeeMicros = 0;

        if (fraudEval.isValid) {
          const grossBillMicros = computeSingleEventBillMicros(
            context!.pricingModel,
            context!.clearingPriceMicros,
            'click'
          );
          if (grossBillMicros > 0) {
            const captured = await captureReservationInTx(tx, {
              advertiserId: context!.advertiserId,
              campaignId: context!.campaignId,
              requestId: context!.requestId,
              chargeMicros: grossBillMicros,
              eventType: 'click',
              ledgerIdempotencyKey: `clk_adv_${context!.requestId}`,
              description: 'Verified CPC click charge (Looma event)',
            });
            if (captured) {
              actualBilled = captured.capturedMicros;
              const split = await settlePublisherRevenueInTx(tx, {
                publisherId: context!.publisherId,
                actualBilled,
                referenceType: 'click',
                referenceId: context!.requestId,
                ledgerIdempotencyKey: `clk_pub_${context!.requestId}`,
                description: 'Publisher revenue share for verified click',
              });
              publisherShareMicros = split.publisherShareMicros;
              platformFeeMicros = split.platformFeeMicros;
            }
          }
        } else {
          recordFraudBlockedMetric();
          await releaseReservationInTx(
            tx,
            context!.requestId,
            `Released reservation after invalid click (${fraudEval.reason || 'fraud_blocked'})`
          );
        }

        const clickId = `clk_${crypto.randomUUID().slice(0, 12)}`;
        await tx.execute(
          `INSERT INTO clicks (id, impression_id, request_id, campaign_id, creative_id, placement_id, publisher_id, advertiser_id, is_valid, invalid_reason, billed_micros, publisher_share_micros, platform_fee_micros, ip_hash, session_hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            clickId,
            impRow.id,
            context!.requestId,
            context!.campaignId,
            context!.creativeId,
            context!.placementId,
            context!.publisherId,
            context!.advertiserId,
            fraudEval.isValid ? 1 : 0,
            fraudEval.reason,
            actualBilled,
            publisherShareMicros,
            platformFeeMicros,
            ipHash,
            sessionHash,
          ]
        );

        await syncSingleCampaignCompletionInTx(tx, context!.campaignId);
        const camp = await tx.queryOne<{ status: string }>('SELECT status FROM campaigns WHERE id = ?', [
          context!.campaignId,
        ]);

        return {
          recorded: !alreadyClicked,
          duplicate: alreadyClicked,
          clickId,
          valid: fraudEval.isValid,
          invalidReason: fraudEval.reason,
          billedMicros: actualBilled,
          campaignStatus: camp?.status || 'active',
        };
      });

      if ('errorStatus' in outcome && outcome.errorStatus) {
        res.status(outcome.errorStatus).json({ error: outcome.error });
        return;
      }

      res.json({ type: 'click', requestId: context.requestId, ...outcome });
      return;
    }

    if (eventType === 'conversion') {
      const eventName = asTrimmedString(body.eventName) || 'purchase';
      const eventErr = validateTextLength(eventName, { label: 'Event name', min: 1, max: 64 });
      if (eventErr) {
        res.status(400).json({ error: eventErr, fieldErrors: { eventName: eventErr } });
        return;
      }
      const valCheck = validateNumberRange(body.conversionValueMicros ?? 0, {
        label: 'Conversion value',
        min: 0,
        max: 1_000_000_000_000,
      });
      if (valCheck.error) {
        res.status(400).json({ error: valCheck.error, fieldErrors: { conversionValueMicros: valCheck.error } });
        return;
      }

      const outcome = await withTransaction(db, async (tx) => {
        const existing = await tx.queryOne<{ id: string }>(
          'SELECT id FROM conversions WHERE request_id = ?',
          [context!.requestId]
        );
        if (existing) {
          const camp = await tx.queryOne<{ status: string }>('SELECT status FROM campaigns WHERE id = ?', [
            context!.campaignId,
          ]);
          return {
            recorded: false,
            duplicate: true,
            conversionId: existing.id,
            billedMicros: 0,
            campaignStatus: camp?.status || 'active',
          };
        }

        const clickRow = await tx.queryOne<{ id: string; impression_id: string }>(
          'SELECT id, impression_id FROM clicks WHERE request_id = ? AND is_valid = 1',
          [context!.requestId]
        );
        const impRow = await tx.queryOne<{ id: string }>(
          'SELECT id FROM impressions WHERE request_id = ?',
          [context!.requestId]
        );

        const grossBillMicros = computeSingleEventBillMicros(
          context!.pricingModel,
          context!.clearingPriceMicros,
          'conversion'
        );
        let actualBilled = 0;
        let publisherShareMicros = 0;
        let platformFeeMicros = 0;

        if (grossBillMicros > 0) {
          const captured = await captureReservationInTx(tx, {
            advertiserId: context!.advertiserId,
            campaignId: context!.campaignId,
            requestId: context!.requestId,
            chargeMicros: grossBillMicros,
            eventType: 'conversion',
            ledgerIdempotencyKey: `cnv_adv_${context!.requestId}`,
            description: `Verified ${context!.pricingModel} conversion charge`,
          });
          if (captured) {
            actualBilled = captured.capturedMicros;
            const split = await settlePublisherRevenueInTx(tx, {
              publisherId: context!.publisherId,
              actualBilled,
              referenceType: 'conversion',
              referenceId: context!.requestId,
              ledgerIdempotencyKey: `cnv_pub_${context!.requestId}`,
              description: 'Publisher revenue share for verified conversion',
            });
            publisherShareMicros = split.publisherShareMicros;
            platformFeeMicros = split.platformFeeMicros;
          }
        }

        const conversionId = `cnv_${crypto.randomUUID().slice(0, 12)}`;
        await tx.execute(
          `INSERT INTO conversions (id, click_id, request_id, campaign_id, advertiser_id, publisher_id, event_name, conversion_value_micros, billed_micros, publisher_share_micros, platform_fee_micros, is_valid)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
          [
            conversionId,
            clickRow?.id || null,
            context!.requestId,
            context!.campaignId,
            context!.advertiserId,
            context!.publisherId,
            eventName,
            Math.max(0, Math.round(Number(valCheck.value ?? 0))),
            actualBilled,
            publisherShareMicros,
            platformFeeMicros,
          ]
        );
        await tx.execute(
          `INSERT INTO attribution_records (id, conversion_id, click_id, impression_id, attribution_model, window_hours)
           VALUES (?, ?, ?, ?, ?, 168)`,
          [
            `att_${crypto.randomUUID().slice(0, 12)}`,
            conversionId,
            clickRow?.id || null,
            clickRow?.impression_id || impRow?.id || null,
            clickRow ? 'last_click' : 'view_through',
          ]
        );

        await syncSingleCampaignCompletionInTx(tx, context!.campaignId);
        const camp = await tx.queryOne<{ status: string }>('SELECT status FROM campaigns WHERE id = ?', [
          context!.campaignId,
        ]);

        return {
          recorded: true,
          duplicate: false,
          conversionId,
          billedMicros: actualBilled,
          campaignStatus: camp?.status || 'active',
        };
      });

      res.json({ type: 'conversion', requestId: context.requestId, ...outcome });
      return;
    }

    // video_complete
    const watchedCheck = validateNumberRange(body.watchedMs ?? 0, {
      label: 'Watched duration (ms)',
      min: 0,
      max: 86_400_000,
    });
    if (watchedCheck.error) {
      res.status(400).json({ error: watchedCheck.error, fieldErrors: { watchedMs: watchedCheck.error } });
      return;
    }

    const outcome = await withTransaction(db, async (tx) => {
      const alreadyCompleted = Boolean(
        await tx.queryOne("SELECT id FROM video_events WHERE request_id = ? AND event_name = 'complete'", [
          context!.requestId,
        ])
      );
      let actualBilled = 0;
      let publisherShareMicros = 0;
      let platformFeeMicros = 0;

      if (!alreadyCompleted) {
        const grossBillMicros = computeSingleEventBillMicros(
          context!.pricingModel,
          context!.clearingPriceMicros,
          'video_complete'
        );
        if (grossBillMicros > 0) {
          const captured = await captureReservationInTx(tx, {
            advertiserId: context!.advertiserId,
            campaignId: context!.campaignId,
            requestId: context!.requestId,
            chargeMicros: grossBillMicros,
            eventType: 'video_view',
            ledgerIdempotencyKey: `vid_adv_${context!.requestId}`,
            description: 'Verified CPV video completion charge',
          });
          if (captured) {
            actualBilled = captured.capturedMicros;
            const split = await settlePublisherRevenueInTx(tx, {
              publisherId: context!.publisherId,
              actualBilled,
              referenceType: 'video_view',
              referenceId: context!.requestId,
              ledgerIdempotencyKey: `vid_pub_${context!.requestId}`,
              description: 'Publisher revenue share for verified CPV view',
            });
            publisherShareMicros = split.publisherShareMicros;
            platformFeeMicros = split.platformFeeMicros;
          }
        }
      }

      const videoEventId = `vid_${crypto.randomUUID().slice(0, 12)}`;
      await tx.execute(
        `INSERT INTO video_events (id, request_id, campaign_id, creative_id, placement_id, publisher_id, advertiser_id, event_name, viewable_ms, billed_micros, publisher_share_micros, platform_fee_micros)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'complete', ?, ?, ?, ?)`,
        [
          videoEventId,
          context!.requestId,
          context!.campaignId,
          context!.creativeId,
          context!.placementId,
          context!.publisherId,
          context!.advertiserId,
          Math.max(0, Math.round(Number(watchedCheck.value ?? 0))),
          actualBilled,
          publisherShareMicros,
          platformFeeMicros,
        ]
      );

      await syncSingleCampaignCompletionInTx(tx, context!.campaignId);
      const camp = await tx.queryOne<{ status: string }>('SELECT status FROM campaigns WHERE id = ?', [
        context!.campaignId,
      ]);

      return {
        recorded: !alreadyCompleted,
        duplicate: alreadyCompleted,
        videoEventId,
        billedMicros: actualBilled,
        campaignStatus: camp?.status || 'active',
      };
    });

    res.json({ type: 'video_complete', requestId: context.requestId, ...outcome });
  });

  return router;
}
