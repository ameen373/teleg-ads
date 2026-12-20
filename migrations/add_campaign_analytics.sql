-- Migration: 001_add_campaign_analytics.sql
-- Target: Neon Serverless PostgreSQL (TG Ads)

BEGIN;

CREATE TABLE IF NOT EXISTS campaign_daily_stats (
  id BIGSERIAL PRIMARY KEY,
  campaign_id BIGINT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  advertiser_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  stat_date DATE NOT NULL,
  impressions BIGINT NOT NULL DEFAULT 0 CHECK (impressions >= 0),
  clicks BIGINT NOT NULL DEFAULT 0 CHECK (clicks >= 0),
  placements_count INTEGER NOT NULL DEFAULT 0 CHECK (placements_count >= 0),
  gross_spend_cents BIGINT NOT NULL DEFAULT 0 CHECK (gross_spend_cents >= 0),
  platform_fee_cents BIGINT NOT NULL DEFAULT 0 CHECK (platform_fee_cents >= 0),
  publisher_net_cents BIGINT NOT NULL DEFAULT 0 CHECK (publisher_net_cents >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_campaign_daily_stats_campaign_date UNIQUE (campaign_id, stat_date),
  CONSTRAINT chk_campaign_daily_stats_clicks_lte_impressions CHECK (clicks <= impressions)
);

CREATE TABLE IF NOT EXISTS campaign_placement_stats (
  id BIGSERIAL PRIMARY KEY,
  campaign_id BIGINT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  advertiser_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  channel_id BIGINT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  placement_key VARCHAR(128) NOT NULL,
  impressions BIGINT NOT NULL DEFAULT 0 CHECK (impressions >= 0),
  clicks BIGINT NOT NULL DEFAULT 0 CHECK (clicks >= 0),
  gross_spend_cents BIGINT NOT NULL DEFAULT 0 CHECK (gross_spend_cents >= 0),
  platform_fee_cents BIGINT NOT NULL DEFAULT 0 CHECK (platform_fee_cents >= 0),
  publisher_net_cents BIGINT NOT NULL DEFAULT 0 CHECK (publisher_net_cents >= 0),
  last_synced_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_campaign_placement_stats_key UNIQUE (campaign_id, placement_key),
  CONSTRAINT chk_campaign_placement_stats_clicks_lte_impressions CHECK (clicks <= impressions)
);

CREATE TABLE IF NOT EXISTS campaign_analytics_ledger (
  id BIGSERIAL PRIMARY KEY,
  event_key VARCHAR(191) NOT NULL UNIQUE,
  event_type VARCHAR(32) NOT NULL CHECK (event_type IN ('impression', 'click', 'settlement_hold', 'settlement_release')),
  campaign_id BIGINT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  advertiser_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  channel_id BIGINT REFERENCES channels(id) ON DELETE SET NULL,
  placement_key VARCHAR(128),
  stat_date DATE NOT NULL,
  impressions_delta BIGINT NOT NULL DEFAULT 0,
  clicks_delta BIGINT NOT NULL DEFAULT 0,
  placements_delta INTEGER NOT NULL DEFAULT 0,
  gross_spend_cents_delta BIGINT NOT NULL DEFAULT 0,
  platform_fee_cents_delta BIGINT NOT NULL DEFAULT 0,
  publisher_net_cents_delta BIGINT NOT NULL DEFAULT 0,
  hold_until TIMESTAMPTZ,
  released_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_campaign_daily_stats_campaign_date
  ON campaign_daily_stats (campaign_id, stat_date DESC);

CREATE INDEX IF NOT EXISTS idx_campaign_daily_stats_advertiser_date
  ON campaign_daily_stats (advertiser_id, stat_date DESC);

CREATE INDEX IF NOT EXISTS idx_campaign_placement_stats_campaign_spend
  ON campaign_placement_stats (campaign_id, gross_spend_cents DESC);

CREATE INDEX IF NOT EXISTS idx_campaign_placement_stats_channel
  ON campaign_placement_stats (channel_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_campaign_analytics_ledger_campaign_date
  ON campaign_analytics_ledger (campaign_id, stat_date DESC);

CREATE INDEX IF NOT EXISTS idx_campaign_analytics_ledger_hold
  ON campaign_analytics_ledger (event_type, hold_until)
  WHERE released_at IS NULL AND hold_until IS NOT NULL;

CREATE OR REPLACE FUNCTION set_campaign_analytics_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_campaign_daily_stats_updated_at ON campaign_daily_stats;
CREATE TRIGGER trg_campaign_daily_stats_updated_at
  BEFORE UPDATE ON campaign_daily_stats
  FOR EACH ROW
  EXECUTE FUNCTION set_campaign_analytics_updated_at();

DROP TRIGGER IF EXISTS trg_campaign_placement_stats_updated_at ON campaign_placement_stats;
CREATE TRIGGER trg_campaign_placement_stats_updated_at
  BEFORE UPDATE ON campaign_placement_stats
  FOR EACH ROW
  EXECUTE FUNCTION set_campaign_analytics_updated_at();

COMMIT;
