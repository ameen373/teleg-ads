-- migrations/add_publisher_ad_purchases.sql
-- جدول منع التكرار وتسجيل عمليات شراء/نشر الإعلان من الرصيد الداخلي (TG Ads)

CREATE TABLE IF NOT EXISTS publisher_ad_purchases (
  id BIGSERIAL PRIMARY KEY,
  idempotency_key VARCHAR(128) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  channel_id VARCHAR(128),
  campaign_id VARCHAR(128),
  transaction_id VARCHAR(128),
  amount_cents BIGINT NOT NULL CHECK (amount_cents > 0),
  amount_usd NUMERIC(12, 2) NOT NULL CHECK (amount_usd > 0),
  balance_before_usd NUMERIC(12, 2) NOT NULL,
  balance_after_usd NUMERIC(12, 2) NOT NULL,
  request_hash VARCHAR(128) NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'completed', -- completed | failed | reversed
  response_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_publisher_ad_purchases_user_key UNIQUE (user_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_publisher_ad_purchases_user_created
  ON publisher_ad_purchases (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_publisher_ad_purchases_campaign
  ON publisher_ad_purchases (campaign_id);

-- ملاحظة حول النواقص المكتشفة في المخطط المرفق:
-- 1. لم يتم إرفاق DDL كامل لجدولي campaigns و transactions، لذلك يعتمد الكود على الأعمدة المؤكدة في models.js.
-- 2. إذا كان جدول users في قاعدة البيانات لا يملك قيد CHECK (balance_usd >= 0)، يُنصح بإضافته يدوياً بعد التحقق من عدم وجود أرصدة سالبة.
