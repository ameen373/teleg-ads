import { BOT_TOKEN, config } from "../config/envConfig.js";

const TELEGRAM_API_TIMEOUT_MS = 15000;

let TelegramBot = null;
try {
  const tgMod = await import("node-telegram-bot-api");
  TelegramBot = tgMod.default || tgMod;
} catch {
  TelegramBot = null;
}

export const bot =
  BOT_TOKEN && TelegramBot ? new TelegramBot(BOT_TOKEN, { polling: false }) : null;

function resolvePlatformBaseUrl(overrideBaseUrl = "") {
  const rawBase =
    String(overrideBaseUrl || "").trim() ||
    String(config?.appUrl || config?.publicUrl || config?.baseUrl || "").trim() ||
    String(process.env.APP_URL || process.env.PUBLIC_URL || process.env.BASE_URL || "").trim();

  if (!rawBase) return "";
  try {
    const parsed = new URL(rawBase);
    return parsed.origin + parsed.pathname.replace(/\/+$/, "");
  } catch {
    return rawBase.replace(/\/+$/, "");
  }
}

export function buildCampaignPreviewLink(campaignOrId, options = {}) {
  const campaignId =
    typeof campaignOrId === "string"
      ? String(campaignOrId || "").trim()
      : String(campaignOrId?.id || campaignOrId?.campaignId || "").trim();

  if (!campaignId) return "";

  const safeId = encodeURIComponent(campaignId);
  const relativePath = `/api/campaigns/${safeId}/preview`;
  const baseUrl = resolvePlatformBaseUrl(options?.baseUrl || "");
  const previewUrl = baseUrl ? `${baseUrl}${relativePath}` : relativePath;

  const publisherId = String(
    options?.publisherId ??
      (typeof campaignOrId === "object"
        ? campaignOrId?.publisherId || campaignOrId?.ownerId || ""
        : "")
  ).trim();

  if (!publisherId) return previewUrl;

  const separator = previewUrl.includes("?") ? "&" : "?";
  return `${previewUrl}${separator}ref=${encodeURIComponent(publisherId)}`;
}

export async function sendCampaignChannelPost(chatId, payload = {}) {
  const campaign = payload?.campaign && typeof payload.campaign === "object"
    ? payload.campaign
    : payload;

  const previewUrl =
    String(payload?.previewUrl || campaign?.previewUrl || "").trim() ||
    buildCampaignPreviewLink(campaign, {
      baseUrl: payload?.baseUrl || "",
      publisherId: payload?.publisherId || ""
    });

  const baseText = String(
    payload?.text ??
      campaign?.formattedText ??
      campaign?.adText ??
      campaign?.postText ??
      campaign?.content ??
      campaign?.title ??
      ""
  ).trim();

  const textWithPreview =
    previewUrl && !baseText.includes(previewUrl)
      ? (baseText ? `${baseText}\n\n${previewUrl}` : previewUrl)
      : baseText || previewUrl;

  const protectContent =
    payload?.protectContent !== undefined
      ? Boolean(payload.protectContent)
      : payload?.protect_content !== undefined
        ? Boolean(payload.protect_content)
        : true;

  const linkPreviewOptions = {
    is_disabled: false,
    prefer_large_media: true,
    show_above_text: true,
    ...(previewUrl ? { url: previewUrl } : {})
  };

  const requestBody = {
    chat_id: chatId,
    text: textWithPreview,
    parse_mode: payload?.parseMode || payload?.parse_mode || "HTML",
    protect_content: protectContent,
    link_preview_options: linkPreviewOptions,
    ...(payload?.replyMarkup || payload?.reply_markup
      ? { reply_markup: payload.replyMarkup || payload.reply_markup }
      : {})
  };

  return telegramApi("sendMessage", requestBody);
}

export async function telegramApi(method, body = {}) {
  if (!BOT_TOKEN) {
    throw new Error("BOT_TOKEN is not configured");
  }
  if (!method || typeof method !== "string") {
    throw new Error("Telegram API method is required");
  }

  const isFormData = typeof FormData !== "undefined" && body instanceof FormData;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), TELEGRAM_API_TIMEOUT_MS);

  try {
    const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
      method: "POST",
      signal: controller.signal,
      ...(isFormData
        ? { body }
        : {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body ?? {})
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
// يستورد من: ../config/envConfig.js (BOT_TOKEN وconfig) وnode-telegram-bot-api (عبر import ديناميكي مع fallback آمن).
// يصدّر: bot وtelegramApi وbuildCampaignPreviewLink وsendCampaignChannelPost.
// يرتبط بـ: bot/botNotifications.js وbot/botCommands.js وservices/channelService.js وservices/campaignService.js وjobs/releaseEarningsJob.js وroutes/adminRoutes.js.
