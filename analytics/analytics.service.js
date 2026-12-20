import {
  getCampaignOwner,
  getCampaignSummaryAggregate,
  getCampaignDailySeries,
  upsertPlacementSync,
  recordCampaignClick,
  releaseEligiblePlacementSettlements,
} from './analytics.repository.js';

const VALID_RANGES = new Set(['7d', '30d', 'all']);

function normalizeRange(range) {
  const value = String(range || 'all').toLowerCase();
  return VALID_RANGES.has(value) ? value : 'all';
}

function computeRates({ impressions, clicks, gross_spend_cents }) {
  const safeImpressions = Number(impressions || 0);
  const safeClicks = Number(clicks || 0);
  const safeSpendCents = Number(gross_spend_cents || 0);

  const ctr = safeImpressions > 0 ? Number(((safeClicks / safeImpressions) * 100).toFixed(2)) : 0;
  const cpmCents = safeImpressions > 0 ? Math.round((safeSpendCents / safeImpressions) * 1000) : 0;
  const cpcCents = safeClicks > 0 ? Math.round(safeSpendCents / safeClicks) : 0;

  return { ctr, cpmCents, cpcCents };
}

export async function assertCampaignAccess(campaignId, userId, role = 'user') {
  const owner = await getCampaignOwner(campaignId);
  if (!owner) {
    const err = new Error('Campaign not found');
    err.statusCode = 404;
    throw err;
  }

  const isAdmin = role === 'admin';
  const isOwner = Number(owner.advertiser_id) === Number(userId);
  if (!isAdmin && !isOwner) {
    const err = new Error('Forbidden');
    err.statusCode = 403;
    throw err;
  }

  return owner;
}

export async function getCampaignSummary(campaignId, range = 'all', userContext = null) {
  if (userContext) {
    await assertCampaignAccess(campaignId, userContext.userId, userContext.role);
  }

  const normalizedRange = normalizeRange(range);
  const agg = await getCampaignSummaryAggregate(campaignId, normalizedRange);
  const rates = computeRates(agg);

  return {
    campaignId: Number(campaignId),
    range: normalizedRange,
    impressions: agg.impressions,
    clicks: agg.clicks,
    ctr: rates.ctr,
    spendCents: agg.gross_spend_cents,
    cpmCents: rates.cpmCents,
    cpcCents: rates.cpcCents,
    placements: agg.placements,
    updatedAt: agg.updated_at,
  };
}

export async function getCampaignSeries(campaignId, range = '30d', userContext = null) {
  if (userContext) {
    await assertCampaignAccess(campaignId, userContext.userId, userContext.role);
  }

  const normalizedRange = normalizeRange(range);
  const rows = await getCampaignDailySeries(campaignId, normalizedRange);

  const series = rows.map((row) => {
    const rates = computeRates(row);
    return {
      date: row.date,
      impressions: row.impressions,
      clicks: row.clicks,
      ctr: rates.ctr,
      spendCents: row.gross_spend_cents,
      cpmCents: rates.cpmCents,
      cpcCents: rates.cpcCents,
      placements: row.placements,
      updatedAt: row.updated_at,
    };
  });

  return {
    campaignId: Number(campaignId),
    range: normalizedRange,
    series,
  };
}

export async function syncPlacementMetrics(payload) {
  return upsertPlacementSync(payload);
}

export async function trackClickEvent(payload) {
  return recordCampaignClick(payload);
}

export async function settleDuePlacements(limit = 100) {
  return releaseEligiblePlacementSettlements(limit);
}
