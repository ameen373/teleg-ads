import { CONFIG, createChannelSchema } from "../models.js";
import {
  BOT_TOKEN,
  BOT_USERNAME,
  VIEWS_CHECK_CHAT_ID,
  MEDIA_STORAGE_CHAT_ID,
  sanitizeEnvId
} from "../config/envConfig.js";
import { collections } from "../config/firebaseConfig.js";
import { telegramApi } from "./telegramBot.js";
import { sendSystemNotification } from "./botNotifications.js";
import {
  buildOpenButtonMarkup,
  buildPlatformPromoText,
  normalizeReferralCode
} from "../services/referralService.js";
import { ensureUserDoc } from "../services/walletService.js";
import {
  publishPlatformFreePromo,
  resolveTelegramChatPhotoUrl
} from "../services/channelService.js";
import { triggerPassiveMonitoringIfDue } from "../jobs/releaseEarningsJob.js";

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

export async function handleBotMyChatMemberUpdate(update) {
  try {
    if (!BOT_TOKEN || !update || !update.chat) return;

    const chat = update.chat;
    const actor = update.from;
    const newStatus = update.new_chat_member?.status;

    if (chat.type !== "channel") return;

    const cleanChatId = sanitizeEnvId(chat.id);
    const systemChannelIds = new Set(
      [MEDIA_STORAGE_CHAT_ID, VIEWS_CHECK_CHAT_ID]
        .map((id) => sanitizeEnvId(id))
        .filter(Boolean)
    );
    const isSystemChannel = Boolean(cleanChatId && systemChannelIds.has(cleanChatId));

    const channelDocId = String(chat.id);
    const channelRef = collections.channels.doc(channelDocId);
    let existingSnap = await channelRef.get();

    if (!existingSnap.exists) {
      const querySnap = await collections.channels
        .where("chatId", "==", channelDocId)
        .limit(1)
        .get();
      if (!querySnap.empty) {
        existingSnap = querySnap.docs[0];
      }
    }

    const isAdminNow = newStatus === "administrator" || newStatus === "creator";
    const canPostMessages =
      newStatus === "creator" || Boolean(update.new_chat_member?.can_post_messages);

    if (!chat.username) {
      if (isSystemChannel) {
        return;
      }
      if (isAdminNow && actor?.id) {
        await sendSystemNotification(
          String(actor.id),
          "تم رفض القناة الخاصة في TG Ads",
          `❌ يتم قبول القنوات العامة فقط التي تمتلك معرفاً عاماً (@username) في منصة TG Ads (@${BOT_USERNAME}). يرجى جعل القناة عامة ثم إعادة المحاولة.`,
          "warning"
        );
        try {
          await telegramApi("leaveChat", { chat_id: chat.id });
        } catch {}
      }
      return;
    }

    let chatInfo = chat;
    let subscribersCount = existingSnap.exists ? existingSnap.data().subscribers || 0 : 0;
    try {
      const [fetchedChat, fetchedCount] = await Promise.all([
        telegramApi("getChat", { chat_id: chat.id }),
        telegramApi("getChatMemberCount", { chat_id: chat.id })
      ]);
      chatInfo = fetchedChat || chat;
      const numericCount = Number(fetchedCount);
      if (Number.isFinite(numericCount)) {
        subscribersCount = numericCount;
      }
    } catch {}

    const photoUrl = await resolveTelegramChatPhotoUrl(
      chatInfo,
      existingSnap.exists ? existingSnap.data().photoUrl || "" : ""
    );

    if (!existingSnap.exists) {
      if (!isAdminNow) return;

      const ownerId = actor?.id ? String(actor.id) : "";
      if (ownerId) {
        await ensureUserDoc(ownerId, {
          telegram_user_id: ownerId,
          telegramId: ownerId,
          username: actor.username || "",
          firstName: actor.first_name || "",
          lastName: actor.last_name || "",
          languageCode: actor.language_code || "en"
        });
      }

      const newChannel = createChannelSchema({
        chatId: chat.id,
        username: chat.username,
        title: chatInfo.title || chat.title,
        photoUrl,
        subscribers: subscribersCount,
        ownerId,
        ownerTelegramId: ownerId,
        cpmPrice: CONFIG.MIN_CPM_PRICE,
        language: "ar",
        category: "other"
      });

      newChannel.botHasAdmin = isAdminNow && canPostMessages;
      newChannel.botIsAdmin = newChannel.botHasAdmin;
      newChannel.status = "awaiting_setup";
      await channelRef.set(newChannel);

      if (ownerId) {
        await sendSystemNotification(
          ownerId,
          "تم التعرف على إضافتك لبوت TG Ads",
          `تم رصد إضافتك للبوت @${BOT_USERNAME} كمسؤول في القناة "${newChannel.title}". افتح قسم "قنواتي" في TG Ads لإكمال تحديد السعر (1$ - 3$) واللغة والتصنيف.`,
          "channel_detected"
        );
      }
      return;
    }

    const prev = existingSnap.data();
    const targetRef = existingSnap.ref;
    const existingOwnerId = String(prev.ownerId || prev.ownerTelegramId || "").trim();
    const actorOwnerId = actor?.id ? String(actor.id).trim() : "";
    const ownerId = existingOwnerId || actorOwnerId;

    const updates = {
      ownerId,
      ownerTelegramId: ownerId,
      title: chatInfo.title || prev.title,
      username: chat.username,
      photoUrl: photoUrl || prev.photoUrl || "",
      subscribers: subscribersCount,
      botHasAdmin: isAdminNow && canPostMessages,
      botIsAdmin: isAdminNow && canPostMessages,
      updatedAt: Date.now()
    };

    if (!isAdminNow || !canPostMessages) {
      const wasAlreadyLost = prev.status === "permission_lost";
      if (prev.status !== "awaiting_setup" && prev.status !== "discovered") {
        updates.status = "permission_lost";
      }
      await targetRef.update(updates);
      if (
        ownerId &&
        !wasAlreadyLost &&
        prev.status !== "awaiting_setup" &&
        prev.status !== "discovered"
      ) {
        await sendSystemNotification(
          ownerId,
          "تنبيه صلاحيات البوت في TG Ads",
          `فقد البوت صلاحية النشر أو الإشراف في القناة "${updates.title}". يرجى إعادة منح الصلاحيات لاستمرار استقبال الإعلانات.`,
          "permission_warning"
        );
      }
    } else if (prev.status === "permission_lost") {
      updates.status =
        subscribersCount > CONFIG.AUTO_APPROVE_SUBSCRIBERS ? "approved" : "pending_admin";
      await targetRef.update(updates);
      if (updates.status === "approved" && !prev.promoPostSent) {
        await publishPlatformFreePromo(targetRef, { ...prev, ...updates });
      }
    } else {
      await targetRef.update(updates);
    }
  } catch (err) {
    console.error("[handleBotMyChatMemberUpdate Error]:", err.message);
  }
}

export const setupWebhookHandler = asyncHandler(async (req, res) => {
  const forwardedProto = String(req.headers["x-forwarded-proto"] || "")
    .split(",")[0]
    .trim();
  const protocol = forwardedProto || req.protocol || "https";
  const host = String(req.headers["x-forwarded-host"] || req.get("host") || "").trim();

  if (!host) {
    return res.status(400).json({ error: "Unable to determine host for webhook URL" });
  }

  const webhookUrl = `${protocol}://${host}/api/bot/webhook`;
  const allowedUpdates = [
    "my_chat_member",
    "chat_member",
    "message",
    "inline_query",
    "callback_query"
  ];

  const setResult = await telegramApi("setWebhook", {
    url: webhookUrl,
    allowed_updates: allowedUpdates
  });
  const webhookInfo = await telegramApi("getWebhookInfo");

  return res.status(200).json({
    success: true,
    platform: "TG Ads",
    webhookUrl,
    allowedUpdates,
    setWebhook: setResult,
    webhookInfo
  });
});

export const telegramWebhookHandler = asyncHandler(async (req, res) => {
  const update = req.body || {};

  if (update.my_chat_member) {
    await handleBotMyChatMemberUpdate(update.my_chat_member);
  }

  if (update.inline_query && BOT_TOKEN) {
    const iq = update.inline_query;
    const rawQuery = String(iq.query || "").trim();
    const refCode = rawQuery.startsWith("ref_")
      ? normalizeReferralCode(rawQuery)
      : String(iq.from.id);
    const userLang = iq.from.language_code || "ar";

    await telegramApi("answerInlineQuery", {
      inline_query_id: iq.id,
      cache_time: 5,
      is_personal: true,
      results: [
        {
          type: "article",
          id: `invite_${refCode}`,
          title: userLang.startsWith("en")
            ? "Share TG Ads Invite"
            : "مشاركة دعوة TG Ads",
          description: userLang.startsWith("en")
            ? "Send formatted invite with Open button"
            : "إرسال دعوة منسّقة مع زر Open",
          input_message_content: {
            message_text: buildPlatformPromoText(refCode, userLang),
            parse_mode: "HTML",
            disable_web_page_preview: false
          },
          reply_markup: buildOpenButtonMarkup(refCode)
        }
      ]
    });
  }

  if (update.message?.text && BOT_TOKEN) {
    const msg = update.message;
    const text = msg.text.trim();

    if (text.startsWith("/start") || text.startsWith("/help")) {
      const parts = text.split(/\s+/);
      let referrerId = null;
      if (parts[1] && parts[1].startsWith("ref_")) {
        referrerId = normalizeReferralCode(parts[1]);
      }

      const userId = String(msg.from.id);
      const userRef = collections.users.doc(userId);
      const userSnap = await userRef.get();

      if (!userSnap.exists) {
        let validReferrerId = null;
        if (referrerId && referrerId !== userId) {
          const [pubChannelSnap, refUserSnap] = await Promise.all([
            collections.channels.where("ownerId", "==", referrerId).limit(1).get(),
            collections.users.doc(referrerId).get()
          ]);
          if (!pubChannelSnap.empty || refUserSnap.exists) {
            validReferrerId = referrerId;
          }
        }

        await ensureUserDoc(userId, {
          telegram_user_id: userId,
          telegramId: userId,
          username: msg.from.username || "",
          firstName: msg.from.first_name || "User",
          lastName: msg.from.last_name || "",
          languageCode: msg.from.language_code || "en",
          referredBy: validReferrerId
        });

        if (validReferrerId) {
          await sendSystemNotification(
            validReferrerId,
            "إحالة جديدة عبر رابطك في TG Ads",
            "انضم مستخدم جديد إلى منصة TG Ads عبر رابط الإحالة الخاص بك وستصلك عمولة 10% من أرباحه كناشر عند تحقيق المشاهدات.",
            "referral"
          );
        }
      }

      const isEn = String(msg.from?.language_code || "ar").toLowerCase().startsWith("en");
      const welcomeText = isEn
        ? `Welcome to <b>TG Ads</b> (@${BOT_USERNAME})!\n\nLaunch targeted ad campaigns or monetize your public Telegram channels effortlessly.`
        : `أهلاً بك في منصة <b>TG Ads</b> (@${BOT_USERNAME})!\n\nأطلق حملاتك الإعلانية المستهدفة أو حقق أرباحاً من قنواتك العامة على تيليجرام بكل سهولة.`;

      await telegramApi("sendMessage", {
        chat_id: msg.chat.id,
        text: welcomeText,
        parse_mode: "HTML",
        reply_markup: buildOpenButtonMarkup(userId)
      }).catch(() => {});
    }
  }

  await triggerPassiveMonitoringIfDue();
  res.status(200).json({ ok: true });
});

// روابط الملف:
// يستورد من: ../models.js و../config/envConfig.js و../config/firebaseConfig.js و./telegramBot.js و./botNotifications.js و../services/referralService.js و../services/walletService.js و../services/channelService.js و../jobs/releaseEarningsJob.js.
// يصدّر: handleBotMyChatMemberUpdate, setupWebhookHandler, telegramWebhookHandler.
// يرتبط بـ: server.js لربط مسارات /api/bot/setup-webhook و /api/bot/webhook و /webhook/telegram.
