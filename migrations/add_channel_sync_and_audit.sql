-- migrations/add_channel_sync_and_audit.sql
-- TG Ads: Channel 24h Sync, Audit Snapshots & Soft Delete Migration
-- Compatible with Neon PostgreSQL (sslmode=verify-full)

BEGIN;

-- 1. إضافة أعمدة التحديث التلقائي، حالة البوت كأدمن، والحذف الناعم إلى جدول القنوات (channels)
ALTER TABLE channels
    ADD COLUMN IF NOT EXISTS last_synced_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS subscribers_prev_24h INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS subscribers_delta_24h INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS is_bot_admin BOOLEAN NOT NULL DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS sync_status VARCHAR(32) NOT NULL DEFAULT 'ok',
    ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS photo_unique_id TEXT NULL,
    ADD COLUMN IF NOT EXISTS last_sync_error TEXT NULL;

-- التحقق من سلامة قيم sync_status المسموح بها
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'chk_channels_sync_status'
    ) THEN
        ALTER TABLE channels
            ADD CONSTRAINT chk_channels_sync_status
            CHECK (sync_status IN ('ok', 'pending', 'bot_removed', 'not_found', 'error'));
    END IF;
END $$;

-- فهارس لتسريع استعلامات المزامنة الدورية واستبعاد القنوات المحذوفة ناعماً
CREATE INDEX IF NOT EXISTS idx_channels_active_sync
    ON channels (last_synced_at ASC NULLS FIRST)
    WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_channels_deleted_at
    ON channels (deleted_at)
    WHERE deleted_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_channels_sync_status
    ON channels (sync_status)
    WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_channels_photo_unique_id
    ON channels (photo_unique_id)
    WHERE photo_unique_id IS NOT NULL;

-- 2. إنشاء جدول channel_snapshots لتتبع التغيرات اليومية لكل قناة
CREATE TABLE IF NOT EXISTS channel_snapshots (
    id BIGSERIAL PRIMARY KEY,
    channel_id BIGINT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    title TEXT,
    username TEXT,
    subscribers_count INTEGER NOT NULL DEFAULT 0,
    subscribers_delta INTEGER NOT NULL DEFAULT 0,
    is_bot_admin BOOLEAN NOT NULL DEFAULT TRUE,
    sync_status VARCHAR(32) NOT NULL DEFAULT 'ok',
    error_message TEXT NULL,
    captured_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_channel_snapshots_sync_status
        CHECK (sync_status IN ('ok', 'pending', 'bot_removed', 'not_found', 'error'))
);

-- فهرس مركب لتسريع جلب آخر لقطة يومية ومقارنة فرق 24 ساعة
CREATE INDEX IF NOT EXISTS idx_channel_snapshots_channel_captured
    ON channel_snapshots (channel_id, captured_at DESC);

CREATE INDEX IF NOT EXISTS idx_channel_snapshots_captured_at
    ON channel_snapshots (captured_at DESC);

COMMIT;
