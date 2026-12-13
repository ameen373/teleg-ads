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

function normalizeBaseUrl(baseUrl = "") {
  const candidate =
    String(baseUrl || "").trim() ||
    String(
      config?.appBaseUrl ||
        config?.appUrl ||
        config?.publicUrl ||
        config?.baseUrl ||
        ""
    ).trim() ||
    String(
      process.env.APP_BASE_URL ||
        process.env.PUBLIC_BASE_URL ||
        process.env.APP_URL ||
        process.env.PUBLIC_URL ||
        process.env.BASE_URL ||
        ""
    ).trim();

  if (!candidate) return "";
  try {
    const parsed = new URL(candidate);
    return parsed.origin + parsed.pathname.replace(/\/+$/, "");
  } catch {
    return candidate.replace(/\/+$/, "");
  }
}

function toAbsoluteMediaUrl(mediaUrl = "", baseUrl = "") {
  const raw = String(mediaUrl || "").trim();
  if (!raw) return "";
  if (/^https?:\/\//i.test(raw)) return raw;
  const normalizedBase = normalizeBaseUrl(baseUrl);
  if (!normalizedBase) return raw;
  return `${normalizedBase}${raw.startsWith("/") ? "" : "/"}${raw}`;
}

export function buildCampaignPreviewUrl(campaignId, baseUrl = "", publisherId = "") {
  const safeId = encodeURIComponent(String(campaignId || "").trim());
  const relativePath = `/api/campaigns/${safeId}/preview`;
  const normalizedBase = normalizeBaseUrl(baseUrl);
  const fullUrl = normalizedBase ? `${normalizedBase}${relativePath}` : relativePath;

  const cleanPublisherId = String(publisherId || "").trim();
  if (!cleanPublisherId) return fullUrl;
  const sep = fullUrl.includes("?") ? "&" : "?";
  return `${fullUrl}${sep}ref=${encodeURIComponent(cleanPublisherId)}`;
}

export async function getCampaignPreviewData(campaignId, baseUrl = "") {
  const safeId = String(campaignId || "").trim();
  if (!safeId) return null;

  const campRes = await query(
    `SELECT * FROM ${Tables.CAMPAIGNS} WHERE id = $1 LIMIT 1`,
    [safeId]
  );
  if (campRes.rows.length === 0) return null;

  const campaign = mapCampaignRow(campRes.rows[0]);
  const rawText = String(campaign.adText || campaign.postText || campaign.content || "").trim();
  const title = String(campaign.title || rawText || "إعلان ممول").trim().slice(0, 120);
  const description = (rawText || title).slice(0, 260);
  const previewUrl = buildCampaignPreviewUrl(campaign.id, baseUrl);
  const imageUrl =
    campaign.mediaType === "photo" && campaign.mediaUrl
      ? toAbsoluteMediaUrl(campaign.mediaUrl, baseUrl)
      : toAbsoluteMediaUrl(campaign.mediaUrl || "", baseUrl);

  const fallbackTargetUrl =
    String(campaign.buttonUrl || "").trim() ||
    buildReferralLink(campaign.advertiserId || "") ||
    normalizeBaseUrl(baseUrl) ||
    "/";

  return {
    id: campaign.id,
    status: String(campaign.status || "active"),
    siteName: String(
      config?.appName || config?.miniAppShortName || process.env.APP_NAME || "TG-Ads"
    ).trim(),
    title,
    description,
    imageUrl,
    mediaType: String(campaign.mediaType || "none"),
    buttonText: String(campaign.buttonText || "Open").trim(),
    targetUrl: fallbackTargetUrl,
    previewUrl,
    advertiserId: String(campaign.advertiserId || "").trim()
  };
}

export async function recordCampaignClick(campaignId, meta = {}) {
  const safeId = String(campaignId || "").trim();
  if (!safeId) {
    return { recorded: false, clicks: 0 };
  }

  const nowTs = Date.now();
  const nowIso = new Date(nowTs).toISOString();
  const clickId = generateId("clk");
  const userAgent = String(meta.userAgent || "").slice(0, 500);
  const ipAddress = String(meta.ipAddress || meta.ip || "").slice(0, 100);
  const referer = String(meta.referer || "").slice(0, 500);
  const targetUrl = String(meta.targetUrl || "").slice(0, 1000);

  return withTransaction(async (client) => {
    const campRes = await query(
      `SELECT id, stats FROM ${Tables.CAMPAIGNS} WHERE id = $1 FOR UPDATE`,
      [safeId],
      client
    );
    if (campRes.rows.length === 0) {
      return { recorded: false, clicks: 0 };
    }

    const prevStats = parseJsonSafe(campRes.rows[0].stats, {});
    const currentClicks = Number(prevStats.clicks ?? prevStats.totalClicks ?? 0);
    const nextClicks = (Number.isFinite(currentClicks) ? currentClicks : 0) + 1;

    const nextStats = {
      ...prevStats,
      clicks: nextClicks,
      totalClicks: nextClicks,
      lastClickAt: nowTs
    };

    await query(
      `UPDATE ${Tables.CAMPAIGNS}
       SET stats = $2::jsonb,
           updated_at = $3
       WHERE id = $1`,
      [safeId, JSON.stringify(nextStats), nowTs],
      client
    );

    if (Tables.CAMPAIGN_CLICKS) {
      await query(
        `INSERT INTO ${Tables.CAMPAIGN_CLICKS} (
          id, campaign_id, target_url, user_agent, ip_address, referer, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz)`,
        [clickId, safeId, targetUrl, userAgent, ipAddress, referer, nowIso],
        client
      ).catch(() => {});
    }

    return {
      recorded: true,
      clickId,
      clicks: nextClicks
    };
  });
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
  if (!safeCampaignId) return { removedCount: 0, deletedLogsCount: 0 };

  const logsRes = await query(
    `SELECT * FROM ${Tables.POST_LOGS} WHERE campaign_id = $1 LIMIT $2`,
    [safeCampaignId, DEFAULT_QUERY_LIMIT]
  );

  let removedCount = 0;
  let deletedLogsCount = 0;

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
        console.error(
          `[TG-Ads removeCampaignPostsFromChannels deleteMessage Error] (${safeCampaignId} / ${chatId}):`,
          err.message
        );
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

  return { removedCount, deletedLogsCount };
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
  if (!BOT_TOKEN) return { ok: false, reason: "bot_not_configured" };

  const campaign = toPlainCampaign(campaignInput);
  const channel = toPlainChannel(channelInput);
  if (!campaign?.id || !channel?.id) {
    return { ok: false, reason: "invalid_entities" };
  }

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

  const logId = `${campaign.id}_${channel.id}`;
  const publisherId = String(channel.ownerId || channel.ownerTelegramId || "");
  const advertiserId = String(campaign.advertiserId || campaign.advertiserTelegramId || "");

  const lockOutcome = await withTransaction(async (client) => {
    const [campRes, logRes] = await Promise.all([
      query(`SELECT * FROM ${Tables.CAMPAIGNS} WHERE id = $1 FOR UPDATE`, [campaign.id], client),
      query(`SELECT * FROM ${Tables.POST_LOGS} WHERE id = $1 FOR UPDATE`, [logId], client)
    ]);

    if (campRes.rows.length === 0) {
      return { acquired: false, reason: "campaign_not_found" };
    }

    const freshCamp = mapCampaignRow(campRes.rows[0]);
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
        return { acquired: false, reason: "already_published" };
      }

      if (
        existingStatus === "publishing" &&
        nowTs - Number(existingData.publishingStartedAt || 0) < 60000
      ) {
        return { acquired: false, reason: "publish_in_progress" };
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
    return { ok: false, reason: lockOutcome.reason };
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
  const previewUrl = buildCampaignPreviewUrl(campaign.id, options?.baseUrl || "", publisherId);
  const hasAbsolutePreviewUrl = /^https?:\/\//i.test(previewUrl);
  const textWithPreview =
    hasAbsolutePreviewUrl && !formattedText.includes(previewUrl)
      ? `${formattedText}\n\n${previewUrl}`
      : formattedText;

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
        formData.append("protect_content", "true");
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
          protect_content: true,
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
        formData.append("protect_content", "true");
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
          protect_content: true,
          ...(replyMarkup ? { reply_markup: replyMarkup } : {})
        });
      }
    } else {
      sentMessage = await telegramApi("sendMessage", {
        chat_id: channel.chatId,
        text: textWithPreview,
        parse_mode: "HTML",
        protect_content: true,
        link_preview_options: {
          is_disabled: false,
          prefer_large_media: true,
          show_above_text: true,
          ...(hasAbsolutePreviewUrl ? { url: previewUrl } : {})
        },
        ...(replyMarkup ? { reply_markup: replyMarkup } : {})
      });
    }
  } catch (sendErr) {
    const revertExtra = {
      ...baseExtra,
      publishingStartedAt: null,
      updatedAt: Date.now()
    };
    await query(
      `UPDATE ${Tables.POST_LOGS} SET status = $2, extra = $3::jsonb, updated_at = NOW() WHERE id = $1`,
      [logId, prevStatus, JSON.stringify(revertExtra)]
    ).catch(() => {});
    throw sendErr;
  }

  const nowTs = Date.now();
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
    publishingStartedAt: null,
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

function matchesSpecificChannel(specificIds, ch) {
  if (!Array.isArray(specificIds) || specificIds.length === 0) return false;
  const candidateIdentifiers = new Set(
    [ch?.id, ch?.chatId, ch?.username]
      .map(normalizeChannelIdentifier)
      .filter(Boolean)
  );
  return specificIds.some((id) => candidateIdentifiers.has(normalizeChannelIdentifier(id)));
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
    return { eligibleChannelsCount: 0, publishedChannelsCount: 0 };
  }

  const statusLower = String(campaign.status || "").toLowerCase();
  const budgetUsd = roundMoney(campaign.budgetUsd ?? 0);
  const spentUsd = roundMoney(campaign.spentUsd ?? 0);
  const remainingBudget = Number(
    campaign.remainingBudgetUsd ?? Math.max(0, budgetUsd - spentUsd)
  );

  if (statusLower !== "active" || (budgetUsd > 0 && remainingBudget <= 0)) {
    return { eligibleChannelsCount: 0, publishedChannelsCount: 0 };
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
  const hasOpenTargeting =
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

  if (specificIds.length === 0 && !hasOpenTargeting && minPrice > maxPrice) {
    return { eligibleChannelsCount: 0, publishedChannelsCount: 0 };
  }

  const approvedRes = await query(
    `SELECT id, chat_id, username, title, status, bot_has_admin, bot_is_admin,
            cpm_price, language, category, owner_id, owner_telegram_id
     FROM ${Tables.CHANNELS}
     WHERE status = 'approved'
     LIMIT $1`,
    [DEFAULT_QUERY_LIMIT]
  );

  if (approvedRes.rows.length === 0) {
    return { eligibleChannelsCount: 0, publishedChannelsCount: 0 };
  }

  let eligibleChannelsCount = 0;
  let publishedChannelsCount = 0;

  for (const row of approvedRes.rows) {
    const ch = mapChannelRow(row);
    const hasAdmin = Boolean(ch.botHasAdmin ?? ch.botIsAdmin);
    if (!hasAdmin || ch.status !== "approved") continue;

    const chCpm = Number(ch.cpmPrice || CONFIG.MIN_CPM_PRICE);
    if (remainingBudget < chCpm) continue;

    const matchesSpecific = matchesSpecificChannel(specificIds, ch);
    const matchesOpen = hasOpenTargeting;

    const matchesCriteria =
      specificIds.length === 0 &&
      chCpm >= minPrice &&
      chCpm <= maxPrice &&
      (!langs.length || langs.includes(ch.language)) &&
      (!cats.length || cats.includes(ch.category));

    if (matchesSpecific || matchesOpen || matchesCriteria) {
      eligibleChannelsCount += 1;
      try {
        const publishResult = await publishCampaignToChannel(campaign, ch, {
          skipStatsSync: true
        });
        if (publishResult?.ok) {
          publishedChannelsCount += 1;
        }
      } catch (err) {
        console.error(
          `[TG-Ads dispatchCampaign publish error] (campaign=${campaign.id}, channel=${ch.id}):`,
          err?.message || err
        );
      }
    }
  }

  if (publishedChannelsCount > 0) {
    await syncCampaignPublishedStats(campaign.id);
    await query(
      `UPDATE ${Tables.CAMPAIGNS} SET updated_at = $2 WHERE id = $1`,
      [campaign.id, Date.now()]
    );
  }

  return { eligibleChannelsCount, publishedChannelsCount };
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
      }).catch(() => {});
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
    .filter(({ data }) => {
      if (!data.messageId || !data.campaignId || !data.channelId) return false;
      if (data.deletedFromChannel === true) return false;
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
      ).catch(() => {});
      await syncCampaignPublishedStats(campaignId).catch(() => {});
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
        const advRes = await query(
          `SELECT * FROM ${Tables.USERS} WHERE telegram_user_id = $1 FOR UPDATE`,
          [advertiserId],
          client
        );
        if (advRes.rows.length > 0) {
          const advData = mapUserRow(advRes.rows[0]);
          const nextClaimableRewards = roundMoney(
            Number(advData.claimableBudgetRewardsUsd || 0) + rewardAmountUsd
          );
          await query(
            `UPDATE ${Tables.USERS}
             SET claimable_budget_rewards_usd = $2,
                 updated_at = $3::timestamptz
             WHERE telegram_user_id = $1`,
            [advertiserId, nextClaimableRewards, nowIso],
            client
          );
          if (advertiserId === txPublisherId && publisherData) {
            publisherData = {
              ...publisherData,
              claimableBudgetRewardsUsd: nextClaimableRewards
            };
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

        await query(
          `UPDATE ${Tables.USERS}
           SET pending_earnings_usd = $2,
               total_earned_usd = $3,
               updated_at = $4::timestamptz
           WHERE telegram_user_id = $1`,
          [txPublisherId, nextPending, nextTotalEarned, nowIso],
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
