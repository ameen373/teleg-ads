import { envConfig } from '../config/envConfig.js';
import { pool } from '../config/neonConfig.js';

const CACHE_TTL_MS = 3000;
let cachedState = null;
let cachedAt = 0;

function parseEnvMaintenanceFlag() {
  const raw = envConfig?.MAINTENANCE_MODE ?? process.env.MAINTENANCE_MODE;
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase();
    return normalized === 'true' || normalized === '1' || normalized === 'on';
  }
  return false;
}

export function isNeonOrDbOutageError(err) {
  if (!err) return false;
  const code = String(err.code || '').toUpperCase();
  const message = String(err.message || '').toLowerCase();
  const dbCodes = new Set([
    'ECONNREFUSED',
    'ECONNRESET',
    'ETIMEDOUT',
    'ENOTFOUND',
    '57P01',
    '57P02',
    '57P03',
    '53300',
    '08000',
    '08003',
    '08006'
  ]);
  if (dbCodes.has(code)) return true;
  return (
    message.includes('neon') ||
    message.includes('connection terminated') ||
    message.includes('too many clients') ||
    message.includes('timeout expired') ||
    message.includes('sslmode')
  );
}

export async function getMaintenanceState(forceRefresh = false) {
  const now = Date.now();
  const envManual = parseEnvMaintenanceFlag();

  if (!forceRefresh && cachedState && now - cachedAt < CACHE_TTL_MS) {
    return {
      ...cachedState,
      envManual,
      active: envManual || cachedState.manualEnabled || cachedState.autoEnabled
    };
  }

  try {
    const { rows } = await pool.query(
      `SELECT manual_enabled, auto_enabled, reason_code, updated_by, updated_at
       FROM platform_maintenance
       WHERE id = 1`
    );

    const row = rows[0] || {
      manual_enabled: false,
      auto_enabled: false,
      reason_code: null,
      updated_by: 'system',
      updated_at: new Date().toISOString()
    };

    const state = {
      manualEnabled: Boolean(row.manual_enabled),
      autoEnabled: Boolean(row.auto_enabled),
      reasonCode: row.reason_code || null,
      updatedBy: row.updated_by || null,
      updatedAt: row.updated_at
    };

    cachedState = state;
    cachedAt = now;

    return {
      ...state,
      envManual,
      active: envManual || state.manualEnabled || state.autoEnabled
    };
  } catch (err) {
    console.error('[maintenanceService] Failed to read DB state:', err?.code || err?.message);
    const fallbackAuto = cachedState?.autoEnabled ?? true;
    return {
      manualEnabled: cachedState?.manualEnabled ?? false,
      autoEnabled: fallbackAuto,
      reasonCode: 'DB_UNAVAILABLE',
      updatedBy: 'system',
      updatedAt: cachedState?.updatedAt ?? new Date().toISOString(),
      envManual,
      active: true
    };
  }
}

export async function setManualMaintenance(enabled, updatedBy = 'admin') {
  const value = Boolean(enabled);
  const { rows } = await pool.query(
    `UPDATE platform_maintenance
     SET manual_enabled = $1,
         reason_code = CASE WHEN $1 THEN 'MANUAL_TOGGLE' ELSE NULL END,
         updated_by = $2,
         updated_at = NOW()
     WHERE id = 1
     RETURNING manual_enabled, auto_enabled, reason_code, updated_by, updated_at`,
    [value, String(updatedBy || 'admin')]
  );
  cachedState = null;
  cachedAt = 0;
  return getMaintenanceState(true);
}

export async function triggerAutoMaintenance(reasonCode = 'SERVER_5XX', err = null) {
  console.error(`[maintenanceService] Auto maintenance triggered (${reasonCode}):`, {
    code: err?.code,
    message: err?.message
  });

  try {
    await pool.query(
      `UPDATE platform_maintenance
       SET auto_enabled = TRUE,
           reason_code = COALESCE(reason_code, $1),
           updated_by = 'auto_guard',
           updated_at = NOW()
       WHERE id = 1`,
      [String(reasonCode).slice(0, 64)]
    );
  } catch (dbErr) {
    console.error('[maintenanceService] Could not persist auto_enabled:', dbErr?.code || dbErr?.message);
  }

  cachedState = null;
  cachedAt = 0;
}

export async function clearAutoMaintenance(updatedBy = 'admin') {
  await pool.query(
    `UPDATE platform_maintenance
     SET auto_enabled = FALSE,
         reason_code = CASE WHEN manual_enabled THEN reason_code ELSE NULL END,
         updated_by = $1,
         updated_at = NOW()
     WHERE id = 1`,
    [String(updatedBy || 'admin')]
  );
  cachedState = null;
  cachedAt = 0;
  return getMaintenanceState(true);
}
