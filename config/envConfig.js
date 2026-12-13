import dotenv from "dotenv";

dotenv.config();

export function parseNumberEnv(rawValue, fallback, minValue = null) {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === "") {
    return fallback;
  }
  const num = Number(String(rawValue).trim());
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
  const num = Number(String(rawValue).trim());
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

export function parseBooleanEnv(rawValue, fallback = false) {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === "") {
    return fallback;
  }
  const normalized = String(rawValue).trim().toLowerCase();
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
  const cleaned = String(rawUsername || "")
    .trim()
    .replace(/^@/, "")
    .replace(/[^a-zA-Z0-9_]/g, "");
  return cleaned || fallback;
}

export const IS_VERCEL = Boolean(process.env.VERCEL);
export const NODE_ENV = String(process.env.NODE_ENV || "development").trim();

export const DATABASE_URL = String(
  process.env.DATABASE_URL || process.env.NEON_DATABASE_URL || ""
)
  .trim()
  .replace(/^['"]|['"]$/g, "");

export const BOT_TOKEN = String(process.env.BOT_TOKEN || "").trim();
export const BOT_USERNAME = normalizeBotUsername(
  process.env.BOT_USERNAME || process.env.TG_ADS_BOT_USERNAME,
  "TGAds_bot"
);
export const BOT_LINK = `https://t.me/${BOT_USERNAME}`;

export const VIEWS_CHECK_CHAT_ID = sanitizeEnvId(process.env.VIEWS_CHECK_CHAT_ID || "");
export const HAS_VIEWS_CHECK_CHAT_ID = Boolean(VIEWS_CHECK_CHAT_ID);
export const IS_VIEWS_CHECK_CHAT_CONFIGURED = HAS_VIEWS_CHECK_CHAT_ID;

export function getViewsCheckChatId() {
  return VIEWS_CHECK_CHAT_ID;
}

export function hasViewsCheckChatId() {
  return HAS_VIEWS_CHECK_CHAT_ID;
}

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

// ثوابت دقة احتساب المشاهدات الصغيرة حتى 6 خانات عشرية
export const VIEW_PRECISION_DECIMALS = 6;
export const VIEW_PRECISION_SCALE = 1_000_000;
export const SINGLE_VIEW_UNITS = 1;
export const MIN_MICRO_VIEW_AMOUNT = parsePositiveNumberEnv(
  process.env.MIN_MICRO_VIEW_AMOUNT,
  1 / VIEW_PRECISION_SCALE
);

export function roundToViewPrecision(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Number(num.toFixed(VIEW_PRECISION_DECIMALS));
}

export function calculateSingleViewReward(cpmPrice, precisionDecimals = VIEW_PRECISION_DECIMALS) {
  const cpm = Number(cpmPrice);
  if (!Number.isFinite(cpm) || cpm <= 0) return 0;
  const decimals = Number.isInteger(precisionDecimals) && precisionDecimals >= 0 && precisionDecimals <= 12
    ? precisionDecimals
    : VIEW_PRECISION_DECIMALS;
  return Number((cpm / 1000).toFixed(decimals));
}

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

export const config = {
  env: NODE_ENV,
  isVercel: IS_VERCEL,
  port: parsePositiveNumberEnv(process.env.PORT, 3000),
  botUsername: BOT_USERNAME,
  botLink: BOT_LINK,
  viewsCheckChatId: VIEWS_CHECK_CHAT_ID,
  hasViewsCheckChatId: HAS_VIEWS_CHECK_CHAT_ID,
  viewPrecisionDecimals: VIEW_PRECISION_DECIMALS,
  viewPrecisionScale: VIEW_PRECISION_SCALE,
  minMicroViewAmount: MIN_MICRO_VIEW_AMOUNT,
  depositNetwork: String(process.env.DEPOSIT_NETWORK || "USDT - BEP20").trim(),
  withdrawalNetwork: String(process.env.WITHDRAWAL_NETWORK || "USDT - TRC20").trim(),
  depositAddress: String(
    process.env.DEPOSIT_WALLET_BEP20 ||
      "0xf9278f55585a0e6e35f12299493134056f2f19b0"
  ).trim(),
  minDepositUsd: parsePositiveNumberEnv(process.env.MIN_DEPOSIT_USD, 10.0),
  minWithdrawalUsd: parsePositiveNumberEnv(process.env.MIN_WITHDRAWAL_USD, 30.0),
  withdrawalFeeUsd: parseNonNegativeNumberEnv(process.env.WITHDRAWAL_FEE_USD, 3.0),
  earningsHoldHours: parseNonNegativeNumberEnv(process.env.EARNINGS_HOLD_HOURS, 24),
  referralCommissionRate: parseNonNegativeNumberEnv(
    process.env.REFERRAL_COMMISSION_RATE,
    0.1
  ),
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
  adminApiKey: String(process.env.ADMIN_API_KEY || "").trim(),
  initDataMaxAgeSeconds: parsePositiveNumberEnv(
    process.env.INIT_DATA_MAX_AGE_SECONDS,
    86400
  ),
  jsonBodyLimit: String(process.env.JSON_BODY_LIMIT || "25mb").trim()
};

// الفاصل الزمني للمزامنة وتحديث الإحصائيات كل دقيقة واحدة افتراضياً (60 * 1000 مللي ثانية)
export const ONE_MINUTE_SYNC_INTERVAL_MS = 60 * 1000;
export const AUTO_SYNC_INTERVAL_MS = parsePositiveNumberEnv(
  process.env.AUTO_SYNC_INTERVAL_MS,
  ONE_MINUTE_SYNC_INTERVAL_MS
);
export const LIVE_STATS_SYNC_INTERVAL_MS = parsePositiveNumberEnv(
  process.env.LIVE_STATS_SYNC_INTERVAL_MS,
  ONE_MINUTE_SYNC_INTERVAL_MS
);
export const STATS_SYNC_INTERVAL_MS = LIVE_STATS_SYNC_INTERVAL_MS;
export const VIEWS_SYNC_BATCH_SIZE = parsePositiveNumberEnv(
  process.env.VIEWS_SYNC_BATCH_SIZE,
  20
);

export function isUserAdmin(uid) {
  const cleanId = sanitizeEnvId(uid);
  if (!cleanId || ADMIN_IDS.size === 0) return false;
  return ADMIN_IDS.has(cleanId);
}
