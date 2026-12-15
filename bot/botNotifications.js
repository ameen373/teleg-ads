import crypto from "crypto";
import { BOT_TOKEN, ADMIN_IDS } from "../config/envConfig.js";
import { query, Tables } from "../config/neonConfig.js";
import { bot, telegramApi } from "./telegramBot.js";

const DEFAULT_INCIDENT_COOLDOWN_MS = 15 * 60 * 1000;
const adminIncidentThrottleMap = new Map();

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

function buildIncidentKey(details = {}) {
  if (typeof details === "string") {
    return details.trim() || "general_incident";
  }
  const explicitKey = String(details.incidentKey || details.key || details.code || "").trim();
  if (explicitKey) return explicitKey;

  const source = String(details.source || details.component || details.scope || "system").trim();
  const state = details.enabled === true || details.active === true
    ? "enabled"
    : details.enabled === false || details.active === false
      ? "disabled"
      : String(details.state || details.status || "incident").trim();
  return `${source}:${state}`;
}

function shouldSuppressIncidentNotification(incidentKey, cooldownMs = DEFAULT_INCIDENT_COOLDOWN_MS) {
  const now = Date.now();
  const safeCooldown = Number.isFinite(Number(cooldownMs)) && Number(cooldownMs) >= 0
    ? Number(cooldownMs)
    : DEFAULT_INCIDENT_COOLDOWN_MS;

  for (const [key, timestamp] of adminIncidentThrottleMap.entries()) {
    if (now - timestamp > Math.max(safeCooldown * 4, 60 * 60 * 1000)) {
      adminIncidentThrottleMap.delete(key);
    }
  }

  const lastSentAt = adminIncidentThrottleMap.get(incidentKey);
  if (typeof lastSentAt === "number" && now - lastSentAt < safeCooldown) {
    return true;
  }

  adminIncidentThrottleMap.set(incidentKey, now);
  return false;
}

async function deliverTelegramMessage(targetStr, title, message) {
  if (!BOT_TOKEN || !targetStr || targetStr === "ADMIN" || !/^\d+$/.test(targetStr)) {
    return;
  }
  const safeTitle = escapeHtml(title);
  const safeMessage = escapeHtml(message);
  const formattedText = `🔔 <b>${safeTitle}</b>\n\n${safeMessage}`;
  try {
    if (bot) {
      await bot.sendMessage(targetStr, formattedText, {
        parse_mode: "HTML"
      });
    } else {
      await telegramApi("sendMessage", {
        chat_id: targetStr,
        text: formattedText,
        parse_mode: "HTML"
      });
    }
  } catch {
    // تجاهل عند فشل التسليم المباشر أو حظر البوت أو عدم بدء المحادثة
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

    await deliverTelegramMessage(targetStr, title, message);
  } catch (err) {
    console.error("[sendSystemNotification Error]:", err?.message || err);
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
      `تم استهلاك ميزانية حملتك "${campaignTitle}" ($${budgetFormatted}) بالكامل.\n` +
      `• نسبة المكافأة: ${pctFormatted}%\n` +
      `• قيمة المكافأة المتاحة: $${rewardFormatted}\n` +
      `يمكنك الآن التوجه إلى المحفظة والضغط على "إضافة المكافأة إلى الرصيد" لإضافتها إلى رصيدك الإعلاني.`;

    await sendSystemNotification(advertiserId, title, message, "budget_reward_claimable");
  } catch (err) {
    console.error("[notifyBudgetRewardClaimable Error]:", err?.message || err);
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
      `تم صرف مكافأة استهلاك الميزانية (${pctFormatted}%) للحملة "${campaignTitle}" بقيمة $${rewardFormatted} وإضافتها إلى رصيدك الإعلاني بنجاح.\n` +
      `• رصيدك الإعلاني الحالي: $${balanceFormatted}`;

    await sendSystemNotification(advertiserId, title, message, "budget_reward_claimed");
  } catch (err) {
    console.error("[notifyBudgetRewardClaimed Error]:", err?.message || err);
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

    const uniqueAdminIds = new Set(
      (Array.isArray(ADMIN_IDS) ? ADMIN_IDS : [])
        .map((adminId) => String(adminId || "").trim())
        .filter(Boolean)
    );

    await Promise.allSettled(
      Array.from(uniqueAdminIds).map((adminId) =>
        deliverTelegramMessage(adminId, title, message)
      )
    );
  } catch (err) {
    console.error("[notifyAdmins Error]:", err?.message || err);
  }
}

export async function notifyAdminIncident(details = {}, options = {}) {
  try {
    const incidentKey = buildIncidentKey(details);
    const cooldownMs = options?.cooldownMs ?? details?.cooldownMs ?? DEFAULT_INCIDENT_COOLDOWN_MS;
    const force = options?.force === true || details?.force === true;

    if (!force && shouldSuppressIncidentNotification(incidentKey, cooldownMs)) {
      return { sent: false, throttled: true, incidentKey };
    }

    const isMaintenanceEnabled =
      details?.maintenanceEnabled === true ||
      details?.enabled === true ||
      String(details?.type || "").toLowerCase() === "maintenance_enabled";

    const title =
      String(details?.title || "").trim() ||
      (isMaintenanceEnabled
        ? "تنبيه: تم تفعيل وضع الصيانة في TG-Ads"
        : "تنبيه: تم رصد عطل في نظام TG-Ads");

    const lines = [];
    const customMessage = String(details?.message || details?.reason || details?.error || "").trim();
    if (customMessage) {
      lines.push(customMessage);
    } else if (isMaintenanceEnabled) {
      lines.push("تم تفعيل وضع الصيانة للتطبيق المصغر TG-Ads. المستخدمون سيشاهدون رسالة الصيانة وسيعود التطبيق للعمل في أقرب وقت ممكن.");
    } else {
      lines.push("تم رصد عطل يتطلب متابعة من فريق الإدارة في منصة TG-Ads.");
    }

    const source = String(details?.source || details?.component || "").trim();
    const statusCode = details?.statusCode ?? details?.status;
    if (source) lines.push(`• المصدر: ${source}`);
    if (statusCode !== undefined && statusCode !== null && String(statusCode).trim() !== "") {
      lines.push(`• رمز الحالة: ${statusCode}`);
    }
    lines.push(`• معرّف البلاغ: ${incidentKey}`);

    await notifyAdmins(title, lines.join("\n"));
    return { sent: true, throttled: false, incidentKey };
  } catch (err) {
    console.error("[notifyAdminIncident Error]:", err?.message || err);
    return { sent: false, throttled: false, error: err?.message || String(err) };
  }
}

export function resetAdminIncidentThrottle(incidentKey = "") {
  if (incidentKey) {
    adminIncidentThrottleMap.delete(String(incidentKey).trim());
    return;
  }
  adminIncidentThrottleMap.clear();
}
