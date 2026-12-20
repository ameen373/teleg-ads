import { pool } from '../config/neonConfig.js';

const PLATFORM_FEE_RATE = 0.10;
const HOLD_WINDOW_HOURS = 24;

function normalizeDate(dateInput) {
  if (!dateInput) {
    return new Date().toISOString().slice(0, 10);
  }
  const d = new Date(dateInput);
  if (Number.isNaN(d.getTime())) {
    return new Date().toISOString().slice(0, 10);
  }
  return d.toISOString().slice(0, 10);
}

export async function getCampaignOwner(campaignId) {
  const result = await pool.query(
    `SELECT id, advertiser_id
     FROM campaigns
     WHERE id = $1
     LIMIT 1`,
    [campaignId]
  );
  return result.rows[0] || null;
}

export async function getCampaignSummaryAggregate(campaignId, range = 'all') {
  const params = [campaignId];
  let dateFilter = '';

  if (range === '7d') {
    params.push(7);
    dateFilter = `AND stat_date >= (CURRENT_DATE - ($2::int - 1))`;
  } else if (range === '30d') {
    params.push(30);
    dateFilter = `AND stat_date >= (CURRENT_DATE - ($2::int - 1))`;
  }

  const result = await pool.query(
    `SELECT
       COALESCE(SUM(impressions), 0)::bigint AS impressions,
       COALESCE(SUM(clicks), 0)::bigint AS clicks,
       COALESCE(SUM(gross_spend_cents), 0)::bigint AS gross_spend_cents,
       COALESCE(SUM(placements_count), 0)::int AS placements,
       MAX(updated_at) AS updated_at
     FROM campaign_analytics_daily
     WHERE campaign_id = $1
     ${dateFilter}`,
    params
  );

  const row = result.rows[0] || {
    impressions: 0,
    clicks: 0,
    gross_spend_cents: 0,
    placements: 0,
    updated_at: null,
  };

  return {
    impressions: Number(row.impressions || 0),
    clicks: Number(row.clicks || 0),
    gross_spend_cents: Number(row.gross_spend_cents || 0),
    placements: Number(row.placements || 0),
    updated_at: row.updated_at ? new Date(row.updated_at).toISOString() : null,
  };
}

export async function getCampaignDailySeries(campaignId, range = '30d') {
  const params = [campaignId];
  let dateFilter = '';

  if (range === '7d') {
    params.push(7);
    dateFilter = `AND stat_date >= (CURRENT_DATE - ($2::int - 1))`;
  } else if (range === '30d') {
    params.push(30);
    dateFilter = `AND stat_date >= (CURRENT_DATE - ($2::int - 1))`;
  }

  const result = await pool.query(
    `SELECT
       TO_CHAR(stat_date, 'YYYY-MM-DD') AS stat_date,
       impressions::bigint AS impressions,
       clicks::bigint AS clicks,
       gross_spend_cents::bigint AS gross_spend_cents,
       placements_count::int AS placements,
       updated_at
     FROM campaign_analytics_daily
     WHERE campaign_id = $1
     ${dateFilter}
     ORDER BY stat_date ASC`,
    params
  );

  return result.rows.map((row) => ({
    date: row.stat_date,
    impressions: Number(row.impressions || 0),
    clicks: Number(row.clicks || 0),
    gross_spend_cents: Number(row.gross_spend_cents || 0),
    placements: Number(row.placements || 0),
    updated_at: row.updated_at ? new Date(row.updated_at).toISOString() : null,
  }));
}

export async function upsertPlacementSync({
  campaignId,
  advertiserId,
  channelId,
  messageId = null,
  statDate = null,
  impressions = 0,
  clicks = 0,
  grossSpendCents = 0,
}) {
  const dateStr = normalizeDate(statDate);
  const safeImpressions = Math.max(0, Math.floor(Number(impressions) || 0));
  const safeClicks = Math.max(0, Math.floor(Number(clicks) || 0));
  const safeGrossSpend = Math.max(0, Math.floor(Number(grossSpendCents) || 0));
  const settlementKey = `c:${campaignId}:ch:${channelId}:m:${messageId ?? 0}:d:${dateStr}`;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const prevRes = await client.query(
      `SELECT impressions, clicks, gross_spend_cents, settlement_status
       FROM campaign_analytics_placements
       WHERE settlement_key = $1
       FOR UPDATE`,
      [settlementKey]
    );

    const prev = prevRes.rows[0] || {
      impressions: 0,
      clicks: 0,
      gross_spend_cents: 0,
      settlement_status: 'held_24h',
    };

    const nextImpressions = Math.max(Number(prev.impressions || 0), safeImpressions);
    const nextClicks = Math.max(Number(prev.clicks || 0), safeClicks);
    const nextGrossSpend = Math.max(Number(prev.gross_spend_cents || 0), safeGrossSpend);

    const deltaImpressions = nextImpressions - Number(prev.impressions || 0);
    const deltaClicks = nextClicks - Number(prev.clicks || 0);
    const deltaGrossSpend = nextGrossSpend - Number(prev.gross_spend_cents || 0);

    const platformFeeCents = Math.round(nextGrossSpend * PLATFORM_FEE_RATE);
    const publisherNetCents = Math.max(0, nextGrossSpend - platformFeeCents);

    await client.query(
      `INSERT INTO campaign_analytics_placements (
         campaign_id, channel_id, message_id, stat_date,
         impressions, clicks, gross_spend_cents,
         publisher_gross_cents, platform_fee_cents, publisher_net_cents,
         settlement_status, settlement_key, hold_until, updated_at
       )
       VALUES (
         $1, $2, $3, $4::date,
         $5, $6, $7,
         $7, $8, $9,
         'held_24h', $10, NOW() + ($11::int * INTERVAL '1 hour'), NOW()
       )
       ON CONFLICT (settlement_key) DO UPDATE SET
         impressions = EXCLUDED.impressions,
         clicks = EXCLUDED.clicks,
         gross_spend_cents = EXCLUDED.gross_spend_cents,
         publisher_gross_cents = EXCLUDED.publisher_gross_cents,
         platform_fee_cents = EXCLUDED.platform_fee_cents,
         publisher_net_cents = EXCLUDED.publisher_net_cents,
         updated_at = NOW()`,
      [
        campaignId,
        channelId,
        messageId,
        dateStr,
        nextImpressions,
        nextClicks,
        nextGrossSpend,
        platformFeeCents,
        publisherNetCents,
        settlementKey,
        HOLD_WINDOW_HOURS,
      ]
    );

    const isNewPlacement = prevRes.rowCount === 0 ? 1 : 0;

    await client.query(
      `INSERT INTO campaign_analytics_daily (
         campaign_id, advertiser_id, stat_date,
         impressions, clicks, gross_spend_cents, placements_count, updated_at
       )
       VALUES ($1, $2, $3::date, $4, $5, $6, $7, NOW())
       ON CONFLICT (campaign_id, stat_date) DO UPDATE SET
         impressions = campaign_analytics_daily.impressions + EXCLUDED.impressions,
         clicks = campaign_analytics_daily.clicks + EXCLUDED.clicks,
         gross_spend_cents = campaign_analytics_daily.gross_spend_cents + EXCLUDED.gross_spend_cents,
         placements_count = campaign_analytics_daily.placements_count + EXCLUDED.placements_count,
         updated_at = NOW()`,
      [
        campaignId,
        advertiserId,
        dateStr,
        deltaImpressions,
        deltaClicks,
        deltaGrossSpend,
        isNewPlacement,
      ]
    );

    await client.query('COMMIT');

    return {
      settlementKey,
      deltaImpressions,
      deltaClicks,
      deltaGrossSpend,
      platformFeeCents,
      publisherNetCents,
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function recordCampaignClick({
  campaignId,
  advertiserId,
  channelId,
  messageId = null,
  clickToken,
  statDate = null,
}) {
  const dateStr = normalizeDate(statDate);
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const inserted = await client.query(
      `INSERT INTO campaign_click_events (
         campaign_id, channel_id, message_id, click_token, stat_date
       )
       VALUES ($1, $2, $3, $4, $5::date)
       ON CONFLICT (click_token) DO NOTHING
       RETURNING id`,
      [campaignId, channelId, messageId, clickToken, dateStr]
    );

    if (inserted.rowCount === 0) {
      await client.query('COMMIT');
      return { recorded: false };
    }

    await client.query(
      `INSERT INTO campaign_analytics_daily (
         campaign_id, advertiser_id, stat_date,
         impressions, clicks, gross_spend_cents, placements_count, updated_at
       )
       VALUES ($1, $2, $3::date, 0, 1, 0, 0, NOW())
       ON CONFLICT (campaign_id, stat_date) DO UPDATE SET
         clicks = campaign_analytics_daily.clicks + 1,
         updated_at = NOW()`,
      [campaignId, advertiserId, dateStr]
    );

    await client.query(
      `UPDATE campaign_analytics_placements
       SET clicks = clicks + 1, updated_at = NOW()
       WHERE campaign_id = $1
         AND channel_id = $2
         AND stat_date = $3::date`,
      [campaignId, channelId, dateStr]
    );

    await client.query('COMMIT');
    return { recorded: true };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function releaseEligiblePlacementSettlements(batchLimit = 100) {
  const client = await pool.connect();
  const settledRows = [];

  try {
    await client.query('BEGIN');

    const dueRows = await client.query(
      `SELECT
         id,
         campaign_id,
         channel_id,
         settlement_key,
         publisher_gross_cents,
         platform_fee_cents,
         publisher_net_cents
       FROM campaign_analytics_placements
       WHERE settlement_status = 'held_24h'
         AND hold_until <= NOW()
         AND settled_at IS NULL
       ORDER BY hold_until ASC
       LIMIT $1
       FOR UPDATE SKIP LOCKED`,
      [batchLimit]
    );

    for (const row of dueRows.rows) {
      const updated = await client.query(
        `UPDATE campaign_analytics_placements
         SET settlement_status = 'released',
             settled_at = NOW(),
             updated_at = NOW()
         WHERE id = $1
           AND settlement_status = 'held_24h'
           AND settled_at IS NULL
         RETURNING id, campaign_id, channel_id, settlement_key, publisher_net_cents, platform_fee_cents`,
        [row.id]
      );

      if (updated.rowCount > 0) {
        settledRows.push({
          id: Number(updated.rows[0].id),
          campaignId: Number(updated.rows[0].campaign_id),
          channelId: Number(updated.rows[0].channel_id),
          settlementKey: updated.rows[0].settlement_key,
          platformFeeCents: Number(updated.rows[0].platform_fee_cents),
          publisherNetCents: Number(updated.rows[0].publisher_net_cents),
        });
      }
    }

    await client.query('COMMIT');
    return settledRows;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
