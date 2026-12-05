import { BOT_TOKEN } from "../config/envConfig.js";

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
  const isFormData = typeof FormData !== "undefined" && body instanceof FormData;
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: "POST",
    ...(isFormData
      ? { body }
      : {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body)
        })
  });
  const data = await res.json();
  if (!data.ok) {
    throw new Error(data.description || `Telegram API error on ${method}`);
  }
  return data.result;
}

// روابط الملف:
// يستورد من: ../config/envConfig.js (BOT_TOKEN) وnode-telegram-bot-api (عبر import ديناميكي مع fallback آمن).
// يصدّر: bot وtelegramApi.
// يرتبط بـ: bot/botNotifications.js وbot/botCommands.js وservices/channelService.js وservices/campaignService.js وjobs/releaseEarningsJob.js وroutes/adminRoutes.js.
