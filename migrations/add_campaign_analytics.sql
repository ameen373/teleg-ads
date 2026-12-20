CREATE TABLE IF NOT EXISTS campaign_analytics_daily (
  id BIGSERIAL PRIMARY KEY,
  campaign_id BIGINT NOT NULL,
  advertiser_id BIGINT NOT NULL,
  stat_date DATE NOT NULL,
  impressions BIGINT NOT NULL DEFAULT 0 CHECK (impressions >= 0),
  clicks BIGINT NOT NULL DEFAULT 0 CHECK (clicks >= 0),
  gross_spend_cents BIGINT NOT NULL DEFAULT 0 CHECK (gross_spend_cents >= 0),
  placements_count INTEGER NOT NULL DEFAULT 0 CHECK (placements_count >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_campaign_analytics_daily UNIQUE (campaign_id, stat_date)
);

CREATE TABLE IF NOT EXISTS campaign_analytics_placements (
  id BIGSERIAL PRIMARY KEY,
  campaign_id BIGINT NOT NULL,
  channel_id BIGINT NOT NULL,
  message_id BIGINT,
  stat_date DATE NOT NULL,
  impressions BIGINT NOT NULL DEFAULT 0 CHECK (impressions >= 0),
  clicks BIGINT NOT NULL DEFAULT 0 CHECK (clicks >= 0),
  gross_spend_cents BIGINT NOT NULL DEFAULT 0 CHECK (gross_spend_cents >= 0),
  publisher_gross_cents BIGINT NOT NULL DEFAULT 0 CHECK (publisher_gross_cents >= 0),
  platform_fee_cents BIGINT NOT NULL DEFAULT 0 CHECK (platform_fee_cents >= 0),
  publisher_net_cents BIGINT NOT NULL DEFAULT 0 CHECK (publisher_net_cents >= 0),
  settlement_status VARCHAR(24) NOT NULL DEFAULT 'held_24h',
  settlement_key VARCHAR(128) NOT NULL,
  hold_until TIMESTAMPTZ,
  settled_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_campaign_analytics_settlement_key UNIQUE (settlement_key)
);

CREATE TABLE IF NOT EXISTS campaign_click_events (
  id BIGSERIAL PRIMARY KEY,
  campaign_id BIGINT NOT NULL,
  channel_id BIGINT NOT NULL,
  message_id BIGINT,
  click_token VARCHAR(128) NOT NULL,
  stat_date DATE NOT NULL DEFAULT CURRENT_DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_campaign_click_token UNIQUE (click_token)
);

CREATE INDEX IF NOT EXISTS idx_analytics_daily_campaign_date
  ON campaign_analytics_daily (campaign_id, stat_date DESC);

CREATE INDEX IF NOT EXISTS idx_analytics_daily_advertiser_date
  ON campaign_analytics_daily (advertiser_id, stat_date DESC);

CREATE INDEX IF NOT EXISTS idx_analytics_placements_campaign_date
  ON campaign_analytics_placements (campaign_id, stat_date DESC);

CREATE INDEX IF NOT EXISTS idx_analytics_placements_settlement
  ON campaign_analytics_placements (settlement_status, hold_until);

CREATE INDEX IF NOT EXISTS idx_click_events_campaign_date
  ON campaign_click_events (campaign_id, stat_date DESC);
