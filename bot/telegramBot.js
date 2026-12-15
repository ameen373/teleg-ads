import { BOT_TOKEN } from "../config/envConfig.js";

const TELEGRAM_API_TIMEOUT_MS = 15000;
const TELEGRAM_API_MAX_RETRIES = 2;
const TELEGRAM_API_RETRY_BASE_DELAY_MS = 300;
const RETRYABLE_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ENOTFOUND",
  "ECONNREFUSED"
]);

let TelegramBot = null;
try {
  const tgMod = await import("node-telegram-bot-api");
  TelegramBot = tgMod.default || tgMod;
} catch {
  TelegramBot = null;
}

export const bot =
  BOT_TOKEN && TelegramBot ? new TelegramBot(BOT_TOKEN, { polling: false }) : null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getErrorCauseMessage(err) {
  const causeMsg = err?.cause?.message;
  const errMsg = err?.message;
  if (causeMsg && errMsg && causeMsg !== errMsg) {
    return `${errMsg} (cause: ${causeMsg})`;
  }
  return causeMsg || errMsg || "Unknown network error";
}

function isRetryableNetworkError(err) {
  if (!err || err.__nonRetryable) {
    return false;
  }
  if (err?.name === "AbortError") {
    return true;
  }

  const codes = [
    err?.code,
    err?.cause?.code,
    err?.errno,
    err?.cause?.errno
  ]
    .filter(Boolean)
    .map((c) => String(c).toUpperCase());

  if (codes.some((code) => RETRYABLE_NETWORK_CODES.has(code))) {
    return true;
  }

  const combinedMsg = `${err?.message || ""} ${err?.cause?.message || ""}`.toLowerCase();
  if (
    combinedMsg.includes("fetch failed") ||
    combinedMsg.includes("timed out") ||
    combinedMsg.includes("timeout") ||
    combinedMsg.includes("econnreset") ||
    combinedMsg.includes("etimedout") ||
    combinedMsg.includes("eai_again") ||
    combinedMsg.includes("enotfound") ||
    combinedMsg.includes("econnrefused")
  ) {
    return true;
  }

  return false;
}

export async function telegramApi(method, body = {}) {
  if (!BOT_TOKEN) {
    throw new Error("BOT_TOKEN is not configured");
  }
  if (!method || typeof method !== "string") {
    throw new Error("Telegram API method is required");
  }

  const isFormData = typeof FormData !== "undefined" && body instanceof FormData;

  for (let attempt = 0; attempt <= TELEGRAM_API_MAX_RETRIES; attempt++) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), TELEGRAM_API_TIMEOUT_MS);

    try {
      const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
        method: "POST",
        signal: controller.signal,
        ...(isFormData
          ? { body }
          : {
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(body ?? {})
            })
      });

      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        const parseErr = new Error(`Invalid JSON response from Telegram API on ${method}`);
        parseErr.__nonRetryable = true;
        throw parseErr;
      }

      if (!res.ok || !data || !data.ok) {
        const apiErr = new Error(data?.description || `Telegram API error on ${method}`);
        apiErr.__nonRetryable = true;
        throw apiErr;
      }

      return data.result;
    } catch (err) {
      if (err?.__nonRetryable) {
        throw err;
      }

      const retryable = isRetryableNetworkError(err);
      if (retryable && attempt < TELEGRAM_API_MAX_RETRIES) {
        const delayMs = TELEGRAM_API_RETRY_BASE_DELAY_MS * Math.pow(2, attempt);
        await sleep(delayMs);
        continue;
      }

      const detail = getErrorCauseMessage(err);
      if (err?.name === "AbortError") {
        throw new Error(`Telegram API request timed out on ${method}: ${detail}`);
      }
      throw new Error(`Telegram API fetch failed on ${method}: ${detail}`);
    } finally {
      clearTimeout(timeoutId);
    }
  }
}

// روابط الملف:
// يستورد من: ../config/envConfig.js (BOT_TOKEN) وnode-telegram-bot-api (عبر import ديناميكي مع fallback آمن).
// يصدّر: bot وtelegramApi.
// يرتبط بـ: bot/botNotifications.js وbot/botCommands.js وservices/channelService.js وservices/campaignService.js وjobs/releaseEarningsJob.js وroutes/adminRoutes.js.
