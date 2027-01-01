import express from "express";
import { CONFIG, mapChannelRow } from "../models.js";
import { BOT_TOKEN, BOT_USERNAME } from "../config/envConfig.js";
import { query, Tables } from "../config/neonConfig.js";
import {
  telegramAuthMiddleware,
  channelOwnerOrAdminMiddleware
} from "../middlewares/authMiddleware.js";
import { telegramApi } from "../bot/telegramBot.js";
import { sendSystemNotification, notifyAdmins } from "../bot/botNotifications.js";
import {
  approveChannel,
  fetchTelegramChannelSnapshot,
  invalidateChannelSnapshotCache,
  publishPlatformFreePromo,
  resolveTelegramChatPhotoUrl,
  syncChannelFromTelegram,
  syncChannelById,
  updateChannelByOwner,
  deleteChannelByOwner,
  createChannelSchema
} from "../services/channelService.js";
import { settleViewsForScope } from "../services/campaignService.js";
import { toTimeMs, generateId } from "../services/walletService.js";
import { isForceSyncRequested } from "../jobs/releaseEarningsJob.js";

const router = express.Router();

const USER_CHANNELS_CACHE_TTL_MS = 15 * 1000;
const VERIFIED_CHANNELS_CACHE_TTL_MS = 30 * 1000;
const DETECTED_RECHECK_MIN_INTERVAL_MS = 3 * 60 * 1000;
const DETECTED_QUERY_LIMIT = 50;
const USER_CHANNELS_QUERY_LIMIT = 100;
const VERIFIED_CHANNELS_QUERY_LIMIT = 200;
const CHANNEL_SETTLE_TIMEOUT_MS = 6500;

const ALREADY_VERIFIED_STATUSES = new Set([
  "approved",
  "pending_admin",
  "pending_review"
]);

const memoryCache = {
  userChannels: new Map(),
  verifiedChannels: null
};

export function clearChannelsCache(uid = "") {
  const cleanUid = String(uid || "").trim();
  if (cleanUid) {
    memoryCache.userChannels.delete(cleanUid);
  } else {
    memoryCache.userChannels.clear();
  }
  memoryCache.verifiedChannels = null;
}

function getCachedUserChannels(uid) {
  const cleanUid = String(uid || "").trim();
  if (!cleanUid) return null;
  const entry = memoryCache.userChannels.get(cleanUid);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    memoryCache.userChannels.delete(cleanUid);
    return null;
  }
  return Array.isArray(entry.data) ? entry.data : null;
}

function setCachedUserChannels(uid, channels) {
  const cleanUid = String(uid || "").trim();
  if (!cleanUid || !Array.isArray(channels)) return;
  memoryCache.userChannels.set(cleanUid, {
    data: channels,
    expiresAt: Date.now() + USER_CHANNELS_CACHE_TTL_MS
  });
}

function getCachedVerifiedChannels() {
  const entry = memoryCache.verifiedChannels;
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    memoryCache.verifiedChannels = null;
    return null;
  }
  return Array.isArray(entry.data) ? entry.data : null;
}

function setCachedVerifiedChannels(channels) {
  if (!Array.isArray(channels) || channels.length === 0) {
    memoryCache.verifiedChannels = null;
    return;
  }
  memoryCache.verifiedChannels = {
    data: channels,
    expiresAt: Date.now() + VERIFIED_CHANNELS_CACHE_TTL_MS
  };
}

async function runScopedChannelSettlement(channelId, { budgetMs = CHANNEL_SETTLE_TIMEOUT_MS, force = false } = {}) {
  const cleanId = String(channelId || "").trim();
  if (!cleanId) return { syncedLogs: 0, status: "skipped" };

  let timerId = null;
  try {
    return await Promise.race([
      settleViewsForScope({
        channelId: cleanId,
        budgetMs,
        force
      }),
      new Promise((resolve) => {
        timerId = setTimeout(
          () => resolve({ syncedLogs: 0, status: "timeout" }),
          Math.max(1500, Number(budgetMs) || CHANNEL_SETTLE_TIMEOUT_MS)
        );
      })
    ]);
  } catch (err) {
    console.warn(
      `[TG Ads channel scoped settlement warning] (${cleanId}):`,
      err?.message || err
    );
    return { syncedLogs: 0, status: "error" };
  } finally {
    if (timerId) clearTimeout(timerId);
  }
}

function parseOptionalBool(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (value === 1) return true;
    if (value === 0) return false;
    return null;
  }
  const normalized = String(value).trim().toLowerCase();
  if (normalized === "true" || normalized === "t" || normalized === "1" || normalized === "yes") {
    return true;
  }
  if (normalized === "false" || normalized === "f" || normalized === "0" || normalized === "no") {
    return false;
  }
  return null;
}

function resolveChannelAdminFlag(row, mapped) {
  const status = String(row?.status ?? mapped?.status ?? "").trim().toLowerCase();
  const isArchived = Boolean(row?.deleted_at ?? mapped?.deletedAt) || status === "archived";
  if (isArchived) return false;

  const rowFlags = [
    parseOptionalBool(row?.is_bot_admin),
    parseOptionalBool(row?.bot_has_admin),
    parseOptionalBool(row?.bot_is_admin)
  ].filter((v) => v !== null);

  const permissionsVerified =
    parseOptionalBool(row?.permissions_verified) ??
    parseOptionalBool(mapped?.permissionsVerified);

  const syncStatus = String(row?.sync_status ?? mapped?.syncStatus ?? "")
    .trim()
    .toLowerCase();

  if (rowFlags.length > 0) {
    const hasTrue = rowFlags.includes(true);
    const hasFalse = rowFlags.includes(false);
    if (hasTrue && hasFalse) {
      // عند تعارض أعلام قديمة، لا نسقط القناة المعتمدة أو المؤكدة حديثاً
      if (
        status === "approved" ||
        permissionsVerified === true ||
        syncStatus === "ok"
      ) {
        return true;
      }
      return parseOptionalBool(mapped?.botHasAdmin ?? mapped?.isBotAdmin) ?? false;
    }
    if (hasFalse && (status === "approved" || permissionsVerified === true || syncStatus === "ok")) {
      return true;
    }
    return hasTrue;
  }

  if (typeof mapped?.botHasAdmin === "boolean") {
    if (!mapped.botHasAdmin && (status === "approved" || permissionsVerified === true)) {
      return true;
    }
    return mapped.botHasAdmin;
  }
  if (typeof mapped?.isBotAdmin === "boolean") {
    return mapped.isBotAdmin;
  }
  if (permissionsVerified === true) {
    return true;
  }

  return status === "approved";
}

function createHttpError(statusCode, message, code = null) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

function respondServiceError(res, err, fallbackMessage = "Request failed") {
  const status =
    Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600
      ? err.statusCode
      : 500;
  return res.status(status).json({
    ok: false,
    platform: "TG Ads",
    error: err?.message || fallbackMessage,
    ...(err?.code ? { code: err.code } : {}),
    ...(err?.activeCampaignsCount !== undefined
      ? { activeCampaignsCount: err.activeCampaignsCount }
      : {}),
    ...(err?.pendingEarningsCount !== undefined
      ? { pendingEarningsCount: err.pendingEarningsCount }
      : {})
  });
}

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

router.get(
  "/channels/detected",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const includeArchived =
      String(req.query.includeArchived || "").toLowerCase() === "true";
    const allowedUnconfiguredStatuses = new Set(["awaiting_setup", "discovered"]);
    const excludedRegisteredStatuses = new Set([
      "approved",
      "pending_admin",
      "pending_review",
      "rejected",
      ...(includeArchived ? [] : ["archived"])
    ]);

    const forceRefresh = isForceSyncRequested(req);
    const nowTs = Date.now();

    const sql = includeArchived
      ? `SELECT id, chat_id, username, title, photo_url, photo_unique_id,
                subscribers, cpm_price, language, category, status,
                owner_id, owner_telegram_id, bot_has_admin, bot_is_admin,
                is_bot_admin, sync_status, last_sync_error,
                subscribers_prev_24h, subscribers_delta_24h, last_synced_at,
                deleted_at, updated_at
         FROM ${Tables.CHANNELS}
         WHERE (owner_id = $1 OR status IN ('awaiting_setup', 'discovered'))
         ORDER BY COALESCE(updated_at, 0) DESC
         LIMIT $2`
      : `SELECT id, chat_id, username, title, photo_url, photo_unique_id,
                subscribers, cpm_price, language, category, status,
                owner_id, owner_telegram_id, bot_has_admin, bot_is_admin,
                is_bot_admin, sync_status, last_sync_error,
                subscribers_prev_24h, subscribers_delta_24h, last_synced_at,
                deleted_at, updated_at
         FROM ${Tables.CHANNELS}
         WHERE deleted_at IS NULL
           AND status <> 'archived'
           AND (owner_id = $1 OR status IN ('awaiting_setup', 'discovered'))
         ORDER BY COALESCE(updated_at, 0) DESC
         LIMIT $2`;

    const candRes = await query(sql, [req.uid, DETECTED_QUERY_LIMIT]);

    const detected = [];
    let botInfo = null;
    let botInfoChecked = false;

    for (const row of candRes.rows) {
      const data = mapChannelRow(row);
      const ownerId = String(data.ownerId || data.ownerTelegramId || "").trim();
      if (ownerId && ownerId !== req.uid) continue;

      const docId = data.id;
      const currentStatus = String(data.status || "awaiting_setup").trim();
      if (!includeArchived && (data.deletedAt || currentStatus === "archived")) {
        continue;
      }

      const chatId = data.chatId || docId;
      let botHasAdmin = resolveChannelAdminFlag(row, data);
      let subscribers = Number(data.subscribers || 0);
      let title = data.title || data.username || String(chatId);
      let username = data.username || "";
      let photoUrl = String(data.photoUrl || "");
      let photoUniqueId = data.photoUniqueId ?? null;
      let lastSyncError = data.lastSyncError ?? null;
      let lastSyncedAt = data.lastSyncedAt || null;
      let syncStatus = data.syncStatus || "ok";

      const updatedAtMs = toTimeMs(data.updatedAt);
      const shouldProbeTelegram =
        Boolean(BOT_TOKEN && chatId) &&
        (forceRefresh ||
          !updatedAtMs ||
          nowTs - updatedAtMs >= DETECTED_RECHECK_MIN_INTERVAL_MS);

      if (shouldProbeTelegram) {
        if (!botInfoChecked) {
          botInfoChecked = true;
          botInfo = await telegramApi("getMe").catch(() => null);
        }

        if (botInfo?.id) {
          try {
            const snapshot = await fetchTelegramChannelSnapshot(
              chatId,
              botInfo.id,
              photoUrl,
              {
                forceRefresh,
                fallbackSubscribers: subscribers,
                fallbackBotHasAdmin: botHasAdmin
              }
            );
            subscribers = snapshot.subscribers;
            title = snapshot.chatInfo?.title || title;
            username = snapshot.chatInfo?.username || username;
            botHasAdmin = snapshot.botHasAdmin;
            photoUrl = snapshot.photoUrl || photoUrl;
            photoUniqueId = snapshot.photoUniqueId ?? photoUniqueId;
            lastSyncError = snapshot.partialError || null;
            syncStatus = botHasAdmin ? "ok" : "bot_removed";
            lastSyncedAt = new Date(nowTs).toISOString();

            const effectiveOwnerId = ownerId || req.uid;
            let nextStatus = currentStatus;
            if (
              !botHasAdmin &&
              !allowedUnconfiguredStatuses.has(currentStatus) &&
              currentStatus !== "permission_lost"
            ) {
              nextStatus = "permission_lost";
            }

            await query(
              `UPDATE ${Tables.CHANNELS}
               SET owner_id = $2,
                   title = $3,
                   username = $4,
                   photo_url = $5,
                   photo_unique_id = COALESCE($6, photo_unique_id),
                   subscribers = $7,
                   last_synced_at = NOW(),
                   bot_has_admin = $8,
                   is_bot_admin = $8,
                   permissions_verified = $8,
                   sync_status = $9,
                   last_sync_error = $10,
                   status = $11,
                   updated_at = $12
               WHERE id = $1`,
              [
                docId,
                effectiveOwnerId,
                title,
                username,
                photoUrl,
                photoUniqueId,
                subscribers,
                botHasAdmin,
                syncStatus,
                lastSyncError,
                nextStatus,
                nowTs
              ]
            );
          } catch (err) {
            const isRateLimit =
              err?.code === 429 || /429|too many requests|cooldown/i.test(String(err?.message || ""));
            lastSyncError = String(err?.message || "Sync failed").slice(0, 500);
            syncStatus = isRateLimit ? syncStatus : "bot_removed";
            if (!isRateLimit) {
              if (
                !allowedUnconfiguredStatuses.has(currentStatus) &&
                currentStatus !== "permission_lost"
              ) {
                await query(
                  `UPDATE ${Tables.CHANNELS}
                   SET bot_has_admin = FALSE,
                       is_bot_admin = FALSE,
                       permissions_verified = FALSE,
                       sync_status = 'bot_removed',
                       last_sync_error = $2,
                       status = 'permission_lost',
                       updated_at = $3
                   WHERE id = $1`,
                  [docId, lastSyncError, nowTs]
                ).catch(() => {});
              }
              botHasAdmin = false;
            }
          }
        }
      }

      if (excludedRegisteredStatuses.has(currentStatus)) continue;
      if (!includeArchived && !allowedUnconfiguredStatuses.has(currentStatus)) continue;

      if (botHasAdmin === true) {
        detected.push({
          id: docId,
          chatId,
          username,
          title,
          photoUrl,
          photoUniqueId,
          subscribers,
          subscribersPrev24h: data.subscribersPrev24h,
          subscribersDelta24h: data.subscribersDelta24h,
          lastSyncedAt,
          syncStatus,
          lastSyncError,
          cpmPrice: data.cpmPrice || CONFIG.MIN_CPM_PRICE,
          language: data.language || "ar",
          category: data.category || "other",
          status: currentStatus,
          deletedAt: data.deletedAt || null,
          isArchived: Boolean(data.deletedAt) || currentStatus === "archived",
          botHasAdmin: true,
          botIsAdmin: true,
          isBotAdmin: true
        });
      }
    }

    res.json({ channels: detected, platform: "TG Ads" });
  })
);

router.get(
  "/channels",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const includeArchived = String(req.query.includeArchived || "").toLowerCase() === "true";
    const forceSync = isForceSyncRequested(req);
    const cachedChannels = !forceSync && !includeArchived ? getCachedUserChannels(req.uid) : null;

    if (cachedChannels) {
      return res.json({ channels: cachedChannels, platform: "TG Ads" });
    }

    const sql = includeArchived
      ? `SELECT id, chat_id, username, title, photo_url, photo_unique_id,
              subscribers, subscribers_prev_24h, subscribers_delta_24h,
              last_synced_at, is_bot_admin, sync_status, last_sync_error,
              deleted_at, cpm_price, language, category, status,
              bot_has_admin, bot_is_admin, permissions_verified, promo_post_sent, welcome_post_sent,
              total_views_delivered, total_earned, created_at, updated_at
       FROM ${Tables.CHANNELS}
       WHERE owner_id = $1
       ORDER BY COALESCE(updated_at, 0) DESC
       LIMIT $2`
      : `SELECT id, chat_id, username, title, photo_url, photo_unique_id,
              subscribers, subscribers_prev_24h, subscribers_delta_24h,
              last_synced_at, is_bot_admin, sync_status, last_sync_error,
              deleted_at, cpm_price, language, category, status,
              bot_has_admin, bot_is_admin, permissions_verified, promo_post_sent, welcome_post_sent,
              total_views_delivered, total_earned, created_at, updated_at
       FROM ${Tables.CHANNELS}
       WHERE owner_id = $1
         AND deleted_at IS NULL
       ORDER BY COALESCE(updated_at, 0) DESC
       LIMIT $2`;

    let chRes = await query(sql, [req.uid, USER_CHANNELS_QUERY_LIMIT]);

    if (forceSync && chRes.rows.length > 0) {
      const targetChannelIds = chRes.rows
        .filter((r) => String(r.status || "").toLowerCase() === "approved")
        .slice(0, 3)
        .map((r) => String(r.id));

      let anySettled = false;
      for (const chId of targetChannelIds) {
        const settleRes = await runScopedChannelSettlement(chId, {
          budgetMs: 3500,
          force: false
        });
        if (Number(settleRes?.syncedLogs || 0) > 0) {
          anySettled = true;
        }
      }
      if (anySettled) {
        clearChannelsCache(req.uid);
        chRes = await query(sql, [req.uid, USER_CHANNELS_QUERY_LIMIT]);
      }
    }

    const channels = chRes.rows
      .map((r) => {
        const data = mapChannelRow(r);
        const botHasAdmin = resolveChannelAdminFlag(r, data);
        return {
          id: data.id,
          chatId: data.chatId || data.id,
          username: data.username || "",
          title: data.title,
          photoUrl: String(data.photoUrl || ""),
          photoUniqueId: data.photoUniqueId ?? null,
          subscribers: data.subscribers || 0,
          subscribersPrev24h: data.subscribersPrev24h ?? data.subscribers ?? 0,
          subscribersDelta24h: data.subscribersDelta24h ?? 0,
          lastSyncedAt: data.lastSyncedAt || null,
          syncStatus: data.syncStatus || "ok",
          lastSyncError: data.lastSyncError ?? null,
          deletedAt: data.deletedAt || null,
          isArchived: Boolean(data.isArchived),
          cpmPrice: data.cpmPrice || CONFIG.MIN_CPM_PRICE,
          language: data.language || "ar",
          category: data.category || "other",
          status: data.status,
          botHasAdmin,
          isBotAdmin: botHasAdmin,
          promoPostSent: Boolean(data.promoPostSent ?? data.welcomePostSent),
          totalViewsDelivered: data.totalViewsDelivered || 0,
          totalEarned: data.totalEarned || 0,
          createdAt: data.createdAt,
          updatedAt: data.updatedAt
        };
      })
      .sort(
        (a, b) =>
          toTimeMs(b.createdAt || b.updatedAt) - toTimeMs(a.createdAt || a.updatedAt)
      );

    if (!includeArchived && chRes.rows.length > 0) {
      setCachedUserChannels(req.uid, channels);
    } else if (!includeArchived) {
      memoryCache.userChannels.delete(String(req.uid || "").trim());
    }
    res.json({ channels, platform: "TG Ads" });
  })
);

router.post(
  "/channels",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const { username, chatId, cpmPrice, language, category } = req.body || {};
    const targetIdentifier = String(chatId || username || "").trim();
    if (!targetIdentifier) {
      return res.status(400).json({ error: "Channel username or chatId required", platform: "TG Ads" });
    }

    const formattedChatId =
      targetIdentifier.startsWith("@") || /^-?\d+$/.test(targetIdentifier)
        ? targetIdentifier
        : `@${targetIdentifier}`;

    if (BOT_TOKEN) {
      try {
        const chat = await telegramApi("getChat", { chat_id: formattedChatId });
        if (chat.type !== "channel" || !chat.username) {
          return res
            .status(400)
            .json({ error: "يتم قبول القنوات العامة ذات المعرف (@username) فقط", platform: "TG Ads" });
        }

        const docId = String(chat.id);
        const existingRes = await query(
          `SELECT id, chat_id, owner_id, photo_url, photo_unique_id, cpm_price,
                  language, category, status, bot_has_admin, bot_is_admin,
                  is_bot_admin, permissions_verified, deleted_at, updated_at
           FROM ${Tables.CHANNELS}
           WHERE id = $1 OR chat_id = $1
           LIMIT 1`,
          [docId]
        );

        let isReactivatingArchived = false;

        if (existingRes.rows.length > 0) {
          const existingData = mapChannelRow(existingRes.rows[0]);
          const existingStatus = String(existingData.status || "").trim();
          const existingOwner = String(existingData.ownerId || "");
          isReactivatingArchived = Boolean(existingData.deletedAt) || existingStatus === "archived";

          if (existingOwner && existingOwner !== req.uid && !req.isAdmin) {
            return res.status(403).json({ error: "هذه القناة مسجلة لمستخدم آخر", platform: "TG Ads" });
          }

          if (isReactivatingArchived) {
            invalidateChannelSnapshotCache(docId, { clearTelegramCooldown: true });
            invalidateChannelSnapshotCache(existingData.chatId || docId, {
              clearTelegramCooldown: true
            });
            clearChannelsCache(req.uid);
          }

          if (!isReactivatingArchived && ALREADY_VERIFIED_STATUSES.has(existingStatus)) {
            let isBotCurrentlyAdmin = resolveChannelAdminFlag(
              existingRes.rows[0],
              existingData
            );
            const updatedAtMs = toTimeMs(existingData.updatedAt);
            const shouldCheckAdmin =
              !updatedAtMs || Date.now() - updatedAtMs >= DETECTED_RECHECK_MIN_INTERVAL_MS;

            if (shouldCheckAdmin) {
              try {
                const snapshot = await fetchTelegramChannelSnapshot(
                  existingData.chatId || docId,
                  null,
                  existingData.photoUrl || "",
                  {
                    fallbackSubscribers: existingData.subscribers || 0,
                    fallbackBotHasAdmin: isBotCurrentlyAdmin
                  }
                );
                isBotCurrentlyAdmin = Boolean(snapshot?.botHasAdmin);
              } catch {}
            }

            if (isBotCurrentlyAdmin) {
              return res.status(409).json({
                platform: "TG Ads",
                error:
                  "هذه القناة مسجلة ومُتحقق منها مسبقاً والبوت ما زال مسؤولاً فيها؛ لا يمكن إعادة تسجيلها أو إضافتها إلا بعد إزالة البوت من القناة أولاً."
              });
            }
          }
        }

        const initialPhotoUrl = await resolveTelegramChatPhotoUrl(chat, "");
        const initialPhotoUniqueId =
          chat?.photo?.big_file_unique_id ||
          chat?.photo?.small_file_unique_id ||
          null;

        if (existingRes.rows.length === 0) {
          const channelData = createChannelSchema({
            id: docId,
            chatId: docId,
            username: chat.username,
            title: chat.title,
            photoUrl: initialPhotoUrl,
            photoUniqueId: initialPhotoUniqueId,
            ownerId: req.uid,
            ownerTelegramId: req.uid,
            cpmPrice: cpmPrice ?? CONFIG.MIN_CPM_PRICE,
            language: language || "ar",
            category: category || "other"
          });

          await query(
            `INSERT INTO ${Tables.CHANNELS} (
              id, chat_id, username, title, photo_url, photo_unique_id, subscribers,
              subscribers_prev_24h, subscribers_delta_24h, is_bot_admin, sync_status,
              last_sync_error, owner_id, cpm_price, language, category, status,
              onboarding_step, bot_has_admin, permissions_verified, discovered_via_event,
              promo_post_sent, promo_message_id, total_views_delivered, total_earned,
              created_at, updated_at
            ) VALUES (
              $1, $2, $3, $4, $5, $6, $7,
              $8, $9, $10, $11,
              $12, $13, $14, $15, $16, $17,
              $18, $19, $20, $21,
              $22, $23, $24, $25,
              $26, $27
            )`,
            [
              channelData.id,
              channelData.chatId,
              channelData.username,
              channelData.title,
              channelData.photoUrl,
              channelData.photoUniqueId,
              channelData.subscribers,
              channelData.subscribersPrev24h,
              channelData.subscribersDelta24h,
              channelData.isBotAdmin,
              channelData.syncStatus,
              channelData.lastSyncError,
              channelData.ownerId,
              channelData.cpmPrice,
              channelData.language,
              channelData.category,
              channelData.status,
              channelData.onboardingStep,
              channelData.botHasAdmin,
              channelData.permissionsVerified,
              channelData.discoveredViaEvent,
              channelData.promoPostSent,
              channelData.promoMessageId,
              channelData.totalViewsDelivered,
              channelData.totalEarned,
              channelData.createdAt,
              channelData.updatedAt
            ]
          );
        } else {
          const existingData = mapChannelRow(existingRes.rows[0]);
          const nextCpm =
            cpmPrice !== undefined
              ? Math.min(
                  CONFIG.MAX_CPM_PRICE,
                  Math.max(CONFIG.MIN_CPM_PRICE, Number(cpmPrice))
                )
              : existingData.cpmPrice;

          if (isReactivatingArchived) {
            await query(
              `UPDATE ${Tables.CHANNELS}
               SET owner_id = $2,
                   title = $3,
                   username = $4,
                   photo_url = $5,
                   photo_unique_id = COALESCE($6, photo_unique_id),
                   cpm_price = $7,
                   language = $8,
                   category = $9,
                   deleted_at = NULL,
                   status = 'pending_admin',
                   rejection_reason = NULL,
                   sync_status = 'pending',
                   last_sync_error = NULL,
                   updated_at = $10
               WHERE id = $1`,
              [
                docId,
                req.uid,
                chat.title || existingData.title,
                chat.username || existingData.username,
                initialPhotoUrl || existingData.photoUrl || "",
                initialPhotoUniqueId,
                nextCpm,
                language || existingData.language || "ar",
                category || existingData.category || "other",
                Date.now()
              ]
            );
            invalidateChannelSnapshotCache(docId, { clearTelegramCooldown: true });
            invalidateChannelSnapshotCache(existingData.chatId || docId, {
              clearTelegramCooldown: true
            });
            clearChannelsCache(req.uid);
          } else {
            await query(
              `UPDATE ${Tables.CHANNELS}
               SET owner_id = $2,
                   title = $3,
                   username = $4,
                   photo_url = $5,
                   photo_unique_id = COALESCE($6, photo_unique_id),
                   cpm_price = $7,
                   language = $8,
                   category = $9,
                   deleted_at = NULL,
                   sync_status = 'pending',
                   last_sync_error = NULL,
                   updated_at = $10
               WHERE id = $1`,
              [
                docId,
                req.uid,
                chat.title || existingData.title,
                chat.username || existingData.username,
                initialPhotoUrl || existingData.photoUrl || "",
                initialPhotoUniqueId,
                nextCpm,
                language || existingData.language || "ar",
                category || existingData.category || "other",
                Date.now()
              ]
            );
          }
        }

        invalidateChannelSnapshotCache(docId, { clearTelegramCooldown: true });
        clearChannelsCache(req.uid);

        const freshRes = await query(
          `SELECT * FROM ${Tables.CHANNELS} WHERE id = $1 LIMIT 1`,
          [docId]
        );
        const freshMapped = mapChannelRow(freshRes.rows[0]);
        const syncResult = await syncChannelFromTelegram(docId, freshMapped);
        if (!syncResult.valid) {
          return res.status(400).json({ error: "القناة غير مؤهلة أو ليست عامة", platform: "TG Ads" });
        }

        let finalChannel = syncResult.channel;
        if (isReactivatingArchived && String(finalChannel?.status || "") === "archived") {
          const hasAdmin = Boolean(
            finalChannel.botHasAdmin ?? finalChannel.isBotAdmin ?? finalChannel.botIsAdmin
          );
          const subscribers = Number(finalChannel.subscribers || 0);
          const fallbackStatus = !hasAdmin
            ? "permission_lost"
            : subscribers > CONFIG.AUTO_APPROVE_SUBSCRIBERS
              ? "approved"
              : "pending_admin";

          const fixRes = await query(
            `UPDATE ${Tables.CHANNELS}
             SET deleted_at = NULL,
                 status = $2,
                 rejection_reason = NULL,
                 updated_at = $3
             WHERE id = $1
             RETURNING *`,
            [docId, fallbackStatus, Date.now()]
          );
          finalChannel = fixRes.rows?.[0]
            ? mapChannelRow(fixRes.rows[0])
            : { ...finalChannel, deletedAt: null, isArchived: false, status: fallbackStatus };
        }

        if (finalChannel.status === "pending_admin") {
          await notifyAdmins(
            "قناة بانتظار المراجعة الإدارية في TG Ads",
            `القناة @${finalChannel.username} (${finalChannel.subscribers} مشترك) بانتظار قرار الإدارة.`
          );
        }

        invalidateChannelSnapshotCache(docId, { clearTelegramCooldown: false });
        clearChannelsCache(req.uid);
        return res.json({ success: true, platform: "TG Ads", id: docId, channel: finalChannel });
      } catch (err) {
        const msg = String(err?.message || "");
        const isRateLimit = err?.code === 429 || /429|too many requests|cooldown/i.test(msg);
        if (isRateLimit) {
          return next(
            createHttpError(
              429,
              "تعذر التحقق من القناة مؤقتاً بسبب حد طلبات تيليجرام (429)؛ يرجى المحاولة مرة أخرى بعد قليل.",
              "RATE_LIMITED"
            )
          );
        }
        if (/chat not found|bot was kicked|member list is inaccessible|timeout|etimedout|econnreset|enotfound|fetch failed/i.test(msg)) {
          return res.status(503).json({
            ok: false,
            platform: "TG Ads",
            code: "TELEGRAM_SYNC_DELAYED",
            error:
              "تعذر التحقق من القناة فوراً بسبب تأخر استجابة تيليجرام؛ تم حفظ الحالة دون إتلاف سجل القناة، يرجى إعادة المحاولة بعد ثوانٍ."
          });
        }
        return res.status(400).json({ error: msg || "Failed to register channel", platform: "TG Ads" });
      }
    }

    const cleanUsername = formattedChatId.startsWith("@")
      ? formattedChatId
      : `@${formattedChatId}`;
    const newId = generateId("ch");
    const nowTs = Date.now();
    await query(
      `INSERT INTO ${Tables.CHANNELS} (
        id, chat_id, username, title, photo_url, subscribers,
        subscribers_prev_24h, subscribers_delta_24h, is_bot_admin, sync_status,
        owner_id, cpm_price, language, category, status, bot_has_admin, permissions_verified,
        created_at, updated_at
      ) VALUES ($1, $1, $2, $2, '', 0, 0, 0, FALSE, 'pending', $3, $4, 'ar', 'other', 'pending_admin', FALSE, FALSE, $5, $5)`,
      [newId, cleanUsername, req.uid, CONFIG.MIN_CPM_PRICE, nowTs]
    );

    clearChannelsCache(req.uid);
    res.json({ success: true, platform: "TG Ads", id: newId });
  })
);

router.post(
  "/channels/configure",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const { channelId, cpmPrice, language, category } = req.body || {};
    const priceNum = Number(cpmPrice);

    if (!channelId) {
      return res.status(400).json({ error: "channelId is required", platform: "TG Ads" });
    }
    if (
      Number.isNaN(priceNum) ||
      priceNum < CONFIG.MIN_CPM_PRICE ||
      priceNum > CONFIG.MAX_CPM_PRICE
    ) {
      return res.status(400).json({ error: "السعر يجب أن يكون بين 1$ و 3$", platform: "TG Ads" });
    }

    const chRes = await query(
      `SELECT * FROM ${Tables.CHANNELS} WHERE id = $1 LIMIT 1`,
      [String(channelId)]
    );
    if (chRes.rows.length === 0) {
      return res
        .status(404)
        .json({
          error: "القناة غير موجودة؛ تأكد أولاً من إضافة البوت كمسؤول في قناة عامة",
          platform: "TG Ads"
        });
    }

    const data = mapChannelRow(chRes.rows[0]);
    const ownerId = String(data.ownerId || data.ownerTelegramId || "");
    if (ownerId && ownerId !== req.uid && !req.isAdmin) {
      return res.status(403).json({ error: "غير مصرح لك بتعديل هذه القناة", platform: "TG Ads" });
    }

    let subscribers = data.subscribers || 0;
    let botHasAdmin = resolveChannelAdminFlag(chRes.rows[0], data);
    let title = data.title;
    let username = String(data.username || "").trim().replace(/^@/, "");
    let chatType = "channel";
    let photoUrl = String(data.photoUrl || "");
    let photoUniqueId = data.photoUniqueId ?? null;

    if (BOT_TOKEN && data.chatId) {
      try {
        const snapshot = await fetchTelegramChannelSnapshot(
          data.chatId,
          null,
          photoUrl,
          {
            forceRefresh: true,
            fallbackSubscribers: subscribers,
            fallbackBotHasAdmin: botHasAdmin
          }
        );
        subscribers = snapshot.subscribers;
        title = snapshot.chatInfo?.title || title;
        username = String(snapshot.chatInfo?.username || "").trim().replace(/^@/, "");
        chatType = snapshot.chatInfo?.type || "channel";
        botHasAdmin = snapshot.botHasAdmin;
        photoUrl = snapshot.photoUrl || photoUrl;
        photoUniqueId = snapshot.photoUniqueId ?? photoUniqueId;
      } catch (err) {
        console.warn(
          `[TG Ads /channels/configure snapshot warning] (channel=${data.id}, chatId=${data.chatId}):`,
          err?.message || err
        );
      }
    }

    const effectiveOwner = ownerId || req.uid;
    const nowTs = Date.now();

    if (chatType !== "channel" || !username) {
      await query(
        `UPDATE ${Tables.CHANNELS}
         SET owner_id = $2,
             title = $3,
             username = '',
             photo_url = $4,
             subscribers = $5,
             bot_has_admin = FALSE,
             is_bot_admin = FALSE,
             permissions_verified = FALSE,
             sync_status = 'not_found',
             status = 'rejected',
             rejection_reason = 'private_or_non_public_channel',
             updated_at = $6
         WHERE id = $1`,
        [data.id, effectiveOwner, title, photoUrl, subscribers, nowTs]
      );
      return res.status(400).json({
        error: "يتم قبول القنوات العامة فقط التي تمتلك معرفاً عاماً (@username)",
        platform: "TG Ads"
      });
    }

    if (!botHasAdmin) {
      await query(
        `UPDATE ${Tables.CHANNELS}
         SET owner_id = $2,
             username = $3,
             photo_url = $4,
             photo_unique_id = COALESCE($5, photo_unique_id),
             cpm_price = $6,
             language = $7,
             category = $8,
             subscribers = $9,
             bot_has_admin = FALSE,
             is_bot_admin = FALSE,
             permissions_verified = FALSE,
             sync_status = 'bot_removed',
             status = 'permission_lost',
             updated_at = $10
         WHERE id = $1`,
        [
          data.id,
          effectiveOwner,
          username,
          photoUrl,
          photoUniqueId,
          priceNum,
          language,
          category,
          subscribers,
          nowTs
        ]
      );
      return res.status(400).json({
        error: `يجب إضافة البوت @${BOT_USERNAME} كمسؤول بصلاحية النشر في القناة العامة أولاً`,
        platform: "TG Ads"
      });
    }

    const nextStatus =
      subscribers > CONFIG.AUTO_APPROVE_SUBSCRIBERS ? "approved" : "pending_admin";

    await query(
      `UPDATE ${Tables.CHANNELS}
       SET owner_id = $2,
           title = $3,
           username = $4,
           photo_url = $5,
           photo_unique_id = COALESCE($6, photo_unique_id),
           subscribers = $7,
           cpm_price = $8,
           language = $9,
           category = $10,
           bot_has_admin = TRUE,
           is_bot_admin = TRUE,
           permissions_verified = TRUE,
           sync_status = 'ok',
           last_sync_error = NULL,
           status = $11,
           updated_at = $12
       WHERE id = $1`,
      [
        data.id,
        effectiveOwner,
        title,
        username,
        photoUrl,
        photoUniqueId,
        subscribers,
        priceNum,
        language,
        category,
        nextStatus,
        nowTs
      ]
    );

    const updatedData = {
      ...data,
      ownerId: effectiveOwner,
      ownerTelegramId: effectiveOwner,
      title,
      username,
      photoUrl,
      photoUniqueId,
      subscribers,
      cpmPrice: priceNum,
      language: language || data.language || "en",
      category,
      botHasAdmin: true,
      isBotAdmin: true,
      lastSyncError: null,
      status: nextStatus
    };

    if (nextStatus === "approved") {
      await approveChannel(data.id, updatedData);
    } else {
      await sendSystemNotification(
        req.uid,
        "القناة بانتظار مراجعة إدارة TG Ads",
        `تم استلام طلب قناة "${title}" (${subscribers} مشترك) وهي بانتظار موافقة أو رفض الإدارة.`,
        "channel_pending"
      );
      await notifyAdmins(
        "قناة جديدة بانتظار المراجعة الإدارية في TG Ads",
        `القناة @${username || title} (${subscribers} مشترك) بانتظار قرار الإدارة.`
      );
    }

    invalidateChannelSnapshotCache(data.chatId || data.id, { clearTelegramCooldown: true });
    clearChannelsCache(req.uid);
    res.json({ success: true, platform: "TG Ads", channel: updatedData });
  })
);

router.patch(
  "/channels/:id",
  telegramAuthMiddleware,
  channelOwnerOrAdminMiddleware,
  asyncHandler(async (req, res) => {
    try {
      const result = await updateChannelByOwner(req.params.id, req.body || {}, {
        actorId: req.uid,
        isAdmin: Boolean(req.isAdmin)
      });
      clearChannelsCache(req.channelRecord?.owner_id || req.uid);
      return res.json({
        ok: true,
        channel: result.channel,
        platform: "TG Ads"
      });
    } catch (err) {
      return respondServiceError(res, err, "Failed to update channel");
    }
  })
);

router.delete(
  "/channels/:id",
  telegramAuthMiddleware,
  channelOwnerOrAdminMiddleware,
  asyncHandler(async (req, res) => {
    try {
      const result = await deleteChannelByOwner(req.params.id, {
        actorId: req.uid,
        isAdmin: Boolean(req.isAdmin)
      });
      clearChannelsCache(req.channelRecord?.owner_id || req.uid);
      return res.json({
        ok: true,
        archived: result.archived,
        permanentDeletionAllowed: false,
        channel: result.channel,
        platform: "TG Ads"
      });
    } catch (err) {
      return respondServiceError(res, err, "Failed to archive channel");
    }
  })
);

router.post(
  "/channels/:id/sync",
  telegramAuthMiddleware,
  channelOwnerOrAdminMiddleware,
  asyncHandler(async (req, res) => {
    try {
      const targetKey = req.channelRecord?.chat_id || req.channelRecord?.id || req.params.id;
      invalidateChannelSnapshotCache(targetKey, { clearTelegramCooldown: true });

      const [syncResult, settlementResult] = await Promise.all([
        syncChannelById(req.params.id, {
          actorId: req.uid,
          isAdmin: Boolean(req.isAdmin)
        }),
        runScopedChannelSettlement(req.params.id, {
          budgetMs: CHANNEL_SETTLE_TIMEOUT_MS,
          force: false
        })
      ]);

      invalidateChannelSnapshotCache(
        syncResult?.channel?.chatId || targetKey,
        { clearTelegramCooldown: false }
      );
      clearChannelsCache(req.channelRecord?.owner_id || req.uid);

      let finalChannel = syncResult.channel;
      if (Number(settlementResult?.syncedLogs || 0) > 0) {
        const freshRes = await query(
          `SELECT * FROM ${Tables.CHANNELS} WHERE id = $1 LIMIT 1`,
          [String(req.params.id)]
        );
        if (freshRes.rows.length > 0) {
          const freshMapped = mapChannelRow(freshRes.rows[0]);
          const botHasAdmin = resolveChannelAdminFlag(freshRes.rows[0], freshMapped);
          finalChannel = {
            ...syncResult.channel,
            totalViewsDelivered: freshMapped.totalViewsDelivered ?? syncResult.channel?.totalViewsDelivered,
            totalEarned: freshMapped.totalEarned ?? syncResult.channel?.totalEarned,
            botHasAdmin,
            isBotAdmin: botHasAdmin
          };
        }
      }

      return res.json({
        ok: true,
        valid: syncResult.valid,
        skipped: Boolean(syncResult.skipped),
        settlement: settlementResult,
        channel: finalChannel,
        platform: "TG Ads"
      });
    } catch (err) {
      return respondServiceError(res, err, "Failed to sync channel");
    }
  })
);

router.get(
  "/channels/verified",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const search = String(req.query.search || "").trim().toLowerCase();
    const language = String(req.query.language || "");
    const category = String(req.query.category || "");
    const minPrice = Number(req.query.minPrice || CONFIG.MIN_CPM_PRICE);
    const maxPrice = Number(req.query.maxPrice || CONFIG.MAX_CPM_PRICE);
    const includeUnverifiedAdmin =
      String(req.query.includeUnverifiedAdmin || "").toLowerCase() === "true";
    const forceRefresh = isForceSyncRequested(req);

    const hasFilters = Boolean(
      search ||
        (language && language !== "all" && language !== "ALL") ||
        (category && category !== "all" && category !== "ALL") ||
        Number(req.query.minPrice) > CONFIG.MIN_CPM_PRICE ||
        (req.query.maxPrice !== undefined && Number(req.query.maxPrice) < CONFIG.MAX_CPM_PRICE)
    );

    let verifiedBase = forceRefresh || includeUnverifiedAdmin ? null : getCachedVerifiedChannels();
    if (!verifiedBase) {
      const chRes = await query(
        `SELECT id, username, title, photo_url, photo_unique_id, subscribers,
                subscribers_prev_24h, subscribers_delta_24h, last_synced_at,
                is_bot_admin, sync_status, last_sync_error, cpm_price,
                language, category, status, deleted_at, bot_has_admin, bot_is_admin,
                permissions_verified
         FROM ${Tables.CHANNELS}
         WHERE status = 'approved'
           AND deleted_at IS NULL
         LIMIT $1`,
        [VERIFIED_CHANNELS_QUERY_LIMIT]
      );

      verifiedBase = chRes.rows.map((r) => {
        const c = mapChannelRow(r);
        const botHasAdmin = resolveChannelAdminFlag(r, c);
        return {
          id: c.id,
          username: c.username || "",
          title: c.title,
          photoUrl: String(c.photoUrl || "").trim(),
          photoUniqueId: c.photoUniqueId ?? null,
          subscribers: c.subscribers || 0,
          subscribersPrev24h: c.subscribersPrev24h ?? c.subscribers ?? 0,
          subscribersDelta24h: c.subscribersDelta24h ?? 0,
          lastSyncedAt: c.lastSyncedAt || null,
          syncStatus: c.syncStatus || "ok",
          lastSyncError: c.lastSyncError ?? null,
          cpmPrice: c.cpmPrice || CONFIG.MIN_CPM_PRICE,
          language: c.language || "ar",
          category: c.category || "other",
          status: c.status || "approved",
          deletedAt: c.deletedAt || null,
          botHasAdmin,
          isBotAdmin: botHasAdmin
        };
      });

      if (!includeUnverifiedAdmin && verifiedBase.length > 0) {
        setCachedVerifiedChannels(verifiedBase);
      } else if (!includeUnverifiedAdmin) {
        memoryCache.verifiedChannels = null;
      }
    }

    const list = verifiedBase.filter((c) => {
      if (!includeUnverifiedAdmin && c.botHasAdmin === false) return false;
      if (search && !String(c.title || "").toLowerCase().includes(search)) return false;
      if (language && language !== "all" && language !== "ALL" && c.language !== language)
        return false;
      if (category && category !== "all" && category !== "ALL" && c.category !== category)
        return false;
      if (c.cpmPrice < minPrice || c.cpmPrice > maxPrice) return false;
      return true;
    });

    res.json({
      channels: list,
      platform: "TG Ads",
      ...(includeUnverifiedAdmin ? { diagnostic: true, filtered: hasFilters } : {})
    });
  })
);

export default router;
