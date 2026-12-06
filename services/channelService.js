import { CONFIG, createChannelSchema } from "../models.js";
import { BOT_TOKEN, BOT_USERNAME } from "../config/envConfig.js";
import { collections } from "../config/firebaseConfig.js";
import { telegramApi } from "../bot/telegramBot.js";
import {
  buildOpenButtonMarkup,
  buildPlatformPromoText
} from "./referralService.js";

export function isBotMemberAuthorized(member) {
  if (!member) return false;
  return (
    member.status === "creator" ||
    (member.status === "administrator" && Boolean(member.can_post_messages ?? true))
  );
}

// إرجاع رابط بروكسي API يعمل على Vercel دون الاعتماد على ملفات مؤقتة محلية
export async function resolveTelegramChatPhotoUrl(chatInfo, fallbackUrl = "") {
  const safeFallback = String(fallbackUrl || "").trim();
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

export async function fetchTelegramChannelSnapshot(chatId, botId = null, existingPhotoUrl = "") {
  const resolvedBotId = botId || (await telegramApi("getMe")).id;
  const [member, chatInfo, memberCount] = await Promise.all([
    telegramApi("getChatMember", { chat_id: chatId, user_id: resolvedBotId }),
    telegramApi("getChat", { chat_id: chatId }),
    telegramApi("getChatMemberCount", { chat_id: chatId })
  ]);
  const photoUrl = await resolveTelegramChatPhotoUrl(chatInfo, existingPhotoUrl);
  return {
    chatInfo,
    subscribers: Number(memberCount || 0),
    botHasAdmin: isBotMemberAuthorized(member),
    photoUrl
  };
}

export async function publishPlatformFreePromo(channelRef, channelData) {
  const alreadySent = Boolean(channelData.promoPostSent || channelData.welcomePostSent);
  const hasAdmin = Boolean(channelData.botHasAdmin ?? channelData.botIsAdmin);
  if (!BOT_TOKEN || alreadySent || !hasAdmin) return;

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

    await channelRef.update({
      promoPostSent: true,
      welcomePostSent: true,
      promoMessageId: sentMsg.message_id || null,
      welcomeMessageId: sentMsg.message_id || null,
      updatedAt: Date.now()
    });
  } catch (err) {
    console.error("Error publishing TG Ads promo:", err.message);
  }
}

export async function syncChannelFromTelegram(channelDocId, channelData) {
  const chat = await telegramApi("getChat", { chat_id: channelData.chatId });

  if (chat.type !== "channel" || !chat.username) {
    await collections.channels.doc(channelDocId).update({
      status: "rejected",
      botHasAdmin: false,
      botIsAdmin: false,
      rejectionReason: "private_or_non_public_channel",
      updatedAt: Date.now()
    });
    return { valid: false, reason: "private_or_non_public_channel" };
  }

  const snapshot = await fetchTelegramChannelSnapshot(
    channelData.chatId,
    null,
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

  const updatedFields = {
    title: chat.title || channelData.title,
    username: chat.username,
    photoUrl: photoUrl || channelData.photoUrl || "",
    subscribers,
    botHasAdmin: isAdmin,
    botIsAdmin: isAdmin,
    status: nextStatus,
    updatedAt: Date.now()
  };

  const docRef = collections.channels.doc(channelDocId);
  await docRef.update(updatedFields);

  const merged = { ...channelData, ...updatedFields, id: channelDocId };
  if (
    merged.status === "approved" &&
    merged.botHasAdmin &&
    !merged.promoPostSent &&
    !merged.welcomePostSent
  ) {
    await publishPlatformFreePromo(docRef, merged);
  }

  return { valid: true, channel: merged };
}

export { createChannelSchema, BOT_USERNAME };

// روابط الملف:
// يستورد من: ../models.js و../config/envConfig.js و../config/firebaseConfig.js و../bot/telegramBot.js و./referralService.js.
// يصدّر: isBotMemberAuthorized, resolveTelegramChatPhotoUrl, fetchTelegramChannelSnapshot, publishPlatformFreePromo, syncChannelFromTelegram, createChannelSchema, BOT_USERNAME.
// يرتبط بـ: bot/botCommands.js وjobs/releaseEarningsJob.js وroutes/channelRoutes.js وroutes/adminRoutes.js.
