import path from "path";
import {
  CONFIG,
  TRANSACTION_TYPES,
  TRANSACTION_STATUS,
  roundMoney,
  createEarningHoldRecord,
  createTransactionRecord
} from "../models.js";
import {
  config,
  BOT_TOKEN,
  VIEWS_CHECK_CHAT_ID,
  MEDIA_STORAGE_CHAT_ID,
  VIEWS_SYNC_BATCH_SIZE,
  sanitizeEnvId
} from "../config/envConfig.js";
import { collections, db } from "../config/firebaseConfig.js";
import { mimeTypesByExt } from "../middlewares/errorMiddleware.js";
import { telegramApi } from "../bot/telegramBot.js";
import { sendSystemNotification } from "../bot/botNotifications.js";
import {
  buildReferralLink,
  formatAdvertiserPost
} from "./referralService.js";
import {
  generateId,
  toTimeMs,
  ensureUserDoc
} from "./walletService.js";

export function detectMediaKind(mimeType = "", fileName = "") {
  const cleanMime = String(mimeType || "").trim().toLowerCase();
  const cleanName = String(fileName || "").trim().toLowerCase();
  if (cleanMime.startsWith("video/") || /\.(mp4|mov|webm|mkv|avi|m4v)(\?|$)/i.test(cleanName)) {
    return "video";
  }
  if (cleanMime.startsWith("image/") || /\.(jpg|jpeg|png|gif|webp|bmp)(\?|$)/i.test(cleanName)) {
    return "photo";
  }
  return null;
}

export function resolveDefaultFileName(kind, fileName = "", mimeType = "") {
  const sanitized = String(fileName || "")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .trim();
  if (sanitized) return sanitized;
  if (kind === "video") {
    const ext = mimeType.includes("webm")
      ? "webm"
      : mimeType.includes("quicktime")
        ? "mov"
        : "mp4";
    return `upload_${Date.now()}.${ext}`;
  }
  const ext = mimeType.includes("png")
    ? "png"
    : mimeType.includes("webp")
      ? "webp"
      : mimeType.includes("gif")
        ? "gif"
        : "jpg";
  return `upload_${Date.now()}.${ext}`;
}

export function extractTelegramFilePathFromUrl(mediaUrl) {
  const raw = String(mediaUrl || "").trim();
  if (!raw.startsWith("/api/telegram/file")) return null;
  try {
    const parsed = new URL(raw, "http://localhost");
    const filePath = String(parsed.searchParams.get("path") || "").trim();
    if (
      !filePath ||
      filePath.includes("..") ||
      filePath.includes("\\") ||
      filePath.startsWith("http") ||
      filePath.startsWith("/")
    ) {
      return null;
    }
    return filePath;
  } catch {
    return null;
  }
}

export async function buildTelegramMediaInput(mediaUrl, mediaType = "photo") {
  const safeUrl = String(mediaUrl || "").trim();
  const kind = mediaType === "video" ? "video" : "photo";
  const tgFilePath = extractTelegramFilePathFromUrl(safeUrl);

  if (tgFilePath) {
    if (!BOT_TOKEN) {
      throw new Error("BOT_TOKEN is not configured");
    }
    const tgFileUrl = `https://api.telegram.org/file/bot${BOT_TOKEN}/${tgFilePath}`;
    const tgRes = await fetch(tgFileUrl);
    if (!tgRes.ok) {
      throw new Error(`Failed to fetch media file from Telegram (${tgRes.status})`);
    }
    const ext = path.extname(tgFilePath).toLowerCase();
    const headerMime = tgRes.headers.get("content-type");
    const contentType =
      headerMime && headerMime !== "application/octet-stream"
        ? headerMime
        : mimeTypesByExt[ext] || (kind === "video" ? "video/mp4" : "image/jpeg");
    const arrayBuffer = await tgRes.arrayBuffer();
    const fileName = resolveDefaultFileName(kind, path.basename(tgFilePath), contentType);
    const blob = new Blob([Buffer.from(arrayBuffer)], { type: contentType });
    return {
      isBlob: true,
      blob,
      fileName,
      value: blob
    };
  }

  return {
    isBlob: false,
    blob: null,
    fileName: resolveDefaultFileName(kind, path.basename(safeUrl)),
    value: safeUrl
  };
}

export async function saveBufferToStorage(buffer, filePath, contentType) {
  if (!BOT_TOKEN) {
    throw new Error("BOT_TOKEN غير مضبوط لرفع الملفات عبر تيليجرام");
  }
  if (!MEDIA_STORAGE_CHAT_ID) {
    throw new Error(
      "لم تتوفر دردشة تخزين (MEDIA_STORAGE_CHAT_ID أو VIEWS_CHECK_CHAT_ID أو OWNER_ID) لرفع الملفات عبر تيليجرام"
    );
  }

  const kind = detectMediaKind(contentType, filePath) || "photo";
  const isVideo = kind === "video";
  const safeFileName = resolveDefaultFileName(kind, path.basename(String(filePath || "")), contentType);
  const effectiveContentType =
    contentType || (isVideo ? "video/mp4" : "image/jpeg");

  const formData = new FormData();
  formData.append("chat_id", MEDIA_STORAGE_CHAT_ID);
  const blob = new Blob([buffer], { type: effectiveContentType });
  formData.append(isVideo ? "video" : "photo", blob, safeFileName);

  const sentMessage = await telegramApi(isVideo ? "sendVideo" : "sendPhoto", formData);

  let fileId = "";
  if (isVideo) {
    fileId = sentMessage?.video?.file_id || sentMessage?.document?.file_id || "";
  } else {
    const photos = Array.isArray(sentMessage?.photo) ? sentMessage.photo : [];
    fileId = photos.length > 0 ? photos[photos.length - 1]?.file_id || "" : "";
  }

  if (!fileId) {
    throw new Error("فشل استخراج معرف الملف من استجابة تيليجرام");
  }

  const fileInfo = await telegramApi("getFile", { file_id: fileId });
  if (!fileInfo?.file_path) {
    throw new Error("فشل الحصول على مسار الملف file_path من تيليجرام");
  }

  return {
    mediaUrl: "/api/telegram/file?path=" + encodeURIComponent(fileInfo.file_path),
    mediaType: isVideo ? "video" : "photo",
    filePath: fileInfo.file_path
  };
}

export async function syncCampaignPublishedStats(campaignId) {
  const safeCampaignId = String(campaignId || "").trim();
  if (!safeCampaignId) return 0;

  const logsSnap = await collections.postLogs
    .where("campaignId", "==", safeCampaignId)
    .get();

  const publishedCount = logsSnap.docs.filter(
    (d) => String(d.data()?.status || "").toLowerCase() === "published"
  ).length;

  await collections.campaigns.doc(safeCampaignId).update({
    "stats.channelsPublished": publishedCount
  });

  return publishedCount;
}

export async function removeCampaignPostsFromChannels(campaignId, mode = "paused", deleteLogs = false) {
  const safeCampaignId = String(campaignId || "").trim();
  if (!safeCampaignId) return { removedCount: 0, deletedLogsCount: 0 };

  const logsSnap = await collections.postLogs
    .where("campaignId", "==", safeCampaignId)
    .get();

  let removedCount = 0;
  let deletedLogsCount = 0;

  for (const logDoc of logsSnap.docs) {
    const log = logDoc.data() || {};
    const chatId = log.chatId;
    const messageId = log.messageId;

    if (BOT_TOKEN && chatId && messageId) {
      try {
        await telegramApi("deleteMessage", {
          chat_id: chatId,
          message_id: messageId
        });
      } catch (err) {
        console.error(
          `[removeCampaignPostsFromChannels deleteMessage Error] (${safeCampaignId} / ${chatId}):`,
          err.message
        );
      }
    }

    if (messageId) {
      removedCount += 1;
    }

    if (deleteLogs) {
      await logDoc.ref.delete();
      deletedLogsCount += 1;
    } else {
      const accumulatedViews = Number(
        log.countedViews ?? log.trackedViews ?? log.previousRunViews ?? 0
      );

      await logDoc.ref.update({
        previousRunViews: accumulatedViews,
        countedViews: accumulatedViews,
        trackedViews: accumulatedViews,
        messageId: null,
        status: mode,
        removedAt: Date.now(),
        updatedAt: Date.now()
      });
    }
  }

  return { removedCount, deletedLogsCount };
}

export async function publishCampaignToChannel(campaignDoc, channelDoc) {
  if (!BOT_TOKEN) return { ok: false, reason: "bot_not_configured" };

  const campaign = campaignDoc.data();
  const channel = channelDoc.data();

  const statusLower = String(campaign.status || "").toLowerCase();
  if (statusLower !== "active") {
    return { ok: false, reason: "campaign_not_active" };
  }

  const hasAdmin = Boolean(channel.botHasAdmin ?? channel.botIsAdmin);
  if (!hasAdmin || channel.status !== "approved") {
    return { ok: false, reason: "channel_not_eligible" };
  }

  const remaining = Number(
    campaign.remainingBudgetUsd ??
      campaign.remainingBudget ??
      Number(campaign.budget || 0) - Number(campaign.spentAmount || 0)
  );
  if (remaining < Number(channel.cpmPrice || CONFIG.MIN_CPM_PRICE)) {
    return { ok: false, reason: "insufficient_budget" };
  }

  const logId = `${campaignDoc.id}_${channelDoc.id}`;
  const logRef = collections.postLogs.doc(logId);
  const existingLog = await logRef.get();

  let preservedPreviousViews = 0;
  let preservedSettledAmount = 0;
  let preservedUnbilledCostUsd = 0;
  let isRepublish = false;

  if (existingLog.exists) {
    const existingData = existingLog.data() || {};
    if (String(existingData.status || "").toLowerCase() === "published" && existingData.messageId) {
      return { ok: false, reason: "already_published" };
    }
    isRepublish = true;
    preservedPreviousViews = Number(
      existingData.previousRunViews ??
        existingData.countedViews ??
        existingData.trackedViews ??
        0
    );
    preservedSettledAmount = roundMoney(Number(existingData.settledAmount || 0));
    preservedUnbilledCostUsd = Number(existingData.unbilledCostUsd || 0);
  } else {
    const duplicateQuery = await collections.postLogs
      .where("campaignId", "==", campaignDoc.id)
      .where("channelId", "==", channelDoc.id)
      .limit(1)
      .get();
    if (!duplicateQuery.empty) {
      const dupData = duplicateQuery.docs[0].data() || {};
      if (String(dupData.status || "").toLowerCase() === "published" && dupData.messageId) {
        return { ok: false, reason: "already_published" };
      }
      isRepublish = true;
      preservedPreviousViews = Number(
        dupData.previousRunViews ?? dupData.countedViews ?? dupData.trackedViews ?? 0
      );
      preservedSettledAmount = roundMoney(Number(dupData.settledAmount || 0));
      preservedUnbilledCostUsd = Number(dupData.unbilledCostUsd || 0);
    }
  }

  const publisherId = String(channel.ownerId || channel.ownerTelegramId || "");
  const advertiserId = String(campaign.advertiserId || campaign.advertiserTelegramId || "");
  const formattedText = formatAdvertiserPost(campaign, publisherId);
  const replyMarkup = campaign.buttonText
    ? {
        inline_keyboard: [
          [
            {
              text: campaign.buttonText,
              url: campaign.buttonUrl || buildReferralLink(publisherId)
            }
          ]
        ]
      }
    : undefined;

  let sentMessage;
  if (campaign.mediaType === "photo" && campaign.mediaUrl) {
    const mediaInput = await buildTelegramMediaInput(campaign.mediaUrl, "photo");
    if (mediaInput.isBlob) {
      const formData = new FormData();
      formData.append("chat_id", String(channel.chatId));
      formData.append("photo", mediaInput.blob, mediaInput.fileName);
      formData.append("caption", formattedText);
      formData.append("parse_mode", "HTML");
      if (replyMarkup) {
        formData.append("reply_markup", JSON.stringify(replyMarkup));
      }
      sentMessage = await telegramApi("sendPhoto", formData);
    } else {
      sentMessage = await telegramApi("sendPhoto", {
        chat_id: channel.chatId,
        photo: mediaInput.value,
        caption: formattedText,
        parse_mode: "HTML",
        ...(replyMarkup ? { reply_markup: replyMarkup } : {})
      });
    }
  } else if (campaign.mediaType === "video" && campaign.mediaUrl) {
    const mediaInput = await buildTelegramMediaInput(campaign.mediaUrl, "video");
    if (mediaInput.isBlob) {
      const formData = new FormData();
      formData.append("chat_id", String(channel.chatId));
      formData.append("video", mediaInput.blob, mediaInput.fileName);
      formData.append("caption", formattedText);
      formData.append("parse_mode", "HTML");
      if (replyMarkup) {
        formData.append("reply_markup", JSON.stringify(replyMarkup));
      }
      sentMessage = await telegramApi("sendVideo", formData);
    } else {
      sentMessage = await telegramApi("sendVideo", {
        chat_id: channel.chatId,
        video: mediaInput.value,
        caption: formattedText,
        parse_mode: "HTML",
        ...(replyMarkup ? { reply_markup: replyMarkup } : {})
      });
    }
  } else {
    sentMessage = await telegramApi("sendMessage", {
      chat_id: channel.chatId,
      text: formattedText,
      parse_mode: "HTML",
      disable_web_page_preview: false,
      ...(replyMarkup ? { reply_markup: replyMarkup } : {})
    });
  }

  await logRef.set(
    {
      id: logId,
      campaignId: campaignDoc.id,
      channelId: channelDoc.id,
      chatId: channel.chatId,
      advertiserId,
      advertiserTelegramId: advertiserId,
      publisherId,
      publisherTelegramId: publisherId,
      messageId: sentMessage.message_id,
      cpmPrice: Number(channel.cpmPrice || CONFIG.MIN_CPM_PRICE),
      previousRunViews: preservedPreviousViews,
      countedViews: preservedPreviousViews,
      trackedViews: preservedPreviousViews,
      settledAmount: preservedSettledAmount,
      unbilledCostUsd: preservedUnbilledCostUsd,
      deletedFromChannel: false,
      status: "published",
      publishedAt: Date.now(),
      lastCheckedAt: Date.now(),
      lastViewSyncAt: Date.now(),
      updatedAt: Date.now()
    },
    { merge: true }
  );

  await syncCampaignPublishedStats(campaignDoc.id);
  await campaignDoc.ref.update({
    updatedAt: Date.now()
  });

  if (publisherId) {
    await sendSystemNotification(
      publisherId,
      isRepublish ? "إعادة نشر إعلان في قناتك عبر TG Ads" : "نشر إعلان جديد في قناتك عبر TG Ads",
      `تم نشر الحملة "${campaign.title}" في قناة ${channel.title} مع حماية المحتوى وربط الإحالة.`,
      "campaign"
    );
  }

  return { ok: true, messageId: sentMessage.message_id };
}

function normalizeChannelIdentifier(rawVal) {
  return String(rawVal || "")
    .trim()
    .replace(/^@/, "")
    .toLowerCase();
}

function matchesSpecificChannel(specificIds, chDoc, ch) {
  if (!Array.isArray(specificIds) || specificIds.length === 0) return false;
  const candidateIdentifiers = new Set(
    [chDoc.id, ch?.id, ch?.chatId, ch?.username]
      .map(normalizeChannelIdentifier)
      .filter(Boolean)
  );
  return specificIds.some((id) => candidateIdentifiers.has(normalizeChannelIdentifier(id)));
}

export async function dispatchCampaign(campaignDoc) {
  const campaign = campaignDoc.data();
  const budgetUsd = roundMoney(
    campaign.budgetUsd ?? campaign.totalBudget ?? campaign.budget ?? 0
  );
  const t = campaign.targeting || {};

  const approvedSnap = await collections.channels
    .where("status", "==", "approved")
    .get();

  let eligibleChannelsCount = 0;
  let publishedChannelsCount = 0;

  const specificIds = Array.isArray(t.specificChannelIds)
    ? t.specificChannelIds
    : Array.isArray(campaign.selectedChannelIds)
      ? campaign.selectedChannelIds
      : [];

  for (const chDoc of approvedSnap.docs) {
    const ch = chDoc.data();
    const hasAdmin = Boolean(ch.botHasAdmin ?? ch.botIsAdmin);
    if (!hasAdmin) continue;

    const matchesSpecific = matchesSpecificChannel(specificIds, chDoc, ch);
    const matchesOpen =
      Boolean(t.openTargeting || campaign.openTargeting) &&
      budgetUsd > CONFIG.OPEN_TARGETING_MIN_BUDGET;

    const minPrice = Number(t.minPrice ?? campaign.targetPriceMin ?? CONFIG.MIN_CPM_PRICE);
    const maxPrice = Number(t.maxPrice ?? campaign.targetPriceMax ?? CONFIG.MAX_CPM_PRICE);
    const langs = Array.isArray(t.languages)
      ? t.languages
      : campaign.targetLanguage && campaign.targetLanguage !== "ALL" && campaign.targetLanguage !== "all"
        ? [campaign.targetLanguage]
        : [];
    const cats = Array.isArray(t.categories)
      ? t.categories
      : campaign.targetCategory && campaign.targetCategory !== "ALL" && campaign.targetCategory !== "all"
        ? [campaign.targetCategory]
        : [];

    const matchesCriteria =
      specificIds.length === 0 &&
      Number(ch.cpmPrice) >= minPrice &&
      Number(ch.cpmPrice) <= maxPrice &&
      (!langs.length || langs.includes(ch.language)) &&
      (!cats.length || cats.includes(ch.category));

    if (matchesSpecific || matchesOpen || matchesCriteria) {
      eligibleChannelsCount += 1;
      try {
        const publishResult = await publishCampaignToChannel(campaignDoc, chDoc);
        if (publishResult?.ok) {
          publishedChannelsCount += 1;
        }
      } catch (err) {
        console.error(
          `[dispatchCampaign publish error] (campaign=${campaignDoc.id}, channel=${chDoc.id}):`,
          err?.message || err
        );
      }
    }
  }

  return {
    eligibleChannelsCount,
    publishedChannelsCount
  };
}

function isTelegramMessageMissingError(errorMessage) {
  const msg = String(errorMessage || "").toLowerCase();
  return (
    msg.includes("message to forward not found") ||
    msg.includes("message_id_invalid") ||
    msg.includes("message not found") ||
    msg.includes("message identifier is not specified")
  );
}

export async function fetchForwardedMessageViews(channelChatId, messageId, logId = "") {
  const checkChatId = sanitizeEnvId(VIEWS_CHECK_CHAT_ID);

  if (!checkChatId) {
    console.warn(
      `[syncViewsAndSettle views skipped] (log=${logId}, from=${channelChatId}, msg=${messageId}): VIEWS_CHECK_CHAT_ID is not configured.`
    );
    return { views: null, deletedFromChannel: false };
  }

  let forwarded = null;
  try {
    forwarded = await telegramApi("forwardMessage", {
      chat_id: checkChatId,
      from_chat_id: channelChatId,
      message_id: messageId,
      disable_notification: true
    });

    if (typeof forwarded?.views === "number" && Number.isFinite(forwarded.views)) {
      return { views: Math.max(0, Number(forwarded.views)), deletedFromChannel: false };
    }
    return { views: null, deletedFromChannel: false };
  } catch (err) {
    const errMsg = err?.message || String(err);
    console.warn(
      `[syncViewsAndSettle forwardMessage error] (log=${logId}, checkChat=${checkChatId}, from=${channelChatId}, msg=${messageId}):`,
      errMsg
    );
    if (isTelegramMessageMissingError(errMsg)) {
      return { views: null, deletedFromChannel: true };
    }
    return { views: null, deletedFromChannel: false };
  } finally {
    if (forwarded?.message_id) {
      await telegramApi("deleteMessage", {
        chat_id: checkChatId,
        message_id: forwarded.message_id
      }).catch(() => {});
    }
  }
}

export async function syncViewsAndSettle() {
  if (!BOT_TOKEN || !sanitizeEnvId(VIEWS_CHECK_CHAT_ID)) return { syncedLogs: 0 };

  const batchSize = Math.max(1, Number(VIEWS_SYNC_BATCH_SIZE) || 20);
  const fetchLimit = Math.max(batchSize * 3, 50);

  let logsSnap;
  try {
    logsSnap = await collections.postLogs
      .where("status", "==", "published")
      .orderBy("lastCheckedAt", "asc")
      .limit(fetchLimit)
      .get();
  } catch {
    logsSnap = await collections.postLogs
      .where("status", "==", "published")
      .limit(fetchLimit)
      .get();
  }

  if (logsSnap.empty) {
    return { syncedLogs: 0 };
  }

  let syncedLogs = 0;
  const exhaustedCampaignIds = new Set();
  const campaignCache = new Map();
  const channelCache = new Map();

  const eligibleLogs = logsSnap.docs
    .map((docSnap) => ({ docSnap, data: docSnap.data() || {} }))
    .filter(({ data }) => {
      const statusLower = String(data.status || "").toLowerCase();
      if (statusLower !== "published") return false;
      if (!data.messageId) return false;
      if (data.deletedFromChannel === true) return false;
      return true;
    })
    .sort((a, b) => {
      const aChecked = toTimeMs(a.data.lastCheckedAt ?? a.data.lastViewSyncAt ?? 0);
      const bChecked = toTimeMs(b.data.lastCheckedAt ?? b.data.lastViewSyncAt ?? 0);
      return aChecked - bChecked;
    })
    .slice(0, batchSize);

  if (eligibleLogs.length === 0) {
    return { syncedLogs: 0 };
  }

  for (const { docSnap: logDoc, data: log } of eligibleLogs) {
    const checkTimestamp = Date.now();
    const campaignId = String(log.campaignId || "").trim();
    const channelId = String(log.channelId || "").trim();

    if (!campaignId || !channelId) {
      await logDoc.ref
        .update({
          lastCheckedAt: checkTimestamp,
          updatedAt: checkTimestamp
        })
        .catch(() => {});
      continue;
    }

    const campaignRef = collections.campaigns.doc(campaignId);
    const channelRef = collections.channels.doc(channelId);

    const [campaignSnap, channelSnap] = await Promise.all([
      campaignCache.has(campaignId)
        ? Promise.resolve(campaignCache.get(campaignId))
        : campaignRef.get().then((snap) => {
            campaignCache.set(campaignId, snap);
            return snap;
          }),
      channelCache.has(channelId)
        ? Promise.resolve(channelCache.get(channelId))
        : channelRef.get().then((snap) => {
            channelCache.set(channelId, snap);
            return snap;
          })
    ]);

    if (!campaignSnap.exists || !channelSnap.exists) {
      await logDoc.ref
        .update({
          lastCheckedAt: checkTimestamp,
          updatedAt: checkTimestamp
        })
        .catch(() => {});
      continue;
    }

    const campaign = campaignSnap.data();
    const channel = channelSnap.data();

    const isCampaignActive = String(campaign.status || "").toLowerCase() === "active";
    const campaignRemaining = Number(
      campaign.remainingBudgetUsd ?? campaign.remainingBudget ?? 0
    );
    if (!isCampaignActive || campaignRemaining <= 0) {
      await logDoc.ref
        .update({
          lastCheckedAt: checkTimestamp,
          updatedAt: checkTimestamp
        })
        .catch(() => {});
      continue;
    }

    const previousRunViews = Number(log.previousRunViews || 0);
    const previousRecordedViews = Number(log.countedViews ?? log.trackedViews ?? previousRunViews);
    let currentViews = previousRecordedViews;

    const { views: forwardedViews, deletedFromChannel } = await fetchForwardedMessageViews(
      channel.chatId,
      log.messageId,
      logDoc.id
    );

    if (deletedFromChannel) {
      await logDoc.ref
        .update({
          deletedFromChannel: true,
          status: "deleted_by_publisher",
          lastCheckedAt: checkTimestamp,
          updatedAt: checkTimestamp
        })
        .catch(() => {});
      if (campaignId) {
        await syncCampaignPublishedStats(campaignId).catch(() => {});
      }
      continue;
    }

    if (typeof forwardedViews === "number") {
      const cumulativeViews = previousRunViews + forwardedViews;
      currentViews = Math.max(previousRecordedViews, cumulativeViews, currentViews);
    }

    const newViews = Math.max(0, currentViews - previousRecordedViews);
    if (newViews <= 0) {
      await logDoc.ref
        .update({
          lastCheckedAt: checkTimestamp,
          lastViewSyncAt: checkTimestamp,
          updatedAt: checkTimestamp
        })
        .catch(() => {});
      continue;
    }

    const publisherId = String(
      channel.ownerId || channel.ownerTelegramId || ""
    ).trim();
    if (publisherId) {
      await ensureUserDoc(publisherId, {
        telegram_user_id: publisherId,
        telegramId: publisherId
      });
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const releaseAtIso = new Date(
      now.getTime() + config.earningsHoldHours * 60 * 60 * 1000
    ).toISOString();

    let budgetExhausted = false;

    await db.runTransaction(async (tx) => {
      const freshLog = await tx.get(logDoc.ref);
      const freshCampaign = await tx.get(campaignRef);
      const freshChannel = await tx.get(channelRef);

      if (!freshLog.exists || !freshCampaign.exists || !freshChannel.exists) return;

      const freshLogData = freshLog.data() || {};
      const latestCountedViews = Number(
        freshLogData.countedViews ?? freshLogData.trackedViews ?? previousRunViews
      );
      const effectiveCurrentViews = Math.max(latestCountedViews, currentViews);
      const deltaViews = effectiveCurrentViews - latestCountedViews;
      if (deltaViews <= 0) {
        tx.update(logDoc.ref, {
          lastCheckedAt: checkTimestamp,
          lastViewSyncAt: checkTimestamp,
          updatedAt: checkTimestamp
        });
        return;
      }

      const campData = freshCampaign.data() || {};
      const latestRemaining = Number(
        campData.remainingBudgetUsd ?? campData.remainingBudget ?? 0
      );
      if (latestRemaining <= 0) {
        tx.update(logDoc.ref, {
          lastCheckedAt: checkTimestamp,
          updatedAt: checkTimestamp
        });
        tx.update(campaignRef, { status: "paused", updatedAt: Date.now() });
        budgetExhausted = true;
        return;
      }

      const cpm = Number(freshChannel.data()?.cpmPrice ?? CONFIG.MIN_CPM_PRICE);
      const prevUnbilled = Number(freshLogData.unbilledCostUsd || 0);
      const rawCharge = (deltaViews / 1000) * cpm + prevUnbilled;
      const desiredChargeableCost = roundMoney(rawCharge);
      const chargeableCost = roundMoney(Math.min(latestRemaining, desiredChargeableCost));
      const nextUnbilledCostUsd =
        chargeableCost > 0
          ? Math.max(0, Number((rawCharge - chargeableCost).toFixed(8)))
          : Math.max(0, Number(rawCharge.toFixed(8)));

      const txPublisherId = String(
        freshChannel.data()?.ownerId || freshChannel.data()?.ownerTelegramId || ""
      ).trim();
      const publisherRef = txPublisherId ? collections.users.doc(txPublisherId) : null;
      const publisherSnap = publisherRef ? await tx.get(publisherRef) : { exists: false };

      let referralCommission = 0;
      let referrerId = null;
      let referrerRef = null;
      let referrerSnap = null;

      if (chargeableCost > 0 && publisherSnap.exists) {
        const pubData = publisherSnap.data() || {};
        const refCandidate = pubData.referredBy || pubData.referredByPublisherId;
        if (refCandidate && String(refCandidate) !== txPublisherId) {
          referrerId = String(refCandidate);
          referrerRef = collections.users.doc(referrerId);
          referrerSnap = await tx.get(referrerRef);
          if (referrerSnap.exists) {
            referralCommission = roundMoney(chargeableCost * config.referralCommissionRate);
          } else {
            referrerId = null;
            referrerRef = null;
          }
        }
      }

      const netPublisherEarnings =
        chargeableCost > 0 ? roundMoney(chargeableCost - referralCommission) : 0;
      const newRemainingBudget =
        chargeableCost > 0
          ? roundMoney(Math.max(0, latestRemaining - chargeableCost))
          : latestRemaining;
      const prevSpent = roundMoney(
        campData.spentUsd ?? campData.spentBudget ?? campData.spentAmount ?? 0
      );
      const nextSpent =
        chargeableCost > 0 ? roundMoney(prevSpent + chargeableCost) : prevSpent;

      if (newRemainingBudget <= 0) {
        budgetExhausted = true;
      }

      tx.update(logDoc.ref, {
        countedViews: effectiveCurrentViews,
        trackedViews: effectiveCurrentViews,
        unbilledCostUsd: nextUnbilledCostUsd,
        settledAmount: roundMoney(Number(freshLogData.settledAmount || 0) + chargeableCost),
        lastCheckedAt: checkTimestamp,
        lastViewSyncAt: checkTimestamp,
        updatedAt: checkTimestamp
      });

      tx.update(campaignRef, {
        remainingBudgetUsd: newRemainingBudget,
        remainingBudget: newRemainingBudget,
        spentUsd: nextSpent,
        spentBudget: nextSpent,
        spentAmount: nextSpent,
        totalViews: Number(campData.totalViews || 0) + deltaViews,
        "stats.totalViews": Number(campData.stats?.totalViews || 0) + deltaViews,
        status: newRemainingBudget <= 0 ? "paused" : campData.status,
        updatedAt: Date.now()
      });

      const chData = freshChannel.data() || {};
      tx.update(channelRef, {
        totalViewsDelivered: Number(chData.totalViewsDelivered || 0) + deltaViews,
        totalEarned: roundMoney(Number(chData.totalEarned || 0) + netPublisherEarnings),
        updatedAt: Date.now()
      });

      if (chargeableCost > 0 && publisherRef && publisherSnap.exists && netPublisherEarnings > 0) {
        const pubData = publisherSnap.data() || {};
        const nextPending = roundMoney((pubData.pendingEarningsUsd || 0) + netPublisherEarnings);
        const nextTotalEarned = roundMoney((pubData.totalEarnedUsd || 0) + netPublisherEarnings);

        tx.update(publisherRef, {
          pendingEarningsUsd: nextPending,
          totalEarnedUsd: nextTotalEarned,
          updatedAt: nowIso
        });

        const holdId = generateId("hold");
        tx.set(
          collections.earningHolds.doc(holdId),
          createEarningHoldRecord({
            id: holdId,
            userId: txPublisherId,
            sourceType: "ad_payout",
            sourceId: logDoc.id,
            grossAmountUsd: chargeableCost,
            commissionPaidUsd: referralCommission,
            netAmountUsd: netPublisherEarnings,
            released: false,
            earnedAt: nowIso,
            releaseAt: releaseAtIso
          })
        );

        const pubTxId = generateId("tx");
        tx.set(
          collections.transactions.doc(pubTxId),
          createTransactionRecord({
            id: pubTxId,
            userId: txPublisherId,
            userTelegramId: txPublisherId,
            walletType: "publisher",
            type: TRANSACTION_TYPES.EARNING,
            status: TRANSACTION_STATUS.COMPLETED,
            amountUsd: netPublisherEarnings,
            feeUsd: referralCommission,
            netAmountUsd: netPublisherEarnings,
            campaignId: log.campaignId,
            notes: `أرباح مشاهدات (${deltaViews} مشاهدة) - تُتاح للسحب بعد ${config.earningsHoldHours} ساعة`,
            createdAt: nowIso,
            updatedAt: nowIso
          })
        );
      }

      if (chargeableCost > 0 && referrerRef && referrerId && referralCommission > 0) {
        const refData = referrerSnap.data() || {};
        const nextRefPending = roundMoney(
          (refData.pendingEarningsUsd || 0) + referralCommission
        );
        const nextRefTotal = roundMoney(
          (refData.referralEarningsUsd || 0) + referralCommission
        );

        tx.update(referrerRef, {
          pendingEarningsUsd: nextRefPending,
          referralEarningsUsd: nextRefTotal,
          totalEarnedUsd: roundMoney((refData.totalEarnedUsd || 0) + referralCommission),
          updatedAt: nowIso
        });

        const refHoldId = generateId("hold");
        tx.set(
          collections.earningHolds.doc(refHoldId),
          createEarningHoldRecord({
            id: refHoldId,
            userId: referrerId,
            sourceType: "referral_commission",
            sourceId: logDoc.id,
            grossAmountUsd: referralCommission,
            commissionPaidUsd: 0,
            netAmountUsd: referralCommission,
            released: false,
            earnedAt: nowIso,
            releaseAt: releaseAtIso
          })
        );

        const refTxId = generateId("tx");
        tx.set(
          collections.transactions.doc(refTxId),
          createTransactionRecord({
            id: refTxId,
            userId: referrerId,
            userTelegramId: referrerId,
            walletType: "publisher",
            type: TRANSACTION_TYPES.REFERRAL_COMMISSION,
            status: TRANSACTION_STATUS.COMPLETED,
            amountUsd: referralCommission,
            feeUsd: 0,
            netAmountUsd: referralCommission,
            fromUserId: txPublisherId,
            campaignId: log.campaignId,
            notes: `عمولة إحالة 10% من أرباح الناشر ${txPublisherId}`,
            createdAt: nowIso,
            updatedAt: nowIso
          })
        );
      }

      syncedLogs += 1;
    });

    if (budgetExhausted && campaignId) {
      exhaustedCampaignIds.add(campaignId);
    }
  }

  for (const exhaustedCampaignId of exhaustedCampaignIds) {
    if (exhaustedCampaignId) {
      await removeCampaignPostsFromChannels(exhaustedCampaignId, "paused");
    }
  }

  return { syncedLogs };
}

// روابط الملف:
// يستورد من: path و../models.js و../config/envConfig.js و../config/firebaseConfig.js و../middlewares/errorMiddleware.js و../bot/telegramBot.js و../bot/botNotifications.js و./referralService.js و./walletService.js.
// يصدّر: detectMediaKind, resolveDefaultFileName, extractTelegramFilePathFromUrl, buildTelegramMediaInput, saveBufferToStorage, syncCampaignPublishedStats, removeCampaignPostsFromChannels, publishCampaignToChannel, dispatchCampaign, fetchForwardedMessageViews, syncViewsAndSettle.
// يرتبط بـ: jobs/releaseEarningsJob.js وroutes/campaignRoutes.js وroutes/adminRoutes.js.
