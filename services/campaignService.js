import path from "path";
import {
  CONFIG,
  TRANSACTION_TYPES,
  TRANSACTION_STATUS,
  BUDGET_REWARD_STATUS,
  roundMoney,
  roundExact,
  calculateBudgetReward,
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
  sortByCreatedAtDesc,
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

export async function initializeCampaignBudgetReward(campaignId, budgetUsdInput = null) {
  const safeCampaignId = String(campaignId || "").trim();
  if (!safeCampaignId) {
    throw new Error("معرف الحملة مطلوب لتهيئة مكافأة الميزانية");
  }

  const campaignRef = collections.campaigns.doc(safeCampaignId);

  return db.runTransaction(async (tx) => {
    const campSnap = await tx.get(campaignRef);
    if (!campSnap.exists) {
      throw new Error("الحملة غير موجودة");
    }

    const campData = campSnap.data() || {};
    const totalBudget = roundMoney(
      budgetUsdInput !== null && budgetUsdInput !== undefined
        ? budgetUsdInput
        : campData.budgetUsd ?? campData.totalBudget ?? campData.budget ?? 0
    );
    const spentBudget = roundMoney(
      campData.spentUsd ?? campData.spentBudget ?? campData.spentAmount ?? 0
    );
    const remainingBudget = roundMoney(
      campData.remainingBudgetUsd ??
        campData.remainingBudget ??
        Math.max(0, totalBudget - spentBudget)
    );

    const isExhausted = totalBudget > 0 && (remainingBudget <= 0 || spentBudget >= totalBudget);
    const rewardCalc = calculateBudgetReward(totalBudget, spentBudget, isExhausted);

    const existingStatus = campData.budgetRewardStatus;
    let nextStatus = BUDGET_REWARD_STATUS.PENDING;
    if (
      existingStatus === BUDGET_REWARD_STATUS.CLAIMED ||
      campData.budgetRewardClaimed === true
    ) {
      nextStatus = BUDGET_REWARD_STATUS.CLAIMED;
    } else if (rewardCalc.budgetExhausted) {
      nextStatus = BUDGET_REWARD_STATUS.CLAIMABLE;
    }

    const rewardFields = {
      budgetRewardTierId: rewardCalc.tierId,
      budgetRewardRate: roundExact(rewardCalc.rewardRate, 4),
      budgetRewardPercentage: rewardCalc.rewardPercentage,
      budgetRewardAmountUsd: rewardCalc.rewardAmountUsd,
      budgetRewardStatus: nextStatus,
      budgetRewardClaimed: nextStatus === BUDGET_REWARD_STATUS.CLAIMED,
      budgetRewardClaimedAt:
        nextStatus === BUDGET_REWARD_STATUS.CLAIMED
          ? campData.budgetRewardClaimedAt || new Date().toISOString()
          : null,
      budgetRewardClaimId: campData.budgetRewardClaimId || null,
      updatedAt: Date.now()
    };

    tx.update(campaignRef, rewardFields);

    return {
      campaignId: safeCampaignId,
      advertiserId: String(campData.advertiserId || campData.advertiserTelegramId || "").trim(),
      campaignTitle: String(campData.title || "").trim(),
      budgetUsd: totalBudget,
      spentUsd: spentBudget,
      remainingBudgetUsd: remainingBudget,
      ...rewardFields
    };
  });
}

export async function getAdvertiserBudgetRewards(advertiserId) {
  const safeAdvertiserId = String(advertiserId || "").trim();
  if (!safeAdvertiserId) {
    return {
      advertiserId: "",
      summary: {
        totalCampaignsWithRewards: 0,
        pendingAmountUsd: 0,
        claimableAmountUsd: 0,
        claimedAmountUsd: 0,
        pendingCount: 0,
        claimableCount: 0,
        claimedCount: 0
      },
      rewards: [],
      claimsHistory: []
    };
  }

  try {
    const [byAdvIdSnap, byAdvTgIdSnap, claimsSnap] = await Promise.all([
      collections.campaigns.where("advertiserId", "==", safeAdvertiserId).get(),
      collections.campaigns.where("advertiserTelegramId", "==", safeAdvertiserId).get(),
      collections.budgetRewardClaims
        ? collections.budgetRewardClaims.where("userId", "==", safeAdvertiserId).get()
        : Promise.resolve({ docs: [] })
    ]);

    const campaignDocsMap = new Map();
    for (const docSnap of byAdvIdSnap.docs) {
      campaignDocsMap.set(docSnap.id, docSnap);
    }
    for (const docSnap of byAdvTgIdSnap.docs) {
      if (!campaignDocsMap.has(docSnap.id)) {
        campaignDocsMap.set(docSnap.id, docSnap);
      }
    }

    let pendingAmountUsd = 0;
    let claimableAmountUsd = 0;
    let claimedAmountUsd = 0;
    let pendingCount = 0;
    let claimableCount = 0;
    let claimedCount = 0;

    const rewardsList = [];

    for (const [campId, docSnap] of campaignDocsMap.entries()) {
      const c = docSnap.data() || {};
      const budgetUsd = roundMoney(c.budgetUsd ?? c.totalBudget ?? c.budget ?? 0);
      const spentUsd = roundMoney(c.spentUsd ?? c.spentBudget ?? c.spentAmount ?? 0);
      const remainingBudgetUsd = roundMoney(
        c.remainingBudgetUsd ?? c.remainingBudget ?? Math.max(0, budgetUsd - spentUsd)
      );

      const isExhausted =
        budgetUsd > 0 && (remainingBudgetUsd <= 0 || spentUsd >= budgetUsd);
      const rewardCalc = calculateBudgetReward(budgetUsd, spentUsd, isExhausted);

      const rewardRate = roundExact(
        c.budgetRewardRate ?? rewardCalc.rewardRate,
        4
      );
      const rewardPercentage = Number(
        c.budgetRewardPercentage ?? rewardCalc.rewardPercentage
      );
      const rewardAmountUsd = roundMoney(
        c.budgetRewardAmountUsd ?? roundMoney(budgetUsd * rewardRate)
      );

      let status = c.budgetRewardStatus;
      if (!Object.values(BUDGET_REWARD_STATUS).includes(status)) {
        if (c.budgetRewardClaimed === true || c.budgetRewardClaimedAt) {
          status = BUDGET_REWARD_STATUS.CLAIMED;
        } else if (rewardCalc.budgetExhausted) {
          status = BUDGET_REWARD_STATUS.CLAIMABLE;
        } else {
          status = BUDGET_REWARD_STATUS.PENDING;
        }
      }

      if (status === BUDGET_REWARD_STATUS.CLAIMED) {
        claimedAmountUsd = roundMoney(claimedAmountUsd + rewardAmountUsd);
        claimedCount += 1;
      } else if (status === BUDGET_REWARD_STATUS.CLAIMABLE) {
        claimableAmountUsd = roundMoney(claimableAmountUsd + rewardAmountUsd);
        claimableCount += 1;
      } else {
        pendingAmountUsd = roundMoney(pendingAmountUsd + rewardAmountUsd);
        pendingCount += 1;
      }

      const progressPercent =
        budgetUsd > 0
          ? Math.min(100, roundMoney((spentUsd / budgetUsd) * 100))
          : 0;

      rewardsList.push({
        campaignId: campId,
        campaignTitle: String(c.title || "").trim(),
        campaignStatus: String(c.status || "").trim(),
        budgetUsd,
        spentUsd,
        remainingBudgetUsd,
        progressPercent,
        tierId: String(c.budgetRewardTierId || rewardCalc.tierId),
        rewardRate,
        rewardPercentage,
        rewardAmountUsd,
        status,
        claimed: status === BUDGET_REWARD_STATUS.CLAIMED,
        claimedAt: c.budgetRewardClaimedAt || null,
        claimId: c.budgetRewardClaimId || null,
        createdAt: c.createdAt || null,
        updatedAt: c.updatedAt || null
      });
    }

    const claimsHistory = sortByCreatedAtDesc(
      (claimsSnap.docs || []).map((d) => ({
        id: d.id,
        ...(d.data() || {})
      }))
    );

    return {
      advertiserId: safeAdvertiserId,
      summary: {
        totalCampaignsWithRewards: rewardsList.length,
        pendingAmountUsd,
        claimableAmountUsd,
        claimedAmountUsd,
        pendingCount,
        claimableCount,
        claimedCount
      },
      rewards: sortByCreatedAtDesc(rewardsList),
      claimsHistory
    };
  } catch (error) {
    console.error("[getAdvertiserBudgetRewards Error]:", error);
    throw error;
  }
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
  const publisherId = String(channel.ownerId || channel.ownerTelegramId || "");
  const advertiserId = String(campaign.advertiserId || campaign.advertiserTelegramId || "");

  // قفل ذري لمنع النشر المكرر المتزامن لنفس الحملة في نفس القناة تحت الضغط العالي
  const lockOutcome = await db.runTransaction(async (tx) => {
    const [freshCampSnap, freshLogSnap] = await Promise.all([
      tx.get(campaignDoc.ref),
      tx.get(logRef)
    ]);

    if (!freshCampSnap.exists) {
      return { acquired: false, reason: "campaign_not_found" };
    }

    const freshCamp = freshCampSnap.data() || {};
    if (String(freshCamp.status || "").toLowerCase() !== "active") {
      return { acquired: false, reason: "campaign_not_active" };
    }

    const freshRemaining = Number(
      freshCamp.remainingBudgetUsd ??
        freshCamp.remainingBudget ??
        Number(freshCamp.budget || 0) - Number(freshCamp.spentAmount || 0)
    );
    if (freshRemaining < Number(channel.cpmPrice || CONFIG.MIN_CPM_PRICE)) {
      return { acquired: false, reason: "insufficient_budget" };
    }

    const nowTs = Date.now();
    let prevViews = 0;
    let prevSettled = 0;
    let prevUnbilled = 0;
    let republish = false;
    let prevStatus = "paused";

    if (freshLogSnap.exists) {
      const existingData = freshLogSnap.data() || {};
      const existingStatus = String(existingData.status || "").toLowerCase();

      if (existingStatus === "published" && existingData.messageId) {
        return { acquired: false, reason: "already_published" };
      }

      // منع تداخل طلب نشر آخر جارٍ حالياً (مهلة القفل 60 ثانية)
      if (
        existingStatus === "publishing" &&
        nowTs - Number(existingData.publishingStartedAt || 0) < 60000
      ) {
        return { acquired: false, reason: "publish_in_progress" };
      }

      republish = true;
      prevStatus = existingData.status || "paused";
      prevViews = Number(
        existingData.previousRunViews ??
          existingData.countedViews ??
          existingData.trackedViews ??
          0
      );
      prevSettled = roundMoney(Number(existingData.settledAmount || 0));
      prevUnbilled = Number(existingData.unbilledCostUsd || 0);
    }

    tx.set(
      logRef,
      {
        id: logId,
        campaignId: campaignDoc.id,
        channelId: channelDoc.id,
        chatId: channel.chatId,
        advertiserId,
        advertiserTelegramId: advertiserId,
        publisherId,
        publisherTelegramId: publisherId,
        status: "publishing",
        publishingStartedAt: nowTs,
        updatedAt: nowTs
      },
      { merge: true }
    );

    return {
      acquired: true,
      isRepublish: republish,
      prevStatus,
      preservedPreviousViews: prevViews,
      preservedSettledAmount: prevSettled,
      preservedUnbilledCostUsd: prevUnbilled
    };
  });

  if (!lockOutcome.acquired) {
    return { ok: false, reason: lockOutcome.reason };
  }

  const {
    isRepublish,
    prevStatus,
    preservedPreviousViews,
    preservedSettledAmount,
    preservedUnbilledCostUsd
  } = lockOutcome;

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
  try {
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
  } catch (sendErr) {
    // تحرير القفل بأمان عند فشل إرسال الرسالة إلى تيليجرام
    await logRef
      .set(
        {
          status: prevStatus,
          publishingStartedAt: null,
          updatedAt: Date.now()
        },
        { merge: true }
      )
      .catch(() => {});
    throw sendErr;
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
      publishingStartedAt: null,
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

  // ضمان تهيئة حقول مكافأة الميزانية المعلّقة (pending) عند إطلاق الحملة إن لم تكن مهيأة مسبقاً
  if (
    budgetUsd > 0 &&
    (!campaign.budgetRewardStatus || campaign.budgetRewardAmountUsd === undefined)
  ) {
    await initializeCampaignBudgetReward(campaignDoc.id, budgetUsd).catch((err) => {
      console.error(
        `[dispatchCampaign initializeCampaignBudgetReward Error] (${campaignDoc.id}):`,
        err?.message || err
      );
    });
  }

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

  const logsSnap = await collections.postLogs
    .where("status", "==", "published")
    .get();
  let syncedLogs = 0;
  const exhaustedCampaignIds = new Set();
  const rewardUnlockedNotifications = new Map();

  const eligibleLogs = logsSnap.docs
    .map((docSnap) => ({ docSnap, data: docSnap.data() || {} }))
    .filter(({ data }) => {
      if (!data.messageId) return false;
      if (data.deletedFromChannel === true) return false;
      return true;
    })
    .sort((a, b) => {
      const aChecked = toTimeMs(a.data.lastCheckedAt ?? a.data.lastViewSyncAt ?? 0);
      const bChecked = toTimeMs(b.data.lastCheckedAt ?? b.data.lastViewSyncAt ?? 0);
      return aChecked - bChecked;
    })
    .slice(0, VIEWS_SYNC_BATCH_SIZE);

  for (const { docSnap: logDoc, data: log } of eligibleLogs) {
    const checkTimestamp = Date.now();
    const campaignRef = collections.campaigns.doc(log.campaignId);
    const channelRef = collections.channels.doc(log.channelId);

    const [campaignSnap, channelSnap] = await Promise.all([campaignRef.get(), channelRef.get()]);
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
      if (log.campaignId) {
        await syncCampaignPublishedStats(log.campaignId).catch(() => {});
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
    let newlyUnlockedRewardInfo = null;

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
      const totalCampaignBudget = roundMoney(
        campData.budgetUsd ?? campData.totalBudget ?? campData.budget ?? 0
      );
      const prevSpent = roundMoney(
        campData.spentUsd ?? campData.spentBudget ?? campData.spentAmount ?? 0
      );
      const latestRemaining = Number(
        campData.remainingBudgetUsd ?? campData.remainingBudget ?? 0
      );

      const rewardCalc = calculateBudgetReward(
        totalCampaignBudget,
        prevSpent,
        latestRemaining <= 0
      );
      const rewardRate = roundExact(
        campData.budgetRewardRate ?? rewardCalc.rewardRate,
        4
      );
      const rewardPercentage = Number(
        campData.budgetRewardPercentage ?? rewardCalc.rewardPercentage
      );
      const rewardAmountUsd = roundMoney(
        campData.budgetRewardAmountUsd ?? roundMoney(totalCampaignBudget * rewardRate)
      );
      const currentRewardStatus = Object.values(BUDGET_REWARD_STATUS).includes(
        campData.budgetRewardStatus
      )
        ? campData.budgetRewardStatus
        : campData.budgetRewardClaimed === true
          ? BUDGET_REWARD_STATUS.CLAIMED
          : BUDGET_REWARD_STATUS.PENDING;

      const advertiserId = String(
        campData.advertiserId || campData.advertiserTelegramId || ""
      ).trim();
      const advertiserRef = advertiserId ? collections.users.doc(advertiserId) : null;
      const advertiserSnap =
        advertiserRef && latestRemaining <= 0 ? await tx.get(advertiserRef) : null;

      if (latestRemaining <= 0) {
        const shouldUnlockNow =
          totalCampaignBudget > 0 &&
          rewardAmountUsd > 0 &&
          currentRewardStatus === BUDGET_REWARD_STATUS.PENDING;

        tx.update(logDoc.ref, {
          lastCheckedAt: checkTimestamp,
          updatedAt: checkTimestamp
        });
        tx.update(campaignRef, {
          status: "paused",
          budgetRewardTierId: campData.budgetRewardTierId || rewardCalc.tierId,
          budgetRewardRate: rewardRate,
          budgetRewardPercentage: rewardPercentage,
          budgetRewardAmountUsd: rewardAmountUsd,
          budgetRewardStatus: shouldUnlockNow
            ? BUDGET_REWARD_STATUS.CLAIMABLE
            : currentRewardStatus,
          updatedAt: Date.now()
        });

        if (shouldUnlockNow && advertiserRef && advertiserSnap?.exists) {
          const advData = advertiserSnap.data() || {};
          tx.update(advertiserRef, {
            claimableBudgetRewardsUsd: roundMoney(
              Number(advData.claimableBudgetRewardsUsd || 0) + rewardAmountUsd
            ),
            updatedAt: nowIso
          });
        }

        if (shouldUnlockNow && advertiserId) {
          newlyUnlockedRewardInfo = {
            campaignId: log.campaignId,
            advertiserId,
            campaignTitle: String(campData.title || "").trim(),
            budgetUsd: totalCampaignBudget,
            rewardPercentage,
            rewardAmountUsd
          };
        }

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
      const nextSpent =
        chargeableCost > 0 ? roundMoney(prevSpent + chargeableCost) : prevSpent;

      const isNowExhausted =
        newRemainingBudget <= 0 ||
        (totalCampaignBudget > 0 && nextSpent >= totalCampaignBudget);

      if (isNowExhausted) {
        budgetExhausted = true;
      }

      const shouldUnlockReward =
        isNowExhausted &&
        totalCampaignBudget > 0 &&
        rewardAmountUsd > 0 &&
        currentRewardStatus === BUDGET_REWARD_STATUS.PENDING;

      const nextRewardStatus = shouldUnlockReward
        ? BUDGET_REWARD_STATUS.CLAIMABLE
        : currentRewardStatus;

      let activeAdvertiserRef = null;
      let activeAdvertiserSnap = null;
      if (shouldUnlockReward && advertiserId) {
        if (advertiserId === txPublisherId && publisherSnap.exists) {
          activeAdvertiserRef = publisherRef;
          activeAdvertiserSnap = publisherSnap;
        } else {
          activeAdvertiserRef = collections.users.doc(advertiserId);
          activeAdvertiserSnap = await tx.get(activeAdvertiserRef);
        }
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
        status: isNowExhausted ? "paused" : campData.status,
        budgetRewardTierId: campData.budgetRewardTierId || rewardCalc.tierId,
        budgetRewardRate: rewardRate,
        budgetRewardPercentage: rewardPercentage,
        budgetRewardAmountUsd: rewardAmountUsd,
        budgetRewardStatus: nextRewardStatus,
        updatedAt: Date.now()
      });

      if (
        shouldUnlockReward &&
        activeAdvertiserRef &&
        activeAdvertiserSnap?.exists &&
        advertiserId !== txPublisherId
      ) {
        const advData = activeAdvertiserSnap.data() || {};
        tx.update(activeAdvertiserRef, {
          claimableBudgetRewardsUsd: roundMoney(
            Number(advData.claimableBudgetRewardsUsd || 0) + rewardAmountUsd
          ),
          updatedAt: nowIso
        });
      }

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

        const publisherUpdates = {
          pendingEarningsUsd: nextPending,
          totalEarnedUsd: nextTotalEarned,
          updatedAt: nowIso
        };

        if (shouldUnlockReward && advertiserId === txPublisherId) {
          publisherUpdates.claimableBudgetRewardsUsd = roundMoney(
            Number(pubData.claimableBudgetRewardsUsd || 0) + rewardAmountUsd
          );
        }

        tx.update(publisherRef, publisherUpdates);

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
      } else if (
        shouldUnlockReward &&
        advertiserId === txPublisherId &&
        publisherRef &&
        publisherSnap.exists
      ) {
        const pubData = publisherSnap.data() || {};
        tx.update(publisherRef, {
          claimableBudgetRewardsUsd: roundMoney(
            Number(pubData.claimableBudgetRewardsUsd || 0) + rewardAmountUsd
          ),
          updatedAt: nowIso
        });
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

      if (shouldUnlockReward && advertiserId) {
        newlyUnlockedRewardInfo = {
          campaignId: log.campaignId,
          advertiserId,
          campaignTitle: String(campData.title || "").trim(),
          budgetUsd: totalCampaignBudget,
          rewardPercentage,
          rewardAmountUsd
        };
      }

      syncedLogs += 1;
    });

    if (newlyUnlockedRewardInfo && newlyUnlockedRewardInfo.campaignId) {
      rewardUnlockedNotifications.set(
        newlyUnlockedRewardInfo.campaignId,
        newlyUnlockedRewardInfo
      );
    }

    if (budgetExhausted && log.campaignId) {
      exhaustedCampaignIds.add(String(log.campaignId).trim());
    }
  }

  for (const exhaustedCampaignId of exhaustedCampaignIds) {
    if (exhaustedCampaignId) {
      await removeCampaignPostsFromChannels(exhaustedCampaignId, "paused");
    }
  }

  for (const rewardInfo of rewardUnlockedNotifications.values()) {
    try {
      await sendSystemNotification(
        rewardInfo.advertiserId,
        "مكافأة استهلاك الميزانية جاهزة للمطالبة! 🎉",
        `تهانينا! تم استهلاك ميزانية حملتك "${rewardInfo.campaignTitle}" ($${rewardInfo.budgetUsd.toFixed(2)}) بالكامل. أصبحت مكافأتك بنسبة ${rewardInfo.rewardPercentage}% وقيمتها $${rewardInfo.rewardAmountUsd.toFixed(2)} جاهزة للمطالبة وإضافتها إلى رصيدك الإعلاني.`,
        "reward"
      );
    } catch (notifyErr) {
      console.error(
        `[syncViewsAndSettle reward notification Error] (${rewardInfo.campaignId}):`,
        notifyErr?.message || notifyErr
      );
    }
  }

  return { syncedLogs };
}

// روابط الملف:
// يستورد من: path و../models.js و../config/envConfig.js و../config/firebaseConfig.js و../middlewares/errorMiddleware.js و../bot/telegramBot.js و../bot/botNotifications.js و./referralService.js و./walletService.js.
// يصدّر: detectMediaKind, resolveDefaultFileName, extractTelegramFilePathFromUrl, buildTelegramMediaInput, saveBufferToStorage, initializeCampaignBudgetReward, getAdvertiserBudgetRewards, syncCampaignPublishedStats, removeCampaignPostsFromChannels, publishCampaignToChannel, dispatchCampaign, fetchForwardedMessageViews, syncViewsAndSettle.
// يرتبط بـ: jobs/releaseEarningsJob.js وroutes/campaignRoutes.js وroutes/adminRoutes.js.
