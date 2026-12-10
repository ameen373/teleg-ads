import { BOT_TOKEN } from "../config/envConfig.js";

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
// يستورد من: ../config/envConfig.js (BOT_TOKEN) وnode-telegram-bot-api (عبر import ديناميكي مع fallback آمن).
// يصدّر: bot وtelegramApi.
// يرتبط بـ: bot/botNotifications.js وbot/botCommands.js وservices/channelService.js وservices/campaignService.js وjobs/releaseEarningsJob.js وroutes/adminRoutes.js.
