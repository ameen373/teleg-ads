// bot/botNotifications.js - TG Ads bilingual notification dispatcher & delivery service
import crypto from "crypto";
import { BOT_TOKEN, ADMIN_IDS, TG_RATE_LIMIT_CONFIG, WEBAPP_URL } from "../config/envConfig.js";
import { query, Tables } from "../config/neonConfig.js";
import { bot, telegramApi } from "./telegramBot.js";
import {
  formatQuickAdCaption,
  buildQuickAdInlineButtons,
  sanitizeCustomCtaLabel
} from "../services/quickAdFormatterService.js";

const NOTIFICATION_BATCH_SIZE = Math.max(
  1,
  Math.min(20, TG_RATE_LIMIT_CONFIG.maxConcurrentRequests || 8)
);
const NOTIFICATION_BATCH_DELAY_MS = TG_RATE_LIMIT_CONFIG.batchDelayMs || 150;
const DELIVERED_DEDUPE_TTL_MS = 30000;
const recentDeliveries = new Map();

export const NOTIFICATION_TYPES = Object.freeze({
  INFO: "info",
  WARNING: "warning",
  ADMIN: "admin",
  REFERRAL: "referral",
  BUDGET_REWARD_CLAIMABLE: "budget_reward_claimable",
  BUDGET_REWARD_CLAIMED: "budget_reward_claimed",
  CHANNEL_TITLE_CHANGED: "channel_title_changed",
  CHANNEL_SUBSCRIBER_DROP: "channel_subscriber_drop",
  CHANNEL_ADMIN_LOST: "channel_admin_lost",
  CHANNEL_ARCHIVED_BLOCKED: "channel_archived_blocked",
  QUICK_AD_CREATED: "quick_ad_created",
  QUICK_AD_PUBLISHED: "quick_ad_published"
});

function generateNotifId() {
  return `ntf_${crypto.randomBytes(6).toString("hex")}`;
}

function normalizeLanguage(rawLang, fallback = "en") {
  const clean = String(rawLang ?? "").trim().toLowerCase();
  if (!clean) return fallback;
  return clean.startsWith("ar") ? "ar" : "en";
}

function formatUsd(val) {
  const num = Number(val);
  return Number.isFinite(num) ? num.toFixed(2) : "0.00";
}

function formatPct(val) {
  const num = Number(val);
  return Number.isFinite(num) ? String(num) : "0";
}

function formatSignedDelta(val) {
  const num = Number(val);
  if (!Number.isFinite(num)) return "0";
  return num > 0 ? `+${num}` : String(num);
}

function escapeHtml(raw) {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function normalizePhotoUrl(rawUrl) {
  const str = String(rawUrl ?? "").trim();
  if (!str) return "";
  try {
    const parsed = new URL(str);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
    return "";
  } catch {
    return "";
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function shouldSkipDuplicateDelivery(targetStr, dedupeKeyPart) {
  const now = Date.now();
  for (const [key, expiresAt] of recentDeliveries.entries()) {
    if (expiresAt <= now) {
      recentDeliveries.delete(key);
    }
  }
  const key = `${targetStr}:${String(dedupeKeyPart ?? "").slice(0, 160)}`;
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

async function resolveUserLanguage(userId, explicitLang = null) {
  if (explicitLang) {
    return normalizeLanguage(explicitLang, "en");
  }
  const uid = String(userId ?? "").trim();
  if (!uid || uid === "ADMIN" || !/^\d+$/.test(uid)) {
    return "en";
  }
  try {
    const res = await query(
      `SELECT language_code FROM ${Tables.USERS} WHERE telegram_user_id = $1 LIMIT 1`,
      [uid]
    );
    return normalizeLanguage(res.rows?.[0]?.language_code, "en");
  } catch {
    return "en";
  }
}

async function deliverTelegramMessage(
  targetStr,
  title,
  message,
  replyMarkup = null,
  linkPreviewOptions = null,
  customDelivery = null
) {
  if (!BOT_TOKEN || !targetStr || targetStr === "ADMIN" || !/^\d+$/.test(targetStr)) {
    return;
  }

  const rawCustomCaptionHtml =
    customDelivery && typeof customDelivery.captionHtml === "string"
      ? customDelivery.captionHtml
      : "";
  const hasCustomCaptionHtml = rawCustomCaptionHtml.trim().length > 0;
  const photoUrl = normalizePhotoUrl(customDelivery?.photoUrl);

  const dedupeKeyPart = hasCustomCaptionHtml
    ? `${photoUrl}|${rawCustomCaptionHtml}`
    : `${title}:${message}`;

  if (shouldSkipDuplicateDelivery(targetStr, dedupeKeyPart)) {
    return;
  }

  const safeTitle = escapeHtml(title);
  const safeMessage = escapeHtml(message);
  const fallbackText = `<b>${safeTitle}</b>\n\n${safeMessage}`;
  const contentText = hasCustomCaptionHtml ? rawCustomCaptionHtml : fallbackText;

  const previewOpts =
    linkPreviewOptions && typeof linkPreviewOptions === "object"
      ? { is_disabled: false, show_above_text: true, ...linkPreviewOptions }
      : { is_disabled: false, show_above_text: true };

  try {
    if (photoUrl) {
      if (typeof telegramApi === "function") {
        await telegramApi("sendPhoto", {
          chat_id: targetStr,
          photo: photoUrl,
          caption: contentText,
          parse_mode: "HTML",
          ...(replyMarkup ? { reply_markup: replyMarkup } : {})
        });
      } else if (bot && typeof bot.sendPhoto === "function") {
        await bot.sendPhoto(targetStr, photoUrl, {
          caption: contentText,
          parse_mode: "HTML",
          ...(replyMarkup ? { reply_markup: replyMarkup } : {})
        });
      }
      return;
    }

    if (typeof telegramApi === "function") {
      await telegramApi("sendMessage", {
        chat_id: targetStr,
        text: contentText,
        parse_mode: "HTML",
        link_preview_options: previewOpts,
        ...(replyMarkup ? { reply_markup: replyMarkup } : {})
      });
    } else if (bot) {
      await bot.sendMessage(targetStr, contentText, {
        parse_mode: "HTML",
        link_preview_options: previewOpts,
        ...(replyMarkup ? { reply_markup: replyMarkup } : {})
      });
    }
  } catch {
    // Ignore direct delivery errors (blocked bot, unstarted chat, or transient API limits)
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
  type,
  extraPayload = null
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
    createdAt: Date.now(),
    ...(extraPayload && typeof extraPayload === "object" ? extraPayload : {})
  };

  await query(
    `INSERT INTO ${Tables.NOTIFICATIONS} (id, user_id, target_telegram_id, title, message, type, read, payload, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, FALSE, $7::jsonb, NOW())`,
    [id, userId, targetTelegramId, title, message, type, JSON.stringify(payload)]
  );
  return id;
}

export async function sendSystemNotification(
  userId,
  title,
  message,
  type = NOTIFICATION_TYPES.INFO,
  options = {}
) {
  if (!userId) return;
  try {
    const targetStr = String(userId).trim();
    if (!targetStr) return;

    await insertNotificationRecord({
      userId: targetStr,
      targetTelegramId: targetStr,
      title,
      message,
      type,
      extraPayload: options?.extraPayload || null
    });

    const replyMarkup = options?.replyMarkup || null;
    const linkPreviewOptions = options?.linkPreviewOptions || null;
    const customDelivery = options?.customDelivery || null;
    scheduleNonBlockingDelivery(() =>
      deliverTelegramMessage(
        targetStr,
        title,
        message,
        replyMarkup,
        linkPreviewOptions,
        customDelivery
      )
    );
  } catch (err) {
    console.error("[TG Ads sendSystemNotification Error]:", err?.message || err);
  }
}

export function buildQuickAdNotificationPreview(details = {}) {
  const lang = normalizeLanguage(details.lang, "en");
  const targetUrl = String(details.targetUrl || details.buttonUrl || WEBAPP_URL || "").trim();
  const ctaKey = String(details.ctaKey || "open_app").trim();
  const customCtaLabel = sanitizeCustomCtaLabel(
    details.customCtaLabel ?? details.custom_cta_label ?? details.ctaLabel ?? ""
  );
  const preview = details.preview || {
    title: details.campaignTitle || details.title || "",
    description: details.description || details.adText || "",
    photoUrl: details.photoUrl || details.imageUrl || ""
  };

  const photoUrl = normalizePhotoUrl(
    details.photoUrl || details.imageUrl || preview?.photoUrl || preview?.imageUrl || ""
  );

  const captionHtml = formatQuickAdCaption({
    targetUrl,
    ctaKey,
    customCtaLabel,
    preview,
    lang
  });
  const buttons = buildQuickAdInlineButtons(
    {
      targetUrl,
      ctaKey,
      customCtaLabel,
      ctaLabel: customCtaLabel
    },
    lang
  );

  const linkPreviewOptions = targetUrl
    ? {
        is_disabled: Boolean(photoUrl),
        url: targetUrl,
        prefer_small_media: false,
        show_above_text: true
      }
    : { is_disabled: Boolean(photoUrl), show_above_text: true };

  return {
    photoUrl,
    captionHtml,
    replyMarkup: buttons.length > 0 ? { inline_keyboard: buttons } : null,
    linkPreviewOptions
  };
}

export async function notifyQuickAdCreated(advertiserId, details = {}) {
  if (!advertiserId) return;
  try {
    const lang = await resolveUserLanguage(advertiserId, details.lang);
    const isAr = lang === "ar";
    const campaignTitle = String(
      details.campaignTitle || details.title || details.campaignId || (isAr ? "إعلان سريع" : "Quick Ad")
    ).trim();
    const budgetFormatted = formatUsd(details.budgetUsd ?? details.budget ?? 0);
    const targetUrl = String(details.targetUrl || details.buttonUrl || "").trim();
    const previewData = buildQuickAdNotificationPreview({ ...details, lang });

    const title = isAr
      ? "تم إنشاء حملة Quick Ad بنجاح"
      : "Quick Ad Campaign Created";
    const message = isAr
      ? `تم تجهيز إعلانك السريع "${campaignTitle}" بميزانية $${budgetFormatted} في TG Ads.\n` +
        `• رابط الوجهة: ${targetUrl || "غير محدد"}\n` +
        `• جاهز للنشر المباشر في القنوات المتوافقة.`
      : `Your Quick Ad "${campaignTitle}" is ready with a $${budgetFormatted} budget in TG Ads.\n` +
        `• Destination URL: ${targetUrl || "Not specified"}\n` +
        `• Ready for delivery in eligible channels.`;

    await sendSystemNotification(
      advertiserId,
      title,
      message,
      NOTIFICATION_TYPES.QUICK_AD_CREATED,
      {
        extraPayload: {
          adFormat: "quick_ad",
          campaignId: details.campaignId || null,
          photoUrl: previewData.photoUrl || null,
          previewCaptionHtml: previewData.captionHtml
        },
        replyMarkup: previewData.replyMarkup,
        linkPreviewOptions: previewData.linkPreviewOptions,
        customDelivery: {
          captionHtml: previewData.captionHtml,
          photoUrl: previewData.photoUrl
        }
      }
    );
  } catch (err) {
    console.error("[TG Ads notifyQuickAdCreated Error]:", err?.message || err);
  }
}

export async function notifyQuickAdPublished(ownerId, details = {}) {
  if (!ownerId) return;
  try {
    const lang = await resolveUserLanguage(ownerId, details.lang);
    const isAr = lang === "ar";
    const campaignTitle = String(
      details.campaignTitle || details.title || details.campaignId || (isAr ? "إعلان سريع" : "Quick Ad")
    ).trim();
    const channelTitle = String(
      details.channelTitle || (isAr ? "القناة" : "Channel")
    ).trim();
    const previewData = buildQuickAdNotificationPreview({ ...details, lang });

    const title = isAr
      ? "تم نشر إعلان Quick Ad في قناتك"
      : "Quick Ad Published to Your Channel";
    const message = isAr
      ? `تم نشر الإعلان السريع "${campaignTitle}" في قناة ${channelTitle} عبر TG Ads.\n` +
        `• تتبع المشاهدات مفعّل تلقائياً.`
      : `The Quick Ad "${campaignTitle}" has been published to ${channelTitle} via TG Ads.\n` +
        `• View tracking is enabled automatically.`;

    await sendSystemNotification(
      ownerId,
      title,
      message,
      NOTIFICATION_TYPES.QUICK_AD_PUBLISHED,
      {
        extraPayload: {
          adFormat: "quick_ad",
          campaignId: details.campaignId || null,
          channelId: details.channelId || null,
          photoUrl: previewData.photoUrl || null,
          previewCaptionHtml: previewData.captionHtml
        },
        replyMarkup: previewData.replyMarkup,
        linkPreviewOptions: previewData.linkPreviewOptions,
        customDelivery: {
          captionHtml: previewData.captionHtml,
          photoUrl: previewData.photoUrl
        }
      }
    );
  } catch (err) {
    console.error("[TG Ads notifyQuickAdPublished Error]:", err?.message || err);
  }
}

export async function notifyBudgetRewardClaimable(advertiserId, details = {}) {
  if (!advertiserId) return;
  try {
    const lang = await resolveUserLanguage(advertiserId, details.lang);
    const isAr = lang === "ar";
    const campaignTitle = String(
      details.campaignTitle || details.title || details.campaignId || (isAr ? "الحملة الإعلانية" : "Campaign")
    ).trim();
    const budgetFormatted = formatUsd(details.budgetUsd ?? details.budget ?? 0);
    const pctFormatted = formatPct(details.rewardPercentage ?? 0);
    const rewardFormatted = formatUsd(details.rewardAmountUsd ?? details.amountUsd ?? 0);

    const title = isAr
      ? "مكافأة استهلاك الميزانية جاهزة للمطالبة"
      : "Budget Spend Reward Ready to Claim";
    const message = isAr
      ? `تم استهلاك ميزانية حملتك "${campaignTitle}" ($${budgetFormatted}) في TG Ads بالكامل.\n` +
        `• نسبة المكافأة: ${pctFormatted}%\n` +
        `• قيمة المكافأة المتاحة: $${rewardFormatted}\n` +
        `يمكنك التوجه إلى المحفظة والضغط على "إضافة المكافأة إلى الرصيد" لإضافتها إلى رصيدك الإعلاني.`
      : `Your campaign "${campaignTitle}" ($${budgetFormatted}) has fully spent its budget in TG Ads.\n` +
        `• Reward rate: ${pctFormatted}%\n` +
        `• Claimable reward: $${rewardFormatted}\n` +
        `Open Wallet and tap "Claim Reward to Balance" to credit your ad balance.`;

    await sendSystemNotification(
      advertiserId,
      title,
      message,
      NOTIFICATION_TYPES.BUDGET_REWARD_CLAIMABLE
    );
  } catch (err) {
    console.error("[TG Ads notifyBudgetRewardClaimable Error]:", err?.message || err);
  }
}

export async function notifyBudgetRewardClaimed(advertiserId, details = {}) {
  if (!advertiserId) return;
  try {
    const lang = await resolveUserLanguage(advertiserId, details.lang);
    const isAr = lang === "ar";
    const campaignTitle = String(
      details.campaignTitle || details.title || details.campaignId || (isAr ? "الحملة الإعلانية" : "Campaign")
    ).trim();
    const pctFormatted = formatPct(details.rewardPercentage ?? 0);
    const rewardFormatted = formatUsd(details.rewardAmountUsd ?? details.amountUsd ?? 0);
    const balanceFormatted = formatUsd(details.newBalanceUsd ?? details.balanceUsd ?? 0);

    const title = isAr
      ? "تمت إضافة مكافأة الميزانية إلى الرصيد"
      : "Budget Reward Credited to Balance";
    const message = isAr
      ? `تم صرف مكافأة استهلاك الميزانية (${pctFormatted}%) للحملة "${campaignTitle}" في TG Ads بقيمة $${rewardFormatted} وإضافتها إلى رصيدك الإعلاني.\n` +
        `• رصيدك الإعلاني الحالي: $${balanceFormatted}`
      : `A ${pctFormatted}% budget spend reward ($${rewardFormatted}) for "${campaignTitle}" has been credited to your TG Ads balance.\n` +
        `• Current ad balance: $${balanceFormatted}`;

    await sendSystemNotification(
      advertiserId,
      title,
      message,
      NOTIFICATION_TYPES.BUDGET_REWARD_CLAIMED
    );
  } catch (err) {
    console.error("[TG Ads notifyBudgetRewardClaimed Error]:", err?.message || err);
  }
}

export async function notifyChannelTitleChanged(ownerId, details = {}) {
  if (!ownerId) return;
  try {
    const lang = await resolveUserLanguage(ownerId, details.lang);
    const isAr = lang === "ar";
    const oldTitle = String(
      details.oldTitle || details.previousTitle || (isAr ? "القناة" : "Channel")
    ).trim();
    const newTitle = String(details.newTitle || details.title || oldTitle).trim();
    const username = String(details.username || "").replace(/^@/, "").trim();
    const handleText = username ? ` (@${username})` : "";

    const title = isAr ? "تحديث اسم القناة في TG Ads" : "Channel Title Updated in TG Ads";
    const message = isAr
      ? `تم رصد تغيير اسم قناتك${handleText} خلال المزامنة الدورية.\n` +
        `• الاسم السابق: ${oldTitle}\n` +
        `• الاسم الجديد: ${newTitle}`
      : `A channel title change was detected${handleText} during periodic sync.\n` +
        `• Previous title: ${oldTitle}\n` +
        `• New title: ${newTitle}`;

    await sendSystemNotification(
      ownerId,
      title,
      message,
      NOTIFICATION_TYPES.CHANNEL_TITLE_CHANGED
    );

    if (details.notifyAdmin !== false) {
      await notifyAdmins(
        "TG Ads Channel Title Changed",
        `Channel${handleText} changed title from "${oldTitle}" to "${newTitle}" (Owner: ${ownerId}).`
      );
    }
  } catch (err) {
    console.error("[TG Ads notifyChannelTitleChanged Error]:", err?.message || err);
  }
}

export async function notifyChannelSubscriberDrop(ownerId, details = {}) {
  if (!ownerId) return;
  try {
    const lang = await resolveUserLanguage(ownerId, details.lang);
    const isAr = lang === "ar";
    const channelTitle = String(
      details.title || details.channelTitle || (isAr ? "القناة" : "Channel")
    ).trim();
    const username = String(details.username || "").replace(/^@/, "").trim();
    const handleText = username ? ` (@${username})` : "";
    const previousSubscribers = Number(details.previousSubscribers ?? 0);
    const currentSubscribers = Number(details.currentSubscribers ?? 0);
    const delta = formatSignedDelta(details.delta ?? currentSubscribers - previousSubscribers);

    const title = isAr
      ? "تنبيه هبوط حاد في مشتركين القناة"
      : "Sharp Subscriber Drop Alert";
    const message = isAr
      ? `رصدت TG Ads هبوطاً ملحوظاً في عدد مشتركين القناة "${channelTitle}"${handleText}.\n` +
        `• العدد السابق: ${previousSubscribers}\n` +
        `• العدد الحالي: ${currentSubscribers}\n` +
        `• التغير: ${delta}`
      : `TG Ads detected a sharp subscriber drop for "${channelTitle}"${handleText}.\n` +
        `• Previous count: ${previousSubscribers}\n` +
        `• Current count: ${currentSubscribers}\n` +
        `• Change: ${delta}`;

    await sendSystemNotification(
      ownerId,
      title,
      message,
      NOTIFICATION_TYPES.CHANNEL_SUBSCRIBER_DROP
    );

    if (details.notifyAdmin !== false) {
      await notifyAdmins(
        "TG Ads Channel Subscriber Drop",
        `Channel "${channelTitle}"${handleText} subscribers dropped from ${previousSubscribers} to ${currentSubscribers} (${delta}).`
      );
    }
  } catch (err) {
    console.error("[TG Ads notifyChannelSubscriberDrop Error]:", err?.message || err);
  }
}

export async function notifyChannelAdminAccessLost(ownerId, details = {}) {
  if (!ownerId) return;
  try {
    const lang = await resolveUserLanguage(ownerId, details.lang);
    const isAr = lang === "ar";
    const channelTitle = String(
      details.title || details.channelTitle || (isAr ? "القناة" : "Channel")
    ).trim();
    const username = String(details.username || "").replace(/^@/, "").trim();
    const handleText = username ? ` (@${username})` : "";
    const pausedCampaigns = Number(details.pausedCampaigns ?? 0);

    const title = isAr
      ? "فقدان صلاحية الأدمن في TG Ads"
      : "Channel Admin Access Lost in TG Ads";
    const message = isAr
      ? `فقد البوت صلاحية الإشراف أو النشر في القناة "${channelTitle}"${handleText}.\n` +
        `• تم إيقاف استقبال الحملات مؤقتاً على هذه القناة لحماية المعلنين.\n` +
        (pausedCampaigns > 0
          ? `• الحملات النشطة الموقوفة مؤقتاً: ${pausedCampaigns}\n`
          : "") +
        `أعد منح صلاحيات الأدمن للبوت لاستئناف التشغيل.`
      : `The bot lost admin or posting permissions in "${channelTitle}"${handleText}.\n` +
        `• New campaign delivery has been paused on this channel.\n` +
        (pausedCampaigns > 0
          ? `• Temporarily paused campaigns: ${pausedCampaigns}\n`
          : "") +
        `Restore bot admin permissions to resume.`;

    await sendSystemNotification(
      ownerId,
      title,
      message,
      NOTIFICATION_TYPES.CHANNEL_ADMIN_LOST
    );

    if (details.notifyAdmin !== false) {
      await notifyAdmins(
        "TG Ads Channel Admin Access Lost",
        `Bot lost admin permissions in "${channelTitle}"${handleText} (Owner: ${ownerId}).`
      );
    }
  } catch (err) {
    console.error("[TG Ads notifyChannelAdminAccessLost Error]:", err?.message || err);
  }
}

export async function notifyChannelArchiveBlocked(ownerId, details = {}) {
  if (!ownerId) return;
  try {
    const lang = await resolveUserLanguage(ownerId, details.lang);
    const isAr = lang === "ar";
    const channelTitle = String(
      details.title || details.channelTitle || (isAr ? "القناة" : "Channel")
    ).trim();
    const activeCampaignsCount = Number(details.activeCampaignsCount ?? 0);
    const pendingEarningsCount = Number(details.pendingEarningsCount ?? 0);

    const title = isAr
      ? "تعذر أرشفة القناة لارتباطها بحملات أو أرباح"
      : "Channel Archive Blocked";
    const message = isAr
      ? `لا يمكن أرشفة القناة "${channelTitle}" في TG Ads حالياً.\n` +
        (activeCampaignsCount > 0
          ? `• الحملات النشطة أو المجدولة المرتبطة: ${activeCampaignsCount}\n`
          : "") +
        (pendingEarningsCount > 0
          ? `• الأرباح المعلّقة قيد التسوية: ${pendingEarningsCount}\n`
          : "") +
        `أكمل أو أوقف الحملات المرتبطة أولاً ثم أعد المحاولة.`
      : `"${channelTitle}" cannot be archived in TG Ads right now.\n` +
        (activeCampaignsCount > 0
          ? `• Active or scheduled campaigns: ${activeCampaignsCount}\n`
          : "") +
        (pendingEarningsCount > 0
          ? `• Pending earnings under settlement: ${pendingEarningsCount}\n`
          : "") +
        `Complete or pause linked campaigns first, then retry.`;

    await sendSystemNotification(
      ownerId,
      title,
      message,
      NOTIFICATION_TYPES.CHANNEL_ARCHIVED_BLOCKED
    );
  } catch (err) {
    console.error("[TG Ads notifyChannelArchiveBlocked Error]:", err?.message || err);
  }
}

export async function notifyAdmins(title, message) {
  try {
    await insertNotificationRecord({
      userId: "ADMIN",
      targetTelegramId: "ADMIN",
      title,
      message,
      type: NOTIFICATION_TYPES.ADMIN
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
