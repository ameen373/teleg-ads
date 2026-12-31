// bot/telegramBot.js
import {
  BOT_TOKEN,
  TG_RATE_LIMIT_CONFIG
} from "../config/envConfig.js";
import {
  getMaintenanceState,
  isNeonOrDbOutageError
} from "../services/maintenanceService.js";

const TELEGRAM_API_TIMEOUT_MS = TG_RATE_LIMIT_CONFIG.requestTimeoutMs || 8000;
const TELEGRAM_API_MAX_RETRIES = 2;
const TELEGRAM_API_RETRY_BASE_DELAY_MS = 300;
const MAX_CONCURRENT_REQUESTS = TG_RATE_LIMIT_CONFIG.maxConcurrentRequests || 8;
const DEFAULT_RETRY_AFTER_SEC = TG_RATE_LIMIT_CONFIG.defaultRetryAfterSeconds || 2;
const MAX_RETRY_AFTER_SEC = TG_RATE_LIMIT_CONFIG.maxRetryAfterSeconds || 60;
const BATCH_DELAY_MS = TG_RATE_LIMIT_CONFIG.batchDelayMs || 150;
const COOLDOWN_MAX_ENTRIES = 2000;
const BOT_ME_CACHE_TTL_MS = 5 * 60 * 1000;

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

// منع التكرار المتزامن (In-flight deduplication) وفترة تهدئة (Cooldown) بعد 429
const inFlightRequests = new Map();
const targetCooldowns = new Map();
let activeRequestsCount = 0;
const waitQueue = [];

// كاش خفيف لبيانات البوت (getMe) متوافق مع بيئات Serverless / Vercel
let botMeCache = {
  value: null,
  expiresAt: 0,
  inFlight: null
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function acquireSlot() {
  if (activeRequestsCount < MAX_CONCURRENT_REQUESTS) {
    activeRequestsCount += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    waitQueue.push(resolve);
  });
}

function releaseSlot() {
  activeRequestsCount = Math.max(0, activeRequestsCount - 1);
  const next = waitQueue.shift();
  if (next) {
    activeRequestsCount += 1;
    next();
  }
}

function pruneCooldownMap(now = Date.now()) {
  for (const [key, expiresAt] of targetCooldowns.entries()) {
    if (expiresAt <= now) {
      targetCooldowns.delete(key);
    }
  }
  while (targetCooldowns.size > COOLDOWN_MAX_ENTRIES) {
    const oldestKey = targetCooldowns.keys().next().value;
    if (!oldestKey) break;
    targetCooldowns.delete(oldestKey);
  }
}

function extractTargetKey(method, body) {
  if (!body || typeof body !== "object" || (typeof FormData !== "undefined" && body instanceof FormData)) {
    return `${method}:global`;
  }
  const chatId = body.chat_id ?? body.from_chat_id ?? body.user_id ?? "";
  const messageId = body.message_id ?? "";
  if (chatId !== "" && messageId !== "") {
    return `${method}:${String(chatId)}:${String(messageId)}`;
  }
  if (chatId !== "") {
    return `${method}:${String(chatId)}`;
  }
  return `${method}:global`;
}

function buildDedupeKey(method, body, isFormData) {
  if (isFormData) return null;
  const targetKey = extractTargetKey(method, body);
  if (targetKey === `${method}:global`) return null;
  const safeBody = body && typeof body === "object" ? body : {};
  const sig = JSON.stringify({
    text: safeBody.text ?? null,
    caption: safeBody.caption ?? null,
    reply_markup: safeBody.reply_markup ?? null
  });
  return `${targetKey}:${sig}`;
}

function getRemainingCooldownMs(targetKey) {
  const now = Date.now();
  pruneCooldownMap(now);
  const expiresAt = targetCooldowns.get(targetKey);
  if (!expiresAt || expiresAt <= now) return 0;
  return expiresAt - now;
}

function setTargetCooldown(targetKey, retryAfterSec) {
  const clampedSec = Math.min(
    MAX_RETRY_AFTER_SEC,
    Math.max(DEFAULT_RETRY_AFTER_SEC, Number(retryAfterSec) || DEFAULT_RETRY_AFTER_SEC)
  );
  const expiresAt = Date.now() + clampedSec * 1000;
  targetCooldowns.set(targetKey, expiresAt);
  pruneCooldownMap();
  return clampedSec;
}

function parseRetryAfterSeconds(data, res) {
  const fromParameters = Number(data?.parameters?.retry_after);
  if (Number.isFinite(fromParameters) && fromParameters > 0) {
    return fromParameters;
  }
  const headerVal = res?.headers?.get?.("retry-after");
  const fromHeader = Number(headerVal);
  if (Number.isFinite(fromHeader) && fromHeader > 0) {
    return fromHeader;
  }
  const desc = String(data?.description || "");
  const match = desc.match(/retry after (\d+)/i);
  if (match && match[1]) {
    const parsed = Number(match[1]);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_RETRY_AFTER_SEC;
}

function getErrorCauseMessage(err) {
  const causeMsg = err?.cause?.message;
  const errMsg = err?.message;
  if (causeMsg && errMsg && causeMsg !== errMsg) {
    return `${errMsg} (cause: ${causeMsg})`;
  }
  return causeMsg || errMsg || "Unknown network error";
}

function redactSensitiveLogs(text) {
  return String(text || "")
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, "[REDACTED_DATABASE_URL]")
    .replace(/(bot\d+:)[A-Za-z0-9_-]+/gi, "$1[REDACTED_BOT_TOKEN]")
    .replace(/(password|secret|token|api[_-]?key)=[^\s&'"]+/gi, "$1=[REDACTED]");
}

function isIgnorableDeleteMessageError(err) {
  const text = [
    err?.message,
    err?.description,
    err?.cause?.message,
    err?.response?.description
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  return (
    text.includes("message to delete not found") ||
    text.includes("message_id_invalid") ||
    text.includes("message can't be deleted")
  );
}

export async function safeDeleteTelegramMessage(chatId, messageId) {
  if (
    chatId === null ||
    chatId === undefined ||
    String(chatId).trim() === "" ||
    messageId === null ||
    messageId === undefined ||
    String(messageId).trim() === ""
  ) {
    return false;
  }

  try {
    await telegramApi("deleteMessage", {
      chat_id: chatId,
      message_id: messageId
    });
    return true;
  } catch (err) {
    if (isIgnorableDeleteMessageError(err)) {
      return false;
    }
    throw err;
  }
}

function resolveMaintenanceNotice(lang) {
  const normalized = String(lang || "").trim().toLowerCase();
  if (normalized.startsWith("ar")) {
    return "الخدمة متوقفة مؤقتًا للصيانة. يرجى المحاولة لاحقًا.";
  }
  return "Service is temporarily under maintenance. Please try again later.";
}

export async function getBotMaintenanceNotice(lang) {
  try {
    const state = await getMaintenanceState();
    const isActive = Boolean(
      state?.active ?? state?.enabled ?? state?.manualEnabled ?? state?.autoEnabled
    );
    if (!isActive) {
      return null;
    }
    return resolveMaintenanceNotice(lang);
  } catch (err) {
    console.warn(
      "[TG Ads Bot Maintenance State Warning]:",
      redactSensitiveLogs(err?.message || err)
    );
    return null;
  }
}

export async function handleBotError(err, options = {}) {
  const { chatId = null, lang = "en", context = "bot" } = options || {};
  const isDbOutage = Boolean(isNeonOrDbOutageError(err));
  const safeDetail = redactSensitiveLogs(getErrorCauseMessage(err));

  console.error(
    `[TG Ads Bot Error] (context=${context}, dbOutage=${isDbOutage}):`,
    safeDetail
  );

  const stateNotice = await getBotMaintenanceNotice(lang);
  const message =
    stateNotice || (isDbOutage ? resolveMaintenanceNotice(lang) : null);

  if (message && BOT_TOKEN && chatId !== null && chatId !== undefined && String(chatId).trim() !== "") {
    try {
      await telegramApi("sendMessage", {
        chat_id: chatId,
        text: message,
        disable_web_page_preview: true
      });
    } catch (sendErr) {
      console.warn(
        "[TG Ads Bot Maintenance Notice Warning]:",
        redactSensitiveLogs(sendErr?.message || sendErr)
      );
    }
  }

  return {
    maintenance: Boolean(message),
    dbOutage: isDbOutage,
    message
  };
}

if (bot && typeof bot.on === "function") {
  bot.on("polling_error", (err) => {
    void handleBotError(err, { context: "polling_error" });
  });
  bot.on("webhook_error", (err) => {
    void handleBotError(err, { context: "webhook_error" });
  });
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

async function executeTelegramRequest(method, body, isFormData, targetKey) {
  for (let attempt = 0; attempt <= TELEGRAM_API_MAX_RETRIES; attempt++) {
    const cooldownMs = getRemainingCooldownMs(targetKey);
    if (cooldownMs > 0) {
      if (cooldownMs <= MAX_RETRY_AFTER_SEC * 1000 && attempt < TELEGRAM_API_MAX_RETRIES) {
        await sleep(Math.min(cooldownMs, 5000));
      } else {
        const coolErr = new Error(
          `[TG Ads Telegram API] Cooldown active for ${targetKey} (${Math.ceil(cooldownMs / 1000)}s remaining)`
        );
        coolErr.code = 429;
        coolErr.retryAfter = Math.ceil(cooldownMs / 1000);
        coolErr.__nonRetryable = true;
        throw coolErr;
      }
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), TELEGRAM_API_TIMEOUT_MS);

    try {
      await acquireSlot();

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
        const parseErr = new Error(`[TG Ads Telegram API] Invalid JSON response on ${method}`);
        parseErr.__nonRetryable = true;
        throw parseErr;
      }

      if (res.status === 429 || data?.error_code === 429) {
        const retryAfterSec = parseRetryAfterSeconds(data, res);
        const appliedCooldownSec = setTargetCooldown(targetKey, retryAfterSec);
        const rateErr = new Error(
          data?.description || `Too Many Requests (429) on ${method}; retry after ${appliedCooldownSec}s`
        );
        rateErr.code = 429;
        rateErr.retryAfter = appliedCooldownSec;
        if (attempt < TELEGRAM_API_MAX_RETRIES && appliedCooldownSec <= 10) {
          await sleep(appliedCooldownSec * 1000 + BATCH_DELAY_MS);
          continue;
        }
        rateErr.__nonRetryable = true;
        throw rateErr;
      }

      if (!res.ok || !data || !data.ok) {
        const apiErr = new Error(data?.description || `Telegram API error on ${method}`);
        apiErr.code = data?.error_code || res.status;
        apiErr.__nonRetryable = true;
        throw apiErr;
      }

      if (BATCH_DELAY_MS > 0 && waitQueue.length > 0) {
        await sleep(BATCH_DELAY_MS);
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

      const detail = redactSensitiveLogs(getErrorCauseMessage(err));
      if (err?.name === "AbortError") {
        throw new Error(`[TG Ads Telegram API] Request timed out on ${method}: ${detail}`);
      }
      throw new Error(`[TG Ads Telegram API] Fetch failed on ${method}: ${detail}`);
    } finally {
      clearTimeout(timeoutId);
      releaseSlot();
    }
  }
}

export async function telegramApi(method, body = {}) {
  if (!BOT_TOKEN) {
    throw new Error("BOT_TOKEN is not configured for TG Ads");
  }
  if (!method || typeof method !== "string") {
    throw new Error("Telegram API method is required");
  }

  const isFormData = typeof FormData !== "undefined" && body instanceof FormData;
  const targetKey = extractTargetKey(method, body);
  const dedupeKey = buildDedupeKey(method, body, isFormData);

  if (dedupeKey && inFlightRequests.has(dedupeKey)) {
    return inFlightRequests.get(dedupeKey);
  }

  const promise = executeTelegramRequest(method, body, isFormData, targetKey);

  if (dedupeKey) {
    inFlightRequests.set(dedupeKey, promise);
    promise.finally(() => {
      if (inFlightRequests.get(dedupeKey) === promise) {
        inFlightRequests.delete(dedupeKey);
      }
    });
  }

  return promise;
}

export async function getBotMeCached({ forceRefresh = false, ttlMs = BOT_ME_CACHE_TTL_MS } = {}) {
  const now = Date.now();
  const safeTtlMs = Math.max(0, Number(ttlMs) || 0);

  if (!forceRefresh && botMeCache.value && botMeCache.expiresAt > now) {
    return botMeCache.value;
  }

  if (!forceRefresh && botMeCache.inFlight) {
    return botMeCache.inFlight;
  }

  const requestPromise = telegramApi("getMe")
    .then((result) => {
      botMeCache = {
        value: result,
        expiresAt: Date.now() + safeTtlMs,
        inFlight: null
      };
      return result;
    })
    .catch((err) => {
      if (botMeCache.inFlight === requestPromise) {
        botMeCache.inFlight = null;
      }
      throw err;
    });

  botMeCache.inFlight = requestPromise;
  return requestPromise;
}

export function clearTelegramTargetCooldown(chatId, options = {}) {
  const { clearBotMeCache = false } = options || {};
  let removedCount = 0;

  if (chatId !== undefined && chatId !== null && String(chatId).trim() !== "") {
    const targetPrefix = `:${String(chatId)}`;
    const exactMessagePrefix = `${targetPrefix}:`;

    for (const key of Array.from(targetCooldowns.keys())) {
      if (key.endsWith(targetPrefix) || key.includes(exactMessagePrefix)) {
        targetCooldowns.delete(key);
        removedCount += 1;
      }
    }
  } else {
    removedCount = targetCooldowns.size;
    targetCooldowns.clear();
  }

  if (clearBotMeCache) {
    botMeCache = {
      value: null,
      expiresAt: 0,
      inFlight: null
    };
  }

  return removedCount;
}

// روابط الملف:
// يستورد من: ../config/envConfig.js (BOT_TOKEN, TG_RATE_LIMIT_CONFIG)، ../services/maintenanceService.js (getMaintenanceState, isNeonOrDbOutageError)، وnode-telegram-bot-api (عبر import ديناميكي مع fallback آمن).
// يصدّر: bot وtelegramApi وsafeDeleteTelegramMessage وgetBotMeCached وclearTelegramTargetCooldown وgetBotMaintenanceNotice وhandleBotError.
// يرتبط بـ: bot/botNotifications.js وbot/botCommands.js وservices/channelService.js وservices/campaignService.js وjobs/releaseEarningsJob.js وroutes/adminRoutes.js.
