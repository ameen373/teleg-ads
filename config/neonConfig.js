// config/neonConfig.js
import pg from "pg";
import {
  DATABASE_URL,
  IS_VERCEL,
  dbConfig,
  parsePositiveNumberEnv,
  validateCronAndSyncEnv
} from "./envConfig.js";

const { Pool, types } = pg;

const globalForPg = globalThis;

// تسجيل محولات الأنواع لمرة واحدة لمنع تراكمها عند إعادة التهيئة
if (!globalForPg.__tgAdsPgTypeParsersRegistered) {
  types.setTypeParser(1700, (val) => (val === null ? null : Number(val)));
  types.setTypeParser(20, (val) => (val === null ? null : Number(val)));
  globalForPg.__tgAdsPgTypeParsersRegistered = true;
}

if (!globalForPg.__tgAdsSyncEnvValidated) {
  const syncValidation = validateCronAndSyncEnv();
  if (syncValidation.warnings.length > 0) {
    console.warn(
      "[TG Ads Sync Config Warning] Optional/fallback env items:",
      syncValidation.warnings.join(", ")
    );
  }
  if (IS_VERCEL && !syncValidation.cronSecretConfigured) {
    console.warn(
      "[TG Ads Cron Config Warning] CRON_SECRET is missing on Vercel."
    );
  }
  globalForPg.__tgAdsSyncEnvValidated = true;
}

const CONNECTION_TIMEOUT_MS = parsePositiveNumberEnv(
  dbConfig.connectionTimeoutMillis,
  IS_VERCEL ? 10000 : 10000
);
const LOCK_TIMEOUT_MS = parsePositiveNumberEnv(
  process.env.PG_LOCK_TIMEOUT_MS,
  IS_VERCEL ? 4000 : 5000
);
const STATEMENT_TIMEOUT_MS = Math.max(
  LOCK_TIMEOUT_MS + 3000,
  parsePositiveNumberEnv(
    process.env.PG_STATEMENT_TIMEOUT_MS,
    IS_VERCEL ? 12000 : 30000
  )
);
const QUERY_TIMEOUT_MS = Math.max(
  STATEMENT_TIMEOUT_MS + 2000,
  parsePositiveNumberEnv(
    process.env.PG_QUERY_TIMEOUT_MS,
    STATEMENT_TIMEOUT_MS + 2000
  )
);
const IDLE_TIMEOUT_MS = IS_VERCEL
  ? Math.min(Math.max(1000, Number(dbConfig.idleTimeoutMillis) || 5000), 10000)
  : Math.max(5000, Number(dbConfig.idleTimeoutMillis) || 30000);
const POOL_MAX_CONNECTIONS = IS_VERCEL
  ? Math.min(Math.max(1, Number(dbConfig.max) || 2), 3)
  : Math.max(1, Number(dbConfig.max) || 10);

export function sanitizeDbError(err) {
  const rawMsg = String(err?.message || "Database error");
  const safeMsg = DATABASE_URL
    ? rawMsg.split(DATABASE_URL).join("[REDACTED_DATABASE_URL]")
    : rawMsg.replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, "[REDACTED_DATABASE_URL]");
  const sanitized = new Error(safeMsg);
  if (err?.code) sanitized.code = err.code;
  if (err?.name) sanitized.name = err.name;
  if (err?.statusCode) sanitized.statusCode = err.statusCode;
  return sanitized;
}

function normalizeConnectionStringForSslMode(rawUrl, sslMode) {
  if (!rawUrl || !sslMode) return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    if (!parsed.searchParams.has("sslmode")) {
      parsed.searchParams.set("sslmode", sslMode);
    }
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

function resolveSslConfig() {
  if (!dbConfig.sslEnabled) return false;
  const rawOverride = String(
    process.env.DB_SSL_REJECT_UNAUTHORIZED ??
      process.env.PG_SSL_REJECT_UNAUTHORIZED ??
      ""
  )
    .trim()
    .toLowerCase();

  if (rawOverride === "false" || rawOverride === "0" || rawOverride === "no") {
    return { rejectUnauthorized: false };
  }

  const mode = String(dbConfig.sslMode || "verify-full").trim().toLowerCase();
  if (mode === "disable") return false;
  // الحفاظ على التحقق الكامل للشهادة لـ verify-full وrequire/verify-ca
  return { rejectUnauthorized: true };
}

function createNeonPool() {
  if (!DATABASE_URL) {
    console.warn("[TG Ads Neon Config] DATABASE_URL is not configured.");
  }

  const effectiveConnectionString = DATABASE_URL
    ? normalizeConnectionStringForSslMode(DATABASE_URL, dbConfig.sslMode)
    : undefined;

  const poolOptions = {
    connectionString: effectiveConnectionString,
    max: POOL_MAX_CONNECTIONS,
    idleTimeoutMillis: IDLE_TIMEOUT_MS,
    connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
    query_timeout: QUERY_TIMEOUT_MS,
    statement_timeout: STATEMENT_TIMEOUT_MS,
    lock_timeout: LOCK_TIMEOUT_MS,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10000,
    allowExitOnIdle: IS_VERCEL,
    ssl: resolveSslConfig()
  };

  if (Number.isFinite(dbConfig.maxUses) && dbConfig.maxUses > 0) {
    poolOptions.maxUses = dbConfig.maxUses;
  }

  const poolInstance = new Pool(poolOptions);

  poolInstance.on("error", (err) => {
    const safeErr = sanitizeDbError(err);
    const meta = [safeErr.name, safeErr.code].filter(Boolean).join("/");
    console.error(
      `[TG Ads Neon Pool Error]${meta ? ` (${meta})` : ""}:`,
      safeErr.message
    );
  });

  return poolInstance;
}

export function getPool() {
  if (!DATABASE_URL) {
    throw new Error("DATABASE_URL is not configured for TG Ads Neon PostgreSQL");
  }
  if (!globalForPg.__tgAdsNeonPool) {
    globalForPg.__tgAdsNeonPool = createNeonPool();
  }
  return globalForPg.__tgAdsNeonPool;
}

// واجهة توافقية تحافظ على التصدير pool مع تأجيل الإنشاء الفعلي للاتصال حتى الاستخدام
export const pool = new Proxy(
  {},
  {
    get(_target, prop) {
      const activePool = getPool();
      const value = activePool[prop];
      return typeof value === "function" ? value.bind(activePool) : value;
    }
  }
);

export const Tables = {
  USERS: "users",
  CHANNELS: "channels",
  CHANNEL_SNAPSHOTS: "channel_snapshots",
  DETECTED_CHANNELS: "detected_channels",
  CAMPAIGNS: "campaigns",
  DRAFTS: "campaign_drafts",
  POST_LOGS: "post_logs",
  TRANSACTIONS: "transactions",
  DEPOSITS: "deposits",
  WITHDRAWALS: "withdrawals",
  EARNING_HOLDS: "earning_holds",
  BUDGET_REWARD_CLAIMS: "budget_reward_claims",
  NOTIFICATIONS: "notifications",
  SYSTEM_HEALTH: "system_health",
  SYSTEM_STATE: "system_state",
  BACKUPS: "database_backups",
  TICKETS: "support_tickets",
  AUDIT_LOGS: "security_audit_logs"
};

// كاش خفيف للحالة الصحية + منع التكرار المتزامن لفحوصات الصحة
let cachedHealthStatus = {
  ok: false,
  checkedAt: 0
};
let inFlightHealthCheck = null;
const HEALTH_CACHE_TTL_MS = 5000;

export async function query(text, params = [], client = null) {
  if (!DATABASE_URL && !client) {
    throw new Error("DATABASE_URL is not configured for TG Ads Neon PostgreSQL");
  }
  const runner = client || getPool();
  try {
    return await runner.query(text, params);
  } catch (err) {
    throw sanitizeDbError(err);
  }
}

export async function withTransaction(callback) {
  if (!DATABASE_URL) {
    throw new Error("DATABASE_URL is not configured for TG Ads Neon PostgreSQL");
  }
  if (typeof callback !== "function") {
    throw new TypeError("withTransaction requires a callback function");
  }
  const activePool = getPool();
  const client = await activePool.connect();
  let transactionStarted = false;
  try {
    await client.query("BEGIN");
    transactionStarted = true;
    const result = await callback(client);
    await client.query("COMMIT");
    transactionStarted = false;
    return result;
  } catch (err) {
    if (transactionStarted) {
      await client.query("ROLLBACK").catch(() => {});
    }
    throw sanitizeDbError(err);
  } finally {
    client.release();
  }
}

export async function checkNeonHealth(forceRefresh = false) {
  if (!DATABASE_URL) return false;
  const now = Date.now();
  if (!forceRefresh && now - cachedHealthStatus.checkedAt < HEALTH_CACHE_TTL_MS) {
    return cachedHealthStatus.ok;
  }
  if (inFlightHealthCheck) {
    return inFlightHealthCheck;
  }

  inFlightHealthCheck = (async () => {
    try {
      const res = await query("SELECT 1 AS ok");
      const isOk = res.rows?.[0]?.ok === 1;
      cachedHealthStatus = {
        ok: isOk,
        checkedAt: Date.now()
      };
      return isOk;
    } catch {
      cachedHealthStatus = {
        ok: false,
        checkedAt: Date.now()
      };
      return false;
    } finally {
      inFlightHealthCheck = null;
    }
  })();

  return inFlightHealthCheck;
}

export async function closePool() {
  if (globalForPg.__tgAdsNeonPool) {
    const existingPool = globalForPg.__tgAdsNeonPool;
    globalForPg.__tgAdsNeonPool = null;
    inFlightHealthCheck = null;
    cachedHealthStatus = { ok: false, checkedAt: 0 };
    await existingPool.end().catch(() => {});
  }
}
