import dotenv from "dotenv";
import { CONFIG, WALLET_CONSTANTS } from "../models.js";

dotenv.config();

export function parseNumberEnv(rawValue, fallback) {
  const num = Number(rawValue);
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

export function sanitizeEnvId(rawValue) {
  return String(rawValue || "")
    .replace(/['"\s]/g, "")
    .trim();
}

export const config = {
  port: parseNumberEnv(process.env.PORT, 3000),
  depositAddress: (process.env.DEPOSIT_WALLET_BEP20 || WALLET_CONSTANTS.DEPOSIT_ADDRESS).trim(),
  minDepositUsd: parseNumberEnv(process.env.MIN_DEPOSIT_USD, WALLET_CONSTANTS.MIN_DEPOSIT_USD),
  minWithdrawalUsd: parseNumberEnv(
    process.env.MIN_WITHDRAWAL_USD,
    WALLET_CONSTANTS.MIN_WITHDRAWAL_USD
  ),
  withdrawalFeeUsd: parseNumberEnv(
    process.env.WITHDRAWAL_FEE_USD,
    WALLET_CONSTANTS.WITHDRAWAL_FEE_USD
  ),
  earningsHoldHours: parseNumberEnv(
    process.env.EARNINGS_HOLD_HOURS,
    WALLET_CONSTANTS.EARNINGS_HOLD_HOURS
  ),
  referralCommissionRate: parseNumberEnv(
    process.env.REFERRAL_COMMISSION_RATE,
    WALLET_CONSTANTS.REFERRAL_COMMISSION_RATE
  ),
  adminApiKey: (process.env.ADMIN_API_KEY || "").trim(),
  initDataMaxAgeSeconds: parseNumberEnv(
    process.env.INIT_DATA_MAX_AGE_SECONDS,
    CONFIG.INIT_DATA_MAX_AGE_SECONDS
  )
};

export const BOT_TOKEN = (process.env.BOT_TOKEN || "").trim();
export const BOT_USERNAME = (process.env.BOT_USERNAME || CONFIG.BOT_USERNAME || "adTelega_bot")
  .trim()
  .replace(/^@/, "");
export const VIEWS_CHECK_CHAT_ID = sanitizeEnvId(process.env.VIEWS_CHECK_CHAT_ID || "");

// عزل صلاحية الإدارة للمالك المحدد فقط عبر معرف تيليجرام
export const OWNER_ID = sanitizeEnvId(
  process.env.OWNER_TELEGRAM_ID || process.env.ADMIN_TELEGRAM_ID || ""
);

export const MEDIA_STORAGE_CHAT_ID =
  sanitizeEnvId(process.env.MEDIA_STORAGE_CHAT_ID || "") ||
  VIEWS_CHECK_CHAT_ID ||
  OWNER_ID;

export const EXTRA_ADMIN_IDS = (process.env.ADMIN_TELEGRAM_IDS || "")
  .split(",")
  .map((id) => sanitizeEnvId(id))
  .filter(Boolean);

export const ADMIN_IDS = new Set([OWNER_ID, ...EXTRA_ADMIN_IDS].filter(Boolean));

export const AUTO_SYNC_INTERVAL_MS = 2 * 60 * 1000;
export const LIVE_STATS_SYNC_INTERVAL_MS = 60 * 1000;
export const VIEWS_SYNC_BATCH_SIZE = 20;

export function isUserAdmin(uid) {
  const cleanId = sanitizeEnvId(uid);
  if (!cleanId || ADMIN_IDS.size === 0) return false;
  return ADMIN_IDS.has(cleanId);
}

// روابط الملف:
// يستورد من: dotenv و ../models.js (CONFIG, WALLET_CONSTANTS).
// يصدّر: parseNumberEnv, sanitizeEnvId, config, BOT_TOKEN, BOT_USERNAME, VIEWS_CHECK_CHAT_ID, OWNER_ID, MEDIA_STORAGE_CHAT_ID, EXTRA_ADMIN_IDS, ADMIN_IDS, AUTO_SYNC_INTERVAL_MS, LIVE_STATS_SYNC_INTERVAL_MS, VIEWS_SYNC_BATCH_SIZE, isUserAdmin.
// يرتبط بـ: جميع ملفات config وmiddlewares وservices وbot وjobs وroutes وserver.js كمصدر وحيد لضبط المتغيرات البيئية.
