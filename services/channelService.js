import { CONFIG, createChannelSchema, mapChannelRow } from "../models.js";
import { BOT_TOKEN, BOT_USERNAME } from "../config/envConfig.js";
import { query, Tables } from "../config/neonConfig.js";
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

export async function publishPlatformFreePromo(channelIdOrRef, channelData) {
  const channelId =
    typeof channelIdOrRef === "string"
      ? channelIdOrRef
      : String(channelIdOrRef?.id || channelData?.id || "");
  if (!channelId) return;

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

    await query(
      `UPDATE ${Tables.CHANNELS}
       SET promo_post_sent = TRUE,
           promo_message_id = $2,
           updated_at = $3
       WHERE id = $1`,
      [channelId, sentMsg.message_id ? String(sentMsg.message_id) : null, Date.now()]
    );
  } catch (err) {
    console.error("[TG-Ads] Error publishing platform promo:", err.message);
  }
}

export async function syncChannelFromTelegram(channelDocId, channelData) {
  const chat = await telegramApi("getChat", { chat_id: channelData.chatId });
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
}

export { createChannelSchema, BOT_USERNAME };
