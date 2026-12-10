import { BOT_TOKEN } from "../config/envConfig.js";

const TELEGRAM_API_TIMEOUT_MS = 15000;

const AD_SEND_METHODS = new Set([
  "sendmessage",
  "sendphoto",
  "sendvideo",
  "sendanimation",
  "senddocument",
  "sendaudio",
  "sendvoice",
  "sendvideonote",
  "copymessage"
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

function isPlainObject(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function isAdSendPayload(methodName, body) {
  const lowerMethod = String(methodName || "").trim().toLowerCase();
  if (!AD_SEND_METHODS.has(lowerMethod)) {
    return false;
  }

  if (typeof FormData !== "undefined" && body instanceof FormData) {
    const adFlag = body.get("is_ad_post") ?? body.get("ad_post") ?? body.get("campaign_ad");
    return adFlag === true || adFlag === "true" || adFlag === "1";
  }

  if (!isPlainObject(body)) {
    return false;
  }

  return Boolean(
    body.is_ad_post === true ||
      body.ad_post === true ||
      body.campaign_ad === true ||
      (body.metadata && typeof body.metadata === "object" && body.metadata.isAdPost === true)
  );
}

function applyAdContentProtection(methodName, body) {
  const lowerMethod = String(methodName || "").trim().toLowerCase();
  if (!AD_SEND_METHODS.has(lowerMethod)) {
    return body;
  }

  if (typeof FormData !== "undefined" && body instanceof FormData) {
    const nextFormData = new FormData();
    for (const [key, value] of body.entries()) {
      if (key === "is_ad_post" || key === "ad_post" || key === "campaign_ad") continue;
      nextFormData.append(key, value);
    }
    if (!nextFormData.has("protect_content")) {
      nextFormData.append("protect_content", "true");
    }
    return nextFormData;
  }

  if (!isPlainObject(body)) {
    return body;
  }

  const {
    is_ad_post: _isAdPost,
    ad_post: _adPost,
    campaign_ad: _campaignAd,
    ...cleanBody
  } = body;

  return {
    ...cleanBody,
    protect_content: cleanBody.protect_content !== undefined ? cleanBody.protect_content : true
  };
}

export async function sendProtectedAdMessage(method, body = {}) {
  const lowerMethod = String(method || "").trim().toLowerCase();
  if (!AD_SEND_METHODS.has(lowerMethod)) {
    throw new Error(`Unsupported ad send method: ${method}`);
  }

  const protectedBody = applyAdContentProtection(method, {
    ...(isPlainObject(body) ? body : {}),
    is_ad_post: true
  });

  return telegramApi(method, protectedBody);
}

export async function restoreOriginalBotAdContent(editedChannelPost, originalSnapshot = {}) {
  const post = isPlainObject(editedChannelPost) ? editedChannelPost : {};
  const snap = isPlainObject(originalSnapshot) ? originalSnapshot : {};
  const chatId = post?.chat?.id ?? snap.chatId;
  const messageId = post?.message_id ?? snap.messageId;

  if (!chatId || !messageId) {
    return { restored: false, reason: "missing_chat_or_message_id" };
  }

  const originalContent = String(
    snap.originalTextOrCaption ??
      snap.originalCaption ??
      snap.originalText ??
      ""
  );

  if (!originalContent) {
    return { restored: false, reason: "missing_original_content" };
  }

  const hasCaption =
    Object.prototype.hasOwnProperty.call(post, "caption") ||
    Boolean(post.photo || post.video || post.animation || post.document) ||
    Boolean(snap.originalCaption && !snap.originalText);

  const apiMethod = hasCaption ? "editMessageCaption" : "editMessageText";
  const payload = hasCaption
    ? {
        chat_id: chatId,
        message_id: messageId,
        caption: originalContent,
        parse_mode: "HTML"
      }
    : {
        chat_id: chatId,
        message_id: messageId,
        text: originalContent,
        parse_mode: "HTML",
        disable_web_page_preview: false
      };

  try {
    const result = await telegramApi(apiMethod, payload);
    return {
      restored: true,
      method: apiMethod,
      result
    };
  } catch (err) {
    return {
      restored: false,
      method: apiMethod,
      error: err?.message || String(err)
    };
  }
}

export async function handleEditedChannelPostUpdate(editedChannelPost, options = {}) {
  const post = isPlainObject(editedChannelPost) ? editedChannelPost : {};
  const chatId = post?.chat?.id ?? options.chatId;
  const messageId = post?.message_id ?? options.messageId;

  if (!chatId || !messageId) {
    return {
      handled: false,
      matchedBotAd: false,
      reason: "missing_chat_or_message_id"
    };
  }

  const campaignService = await import("../services/campaignService.js");
  if (typeof campaignService.isBotSentAdMessage !== "function") {
    return {
      handled: false,
      matchedBotAd: false,
      reason: "isBotSentAdMessage_not_available"
    };
  }

  const matchResult = await campaignService.isBotSentAdMessage(chatId, messageId);
  if (!matchResult?.isBotAd) {
    return {
      handled: false,
      matchedBotAd: false,
      reason: "not_a_bot_sent_ad"
    };
  }

  let violationResult = null;
  if (typeof campaignService.handleEditedChannelPost === "function") {
    violationResult = await campaignService.handleEditedChannelPost(post, {
      ...options,
      chatId,
      messageId,
      matchResult
    });
  }

  const snapshotToRestore =
    violationResult?.originalSnapshot || matchResult?.snapshot || null;

  const restoreResult =
    options.restoreOriginal !== false
      ? await restoreOriginalBotAdContent(post, snapshotToRestore)
      : { restored: false, reason: "restore_disabled" };

  return {
    handled: true,
    matchedBotAd: true,
    violationResult,
    restoreResult
  };
}

function registerEditedChannelPostListener(botInstance) {
  if (!botInstance || typeof botInstance.on !== "function") {
    return;
  }
  if (botInstance.__tgAdsEditedChannelPostBound) {
    return;
  }
  botInstance.__tgAdsEditedChannelPostBound = true;

  botInstance.on("edited_channel_post", (msg) => {
    handleEditedChannelPostUpdate(msg).catch((err) => {
      console.error(
        "[TG-Ads edited_channel_post listener error]:",
        err?.message || err
      );
    });
  });
}

registerEditedChannelPostListener(bot);

export async function telegramApi(method, body = {}) {
  if (!BOT_TOKEN) {
    throw new Error("BOT_TOKEN is not configured");
  }
  if (!method || typeof method !== "string") {
    throw new Error("Telegram API method is required");
  }

  const normalizedMethod = String(method).trim().toLowerCase();
  if (normalizedMethod === "edited_channel_post") {
    return handleEditedChannelPostUpdate(body);
  }

  const finalBody = isAdSendPayload(method, body)
    ? applyAdContentProtection(method, body)
    : body;

  const isFormData = typeof FormData !== "undefined" && finalBody instanceof FormData;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), TELEGRAM_API_TIMEOUT_MS);

  try {
    const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
      method: "POST",
      signal: controller.signal,
      ...(isFormData
        ? { body: finalBody }
        : {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(finalBody ?? {})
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
// يستورد من: ../config/envConfig.js (BOT_TOKEN) وnode-telegram-bot-api (عبر import ديناميكي مع fallback آمن) و../services/campaignService.js (عند معالجة edited_channel_post).
// يصدّر: bot وtelegramApi وsendProtectedAdMessage وrestoreOriginalBotAdContent وhandleEditedChannelPostUpdate.
// يرتبط بـ: bot/botNotifications.js وbot/botCommands.js وservices/channelService.js وservices/campaignService.js وjobs/releaseEarningsJob.js وroutes/adminRoutes.js.
