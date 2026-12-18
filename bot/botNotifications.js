// bot/botNotifications.js
import crypto from "crypto";
import { BOT_TOKEN, ADMIN_IDS, TG_RATE_LIMIT_CONFIG } from "../config/envConfig.js";
import { query, Tables } from "../config/neonConfig.js";
import { bot, telegramApi } from "./telegramBot.js";

const NOTIFICATION_BATCH_SIZE = Math.max(
  1,
  Math.min(20, TG_RATE_LIMIT_CONFIG.maxConcurrentRequests || 8)
);
const NOTIFICATION_BATCH_DELAY_MS = TG_RATE_LIMIT_CONFIG.batchDelayMs || 150;
const DELIVERED_DEDUPE_TTL_MS = 30000;
const recentDeliveries = new Map();

function generateNotifId() {
  return `ntf_${crypto.randomBytes(6).toString("hex")}`;
}

function formatUsd(val) {
  const num = Number(val);
  return Number.isFinite(num) ? num.toFixed(2) : "0.00";
}

function formatPct(val) {
  const num = Number(val);
  return Number.isFinite(num) ? num : 0;
}

function escapeHtml(raw) {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function shouldSkipDuplicateDelivery(targetStr, title, message) {
  const now = Date.now();
  for (const [key, expiresAt] of recentDeliveries.entries()) {
    if (expiresAt <= now) {
      recentDeliveries.delete(key);
    }
  }
  const key = `${targetStr}:${title}:${message.slice(0, 120)}`;
  const existing = recentDeliveries.get(key);
  if (existing && existing > now) {
    return true;
  }
  recentDeliveries.set(key, now + DELIVERED_DEDUPE_TTL_MS);
  if (recentDeliveries.size > 2000) {
    const oldestKey = recentDeliveries.keys().next().value;
    if (oldestKey) recentDeliveries.delete(oldestKey);
  }
  return false;
}

async function deliverTelegramMessage(targetStr, title, message) {
  if (!BOT_TOKEN || !targetStr || targetStr === "ADMIN" || !/^\d+$/.test(targetStr)) {
    return;
  }
  if (shouldSkipDuplicateDelivery(targetStr, title, message)) {
    return;
  }

  const safeTitle = escapeHtml(title);
  const safeMessage = escapeHtml(message);
  const formattedText = `🔔 <b>${safeTitle}</b>\n\n${safeMessage}`;

  try {
    // توحيد التسليم عبر telegramApi لضمان احترام 429 والـ Cooldown والتزامن دون تكرار منطق الانتظار
    if (typeof telegramApi === "function") {
      await telegramApi("sendMessage", {
        chat_id: targetStr,
        text: formattedText,
        parse_mode: "HTML"
      });
    } else if (bot) {
      await bot.sendMessage(targetStr, formattedText, {
        parse_mode: "HTML"
      });
    }
  } catch {
    // تجاهل عند فشل التسليم المباشر أو حظر البوت أو عدم بدء المحادثة
  }
}

function scheduleNonBlockingDelivery(taskFn) {
  queueMicrotask(() => {
    Promise.resolve()
      .then(taskFn)
      .catch((err) => {
        console.error("[TG Ads Notification Delivery Error]:", err?.message || err);
      });
  });
}

async function deliverInBatches(targets, title, message) {
  for (let i = 0; i < targets.length; i += NOTIFICATION_BATCH_SIZE) {
    const chunk = targets.slice(i, i + NOTIFICATION_BATCH_SIZE);
    await Promise.allSettled(
      chunk.map((targetId) => deliverTelegramMessage(targetId, title, message))
    );
    if (i + NOTIFICATION_BATCH_SIZE < targets.length && NOTIFICATION_BATCH_DELAY_MS > 0) {
      await sleep(NOTIFICATION_BATCH_DELAY_MS);
    }
  }
}

async function insertNotificationRecord({
  userId,
  targetTelegramId,
  title,
  message,
  type
}) {
  const id = generateNotifId();
  const payload = {
    id,
    platform: "TG Ads",
    userId,
    targetTelegramId,
    title,
    message,
    type,
    read: false,
    createdAt: Date.now()
  };

  await query(
    `INSERT INTO ${Tables.NOTIFICATIONS} (id, user_id, target_telegram_id, title, message, type, read, payload, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, FALSE, $7::jsonb, NOW())`,
    [id, userId, targetTelegramId, title, message, type, JSON.stringify(payload)]
  );
  return id;
}

export async function sendSystemNotification(userId, title, message, type = "info") {
  if (!userId) return;
  try {
    const targetStr = String(userId).trim();
    if (!targetStr) return;

    await insertNotificationRecord({
      userId: targetStr,
      targetTelegramId: targetStr,
      title,
      message,
      type
    });

    scheduleNonBlockingDelivery(() => deliverTelegramMessage(targetStr, title, message));
  } catch (err) {
    console.error("[TG Ads sendSystemNotification Error]:", err?.message || err);
  }
}

export async function notifyBudgetRewardClaimable(advertiserId, details = {}) {
  if (!advertiserId) return;
  try {
    const campaignTitle = String(
      details.campaignTitle || details.title || details.campaignId || "الحملة الإعلانية"
    ).trim();
    const budgetFormatted = formatUsd(details.budgetUsd ?? details.budget ?? 0);
    const pctFormatted = formatPct(details.rewardPercentage ?? 0);
    const rewardFormatted = formatUsd(details.rewardAmountUsd ?? details.amountUsd ?? 0);

    const title = "مكافأة استهلاك الميزانية جاهزة للمطالبة!";
    const message =
      `تم استهلاك ميزانية حملتك "${campaignTitle}" ($${budgetFormatted}) في TG Ads بالكامل.\n` +
      `• نسبة المكافأة: ${pctFormatted}%\n` +
      `• قيمة المكافأة المتاحة: $${rewardFormatted}\n` +
      `يمكنك الآن التوجه إلى المحفظة والضغط على "إضافة المكافأة إلى الرصيد" لإضافتها إلى رصيدك الإعلاني.`;

    await sendSystemNotification(advertiserId, title, message, "budget_reward_claimable");
  } catch (err) {
    console.error("[TG Ads notifyBudgetRewardClaimable Error]:", err?.message || err);
  }
}

export async function notifyBudgetRewardClaimed(advertiserId, details = {}) {
  if (!advertiserId) return;
  try {
    const campaignTitle = String(
      details.campaignTitle || details.title || details.campaignId || "الحملة الإعلانية"
    ).trim();
    const pctFormatted = formatPct(details.rewardPercentage ?? 0);
    const rewardFormatted = formatUsd(details.rewardAmountUsd ?? details.amountUsd ?? 0);
    const balanceFormatted = formatUsd(details.newBalanceUsd ?? details.balanceUsd ?? 0);

    const title = "تمت إضافة مكافأة الميزانية إلى رصيدك!";
    const message =
      `تم صرف مكافأة استهلاك الميزانية (${pctFormatted}%) للحملة "${campaignTitle}" في TG Ads بقيمة $${rewardFormatted} وإضافتها إلى رصيدك الإعلاني بنجاح.\n` +
      `• رصيدك الإعلاني الحالي: $${balanceFormatted}`;

    await sendSystemNotification(advertiserId, title, message, "budget_reward_claimed");
  } catch (err) {
    console.error("[TG Ads notifyBudgetRewardClaimed Error]:", err?.message || err);
  }
}

export async function notifyAdmins(title, message) {
  try {
    await insertNotificationRecord({
      userId: "ADMIN",
      targetTelegramId: "ADMIN",
      title,
      message,
      type: "admin"
    });

    const adminList =
      ADMIN_IDS instanceof Set
        ? Array.from(ADMIN_IDS)
        : Array.isArray(ADMIN_IDS)
          ? ADMIN_IDS
          : [];

    const uniqueAdminIds = Array.from(
      new Set(
        adminList
          .map((adminId) => String(adminId || "").trim())
          .filter(Boolean)
      )
    );

    if (uniqueAdminIds.length > 0) {
      scheduleNonBlockingDelivery(() =>
        deliverInBatches(uniqueAdminIds, title, message)
      );
    }
  } catch (err) {
    console.error("[TG Ads notifyAdmins Error]:", err?.message || err);
  }
}
