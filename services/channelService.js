// services/channelService.js
import { CONFIG, createChannelSchema, mapChannelRow } from "../models.js";
import { BOT_TOKEN, BOT_USERNAME, TG_RATE_LIMIT_CONFIG } from "../config/envConfig.js";
import { query, Tables } from "../config/neonConfig.js";
import { telegramApi } from "../bot/telegramBot.js";
import {
  buildOpenButtonMarkup,
  buildPlatformPromoText
} from "./referralService.js";

const SNAPSHOT_CACHE_TTL_MS = Math.max(
  15000,
  Number(TG_RATE_LIMIT_CONFIG.cacheTtlMs || 30000) * 2
);
const SNAPSHOT_CACHE_MAX_ENTRIES = Math.min(
  2000,
  Number(TG_RATE_LIMIT_CONFIG.cacheMaxEntries || 2000)
);
const DEFAULT_COOLDOWN_SEC = Number(TG_RATE_LIMIT_CONFIG.defaultRetryAfterSeconds || 2);
const MAX_COOLDOWN_SEC = Number(TG_RATE_LIMIT_CONFIG.maxRetryAfterSeconds || 60);

const snapshotCache = new Map();
const channelCooldowns = new Map();
const inFlightSnapshots = new Map();
const inFlightSyncs = new Map();

let cachedBotId = null;
let cachedBotIdExpiresAt = 0;

function pruneMap(map, maxEntries, now = Date.now()) {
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

function getChannelCooldownRemainingMs(chatId) {
  const key = String(chatId ?? "");
  if (!key) return 0;
  const now = Date.now();
  pruneMap(channelCooldowns, SNAPSHOT_CACHE_MAX_ENTRIES, now);
  const expiresAt = channelCooldowns.get(key);
  if (!expiresAt || expiresAt <= now) return 0;
  return expiresAt - now;
}

function recordChannelCooldownFromError(chatId, err) {
  const key = String(chatId ?? "");
  if (!key) return;
  const code = err?.code ?? err?.statusCode;
  const msg = String(err?.message || "");
  const isRateLimit = code === 429 || /429|too many requests|retry after/i.test(msg);
  if (!isRateLimit) return;

  const rawRetryAfter = Number(err?.retryAfter);
  const match = msg.match(/retry after (\d+)/i);
  const parsedSec =
    Number.isFinite(rawRetryAfter) && rawRetryAfter > 0
      ? rawRetryAfter
      : match && match[1]
        ? Number(match[1])
        : DEFAULT_COOLDOWN_SEC;

  const clampedSec = Math.min(
    MAX_COOLDOWN_SEC,
    Math.max(DEFAULT_COOLDOWN_SEC, parsedSec)
  );
  channelCooldowns.set(key, Date.now() + clampedSec * 1000);
  pruneMap(channelCooldowns, SNAPSHOT_CACHE_MAX_ENTRIES);
}

async function getResolvedBotId() {
  const now = Date.now();
  if (cachedBotId && cachedBotIdExpiresAt > now) {
    return cachedBotId;
  }
  const me = await telegramApi("getMe");
  cachedBotId = me?.id || null;
  cachedBotIdExpiresAt = now + 10 * 60 * 1000;
  return cachedBotId;
}

function getCachedSnapshot(chatId) {
  const key = String(chatId ?? "");
  if (!key) return null;
  const now = Date.now();
  pruneMap(snapshotCache, SNAPSHOT_CACHE_MAX_ENTRIES, now);
  const entry = snapshotCache.get(key);
  if (!entry || entry.expiresAt <= now) return null;
  return entry.value;
}

function setCachedSnapshot(chatId, value) {
  const key = String(chatId ?? "");
  if (!key) return;
  snapshotCache.set(key, {
    value,
    expiresAt: Date.now() + SNAPSHOT_CACHE_TTL_MS
  });
  pruneMap(snapshotCache, SNAPSHOT_CACHE_MAX_ENTRIES);
}

export function isBotMemberAuthorized(member) {
  if (!member) return false;
  return (
    member.status === "creator" ||
    (member.status === "administrator" && Boolean(member.can_post_messages ?? true))
  );
}

export async function resolveTelegramChatPhotoUrl(chatInfo, fallbackUrl = "") {
  const safeFallback = String(fallbackUrl || "").trim();
  if (safeFallback) return safeFallback;

  const fileId = chatInfo?.photo?.big_file_id || chatInfo?.photo?.small_file_id;
  if (!fileId || !BOT_TOKEN) return safeFallback;

  try {
    const fileInfo = await telegramApi("getFile", { file_id: fileId });
    if (fileInfo?.file_path) {
      return `/api/telegram/file?path=${encodeURIComponent(fileInfo.file_path)}`;
    }
  } catch {
    // الإبقاء على رابط الصورة السابق عند تعذر جلبها
  }
  return safeFallback;
}

export async function fetchTelegramChannelSnapshot(
  chatId,
  botId = null,
  existingPhotoUrl = "",
  options = {}
) {
  const key = String(chatId ?? "");
  const forceRefresh = Boolean(options?.forceRefresh);

  if (!forceRefresh) {
    const cached = getCachedSnapshot(key);
    if (cached) {
      return {
        ...cached,
        photoUrl: existingPhotoUrl || cached.photoUrl || ""
      };
    }
  }

  const cooldownMs = getChannelCooldownRemainingMs(key);
  if (cooldownMs > 0) {
    const cached = getCachedSnapshot(key);
    if (cached) {
      return {
        ...cached,
        photoUrl: existingPhotoUrl || cached.photoUrl || "",
        fromCooldownCache: true
      };
    }
    const coolErr = new Error(
      `[TG Ads Channel Service] Cooldown active for channel ${key} (${Math.ceil(cooldownMs / 1000)}s)`
    );
    coolErr.code = 429;
    coolErr.retryAfter = Math.ceil(cooldownMs / 1000);
    throw coolErr;
  }

  if (inFlightSnapshots.has(key)) {
    return inFlightSnapshots.get(key);
  }

  const task = (async () => {
    try {
      const resolvedBotId = botId || (await getResolvedBotId());
      const [member, chatInfo, memberCount] = await Promise.all([
        telegramApi("getChatMember", { chat_id: chatId, user_id: resolvedBotId }),
        telegramApi("getChat", { chat_id: chatId }),
        telegramApi("getChatMemberCount", { chat_id: chatId })
      ]);
      const photoUrl = await resolveTelegramChatPhotoUrl(chatInfo, existingPhotoUrl);
      const snapshot = {
        chatInfo,
        subscribers: Number(memberCount || 0),
        botHasAdmin: isBotMemberAuthorized(member),
        photoUrl
      };
      setCachedSnapshot(key, snapshot);
      return snapshot;
    } catch (err) {
      recordChannelCooldownFromError(key, err);
      throw err;
    } finally {
      if (inFlightSnapshots.get(key) === task) {
        inFlightSnapshots.delete(key);
      }
    }
  })();

  inFlightSnapshots.set(key, task);
  return task;
}

export async function publishPlatformFreePromo(channelIdOrRef, channelData) {
  const channelId =
    typeof channelIdOrRef === "string"
      ? channelIdOrRef
      : String(channelIdOrRef?.id || channelData?.id || "");
  if (!channelId) return;

  const alreadySent = Boolean(channelData.promoPostSent || channelData.welcomePostSent);
  const hasAdmin = Boolean(channelData.botHasAdmin ?? channelData.botIsAdmin);
  if (!BOT_TOKEN || alreadySent || !hasAdmin) return;

  if (getChannelCooldownRemainingMs(channelData.chatId) > 0) {
    return;
  }

  try {
    const ownerId = channelData.ownerId || channelData.ownerTelegramId || "";
    const channelLang = channelData.language || "ar";
    const sentMsg = await telegramApi("sendMessage", {
      chat_id: channelData.chatId,
      text: buildPlatformPromoText(ownerId, channelLang),
      parse_mode: "HTML",
      disable_web_page_preview: false,
      reply_markup: buildOpenButtonMarkup(ownerId)
    });

    await query(
      `UPDATE ${Tables.CHANNELS}
       SET promo_post_sent = TRUE,
           promo_message_id = $2,
           updated_at = $3
       WHERE id = $1`,
      [channelId, sentMsg.message_id ? String(sentMsg.message_id) : null, Date.now()]
    );
  } catch (err) {
    recordChannelCooldownFromError(channelData.chatId, err);
    console.error("[TG Ads] Error publishing platform promo:", err.message);
  }
}

export async function syncChannelFromTelegram(channelDocId, channelData) {
  const lockKey = String(channelDocId || channelData?.chatId || "");
  if (lockKey && inFlightSyncs.has(lockKey)) {
    return inFlightSyncs.get(lockKey);
  }

  const task = (async () => {
    const chatId = channelData.chatId;
    const cooldownMs = getChannelCooldownRemainingMs(chatId);
    if (cooldownMs > 0) {
      return {
        valid: true,
        skipped: true,
        reason: "channel_cooldown",
        retryAfterSeconds: Math.ceil(cooldownMs / 1000),
        channel: channelData
      };
    }

    let chat;
    try {
      chat = await telegramApi("getChat", { chat_id: chatId });
    } catch (err) {
      recordChannelCooldownFromError(chatId, err);
      throw err;
    }

    const nowTs = Date.now();

    if (chat.type !== "channel" || !chat.username) {
      await query(
        `UPDATE ${Tables.CHANNELS}
         SET status = 'rejected',
             bot_has_admin = FALSE,
             permissions_verified = FALSE,
             rejection_reason = 'private_or_non_public_channel',
             updated_at = $2
         WHERE id = $1`,
        [channelDocId, nowTs]
      );
      return { valid: false, reason: "private_or_non_public_channel" };
    }

    const botId = await getResolvedBotId();
    const snapshot = await fetchTelegramChannelSnapshot(
      chatId,
      botId,
      channelData.photoUrl || ""
    );
    const { subscribers, botHasAdmin: isAdmin, photoUrl } = snapshot;

    const isUnconfigured =
      channelData.status === "awaiting_setup" || channelData.status === "discovered";

    let nextStatus = channelData.status;
    if (!isAdmin) {
      if (!isUnconfigured) {
        nextStatus = "permission_lost";
      }
    } else if (
      channelData.status !== "rejected" &&
      channelData.status !== "awaiting_setup" &&
      channelData.status !== "discovered"
    ) {
      nextStatus =
        subscribers > CONFIG.AUTO_APPROVE_SUBSCRIBERS ? "approved" : "pending_admin";
    }

    const nextTitle = chat.title || channelData.title;
    const nextPhotoUrl = photoUrl || channelData.photoUrl || "";

    await query(
      `UPDATE ${Tables.CHANNELS}
       SET title = $2,
           username = $3,
           photo_url = $4,
           subscribers = $5,
           bot_has_admin = $6,
           permissions_verified = $6,
           status = $7,
           updated_at = $8
       WHERE id = $1`,
      [
        channelDocId,
        nextTitle,
        chat.username,
        nextPhotoUrl,
        subscribers,
        isAdmin,
        nextStatus,
        nowTs
      ]
    );

    const freshRes = await query(
      `SELECT * FROM ${Tables.CHANNELS} WHERE id = $1 LIMIT 1`,
      [channelDocId]
    );
    const merged = freshRes.rows[0]
      ? mapChannelRow(freshRes.rows[0])
      : {
          ...channelData,
          title: nextTitle,
          username: chat.username,
          photoUrl: nextPhotoUrl,
          subscribers,
          botHasAdmin: isAdmin,
          botIsAdmin: isAdmin,
          status: nextStatus,
          updatedAt: nowTs,
          id: channelDocId
        };

    if (
      merged.status === "approved" &&
      merged.botHasAdmin &&
      !merged.promoPostSent &&
      !merged.welcomePostSent
    ) {
      await publishPlatformFreePromo(channelDocId, merged);
    }

    return { valid: true, channel: merged };
  })().finally(() => {
    if (lockKey && inFlightSyncs.get(lockKey) === task) {
      inFlightSyncs.delete(lockKey);
    }
  });

  if (lockKey) {
    inFlightSyncs.set(lockKey, task);
  }
  return task;
}

export { createChannelSchema, BOT_USERNAME };
