// services/campaignTelegramViewsFetcher.js
import {
  VIEWS_CHECK_CHAT_ID,
  TG_RATE_LIMIT_CONFIG,
  VIEWS_SYNC_CONFIG,
  sanitizeEnvId
} from "../config/envConfig.js";
import {
  telegramApi,
  safeDeleteTelegramMessage
} from "../bot/telegramBot.js";

const MAX_FORWARD_VIEW_RETRIES = 1;
const FORWARD_VIEW_RETRY_DELAY_MS = 600;
const EMBED_VIEWS_FETCH_TIMEOUT_MS = Math.min(
  3500,
  Math.max(1000, Number(TG_RATE_LIMIT_CONFIG.requestTimeoutMs || 3500))
);
const EMBED_USER_AGENT =
  "Mozilla/5.0 (compatible; TGAds-ViewsSync/1.0; +https://t.me)";

const VIEW_CACHE_TTL_MS = Math.max(
  45000,
  Number(TG_RATE_LIMIT_CONFIG.cacheTtlMs || 30000) * 2
);
const EMBED_CACHE_TTL_MS = Math.max(
  25000,
  Math.min(VIEW_CACHE_TTL_MS, Number(TG_RATE_LIMIT_CONFIG.cacheTtlMs || 30000))
);
const VIEW_CACHE_MAX_ENTRIES = Math.min(
  2500,
  Number(TG_RATE_LIMIT_CONFIG.cacheMaxEntries || 2000)
);

const viewFetchCache = new Map();
const embedFetchCache = new Map();
const viewCooldowns = new Map();
const view429Strikes = new Map();
const inFlightViewFetches = new Map();

function sleepMs(ms) {
  const delay = Math.max(0, Number(ms) || 0);
  return new Promise((resolve) => setTimeout(resolve, delay));
}

function jitteredDelayMs(baseMs, jitterRatio = 0.25) {
  const base = Math.max(0, Number(baseMs) || 0);
  const ratio = Math.max(0, Math.min(0.6, Number(jitterRatio) || 0));
  const spread = base * ratio;
  const offset = (Math.random() * 2 - 1) * spread;
  return Math.max(0, Math.round(base + offset));
}

function pruneBoundedMap(map, maxEntries, now = Date.now()) {
  for (const [key, entry] of map.entries()) {
    const expiresAt = typeof entry === "number" ? entry : entry?.expiresAt;
    if (!expiresAt || expiresAt <= now) {
      map.delete(key);
    }
  }
  while (map.size > maxEntries) {
    const oldestKey = map.keys().next().value;
    if (!oldestKey) break;
    map.delete(oldestKey);
  }
}

function getViewCooldownRemainingMs(key) {
  const now = Date.now();
  pruneBoundedMap(viewCooldowns, VIEW_CACHE_MAX_ENTRIES, now);
  const expiresAt = viewCooldowns.get(key);
  if (!expiresAt || expiresAt <= now) return 0;
  return expiresAt - now;
}

function recordViewCooldownFromError(key, err) {
  const code = err?.code ?? err?.statusCode;
  const msg = String(err?.message || "");
  if (code !== 429 && !/429|too many requests|retry after/i.test(msg)) {
    return 0;
  }
  const now = Date.now();
  pruneBoundedMap(view429Strikes, VIEW_CACHE_MAX_ENTRIES, now);

  const prevStrike = view429Strikes.get(key);
  const strikes =
    prevStrike && prevStrike.expiresAt > now ? Math.min(5, prevStrike.count + 1) : 1;
  view429Strikes.set(key, {
    count: strikes,
    expiresAt: now + Math.max(120000, Number(VIEWS_SYNC_CONFIG?.rateLimitBackoffMs || 90000) * 2)
  });

  const match = msg.match(/retry after (\d+)/i);
  const rawSec = Number(err?.retryAfter) || (match && match[1] ? Number(match[1]) : 0);
  const baseBackoffSec = Math.max(
    Number(TG_RATE_LIMIT_CONFIG.defaultRetryAfterSeconds || 2),
    Number(VIEWS_SYNC_CONFIG?.rateLimitBackoffSec || 90)
  );
  const progressiveSec = Math.min(
    Number(TG_RATE_LIMIT_CONFIG.maxRetryAfterSeconds || 60),
    Math.max(rawSec || 0, Math.round(baseBackoffSec * Math.pow(1.4, strikes - 1)))
  );
  const jitteredSec = Math.max(
    1,
    Math.round(jitteredDelayMs(progressiveSec * 1000, 0.2) / 1000)
  );

  viewCooldowns.set(key, now + jitteredSec * 1000);
  pruneBoundedMap(viewCooldowns, VIEW_CACHE_MAX_ENTRIES, now);
  return jitteredSec;
}

function clearView429Strikes(key) {
  view429Strikes.delete(key);
}

function getCachedEntry(map, key) {
  const now = Date.now();
  pruneBoundedMap(map, VIEW_CACHE_MAX_ENTRIES, now);
  const entry = map.get(key);
  if (!entry || entry.expiresAt <= now) return null;
  return entry.value;
}

function setCachedEntry(map, key, value, ttlMs) {
  map.set(key, {
    value,
    expiresAt: Date.now() + Math.max(1000, Number(ttlMs) || VIEW_CACHE_TTL_MS)
  });
  pruneBoundedMap(map, VIEW_CACHE_MAX_ENTRIES);
}

function getCachedViewResult(key) {
  return getCachedEntry(viewFetchCache, key);
}

function setCachedViewResult(key, value) {
  setCachedEntry(viewFetchCache, key, value, VIEW_CACHE_TTL_MS);
}

export function parseNonNegativeIntSafe(rawValue) {
  if (rawValue === null || rawValue === undefined || rawValue === "") return null;
  if (typeof rawValue === "boolean") return null;
  if (typeof rawValue === "string") {
    const trimmed = rawValue.trim();
    if (!trimmed) return null;
    if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return null;
  }
  const num = Number(rawValue);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.floor(num);
}

function parseFormattedViewsCount(rawText) {
  if (rawText === null || rawText === undefined) return null;
  const cleaned = String(rawText)
    .replace(/&nbsp;/gi, " ")
    .replace(/[\u00a0\u2000-\u200b\u202f\u205f\ufeff]/g, " ")
    .trim();
  if (!cleaned) return null;

  const directInt = parseNonNegativeIntSafe(cleaned);
  if (directInt !== null) return directInt;

  const normalized = cleaned.replace(/,/g, "").replace(/\s+/g, "");
  const suffixMatch = normalized.match(/^(\d+(?:\.\d+)?)([KkMm])$/);
  if (suffixMatch) {
    const baseNum = Number(suffixMatch[1]);
    if (!Number.isFinite(baseNum) || baseNum < 0) return null;
    const suffix = suffixMatch[2].toUpperCase();
    const multiplier = suffix === "M" ? 1000000 : 1000;
    return Math.round(baseNum * multiplier);
  }

  if (/^\d+$/.test(normalized)) {
    return parseNonNegativeIntSafe(normalized);
  }

  return null;
}

function sanitizeChannelUsernameForEmbed(rawUsername) {
  if (!rawUsername || typeof rawUsername !== "string") return "";
  const cleaned = rawUsername.trim().replace(/^@+/, "");
  if (!/^[A-Za-z0-9_]{4,64}$/.test(cleaned)) {
    return "";
  }
  return cleaned;
}

function extractViewsFromEmbedHtml(htmlText) {
  if (!htmlText || typeof htmlText !== "string") return null;

  const viewsClassMatch = htmlText.match(
    /<[^>]*class=["'][^"']*\btgme_widget_message_views\b[^"']*["'][^>]*>([\s\S]*?)<\/[^>]+>/i
  );
  if (viewsClassMatch && viewsClassMatch[1]) {
    const textOnly = viewsClassMatch[1].replace(/<[^>]+>/g, " ").trim();
    const parsed = parseFormattedViewsCount(textOnly);
    if (parsed !== null) {
      return { views: parsed, sourceKind: "embed_html_views" };
    }
  }

  const dataViewsMatch = htmlText.match(/data-views=["']([^"']+)["']/i);
  if (dataViewsMatch && dataViewsMatch[1]) {
    const parsed = parseFormattedViewsCount(dataViewsMatch[1]);
    if (parsed !== null) {
      return { views: parsed, sourceKind: "embed_html_data_views" };
    }
  }

  return null;
}

async function fetchEmbedMessageViews(cleanUsername, numericMessageId, safeLogId, safeChatId) {
  const embedCacheKey = `${cleanUsername.toLowerCase()}:${numericMessageId}`;
  const cachedEmbed = getCachedEntry(embedFetchCache, embedCacheKey);
  if (cachedEmbed) {
    return cachedEmbed;
  }

  const embedUrl = `https://t.me/${cleanUsername}/${numericMessageId}?embed=1`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), EMBED_VIEWS_FETCH_TIMEOUT_MS);

  try {
    const res = await fetch(embedUrl, {
      method: "GET",
      signal: controller.signal,
      headers: {
        "User-Agent": EMBED_USER_AGENT,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9,ar;q=0.8"
      }
    });

    if (!res.ok) {
      return null;
    }

    const htmlBody = await res.text();
    const parsed = extractViewsFromEmbedHtml(htmlBody);
    if (parsed && parsed.views !== null) {
      setCachedEntry(embedFetchCache, embedCacheKey, parsed, EMBED_CACHE_TTL_MS);
    }
    return parsed;
  } catch (err) {
    console.warn(
      `[TG Ads embed views non-blocking warning] (log=${safeLogId}, chat=${safeChatId}, msg=${numericMessageId}):`,
      err?.message || err
    );
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
}

function isValidTelegramChatId(rawChatId) {
  if (rawChatId === null || rawChatId === undefined || typeof rawChatId === "boolean") {
    return false;
  }
  const str = String(rawChatId).trim();
  if (!str) return false;
  if (/^-?\d+$/.test(str)) {
    const num = Number(str);
    return Number.isSafeInteger(num) && num !== 0;
  }
  return /^@[A-Za-z0-9_]{4,}$/.test(str);
}

function isValidTelegramMessageId(rawMessageId) {
  if (rawMessageId === null || rawMessageId === undefined || typeof rawMessageId === "boolean") {
    return false;
  }
  if (typeof rawMessageId === "string") {
    const trimmed = rawMessageId.trim();
    if (!/^\d+$/.test(trimmed)) return false;
    const num = Number(trimmed);
    return Number.isSafeInteger(num) && num > 0;
  }
  if (typeof rawMessageId === "number") {
    return Number.isSafeInteger(rawMessageId) && rawMessageId > 0;
  }
  return false;
}

function formatErrorDetails(err) {
  const errMsg = err?.message || (err !== undefined && err !== null ? String(err) : "Unknown error");
  const causeMsg =
    err?.cause?.message ||
    (err?.cause !== undefined && err?.cause !== null ? String(err.cause) : "");
  const errCode = err?.code || err?.cause?.code || "";
  const parts = [errMsg];
  if (causeMsg && causeMsg !== errMsg) {
    parts.push(`cause: ${causeMsg}`);
  }
  if (errCode && !parts.join(" ").includes(String(errCode))) {
    parts.push(`code: ${errCode}`);
  }
  return parts.join(" | ");
}

function isTelegramMessageMissingError(errorMessage) {
  const msg = String(errorMessage || "").toLowerCase();
  return (
    msg.includes("message to forward not found") ||
    msg.includes("message_id_invalid") ||
    msg.includes("message not found") ||
    msg.includes("message identifier is not specified")
  );
}

function detectForwardedSourceKind(forwardedMsg) {
  if (!forwardedMsg || typeof forwardedMsg !== "object") return "unknown";
  if (forwardedMsg.forward_origin && typeof forwardedMsg.forward_origin === "object") {
    return String(forwardedMsg.forward_origin.type || "forward_origin");
  }
  if (forwardedMsg.forward_from_chat && typeof forwardedMsg.forward_from_chat === "object") {
    return String(forwardedMsg.forward_from_chat.type || "forward_from_chat");
  }
  if (forwardedMsg.forward_from && typeof forwardedMsg.forward_from === "object") {
    return "forward_from_user";
  }
  if (forwardedMsg.forward_sender_name) {
    return "forward_sender_name";
  }
  return "no_forward_metadata";
}

export async function fetchForwardedMessageViews(
  channelChatId,
  messageId,
  logId = "",
  channelUsername = "",
  options = {}
) {
  const safeLogId = String(logId || "").trim() || "unknown_log";
  const safeChatId = String(channelChatId ?? "").trim() || "unknown_chat";
  const checkChatId = sanitizeEnvId(VIEWS_CHECK_CHAT_ID);

  if (!checkChatId) {
    return {
      views: null,
      deletedFromChannel: false,
      reason: "missing_views_check_chat_id"
    };
  }

  const chatIdValid = isValidTelegramChatId(channelChatId);
  const messageIdValid = isValidTelegramMessageId(messageId);
  if (!chatIdValid || !messageIdValid) {
    return {
      views: null,
      deletedFromChannel: false,
      reason: !chatIdValid ? "invalid_channel_chat_id" : "invalid_message_id"
    };
  }

  const normalizedChatId =
    typeof channelChatId === "string" ? channelChatId.trim() : channelChatId;
  const normalizedMessageId =
    typeof messageId === "string" ? Number(messageId.trim()) : messageId;

  const cacheKey = `${String(normalizedChatId)}:${String(normalizedMessageId)}`;
  const forceRefresh = Boolean(options?.forceRefresh);

  if (!forceRefresh) {
    const cached = getCachedViewResult(cacheKey);
    if (cached) {
      return { ...cached, cached: true };
    }
  }

  const cooldownMs = getViewCooldownRemainingMs(cacheKey);
  if (cooldownMs > 0) {
    const cached = getCachedViewResult(cacheKey);
    if (cached) {
      return { ...cached, cached: true, reason: "retry_after_cooldown_cached" };
    }
    return {
      views: null,
      deletedFromChannel: false,
      skipped: true,
      retryAfterSeconds: Math.ceil(cooldownMs / 1000),
      reason: "retry_after_cooldown"
    };
  }

  if (inFlightViewFetches.has(cacheKey)) {
    return inFlightViewFetches.get(cacheKey);
  }

  const fetchTask = (async () => {
    const cleanUsername = sanitizeChannelUsernameForEmbed(channelUsername);
    const canTryEmbedFirst =
      Boolean(cleanUsername) &&
      Number.isSafeInteger(normalizedMessageId) &&
      normalizedMessageId > 0;

    if (canTryEmbedFirst) {
      const embedRes = await fetchEmbedMessageViews(
        cleanUsername,
        normalizedMessageId,
        safeLogId,
        safeChatId
      );
      if (embedRes && embedRes.views !== null) {
        clearView429Strikes(cacheKey);
        const result = {
          views: embedRes.views,
          deletedFromChannel: false,
          sourceKind: embedRes.sourceKind || "embed_html",
          reason: "ok"
        };
        setCachedViewResult(cacheKey, result);
        return result;
      }
    }

    let lastTransientError = null;

    for (let attempt = 0; attempt <= MAX_FORWARD_VIEW_RETRIES; attempt += 1) {
      let forwarded = null;
      try {
        forwarded = await telegramApi("forwardMessage", {
          chat_id: checkChatId,
          from_chat_id: normalizedChatId,
          message_id: normalizedMessageId,
          disable_notification: true
        });

        const parsedViews = parseNonNegativeIntSafe(forwarded?.views);
        if (parsedViews !== null) {
          clearView429Strikes(cacheKey);
          const result = {
            views: parsedViews,
            deletedFromChannel: false,
            sourceKind: detectForwardedSourceKind(forwarded),
            reason: "ok"
          };
          setCachedViewResult(cacheKey, result);
          return result;
        }

        if (attempt < MAX_FORWARD_VIEW_RETRIES) {
          await sleepMs(jitteredDelayMs(FORWARD_VIEW_RETRY_DELAY_MS, 0.3));
          continue;
        }

        const unavailableResult = {
          views: null,
          deletedFromChannel: false,
          reason: "views_unavailable"
        };
        setCachedViewResult(cacheKey, unavailableResult);
        return unavailableResult;
      } catch (err) {
        const retryAfterSec = recordViewCooldownFromError(cacheKey, err);
        if (retryAfterSec > 0) {
          return {
            views: null,
            deletedFromChannel: false,
            skipped: true,
            retryAfterSeconds: retryAfterSec,
            reason: "retry_after_cooldown"
          };
        }

        const detailedErr = formatErrorDetails(err);
        const errMsg = err?.message || String(err);
        if (isTelegramMessageMissingError(errMsg) || isTelegramMessageMissingError(detailedErr)) {
          const missingResult = {
            views: null,
            deletedFromChannel: true,
            reason: "message_missing"
          };
          setCachedViewResult(cacheKey, missingResult);
          return missingResult;
        }

        lastTransientError = detailedErr;
        if (attempt < MAX_FORWARD_VIEW_RETRIES) {
          await sleepMs(jitteredDelayMs(FORWARD_VIEW_RETRY_DELAY_MS, 0.3));
          continue;
        }

        return {
          views: null,
          deletedFromChannel: false,
          reason: "telegram_forward_error"
        };
      } finally {
        if (forwarded?.message_id) {
          await safeDeleteTelegramMessage(checkChatId, forwarded.message_id).catch(() => {});
        }
      }
    }

    return {
      views: null,
      deletedFromChannel: false,
      reason: lastTransientError ? "telegram_forward_error" : "views_unavailable"
    };
  })().finally(() => {
    if (inFlightViewFetches.get(cacheKey) === fetchTask) {
      inFlightViewFetches.delete(cacheKey);
    }
  });

  inFlightViewFetches.set(cacheKey, fetchTask);
  return fetchTask;
}
