// config/envConfig.js
import dotenv from "dotenv";

dotenv.config();

function stripWrappingQuotes(rawValue) {
  return String(rawValue ?? "")
    .trim()
    .replace(/^['"]|['"]$/g, "")
    .trim();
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

export const IS_VERCEL = Boolean(process.env.VERCEL);
export const NODE_ENV = stripWrappingQuotes(process.env.NODE_ENV) || "development";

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

// عزل صلاحية الإدارة للمالك المحدد فقط عبر معرف تيليجرام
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

export const dbConfig = {
  connectionString: DATABASE_URL,
  max: parsePositiveNumberEnv(process.env.PG_POOL_MAX, IS_VERCEL ? 5 : 12),
  idleTimeoutMillis: parsePositiveNumberEnv(process.env.PG_IDLE_TIMEOUT_MS, 15000),
  connectionTimeoutMillis: parsePositiveNumberEnv(
    process.env.PG_CONNECT_TIMEOUT_MS,
    12000
  ),
  sslEnabled: parseBooleanEnv(process.env.PG_SSL, true),
  maxUses: parsePositiveNumberEnv(process.env.PG_MAX_USES, IS_VERCEL ? 500 : 7500)
};

export const platformFeePercent = parsePlatformFeePercent(
  process.env.PLATFORM_FEE_PERCENT,
  10
);
export const platformFeeRate = platformFeePercent / 100;

export const config = {
  env: NODE_ENV,
  isVercel: IS_VERCEL,
  port: parsePositiveNumberEnv(process.env.PORT, 3000),
  botUsername: BOT_USERNAME,
  botLink: BOT_LINK,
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
  initDataMaxAgeSeconds: parsePositiveNumberEnv(
    process.env.INIT_DATA_MAX_AGE_SECONDS,
    86400
  ),
  jsonBodyLimit: stripWrappingQuotes(process.env.JSON_BODY_LIMIT) || "25mb"
};

export const AUTO_SYNC_INTERVAL_MS = parsePositiveNumberEnv(
  process.env.AUTO_SYNC_INTERVAL_MS,
  2 * 60 * 1000
);
export const LIVE_STATS_SYNC_INTERVAL_MS = parsePositiveNumberEnv(
  process.env.LIVE_STATS_SYNC_INTERVAL_MS,
  60 * 1000
);
export const VIEWS_SYNC_BATCH_SIZE = Math.max(
  1,
  Math.floor(parsePositiveNumberEnv(process.env.VIEWS_SYNC_BATCH_SIZE, 20))
);

export function isUserAdmin(uid) {
  const cleanId = sanitizeEnvId(uid);
  if (!cleanId || ADMIN_IDS.size === 0) return false;
  return ADMIN_IDS.has(cleanId);
}
