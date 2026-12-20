import { pool, query } from '../config/neonConfig.js';

const PERIOD_DAYS = {
  '7D': 7,
  '30D': 30,
  All: null,
};

function normalizePeriod(period) {
  if (typeof period !== 'string') {
    return 'All';
  }
  const trimmed = period.trim();
  if (trimmed === '7D' || trimmed === '30D' || trimmed === 'All') {
    return trimmed;
  }
  return 'All';
}

function getDateFilterClause(period, paramOffset = 2) {
  const days = PERIOD_DAYS[normalizePeriod(period)];
  if (!days) {
    return { clause: '', params: [] };
  }
  return {
    clause: ` AND metric_date >= (CURRENT_DATE - ($${paramOffset}::int - 1))`,
    params: [days],
  };
}

export async function verifyCampaignOwnership(campaignId, advertiserId) {
  const sql = `
    SELECT id, advertiser_id
    FROM campaigns
    WHERE id = $1
    LIMIT 1
  `;
  const result = await query(sql, [campaignId]);
  if (result.rowCount === 0) {
    return { exists: false, authorized: false, campaign: null };
  }
  const campaign = result.rows[0];
  const authorized = Number(campaign.advertiser_id) === Number(advertiserId);
  return { exists: true, authorized, campaign };
}

export async function getCampaignAnalyticsSummary(campaignId, advertiserId, period = 'All') {
  const normalizedPeriod = normalizePeriod(period);
  const { clause, params } = getDateFilterClause(normalizedPeriod, 3);

  const sql = `
    SELECT
      COALESCE(SUM(impressions), 0)::bigint AS impressions,
      COALESCE(SUM(clicks), 0)::bigint AS clicks,
      COALESCE(SUM(gross_spend_cents), 0)::bigint AS gross_spend_cents,
      COALESCE(MAX(placements_count), 0)::int AS placements_count,
      MAX(updated_at) AS updated_at
    FROM campaign_analytics_daily
    WHERE campaign_id = $1
      AND advertiser_id = $2
      ${clause}
  `;

  const result = await query(sql, [campaignId, advertiserId, ...params]);
  const row = result.rows[0] || {
    impressions: 0,
    clicks: 0,
    gross_spend_cents: 0,
    placements_count: 0,
    updated_at: null,
  };

  return {
    period: normalizedPeriod,
    impressions: Number(row.impressions || 0),
    clicks: Number(row.clicks || 0),
    gross_spend_cents: Number(row.gross_spend_cents || 0),
    placements: Number(row.placements_count || 0),
    updated_at: row.updated_at ? new Date(row.updated_at).toISOString() : null,
  };
}

export async function getCampaignAnalyticsSeries(campaignId, advertiserId, period = 'All') {
  const normalizedPeriod = normalizePeriod(period);
  const { clause, params } = getDateFilterClause(normalizedPeriod, 3);

  const sql = `
    SELECT
      metric_date,
      impressions::bigint AS impressions,
      clicks::bigint AS clicks,
      gross_spend_cents::bigint AS gross_spend_cents,
      placements_count::int AS placements_count
    FROM campaign_analytics_daily
    WHERE campaign_id = $1
      AND advertiser_id = $2
      ${clause}
    ORDER BY metric_date ASC
  `;

  const result = await query(sql, [campaignId, advertiserId, ...params]);
  return result.rows.map((r) => ({
    date: r.metric_date instanceof Date ? r.metric_date.toISOString().slice(0, 10) : String(r.metric_date),
    impressions: Number(r.impressions || 0),
    clicks: Number(r.clicks || 0),
    gross_spend_cents: Number(r.gross_spend_cents || 0),
    placements: Number(r.placements_count || 0),
  }));
}

export async function recordAnalyticsEvent({
  campaignId,
  advertiserId,
  placementId = null,
  channelId = null,
  eventType,
  eventDedupKey,
  grossSpendCents = 0,
  occurredAt = new Date(),
}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const insertEventSql = `
      INSERT INTO campaign_analytics_events (
        campaign_id,
        placement_id,
        channel_id,
        event_type,
        event_dedup_key,
        gross_spend_cents,
        occurred_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (event_dedup_key) DO NOTHING
      RETURNING id, occurred_at
    `;

    const eventResult = await client.query(insertEventSql, [
      campaignId,
      placementId,
      channelId,
      eventType,
      eventDedupKey,
      grossSpendCents,
      occurredAt,
    ]);

    if (eventResult.rowCount === 0) {
      await client.query('COMMIT');
      return { deduplicated: true };
    }

    const impInc = eventType === 'impression' ? 1 : 0;
    const clickInc = eventType === 'click' ? 1 : 0;
    const metricDate = new Date(occurredAt).toISOString().slice(0, 10);

    const upsertDailySql = `
      INSERT INTO campaign_analytics_daily (
        campaign_id,
        advertiser_id,
        metric_date,
        impressions,
        clicks,
        gross_spend_cents,
        placements_count
      )
      VALUES ($1, $2, $3::date, $4, $5, $6, $7)
      ON CONFLICT (campaign_id, metric_date) DO UPDATE SET
        advertiser_id = EXCLUDED.advertiser_id,
        impressions = campaign_analytics_daily.impressions + EXCLUDED.impressions,
        clicks = GREATEST(
          campaign_analytics_daily.clicks + EXCLUDED.clicks,
          campaign_analytics_daily.clicks
        ),
        gross_spend_cents = campaign_analytics_daily.gross_spend_cents + EXCLUDED.gross_spend_cents,
        placements_count = GREATEST(
          campaign_analytics_daily.placements_count,
          EXCLUDED.placements_count
        ),
        updated_at = NOW()
    `;

    await client.query(upsertDailySql, [
      campaignId,
      advertiserId,
      metricDate,
      impInc,
      clickInc,
      grossSpendCents,
      placementId ? 1 : 0,
    ]);

    await client.query('COMMIT');
    return { deduplicated: false, eventId: eventResult.rows[0].id };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function syncCampaignPlacementsMetrics({
  campaignId,
  advertiserId,
  metricDate,
  impressions,
  clicks,
  grossSpendCents,
  placementsCount,
}) {
  const sql = `
    INSERT INTO campaign_analytics_daily (
      campaign_id,
      advertiser_id,
      metric_date,
      impressions,
      clicks,
      gross_spend_cents,
      placements_count
    )
    VALUES ($1, $2, $3::date, $4, $5, $6, $7)
    ON CONFLICT (campaign_id, metric_date) DO UPDATE SET
      advertiser_id = EXCLUDED.advertiser_id,
      impressions = GREATEST(campaign_analytics_daily.impressions, EXCLUDED.impressions),
      clicks = GREATEST(campaign_analytics_daily.clicks, EXCLUDED.clicks),
      gross_spend_cents = GREATEST(campaign_analytics_daily.gross_spend_cents, EXCLUDED.gross_spend_cents),
      placements_count = GREATEST(campaign_analytics_daily.placements_count, EXCLUDED.placements_count),
      updated_at = NOW()
    RETURNING campaign_id, metric_date, impressions, clicks, gross_spend_cents, placements_count, updated_at
  `;

  const result = await query(sql, [
    campaignId,
    advertiserId,
    metricDate,
    impressions,
    clicks,
    grossSpendCents,
    placementsCount,
  ]);
  return result.rows[0];
}

export async function createHeldSettlement({
  campaignId,
  placementId,
  publisherId,
  grossAmountCents,
  platformFeeCents,
  publisherNetCents,
  holdHours = 24,
}) {
  const sql = `
    INSERT INTO campaign_analytics_settlements (
      campaign_id,
      placement_id,
      publisher_id,
      gross_amount_cents,
      platform_fee_cents,
      publisher_net_cents,
      hold_until,
      status
    )
    VALUES (
      $1,
      $2,
      $3,
      $4,
      $5,
      $6,
      NOW() + make_interval(hours => $7::int),
      'held'
    )
    ON CONFLICT (placement_id) DO NOTHING
    RETURNING *
  `;

  const result = await query(sql, [
    campaignId,
    placementId,
    publisherId,
    grossAmountCents,
    platformFeeCents,
    publisherNetCents,
    holdHours,
  ]);
  return result.rowCount > 0 ? result.rows[0] : null;
}

export async function fetchDueHeldSettlements(limit = 100) {
  const sql = `
    SELECT *
    FROM campaign_analytics_settlements
    WHERE status = 'held'
      AND hold_until <= NOW()
    ORDER BY hold_until ASC
    LIMIT $1
  `;
  const result = await query(sql, [limit]);
  return result.rows;
}

export async function markSettlementReleased(settlementId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const sql = `
      UPDATE campaign_analytics_settlements
      SET status = 'released',
          settled_at = NOW(),
          updated_at = NOW()
      WHERE id = $1
        AND status = 'held'
        AND hold_until <= NOW()
      RETURNING *
    `;

    const result = await client.query(sql, [settlementId]);
    await client.query('COMMIT');
    return result.rowCount > 0 ? result.rows[0] : null;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
