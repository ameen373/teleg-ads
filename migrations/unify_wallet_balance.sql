BEGIN;

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS wallet_balance NUMERIC(14, 4) NOT NULL DEFAULT 0.0000,
  ADD COLUMN IF NOT EXISTS wallet_unified_at TIMESTAMPTZ;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'balance'
  ) AND EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'earnings_balance'
  ) THEN
    UPDATE users
    SET
      wallet_balance = COALESCE(balance, 0) + COALESCE(earnings_balance, 0),
      wallet_unified_at = COALESCE(wallet_unified_at, NOW())
    WHERE wallet_unified_at IS NULL;
  ELSIF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'balance'
  ) THEN
    UPDATE users
    SET
      wallet_balance = COALESCE(balance, 0),
      wallet_unified_at = COALESCE(wallet_unified_at, NOW())
    WHERE wallet_unified_at IS NULL;
  ELSIF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'earnings_balance'
  ) THEN
    UPDATE users
    SET
      wallet_balance = COALESCE(earnings_balance, 0),
      wallet_unified_at = COALESCE(wallet_unified_at, NOW())
    WHERE wallet_unified_at IS NULL;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'users_wallet_balance_non_negative_chk'
  ) THEN
    ALTER TABLE users
      ADD CONSTRAINT users_wallet_balance_non_negative_chk
      CHECK (wallet_balance >= 0) NOT VALID;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS wallet_audit_log (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_type VARCHAR(32) NOT NULL,
  amount NUMERIC(14, 4) NOT NULL,
  commission_amount NUMERIC(14, 4) NOT NULL DEFAULT 0.0000,
  balance_before NUMERIC(14, 4) NOT NULL,
  balance_after NUMERIC(14, 4) NOT NULL,
  reference_id VARCHAR(128),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_users_wallet_balance_desc
  ON users (wallet_balance DESC);

CREATE INDEX IF NOT EXISTS idx_users_wallet_unified_at
  ON users (wallet_unified_at);

CREATE INDEX IF NOT EXISTS idx_wallet_audit_log_user_created
  ON wallet_audit_log (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_wallet_audit_log_source_type
  ON wallet_audit_log (source_type, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS uq_wallet_audit_log_source_ref
  ON wallet_audit_log (source_type, reference_id)
  WHERE reference_id IS NOT NULL;

COMMIT;
