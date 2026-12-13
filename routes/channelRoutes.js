import express from "express";
import { CONFIG, mapChannelRow } from "../models.js";
import { BOT_TOKEN, BOT_USERNAME, VIEW_PRECISION_DECIMALS } from "../config/envConfig.js";
import { query, Tables } from "../config/neonConfig.js";
import { telegramAuthMiddleware } from "../middlewares/authMiddleware.js";
import { telegramApi } from "../bot/telegramBot.js";
import { sendSystemNotification, notifyAdmins } from "../bot/botNotifications.js";
import {
  fetchTelegramChannelSnapshot,
  publishPlatformFreePromo,
  resolveTelegramChatPhotoUrl,
  syncChannelFromTelegram,
  createChannelSchema
} from "../services/channelService.js";
import { toTimeMs, generateId } from "../services/walletService.js";
import {
  isForceSyncRequested,
  triggerPassiveMonitoringIfDue
} from "../jobs/releaseEarningsJob.js";

const router = express.Router();

const USER_CHANNELS_CACHE_TTL_MS = 15 * 1000;
const VERIFIED_CHANNELS_CACHE_TTL_MS = 120 * 1000;
const CHANNEL_PRECISION_DECIMALS =
  Number.isInteger(VIEW_PRECISION_DECIMALS) && VIEW_PRECISION_DECIMALS >= 6
    ? VIEW_PRECISION_DECIMALS
    : 6;

const ALREADY_VERIFIED_STATUSES = new Set([
  "approved",
  "pending_admin",
  "pending_review"
]);

const memoryCache = {
  userChannels: new Map(),
  verifiedChannels: null
};

function roundChannelEarnings(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  const rounded = Number(num.toFixed(CHANNEL_PRECISION_DECIMALS));
  return Object.is(rounded, -0) ? 0 : rounded;
}

function isRefreshRequested(req) {
  const raw = String(
    req?.query?.refresh ??
      req?.query?.periodicSync ??
      req?.query?.autoSync ??
      req?.query?.live ??
      ""
  )
    .trim()
    .toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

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
  return entry.data;
}

function setCachedUserChannels(uid, channels) {
  const cleanUid = String(uid || "").trim();
  if (!cleanUid) return;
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
  return entry.data;
}

function setCachedVerifiedChannels(channels) {
  memoryCache.verifiedChannels = {
    data: channels,
    expiresAt: Date.now() + VERIFIED_CHANNELS_CACHE_TTL_MS
  };
}

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

router.get(
  "/channels/detected",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const allowedUnconfiguredStatuses = new Set(["awaiting_setup", "discovered"]);
    const excludedRegisteredStatuses = new Set([
      "approved",
      "pending_admin",
      "pending_review",
      "rejected"
    ]);

    const candRes = await query(
      `SELECT * FROM ${Tables.CHANNELS}
       WHERE owner_id = $1 OR status IN ('awaiting_setup', 'discovered')`,
      [req.uid]
    );

    const botInfo = BOT_TOKEN ? await telegramApi("getMe").catch(() => null) : null;
    const detected = [];

    for (const row of candRes.rows) {
      const data = mapChannelRow(row);
      const ownerId = String(data.ownerId || data.ownerTelegramId || "").trim();
      if (ownerId && ownerId !== req.uid) continue;

      const docId = data.id;
      const currentStatus = String(data.status || "awaiting_setup").trim();
      const chatId = data.chatId || docId;
      let botHasAdmin = Boolean(data.botHasAdmin ?? data.botIsAdmin);
      let subscribers = Number(data.subscribers || 0);
      let title = data.title || data.username || String(chatId);
      let username = data.username || "";
      let photoUrl = String(data.photoUrl || "");

      if (BOT_TOKEN && botInfo?.id && chatId) {
        try {
          const snapshot = await fetchTelegramChannelSnapshot(chatId, botInfo.id, photoUrl);
          subscribers = snapshot.subscribers;
          title = snapshot.chatInfo.title || title;
          username = snapshot.chatInfo.username || username;
          botHasAdmin = snapshot.botHasAdmin;
          photoUrl = snapshot.photoUrl || photoUrl;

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
                 subscribers = $6,
                 bot_has_admin = $7,
                 permissions_verified = $7,
                 status = $8,
                 updated_at = $9
             WHERE id = $1`,
            [
              docId,
              effectiveOwnerId,
              title,
              username,
              photoUrl,
              subscribers,
              botHasAdmin,
              nextStatus,
              Date.now()
            ]
          );
        } catch {
          if (
            !allowedUnconfiguredStatuses.has(currentStatus) &&
            currentStatus !== "permission_lost"
          ) {
            await query(
              `UPDATE ${Tables.CHANNELS}
               SET bot_has_admin = FALSE,
                   permissions_verified = FALSE,
                   status = 'permission_lost',
                   updated_at = $2
               WHERE id = $1`,
              [docId, Date.now()]
            ).catch(() => {});
          }
          botHasAdmin = false;
        }
      }

      if (excludedRegisteredStatuses.has(currentStatus)) continue;
      if (!allowedUnconfiguredStatuses.has(currentStatus)) continue;

      if (botHasAdmin === true) {
        detected.push({
          id: docId,
          chatId,
          username,
          title,
          photoUrl,
          subscribers,
          cpmPrice: data.cpmPrice || CONFIG.MIN_CPM_PRICE,
          language: data.language || "ar",
          category: data.category || "other",
          status: currentStatus,
          botHasAdmin: true,
          botIsAdmin: true
        });
      }
    }

    res.json({ channels: detected });
  })
);

router.get(
  "/channels",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const forceSync = isForceSyncRequested(req);
    const refreshRequested = isRefreshRequested(req);
    const cacheExpired = !getCachedUserChannels(req.uid);

    if (forceSync || refreshRequested) {
      clearChannelsCache(req.uid);
      await triggerPassiveMonitoringIfDue({ force: true }).catch(() => {});
    } else if (cacheExpired) {
      await triggerPassiveMonitoringIfDue({ force: false }).catch(() => {});
    } else {
      triggerPassiveMonitoringIfDue({ force: false }).catch(() => {});
    }

    if (!forceSync && !refreshRequested) {
      const cachedChannels = getCachedUserChannels(req.uid);
      if (cachedChannels) {
        return res.json({ channels: cachedChannels });
      }
    }

    const chRes = await query(
      `SELECT * FROM ${Tables.CHANNELS} WHERE owner_id = $1`,
      [req.uid]
    );
    const channels = chRes.rows
      .map((r) => {
        const data = mapChannelRow(r);
        const totalViewsDelivered = Number(
          data.totalViewsDelivered ?? data.total_views_delivered ?? 0
        );
        const totalEarned = roundChannelEarnings(
          data.totalEarned ?? data.total_earned ?? 0
        );
        return {
          id: data.id,
          chatId: data.chatId || data.id,
          username: data.username || "",
          title: data.title,
          photoUrl: String(data.photoUrl || ""),
          subscribers: data.subscribers || 0,
          cpmPrice: data.cpmPrice || CONFIG.MIN_CPM_PRICE,
          language: data.language || "ar",
          category: data.category || "other",
          status: data.status,
          botHasAdmin: Boolean(data.botHasAdmin ?? data.botIsAdmin),
          promoPostSent: Boolean(data.promoPostSent ?? data.welcomePostSent),
          totalViewsDelivered: Number.isFinite(totalViewsDelivered) ? totalViewsDelivered : 0,
          totalEarned,
          createdAt: data.createdAt,
          updatedAt: data.updatedAt
        };
      })
      .sort(
        (a, b) =>
          toTimeMs(b.createdAt || b.updatedAt) - toTimeMs(a.createdAt || a.updatedAt)
      );

    setCachedUserChannels(req.uid, channels);
    res.json({ channels });
  })
);

router.post(
  "/channels",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const { username, chatId, cpmPrice, language, category } = req.body || {};
    const targetIdentifier = String(chatId || username || "").trim();
    if (!targetIdentifier) {
      return res.status(400).json({ error: "Channel username or chatId required" });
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
            .json({ error: "يتم قبول القنوات العامة ذات المعرف (@username) فقط" });
        }

        const docId = String(chat.id);
        const existingRes = await query(
          `SELECT * FROM ${Tables.CHANNELS} WHERE id = $1 OR chat_id = $1 LIMIT 1`,
          [docId]
        );

        if (existingRes.rows.length > 0) {
          const existingData = mapChannelRow(existingRes.rows[0]);
          const existingStatus = String(existingData.status || "").trim();

          if (ALREADY_VERIFIED_STATUSES.has(existingStatus)) {
            let isBotCurrentlyAdmin = Boolean(
              existingData.botHasAdmin ?? existingData.botIsAdmin
            );
            try {
              const snapshot = await fetchTelegramChannelSnapshot(
                existingData.chatId || docId,
                null,
                existingData.photoUrl || ""
              );
              isBotCurrentlyAdmin = Boolean(snapshot?.botHasAdmin);
            } catch {}

            if (isBotCurrentlyAdmin) {
              return res.status(409).json({
                error:
                  "هذه القناة مسجلة ومُتحقق منها مسبقاً وال بوت ما زال مسؤولاً فيها؛ لا يمكن إعادة تسجيلها أو إضافتها إلا بعد إزالة البوت من القناة أولاً."
              });
            }
          }
        }

        const initialPhotoUrl = await resolveTelegramChatPhotoUrl(chat, "");

        if (existingRes.rows.length === 0) {
          const channelData = createChannelSchema({
            id: docId,
            chatId: docId,
            username: chat.username,
            title: chat.title,
            photoUrl: initialPhotoUrl,
            ownerId: req.uid,
            ownerTelegramId: req.uid,
            cpmPrice: cpmPrice ?? CONFIG.MIN_CPM_PRICE,
            language: language || "ar",
            category: category || "other"
          });

          await query(
            `INSERT INTO ${Tables.CHANNELS} (
              id, chat_id, username, title, photo_url, subscribers, owner_id,
              cpm_price, language, category, status, onboarding_step,
              bot_has_admin, permissions_verified, discovered_via_event,
              promo_post_sent, promo_message_id, total_views_delivered, total_earned,
              created_at, updated_at
            ) VALUES (
              $1, $2, $3, $4, $5, $6, $7,
              $8, $9, $10, $11, $12,
              $13, $14, $15,
              $16, $17, $18, $19,
              $20, $21
            )`,
            [
              channelData.id,
              channelData.chatId,
              channelData.username,
              channelData.title,
              channelData.photoUrl,
              channelData.subscribers,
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
          const existingOwner = String(existingData.ownerId || "");
          if (existingOwner && existingOwner !== req.uid && !req.isAdmin) {
            return res.status(403).json({ error: "هذه القناة مسجلة لمستخدم آخر" });
          }

          const nextCpm =
            cpmPrice !== undefined
              ? Math.min(
                  CONFIG.MAX_CPM_PRICE,
                  Math.max(CONFIG.MIN_CPM_PRICE, Number(cpmPrice))
                )
              : existingData.cpmPrice;

          await query(
            `UPDATE ${Tables.CHANNELS}
             SET owner_id = $2,
                 photo_url = $3,
                 cpm_price = $4,
                 language = $5,
                 category = $6,
                 updated_at = $7
             WHERE id = $1`,
            [
              docId,
              req.uid,
              initialPhotoUrl || existingData.photoUrl || "",
              nextCpm,
              language || existingData.language || "ar",
              category || existingData.category || "other",
              Date.now()
            ]
          );
        }

        const freshRes = await query(
          `SELECT * FROM ${Tables.CHANNELS} WHERE id = $1 LIMIT 1`,
          [docId]
        );
        const syncResult = await syncChannelFromTelegram(
          docId,
          mapChannelRow(freshRes.rows[0])
        );
        if (!syncResult.valid) {
          return res.status(400).json({ error: "القناة غير مؤهلة أو ليست عامة" });
        }

        if (syncResult.channel.status === "pending_admin") {
          await notifyAdmins(
            "قناة بانتظار المراجعة الإدارية في TG-Ads",
            `القناة @${syncResult.channel.username} (${syncResult.channel.subscribers} مشترك) بانتظار قرار الإدارة.`
          );
        }

        clearChannelsCache(req.uid);
        return res.json({ success: true, id: docId, channel: syncResult.channel });
      } catch (err) {
        return res.status(400).json({ error: err.message });
      }
    }

    const cleanUsername = formattedChatId.startsWith("@")
      ? formattedChatId
      : `@${formattedChatId}`;
    const newId = generateId("ch");
    const nowTs = Date.now();
    await query(
      `INSERT INTO ${Tables.CHANNELS} (
        id, chat_id, username, title, photo_url, subscribers, owner_id,
        cpm_price, language, category, status, bot_has_admin, permissions_verified,
        created_at, updated_at
      ) VALUES ($1, $1, $2, $2, '', 0, $3, $4, 'ar', 'other', 'pending_admin', FALSE, FALSE, $5, $5)`,
      [newId, cleanUsername, req.uid, CONFIG.MIN_CPM_PRICE, nowTs]
    );

    clearChannelsCache(req.uid);
    res.json({ success: true, id: newId });
  })
);

router.post(
  "/channels/configure",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const { channelId, cpmPrice, language, category } = req.body || {};
    const priceNum = Number(cpmPrice);

    if (!channelId) {
      return res.status(400).json({ error: "channelId is required" });
    }
    if (
      Number.isNaN(priceNum) ||
      priceNum < CONFIG.MIN_CPM_PRICE ||
      priceNum > CONFIG.MAX_CPM_PRICE
    ) {
      return res.status(400).json({ error: "السعر يجب أن يكون بين 1$ و 3$" });
    }

    const chRes = await query(
      `SELECT * FROM ${Tables.CHANNELS} WHERE id = $1 LIMIT 1`,
      [String(channelId)]
    );
    if (chRes.rows.length === 0) {
      return res
        .status(404)
        .json({ error: "القناة غير موجودة؛ تأكد أولاً من إضافة البوت كمسؤول في قناة عامة" });
    }

    const data = mapChannelRow(chRes.rows[0]);
    const ownerId = String(data.ownerId || data.ownerTelegramId || "");
    if (ownerId && ownerId !== req.uid && !req.isAdmin) {
      return res.status(403).json({ error: "غير مصرح لك بتعديل هذه القناة" });
    }

    let subscribers = data.subscribers || 0;
    let botHasAdmin = Boolean(data.botHasAdmin ?? data.botIsAdmin);
    let title = data.title;
    let username = String(data.username || "").trim().replace(/^@/, "");
    let chatType = "channel";
    let photoUrl = String(data.photoUrl || "");

    if (BOT_TOKEN && data.chatId) {
      try {
        const snapshot = await fetchTelegramChannelSnapshot(data.chatId, null, photoUrl);
        subscribers = snapshot.subscribers;
        title = snapshot.chatInfo.title || title;
        username = String(snapshot.chatInfo.username || "").trim().replace(/^@/, "");
        chatType = snapshot.chatInfo.type || "channel";
        botHasAdmin = snapshot.botHasAdmin;
        photoUrl = snapshot.photoUrl || photoUrl;
      } catch {}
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
             permissions_verified = FALSE,
             status = 'rejected',
             rejection_reason = 'private_or_non_public_channel',
             updated_at = $6
         WHERE id = $1`,
        [data.id, effectiveOwner, title, photoUrl, subscribers, nowTs]
      );
      return res.status(400).json({
        error: "يتم قبول القنوات العامة فقط التي تمتلك معرفاً عاماً (@username)"
      });
    }

    if (!botHasAdmin) {
      await query(
        `UPDATE ${Tables.CHANNELS}
         SET owner_id = $2,
             username = $3,
             photo_url = $4,
             cpm_price = $5,
             language = $6,
             category = $7,
             subscribers = $8,
             bot_has_admin = FALSE,
             permissions_verified = FALSE,
             status = 'permission_lost',
             updated_at = $9
         WHERE id = $1`,
        [
          data.id,
          effectiveOwner,
          username,
          photoUrl,
          priceNum,
          language,
          category,
          subscribers,
          nowTs
        ]
      );
      return res.status(400).json({
        error: `يجب إضافة البوت @${BOT_USERNAME} كمسؤول بصلاحية النشر في القناة العامة أولاً`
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
           subscribers = $6,
           cpm_price = $7,
           language = $8,
           category = $9,
           bot_has_admin = TRUE,
           permissions_verified = TRUE,
           status = $10,
           updated_at = $11
       WHERE id = $1`,
      [
        data.id,
        effectiveOwner,
        title,
        username,
        photoUrl,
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
      subscribers,
      cpmPrice: priceNum,
      language,
      category,
      botHasAdmin: true,
      status: nextStatus
    };

    if (nextStatus === "approved") {
      await publishPlatformFreePromo(data.id, updatedData);
    } else {
      await sendSystemNotification(
        req.uid,
        "القناة بانتظار مراجعة إدارة TG-Ads",
        `تم استلام طلب قناة "${title}" (${subscribers} مشترك) وهي بانتظار موافقة أو رفض الإدارة.`,
        "channel_pending"
      );
      await notifyAdmins(
        "قناة جديدة بانتظار المراجعة الإدارية في TG-Ads",
        `القناة @${username || title} (${subscribers} مشترك) بانتظار قرار الإدارة.`
      );
    }

    clearChannelsCache(req.uid);
    res.json({ success: true, channel: updatedData });
  })
);

router.patch(
  "/channels/:id",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { cpmPrice, language, category } = req.body || {};
    const chRes = await query(
      `SELECT * FROM ${Tables.CHANNELS} WHERE id = $1 LIMIT 1`,
      [String(id)]
    );
    if (chRes.rows.length === 0) {
      return res.status(404).json({ error: "Channel not found" });
    }

    const data = mapChannelRow(chRes.rows[0]);
    const ownerId = String(data.ownerId || data.ownerTelegramId || "");
    if (!req.isAdmin && ownerId !== req.uid) {
      return res.status(403).json({ error: "غير مصرح لك بتعديل هذه القناة" });
    }

    const nextCpm =
      cpmPrice !== undefined
        ? Math.min(CONFIG.MAX_CPM_PRICE, Math.max(CONFIG.MIN_CPM_PRICE, Number(cpmPrice)))
        : data.cpmPrice;
    const nextLang = language ? String(language) : data.language;
    const nextCat = category ? String(category) : data.category;

    const updRes = await query(
      `UPDATE ${Tables.CHANNELS}
       SET cpm_price = $2,
           language = $3,
           category = $4,
           updated_at = $5
       WHERE id = $1
       RETURNING *`,
      [data.id, nextCpm, nextLang, nextCat, Date.now()]
    );

    clearChannelsCache(req.uid);
    return res.json({ channel: mapChannelRow(updRes.rows[0]) });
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

    let verifiedBase = getCachedVerifiedChannels();
    if (!verifiedBase) {
      const chRes = await query(
        `SELECT * FROM ${Tables.CHANNELS} WHERE status = 'approved'`
      );

      verifiedBase = chRes.rows.map((r) => {
        const c = mapChannelRow(r);
        return {
          id: c.id,
          username: c.username || "",
          title: c.title,
          photoUrl: String(c.photoUrl || "").trim(),
          subscribers: c.subscribers || 0,
          cpmPrice: c.cpmPrice || CONFIG.MIN_CPM_PRICE,
          language: c.language || "ar",
          category: c.category || "other",
          botHasAdmin: Boolean(c.botHasAdmin ?? c.botIsAdmin)
        };
      });

      setCachedVerifiedChannels(verifiedBase);
    }

    const list = verifiedBase.filter((c) => {
      if (!c.botHasAdmin) return false;
      if (search && !String(c.title || "").toLowerCase().includes(search)) return false;
      if (language && language !== "all" && language !== "ALL" && c.language !== language)
        return false;
      if (category && category !== "all" && category !== "ALL" && c.category !== category)
        return false;
      if (c.cpmPrice < minPrice || c.cpmPrice > maxPrice) return false;
      return true;
    });

    res.json({ channels: list });
  })
);

export default router;
