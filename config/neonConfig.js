import pg from "pg";
import { DATABASE_URL, dbConfig } from "./envConfig.js";
import {
  clearAutoMaintenanceIfHealthy,
  reportCriticalFailure
} from "../services/maintenanceService.js";

const { Pool, types } = pg;

const globalForPg = globalThis;

// تسجيل محولات الأنواع لمرة واحدة لمنع تراكمها عند إعادة التهيئة
if (!globalForPg.__tgAdsPgTypeParsersRegistered) {
  types.setTypeParser(1700, (val) => (val === null ? null : Number(val)));
  types.setTypeParser(20, (val) => (val === null ? null : Number(val)));
  globalForPg.__tgAdsPgTypeParsersRegistered = true;
}

export function sanitizeDbError(err) {
  const rawMsg = String(err?.message || "Database error");
  const safeMsg = DATABASE_URL
    ? rawMsg.split(DATABASE_URL).join("[REDACTED_DATABASE_URL]")
    : rawMsg.replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, "[REDACTED_DATABASE_URL]");
  const sanitized = new Error(safeMsg);
  if (err?.code) sanitized.code = err.code;
  if (err?.statusCode) sanitized.statusCode = err.statusCode;
  return sanitized;
}

function isDbOutageError(err) {
  const code = String(err?.code || "").toUpperCase();
  if (
    code === "ECONNREFUSED" ||
    code === "ETIMEDOUT" ||
    code === "ENOTFOUND" ||
    code === "ECONNRESET" ||
    code === "EPIPE" ||
    code === "57P01" ||
    code === "57P02" ||
    code === "57P03" ||
    code === "53300" ||
    code === "08000" ||
    code === "08003" ||
    code === "08006"
  ) {
    return true;
  }

  const msg = String(err?.message || "").toLowerCase();
  return (
    msg.includes("connection terminated") ||
    msg.includes("connection timeout") ||
    msg.includes("connect etimedout") ||
    msg.includes("connect econnrefused") ||
    msg.includes("remaining connection slots are reserved") ||
    msg.includes("shutting down") ||
    msg.includes("ssl connection has been closed")
  );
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
  return { rejectUnauthorized: true };
}

function createNeonPool() {
  if (!DATABASE_URL) {
    console.warn("[TG-Ads Neon Config] DATABASE_URL is not configured.");
  }

  const poolOptions = {
    connectionString: DATABASE_URL || undefined,
    max: dbConfig.max,
    idleTimeoutMillis: dbConfig.idleTimeoutMillis,
    connectionTimeoutMillis: dbConfig.connectionTimeoutMillis,
    allowExitOnIdle: Boolean(process.env.VERCEL),
    ssl: resolveSslConfig()
  };

  if (Number.isFinite(dbConfig.maxUses) && dbConfig.maxUses > 0) {
    poolOptions.maxUses = dbConfig.maxUses;
  }

  const poolInstance = new Pool(poolOptions);

  poolInstance.on("error", (err) => {
    const safeErr = sanitizeDbError(err);
    console.error("[TG-Ads Neon Pool Error]:", safeErr.message);
    if (isDbOutageError(err)) {
      reportCriticalFailure("db_connection_failed", safeErr);
    }
  });

  return poolInstance;
}

export function getPool() {
  if (!DATABASE_URL) {
    throw new Error("DATABASE_URL is not configured for TG-Ads Neon PostgreSQL");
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

// كاش خفيف للحالة الصحية لتقليل استعلامات SELECT 1 المتكررة تحت الضغط العالي
let cachedHealthStatus = {
  ok: false,
  checkedAt: 0
};
const HEALTH_CACHE_TTL_MS = 5000;

export async function query(text, params = [], client = null) {
  if (!DATABASE_URL && !client) {
    throw new Error("DATABASE_URL is not configured for TG-Ads Neon PostgreSQL");
  }
  const runner = client || getPool();
  try {
    const result = await runner.query(text, params);
    clearAutoMaintenanceIfHealthy();
    return result;
  } catch (err) {
    const safeErr = sanitizeDbError(err);
    if (isDbOutageError(err)) {
      reportCriticalFailure("db_connection_failed", safeErr);
    }
    throw safeErr;
  }
}

export async function withTransaction(callback) {
  if (!DATABASE_URL) {
    throw new Error("DATABASE_URL is not configured for TG-Ads Neon PostgreSQL");
  }
  if (typeof callback !== "function") {
    throw new TypeError("withTransaction requires a callback function");
  }
  const activePool = getPool();
  let client;
  try {
    client = await activePool.connect();
  } catch (err) {
    const safeErr = sanitizeDbError(err);
    if (isDbOutageError(err)) {
      reportCriticalFailure("db_connection_failed", safeErr);
    }
    throw safeErr;
  }

  let transactionStarted = false;
  try {
    await client.query("BEGIN");
    transactionStarted = true;
    const result = await callback(client);
    await client.query("COMMIT");
    transactionStarted = false;
    clearAutoMaintenanceIfHealthy();
    return result;
  } catch (err) {
    if (transactionStarted) {
      await client.query("ROLLBACK").catch(() => {});
    }
    const safeErr = sanitizeDbError(err);
    if (isDbOutageError(err)) {
      reportCriticalFailure("db_connection_failed", safeErr);
    }
    throw safeErr;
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
  try {
    const res = await query("SELECT 1 AS ok");
    const isOk = res.rows?.[0]?.ok === 1;
    cachedHealthStatus = {
      ok: isOk,
      checkedAt: now
    };
    if (isOk) {
      clearAutoMaintenanceIfHealthy();
    } else {
      reportCriticalFailure("db_connection_failed", new Error("Health check returned unexpected result"));
    }
    return isOk;
  } catch (err) {
    cachedHealthStatus = {
      ok: false,
      checkedAt: now
    };
    reportCriticalFailure("db_connection_failed", err);
    return false;
  }
}

export async function closePool() {
  if (globalForPg.__tgAdsNeonPool) {
    const existingPool = globalForPg.__tgAdsNeonPool;
    globalForPg.__tgAdsNeonPool = null;
    cachedHealthStatus = { ok: false, checkedAt: 0 };
    await existingPool.end().catch(() => {});
  }
}
