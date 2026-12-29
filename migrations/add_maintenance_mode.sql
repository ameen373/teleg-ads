CREATE TABLE IF NOT EXISTS platform_maintenance (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  manual_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  auto_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  reason_code VARCHAR(64) DEFAULT NULL,
  updated_by VARCHAR(128) DEFAULT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO platform_maintenance (id, manual_enabled, auto_enabled, reason_code, updated_by)
VALUES (1, FALSE, FALSE, NULL, 'system')
ON CONFLICT (id) DO NOTHING;
