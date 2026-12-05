import express from "express";
import { CONFIG } from "../models.js";
import { BOT_TOKEN, BOT_USERNAME } from "../config/envConfig.js";
import { collections } from "../config/firebaseConfig.js";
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
import { toTimeMs } from "../services/walletService.js";
import {
  isForceSyncRequested,
  triggerPassiveMonitoringIfDue
} from "../jobs/releaseEarningsJob.js";

const router = express.Router();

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

    const [ownerSnap, awaitingSnap, discoveredSnap] = await Promise.all([
      collections.channels.where("ownerId", "==", req.uid).get(),
      collections.channels.where("status", "==", "awaiting_setup").get(),
      collections.channels.where("status", "==", "discovered").get()
    ]);

    const docMap = new Map();
    for (const d of ownerSnap.docs) {
      docMap.set(d.id, d);
    }
    for (const d of [...awaitingSnap.docs, ...discoveredSnap.docs]) {
      const data = d.data() || {};
      const ownerId = String(data.ownerId || data.ownerTelegramId || "").trim();
      if (!ownerId || ownerId === req.uid) {
        docMap.set(d.id, d);
      }
    }

    const botInfo = BOT_TOKEN ? await telegramApi("getMe").catch(() => null) : null;
    const detected = [];

    for (const [docId, docSnap] of docMap.entries()) {
      const data = docSnap.data() || {};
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

          const effectiveOwnerId =
            String(data.ownerId || data.ownerTelegramId || "").trim() || req.uid;

          const updates = {
            ownerId: effectiveOwnerId,
            ownerTelegramId: effectiveOwnerId,
            title,
            username,
            photoUrl,
            subscribers,
            botHasAdmin,
            botIsAdmin: botHasAdmin,
            updatedAt: Date.now()
          };

          if (
            !botHasAdmin &&
            !allowedUnconfiguredStatuses.has(currentStatus) &&
            currentStatus !== "permission_lost"
          ) {
            updates.status = "permission_lost";
          }

          await docSnap.ref.update(updates);
        } catch {
          if (
            !allowedUnconfiguredStatuses.has(currentStatus) &&
            currentStatus !== "permission_lost"
          ) {
            await docSnap.ref
              .update({
                botHasAdmin: false,
                botIsAdmin: false,
                status: "permission_lost",
                updatedAt: Date.now()
              })
              .catch(() => {});
          }
          botHasAdmin = false;
        }
      }

      if (excludedRegisteredStatuses.has(currentStatus)) {
        continue;
      }

      if (!allowedUnconfiguredStatuses.has(currentStatus)) {
        continue;
      }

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
    await triggerPassiveMonitoringIfDue({ force: isForceSyncRequested(req) });
    const snap = await collections.channels.where("ownerId", "==", req.uid).get();
    const channels = snap.docs
      .map((d) => {
        const data = d.data();
        return {
          id: d.id,
          chatId: data.chatId || d.id,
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

        const initialPhotoUrl = await resolveTelegramChatPhotoUrl(chat, "");
        const docId = String(chat.id);
        const docRef = collections.channels.doc(docId);
        const existingSnap = await docRef.get();

        if (!existingSnap.exists) {
          const channelData = createChannelSchema({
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
          await docRef.set(channelData);
        } else {
          const existingData = existingSnap.data() || {};
          const existingOwner = String(
            existingData.ownerId || existingData.ownerTelegramId || ""
          );
          if (existingOwner && existingOwner !== req.uid && !req.isAdmin) {
            return res.status(403).json({ error: "هذه القناة مسجلة لمستخدم آخر" });
          }
          await docRef.update({
            ownerId: req.uid,
            ownerTelegramId: req.uid,
            photoUrl: initialPhotoUrl || existingData.photoUrl || "",
            ...(cpmPrice !== undefined
              ? {
                  cpmPrice: Math.min(
                    CONFIG.MAX_CPM_PRICE,
                    Math.max(CONFIG.MIN_CPM_PRICE, Number(cpmPrice))
                  )
                }
              : {}),
            ...(language ? { language } : {}),
            ...(category ? { category } : {}),
            updatedAt: Date.now()
          });
        }

        const freshSnap = await docRef.get();
        const syncResult = await syncChannelFromTelegram(docId, freshSnap.data());
        if (!syncResult.valid) {
          return res.status(400).json({ error: "القناة غير مؤهلة أو ليست عامة" });
        }

        if (syncResult.channel.status === "pending_admin") {
          await notifyAdmins(
            "قناة بانتظار المراجعة الإدارية في TG Ads",
            `القناة @${syncResult.channel.username} (${syncResult.channel.subscribers} مشترك) بانتظار قرار الإدارة.`
          );
        }

        return res.json({ success: true, id: docId, channel: syncResult.channel });
      } catch (err) {
        return res.status(400).json({ error: err.message });
      }
    }

    const cleanUsername = formattedChatId.startsWith("@")
      ? formattedChatId
      : `@${formattedChatId}`;
    const docRef = await collections.channels.add({
      ownerId: req.uid,
      ownerTelegramId: req.uid,
      username: cleanUsername,
      title: cleanUsername,
      photoUrl: "",
      subscribers: 0,
      cpmPrice: CONFIG.MIN_CPM_PRICE,
      language: "ar",
      category: "other",
      botHasAdmin: false,
      botIsAdmin: false,
      status: "pending_admin",
      createdAt: Date.now(),
      updatedAt: Date.now()
    });

    res.json({ success: true, id: docRef.id });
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

    const channelRef = collections.channels.doc(String(channelId));
    const snap = await channelRef.get();
    if (!snap.exists) {
      return res
        .status(404)
        .json({ error: "القناة غير موجودة؛ تأكد أولاً من إضافة البوت كمسؤول في قناة عامة" });
    }

    const data = snap.data();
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

    if (chatType !== "channel" || !username) {
      await channelRef.update({
        ownerId: ownerId || req.uid,
        ownerTelegramId: ownerId || req.uid,
        title,
        username: "",
        photoUrl,
        subscribers,
        botHasAdmin: false,
        botIsAdmin: false,
        status: "rejected",
        rejectionReason: "private_or_non_public_channel",
        updatedAt: Date.now()
      });
      return res.status(400).json({
        error: "يتم قبول القنوات العامة فقط التي تمتلك معرفاً عاماً (@username)"
      });
    }

    if (!botHasAdmin) {
      await channelRef.update({
        ownerId: ownerId || req.uid,
        ownerTelegramId: ownerId || req.uid,
        username,
        photoUrl,
        cpmPrice: priceNum,
        language,
        category,
        subscribers,
        botHasAdmin: false,
        botIsAdmin: false,
        status: "permission_lost",
        updatedAt: Date.now()
      });
      return res.status(400).json({
        error: `يجب إضافة البوت @${BOT_USERNAME} كمسؤول بصلاحية النشر في القناة العامة أولاً`
      });
    }

    const nextStatus =
      subscribers > CONFIG.AUTO_APPROVE_SUBSCRIBERS ? "approved" : "pending_admin";

    await channelRef.update({
      ownerId: ownerId || req.uid,
      ownerTelegramId: ownerId || req.uid,
      title,
      username,
      photoUrl,
      subscribers,
      cpmPrice: priceNum,
      language,
      category,
      botHasAdmin: true,
      botIsAdmin: true,
      status: nextStatus,
      updatedAt: Date.now()
    });

    const updatedData = {
      ...data,
      ownerId: ownerId || req.uid,
      ownerTelegramId: ownerId || req.uid,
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
      await publishPlatformFreePromo(channelRef, updatedData);
      await sendSystemNotification(
        req.uid,
        "تم قبول القناة تلقائياً في TG Ads",
        `تمت الموافقة التلقائية على قناة "${title}" لأن عدد المشتركين (${subscribers}) أكبر من 1000، وتم نشر إعلان TG Ads المجاني.`,
        "channel_approved"
      );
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

    res.json({ success: true, channel: updatedData });
  })
);

router.patch(
  "/channels/:id",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { cpmPrice, language, category } = req.body || {};
    const ref = collections.channels.doc(id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: "Channel not found" });

    const data = snap.data();
    const ownerId = String(data.ownerId || data.ownerTelegramId || "");
    if (!req.isAdmin && ownerId !== req.uid) {
      return res.status(403).json({ error: "غير مصرح لك بتعديل هذه القناة" });
    }

    const updates = { updatedAt: Date.now() };
    if (cpmPrice !== undefined) {
      updates.cpmPrice = Math.min(
        CONFIG.MAX_CPM_PRICE,
        Math.max(CONFIG.MIN_CPM_PRICE, Number(cpmPrice))
      );
    }
    if (language) updates.language = String(language);
    if (category) updates.category = String(category);

    await ref.update(updates);
    const updated = await ref.get();
    return res.json({ channel: { id: updated.id, ...updated.data() } });
  })
);

// مسار جلب القنوات المعتمدة لقسم الترويج في TG Ads مع ضمان وجود photoUrl لكل قناة
router.get(
  "/channels/verified",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const search = String(req.query.search || "").trim().toLowerCase();
    const language = String(req.query.language || "");
    const category = String(req.query.category || "");
    const minPrice = Number(req.query.minPrice || CONFIG.MIN_CPM_PRICE);
    const maxPrice = Number(req.query.maxPrice || CONFIG.MAX_CPM_PRICE);

    const snap = await collections.channels
      .where("status", "==", "approved")
      .get();

    const list = snap.docs
      .map((d) => {
        const c = d.data();
        const photoUrl = String(c.photoUrl || "").trim();
        return {
          id: d.id,
          username: c.username || "",
          title: c.title,
          photoUrl,
          subscribers: c.subscribers || 0,
          cpmPrice: c.cpmPrice || CONFIG.MIN_CPM_PRICE,
          language: c.language || "ar",
          category: c.category || "other",
          botHasAdmin: Boolean(c.botHasAdmin ?? c.botIsAdmin)
        };
      })
      .filter((c) => {
        if (!c.botHasAdmin) return false;
        if (search && !c.title.toLowerCase().includes(search)) return false;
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

// روابط الملف:
// يستورد من: express و../models.js و../config/envConfig.js و../config/firebaseConfig.js و../middlewares/authMiddleware.js و../bot/telegramBot.js و../bot/botNotifications.js و../services/channelService.js و../services/walletService.js و../jobs/releaseEarningsJob.js.
// يصدّر: router الافتراضي لمسارات القنوات المكتشفة والمملوكة وإعدادها وتعديلها والقنوات المعتمدة.
// يرتبط بـ: server.js تحت البادئة /api.
