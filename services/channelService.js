// services/channelService.js
import {
  CONFIG,
  CHANNEL_CATEGORIES,
  SUPPORTED_LANGUAGES,
  CHANNEL_STATUS,
  CHANNEL_SYNC_STATUS,
  CAMPAIGN_STATUS,
  createChannelSchema,
  mapChannelRow,
  roundMoney,
  logSecurityEvent
} from "../models.js";
import { BOT_TOKEN, BOT_USERNAME, TG_RATE_LIMIT_CONFIG } from "../config/envConfig.js";
import { query, withTransaction, Tables } from "../config/neonConfig.js";
import { telegramApi, clearTelegramTargetCooldown } from "../bot/telegramBot.js";
import { notifyChannelApprovedReferral } from "../bot/botNotifications.js";
import {
  buildOpenButtonMarkup,
  buildPlatformPromoText,
  buildReferralLink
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
const NON_429_ERROR_COOLDOWN_SEC = Math.min(
  10,
  Math.max(2, Number(TG_RATE_LIMIT_CONFIG.errorCooldownSeconds || 5))
);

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

function extractRetryAfterSeconds(err) {
  const raw = err?.retryAfter ?? err?.retry_after ?? err?.parameters?.retry_after;
  const num = Number(raw);
  if (Number.isFinite(num) && num > 0) return Math.ceil(num);
  const msg = String(err?.message || "");
  const match = msg.match(/retry after (\d+)/i);
  if (match && match[1]) {
    const parsed = Number(match[1]);
    if (Number.isFinite(parsed) && parsed > 0) return Math.ceil(parsed);
  }
  return null;
}

function isRateLimitError(err) {
  const code = err?.code ?? err?.statusCode ?? err?.status;
  const msg = String(err?.message || "");
  return code === 429 || /429|too many requests|retry after|cooldown/i.test(msg);
}

function isTransientOrPrivateError(err) {
  const msg = String(err?.message || "");
  return (
    isRateLimitError(err) ||
    /chat not found|channel not found|peer_id_invalid|bot was kicked|member list is inaccessible|forbidden|private|timeout|etimedout|econnreset|enotfound|fetch failed|503|service unavailable/i.test(
      msg
    )
  );
}

function recordChannelCooldownFromError(chatId, err) {
  const key = String(chatId ?? "");
  if (!key) return;

  if (!isRateLimitError(err)) {
    const existingExpiresAt = channelCooldowns.get(key) || 0;
    const shortExpiresAt = Date.now() + NON_429_ERROR_COOLDOWN_SEC * 1000;
    if (existingExpiresAt < shortExpiresAt) {
      channelCooldowns.set(key, shortExpiresAt);
      pruneMap(channelCooldowns, SNAPSHOT_CACHE_MAX_ENTRIES);
    }
    return;
  }

  const parsedSec = extractRetryAfterSeconds(err) ?? DEFAULT_COOLDOWN_SEC;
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

export function invalidateChannelSnapshotCache(chatId, options = {}) {
  const { clearTelegramCooldown = true } = options || {};
  const key = String(chatId ?? "").trim();

  if (!key) {
    snapshotCache.clear();
    channelCooldowns.clear();
    inFlightSnapshots.clear();
    if (clearTelegramCooldown && typeof clearTelegramTargetCooldown === "function") {
      clearTelegramTargetCooldown(undefined);
    }
    return;
  }

  snapshotCache.delete(key);
  channelCooldowns.delete(key);
  inFlightSnapshots.delete(key);

  if (clearTelegramCooldown && typeof clearTelegramTargetCooldown === "function") {
    clearTelegramTargetCooldown(key);
  }
}

function createServiceError(message, statusCode = 400, code = "CHANNEL_SERVICE_ERROR", meta = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, meta);
  return err;
}

async function findChannelRowByIdOrChatId(channelIdOrChatId, client = null) {
  const cleanId = String(channelIdOrChatId ?? "").trim();
  if (!cleanId) return null;
  const res = await query(
    `SELECT * FROM ${Tables.CHANNELS}
     WHERE CAST(id AS TEXT) = $1 OR CAST(chat_id AS TEXT) = $1
     ORDER BY (deleted_at IS NULL) DESC, updated_at DESC
     LIMIT 1`,
    [cleanId],
    client
  );
  return res.rows?.[0] || null;
}

async function countActiveCampaignsForChannel(channelRow, client = null) {
  const channelId = String(channelRow.id);
  const chatId = String(channelRow.chat_id || channelRow.id);
  try {
    const res = await query(
      `SELECT COUNT(*)::int AS cnt
       FROM ${Tables.CAMPAIGNS}
       WHERE status IN ($1, $2)
         AND (
           targeting::text LIKE $3
           OR targeting::text LIKE $4
         )`,
      [
        CAMPAIGN_STATUS.ACTIVE,
        CAMPAIGN_STATUS.SCHEDULED,
        `%"${channelId}"%`,
        `%"${chatId}"%`
      ],
      client
    );
    return Number(res.rows?.[0]?.cnt || 0);
  } catch {
    return 0;
  }
}

async function countPendingEarningsForChannel(channelRow, client = null) {
  const ownerId = String(channelRow?.owner_id || "").trim();
  const channelId = String(channelRow?.id ?? "").trim();
  const chatId = String(channelRow?.chat_id ?? "").trim();
  const channelKeys = Array.from(new Set([channelId, chatId].filter(Boolean)));
  if (!ownerId || channelKeys.length === 0) return 0;

  try {
    const res = await query(
      `SELECT COUNT(*)::int AS cnt
       FROM ${Tables.EARNING_HOLDS} eh
       WHERE eh.user_id::text = $1
         AND COALESCE(eh.released, FALSE) = FALSE
         AND (
           (
             LOWER(COALESCE(eh.source_type::text, '')) IN ('channel', 'channel_earning', 'post_log')
             AND eh.source_id::text = ANY($2::text[])
           )
           OR EXISTS (
             SELECT 1
             FROM ${Tables.POST_LOGS} pl
             WHERE pl.campaign_id::text = eh.source_id::text
               AND pl.channel_id::text = ANY($2::text[])
           )
         )`,
      [ownerId, channelKeys],
      client
    );
    return Number(res.rows?.[0]?.cnt || 0);
  } catch {
    return 0;
  }
}

async function resolveBaseline24hSubscribers(channelId, currentSubscribers, fallbackPrev24h) {
  try {
    const snapRes = await query(
      `SELECT subscribers_count
       FROM ${Tables.CHANNEL_SNAPSHOTS}
       WHERE channel_id::text = $1
         AND captured_at <= NOW() - INTERVAL '23 hours'
       ORDER BY captured_at DESC
       LIMIT 1`,
      [String(channelId)]
    );
    if (
      snapRes.rows?.[0]?.subscribers_count !== undefined &&
      snapRes.rows?.[0]?.subscribers_count !== null
    ) {
      return Math.max(0, Number(snapRes.rows[0].subscribers_count) || 0);
    }
  } catch {
    // fallback to stored baseline
  }

  if (fallbackPrev24h !== undefined && fallbackPrev24h !== null && Number(fallbackPrev24h) > 0) {
    return Math.max(0, Number(fallbackPrev24h));
  }
  return Math.max(0, Number(currentSubscribers) || 0);
}

async function recordChannelSnapshotSafe(client, snapshot) {
  try {
    await client.query(
      `INSERT INTO ${Tables.CHANNEL_SNAPSHOTS} (
         channel_id,
         title,
         username,
         subscribers_count,
         subscribers_delta,
         is_bot_admin,
         sync_status,
         error_message,
         captured_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())`,
      [
        snapshot.channelId,
        snapshot.title,
        snapshot.username,
        snapshot.subscribersCount,
        snapshot.subscribersDelta,
        snapshot.isBotAdmin,
        snapshot.syncStatus,
        snapshot.errorMessage || null
      ]
    );
  } catch (err) {
    console.warn("[TG Ads Channel Service] Snapshot insert skipped:", err?.message || err);
  }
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
  const fileId = chatInfo?.photo?.big_file_id || chatInfo?.photo?.small_file_id;
  if (!fileId || !BOT_TOKEN) return safeFallback;

  try {
    const fileInfo = await telegramApi("getFile", { file_id: fileId });
    if (fileInfo?.file_path) {
      const uniqueId =
        chatInfo?.photo?.big_file_unique_id ||
        chatInfo?.photo?.small_file_unique_id ||
        "";
      const vParam = uniqueId ? `&v=${encodeURIComponent(String(uniqueId))}` : "";
      return `/api/telegram/file?path=${encodeURIComponent(fileInfo.file_path)}${vParam}`;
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
  const safeExistingPhotoUrl = String(existingPhotoUrl || "").trim();
  const fallbackSubscribers = Math.max(0, Number(options?.fallbackSubscribers ?? 0) || 0);
  const fallbackBotHasAdmin = Boolean(options?.fallbackBotHasAdmin ?? false);

  if (forceRefresh) {
    invalidateChannelSnapshotCache(key, { clearTelegramCooldown: true });
  } else {
    const cached = getCachedSnapshot(key);
    if (cached) {
      return {
        ...cached,
        photoUrl: safeExistingPhotoUrl || cached.photoUrl || ""
      };
    }
  }

  const cooldownMs = getChannelCooldownRemainingMs(key);
  if (cooldownMs > 0 && !forceRefresh) {
    const cached = getCachedSnapshot(key);
    if (cached) {
      return {
        ...cached,
        photoUrl: safeExistingPhotoUrl || cached.photoUrl || "",
        fromCooldownCache: true
      };
    }
    const retrySec = Math.ceil(cooldownMs / 1000);
    const coolErr = new Error(
      `[TG Ads Channel Service] Cooldown active for channel ${key} (${retrySec}s)`
    );
    coolErr.code = 429;
    coolErr.retryAfter = retrySec;
    coolErr.retry_after = retrySec;
    throw coolErr;
  }

  if (inFlightSnapshots.has(key) && !forceRefresh) {
    const sharedSnapshot = await inFlightSnapshots.get(key);
    if (!sharedSnapshot) return sharedSnapshot;
    return {
      ...sharedSnapshot,
      photoUrl: safeExistingPhotoUrl || sharedSnapshot.photoUrl || ""
    };
  }

  const task = (async () => {
    try {
      const resolvedBotId = botId || (await getResolvedBotId());

      const [chatResult, memberResult, memberCountResult] = await Promise.allSettled([
        telegramApi("getChat", { chat_id: chatId }),
        resolvedBotId
          ? telegramApi("getChatMember", { chat_id: chatId, user_id: resolvedBotId })
          : Promise.reject(new Error("Missing botId for getChatMember")),
        telegramApi("getChatMemberCount", { chat_id: chatId })
      ]);

      const chatErr = chatResult.status === "rejected" ? chatResult.reason : null;
      const memberErr = memberResult.status === "rejected" ? memberResult.reason : null;
      const countErr = memberCountResult.status === "rejected" ? memberCountResult.reason : null;

      if (chatErr && !chatResult.value) {
        recordChannelCooldownFromError(key, chatErr);
        const retrySec = extractRetryAfterSeconds(chatErr);
        if (retrySec !== null) {
          chatErr.retryAfter = retrySec;
          chatErr.retry_after = retrySec;
        }
        throw chatErr;
      }

      if (memberErr) {
        recordChannelCooldownFromError(key, memberErr);
      }
      if (countErr) {
        recordChannelCooldownFromError(key, countErr);
      }

      const chatInfo = chatResult.status === "fulfilled" ? chatResult.value : null;
      const member = memberResult.status === "fulfilled" ? memberResult.value : null;
      const memberCount = memberCountResult.status === "fulfilled" ? memberCountResult.value : null;

      const photoUniqueId =
        chatInfo?.photo?.big_file_unique_id ||
        chatInfo?.photo?.small_file_unique_id ||
        null;

      const resolvedPhotoUrl = await resolveTelegramChatPhotoUrl(chatInfo, "");
      const photoUrl = forceRefresh
        ? resolvedPhotoUrl || safeExistingPhotoUrl || ""
        : resolvedPhotoUrl || safeExistingPhotoUrl || "";

      const subscribers =
        memberCountResult.status === "fulfilled" && memberCount !== undefined && memberCount !== null
          ? Number(memberCount || 0)
          : fallbackSubscribers;

      const botHasAdmin =
        memberResult.status === "fulfilled"
          ? isBotMemberAuthorized(member)
          : fallbackBotHasAdmin;

      const partialErrors = [
        memberErr ? `getChatMember: ${memberErr?.message || String(memberErr)}` : null,
        countErr ? `getChatMemberCount: ${countErr?.message || String(countErr)}` : null
      ].filter(Boolean);

      const retryAfterSec =
        extractRetryAfterSeconds(memberErr) ?? extractRetryAfterSeconds(countErr) ?? null;

      const snapshot = {
        chatInfo,
        subscribers,
        botHasAdmin,
        photoUrl,
        photoUniqueId,
        retryAfterSeconds: retryAfterSec,
        partialError: partialErrors.length > 0 ? partialErrors.join(" | ") : null
      };

      setCachedSnapshot(key, {
        ...snapshot,
        photoUrl: resolvedPhotoUrl || safeExistingPhotoUrl || ""
      });
      return snapshot;
    } catch (err) {
      recordChannelCooldownFromError(key, err);
      const retrySec = extractRetryAfterSeconds(err);
      if (retrySec !== null) {
        err.retryAfter = retrySec;
        err.retry_after = retrySec;
      }
      throw err;
    } finally {
      if (inFlightSnapshots.get(key) === task) {
        inFlightSnapshots.delete(key);
      }
    }
  })();

  if (!forceRefresh) {
    inFlightSnapshots.set(key, task);
  }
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
    const channelLang = channelData.language || channelData.lang || "en";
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

export async function approveChannel(channelIdOrRef, channelData = {}) {
  const channelId =
    typeof channelIdOrRef === "string"
      ? channelIdOrRef
      : String(channelIdOrRef?.id || channelData?.id || "");
  const row = channelId ? await findChannelRowByIdOrChatId(channelId) : null;
  const currentChannel = row ? { ...mapChannelRow(row), ...channelData } : channelData;
  const targetChannelId = String(row?.id || channelId || currentChannel?.id || "");
  if (!targetChannelId) {
    throw createServiceError("Channel not found", 404, "CHANNEL_NOT_FOUND");
  }

  const nowTs = Date.now();
  await query(
    `UPDATE ${Tables.CHANNELS}
     SET status = $1,
         updated_at = $2
     WHERE id = $3`,
    [CHANNEL_STATUS.APPROVED || "approved", nowTs, targetChannelId]
  );

  const ownerId =
    currentChannel?.ownerId ||
    currentChannel?.owner_id ||
    currentChannel?.ownerTelegramId ||
    "";
  const channelLanguage =
    currentChannel?.language || currentChannel?.lang || "en";
  const channelTitle = currentChannel?.title || currentChannel?.username || "";
  const referralUrl =
    currentChannel?.referralUrl ||
    currentChannel?.referral_url ||
    (ownerId && typeof buildReferralLink === "function"
      ? buildReferralLink(ownerId)
      : "");

  const approvedChannel = {
    ...currentChannel,
    id: targetChannelId,
    status: "approved",
    updatedAt: nowTs
  };

  if (
    approvedChannel.botHasAdmin &&
    !approvedChannel.promoPostSent &&
    !approvedChannel.welcomePostSent
  ) {
    await publishPlatformFreePromo(targetChannelId, approvedChannel);
  }

  if (ownerId && typeof notifyChannelApprovedReferral === "function") {
    try {
      await notifyChannelApprovedReferral({
        ownerId,
        channelId: targetChannelId,
        chatId: approvedChannel.chatId || approvedChannel.chat_id,
        channelTitle,
        language: channelLanguage,
        referralUrl,
        translationKey: "channel_approved_referral_notice"
      });
    } catch (err) {
      console.error("[TG Ads] Error sending channel approval referral notice:", err?.message || err);
    }
  }

  return { ok: true, channel: approvedChannel };
}

export async function syncChannelFromTelegram(channelDocId, channelData) {
  const lockKey = String(channelDocId || channelData?.chatId || "");
  const wasArchived = Boolean(
    (channelData.deletedAt ?? channelData.deleted_at) ||
      String(channelData.status || "").trim() === "archived"
  );

  if (wasArchived) {
    invalidateChannelSnapshotCache(channelData.chatId, { clearTelegramCooldown: true });
  }

  if (lockKey && inFlightSyncs.has(lockKey)) {
    return inFlightSyncs.get(lockKey);
  }

  const task = (async () => {
    const chatId = channelData.chatId;
    const nowTs = Date.now();

    const cooldownMs = getChannelCooldownRemainingMs(chatId);
    if (cooldownMs > 0) {
      const retrySec = Math.ceil(cooldownMs / 1000);
      return {
        valid: true,
        skipped: true,
        reason: "channel_cooldown",
        retryAfterSeconds: retrySec,
        retry_after: retrySec,
        channel: channelData
      };
    }

    let chat;
    try {
      chat = await telegramApi("getChat", { chat_id: chatId });
    } catch (err) {
      recordChannelCooldownFromError(chatId, err);
      const errMsg = String(err?.message || "getChat failed").slice(0, 500);
      const retrySec = extractRetryAfterSeconds(err);
      const isRateLimit = isRateLimitError(err);
      const isNotFound =
        err?.code === 400 && /chat not found|channel not found|peer_id_invalid/i.test(errMsg);
      const failSyncStatus = isRateLimit
        ? channelData.syncStatus || channelData.sync_status || CHANNEL_SYNC_STATUS.OK
        : isNotFound
          ? CHANNEL_SYNC_STATUS.NOT_FOUND
          : CHANNEL_SYNC_STATUS.ERROR;

      try {
        await query(
          `UPDATE ${Tables.CHANNELS}
           SET sync_status = $2,
               last_sync_error = $3,
               updated_at = $4
           WHERE id = $1`,
          [channelDocId, failSyncStatus, errMsg, nowTs]
        );
      } catch {
        // تجاهل خطأ التحديث الاحتياطي
      }

      if (isRateLimit) {
        const rateErr = createServiceError(
          `Rate limited by Telegram (429)${retrySec ? ` - retry after ${retrySec}s` : ""}`,
          429,
          "RATE_LIMITED",
          {
            retryAfter: retrySec ?? DEFAULT_COOLDOWN_SEC,
            retry_after: retrySec ?? DEFAULT_COOLDOWN_SEC,
            channel: channelData
          }
        );
        throw rateErr;
      }

      if (isTransientOrPrivateError(err)) {
        err.statusCode = err?.statusCode || 503;
        err.code = err?.code || "TELEGRAM_SYNC_DELAYED";
      }
      throw err;
    }

    if (chat.type !== "channel") {
      const errMsg = `Unsupported chat type: ${chat.type || "unknown"}`;
      await query(
        `UPDATE ${Tables.CHANNELS}
         SET status = 'rejected',
             bot_has_admin = FALSE,
             is_bot_admin = FALSE,
             permissions_verified = FALSE,
             sync_status = $2,
             last_sync_error = $3,
             rejection_reason = 'non_channel_chat',
             updated_at = $4
         WHERE id = $1`,
        [channelDocId, CHANNEL_SYNC_STATUS.NOT_FOUND, errMsg, nowTs]
      );
      return { valid: false, reason: "non_channel_chat" };
    }

    const botId = await getResolvedBotId();
    const snapshot = await fetchTelegramChannelSnapshot(
      chatId,
      botId,
      channelData.photoUrl || "",
      {
        forceRefresh: true,
        fallbackSubscribers: channelData.subscribers ?? 0,
        fallbackBotHasAdmin: Boolean(
          channelData.botHasAdmin ?? channelData.isBotAdmin ?? channelData.is_bot_admin ?? false
        )
      }
    );
    const {
      subscribers,
      botHasAdmin: isAdmin,
      photoUrl,
      photoUniqueId,
      partialError
    } = snapshot;

    const isUnconfigured =
      channelData.status === "awaiting_setup" || channelData.status === "discovered";
    const hasActiveDeletedAt = Boolean(channelData.deletedAt ?? channelData.deleted_at);

    let nextStatus = channelData.status;
    if (!isAdmin) {
      if (!isUnconfigured) {
        nextStatus = "permission_lost";
      }
    } else if (wasArchived) {
      nextStatus =
        subscribers > CONFIG.AUTO_APPROVE_SUBSCRIBERS ? "approved" : "pending_admin";
    } else if (
      channelData.status !== "rejected" &&
      channelData.status !== "awaiting_setup" &&
      channelData.status !== "discovered" &&
      !(channelData.status === "archived" && hasActiveDeletedAt)
    ) {
      nextStatus =
        subscribers > CONFIG.AUTO_APPROVE_SUBSCRIBERS ? "approved" : "pending_admin";
    }

    const nextTitle = chat.title || channelData.title;
    const nextUsername = chat.username || channelData.username || "";
    const nextPhotoUrl = photoUrl || channelData.photoUrl || "";
    const nextPhotoUniqueId =
      photoUniqueId || channelData.photoUniqueId || channelData.photo_unique_id || null;
    const baseline24h = await resolveBaseline24hSubscribers(
      channelDocId,
      subscribers,
      channelData.subscribersPrev24h ?? channelData.subscribers_prev_24h
    );
    const delta24h = subscribers - baseline24h;
    const syncStatus = isAdmin
      ? CHANNEL_SYNC_STATUS.OK
      : CHANNEL_SYNC_STATUS.BOT_REMOVED;
    const nextSyncError = partialError ? String(partialError).slice(0, 500) : null;
    const shouldClearArchivedState = Boolean(wasArchived && isAdmin);

    await withTransaction(async (client) => {
      await client.query(
        `UPDATE ${Tables.CHANNELS}
         SET title = $2,
             username = $3,
             photo_url = $4,
             photo_unique_id = COALESCE($5, photo_unique_id),
             subscribers = $6,
             subscribers_prev_24h = $7,
             subscribers_delta_24h = $8,
             last_synced_at = NOW(),
             bot_has_admin = $9,
             is_bot_admin = $9,
             permissions_verified = $9,
             sync_status = $10,
             last_sync_error = $11,
             status = $12,
             updated_at = $13,
             deleted_at = CASE WHEN $14 THEN NULL ELSE deleted_at END,
             rejection_reason = CASE WHEN $14 THEN NULL ELSE rejection_reason END
         WHERE id = $1`,
        [
          channelDocId,
          nextTitle,
          nextUsername,
          nextPhotoUrl,
          nextPhotoUniqueId,
          subscribers,
          baseline24h,
          delta24h,
          isAdmin,
          syncStatus,
          nextSyncError,
          nextStatus,
          nowTs,
          shouldClearArchivedState
        ]
      );

      await recordChannelSnapshotSafe(client, {
        channelId: channelDocId,
        title: nextTitle,
        username: nextUsername,
        subscribersCount: subscribers,
        subscribersDelta: subscribers - Number(channelData.subscribers || 0),
        isBotAdmin: isAdmin,
        syncStatus,
        errorMessage: nextSyncError
      });
    });

    const freshRes = await query(
      `SELECT * FROM ${Tables.CHANNELS} WHERE id = $1 LIMIT 1`,
      [channelDocId]
    );
    const merged = freshRes.rows[0]
      ? mapChannelRow(freshRes.rows[0])
      : {
          ...channelData,
          title: nextTitle,
          username: nextUsername,
          photoUrl: nextPhotoUrl,
          photoUniqueId: nextPhotoUniqueId,
          photo_unique_id: nextPhotoUniqueId,
          subscribers,
          subscribersPrev24h: baseline24h,
          subscribersDelta24h: delta24h,
          botHasAdmin: isAdmin,
          botIsAdmin: isAdmin,
          isBotAdmin: isAdmin,
          syncStatus,
          lastSyncError: nextSyncError,
          last_sync_error: nextSyncError,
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

    if (
      merged.status === "approved" &&
      channelData.status !== "approved"
    ) {
      const ownerId = merged.ownerId || merged.ownerTelegramId || "";
      const channelLanguage = merged.language || merged.lang || "en";
      const channelTitle = merged.title || merged.username || "";
      const referralUrl =
        ownerId && typeof buildReferralLink === "function"
          ? buildReferralLink(ownerId)
          : "";

      if (ownerId && typeof notifyChannelApprovedReferral === "function") {
        try {
          await notifyChannelApprovedReferral({
            ownerId,
            channelId: String(channelDocId),
            chatId: merged.chatId,
            channelTitle,
            language: channelLanguage,
            referralUrl,
            translationKey: "channel_approved_referral_notice"
          });
        } catch (err) {
          console.error("[TG Ads] Error sending channel approval referral notice:", err?.message || err);
        }
      }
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

export async function syncChannelById(channelId, options = {}) {
  const row = await findChannelRowByIdOrChatId(channelId);
  if (!row) {
    throw createServiceError("Channel not found", 404, "CHANNEL_NOT_FOUND");
  }

  const actorId = String(options.actorId || "").trim();
  const isAdmin = Boolean(options.isAdmin);
  if (actorId && !isAdmin && String(row.owner_id || "").trim() !== actorId) {
    throw createServiceError(
      "Forbidden: You do not own this channel",
      403,
      "CHANNEL_OWNERSHIP_REQUIRED"
    );
  }

  if (row.deleted_at) {
    throw createServiceError(
      "Archived channel cannot be synced",
      409,
      "CHANNEL_ARCHIVED"
    );
  }

  const currentChannel = mapChannelRow(row);
  return syncChannelFromTelegram(String(row.id), currentChannel);
}

export async function updateChannelByOwner(channelId, payload = {}, options = {}) {
  const row = await findChannelRowByIdOrChatId(channelId);
  if (!row) {
    throw createServiceError("Channel not found", 404, "CHANNEL_NOT_FOUND");
  }

  const actorId = String(options.actorId || "").trim();
  const isAdmin = Boolean(options.isAdmin);
  if (!actorId && !isAdmin) {
    throw createServiceError("Unauthorized session", 401, "UNAUTHORIZED");
  }
  if (!isAdmin && String(row.owner_id || "").trim() !== actorId) {
    await logSecurityEvent("CHANNEL_UPDATE_FORBIDDEN", {
      userId: actorId,
      channelId: String(row.id)
    });
    throw createServiceError(
      "Forbidden: You do not own this channel",
      403,
      "CHANNEL_OWNERSHIP_REQUIRED"
    );
  }

  if (row.deleted_at) {
    throw createServiceError(
      "Archived channel cannot be modified",
      409,
      "CHANNEL_ARCHIVED"
    );
  }

  const updates = [];
  const params = [];
  let idx = 1;

  if (payload.cpmPrice !== undefined || payload.cpm_price !== undefined) {
    const rawCpm = Number(payload.cpmPrice ?? payload.cpm_price);
    if (!Number.isFinite(rawCpm) || rawCpm < CONFIG.MIN_CPM_PRICE || rawCpm > CONFIG.MAX_CPM_PRICE) {
      throw createServiceError(
        `CPM price must be between ${CONFIG.MIN_CPM_PRICE} and ${CONFIG.MAX_CPM_PRICE}`,
        400,
        "INVALID_CPM_PRICE"
      );
    }
    updates.push(`cpm_price = $${idx++}`);
    params.push(roundMoney(rawCpm));
  }

  if (payload.category !== undefined) {
    const rawCat = String(payload.category || "").trim();
    const matchedCat = CHANNEL_CATEGORIES.find(
      (c) => c.id === rawCat || c.name === rawCat || c.ar === rawCat || c.en === rawCat
    );
    if (!matchedCat) {
      throw createServiceError("Invalid channel category", 400, "INVALID_CATEGORY");
    }
    updates.push(`category = $${idx++}`);
    params.push(matchedCat.id);
  }

  if (payload.language !== undefined) {
    const rawLang = String(payload.language || "").trim().toLowerCase();
    const matchedLang = SUPPORTED_LANGUAGES.find((l) => l.code === rawLang);
    if (!matchedLang) {
      throw createServiceError("Unsupported channel language", 400, "INVALID_LANGUAGE");
    }
    updates.push(`language = $${idx++}`);
    params.push(matchedLang.code);
  }

  if (payload.title !== undefined) {
    const cleanTitle = String(payload.title || "").trim().slice(0, 120);
    if (cleanTitle) {
      updates.push(`title = $${idx++}`);
      params.push(cleanTitle);
    }
  }

  if (payload.photoUniqueId !== undefined || payload.photo_unique_id !== undefined) {
    const rawUniqueId = String(payload.photoUniqueId ?? payload.photo_unique_id ?? "").trim();
    updates.push(`photo_unique_id = $${idx++}`);
    params.push(rawUniqueId || null);
  }

  if (updates.length === 0) {
    throw createServiceError("No valid fields provided for update", 400, "NO_UPDATES");
  }

  updates.push(`updated_at = $${idx++}`);
  params.push(Date.now());
  params.push(row.id);

  const updRes = await query(
    `UPDATE ${Tables.CHANNELS}
     SET ${updates.join(", ")}
     WHERE id = $${idx}
     RETURNING *`,
    params
  );

  const updatedChannel = mapChannelRow(updRes.rows?.[0] || row);
  invalidateChannelSnapshotCache(row.chat_id ?? row.id, { clearTelegramCooldown: false });
  return {
    ok: true,
    channel: updatedChannel
  };
}

export async function deleteChannelByOwner(channelId, options = {}) {
  const row = await findChannelRowByIdOrChatId(channelId);
  if (!row) {
    throw createServiceError("Channel not found", 404, "CHANNEL_NOT_FOUND");
  }

  const actorId = String(options.actorId || "").trim();
  const isAdmin = Boolean(options.isAdmin);
  if (!actorId && !isAdmin) {
    throw createServiceError("Unauthorized session", 401, "UNAUTHORIZED");
  }
  if (!isAdmin && String(row.owner_id || "").trim() !== actorId) {
    await logSecurityEvent("CHANNEL_DELETE_FORBIDDEN", {
      userId: actorId,
      channelId: String(row.id)
    });
    throw createServiceError(
      "Forbidden: You do not own this channel",
      403,
      "CHANNEL_OWNERSHIP_REQUIRED"
    );
  }

  if (row.deleted_at) {
    return {
      ok: true,
      archived: true,
      alreadyArchived: true,
      channel: mapChannelRow(row)
    };
  }

  const activeCampaignsCount = await countActiveCampaignsForChannel(row);
  if (activeCampaignsCount > 0) {
    throw createServiceError(
      "Cannot archive or delete channel while active or scheduled campaigns exist",
      409,
      "ACTIVE_CAMPAIGNS_EXIST",
      { activeCampaignsCount }
    );
  }

  const pendingEarningsCount = await countPendingEarningsForChannel(row);
  if (pendingEarningsCount > 0) {
    throw createServiceError(
      "Cannot archive or delete channel while pending earnings holds exist",
      409,
      "PENDING_EARNINGS_EXIST",
      { pendingEarningsCount }
    );
  }

  const nowTs = Date.now();
  const updRes = await withTransaction(async (client) => {
    const res = await client.query(
      `UPDATE ${Tables.CHANNELS}
       SET status = $1,
           deleted_at = NOW(),
           bot_has_admin = FALSE,
           is_bot_admin = FALSE,
           permissions_verified = FALSE,
           updated_at = $2
       WHERE id = $3
       RETURNING *`,
      [CHANNEL_STATUS.ARCHIVED, nowTs, row.id]
    );
    return res.rows?.[0] || row;
  });

  invalidateChannelSnapshotCache(row.chat_id ?? row.id);

  await logSecurityEvent("CHANNEL_ARCHIVED", {
    channelId: String(row.id),
    chatId: row.chat_id,
    actorId: actorId || "admin",
    isAdmin
  });

  return {
    ok: true,
    archived: true,
    permanentDeletionAllowed: false,
    channel: mapChannelRow(updRes)
  };
}

export { createChannelSchema, BOT_USERNAME };
