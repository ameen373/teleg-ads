-- migrations/add_publisher_ad_purchases.sql
-- جدول عمليات شراء/نشر الإعلان من الرصيد الداخلي مع دعم Idempotency الكامل

CREATE TABLE IF NOT EXISTS publisher_ad_purchases (
  id TEXT PRIMARY KEY,
  idempotency_key VARCHAR(128) NOT NULL,
  user_id TEXT NOT NULL,
  channel_id TEXT NULL,
  campaign_id TEXT NOT NULL,
  transaction_id TEXT NOT NULL,
  amount_cents BIGINT NOT NULL CHECK (amount_cents > 0),
  amount_usd NUMERIC(12, 2) NOT NULL CHECK (amount_usd > 0),
  currency VARCHAR(8) NOT NULL DEFAULT 'USD',
  status VARCHAR(32) NOT NULL DEFAULT 'completed',
  request_hash VARCHAR(64) NULL,
  response_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT uq_publisher_ad_purchases_idempotency_key UNIQUE (idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_publisher_ad_purchases_user_id
  ON publisher_ad_purchases (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_publisher_ad_purchases_campaign_id
  ON publisher_ad_purchases (campaign_id);

-- ملاحظة حول الأعمدة الموجودة مسبقاً في المخطط:
-- يعتمد التنفيذ على الأعمدة المؤكدة في models.js فقط:
--   users: telegram_user_id, balance_usd, total_spent_usd, updated_at
--   channels: id, chat_id, owner_id, status, deleted_at, is_bot_admin
--   campaigns: id, advertiser_id, ad_format, target_url, cta_key, preview_payload,
--              title, ad_text, media_url, media_type, button_text, button_url,
--              budget_usd, spent_budget_usd, remaining_budget_usd, settled,
--              settled_refund_usd, ended_at, budget_reward_tier_id,
--              budget_reward_rate, budget_reward_percentage,
--              budget_reward_amount_usd, budget_reward_status,
--              budget_reward_claimed, targeting, schedule_type, scheduled_at,
--              status, total_views, stats, created_at, updated_at
--   transactions: id, user_id, wallet_type, type, status, amount_usd, fee_usd,
--                 net_amount_usd, network, address, txid, campaign_id,
--                 reward_claim_id, from_user_id, notes, created_at, updated_at
