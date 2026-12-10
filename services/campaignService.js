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
  createTransactionRecord,
  mapCampaignRow,
  mapChannelRow,
  mapPostLogRow,
  mapUserRow
} from "../models.js";
import {
  config,
  BOT_TOKEN,
  VIEWS_CHECK_CHAT_ID,
  MEDIA_STORAGE_CHAT_ID,
  VIEWS_SYNC_BATCH_SIZE,
  sanitizeEnvId
} from "../config/envConfig.js";
import { query, withTransaction, Tables } from "../config/neonConfig.js";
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
  sortByCreatedAtDesc
} from "./walletService.js";

const DEFAULT_QUERY_LIMIT = 200;
const MAX_VIEWS_SYNC_BATCH_LIMIT = 25;

function parseJsonSafe(rawValue, fallback = {}) {
  if (!rawValue) return fallback;
  if (typeof rawValue === "object") return rawValue;
  if (typeof rawValue !== "string") return fallback;
  try {
    return JSON.parse(rawValue);
  } catch {
    return fallback;
  }
}

function normalizeChatIdStr(rawChatId) {
  if (rawChatId === null || rawChatId === undefined) return "";
  return String(rawChatId).trim();
}

function normalizeMessageIdStr(rawMessageId) {
  if (rawMessageId === null || rawMessageId === undefined) return "";
  return String(rawMessageId).trim();
}

function buildBotAdSnapshotKey(chatId, messageId) {
  const cId = normalizeChatIdStr(chatId);
  const mId = normalizeMessageIdStr(messageId);
  if (!cId || !mId) return "";
  return `${cId}:${mId}`;
}

export function extractOriginalBotAdSnapshot(sentMessage, fallback = {}) {
  const safeMsg = sentMessage && typeof sentMessage === "object" ? sentMessage : {};
  const chatId = normalizeChatIdStr(safeMsg?.chat?.id ?? fallback.chatId);
  const messageId = normalizeMessageIdStr(safeMsg?.message_id ?? fallback.messageId);
  const hasCaption = Object.prototype.hasOwnProperty.call(safeMsg, "caption");
  const hasText = Object.prototype.hasOwnProperty.call(safeMsg, "text");

  const originalTextOrCaption = hasCaption
    ? String(safeMsg.caption ?? "")
    : hasText
      ? String(safeMsg.text ?? "")
      : String(
          fallback.originalText ??
            fallback.originalCaption ??
            fallback.formattedText ??
            ""
        );

  const protectionStatus =
    typeof safeMsg.has_protected_content === "boolean"
      ? safeMsg.has_protected_content
        ? "protected"
        : "unprotected"
      : String(fallback.protectionStatus || fallback.contentProtectionStatus || "unprotected");

  const hasProtectedContent =
    typeof safeMsg.has_protected_content === "boolean"
      ? safeMsg.has_protected_content
      : protectionStatus === "protected";

  const nowTs = Number(fallback.capturedAt || Date.now());

  return {
    snapshotKey: buildBotAdSnapshotKey(chatId, messageId),
    logId: String(fallback.logId || "").trim() || null,
    campaignId: String(fallback.campaignId || "").trim() || null,
    channelId: String(fallback.channelId || "").trim() || null,
    advertiserId: String(fallback.advertiserId || "").trim() || null,
    publisherId: String(fallback.publisherId || "").trim() || null,
    chatId,
    messageId,
    originalText: hasText ? String(safeMsg.text ?? "") : originalTextOrCaption,
    originalCaption: hasCaption ? String(safeMsg.caption ?? "") : originalTextOrCaption,
    originalTextOrCaption,
    protectionStatus,
    hasProtectedContent,
    sentByBot: true,
    capturedAt: nowTs
  };
}

export function saveOriginalBotAdSnapshot(snapshotInput, extraMeta = {}) {
  const snapshot = extractOriginalBotAdSnapshot(snapshotInput, {
    ...extraMeta,
    ...(snapshotInput && typeof snapshotInput === "object" ? snapshotInput : {})
  });

  if (!snapshot.chatId || !snapshot.messageId) {
    return null;
  }

  return snapshot;
}

export async function isBotSentAdMessage(chatId, messageId) {
  const normChatId = normalizeChatIdStr(chatId);
  const normMessageId = normalizeMessageIdStr(messageId);
  if (!normChatId || !normMessageId) {
    return {
      isBotAd: false,
      chatId: normChatId,
      messageId: normMessageId,
      logId: null,
      campaignId: null,
      channelId: null,
      snapshot: null,
      row: null
    };
  }

  const res = await query(
    `SELECT *
     FROM ${Tables.POST_LOGS}
     WHERE chat_id = $1 AND message_id = $2
     ORDER BY updated_at DESC NULLS LAST
     LIMIT 5`,
    [normChatId, normMessageId]
  );

  for (const rawRow of res.rows) {
    const log = mapPostLogRow(rawRow);
    const extra = parseJsonSafe(rawRow.extra, {});
    const rawSnapshot =
      extra.originalBotAd && typeof extra.originalBotAd === "object"
        ? extra.originalBotAd
        : extra.botAdSnapshot && typeof extra.botAdSnapshot === "object"
          ? extra.botAdSnapshot
          : null;

    const sentByBot =
      rawSnapshot?.sentByBot === true ||
      extra.sentByBot === true ||
      Boolean(rawSnapshot) ||
      Boolean(log.campaignId && log.channelId && log.messageId);

    if (sentByBot) {
      const normalizedSnapshot = extractOriginalBotAdSnapshot(
        {},
        {
          ...(rawSnapshot || {}),
          logId: log.id,
          campaignId: log.campaignId,
          channelId: log.channelId,
          advertiserId: rawSnapshot?.advertiserId ?? extra.advertiserId ?? null,
          publisherId: rawSnapshot?.publisherId ?? extra.publisherId ?? null,
          chatId: normChatId,
          messageId: normMessageId,
          originalTextOrCaption:
            rawSnapshot?.originalTextOrCaption ??
            rawSnapshot?.originalCaption ??
            rawSnapshot?.originalText ??
            extra.originalTextOrCaption ??
            extra.originalCaption ??
            extra.originalText ??
            ""
        }
      );

      return {
        isBotAd: true,
        chatId: normChatId,
        messageId: normMessageId,
        logId: log.id,
        campaignId: log.campaignId,
        channelId: log.channelId,
        status: log.status,
        snapshot: normalizedSnapshot,
        log,
        rawRow,
        extra
      };
    }
  }

  return {
    isBotAd: false,
    chatId: normChatId,
    messageId: normMessageId,
    logId: null,
    campaignId: null,
    channelId: null,
    snapshot: null,
    log: null,
    rawRow: null,
    extra: {}
  };
}

export async function handleEditedChannelPost(editedChannelPost, options = {}) {
  const post =
    editedChannelPost && typeof editedChannelPost === "object"
      ? editedChannelPost
      : {};
  const chatId = normalizeChatIdStr(post?.chat?.id ?? options.chatId);
  const messageId = normalizeMessageIdStr(post?.message_id ?? options.messageId);

  if (!chatId || !messageId) {
    return {
      handled: false,
      matchedBotAd: false,
      violationRecorded: false,
      earningsBlocked: false,
      originalSnapshot: null,
      reason: "missing_chat_or_message_id"
    };
  }

  const matchResult = await isBotSentAdMessage(chatId, messageId);
  if (!matchResult.isBotAd || !matchResult.logId) {
    return {
      handled: false,
      matchedBotAd: false,
      violationRecorded: false,
      earningsBlocked: false,
      originalSnapshot: null,
      reason: "not_a_bot_sent_ad"
    };
  }

  const editedHasCaption = Object.prototype.hasOwnProperty.call(post, "caption");
  const editedHasText = Object.prototype.hasOwnProperty.call(post, "text");
  const editedContent = editedHasCaption
    ? String(post.caption ?? "")
    : editedHasText
      ? String(post.text ?? "")
      : "";
  const editDateUnix = Number(post.edit_date || 0) || null;
  const nowTs = Date.now();
  const nowIso = new Date(nowTs).toISOString();

  const txResult = await withTransaction(async (client) => {
    const logRes = await query(
      `SELECT * FROM ${Tables.POST_LOGS} WHERE id = $1 FOR UPDATE`,
      [matchResult.logId],
      client
    );

    if (logRes.rows.length === 0) {
      return {
        violationRecorded: false,
        earningsBlocked: false,
        originalSnapshot: matchResult.snapshot,
        logId: matchResult.logId,
        campaignId: matchResult.campaignId,
        channelId: matchResult.channelId
      };
    }

    const freshRawRow = logRes.rows[0];
    const freshLog = mapPostLogRow(freshRawRow);
    const prevExtra = parseJsonSafe(freshRawRow.extra, {});

    let campData = null;
    if (freshLog.campaignId) {
      const campRes = await query(
        `SELECT * FROM ${Tables.CAMPAIGNS} WHERE id = $1 FOR UPDATE`,
        [freshLog.campaignId],
        client
      );
      if (campRes.rows.length > 0) {
        campData = mapCampaignRow(campRes.rows[0]);
      }
    }

    let chData = null;
    if (freshLog.channelId) {
      const chRes = await query(
        `SELECT * FROM ${Tables.CHANNELS} WHERE id = $1 FOR UPDATE`,
        [freshLog.channelId],
        client
      );
      if (chRes.rows.length > 0) {
        chData = mapChannelRow(chRes.rows[0]);
      }
    }

    const storedSnapshot =
      prevExtra.originalBotAd && typeof prevExtra.originalBotAd === "object"
        ? prevExtra.originalBotAd
        : matchResult.snapshot || {};

    const rebuiltFormattedText =
      campData && chData
        ? formatAdvertiserPost(
            campData,
            String(chData.ownerId || chData.ownerTelegramId || "")
          )
        : "";

    const resolvedOriginalContent = String(
      storedSnapshot.originalTextOrCaption ??
        storedSnapshot.originalCaption ??
        storedSnapshot.originalText ??
        prevExtra.originalTextOrCaption ??
        prevExtra.originalCaption ??
        prevExtra.originalText ??
        rebuiltFormattedText ??
        ""
    );

    const resolvedProtectionStatus = String(
      storedSnapshot.protectionStatus ??
        prevExtra.protectionStatus ??
        prevExtra.contentProtectionStatus ??
        "unprotected"
    );

    const originalSnapshot = {
      ...storedSnapshot,
      snapshotKey: buildBotAdSnapshotKey(chatId, messageId),
      logId: freshLog.id,
      campaignId: freshLog.campaignId,
      channelId: freshLog.channelId,
      advertiserId:
        storedSnapshot.advertiserId ??
        prevExtra.advertiserId ??
        campData?.advertiserId ??
        null,
      publisherId:
        storedSnapshot.publisherId ??
        prevExtra.publisherId ??
        chData?.ownerId ??
        chData?.ownerTelegramId ??
        null,
      chatId,
      messageId,
      originalText: String(
        storedSnapshot.originalText ?? resolvedOriginalContent
      ),
      originalCaption: String(
        storedSnapshot.originalCaption ?? resolvedOriginalContent
      ),
      originalTextOrCaption: resolvedOriginalContent,
      protectionStatus: resolvedProtectionStatus,
      hasProtectedContent:
        typeof storedSnapshot.hasProtectedContent === "boolean"
          ? storedSnapshot.hasProtectedContent
          : resolvedProtectionStatus === "protected",
      sentByBot: true,
      capturedAt: storedSnapshot.capturedAt || nowTs
    };

    const existingViolations = Array.isArray(prevExtra.editViolations)
      ? prevExtra.editViolations
      : [];

    const violationEntry = {
      violationId: generateId("edit_viol"),
      detectedAt: nowTs,
      detectedAtIso: nowIso,
      editDateUnix,
      editedText: editedHasText ? String(post.text ?? "") : null,
      editedCaption: editedHasCaption ? String(post.caption ?? "") : null,
      editedContent,
      originalTextOrCaption: resolvedOriginalContent,
      protectionStatus: resolvedProtectionStatus,
      earningsBlocked: true
    };

    const nextViolations = [...existingViolations, violationEntry];
    const nextExtra = {
      ...prevExtra,
      originalBotAd: originalSnapshot,
      originalTextOrCaption: resolvedOriginalContent,
      protectionStatus: resolvedProtectionStatus,
      earningsBlocked: true,
      earningsBlockedReason: "edited_channel_post_violation",
      earningsBlockedAt: nowTs,
      violationStatus: "rejected_violation",
      editViolationCount: nextViolations.length,
      lastEditViolationAt: nowTs,
      lastEditedContent: editedContent,
      editViolations: nextViolations,
      updatedAt: nowTs
    };

    await query(
      `UPDATE ${Tables.POST_LOGS}
       SET status = 'rejected_violation',
           extra = $2::jsonb,
           updated_at = NOW()
       WHERE id = $1`,
      [freshLog.id, JSON.stringify(nextExtra)],
      client
    );

    return {
      violationRecorded: true,
      earningsBlocked: true,
      violation: violationEntry,
      violationCount: nextViolations.length,
      originalSnapshot,
      logId: freshLog.id,
      campaignId: freshLog.campaignId,
      channelId: freshLog.channelId
    };
  });

  if (txResult.violationRecorded && txResult.campaignId) {
    await syncCampaignPublishedStats(txResult.campaignId).catch((syncErr) => {
      console.error(
        `[TG-Ads handleEditedChannelPost syncCampaignPublishedStats error] (campaign=${txResult.campaignId}):`,
        syncErr?.message || syncErr
      );
    });
  }

  return {
    handled: true,
    matchedBotAd: true,
    violationRecorded: txResult.violationRecorded,
    earningsBlocked: txResult.earningsBlocked,
    status: "rejected_violation",
    logId: txResult.logId,
    campaignId: txResult.campaignId,
    channelId: txResult.channelId,
    violation: txResult.violation || null,
    violationCount: txResult.violationCount || 0,
    originalSnapshot: txResult.originalSnapshot
  };
}

export function isValidTelegramButtonUrl(rawUrl) {
  const value = String(rawUrl || "").trim();
  if (!value) return false;
  if (/^tg:\/\/\S+$/i.test(value)) {
    return true;
  }
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return false;
    }
    if (!parsed.hostname || !parsed.hostname.includes(".")) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function isValidMediaUrl(rawUrl) {
  const value = String(rawUrl || "").trim();
  if (!value) return false;
  if (extractTelegramFilePathFromUrl(value)) {
    return true;
  }
  if (value.startsWith("/")) {
    return false;
  }
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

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
  if (!isValidMediaUrl(safeUrl)) {
    throw new Error(`Invalid or unsafe mediaUrl: ${safeUrl || "<empty>"}`);
  }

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
  const effectiveContentType = contentType || (isVideo ? "video/mp4" : "image/jpeg");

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

  return withTransaction(async (client) => {
    const campRes = await query(
      `SELECT * FROM ${Tables.CAMPAIGNS} WHERE id = $1 FOR UPDATE`,
      [safeCampaignId],
      client
    );
    if (campRes.rows.length === 0) {
      throw new Error("الحملة غير موجودة");
    }

    const campData = mapCampaignRow(campRes.rows[0]);
    const totalBudget = roundMoney(
      budgetUsdInput !== null && budgetUsdInput !== undefined
        ? budgetUsdInput
        : campData.budgetUsd ?? 0
    );
    const spentBudget = roundMoney(campData.spentUsd ?? 0);
    const remainingBudget = roundMoney(
      campData.remainingBudgetUsd ?? Math.max(0, totalBudget - spentBudget)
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

    const rewardRate = roundExact(rewardCalc.rewardRate, 4);
    const rewardPercentage = rewardCalc.rewardPercentage;
    const rewardAmountUsd = rewardCalc.rewardAmountUsd;
    const claimedAt =
      nextStatus === BUDGET_REWARD_STATUS.CLAIMED
        ? campData.budgetRewardClaimedAt || new Date().toISOString()
        : null;
    const claimId = campData.budgetRewardClaimId || null;
    const nowTs = Date.now();

    const hasRewardChanges =
      campData.budgetRewardTierId !== rewardCalc.tierId ||
      Number(campData.budgetRewardRate ?? NaN) !== rewardRate ||
      Number(campData.budgetRewardPercentage ?? NaN) !== rewardPercentage ||
      Number(campData.budgetRewardAmountUsd ?? NaN) !== rewardAmountUsd ||
      campData.budgetRewardStatus !== nextStatus ||
      Boolean(campData.budgetRewardClaimed) !== (nextStatus === BUDGET_REWARD_STATUS.CLAIMED) ||
      (campData.budgetRewardClaimedAt || null) !== claimedAt ||
      (campData.budgetRewardClaimId || null) !== claimId;

    if (hasRewardChanges) {
      await query(
        `UPDATE ${Tables.CAMPAIGNS}
         SET budget_reward_tier_id = $2,
             budget_reward_rate = $3,
             budget_reward_percentage = $4,
             budget_reward_amount_usd = $5,
             budget_reward_status = $6,
             budget_reward_claimed = $7,
             budget_reward_claimed_at = $8,
             budget_reward_claim_id = $9,
             updated_at = $10
         WHERE id = $1`,
        [
          safeCampaignId,
          rewardCalc.tierId,
          rewardRate,
          rewardPercentage,
          rewardAmountUsd,
          nextStatus,
          nextStatus === BUDGET_REWARD_STATUS.CLAIMED,
          claimedAt,
          claimId,
          nowTs
        ],
        client
      );
    }

    return {
      campaignId: safeCampaignId,
      advertiserId: String(campData.advertiserId || "").trim(),
      campaignTitle: String(campData.title || "").trim(),
      budgetUsd: totalBudget,
      spentUsd: spentBudget,
      remainingBudgetUsd: remainingBudget,
      budgetRewardTierId: rewardCalc.tierId,
      budgetRewardRate: rewardRate,
      budgetRewardPercentage: rewardPercentage,
      budgetRewardAmountUsd: rewardAmountUsd,
      budgetRewardStatus: nextStatus,
      budgetRewardClaimed: nextStatus === BUDGET_REWARD_STATUS.CLAIMED,
      budgetRewardClaimedAt: claimedAt,
      budgetRewardClaimId: claimId,
      updatedAt: nowTs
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
    const [campRes, claimsRes] = await Promise.all([
      query(
        `SELECT id, title, status, budget_usd, spent_budget_usd, remaining_budget_usd,
                budget_reward_tier_id, budget_reward_rate, budget_reward_percentage,
                budget_reward_amount_usd, budget_reward_status, budget_reward_claimed,
                budget_reward_claimed_at, budget_reward_claim_id, created_at, updated_at
         FROM ${Tables.CAMPAIGNS}
         WHERE advertiser_id = $1
         LIMIT $2`,
        [safeAdvertiserId, DEFAULT_QUERY_LIMIT]
      ),
      query(
        `SELECT id, user_id, campaign_id, campaign_title, campaign_budget_usd,
                spent_budget_usd, tier_id, reward_rate, reward_percentage,
                reward_amount_usd, status, transaction_id, notes, created_at, claimed_at
         FROM ${Tables.BUDGET_REWARD_CLAIMS}
         WHERE user_id = $1
         ORDER BY created_at DESC
         LIMIT $2`,
        [safeAdvertiserId, DEFAULT_QUERY_LIMIT]
      )
    ]);

    let pendingAmountUsd = 0;
    let claimableAmountUsd = 0;
    let claimedAmountUsd = 0;
    let pendingCount = 0;
    let claimableCount = 0;
    let claimedCount = 0;

    const rewardsList = [];

    for (const row of campRes.rows) {
      const c = mapCampaignRow(row);
      const campId = c.id;
      const budgetUsd = roundMoney(c.budgetUsd ?? 0);
      const spentUsd = roundMoney(c.spentUsd ?? 0);
      const remainingBudgetUsd = roundMoney(
        c.remainingBudgetUsd ?? Math.max(0, budgetUsd - spentUsd)
      );

      const isExhausted =
        budgetUsd > 0 && (remainingBudgetUsd <= 0 || spentUsd >= budgetUsd);
      const rewardCalc = calculateBudgetReward(budgetUsd, spentUsd, isExhausted);

      const rewardRate = roundExact(c.budgetRewardRate ?? rewardCalc.rewardRate, 4);
      const rewardPercentage = Number(c.budgetRewardPercentage ?? rewardCalc.rewardPercentage);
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
        budgetUsd > 0 ? Math.min(100, roundMoney((spentUsd / budgetUsd) * 100)) : 0;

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
      claimsRes.rows.map((r) => ({
        id: r.id,
        userId: r.user_id,
        advertiserId: r.user_id,
        campaignId: r.campaign_id,
        campaignTitle: r.campaign_title || "",
        campaignBudgetUsd: roundMoney(r.campaign_budget_usd ?? 0),
        spentBudgetUsd: roundMoney(r.spent_budget_usd ?? 0),
        tierId: r.tier_id || "tier_starter",
        rewardRate: roundExact(r.reward_rate ?? 0.05, 4),
        rewardPercentage: Number(r.reward_percentage ?? 5),
        rewardAmountUsd: roundMoney(r.reward_amount_usd ?? 0),
        status: r.status || BUDGET_REWARD_STATUS.CLAIMED,
        transactionId: r.transaction_id || null,
        notes: r.notes || "",
        createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at,
        claimedAt: r.claimed_at instanceof Date ? r.claimed_at.toISOString() : r.claimed_at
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
    console.error("[TG-Ads getAdvertiserBudgetRewards Error]:", error.message);
    throw error;
  }
}

export async function syncCampaignPublishedStats(campaignId) {
  const safeCampaignId = String(campaignId || "").trim();
  if (!safeCampaignId) return 0;

  const [countRes, campRes] = await Promise.all([
    query(
      `SELECT COUNT(*) FILTER (WHERE LOWER(COALESCE(status, '')) = 'published')::int AS published_count
       FROM ${Tables.POST_LOGS}
       WHERE campaign_id = $1`,
      [safeCampaignId]
    ),
    query(
      `SELECT stats FROM ${Tables.CAMPAIGNS} WHERE id = $1 LIMIT 1`,
      [safeCampaignId]
    )
  ]);

  const publishedCount = Number(countRes.rows[0]?.published_count ?? 0);

  if (campRes.rows.length > 0) {
    const prevStats = parseJsonSafe(campRes.rows[0].stats, {});
    if (Number(prevStats.channelsPublished ?? NaN) !== publishedCount) {
      const nextStats = {
        ...prevStats,
        channelsPublished: publishedCount,
        lastSyncAt: Date.now()
      };
      await query(
        `UPDATE ${Tables.CAMPAIGNS} SET stats = $2::jsonb WHERE id = $1`,
        [safeCampaignId, JSON.stringify(nextStats)]
      );
    }
  }

  return publishedCount;
}

export async function removeCampaignPostsFromChannels(campaignId, mode = "paused", deleteLogs = false) {
  const safeCampaignId = String(campaignId || "").trim();
  if (!safeCampaignId) return { removedCount: 0, deletedLogsCount: 0, errors: [] };

  const logsRes = await query(
    `SELECT * FROM ${Tables.POST_LOGS} WHERE campaign_id = $1 LIMIT $2`,
    [safeCampaignId, DEFAULT_QUERY_LIMIT]
  );

  let removedCount = 0;
  let deletedLogsCount = 0;
  const errors = [];

  for (const row of logsRes.rows) {
    const log = mapPostLogRow(row);
    const chatId = log.chatId;
    const messageId = log.messageId;

    if (BOT_TOKEN && chatId && messageId) {
      try {
        await telegramApi("deleteMessage", {
          chat_id: chatId,
          message_id: messageId
        });
      } catch (err) {
        const errMsg = err?.message || String(err);
        console.error(
          `[TG-Ads removeCampaignPostsFromChannels deleteMessage Error] (campaign=${safeCampaignId}, channel=${log.channelId}, chat=${chatId}, msg=${messageId}):`,
          errMsg
        );
        errors.push({
          logId: log.id,
          channelId: log.channelId,
          chatId,
          messageId,
          error: errMsg
        });
      }
    }

    if (messageId) {
      removedCount += 1;
    }

    if (deleteLogs) {
      await query(`DELETE FROM ${Tables.POST_LOGS} WHERE id = $1`, [log.id]);
      deletedLogsCount += 1;
    } else {
      const accumulatedViews = Number(
        log.countedViews ?? log.trackedViews ?? log.previousRunViews ?? 0
      );
      const prevExtra = parseJsonSafe(row.extra, {});
      const nowTs = Date.now();
      const nextExtra = {
        ...prevExtra,
        previousRunViews: accumulatedViews,
        countedViews: accumulatedViews,
        trackedViews: accumulatedViews,
        removedAt: nowTs,
        updatedAt: nowTs
      };

      await query(
        `UPDATE ${Tables.POST_LOGS}
         SET message_id = NULL,
             views = $2,
             status = $3,
             extra = $4::jsonb,
             updated_at = NOW()
         WHERE id = $1`,
        [log.id, accumulatedViews, mode, JSON.stringify(nextExtra)]
      );
    }
  }

  return { removedCount, deletedLogsCount, errors };
}

function toPlainCampaign(campaignInput) {
  if (!campaignInput) return null;
  if (campaignInput.row && !campaignInput.id) {
    return mapCampaignRow(campaignInput.row);
  }
  if (typeof campaignInput.data === "function") {
    return { id: campaignInput.id, ...(campaignInput.data() || {}) };
  }
  return campaignInput;
}

function toPlainChannel(channelInput) {
  if (!channelInput) return null;
  if (channelInput.row && !channelInput.id) {
    return mapChannelRow(channelInput.row);
  }
  if (typeof channelInput.data === "function") {
    return { id: channelInput.id, ...(channelInput.data() || {}) };
  }
  return channelInput;
}

export async function publishCampaignToChannel(campaignInput, channelInput, options = {}) {
  const skipStatsSync = Boolean(options?.skipStatsSync);
  if (!BOT_TOKEN) {
    const errMsg = "BOT_TOKEN is not configured";
    console.warn(`[TG-Ads publishCampaignToChannel] skipped: ${errMsg}`);
    return { ok: false, reason: "bot_not_configured", error: errMsg };
  }

  const campaign = toPlainCampaign(campaignInput);
  const channel = toPlainChannel(channelInput);
  if (!campaign?.id || !channel?.id) {
    const errMsg = `Invalid campaign or channel entity (campaignId=${campaign?.id || "missing"}, channelId=${channel?.id || "missing"})`;
    console.warn(`[TG-Ads publishCampaignToChannel] ${errMsg}`);
    return { ok: false, reason: "invalid_entities", error: errMsg };
  }

  const statusLower = String(campaign.status || "").toLowerCase();
  if (statusLower !== "active") {
    return {
      ok: false,
      reason: "campaign_not_active",
      error: `Campaign "${campaign.id}" status is "${campaign.status || "unknown"}"`
    };
  }

  const hasAdmin = Boolean(channel.botHasAdmin ?? channel.botIsAdmin);
  if (!hasAdmin || channel.status !== "approved") {
    return {
      ok: false,
      reason: "channel_not_eligible",
      error: `Channel "${channel.id}" not eligible (status=${channel.status || "unknown"}, botHasAdmin=${hasAdmin})`
    };
  }

  const remaining = Number(
    campaign.remainingBudgetUsd ??
      campaign.remainingBudget ??
      Number(campaign.budget || 0) - Number(campaign.spentAmount || 0)
  );
  const minRequiredBudget = Number(channel.cpmPrice || CONFIG.MIN_CPM_PRICE);
  if (remaining < minRequiredBudget) {
    return {
      ok: false,
      reason: "insufficient_budget",
      error: `Remaining budget (${remaining}) is less than channel CPM (${minRequiredBudget})`
    };
  }

  const logId = `${campaign.id}_${channel.id}`;
  const publisherId = String(channel.ownerId || channel.ownerTelegramId || "");
  const advertiserId = String(campaign.advertiserId || campaign.advertiserTelegramId || "");

  const lockOutcome = await withTransaction(async (client) => {
    const [campRes, logRes] = await Promise.all([
      query(`SELECT * FROM ${Tables.CAMPAIGNS} WHERE id = $1 FOR UPDATE`, [campaign.id], client),
      query(`SELECT * FROM ${Tables.POST_LOGS} WHERE id = $1 FOR UPDATE`, [logId], client)
    ]);

    if (campRes.rows.length === 0) {
      return {
        acquired: false,
        reason: "campaign_not_found",
        error: `Campaign "${campaign.id}" not found in database`
      };
    }

    const freshCamp = mapCampaignRow(campRes.rows[0]);
    if (String(freshCamp.status || "").toLowerCase() !== "active") {
      return {
        acquired: false,
        reason: "campaign_not_active",
        error: `Campaign "${campaign.id}" status is "${freshCamp.status}"`
      };
    }

    const freshRemaining = Number(
      freshCamp.remainingBudgetUsd ??
        freshCamp.remainingBudget ??
        Number(freshCamp.budget || 0) - Number(freshCamp.spentAmount || 0)
    );
    if (freshRemaining < minRequiredBudget) {
      return {
        acquired: false,
        reason: "insufficient_budget",
        error: `Fresh remaining budget (${freshRemaining}) is less than channel CPM (${minRequiredBudget})`
      };
    }

    const nowTs = Date.now();
    let prevViews = 0;
    let prevSettled = 0;
    let prevUnbilled = 0;
    let republish = false;
    let prevStatus = "paused";
    let prevExtra = {
      advertiserId,
      publisherId,
      cpmPrice: Number(channel.cpmPrice || CONFIG.MIN_CPM_PRICE),
      publishedAt: nowTs
    };

    if (logRes.rows.length > 0) {
      const rawLog = logRes.rows[0];
      const existingData = mapPostLogRow(rawLog);
      const existingStatus = String(existingData.status || "").toLowerCase();

      if (existingStatus === "published" && existingData.messageId) {
        return {
          acquired: false,
          reason: "already_published",
          error: `Post already published (messageId=${existingData.messageId})`
        };
      }

      if (
        existingStatus === "publishing" &&
        nowTs - Number(existingData.publishingStartedAt || 0) < 60000
      ) {
        return {
          acquired: false,
          reason: "publish_in_progress",
          error: "Another publish operation is currently in progress"
        };
      }

      prevExtra = parseJsonSafe(rawLog.extra, {});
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

    const lockExtra = {
      ...prevExtra,
      advertiserId,
      publisherId,
      cpmPrice: Number(channel.cpmPrice || CONFIG.MIN_CPM_PRICE),
      previousRunViews: prevViews,
      countedViews: prevViews,
      trackedViews: prevViews,
      settledAmount: prevSettled,
      unbilledCostUsd: prevUnbilled,
      publishingStartedAt: nowTs,
      updatedAt: nowTs
    };

    await query(
      `INSERT INTO ${Tables.POST_LOGS} (
        id, campaign_id, channel_id, chat_id, message_id, views, earned_usd, status, extra, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, NULL, $5, $6, 'publishing', $7::jsonb, NOW(), NOW())
      ON CONFLICT (id) DO UPDATE SET
        status = 'publishing',
        extra = EXCLUDED.extra,
        updated_at = NOW()`,
      [logId, campaign.id, channel.id, String(channel.chatId), prevViews, prevSettled, JSON.stringify(lockExtra)],
      client
    );

    return {
      acquired: true,
      isRepublish: republish,
      prevStatus,
      preservedPreviousViews: prevViews,
      preservedSettledAmount: prevSettled,
      preservedUnbilledCostUsd: prevUnbilled,
      baseExtra: lockExtra
    };
  });

  if (!lockOutcome.acquired) {
    return {
      ok: false,
      reason: lockOutcome.reason,
      error: lockOutcome.error || lockOutcome.reason
    };
  }

  const {
    isRepublish,
    prevStatus,
    preservedPreviousViews,
    preservedSettledAmount,
    preservedUnbilledCostUsd,
    baseExtra
  } = lockOutcome;

  const formattedText = formatAdvertiserPost(campaign, publisherId);
  const rawButtonText = String(campaign.buttonText || "").trim();
  const fallbackReferralUrl = buildReferralLink(publisherId);
  const candidateButtonUrl = String(campaign.buttonUrl || "").trim();

  let resolvedButtonUrl = "";
  if (rawButtonText) {
    if (isValidTelegramButtonUrl(candidateButtonUrl)) {
      resolvedButtonUrl = candidateButtonUrl;
    } else {
      if (candidateButtonUrl) {
        console.warn(
          `[TG-Ads publishCampaignToChannel invalid buttonUrl] (campaign=${campaign.id}, channel=${channel.id}): "${candidateButtonUrl}" is invalid; falling back to referral link.`
        );
      }
      if (isValidTelegramButtonUrl(fallbackReferralUrl)) {
        resolvedButtonUrl = fallbackReferralUrl;
      } else {
        console.warn(
          `[TG-Ads publishCampaignToChannel invalid fallback buttonUrl] (campaign=${campaign.id}, channel=${channel.id}): "${fallbackReferralUrl}" is invalid; omitting inline button.`
        );
      }
    }
  }

  const replyMarkup =
    rawButtonText && resolvedButtonUrl
      ? {
          inline_keyboard: [
            [
              {
                text: rawButtonText,
                url: resolvedButtonUrl
              }
            ]
          ]
        }
      : undefined;

  const hasValidMediaUrl = Boolean(campaign.mediaUrl && isValidMediaUrl(campaign.mediaUrl));
  if (campaign.mediaUrl && !hasValidMediaUrl) {
    console.warn(
      `[TG-Ads publishCampaignToChannel invalid mediaUrl] (campaign=${campaign.id}, channel=${channel.id}): "${campaign.mediaUrl}" is invalid or unsafe; sending text post instead.`
    );
  }

  let sentMessage;
  try {
    if (campaign.mediaType === "photo" && hasValidMediaUrl) {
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
    } else if (campaign.mediaType === "video" && hasValidMediaUrl) {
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
    const errMsg = sendErr?.message || String(sendErr);
    console.error(
      `[TG-Ads publishCampaignToChannel telegramApi error] (campaign=${campaign.id}, channel=${channel.id}, chat=${channel.chatId}):`,
      errMsg
    );
    const revertExtra = {
      ...baseExtra,
      publishingStartedAt: null,
      lastPublishError: errMsg,
      updatedAt: Date.now()
    };
    await query(
      `UPDATE ${Tables.POST_LOGS} SET status = $2, extra = $3::jsonb, updated_at = NOW() WHERE id = $1`,
      [logId, prevStatus, JSON.stringify(revertExtra)]
    ).catch((revertErr) => {
      console.error(
        `[TG-Ads publishCampaignToChannel revert error] (log=${logId}):`,
        revertErr?.message || revertErr
      );
    });
    return {
      ok: false,
      reason: "telegram_send_failed",
      error: errMsg
    };
  }

  const nowTs = Date.now();
  const originalBotAdSnapshot = saveOriginalBotAdSnapshot(sentMessage, {
    logId,
    campaignId: campaign.id,
    channelId: channel.id,
    advertiserId,
    publisherId,
    chatId: String(channel.chatId),
    messageId: String(sentMessage?.message_id ?? ""),
    formattedText,
    protectionStatus:
      typeof sentMessage?.has_protected_content === "boolean"
        ? sentMessage.has_protected_content
          ? "protected"
          : "unprotected"
        : "protected",
    capturedAt: nowTs
  });

  const publishedExtra = {
    ...baseExtra,
    advertiserId,
    publisherId,
    cpmPrice: Number(channel.cpmPrice || CONFIG.MIN_CPM_PRICE),
    previousRunViews: preservedPreviousViews,
    countedViews: preservedPreviousViews,
    trackedViews: preservedPreviousViews,
    settledAmount: preservedSettledAmount,
    unbilledCostUsd: preservedUnbilledCostUsd,
    deletedFromChannel: false,
    earningsBlocked: false,
    earningsBlockedReason: null,
    violationStatus: null,
    originalBotAd: originalBotAdSnapshot,
    originalTextOrCaption: originalBotAdSnapshot?.originalTextOrCaption ?? formattedText,
    protectionStatus: originalBotAdSnapshot?.protectionStatus ?? "protected",
    sentByBot: true,
    publishingStartedAt: null,
    lastPublishError: null,
    publishedAt: baseExtra.publishedAt || nowTs,
    lastCheckedAt: nowTs,
    lastViewSyncAt: nowTs,
    updatedAt: nowTs
  };

  await query(
    `UPDATE ${Tables.POST_LOGS}
     SET message_id = $2,
         views = $3,
         earned_usd = $4,
         status = 'published',
         extra = $5::jsonb,
         updated_at = NOW()
     WHERE id = $1`,
    [
      logId,
      String(sentMessage.message_id),
      preservedPreviousViews,
      preservedSettledAmount,
      JSON.stringify(publishedExtra)
    ]
  );

  if (!skipStatsSync) {
    await syncCampaignPublishedStats(campaign.id);
    await query(
      `UPDATE ${Tables.CAMPAIGNS} SET updated_at = $2 WHERE id = $1`,
      [campaign.id, nowTs]
    );
  }

  if (publisherId) {
    await sendSystemNotification(
      publisherId,
      isRepublish ? "إعادة نشر إعلان في قناتك عبر TG-Ads" : "نشر إعلان جديد في قناتك عبر TG-Ads",
      `تم نشر الحملة "${campaign.title}" في قناة ${channel.title} مع حماية المحتوى وربط الإحالة.`,
      "campaign"
    ).catch((notifErr) => {
      console.error(
        `[TG-Ads publishCampaignToChannel notification error] (publisher=${publisherId}, campaign=${campaign.id}):`,
        notifErr?.message || notifErr
      );
    });
  }

  return {
    ok: true,
    messageId: sentMessage.message_id,
    originalBotAd: originalBotAdSnapshot
  };
}

function normalizeChannelIdentifier(rawVal) {
  return String(rawVal || "")
    .trim()
    .replace(/^@/, "")
    .toLowerCase();
}

function matchesSpecificChannel(specificIds, ch) {
  if (!Array.isArray(specificIds) || specificIds.length === 0) return false;
  const candidateIdentifiers = new Set(
    [ch?.id, ch?.chatId, ch?.username]
      .map(normalizeChannelIdentifier)
      .filter(Boolean)
  );
  return specificIds.some((id) => {
    const normId = normalizeChannelIdentifier(id);
    return normId && candidateIdentifiers.has(normId);
  });
}

function normalizePriceRange(rawMin, rawMax, defaultMin, defaultMax) {
  let minVal = Number(rawMin);
  let maxVal = Number(rawMax);
  const hasMin = Number.isFinite(minVal);
  const hasMax = Number.isFinite(maxVal);

  if (!hasMin && !hasMax) {
    return { minPrice: Number(defaultMin), maxPrice: Number(defaultMax), swapped: false };
  }
  if (!hasMin && hasMax) {
    minVal = Number(defaultMin);
    if (minVal > maxVal) {
      minVal = Math.min(Number(defaultMin), maxVal);
    }
    return { minPrice: minVal, maxPrice: maxVal, swapped: false };
  }
  if (hasMin && !hasMax) {
    maxVal = Math.max(Number(defaultMax), minVal);
    return { minPrice: minVal, maxPrice: maxVal, swapped: false };
  }

  if (minVal > maxVal) {
    return { minPrice: maxVal, maxPrice: minVal, swapped: true };
  }
  return { minPrice: minVal, maxPrice: maxVal, swapped: false };
}

export async function dispatchCampaign(campaignInput) {
  let campaign = toPlainCampaign(campaignInput);
  if (campaign?.id && (!campaign.status || campaign.budgetUsd === undefined)) {
    const freshRes = await query(
      `SELECT * FROM ${Tables.CAMPAIGNS} WHERE id = $1 LIMIT 1`,
      [campaign.id]
    );
    if (freshRes.rows.length > 0) {
      campaign = mapCampaignRow(freshRes.rows[0]);
    }
  }

  if (!campaign?.id) {
    return {
      eligibleChannelsCount: 0,
      publishedChannelsCount: 0,
      reason: "invalid_campaign",
      failures: []
    };
  }

  const statusLower = String(campaign.status || "").toLowerCase();
  const budgetUsd = roundMoney(campaign.budgetUsd ?? 0);
  const spentUsd = roundMoney(campaign.spentUsd ?? 0);
  const remainingBudget = Number(
    campaign.remainingBudgetUsd ?? Math.max(0, budgetUsd - spentUsd)
  );

  if (statusLower !== "active") {
    return {
      eligibleChannelsCount: 0,
      publishedChannelsCount: 0,
      reason: "campaign_not_active",
      error: `Campaign "${campaign.id}" status is "${campaign.status || "unknown"}"`,
      failures: []
    };
  }

  if (budgetUsd > 0 && remainingBudget <= 0) {
    return {
      eligibleChannelsCount: 0,
      publishedChannelsCount: 0,
      reason: "budget_exhausted",
      error: `Campaign "${campaign.id}" remaining budget is ${remainingBudget}`,
      failures: []
    };
  }

  const t = campaign.targeting || {};

  if (
    budgetUsd > 0 &&
    (!campaign.budgetRewardStatus || campaign.budgetRewardAmountUsd === undefined)
  ) {
    await initializeCampaignBudgetReward(campaign.id, budgetUsd).catch((err) => {
      console.error(
        `[TG-Ads dispatchCampaign initializeCampaignBudgetReward Error] (${campaign.id}):`,
        err?.message || err
      );
    });
  }

  const specificIds = Array.isArray(t.specificChannelIds)
    ? t.specificChannelIds
    : Array.isArray(campaign.selectedChannelIds)
      ? campaign.selectedChannelIds
      : [];
  const hasSpecificChannels = specificIds.length > 0;
  const exclusiveSpecificOnly = Boolean(
    t.specificChannelsOnly ?? campaign.specificChannelsOnly ?? false
  );
  const hasOpenTargeting =
    Boolean(t.openTargeting || campaign.openTargeting) &&
    budgetUsd > CONFIG.OPEN_TARGETING_MIN_BUDGET;

  const { minPrice, maxPrice, swapped } = normalizePriceRange(
    t.minPrice ?? campaign.targetPriceMin,
    t.maxPrice ?? campaign.targetPriceMax,
    CONFIG.MIN_CPM_PRICE,
    CONFIG.MAX_CPM_PRICE
  );
  if (swapped) {
    console.warn(
      `[TG-Ads dispatchCampaign price range swapped] (campaign=${campaign.id}): minPrice and maxPrice were inverted; normalized to [${minPrice}, ${maxPrice}].`
    );
  }

  const langs = Array.isArray(t.languages)
    ? t.languages.map((l) => String(l || "").trim().toLowerCase()).filter(Boolean)
    : campaign.targetLanguage && campaign.targetLanguage !== "ALL" && campaign.targetLanguage !== "all"
      ? [String(campaign.targetLanguage).trim().toLowerCase()]
      : [];
  const cats = Array.isArray(t.categories)
    ? t.categories.map((c) => String(c || "").trim().toLowerCase()).filter(Boolean)
    : campaign.targetCategory && campaign.targetCategory !== "ALL" && campaign.targetCategory !== "all"
      ? [String(campaign.targetCategory).trim().toLowerCase()]
      : [];

  const approvedRes = await query(
    `SELECT id, chat_id, username, title, status, bot_has_admin, bot_is_admin,
            cpm_price, language, category, owner_id, owner_telegram_id
     FROM ${Tables.CHANNELS}
     WHERE status = 'approved'
     LIMIT $1`,
    [DEFAULT_QUERY_LIMIT]
  );

  if (approvedRes.rows.length === 0) {
    const errMsg = "No approved channels found in database";
    console.warn(`[TG-Ads dispatchCampaign] (campaign=${campaign.id}): ${errMsg}`);
    return {
      eligibleChannelsCount: 0,
      publishedChannelsCount: 0,
      reason: "no_approved_channels",
      error: errMsg,
      failures: []
    };
  }

  let eligibleChannelsCount = 0;
  let publishedChannelsCount = 0;
  const nonMatchingChannels = [];
  const failures = [];

  for (const row of approvedRes.rows) {
    const ch = mapChannelRow(row);
    const hasAdmin = Boolean(ch.botHasAdmin ?? ch.botIsAdmin);
    if (!hasAdmin || ch.status !== "approved") {
      nonMatchingChannels.push({
        channelId: ch.id,
        reason: "channel_not_eligible",
        detail: `status=${ch.status}, botHasAdmin=${hasAdmin}`
      });
      continue;
    }

    const chCpm = Number(ch.cpmPrice || CONFIG.MIN_CPM_PRICE);
    if (remainingBudget < chCpm) {
      nonMatchingChannels.push({
        channelId: ch.id,
        reason: "insufficient_budget_for_channel",
        detail: `remainingBudget=${remainingBudget}, chCpm=${chCpm}`
      });
      continue;
    }

    const matchesSpecific = hasSpecificChannels && matchesSpecificChannel(specificIds, ch);
    const matchesOpen = !exclusiveSpecificOnly && hasOpenTargeting;

    const chLang = String(ch.language || "").trim().toLowerCase();
    const chCat = String(ch.category || "").trim().toLowerCase();
    const priceInRange = chCpm >= minPrice && chCpm <= maxPrice;
    const langMatches = !langs.length || langs.includes(chLang) || langs.includes("all");
    const catMatches = !cats.length || cats.includes(chCat) || cats.includes("all");
    const matchesGeneralCriteria = priceInRange && langMatches && catMatches;

    // لا نمنع مطابقة المعايير عند وجود specificChannelIds غير مطابقة إلا إذا كان المطلوب حصراً قنوات محددة فقط
    const matchesCriteria = exclusiveSpecificOnly
      ? matchesSpecific
      : matchesSpecific || matchesOpen || matchesGeneralCriteria;

    if (!matchesCriteria) {
      const reasons = [];
      if (exclusiveSpecificOnly) {
        reasons.push("not_in_specific_channels_only");
      } else {
        if (hasSpecificChannels) reasons.push("not_in_specific_channels");
        if (!hasOpenTargeting) {
          if (!priceInRange) reasons.push(`cpm_out_of_range(${chCpm} not in [${minPrice},${maxPrice}])`);
          if (!langMatches) reasons.push(`language_mismatch(${chLang || "none"})`);
          if (!catMatches) reasons.push(`category_mismatch(${chCat || "none"})`);
        }
      }
      nonMatchingChannels.push({
        channelId: ch.id,
        reason: reasons.join(",") || "criteria_not_matched"
      });
      continue;
    }

    eligibleChannelsCount += 1;
    try {
      const publishResult = await publishCampaignToChannel(campaign, ch, {
        skipStatsSync: true
      });
      if (publishResult?.ok) {
        publishedChannelsCount += 1;
      } else {
        const failReason = publishResult?.reason || "publish_failed";
        const failError = publishResult?.error || failReason;
        console.warn(
          `[TG-Ads dispatchCampaign publish skipped/failed] (campaign=${campaign.id}, channel=${ch.id}, reason=${failReason}):`,
          failError
        );
        failures.push({
          channelId: ch.id,
          reason: failReason,
          error: failError
        });
      }
    } catch (err) {
      const errMsg = err?.message || String(err);
      console.error(
        `[TG-Ads dispatchCampaign publish error] (campaign=${campaign.id}, channel=${ch.id}):`,
        errMsg
      );
      failures.push({
        channelId: ch.id,
        reason: "unexpected_publish_error",
        error: errMsg
      });
    }
  }

  if (publishedChannelsCount > 0) {
    await syncCampaignPublishedStats(campaign.id);
    await query(
      `UPDATE ${Tables.CAMPAIGNS} SET updated_at = $2 WHERE id = $1`,
      [campaign.id, Date.now()]
    );
  }

  let reason = "dispatched";
  let error = undefined;
  if (publishedChannelsCount === 0) {
    if (eligibleChannelsCount === 0) {
      reason = exclusiveSpecificOnly ? "no_matching_specific_channels" : "no_matching_channels";
      error = `No approved eligible channels matched campaign "${campaign.id}" targeting criteria (${nonMatchingChannels.length} channels evaluated).`;
      console.warn(`[TG-Ads dispatchCampaign] (campaign=${campaign.id}) ${reason}: ${error}`);
    } else {
      reason = failures[0]?.reason || "all_publishes_failed";
      error =
        failures[0]?.error ||
        `Found ${eligibleChannelsCount} eligible channels for campaign "${campaign.id}" but 0 were published.`;
      console.warn(`[TG-Ads dispatchCampaign] (campaign=${campaign.id}) ${reason}: ${error}`);
    }
  }

  return {
    eligibleChannelsCount,
    publishedChannelsCount,
    reason,
    ...(error ? { error } : {}),
    failures,
    nonMatchingChannels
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
      `[TG-Ads syncViewsAndSettle views skipped] (log=${logId}, from=${channelChatId}, msg=${messageId}): VIEWS_CHECK_CHAT_ID is not configured.`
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
      `[TG-Ads syncViewsAndSettle forwardMessage error] (log=${logId}, checkChat=${checkChatId}, from=${channelChatId}, msg=${messageId}):`,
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
      }).catch((delErr) => {
        console.warn(
          `[TG-Ads fetchForwardedMessageViews cleanup deleteMessage error] (log=${logId}, msg=${forwarded.message_id}):`,
          delErr?.message || delErr
        );
      });
    }
  }
}

export async function syncViewsAndSettle() {
  if (!BOT_TOKEN || !sanitizeEnvId(VIEWS_CHECK_CHAT_ID)) return { syncedLogs: 0 };

  const configuredBatch = Number(VIEWS_SYNC_BATCH_SIZE) || 15;
  const batchLimit = Math.min(MAX_VIEWS_SYNC_BATCH_LIMIT, Math.max(1, configuredBatch));
  const candidatePoolLimit = Math.min(batchLimit * 2, batchLimit + 10);

  const logsRes = await query(
    `SELECT id, campaign_id, channel_id, chat_id, message_id, views, earned_usd, status, extra, updated_at
     FROM ${Tables.POST_LOGS}
     WHERE status = 'published'
     LIMIT $1`,
    [candidatePoolLimit]
  );

  if (logsRes.rows.length === 0) {
    return { syncedLogs: 0 };
  }

  let syncedLogs = 0;
  const exhaustedCampaignIds = new Set();
  const rewardUnlockedNotifications = new Map();
  const campaignCache = new Map();
  const channelCache = new Map();

  const eligibleLogs = logsRes.rows
    .map((row) => ({ rawRow: row, data: mapPostLogRow(row) }))
    .filter(({ rawRow, data }) => {
      if (!data.messageId || !data.campaignId || !data.channelId) return false;
      if (data.deletedFromChannel === true) return false;
      const extra = parseJsonSafe(rawRow.extra, {});
      if (
        extra.earningsBlocked === true ||
        String(data.status || "").toLowerCase() === "rejected_violation"
      ) {
        return false;
      }
      return true;
    })
    .sort((a, b) => {
      const aChecked = toTimeMs(a.data.lastCheckedAt ?? a.data.lastViewSyncAt ?? 0);
      const bChecked = toTimeMs(b.data.lastCheckedAt ?? b.data.lastViewSyncAt ?? 0);
      return aChecked - bChecked;
    })
    .slice(0, batchLimit);

  for (const { rawRow, data: log } of eligibleLogs) {
    const campaignId = String(log.campaignId || "").trim();
    const channelId = String(log.channelId || "").trim();
    if (!campaignId || !channelId) continue;
    if (exhaustedCampaignIds.has(campaignId)) continue;

    let campaign = campaignCache.get(campaignId);
    if (!campaign) {
      const cRes = await query(
        `SELECT id, title, status, advertiser_id, budget_usd, spent_budget_usd, remaining_budget_usd,
                budget_reward_tier_id, budget_reward_rate, budget_reward_percentage,
                budget_reward_amount_usd, budget_reward_status, budget_reward_claimed, total_views, stats
         FROM ${Tables.CAMPAIGNS}
         WHERE id = $1
         LIMIT 1`,
        [campaignId]
      );
      campaign = cRes.rows[0] ? mapCampaignRow(cRes.rows[0]) : null;
      campaignCache.set(campaignId, campaign);
    }

    let channel = channelCache.get(channelId);
    if (!channel) {
      const chRes = await query(
        `SELECT id, chat_id, status, bot_has_admin, bot_is_admin, cpm_price,
                owner_id, owner_telegram_id, total_views_delivered, total_earned
         FROM ${Tables.CHANNELS}
         WHERE id = $1
         LIMIT 1`,
        [channelId]
      );
      channel = chRes.rows[0] ? mapChannelRow(chRes.rows[0]) : null;
      channelCache.set(channelId, channel);
    }

    if (!campaign || !channel) continue;

    const campaignStatusLower = String(campaign.status || "").toLowerCase();
    const isCampaignActive = campaignStatusLower === "active";
    const isCampaignEnded = [
      "completed",
      "ended",
      "expired",
      "cancelled",
      "canceled"
    ].includes(campaignStatusLower);
    const campaignRemaining = Number(campaign.remainingBudgetUsd ?? 0);

    if (!isCampaignActive || isCampaignEnded || campaignRemaining <= 0) {
      if (campaignRemaining <= 0) {
        exhaustedCampaignIds.add(campaignId);
      }
      continue;
    }

    const channelStatusLower = String(channel.status || "").toLowerCase();
    const hasAdmin = Boolean(channel.botHasAdmin ?? channel.botIsAdmin);
    if (channelStatusLower !== "approved" || !hasAdmin || !channel.chatId) {
      continue;
    }

    const previousRunViews = Number(log.previousRunViews || 0);
    const previousRecordedViews = Number(
      log.countedViews ?? log.trackedViews ?? previousRunViews
    );
    let currentViews = previousRecordedViews;

    const { views: forwardedViews, deletedFromChannel } = await fetchForwardedMessageViews(
      channel.chatId,
      log.messageId,
      log.id
    );

    if (deletedFromChannel) {
      const baseExtra = parseJsonSafe(rawRow.extra, {});
      await query(
        `UPDATE ${Tables.POST_LOGS}
         SET status = 'deleted_by_publisher',
             extra = $2::jsonb,
             updated_at = NOW()
         WHERE id = $1`,
        [
          log.id,
          JSON.stringify({
            ...baseExtra,
            deletedFromChannel: true,
            lastCheckedAt: Date.now(),
            updatedAt: Date.now()
          })
        ]
      ).catch((delLogErr) => {
        console.error(
          `[TG-Ads syncViewsAndSettle deleted_by_publisher update error] (log=${log.id}):`,
          delLogErr?.message || delLogErr
        );
      });
      await syncCampaignPublishedStats(campaignId).catch((syncErr) => {
        console.error(
          `[TG-Ads syncViewsAndSettle syncCampaignPublishedStats error] (campaign=${campaignId}):`,
          syncErr?.message || syncErr
        );
      });
      continue;
    }

    if (typeof forwardedViews === "number") {
      const cumulativeViews = previousRunViews + forwardedViews;
      currentViews = Math.max(previousRecordedViews, cumulativeViews, currentViews);
    }

    const newViews = Math.max(0, currentViews - previousRecordedViews);
    if (newViews <= 0) continue;

    const now = new Date();
    const nowIso = now.toISOString();
    const checkTimestamp = now.getTime();
    const releaseAtIso = new Date(
      now.getTime() + config.earningsHoldHours * 60 * 60 * 1000
    ).toISOString();

    let budgetExhausted = false;
    let newlyUnlockedRewardInfo = null;
    let didSettleInTx = false;

    await withTransaction(async (client) => {
      const [logTxRes, campTxRes, chTxRes] = await Promise.all([
        query(`SELECT * FROM ${Tables.POST_LOGS} WHERE id = $1 FOR UPDATE`, [log.id], client),
        query(`SELECT * FROM ${Tables.CAMPAIGNS} WHERE id = $1 FOR UPDATE`, [campaignId], client),
        query(`SELECT * FROM ${Tables.CHANNELS} WHERE id = $1 FOR UPDATE`, [channelId], client)
      ]);

      if (logTxRes.rows.length === 0 || campTxRes.rows.length === 0 || chTxRes.rows.length === 0) {
        return;
      }

      const freshLogRaw = logTxRes.rows[0];
      const freshLogData = mapPostLogRow(freshLogRaw);
      const freshLogExtra = parseJsonSafe(freshLogRaw.extra, {});
      if (
        freshLogExtra.earningsBlocked === true ||
        String(freshLogData.status || "").toLowerCase() === "rejected_violation"
      ) {
        return;
      }

      const latestCountedViews = Number(
        freshLogData.countedViews ?? freshLogData.trackedViews ?? previousRunViews
      );
      const effectiveCurrentViews = Math.max(latestCountedViews, currentViews);
      const deltaViews = effectiveCurrentViews - latestCountedViews;
      if (deltaViews <= 0) return;

      const campData = mapCampaignRow(campTxRes.rows[0]);
      const freshCampStatus = String(campData.status || "").toLowerCase();
      const latestRemaining = Number(campData.remainingBudgetUsd ?? 0);

      if (freshCampStatus !== "active" || latestRemaining <= 0) {
        if (latestRemaining <= 0) budgetExhausted = true;
        return;
      }

      const chData = mapChannelRow(chTxRes.rows[0]);
      const totalCampaignBudget = roundMoney(campData.budgetUsd ?? 0);
      const prevSpent = roundMoney(campData.spentUsd ?? 0);

      const rewardCalc = calculateBudgetReward(
        totalCampaignBudget,
        prevSpent,
        latestRemaining <= 0
      );
      const rewardRate = roundExact(campData.budgetRewardRate ?? rewardCalc.rewardRate, 4);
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

      const advertiserId = String(campData.advertiserId || "").trim();
      const cpm = Number(chData.cpmPrice ?? CONFIG.MIN_CPM_PRICE);
      const prevUnbilled = Number(freshLogData.unbilledCostUsd || 0);
      const rawCharge = (deltaViews / 1000) * cpm + prevUnbilled;
      const desiredChargeableCost = roundMoney(rawCharge);
      const chargeableCost = roundMoney(Math.min(latestRemaining, desiredChargeableCost));
      const nextUnbilledCostUsd =
        chargeableCost > 0
          ? Math.max(0, Number((rawCharge - chargeableCost).toFixed(8)))
          : Math.max(0, Number(rawCharge.toFixed(8)));

      const txPublisherId = String(chData.ownerId || "").trim();
      let publisherData = null;
      if (txPublisherId) {
        const pubRes = await query(
          `SELECT * FROM ${Tables.USERS} WHERE telegram_user_id = $1 FOR UPDATE`,
          [txPublisherId],
          client
        );
        if (pubRes.rows.length > 0) {
          publisherData = mapUserRow(pubRes.rows[0]);
        }
      }

      let referralCommission = 0;
      let referrerId = null;
      let referrerData = null;

      if (chargeableCost > 0 && publisherData) {
        const refCandidate = publisherData.referredBy || publisherData.referredByPublisherId;
        if (refCandidate && String(refCandidate) !== txPublisherId) {
          const refRes = await query(
            `SELECT * FROM ${Tables.USERS} WHERE telegram_user_id = $1 FOR UPDATE`,
            [String(refCandidate)],
            client
          );
          if (refRes.rows.length > 0) {
            referrerId = String(refCandidate);
            referrerData = mapUserRow(refRes.rows[0]);
            referralCommission = roundMoney(chargeableCost * config.referralCommissionRate);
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

      const nextSettledAmount = roundMoney(
        Number(freshLogData.settledAmount || 0) + chargeableCost
      );
      const prevLogExtra = parseJsonSafe(freshLogRaw.extra, {});

      await query(
        `UPDATE ${Tables.POST_LOGS}
         SET views = $2,
             earned_usd = $3,
             extra = $4::jsonb,
             updated_at = NOW()
         WHERE id = $1`,
        [
          log.id,
          effectiveCurrentViews,
          nextSettledAmount,
          JSON.stringify({
            ...prevLogExtra,
            countedViews: effectiveCurrentViews,
            trackedViews: effectiveCurrentViews,
            unbilledCostUsd: nextUnbilledCostUsd,
            settledAmount: nextSettledAmount,
            lastCheckedAt: checkTimestamp,
            lastViewSyncAt: checkTimestamp,
            updatedAt: checkTimestamp
          })
        ],
        client
      );

      const nextCampTotalViews = Number(campData.totalViews || 0) + deltaViews;
      const nextCampStats = {
        ...(campData.stats || {}),
        totalViews: nextCampTotalViews,
        lastSyncAt: checkTimestamp
      };

      await query(
        `UPDATE ${Tables.CAMPAIGNS}
         SET remaining_budget_usd = $2,
             spent_budget_usd = $3,
             total_views = $4,
             stats = $5::jsonb,
             status = $6,
             budget_reward_tier_id = $7,
             budget_reward_rate = $8,
             budget_reward_percentage = $9,
             budget_reward_amount_usd = $10,
             budget_reward_status = $11,
             updated_at = $12
         WHERE id = $1`,
        [
          campaignId,
          newRemainingBudget,
          nextSpent,
          nextCampTotalViews,
          JSON.stringify(nextCampStats),
          isNowExhausted ? "paused" : campData.status,
          campData.budgetRewardTierId || rewardCalc.tierId,
          rewardRate,
          rewardPercentage,
          rewardAmountUsd,
          nextRewardStatus,
          Date.now()
        ],
        client
      );

      if (shouldUnlockReward && advertiserId) {
        if (advertiserId === txPublisherId && publisherData) {
          publisherData = {
            ...publisherData,
            claimableBudgetRewardsUsd: roundMoney(
              Number(publisherData.claimableBudgetRewardsUsd || 0) + rewardAmountUsd
            )
          };
        } else {
          const advRes = await query(
            `SELECT * FROM ${Tables.USERS} WHERE telegram_user_id = $1 FOR UPDATE`,
            [advertiserId],
            client
          );
          if (advRes.rows.length > 0) {
            const advData = mapUserRow(advRes.rows[0]);
            await query(
              `UPDATE ${Tables.USERS}
               SET claimable_budget_rewards_usd = $2,
                   updated_at = $3::timestamptz
               WHERE telegram_user_id = $1`,
              [
                advertiserId,
                roundMoney(Number(advData.claimableBudgetRewardsUsd || 0) + rewardAmountUsd),
                nowIso
              ],
              client
            );
          }
        }
      }

      await query(
        `UPDATE ${Tables.CHANNELS}
         SET total_views_delivered = $2,
             total_earned = $3,
             updated_at = $4
         WHERE id = $1`,
        [
          channelId,
          Number(chData.totalViewsDelivered || 0) + deltaViews,
          roundMoney(Number(chData.totalEarned || 0) + netPublisherEarnings),
          Date.now()
        ],
        client
      );

      if (publisherData) {
        const nextPending = roundMoney(
          (publisherData.pendingEarningsUsd || 0) + netPublisherEarnings
        );
        const nextTotalEarned = roundMoney(
          (publisherData.totalEarnedUsd || 0) + netPublisherEarnings
        );
        const nextClaimableRewards = roundMoney(publisherData.claimableBudgetRewardsUsd || 0);

        await query(
          `UPDATE ${Tables.USERS}
           SET pending_earnings_usd = $2,
               total_earned_usd = $3,
               claimable_budget_rewards_usd = $4,
               updated_at = $5::timestamptz
           WHERE telegram_user_id = $1`,
          [txPublisherId, nextPending, nextTotalEarned, nextClaimableRewards, nowIso],
          client
        );

        if (chargeableCost > 0 && netPublisherEarnings > 0) {
          const holdId = generateId("hold");
          const holdRec = createEarningHoldRecord({
            id: holdId,
            userId: txPublisherId,
            sourceType: "ad_payout",
            sourceId: log.id,
            grossAmountUsd: chargeableCost,
            commissionPaidUsd: referralCommission,
            netAmountUsd: netPublisherEarnings,
            released: false,
            earnedAt: nowIso,
            releaseAt: releaseAtIso
          });

          await query(
            `INSERT INTO ${Tables.EARNING_HOLDS} (
              id, user_id, source_type, source_id, gross_amount_usd, commission_paid_usd,
              net_amount_usd, released, earned_at, release_at, released_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, FALSE, $8::timestamptz, $9::timestamptz, NULL)`,
            [
              holdRec.id,
              holdRec.userId,
              holdRec.sourceType,
              holdRec.sourceId,
              holdRec.grossAmountUsd,
              holdRec.commissionPaidUsd,
              holdRec.netAmountUsd,
              holdRec.earnedAt,
              holdRec.releaseAt
            ],
            client
          );

          const pubTxId = generateId("tx");
          const pubTxRec = createTransactionRecord({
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
          });

          await query(
            `INSERT INTO ${Tables.TRANSACTIONS} (
              id, user_id, wallet_type, type, status, amount_usd, fee_usd, net_amount_usd,
              network, address, txid, campaign_id, reward_claim_id, from_user_id, notes,
              created_at, updated_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::timestamptz, $17::timestamptz)`,
            [
              pubTxRec.id,
              pubTxRec.userId,
              pubTxRec.walletType,
              pubTxRec.type,
              pubTxRec.status,
              pubTxRec.amountUsd,
              pubTxRec.feeUsd,
              pubTxRec.netAmountUsd,
              pubTxRec.network,
              pubTxRec.address,
              pubTxRec.txid,
              pubTxRec.campaignId,
              pubTxRec.rewardClaimId,
              pubTxRec.fromUserId,
              pubTxRec.notes,
              nowIso,
              nowIso
            ],
            client
          );
        }
      }

      if (chargeableCost > 0 && referrerData && referrerId && referralCommission > 0) {
        const nextRefPending = roundMoney(
          (referrerData.pendingEarningsUsd || 0) + referralCommission
        );
        const nextRefTotal = roundMoney(
          (referrerData.referralEarningsUsd || 0) + referralCommission
        );
        const nextRefEarned = roundMoney(
          (referrerData.totalEarnedUsd || 0) + referralCommission
        );

        await query(
          `UPDATE ${Tables.USERS}
           SET pending_earnings_usd = $2,
               referral_earnings_usd = $3,
               total_earned_usd = $4,
               updated_at = $5::timestamptz
           WHERE telegram_user_id = $1`,
          [referrerId, nextRefPending, nextRefTotal, nextRefEarned, nowIso],
          client
        );

        const refHoldId = generateId("hold");
        const refHoldRec = createEarningHoldRecord({
          id: refHoldId,
          userId: referrerId,
          sourceType: "referral_commission",
          sourceId: log.id,
          grossAmountUsd: referralCommission,
          commissionPaidUsd: 0,
          netAmountUsd: referralCommission,
          released: false,
          earnedAt: nowIso,
          releaseAt: releaseAtIso
        });

        await query(
          `INSERT INTO ${Tables.EARNING_HOLDS} (
            id, user_id, source_type, source_id, gross_amount_usd, commission_paid_usd,
            net_amount_usd, released, earned_at, release_at, released_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, FALSE, $8::timestamptz, $9::timestamptz, NULL)`,
          [
            refHoldRec.id,
            refHoldRec.userId,
            refHoldRec.sourceType,
            refHoldRec.sourceId,
            refHoldRec.grossAmountUsd,
            refHoldRec.commissionPaidUsd,
            refHoldRec.netAmountUsd,
            refHoldRec.earnedAt,
            refHoldRec.releaseAt
          ],
          client
        );

        const refTxId = generateId("tx");
        const refTxRec = createTransactionRecord({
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
        });

        await query(
          `INSERT INTO ${Tables.TRANSACTIONS} (
            id, user_id, wallet_type, type, status, amount_usd, fee_usd, net_amount_usd,
            network, address, txid, campaign_id, reward_claim_id, from_user_id, notes,
            created_at, updated_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::timestamptz, $17::timestamptz)`,
          [
            refTxRec.id,
            refTxRec.userId,
            refTxRec.walletType,
            refTxRec.type,
            refTxRec.status,
            refTxRec.amountUsd,
            refTxRec.feeUsd,
            refTxRec.netAmountUsd,
            refTxRec.network,
            refTxRec.address,
            refTxRec.txid,
            refTxRec.campaignId,
            refTxRec.rewardClaimId,
            refTxRec.fromUserId,
            refTxRec.notes,
            nowIso,
            nowIso
          ],
          client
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

      didSettleInTx = true;
    });

    if (didSettleInTx) {
      syncedLogs += 1;
      campaignCache.delete(campaignId);
      channelCache.delete(channelId);
    }

    if (newlyUnlockedRewardInfo && newlyUnlockedRewardInfo.campaignId) {
      rewardUnlockedNotifications.set(
        newlyUnlockedRewardInfo.campaignId,
        newlyUnlockedRewardInfo
      );
    }

    if (budgetExhausted && campaignId) {
      exhaustedCampaignIds.add(campaignId);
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
        `[TG-Ads syncViewsAndSettle reward notification Error] (${rewardInfo.campaignId}):`,
        notifyErr?.message || notifyErr
      );
    }
  }

  return { syncedLogs };
}
