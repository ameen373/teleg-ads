// config/envConfig.js
import dotenv from "dotenv";

if (!process.env.VERCEL) {
  dotenv.config();
}

function stripWrappingQuotes(rawValue) {
  return String(rawValue ?? "")
    .trim()
    .replace(/^['"]|['"]$/g, "")
    .trim();
}

function normalizeWebAppUrl(rawValue, fallback = "https://tg-ads-theta.vercel.app/") {
  const cleaned = stripWrappingQuotes(rawValue);
  if (!cleaned) return fallback;
  const withScheme = /^https?:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`;
  try {
    const parsed = new URL(withScheme);
    if (!["http:", "https:"].includes(parsed.protocol)) return fallback;
    return parsed.toString().endsWith("/") ? parsed.toString() : `${parsed.toString()}/`;
  } catch {
    return fallback;
  }
}

export function parseNumberEnv(rawValue, fallback, minValue = null) {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === "") {
    return fallback;
  }
  const num = Number(stripWrappingQuotes(rawValue));
  if (!Number.isFinite(num)) return fallback;
  if (minValue !== null && num < minValue) return fallback;
  return num;
}

export function parseNonNegativeNumberEnv(rawValue, fallback) {
  return parseNumberEnv(rawValue, fallback, 0);
}

export function parsePositiveNumberEnv(rawValue, fallback) {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === "") {
    return fallback;
  }
  const num = Number(stripWrappingQuotes(rawValue));
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

export function parsePlatformFeePercent(rawValue, fallback = 10) {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === "") {
    return fallback;
  }
  const num = Number(stripWrappingQuotes(rawValue));
  if (!Number.isFinite(num) || num < 0 || num >= 100) {
    return fallback;
  }
  return num;
}

export function parseBooleanEnv(rawValue, fallback = false) {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === "") {
    return fallback;
  }
  const normalized = stripWrappingQuotes(rawValue).toLowerCase();
  if (["true", "1", "yes", "on"].includes(normalized)) return true;
  if (["false", "0", "no", "off"].includes(normalized)) return false;
  return fallback;
}

export function sanitizeEnvId(rawValue) {
  return String(rawValue || "")
    .replace(/['"\s]/g, "")
    .trim();
}

export function normalizeBotUsername(rawUsername, fallback = "TGAds_bot") {
  const cleaned = stripWrappingQuotes(rawUsername)
    .replace(/^@/, "")
    .replace(/[^a-zA-Z0-9_]/g, "");
  return cleaned || fallback;
}

export const PLATFORM_NAME = "TG Ads";
export const IS_VERCEL = Boolean(process.env.VERCEL);
export const NODE_ENV = stripWrappingQuotes(process.env.NODE_ENV) || "development";

export const WEBAPP_URL = normalizeWebAppUrl(
  process.env.WEBAPP_URL ||
    process.env.APP_URL ||
    (process.env.VERCEL_PROJECT_PRODUCTION_URL
      ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
      : "") ||
    (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : ""),
  "https://tg-ads-theta.vercel.app/"
);

export const DATABASE_URL = stripWrappingQuotes(
  process.env.DATABASE_URL || process.env.NEON_DATABASE_URL || ""
);

export const BOT_TOKEN = stripWrappingQuotes(process.env.BOT_TOKEN || "");
export const BOT_USERNAME = normalizeBotUsername(
  process.env.BOT_USERNAME || process.env.TG_ADS_BOT_USERNAME,
  "TGAds_bot"
);
export const BOT_LINK = `https://t.me/${BOT_USERNAME}`;

export const VIEWS_CHECK_CHAT_ID = sanitizeEnvId(process.env.VIEWS_CHECK_CHAT_ID || "");

export const OWNER_ID = sanitizeEnvId(
  process.env.OWNER_TELEGRAM_ID || process.env.ADMIN_TELEGRAM_ID || ""
);

export const MEDIA_STORAGE_CHAT_ID =
  sanitizeEnvId(process.env.MEDIA_STORAGE_CHAT_ID || "") ||
  VIEWS_CHECK_CHAT_ID ||
  OWNER_ID;

export const EXTRA_ADMIN_IDS = String(process.env.ADMIN_TELEGRAM_IDS || "")
  .split(",")
  .map((id) => sanitizeEnvId(id))
  .filter(Boolean);

export const ADMIN_IDS = new Set([OWNER_ID, ...EXTRA_ADMIN_IDS].filter(Boolean));

let warnedEmptyAdminIds = false;
if (ADMIN_IDS.size === 0 && !warnedEmptyAdminIds) {
  warnedEmptyAdminIds = true;
  console.warn("[TG Ads envConfig warning] ADMIN_IDS is empty (set OWNER_TELEGRAM_ID, ADMIN_TELEGRAM_ID, or ADMIN_TELEGRAM_IDS)");
}

export const CRON_SECRET = stripWrappingQuotes(process.env.CRON_SECRET || "");
export const CRON_SYNC_PATH = stripWrappingQuotes(process.env.CRON_SYNC_PATH) || "/api/cron/sync";
export const CRON_RUN_PATH = stripWrappingQuotes(process.env.CRON_RUN_PATH) || "/api/cron/run";
export const CRON_SCHEDULE = stripWrappingQuotes(process.env.CRON_SCHEDULE) || "0 0 * * *";

export const dbConfig = {
  connectionString: DATABASE_URL,
  sslMode: stripWrappingQuotes(process.env.PGSSLMODE || process.env.PG_SSL_MODE) || "verify-full",
  max: parsePositiveNumberEnv(process.env.PG_POOL_MAX, IS_VERCEL ? 2 : 12),
  idleTimeoutMillis: parsePositiveNumberEnv(
    process.env.PG_IDLE_TIMEOUT_MS,
    IS_VERCEL ? 3000 : 15000
  ),
  connectionTimeoutMillis: parsePositiveNumberEnv(
    process.env.PG_CONNECT_TIMEOUT_MS,
    12000
  ),
  sslEnabled: parseBooleanEnv(process.env.PG_SSL, true),
  maxUses: parsePositiveNumberEnv(process.env.PG_MAX_USES, IS_VERCEL ? 250 : 7500)
};

export const platformFeePercent = parsePlatformFeePercent(
  process.env.PLATFORM_FEE_PERCENT,
  10
);
export const platformFeeRate = platformFeePercent / 100;

export const AUTO_SYNC_INTERVAL_MS = parsePositiveNumberEnv(
  process.env.AUTO_SYNC_INTERVAL_MS,
  10 * 60 * 1000
);
export const LIVE_STATS_SYNC_INTERVAL_MS = parsePositiveNumberEnv(
  process.env.LIVE_STATS_SYNC_INTERVAL_MS,
  60 * 1000
);

const viewsSyncBatchSize = Math.max(
  1,
  Math.floor(parsePositiveNumberEnv(process.env.VIEWS_SYNC_BATCH_SIZE, 10))
);

const viewsSyncMaxBatchSize = Math.max(
  viewsSyncBatchSize,
  Math.floor(parsePositiveNumberEnv(process.env.VIEWS_SYNC_MAX_BATCH_SIZE, viewsSyncBatchSize))
);

const viewsSyncMinIntervalSec = Math.max(
  15,
  Math.floor(parsePositiveNumberEnv(process.env.VIEWS_SYNC_MIN_INTERVAL_SEC, 60))
);

const viewsSyncCooldownSec = Math.max(
  15,
  Math.floor(parsePositiveNumberEnv(process.env.VIEWS_SYNC_COOLDOWN_SEC, 60))
);

const viewsSync429BackoffSec = Math.max(
  15,
  Math.floor(parsePositiveNumberEnv(process.env.VIEWS_SYNC_429_BACKOFF_SEC, 90))
);

const vercelFunctionBudgetCapMs = IS_VERCEL ? 25000 : 28000;
const syncBudgetMs = Math.min(
  vercelFunctionBudgetCapMs,
  parsePositiveNumberEnv(process.env.SYNC_BUDGET_MS, 20000)
);

export const VIEWS_SYNC_CONFIG = {
  batchSize: viewsSyncBatchSize,
  maxBatchSize: viewsSyncMaxBatchSize,
  minIntervalSec: viewsSyncMinIntervalSec,
  minIntervalMs: viewsSyncMinIntervalSec * 1000,
  cooldownSec: viewsSyncCooldownSec,
  cooldownMs: viewsSyncCooldownSec * 1000,
  rateLimitBackoffSec: viewsSync429BackoffSec,
  rateLimitBackoffMs: viewsSync429BackoffSec * 1000,
  syncBudgetMs
};

export const config = {
  platformName: PLATFORM_NAME,
  env: NODE_ENV,
  isVercel: IS_VERCEL,
  webappUrl: WEBAPP_URL,
  port: parsePositiveNumberEnv(process.env.PORT, 3000),
  botUsername: BOT_USERNAME,
  botLink: BOT_LINK,
  botToken: BOT_TOKEN,
  databaseUrl: DATABASE_URL,
  ownerId: OWNER_ID,
  mediaStorageChatId: MEDIA_STORAGE_CHAT_ID,
  adminIds: ADMIN_IDS,
  depositNetwork: stripWrappingQuotes(process.env.DEPOSIT_NETWORK) || "USDT - BEP20",
  withdrawalNetwork:
    stripWrappingQuotes(process.env.WITHDRAWAL_NETWORK) || "USDT - TRC20",
  depositAddress:
    stripWrappingQuotes(process.env.DEPOSIT_WALLET_BEP20) ||
    "0xf9278f55585a0e6e35f12299493134056f2f19b0",
  minDepositUsd: parsePositiveNumberEnv(process.env.MIN_DEPOSIT_USD, 10.0),
  minWithdrawalUsd: parsePositiveNumberEnv(process.env.MIN_WITHDRAWAL_USD, 30.0),
  withdrawalFeeUsd: parseNonNegativeNumberEnv(process.env.WITHDRAWAL_FEE_USD, 3.0),
  earningsHoldHours: parseNonNegativeNumberEnv(process.env.EARNINGS_HOLD_HOURS, 24),
  referralCommissionRate: parseNonNegativeNumberEnv(
    process.env.REFERRAL_COMMISSION_RATE,
    0.1
  ),
  platformFeePercent,
  platformFeeRate,
  minCpmPrice: parsePositiveNumberEnv(process.env.MIN_CPM_PRICE, 1.0),
  maxCpmPrice: parsePositiveNumberEnv(process.env.MAX_CPM_PRICE, 3.0),
  autoApproveSubscribers: parseNonNegativeNumberEnv(
    process.env.AUTO_APPROVE_SUBSCRIBERS,
    1000
  ),
  openTargetingMinBudget: parseNonNegativeNumberEnv(
    process.env.OPEN_TARGETING_MIN_BUDGET,
    1000.0
  ),
  channelPollIntervalMs: parsePositiveNumberEnv(
    process.env.CHANNEL_POLL_INTERVAL_MS,
    3000
  ),
  adminApiKey: stripWrappingQuotes(process.env.ADMIN_API_KEY || ""),
  cronSecret: CRON_SECRET,
  cronSyncPath: CRON_SYNC_PATH,
  cronRunPath: CRON_RUN_PATH,
  cronSchedule: CRON_SCHEDULE,
  viewsCheckChatId: VIEWS_CHECK_CHAT_ID,
  viewsSyncBatchSize,
  viewsSyncMaxBatchSize,
  viewsSyncMinIntervalSec,
  viewsSyncCooldownSec,
  viewsSync429BackoffSec,
  viewsSyncConfig: VIEWS_SYNC_CONFIG,
  initDataMaxAgeSeconds: parsePositiveNumberEnv(
    process.env.INIT_DATA_MAX_AGE_SECONDS,
    86400
  ),
  jsonBodyLimit: stripWrappingQuotes(process.env.JSON_BODY_LIMIT) || "25mb",
  autoSyncIntervalMs: AUTO_SYNC_INTERVAL_MS,
  liveStatsSyncIntervalMs: LIVE_STATS_SYNC_INTERVAL_MS,
  syncBudgetMs,
  db: dbConfig
};

export const VIEWS_SYNC_BATCH_SIZE = config.viewsSyncBatchSize;

export const TG_RATE_LIMIT_CONFIG = {
  maxConcurrentRequests: Math.max(
    1,
    Math.floor(parsePositiveNumberEnv(process.env.TG_MAX_CONCURRENT_REQUESTS, 8))
  ),
  requestTimeoutMs: parsePositiveNumberEnv(process.env.TG_REQUEST_TIMEOUT_MS, 8000),
  defaultRetryAfterSeconds: parsePositiveNumberEnv(
    process.env.TG_DEFAULT_RETRY_AFTER_SEC,
    2
  ),
  maxRetryAfterSeconds: parsePositiveNumberEnv(
    process.env.TG_MAX_RETRY_AFTER_SEC,
    60
  ),
  cacheTtlMs: parsePositiveNumberEnv(process.env.TG_CACHE_TTL_MS, 30 * 1000),
  cacheMaxEntries: Math.max(
    50,
    Math.floor(parsePositiveNumberEnv(process.env.TG_CACHE_MAX_ENTRIES, 2000))
  ),
  batchDelayMs: parseNonNegativeNumberEnv(process.env.TG_BATCH_DELAY_MS, 150),
  syncBudgetMs
};

export function isUserAdmin(uid) {
  const cleanId = sanitizeEnvId(uid);
  if (!cleanId || ADMIN_IDS.size === 0) return false;
  return ADMIN_IDS.has(cleanId);
}

export function validateCronAndSyncEnv() {
  const missing = [];
  const warnings = [];

  if (!DATABASE_URL) missing.push("DATABASE_URL");
  if (!BOT_TOKEN) missing.push("BOT_TOKEN");
  if (!CRON_SECRET) missing.push("CRON_SECRET");
  if (!VIEWS_CHECK_CHAT_ID) warnings.push("VIEWS_CHECK_CHAT_ID");

  if (
    process.env.VIEWS_SYNC_BATCH_SIZE !== undefined &&
    String(process.env.VIEWS_SYNC_BATCH_SIZE).trim() !== ""
  ) {
    const rawBatch = Number(stripWrappingQuotes(process.env.VIEWS_SYNC_BATCH_SIZE));
    if (!Number.isFinite(rawBatch) || rawBatch < 1) {
      warnings.push("VIEWS_SYNC_BATCH_SIZE (fallback applied)");
    }
  }

  if (viewsSyncMaxBatchSize < viewsSyncBatchSize) {
    warnings.push("VIEWS_SYNC_MAX_BATCH_SIZE (clamped to batchSize)");
  }

  if (syncBudgetMs >= 30000 && IS_VERCEL) {
    warnings.push("SYNC_BUDGET_MS (capped under Vercel 30s limit)");
  }

  return {
    ok: missing.length === 0,
    missing,
    warnings,
    viewsCheckChatIdConfigured: Boolean(VIEWS_CHECK_CHAT_ID),
    viewsSyncBatchSize: VIEWS_SYNC_BATCH_SIZE,
    viewsSyncMaxBatchSize,
    viewsSyncMinIntervalSec,
    viewsSyncCooldownSec,
    viewsSync429BackoffSec,
    syncBudgetMs,
    cronSecretConfigured: Boolean(CRON_SECRET)
  };
}

export function getEnvHealthSummary() {
  const syncCheck = validateCronAndSyncEnv();
  return {
    platformName: PLATFORM_NAME,
    env: NODE_ENV,
    isVercel: IS_VERCEL,
    webappUrl: WEBAPP_URL,
    hasDatabaseUrl: Boolean(DATABASE_URL),
    sslMode: dbConfig.sslMode,
    hasBotToken: Boolean(BOT_TOKEN),
    botUsername: BOT_USERNAME,
    hasViewsCheckChatId: Boolean(VIEWS_CHECK_CHAT_ID),
    viewsSyncBatchSize: VIEWS_SYNC_BATCH_SIZE,
    viewsSyncMaxBatchSize,
    viewsSyncMinIntervalSec,
    viewsSyncCooldownSec,
    viewsSync429BackoffSec,
    syncBudgetMs,
    cronSchedule: CRON_SCHEDULE,
    cronSyncPath: CRON_SYNC_PATH,
    cronRunPath: CRON_RUN_PATH,
    hasCronSecret: Boolean(CRON_SECRET),
    syncEnvMissing: syncCheck.missing,
    syncEnvWarnings: syncCheck.warnings,
    hasAdminApiKey: Boolean(config.adminApiKey),
    adminCount: ADMIN_IDS.size
  };
}

export const envConfig = {
  ...config,
  dbConfig,
  viewsSync: VIEWS_SYNC_CONFIG,
  tgRateLimit: TG_RATE_LIMIT_CONFIG,
  isUserAdmin,
  validateCronAndSyncEnv,
  getEnvHealthSummary
};

export default envConfig;
