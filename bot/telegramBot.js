import { BOT_TOKEN } from "../config/envConfig.js";
import {
  isBotSentCampaignPost,
  handleEditedChannelPost
} from "../services/campaignService.js";

const TELEGRAM_API_TIMEOUT_MS = 15000;

const CAMPAIGN_POST_METHODS = new Set([
  "sendmessage",
  "sendphoto",
  "sendvideo",
  "sendanimation",
  "senddocument",
  "sendaudio",
  "sendvoice",
  "sendlocation",
  "sendvenue",
  "sendcontact",
  "sendpoll",
  "copymessage",
  "forwardmessage"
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

function isCampaignAdPayload(payload = {}, methodLower = "") {
  if (!payload || typeof payload !== "object") return false;
  if (
    payload._isCampaignAd === true ||
    payload.isCampaignAd === true ||
    payload.campaignId ||
    payload.campaign_id
  ) {
    return true;
  }

  const textVal = String(payload.text || payload.caption || "");
  if (
    textVal.includes("#ad") ||
    textVal.includes("إعلان") ||
    textVal.includes("TG-Ads") ||
    textVal.includes("TGAds") ||
    textVal.includes("via @")
  ) {
    return true;
  }

  if (methodLower === "copymessage" && payload.from_chat_id) {
    return true;
  }

  return false;
}

function applyProtectContentToCampaignPost(method, body = {}) {
  const methodLower = String(method || "").trim().toLowerCase();
  if (!CAMPAIGN_POST_METHODS.has(methodLower)) {
    return body;
  }

  if (typeof FormData !== "undefined" && body instanceof FormData) {
    const isCampaign =
      body.get("_isCampaignAd") === "true" ||
      body.get("isCampaignAd") === "true" ||
      Boolean(body.get("campaignId") || body.get("campaign_id")) ||
      String(body.get("text") || body.get("caption") || "").includes("#ad") ||
      String(body.get("text") || body.get("caption") || "").includes("TG-Ads");

    if (isCampaign && !body.has("protect_content")) {
      body.append("protect_content", "true");
    }
    return body;
  }

  if (!body || typeof body !== "object") {
    return body;
  }

  if (!isCampaignAdPayload(body, methodLower)) {
    return body;
  }

  return {
    ...body,
    protect_content: true
  };
}

export async function restoreOriginalCampaignPost(editedPost, editResult = {}) {
  const orig = editResult?.originalContent;
  if (!orig || !orig.chatId || !orig.messageId) {
    return { restored: false, reason: "missing_original_content" };
  }

  const textToRestore = String(orig.text ?? orig.caption ?? "").trim();
  if (!textToRestore) {
    return { restored: false, reason: "empty_original_text" };
  }

  const chatId = orig.chatId;
  const messageId = Number(orig.messageId) || orig.messageId;
  const hasMedia = Boolean(orig.mediaType && orig.mediaUrl);

  try {
    if (hasMedia) {
      await telegramApi("editMessageCaption", {
        chat_id: chatId,
        message_id: messageId,
        caption: textToRestore,
        parse_mode: "HTML"
      });
    } else {
      await telegramApi("editMessageText", {
        chat_id: chatId,
        message_id: messageId,
        text: textToRestore,
        parse_mode: "HTML",
        disable_web_page_preview: false
      });
    }
    return { restored: true };
  } catch (err) {
    return {
      restored: false,
      reason: err?.message || String(err)
    };
  }
}

export async function onEditedChannelPost(editedPost) {
  if (!editedPost || typeof editedPost !== "object") {
    return { handled: false, matched: false, reason: "invalid_edited_post" };
  }

  const chatId = editedPost?.chat?.id ?? editedPost?.chat_id;
  const messageId = editedPost?.message_id;
  if (!chatId || !messageId) {
    return { handled: false, matched: false, reason: "missing_chat_or_message_id" };
  }

  const matchResult = await isBotSentCampaignPost(chatId, messageId);
  if (!matchResult?.matched) {
    return { handled: false, matched: false, reason: "not_a_bot_campaign_post" };
  }

  const handleResult = await handleEditedChannelPost(editedPost);
  if (handleResult && !handleResult.restored && handleResult.originalContent) {
    const fallbackRestore = await restoreOriginalCampaignPost(editedPost, handleResult);
    return {
      ...handleResult,
      restored: Boolean(fallbackRestore.restored),
      restoreError: fallbackRestore.restored ? null : fallbackRestore.reason || handleResult.restoreError
    };
  }

  return handleResult;
}

if (bot && typeof bot.on === "function") {
  bot.on("edited_channel_post", async (editedPost) => {
    try {
      await onEditedChannelPost(editedPost);
    } catch (err) {
      console.error(
        "[TG-Ads edited_channel_post listener Error]:",
        err?.message || err
      );
    }
  });
}

export async function telegramApi(method, body = {}) {
  if (!BOT_TOKEN) {
    throw new Error("BOT_TOKEN is not configured");
  }
  if (!method || typeof method !== "string") {
    throw new Error("Telegram API method is required");
  }

  const preparedBody = applyProtectContentToCampaignPost(method, body);
  const isFormData = typeof FormData !== "undefined" && preparedBody instanceof FormData;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), TELEGRAM_API_TIMEOUT_MS);

  try {
    const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
      method: "POST",
      signal: controller.signal,
      ...(isFormData
        ? { body: preparedBody }
        : {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(preparedBody ?? {})
          })
    });

    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      throw new Error(`Invalid JSON response from Telegram API on ${method}`);
    }

    if (!res.ok || !data || !data.ok) {
      throw new Error(data?.description || `Telegram API error on ${method}`);
    }
    return data.result;
  } catch (err) {
    if (err?.name === "AbortError") {
      throw new Error(`Telegram API request timed out on ${method}`);
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
}

// روابط الملف:
// يستورد من: ../config/envConfig.js (BOT_TOKEN)، ../services/campaignService.js (isBotSentCampaignPost وhandleEditedChannelPost)، وnode-telegram-bot-api (عبر import ديناميكي مع fallback آمن).
// يصدّر: bot وtelegramApi وonEditedChannelPost وrestoreOriginalCampaignPost.
// يرتبط بـ: bot/botNotifications.js وbot/botCommands.js وservices/channelService.js وservices/campaignService.js وjobs/releaseEarningsJob.js وroutes/adminRoutes.js.
