-- ============================================================================
-- TG Ads Migration: Quick Ad Support (Telegram Sponsored Ads Style)
-- Safe, idempotent migration for Neon PostgreSQL
-- ============================================================================

BEGIN;

-- 1. Add quick-ad metadata columns to campaigns table if they do not exist
ALTER TABLE campaigns
  ADD COLUMN IF NOT EXISTS ad_format VARCHAR(32) NOT NULL DEFAULT 'standard',
  ADD COLUMN IF NOT EXISTS target_url TEXT,
  ADD COLUMN IF NOT EXISTS cta_key VARCHAR(64),
  ADD COLUMN IF NOT EXISTS preview_payload JSONB NOT NULL DEFAULT '{}'::jsonb;

-- 2. Normalize existing rows to explicit standard format
UPDATE campaigns
SET ad_format = 'standard'
WHERE ad_format IS NULL OR BTRIM(ad_format) = '';

-- 3. Enforce supported ad format values safely
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'campaigns_ad_format_check'
  ) THEN
    ALTER TABLE campaigns
      ADD CONSTRAINT campaigns_ad_format_check
      CHECK (ad_format IN ('standard', 'quick_ad'));
  END IF;
END
$$;

-- 4. Index for filtering quick ads without impacting standard campaign queries
CREATE INDEX IF NOT EXISTS idx_campaigns_ad_format_created_at
  ON campaigns (ad_format, created_at DESC);

COMMIT;
