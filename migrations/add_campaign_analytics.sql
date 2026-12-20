BEGIN;

CREATE TABLE IF NOT EXISTS campaign_analytics_daily (
  id BIGSERIAL PRIMARY KEY,
  campaign_id BIGINT NOT NULL,
  advertiser_id BIGINT NOT NULL,
  metric_date DATE NOT NULL,
  impressions BIGINT NOT NULL DEFAULT 0 CHECK (impressions >= 0),
  clicks BIGINT NOT NULL DEFAULT 0 CHECK (clicks >= 0),
  gross_spend_cents BIGINT NOT NULL DEFAULT 0 CHECK (gross_spend_cents >= 0),
  placements_count INTEGER NOT NULL DEFAULT 0 CHECK (placements_count >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_campaign_analytics_daily_campaign_date UNIQUE (campaign_id, metric_date),
  CONSTRAINT chk_clicks_lte_impressions CHECK (clicks <= impressions)
);

CREATE TABLE IF NOT EXISTS campaign_analytics_events (
  id BIGSERIAL PRIMARY KEY,
  campaign_id BIGINT NOT NULL,
  placement_id BIGINT,
  channel_id BIGINT,
  event_type VARCHAR(16) NOT NULL CHECK (event_type IN ('impression', 'click')),
  event_dedup_key VARCHAR(128) NOT NULL UNIQUE,
  gross_spend_cents BIGINT NOT NULL DEFAULT 0 CHECK (gross_spend_cents >= 0),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS campaign_analytics_settlements (
  id BIGSERIAL PRIMARY KEY,
  campaign_id BIGINT NOT NULL,
  placement_id BIGINT NOT NULL,
  publisher_id BIGINT NOT NULL,
  gross_amount_cents BIGINT NOT NULL CHECK (gross_amount_cents >= 0),
  platform_fee_cents BIGINT NOT NULL CHECK (platform_fee_cents >= 0),
  publisher_net_cents BIGINT NOT NULL CHECK (publisher_net_cents >= 0),
  hold_until TIMESTAMPTZ NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'held' CHECK (status IN ('held', 'released', 'reversed')),
  settled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_campaign_analytics_settlement_placement UNIQUE (placement_id),
  CONSTRAINT chk_settlement_math CHECK (gross_amount_cents = platform_fee_cents + publisher_net_cents)
);

CREATE INDEX IF NOT EXISTS idx_analytics_daily_campaign_date
  ON campaign_analytics_daily (campaign_id, metric_date DESC);

CREATE INDEX IF NOT EXISTS idx_analytics_daily_advertiser_date
  ON campaign_analytics_daily (advertiser_id, metric_date DESC);

CREATE INDEX IF NOT EXISTS idx_analytics_events_campaign_occurred
  ON campaign_analytics_events (campaign_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_analytics_settlements_campaign
  ON campaign_analytics_settlements (campaign_id, status);

CREATE INDEX IF NOT EXISTS idx_analytics_settlements_release_queue
  ON campaign_analytics_settlements (status, hold_until ASC);

CREATE OR REPLACE FUNCTION set_analytics_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_campaign_analytics_daily_updated_at ON campaign_analytics_daily;
CREATE TRIGGER trg_campaign_analytics_daily_updated_at
BEFORE UPDATE ON campaign_analytics_daily
FOR EACH ROW
EXECUTE FUNCTION set_analytics_updated_at();

DROP TRIGGER IF EXISTS trg_campaign_analytics_settlements_updated_at ON campaign_analytics_settlements;
CREATE TRIGGER trg_campaign_analytics_settlements_updated_at
BEFORE UPDATE ON campaign_analytics_settlements
FOR EACH ROW
EXECUTE FUNCTION set_analytics_updated_at();

COMMIT;
