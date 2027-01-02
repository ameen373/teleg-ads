import { envConfig } from '../config/envConfig.js';
import { pool } from '../config/neonConfig.js';

const CACHE_TTL_MS = 3000;
const AUTO_TRIGGER_COOLDOWN_MS = 10000;

let cachedState = null;
let cachedAt = 0;
let readInFlight = null;
let mutationInFlight = null;

let lastAutoTriggerAt = 0;
let autoTriggerInFlight = null;

function parseEnvMaintenanceFlag() {
  const raw = envConfig?.MAINTENANCE_MODE ?? process.env.MAINTENANCE_MODE;
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase();
    return normalized === 'true' || normalized === '1' || normalized === 'on';
  }
  return false;
}

function normalizeMetaOrActor(metaOrActor, fallbackActor = 'admin') {
  if (!metaOrActor) {
    return { actorId: fallbackActor, reason: null };
  }

  if (typeof metaOrActor === 'string') {
    const trimmed = metaOrActor.trim();
    return {
      actorId: trimmed ? trimmed.slice(0, 128) : fallbackActor,
      reason: null
    };
  }

  if (typeof metaOrActor === 'object') {
    const rawActor =
      metaOrActor.actorId ??
      metaOrActor.updatedBy ??
      metaOrActor.actor ??
      metaOrActor.id ??
      fallbackActor;
    const rawReason =
      metaOrActor.reason ??
      metaOrActor.reasonCode ??
      metaOrActor.note ??
      null;

    const actorStr =
      typeof rawActor === 'string' || typeof rawActor === 'number'
        ? String(rawActor).trim()
        : fallbackActor;
    const reasonStr =
      typeof rawReason === 'string' || typeof rawReason === 'number'
        ? String(rawReason).trim()
        : '';

    return {
      actorId: (actorStr || fallbackActor).slice(0, 128),
      reason: reasonStr ? reasonStr.slice(0, 64) : null
    };
  }

  return { actorId: fallbackActor, reason: null };
}

function normalizeReasonCode(reasonCode, fallback = 'SERVER_5XX') {
  if (typeof reasonCode === 'string' || typeof reasonCode === 'number') {
    const trimmed = String(reasonCode).trim();
    if (trimmed) return trimmed.slice(0, 64);
  }
  return fallback;
}

function formatStateWithEnv(state, envManual) {
  return {
    ...state,
    envManual,
    active: envManual || Boolean(state.manualEnabled) || Boolean(state.autoEnabled)
  };
}

function buildDbUnavailableState(envManual, err = null) {
  console.error(
    '[maintenanceService] DB unavailable:',
    err?.code || err?.message || 'DB_UNAVAILABLE'
  );

  const manualEnabled = Boolean(cachedState?.manualEnabled);
  const autoEnabled = Boolean(cachedState?.autoEnabled);
  const baseState = {
    manualEnabled,
    autoEnabled,
    reasonCode: 'DB_UNAVAILABLE',
    updatedBy: cachedState?.updatedBy || 'system',
    updatedAt: cachedState?.updatedAt ?? new Date().toISOString()
  };

  return formatStateWithEnv(baseState, Boolean(envManual));
}

function mapRowToState(row) {
  const fallbackRow = row || {
    manual_enabled: false,
    auto_enabled: false,
    reason_code: null,
    updated_by: 'system',
    updated_at: new Date().toISOString()
  };

  return {
    manualEnabled: Boolean(fallbackRow.manual_enabled),
    autoEnabled: Boolean(fallbackRow.auto_enabled),
    reasonCode: fallbackRow.reason_code || null,
    updatedBy: fallbackRow.updated_by || null,
    updatedAt: fallbackRow.updated_at
  };
}

function invalidateCache() {
  cachedState = null;
  cachedAt = 0;
}

function setCachedState(state) {
  cachedState = state;
  cachedAt = Date.now();
}

async function runSerializedMutation(mutationFn) {
  const previous = mutationInFlight ? mutationInFlight.catch(() => null) : Promise.resolve(null);
  const current = previous.then(() => mutationFn());
  mutationInFlight = current;

  try {
    return await current;
  } finally {
    if (mutationInFlight === current) {
      mutationInFlight = null;
    }
  }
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
  const envManual = parseEnvMaintenanceFlag();
  const now = Date.now();

  if (forceRefresh) {
    invalidateCache();
  } else if (cachedState && now - cachedAt < CACHE_TTL_MS) {
    return formatStateWithEnv(cachedState, envManual);
  }

  if (readInFlight) {
    const baseState = await readInFlight;
    if (baseState?.reasonCode === 'DB_UNAVAILABLE') {
      return formatStateWithEnv(baseState, envManual);
    }
    return formatStateWithEnv(baseState, envManual);
  }

  readInFlight = (async () => {
    try {
      const { rows } = await pool.query(
        `SELECT manual_enabled, auto_enabled, reason_code, updated_by, updated_at
         FROM platform_maintenance
         WHERE id = 1`
      );

      const state = mapRowToState(rows[0]);
      setCachedState(state);
      return state;
    } catch (err) {
      console.error('[maintenanceService] DB read failed:', err?.code || 'DB_ERROR');
      return buildDbUnavailableState(parseEnvMaintenanceFlag(), err);
    } finally {
      readInFlight = null;
    }
  })();

  const resolved = await readInFlight;
  if (resolved.reasonCode === 'DB_UNAVAILABLE') {
    return formatStateWithEnv(resolved, envManual);
  }
  return formatStateWithEnv(resolved, envManual);
}

export async function setManualMaintenance(enabled, metaOrActor = 'admin') {
  const value = Boolean(enabled);
  const { actorId, reason } = normalizeMetaOrActor(metaOrActor, 'admin');
  const nextReasonCode = value ? (reason || 'MANUAL_TOGGLE') : null;

  return runSerializedMutation(async () => {
    invalidateCache();
    try {
      const { rows } = await pool.query(
        `INSERT INTO platform_maintenance (id, manual_enabled, auto_enabled, reason_code, updated_by, updated_at)
         VALUES (1, $1, FALSE, $2, $3, NOW())
         ON CONFLICT (id) DO UPDATE
         SET manual_enabled = EXCLUDED.manual_enabled,
             reason_code = CASE
               WHEN EXCLUDED.manual_enabled THEN EXCLUDED.reason_code
               WHEN platform_maintenance.auto_enabled THEN platform_maintenance.reason_code
               ELSE NULL
             END,
             updated_by = EXCLUDED.updated_by,
             updated_at = NOW()
         RETURNING manual_enabled, auto_enabled, reason_code, updated_by, updated_at`,
        [value, nextReasonCode, actorId]
      );

      const state = mapRowToState(rows[0]);
      setCachedState(state);
      return formatStateWithEnv(state, parseEnvMaintenanceFlag());
    } catch (err) {
      invalidateCache();
      console.error('[maintenanceService] Manual update failed:', err?.code || 'DB_ERROR');
      throw new Error('MAINTENANCE_UPDATE_FAILED');
    }
  });
}

export async function triggerAutoMaintenance(reasonCode = 'SERVER_5XX', err = null) {
  const normalizedReason = normalizeReasonCode(reasonCode, 'SERVER_5XX');
  const now = Date.now();

  if (autoTriggerInFlight) {
    return autoTriggerInFlight;
  }

  if (now - lastAutoTriggerAt < AUTO_TRIGGER_COOLDOWN_MS) {
    return;
  }

  lastAutoTriggerAt = now;

  autoTriggerInFlight = runSerializedMutation(async () => {
    console.error(
      `[maintenanceService] Auto maintenance triggered (${normalizedReason}):`,
      err?.code || 'GUARD'
    );

    try {
      const { rows } = await pool.query(
        `INSERT INTO platform_maintenance (id, manual_enabled, auto_enabled, reason_code, updated_by, updated_at)
         VALUES (1, FALSE, TRUE, $1, 'auto_guard', NOW())
         ON CONFLICT (id) DO UPDATE
         SET auto_enabled = TRUE,
             reason_code = EXCLUDED.reason_code,
             updated_by = 'auto_guard',
             updated_at = NOW()
         RETURNING manual_enabled, auto_enabled, reason_code, updated_by, updated_at`,
        [normalizedReason]
      );

      const state = mapRowToState(rows[0]);
      setCachedState(state);
    } catch (dbErr) {
      invalidateCache();
      console.error('[maintenanceService] Auto persist failed:', dbErr?.code || 'DB_ERROR');
    } finally {
      autoTriggerInFlight = null;
    }
  });

  return autoTriggerInFlight;
}

export async function clearAutoMaintenance(metaOrActor = 'admin') {
  const { actorId, reason } = normalizeMetaOrActor(metaOrActor, 'admin');

  return runSerializedMutation(async () => {
    invalidateCache();
    try {
      const { rows } = await pool.query(
        `INSERT INTO platform_maintenance (id, manual_enabled, auto_enabled, reason_code, updated_by, updated_at)
         VALUES (1, FALSE, FALSE, NULL, $1, NOW())
         ON CONFLICT (id) DO UPDATE
         SET auto_enabled = FALSE,
             reason_code = CASE
               WHEN platform_maintenance.manual_enabled THEN COALESCE($2, platform_maintenance.reason_code, 'MANUAL_TOGGLE')
               ELSE NULL
             END,
             updated_by = $1,
             updated_at = NOW()
         RETURNING manual_enabled, auto_enabled, reason_code, updated_by, updated_at`,
        [actorId, reason]
      );

      const state = mapRowToState(rows[0]);
      setCachedState(state);
      return formatStateWithEnv(state, parseEnvMaintenanceFlag());
    } catch (err) {
      invalidateCache();
      console.error('[maintenanceService] Clear auto failed:', err?.code || 'DB_ERROR');
      throw new Error('MAINTENANCE_CLEAR_FAILED');
    }
  });
}
