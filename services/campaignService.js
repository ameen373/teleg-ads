// services/campaignService.js
import path from "path";
import {
  CONFIG,
  TRANSACTION_TYPES,
  TRANSACTION_STATUS,
  BUDGET_REWARD_STATUS,
  roundMoney,
  roundExact,
  calculatePublisherCommission,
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
  TG_RATE_LIMIT_CONFIG,
  sanitizeEnvId
} from "../config/envConfig.js";
import { query, withTransaction, Tables } from "../config/neonConfig.js";
import { mimeTypesByExt } from "../middlewares/errorMiddleware.js";
import {
  telegramApi,
  safeDeleteTelegramMessage
} from "../bot/telegramBot.js";
import { sendSystemNotification } from "../bot/botNotifications.js";
import {
  buildReferralLink,
  formatAdvertiserPost
} from "./referralService.js";
import {
  buildQuickAdInlineButtons,
  buildQuickAdPayload,
  formatQuickAdCaption,
  normalizeQuickAdPreviewPayload,
  sanitizeCustomCtaLabel
} from "./quickAdFormatterService.js";
import {
  generateId,
  toTimeMs,
  sortByCreatedAtDesc
} from "./walletService.js";

const DEFAULT_QUERY_LIMIT = 50;
const MAX_VIEWS_SYNC_BATCH_LIMIT = 6;
const MAX_FORWARD_VIEW_RETRIES = 1;
const FORWARD_VIEW_RETRY_DELAY_MS = 600;
const EMBED_VIEWS_FETCH_TIMEOUT_MS = Math.min(
  3500,
  Math.max(1000, Number(TG_RATE_LIMIT_CONFIG.requestTimeoutMs || 3500))
);
const EMBED_USER_AGENT =
  "Mozilla/5.0 (compatible; TGAds-ViewsSync/1.0; +https://t.me)";

const VIEW_CACHE_TTL_MS = Math.max(
  60000,
  Number(TG_RATE_LIMIT_CONFIG.cacheTtlMs || 30000) * 4
);
const VIEW_CACHE_MAX_ENTRIES = Math.min(
  2500,
  Number(TG_RATE_LIMIT_CONFIG.cacheMaxEntries || 2000)
);
const MIN_LOG_RESYNC_INTERVAL_MS = 15 * 60 * 1000;
const BATCH_INTER_ITEM_DELAY_MS = Math.max(
  50,
  Number(TG_RATE_LIMIT_CONFIG.batchDelayMs || 150)
);
const SYNC_TIME_BUDGET_MS = Math.max(
  8000,
  Number(TG_RATE_LIMIT_CONFIG.syncBudgetMs || 20000)
);
const SYNC_BUDGET_SAFETY_MARGIN_MS = 2000;

const viewFetchCache = new Map();
const viewCooldowns = new Map();
const inFlightViewFetches = new Map();

function sleepMs(ms) {
  const delay = Math.max(0, Number(ms) || 0);
  return new Promise((resolve) => setTimeout(resolve, delay));
}

function pruneBoundedMap(map, maxEntries, now = Date.now()) {
  for (const [key, entry] of map.entries()) {
    const expiresAt = typeof entry === "number" ? entry : entry?.expiresAt;
    if (!expiresAt || expiresAt <= now) {
      map.delete(key);
    }
  }
  while (map.size > maxEntries) {
    const oldestKey = map.keys().next().value;
    if (!oldestKey) break;
    map.delete(oldestKey);
  }
}

function getViewCooldownRemainingMs(key) {
  const now = Date.now();
  pruneBoundedMap(viewCooldowns, VIEW_CACHE_MAX_ENTRIES, now);
  const expiresAt = viewCooldowns.get(key);
  if (!expiresAt || expiresAt <= now) return 0;
  return expiresAt - now;
}

function recordViewCooldownFromError(key, err) {
  const code = err?.code ?? err?.statusCode;
  const msg = String(err?.message || "");
  if (code !== 429 && !/429|too many requests|retry after/i.test(msg)) {
    return 0;
  }
  const match = msg.match(/retry after (\d+)/i);
  const rawSec = Number(err?.retryAfter) || (match && match[1] ? Number(match[1]) : 0);
  const clampedSec = Math.min(
    Number(TG_RATE_LIMIT_CONFIG.maxRetryAfterSeconds || 60),
    Math.max(Number(TG_RATE_LIMIT_CONFIG.defaultRetryAfterSeconds || 2), rawSec || 5)
  );
  viewCooldowns.set(key, Date.now() + clampedSec * 1000);
  pruneBoundedMap(viewCooldowns, VIEW_CACHE_MAX_ENTRIES);
  return clampedSec;
}

function getCachedViewResult(key) {
  const now = Date.now();
  pruneBoundedMap(viewFetchCache, VIEW_CACHE_MAX_ENTRIES, now);
  const entry = viewFetchCache.get(key);
  if (!entry || entry.expiresAt <= now) return null;
  return entry.value;
}

function setCachedViewResult(key, value) {
  viewFetchCache.set(key, {
    value,
    expiresAt: Date.now() + VIEW_CACHE_TTL_MS
  });
  pruneBoundedMap(viewFetchCache, VIEW_CACHE_MAX_ENTRIES);
}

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

function parseNonNegativeIntSafe(rawValue) {
  if (rawValue === null || rawValue === undefined || rawValue === "") return null;
  if (typeof rawValue === "boolean") return null;
  if (typeof rawValue === "string") {
    const trimmed = rawValue.trim();
    if (!trimmed) return null;
    if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return null;
  }
  const num = Number(rawValue);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.floor(num);
}

function parseFormattedViewsCount(rawText) {
  if (rawText === null || rawText === undefined) return null;
  const cleaned = String(rawText)
    .replace(/&nbsp;/gi, " ")
    .replace(/[\u00a0\u2000-\u200b\u202f\u205f\ufeff]/g, " ")
    .trim();
  if (!cleaned) return null;

  const directInt = parseNonNegativeIntSafe(cleaned);
  if (directInt !== null) return directInt;

  const normalized = cleaned.replace(/,/g, "").replace(/\s+/g, "");
  const suffixMatch = normalized.match(/^(\d+(?:\.\d+)?)([KkMm])$/);
  if (suffixMatch) {
    const baseNum = Number(suffixMatch[1]);
    if (!Number.isFinite(baseNum) || baseNum < 0) return null;
    const suffix = suffixMatch[2].toUpperCase();
    const multiplier = suffix === "M" ? 1000000 : 1000;
    return Math.round(baseNum * multiplier);
  }

  if (/^\d+$/.test(normalized)) {
    return parseNonNegativeIntSafe(normalized);
  }

  return null;
}

function sanitizeChannelUsernameForEmbed(rawUsername) {
  if (!rawUsername || typeof rawUsername !== "string") return "";
  const cleaned = rawUsername.trim().replace(/^@+/, "");
  if (!/^[A-Za-z0-9_]{4,64}$/.test(cleaned)) {
    return "";
  }
  return cleaned;
}

function extractViewsFromEmbedHtml(htmlText) {
  if (!htmlText || typeof htmlText !== "string") return null;

  const viewsClassMatch = htmlText.match(
    /<[^>]*class=["'][^"']*\btgme_widget_message_views\b[^"']*["'][^>]*>([\s\S]*?)<\/[^>]+>/i
  );
  if (viewsClassMatch && viewsClassMatch[1]) {
    const textOnly = viewsClassMatch[1].replace(/<[^>]+>/g, " ").trim();
    const parsed = parseFormattedViewsCount(textOnly);
    if (parsed !== null) {
      return { views: parsed, sourceKind: "embed_html_views" };
    }
  }

  const dataViewsMatch = htmlText.match(
    /data-views=["']([^"']+)["']/i
  );
  if (dataViewsMatch && dataViewsMatch[1]) {
    const parsed = parseFormattedViewsCount(dataViewsMatch[1]);
    if (parsed !== null) {
      return { views: parsed, sourceKind: "embed_html_data_views" };
    }
  }

  return null;
}

async function fetchEmbedMessageViews(cleanUsername, numericMessageId, safeLogId, safeChatId) {
  const embedUrl = `https://t.me/${cleanUsername}/${numericMessageId}?embed=1`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), EMBED_VIEWS_FETCH_TIMEOUT_MS);

  try {
    const res = await fetch(embedUrl, {
      method: "GET",
      signal: controller.signal,
      headers: {
        "User-Agent": EMBED_USER_AGENT,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9,ar;q=0.8"
      }
    });

    if (!res.ok) {
      return null;
    }

    const htmlBody = await res.text();
    return extractViewsFromEmbedHtml(htmlBody);
  } catch (err) {
    // فشل التضمين (مثل AbortError) غير معطِّل للتسوية
    console.warn(
      `[TG Ads embed views non-blocking warning] (log=${safeLogId}, chat=${safeChatId}, msg=${numericMessageId}):`,
      err?.message || err
    );
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
}

function isValidTelegramChatId(rawChatId) {
  if (rawChatId === null || rawChatId === undefined || typeof rawChatId === "boolean") {
    return false;
  }
  const str = String(rawChatId).trim();
  if (!str) return false;
  if (/^-?\d+$/.test(str)) {
    const num = Number(str);
    return Number.isSafeInteger(num) && num !== 0;
  }
  return /^@[A-Za-z0-9_]{4,}$/.test(str);
}

function isValidTelegramMessageId(rawMessageId) {
  if (rawMessageId === null || rawMessageId === undefined || typeof rawMessageId === "boolean") {
    return false;
  }
  if (typeof rawMessageId === "string") {
    const trimmed = rawMessageId.trim();
    if (!/^\d+$/.test(trimmed)) return false;
    const num = Number(trimmed);
    return Number.isSafeInteger(num) && num > 0;
  }
  if (typeof rawMessageId === "number") {
    return Number.isSafeInteger(rawMessageId) && rawMessageId > 0;
  }
  return false;
}

function formatErrorDetails(err) {
  const errMsg = err?.message || (err !== undefined && err !== null ? String(err) : "Unknown error");
  const causeMsg =
    err?.cause?.message ||
    (err?.cause !== undefined && err?.cause !== null ? String(err.cause) : "");
  const errCode = err?.code || err?.cause?.code || "";
  const parts = [errMsg];
  if (causeMsg && causeMsg !== errMsg) {
    parts.push(`cause: ${causeMsg}`);
  }
  if (errCode && !parts.join(" ").includes(String(errCode))) {
    parts.push(`code: ${errCode}`);
  }
  return parts.join(" | ");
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
      throw new Error("BOT_TOKEN is not configured for TG Ads");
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
    throw new Error("BOT_TOKEN غير مضبوط لرفع الملفات عبر TG Ads");
  }
  if (!MEDIA_STORAGE_CHAT_ID) {
    throw new Error(
      "لم تتوفر دردشة تخزين (MEDIA_STORAGE_CHAT_ID أو VIEWS_CHECK_CHAT_ID أو OWNER_ID) لرفع الملفات عبر TG Ads"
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
    throw new Error("فشل استخراج معرف الملف من استجابة TG Ads");
  }

  const fileInfo = await telegramApi("getFile", { file_id: fileId });
  if (!fileInfo?.file_path) {
    throw new Error("فشل الحصول على مسار الملف file_path من TG Ads");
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
    console.error("[TG Ads getAdvertiserBudgetRewards Error]:", error.message);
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
        await safeDeleteTelegramMessage(chatId, messageId);
      } catch (err) {
        console.error(
          `[TG Ads removeCampaignPostsFromChannels deleteMessage Error] (${safeCampaignId} / ${chatId}):`,
          err.message
        );
      }
    }

    if (messageId) {
      removedCount += 1;
    }

    try {
      await withTransaction(async (client) => {
        const lockRes = await query(
          `SELECT id, views, earned_usd, status, extra FROM ${Tables.POST_LOGS} WHERE id = $1 FOR UPDATE`,
          [log.id],
          client
        );
        if (lockRes.rows.length === 0) return;

        if (deleteLogs) {
          await query(`DELETE FROM ${Tables.POST_LOGS} WHERE id = $1`, [log.id], client);
          deletedLogsCount += 1;
          return;
        }

        const lockedRow = lockRes.rows[0];
        const lockedLog = mapPostLogRow(lockedRow);
        const prevExtra = parseJsonSafe(lockedRow.extra, {});
        const currentStatus = String(lockedLog.status || "").toLowerCase();

        if (currentStatus === "publishing" && !lockedLog.messageId) {
          return;
        }

        const accumulatedViews = Math.max(
          0,
          Number(
            lockedLog.countedViews ??
              lockedLog.trackedViews ??
              lockedRow.views ??
              lockedLog.previousRunViews ??
              0
          )
        );
        const nowTs = Date.now();
        const nextExtra = {
          ...prevExtra,
          previousRunViews: accumulatedViews,
          countedViews: accumulatedViews,
          trackedViews: accumulatedViews,
          lastRemovedMessageId: lockedLog.messageId || prevExtra.lastRemovedMessageId || null,
          removedAt: nowTs,
          removedMode: mode,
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
          [log.id, accumulatedViews, mode, JSON.stringify(nextExtra)],
          client
        );
      });
    } catch (dbErr) {
      console.error(
        `[TG Ads removeCampaignPostsFromChannels db Error] (${safeCampaignId} / ${log.id}):`,
        dbErr?.message || dbErr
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

function isQuickAdCampaign(campaign) {
  const fmt = String(
    campaign?.adFormat ?? campaign?.ad_format ?? campaign?.campaignType ?? ""
  )
    .trim()
    .toLowerCase();
  return fmt === "quick_ad" || fmt === "quick";
}

function resolveQuickAdContext(campaign = {}) {
  const lang = campaign?.targetLanguage === "en" ? "en" : "ar";
  const targetUrl = String(
    campaign?.targetUrl ||
      campaign?.buttonUrl ||
      campaign?.previewPayload?.targetUrl ||
      campaign?.preview?.targetUrl ||
      ""
  ).trim();
  const ctaKey = String(campaign?.ctaKey || campaign?.cta_key || "open_app").trim();
  const customCtaLabel = sanitizeCustomCtaLabel(
    campaign?.customCtaLabel ??
      campaign?.custom_cta_label ??
      campaign?.ctaLabel ??
      campaign?.cta_label ??
      campaign?.buttonText ??
      campaign?.previewPayload?.customCtaLabel ??
      campaign?.previewPayload?.custom_cta_label ??
      campaign?.preview?.customCtaLabel ??
      campaign?.preview?.custom_cta_label ??
      ""
  );
  const rawPreview =
    campaign?.previewPayload && typeof campaign.previewPayload === "object"
      ? campaign.previewPayload
      : campaign?.preview && typeof campaign.preview === "object"
        ? campaign.preview
        : {};

  const mediaUrl =
    rawPreview?.mediaUrl ??
    rawPreview?.photoUrl ??
    rawPreview?.imageUrl ??
    campaign?.mediaUrl ??
    campaign?.media_url ??
    null;

  const preview = normalizeQuickAdPreviewPayload(
    {
      ...rawPreview,
      title: rawPreview?.title ?? campaign?.title ?? "",
      description: rawPreview?.description ?? campaign?.adText ?? campaign?.ad_text ?? "",
      mediaUrl,
      photoUrl: mediaUrl,
      targetUrl
    },
    targetUrl
  );

  const built = targetUrl
    ? buildQuickAdPayload({
        targetUrl,
        ctaKey,
        customCtaLabel,
        preview,
        lang
      })
    : null;

  const formattedText =
    built?.ok && built.payload?.telegram?.text
      ? built.payload.telegram.text
      : formatQuickAdCaption(
          {
            targetUrl,
            ctaKey,
            customCtaLabel,
            preview
          },
          lang
        );

  const quickButtons =
    built?.ok && Array.isArray(built.payload?.telegram?.replyMarkup?.inline_keyboard)
      ? built.payload.telegram.replyMarkup.inline_keyboard
      : buildQuickAdInlineButtons(
          {
            targetUrl,
            ctaKey,
            customCtaLabel,
            preview
          },
          lang
        );

  const linkPreviewOptions =
    built?.ok && built.payload?.telegram?.linkPreviewOptions
      ? built.payload.telegram.linkPreviewOptions
      : {
          is_disabled: Boolean(preview.mediaUrl),
          ...(targetUrl ? { url: targetUrl } : {}),
          prefer_small_media: false,
          show_above_text: true
        };

  return {
    lang,
    targetUrl,
    ctaKey,
    customCtaLabel,
    preview,
    mediaUrl: preview.mediaUrl,
    formattedText,
    quickButtons,
    linkPreviewOptions
  };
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
    const campRes = await query(
      `SELECT * FROM ${Tables.CAMPAIGNS} WHERE id = $1 FOR UPDATE`,
      [campaign.id],
      client
    );
    const logRes = await query(
      `SELECT * FROM ${Tables.POST_LOGS} WHERE id = $1 FOR UPDATE`,
      [logId],
      client
    );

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
    let prevMessageId = null;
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
      prevMessageId = existingData.messageId || prevExtra.lastRemovedMessageId || null;
      prevViews = Math.max(
        0,
        Number(
          existingData.countedViews ??
            existingData.trackedViews ??
            rawLog.views ??
            existingData.previousRunViews ??
            0
        )
      );
      prevSettled = roundMoney(Number(existingData.settledAmount || rawLog.earned_usd || 0));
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
      lastPublishedMessageId: null,
      lastRemovedMessageId: prevMessageId,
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

  const isQuick = isQuickAdCampaign(campaign);
  const quickCtx = isQuick ? resolveQuickAdContext(campaign) : null;

  const formattedText = isQuick
    ? quickCtx.formattedText
    : formatAdvertiserPost(campaign, publisherId);

  const quickButtons = isQuick ? quickCtx.quickButtons : null;

  const replyMarkup = isQuick
    ? quickButtons?.length
      ? { inline_keyboard: quickButtons }
      : undefined
    : campaign.buttonText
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

  const effectiveMediaUrl = isQuick ? quickCtx.mediaUrl : campaign.mediaUrl;
  const effectiveMediaType = isQuick
    ? campaign.mediaType === "video" && campaign.mediaUrl
      ? "video"
      : quickCtx.mediaUrl
        ? "photo"
        : null
    : campaign.mediaType;

  let sentMessage;
  try {
    if (effectiveMediaType === "photo" && effectiveMediaUrl) {
      const mediaInput = await buildTelegramMediaInput(effectiveMediaUrl, "photo");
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
          protect_content: false,
          ...(replyMarkup ? { reply_markup: replyMarkup } : {})
        });
      }
    } else if (effectiveMediaType === "video" && effectiveMediaUrl) {
      const mediaInput = await buildTelegramMediaInput(effectiveMediaUrl, "video");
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
          protect_content: false,
          ...(replyMarkup ? { reply_markup: replyMarkup } : {})
        });
      }
    } else {
      const linkPreviewOptions = isQuick
        ? quickCtx.linkPreviewOptions
        : {
            is_disabled: false,
            show_above_text: true
          };

      sentMessage = await telegramApi("sendMessage", {
        chat_id: channel.chatId,
        text: formattedText,
        parse_mode: "HTML",
        link_preview_options: linkPreviewOptions,
        protect_content: false,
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
    ).catch((err) => {
      console.warn(
        `[TG Ads publishCampaignToChannel revert warning] (${logId}):`,
        err?.message || err
      );
    });
    throw sendErr;
  }

  const nowTs = Date.now();
  const newMessageIdStr = String(sentMessage.message_id);
  const publishedExtra = {
    ...baseExtra,
    advertiserId,
    publisherId,
    cpmPrice: Number(channel.cpmPrice || CONFIG.MIN_CPM_PRICE),
    previousRunViews: preservedPreviousViews,
    countedViews: preservedPreviousViews,
    trackedViews: preservedPreviousViews,
    lastPublishedMessageId: newMessageIdStr,
    lastObservedMessageId: null,
    lastObservedRawViews: null,
    settledAmount: preservedSettledAmount,
    unbilledCostUsd: preservedUnbilledCostUsd,
    deletedFromChannel: false,
    publishingStartedAt: null,
    publishedAt: isRepublish ? nowTs : baseExtra.publishedAt || nowTs,
    republishedAt: isRepublish ? nowTs : baseExtra.republishedAt || null,
    lastCheckedAt: nowTs,
    lastViewSyncAt: nowTs,
    updatedAt: nowTs
  };

  let cancelledDuringPublish = false;
  let finalCampStatus = prevStatus || "paused";

  await withTransaction(async (client) => {
    const campCheckRes = await query(
      `SELECT status FROM ${Tables.CAMPAIGNS} WHERE id = $1 FOR UPDATE`,
      [campaign.id],
      client
    );
    const currentCampStatus = String(campCheckRes.rows[0]?.status || "").toLowerCase();

    if (currentCampStatus !== "active") {
      cancelledDuringPublish = true;
      finalCampStatus = currentCampStatus || prevStatus || "paused";
      await query(
        `UPDATE ${Tables.POST_LOGS}
         SET message_id = NULL,
             status = $2,
             extra = $3::jsonb,
             updated_at = NOW()
         WHERE id = $1`,
        [
          logId,
          finalCampStatus,
          JSON.stringify({
            ...publishedExtra,
            lastRemovedMessageId: newMessageIdStr,
            removedAt: nowTs,
            cancelledDuringPublish: true
          })
        ],
        client
      );
      return;
    }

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
        newMessageIdStr,
        preservedPreviousViews,
        preservedSettledAmount,
        JSON.stringify(publishedExtra)
      ],
      client
    );
  });

  if (cancelledDuringPublish && BOT_TOKEN && channel.chatId && sentMessage?.message_id) {
    await safeDeleteTelegramMessage(channel.chatId, sentMessage.message_id).catch(() => {});
  }

  if (!skipStatsSync) {
    await syncCampaignPublishedStats(campaign.id);
    await query(
      `UPDATE ${Tables.CAMPAIGNS} SET updated_at = $2 WHERE id = $1`,
      [campaign.id, nowTs]
    );
  }

  if (publisherId) {
    const notifyOptions = {
      skipTelegramChat: true,
      ...(isQuick
        ? {
            extraPayload: {
              adFormat: "quick_ad",
              campaignId: campaign.id,
              channelId: channel.id
            }
          }
        : {})
    };

    await sendSystemNotification(
      publisherId,
      isRepublish ? "إعادة نشر إعلان في قناتك عبر TG Ads" : "نشر إعلان جديد في قناتك عبر TG Ads",
      `تم نشر الحملة "${campaign.title}" في قناة ${channel.title} مع تفعيل تتبع المشاهدات.`,
      "campaign",
      notifyOptions
    ).catch((notifyErr) => {
      console.warn(
        `[TG Ads publishCampaignToChannel notification warning] (publisher=${publisherId}, campaign=${campaign.id}):`,
        notifyErr?.message || notifyErr
      );
    });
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
        `[TG Ads dispatchCampaign initializeCampaignBudgetReward Error] (${campaign.id}):`,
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
          `[TG Ads dispatchCampaign publish error] (campaign=${campaign.id}, channel=${ch.id}):`,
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

function detectForwardedSourceKind(forwardedMsg) {
  if (!forwardedMsg || typeof forwardedMsg !== "object") return "unknown";
  if (forwardedMsg.forward_origin && typeof forwardedMsg.forward_origin === "object") {
    return String(forwardedMsg.forward_origin.type || "forward_origin");
  }
  if (forwardedMsg.forward_from_chat && typeof forwardedMsg.forward_from_chat === "object") {
    return String(forwardedMsg.forward_from_chat.type || "forward_from_chat");
  }
  if (forwardedMsg.forward_from && typeof forwardedMsg.forward_from === "object") {
    return "forward_from_user";
  }
  if (forwardedMsg.forward_sender_name) {
    return "forward_sender_name";
  }
  return "no_forward_metadata";
}

export async function fetchForwardedMessageViews(
  channelChatId,
  messageId,
  logId = "",
  channelUsername = "",
  options = {}
) {
  const safeLogId = String(logId || "").trim() || "unknown_log";
  const safeChatId = String(channelChatId ?? "").trim() || "unknown_chat";
  const checkChatId = sanitizeEnvId(VIEWS_CHECK_CHAT_ID);

  if (!checkChatId) {
    return {
      views: null,
      deletedFromChannel: false,
      reason: "missing_views_check_chat_id"
    };
  }

  const chatIdValid = isValidTelegramChatId(channelChatId);
  const messageIdValid = isValidTelegramMessageId(messageId);
  if (!chatIdValid || !messageIdValid) {
    return {
      views: null,
      deletedFromChannel: false,
      reason: !chatIdValid ? "invalid_channel_chat_id" : "invalid_message_id"
    };
  }

  const normalizedChatId =
    typeof channelChatId === "string" ? channelChatId.trim() : channelChatId;
  const normalizedMessageId =
    typeof messageId === "string" ? Number(messageId.trim()) : messageId;

  const cacheKey = `${String(normalizedChatId)}:${String(normalizedMessageId)}`;
  const forceRefresh = Boolean(options?.forceRefresh);

  if (!forceRefresh) {
    const cached = getCachedViewResult(cacheKey);
    if (cached) {
      return { ...cached, cached: true };
    }
  }

  const cooldownMs = getViewCooldownRemainingMs(cacheKey);
  if (cooldownMs > 0) {
    const cached = getCachedViewResult(cacheKey);
    if (cached) {
      return { ...cached, cached: true, reason: "retry_after_cooldown_cached" };
    }
    return {
      views: null,
      deletedFromChannel: false,
      skipped: true,
      retryAfterSeconds: Math.ceil(cooldownMs / 1000),
      reason: "retry_after_cooldown"
    };
  }

  if (inFlightViewFetches.has(cacheKey)) {
    return inFlightViewFetches.get(cacheKey);
  }

  const fetchTask = (async () => {
    const cleanUsername = sanitizeChannelUsernameForEmbed(channelUsername);
    const canTryEmbedFallback =
      Boolean(cleanUsername) &&
      Number.isSafeInteger(normalizedMessageId) &&
      normalizedMessageId > 0;

    let lastTransientError = null;

    for (let attempt = 0; attempt <= MAX_FORWARD_VIEW_RETRIES; attempt += 1) {
      let forwarded = null;
      try {
        forwarded = await telegramApi("forwardMessage", {
          chat_id: checkChatId,
          from_chat_id: normalizedChatId,
          message_id: normalizedMessageId,
          disable_notification: true
        });

        const parsedViews = parseNonNegativeIntSafe(forwarded?.views);
        if (parsedViews !== null) {
          const result = {
            views: parsedViews,
            deletedFromChannel: false,
            sourceKind: detectForwardedSourceKind(forwarded),
            reason: "ok"
          };
          setCachedViewResult(cacheKey, result);
          return result;
        }

        if (attempt < MAX_FORWARD_VIEW_RETRIES) {
          await sleepMs(FORWARD_VIEW_RETRY_DELAY_MS);
          continue;
        }

        if (canTryEmbedFallback) {
          const embedRes = await fetchEmbedMessageViews(
            cleanUsername,
            normalizedMessageId,
            safeLogId,
            safeChatId
          );
          if (embedRes && embedRes.views !== null) {
            const result = {
              views: embedRes.views,
              deletedFromChannel: false,
              sourceKind: embedRes.sourceKind || "embed_html",
              reason: "ok"
            };
            setCachedViewResult(cacheKey, result);
            return result;
          }
        }

        const unavailableResult = {
          views: null,
          deletedFromChannel: false,
          reason: "views_unavailable"
        };
        setCachedViewResult(cacheKey, unavailableResult);
        return unavailableResult;
      } catch (err) {
        const retryAfterSec = recordViewCooldownFromError(cacheKey, err);
        if (retryAfterSec > 0) {
          return {
            views: null,
            deletedFromChannel: false,
            skipped: true,
            retryAfterSeconds: retryAfterSec,
            reason: "retry_after_cooldown"
          };
        }

        const detailedErr = formatErrorDetails(err);
        const errMsg = err?.message || String(err);
        if (isTelegramMessageMissingError(errMsg) || isTelegramMessageMissingError(detailedErr)) {
          const missingResult = {
            views: null,
            deletedFromChannel: true,
            reason: "message_missing"
          };
          setCachedViewResult(cacheKey, missingResult);
          return missingResult;
        }

        lastTransientError = detailedErr;
        if (attempt < MAX_FORWARD_VIEW_RETRIES) {
          await sleepMs(FORWARD_VIEW_RETRY_DELAY_MS);
          continue;
        }

        return {
          views: null,
          deletedFromChannel: false,
          reason: "telegram_forward_error"
        };
      } finally {
        if (forwarded?.message_id) {
          await safeDeleteTelegramMessage(checkChatId, forwarded.message_id).catch(() => {});
        }
      }
    }

    return {
      views: null,
      deletedFromChannel: false,
      reason: lastTransientError ? "telegram_forward_error" : "views_unavailable"
    };
  })().finally(() => {
    if (inFlightViewFetches.get(cacheKey) === fetchTask) {
      inFlightViewFetches.delete(cacheKey);
    }
  });

  inFlightViewFetches.set(cacheKey, fetchTask);
  return fetchTask;
}

async function touchPostLogViewSyncTimestamps(logId, checkTimestamp, viewSyncReason = null, currentViewsValue = null) {
  const res = await query(
    `SELECT id, views, status, extra FROM ${Tables.POST_LOGS} WHERE id = $1 LIMIT 1`,
    [logId]
  );
  if (res.rows.length === 0) return;

  const row = res.rows[0];
  if (String(row.status || "").toLowerCase() !== "published") return;

  const prevExtra = parseJsonSafe(row.extra, {});
  const safeCheckTs = Number.isFinite(Number(checkTimestamp))
    ? Number(checkTimestamp)
    : Date.now();
  const prevUnavailableCount = parseNonNegativeIntSafe(prevExtra.viewsUnavailableCount) ?? 0;
  const isUnavailableReason =
    viewSyncReason === "views_unavailable" ||
    viewSyncReason === "telegram_forward_error" ||
    viewSyncReason === "missing_views_check_chat_id";
  const nextUnavailableCount = isUnavailableReason
    ? prevUnavailableCount + 1
    : viewSyncReason
      ? prevUnavailableCount
      : 0;
  const nextExtra = {
    ...prevExtra,
    lastCheckedAt: safeCheckTs,
    lastViewSyncAt: safeCheckTs,
    viewsUnavailableCount: nextUnavailableCount,
    updatedAt: safeCheckTs
  };
  if (viewSyncReason) {
    nextExtra.lastViewSyncReason = viewSyncReason;
    if (isUnavailableReason) {
      nextExtra.lastViewsUnavailableAt = safeCheckTs;
    }
  } else {
    nextExtra.lastViewSyncReason = null;
    nextExtra.viewsUnavailableCount = 0;
  }

  const parsedCurrentViews = parseNonNegativeIntSafe(currentViewsValue);
  const parsedExistingViews = parseNonNegativeIntSafe(row.views) ?? 0;
  const nextViews =
    parsedCurrentViews !== null
      ? Math.max(parsedExistingViews, parsedCurrentViews)
      : parsedExistingViews;

  await query(
    `UPDATE ${Tables.POST_LOGS}
     SET views = $2,
         extra = $3::jsonb,
         updated_at = NOW()
     WHERE id = $1 AND status = 'published'`,
    [logId, nextViews, JSON.stringify(nextExtra)]
  );
}

function computeActualPostDeltaViews({
  log,
  prevExtra,
  rawForwardedViews,
  sourceKind = "unknown",
  checkTimestamp = Date.now()
}) {
  const currentMessageId = String(log.messageId || "").trim();
  const lastObservedMessageId = String(prevExtra.lastObservedMessageId || "").trim();
  const lastPublishedMessageId = String(prevExtra.lastPublishedMessageId || "").trim();
  const lastRemovedMessageId = String(prevExtra.lastRemovedMessageId || "").trim();
  const isDifferentMessageRun =
    Boolean(currentMessageId) &&
    ((lastObservedMessageId && lastObservedMessageId !== currentMessageId) ||
      (lastRemovedMessageId && lastRemovedMessageId === currentMessageId) ||
      (lastPublishedMessageId &&
        lastPublishedMessageId === currentMessageId &&
        !lastObservedMessageId &&
        Number(prevExtra.republishedAt || prevExtra.publishedAt || 0) >
          Number(prevExtra.lastViewSyncAt || 0)));

  const previousRecordedViews = Math.max(
    0,
    Number(log.countedViews ?? log.trackedViews ?? log.views ?? 0)
  );
  const prevObservedRawViews = parseNonNegativeIntSafe(prevExtra.lastObservedRawViews);

  let deltaViews = 0;
  let nextRecordedViews = previousRecordedViews;
  let deltaMode = "steady";

  if (isDifferentMessageRun) {
    const baselineBeforeRepublish = Math.max(
      0,
      Number(prevExtra.lastObservedRawViews ?? 0)
    );
    deltaViews =
      lastObservedMessageId && lastObservedMessageId !== currentMessageId
        ? rawForwardedViews
        : Math.max(0, rawForwardedViews - Math.min(rawForwardedViews, baselineBeforeRepublish));
    nextRecordedViews = Math.max(previousRecordedViews, deltaViews);
    deltaMode = "republish_actual_reads";
  } else if (prevObservedRawViews !== null) {
    if (rawForwardedViews >= prevObservedRawViews) {
      deltaViews = rawForwardedViews - prevObservedRawViews;
      nextRecordedViews = Math.max(previousRecordedViews, previousRecordedViews + deltaViews);
      deltaMode = "observed_diff";
    } else {
      deltaViews = 0;
      nextRecordedViews = previousRecordedViews;
      deltaMode = "counter_reset_guarded";
    }
  } else {
    const baselineViews = Math.max(0, Number(prevExtra.previousRunViews ?? 0));
    deltaViews = Math.max(0, rawForwardedViews - Math.min(rawForwardedViews, baselineViews));
    nextRecordedViews = Math.max(previousRecordedViews, rawForwardedViews);
    deltaMode = "initial_actual_reads";
  }

  const nextExtraPatch = {
    lastObservedMessageId: currentMessageId,
    lastObservedRawViews: rawForwardedViews,
    lastObservedSourceKind: sourceKind,
    lastObservedAt: checkTimestamp,
    lastDeltaViews: deltaViews,
    lastDeltaMode: deltaMode,
    countedViews: nextRecordedViews,
    trackedViews: nextRecordedViews,
    previousRunViews: nextRecordedViews
  };

  return {
    deltaViews,
    nextRecordedViews,
    deltaMode,
    nextExtraPatch
  };
}

export async function syncViewsAndSettle() {
  const checkChatId = sanitizeEnvId(VIEWS_CHECK_CHAT_ID);
  const syncStartedAt = Date.now();
  const effectiveTimeBudgetMs = Math.max(
    5000,
    SYNC_TIME_BUDGET_MS - SYNC_BUDGET_SAFETY_MARGIN_MS
  );

  if (!BOT_TOKEN) {
    return { syncedLogs: 0, status: "skipped", reason: "missing_bot_token" };
  }

  if (!checkChatId) {
    return { syncedLogs: 0, status: "skipped", reason: "missing_views_check_chat_id" };
  }

  const configuredBatch = Number(VIEWS_SYNC_BATCH_SIZE) || MAX_VIEWS_SYNC_BATCH_LIMIT;
  const batchLimit = Math.min(MAX_VIEWS_SYNC_BATCH_LIMIT, Math.max(1, configuredBatch));
  const candidatePoolLimit = Math.min(batchLimit * 2, batchLimit + 6);

  let logsRes;
  try {
    logsRes = await query(
      `SELECT id, campaign_id, channel_id, chat_id, message_id, views, earned_usd, status, extra, updated_at
       FROM ${Tables.POST_LOGS}
       WHERE status = 'published'
         AND message_id IS NOT NULL
         AND BTRIM(message_id::text) <> ''
       ORDER BY updated_at ASC NULLS FIRST
       LIMIT $1`,
      [candidatePoolLimit]
    );
  } catch (dbErr) {
    console.error(
      "[TG Ads syncViewsAndSettle error]: Failed to query published post logs ->",
      dbErr?.message || dbErr
    );
    throw dbErr;
  }

  if (logsRes.rows.length === 0) {
    return { syncedLogs: 0, status: "ok", reason: "no_published_logs" };
  }

  let syncedLogs = 0;
  let failedLogs = 0;
  let skippedRecentOrCooldownLogs = 0;
  let unavailableViewLogs = 0;
  let stoppedByBudget = false;
  const exhaustedCampaignIds = new Set();
  const rewardUnlockedNotifications = new Map();
  const campaignCache = new Map();
  const channelCache = new Map();

  const nowCheckMs = Date.now();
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
      if (aChecked !== bChecked) return aChecked - bChecked;
      return String(a.data.id || "").localeCompare(String(b.data.id || ""));
    })
    .slice(0, batchLimit);

  for (const { data: log } of eligibleLogs) {
    if (Date.now() - syncStartedAt >= effectiveTimeBudgetMs) {
      stoppedByBudget = true;
      break;
    }

    const campaignId = String(log.campaignId || "").trim();
    const channelId = String(log.channelId || "").trim();
    if (!campaignId || !channelId) continue;
    if (exhaustedCampaignIds.has(campaignId)) continue;

    const lastCheckedMs = toTimeMs(log.lastCheckedAt ?? log.lastViewSyncAt ?? 0);
    if (lastCheckedMs > 0 && nowCheckMs - lastCheckedMs < MIN_LOG_RESYNC_INTERVAL_MS) {
      skippedRecentOrCooldownLogs += 1;
      continue;
    }

    try {
      let campaign = campaignCache.get(campaignId);
      let channel = channelCache.get(channelId);

      const needCampaign = !campaign;
      const needChannel = !channel;

      if (needCampaign || needChannel) {
        const [cRes, chRes] = await Promise.all([
          needCampaign
            ? query(
                `SELECT id, title, status, advertiser_id, budget_usd, spent_budget_usd, remaining_budget_usd,
                        budget_reward_tier_id, budget_reward_rate, budget_reward_percentage,
                        budget_reward_amount_usd, budget_reward_status, budget_reward_claimed, total_views, stats
                 FROM ${Tables.CAMPAIGNS}
                 WHERE id = $1
                 LIMIT 1`,
                [campaignId]
              )
            : Promise.resolve(null),
          needChannel
            ? query(
                `SELECT id, chat_id, username, status, bot_has_admin, bot_is_admin, cpm_price,
                        owner_id, owner_telegram_id, total_views_delivered, total_earned
                 FROM ${Tables.CHANNELS}
                 WHERE id = $1
                 LIMIT 1`,
                [channelId]
              )
            : Promise.resolve(null)
        ]);

        if (needCampaign) {
          campaign = cRes?.rows?.[0] ? mapCampaignRow(cRes.rows[0]) : null;
          campaignCache.set(campaignId, campaign);
        }
        if (needChannel) {
          channel = chRes?.rows?.[0] ? mapChannelRow(chRes.rows[0]) : null;
          channelCache.set(channelId, channel);
        }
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
        if (campaignRemaining <= 0) exhaustedCampaignIds.add(campaignId);
        continue;
      }

      const channelStatusLower = String(channel.status || "").toLowerCase();
      const hasAdmin = Boolean(channel.botHasAdmin ?? channel.botIsAdmin);
      if (channelStatusLower !== "approved" || !hasAdmin || !channel.chatId) {
        continue;
      }

      const previousRecordedViews = Math.max(
        0,
        Number(log.countedViews ?? log.trackedViews ?? log.views ?? 0)
      );

      const {
        views: forwardedViews,
        deletedFromChannel,
        sourceKind,
        skipped: fetchSkipped,
        reason: fetchReason
      } = await fetchForwardedMessageViews(
        channel.chatId,
        log.messageId,
        log.id,
        channel.username
      );

      const attemptTimestamp = Date.now();

      if (fetchSkipped) {
        skippedRecentOrCooldownLogs += 1;
        continue;
      }

      if (deletedFromChannel) {
        await query(
          `UPDATE ${Tables.POST_LOGS}
           SET status = 'deleted_by_publisher',
               extra = COALESCE(extra, '{}'::jsonb) || $2::jsonb,
               updated_at = NOW()
           WHERE id = $1
             AND status = 'published'
             AND message_id = $3`,
          [
            log.id,
            JSON.stringify({
              deletedFromChannel: true,
              lastCheckedAt: attemptTimestamp,
              lastViewSyncAt: attemptTimestamp,
              lastViewSyncReason: "message_missing",
              updatedAt: attemptTimestamp
            }),
            String(log.messageId || "")
          ]
        ).catch(() => {});
        await syncCampaignPublishedStats(campaignId).catch(() => {});
        continue;
      }

      const parsedForwardedViews = parseNonNegativeIntSafe(forwardedViews);
      const effectiveReason =
        parsedForwardedViews === null ? fetchReason || "views_unavailable" : null;

      if (parsedForwardedViews === null) {
        unavailableViewLogs += 1;
        await touchPostLogViewSyncTimestamps(
          log.id,
          attemptTimestamp,
          effectiveReason,
          previousRecordedViews
        ).catch(() => {});
        continue;
      }

      const prevLogExtra = parseJsonSafe(log.extra, {});
      const preComputedDelta = computeActualPostDeltaViews({
        log,
        prevExtra: prevLogExtra,
        rawForwardedViews: parsedForwardedViews,
        sourceKind: sourceKind || "unknown",
        checkTimestamp: attemptTimestamp
      });

      // تخطّي الأقفال الثقيلة عند عدم وجود دلتا: تحديث خفيف لـ POST_LOGS فقط
      if (preComputedDelta.deltaViews <= 0) {
        await query(
          `UPDATE ${Tables.POST_LOGS}
           SET views = $2,
               extra = $3::jsonb,
               updated_at = NOW()
           WHERE id = $1
             AND status = 'published'`,
          [
            log.id,
            preComputedDelta.nextRecordedViews,
            JSON.stringify({
              ...prevLogExtra,
              ...preComputedDelta.nextExtraPatch,
              lastCheckedAt: attemptTimestamp,
              lastViewSyncAt: attemptTimestamp,
              lastViewSyncReason: null,
              viewsUnavailableCount: 0,
              updatedAt: attemptTimestamp
            })
          ]
        );
        continue;
      }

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
        const logTxRes = await query(
          `SELECT * FROM ${Tables.POST_LOGS} WHERE id = $1 FOR UPDATE`,
          [log.id],
          client
        );
        const campTxRes = await query(
          `SELECT * FROM ${Tables.CAMPAIGNS} WHERE id = $1 FOR UPDATE`,
          [campaignId],
          client
        );
        const chTxRes = await query(
          `SELECT * FROM ${Tables.CHANNELS} WHERE id = $1 FOR UPDATE`,
          [channelId],
          client
        );

        if (logTxRes.rows.length === 0 || campTxRes.rows.length === 0 || chTxRes.rows.length === 0) {
          return;
        }

        const freshLogRaw = logTxRes.rows[0];
        const freshLogData = mapPostLogRow(freshLogRaw);
        const freshStatusLower = String(freshLogData.status || "").toLowerCase();

        if (
          freshStatusLower !== "published" ||
          !freshLogData.messageId ||
          String(freshLogData.messageId) !== String(log.messageId)
        ) {
          return;
        }

        const txPrevLogExtra = parseJsonSafe(freshLogRaw.extra, {});
        const computedDelta = computeActualPostDeltaViews({
          log: freshLogData,
          prevExtra: txPrevLogExtra,
          rawForwardedViews: parsedForwardedViews,
          sourceKind: sourceKind || "unknown",
          checkTimestamp
        });

        const deltaViews = computedDelta.deltaViews;
        const effectiveCurrentViews = computedDelta.nextRecordedViews;

        if (deltaViews <= 0) {
          await query(
            `UPDATE ${Tables.POST_LOGS}
             SET views = $2,
                 extra = $3::jsonb,
                 updated_at = NOW()
             WHERE id = $1`,
            [
              log.id,
              effectiveCurrentViews,
              JSON.stringify({
                ...txPrevLogExtra,
                ...computedDelta.nextExtraPatch,
                lastCheckedAt: checkTimestamp,
                lastViewSyncAt: checkTimestamp,
                lastViewSyncReason: null,
                viewsUnavailableCount: 0,
                updatedAt: checkTimestamp
              })
            ],
            client
          );
          return;
        }

        const campData = mapCampaignRow(campTxRes.rows[0]);
        const freshCampStatus = String(campData.status || "").toLowerCase();
        const totalCampaignBudget = roundMoney(campData.budgetUsd ?? 0);
        const prevSpent = roundMoney(campData.spentUsd ?? 0);
        const latestRemaining = roundMoney(
          campData.remainingBudgetUsd ?? Math.max(0, totalCampaignBudget - prevSpent)
        );

        if (freshCampStatus !== "active" || latestRemaining <= 0) {
          if (latestRemaining <= 0) budgetExhausted = true;
          return;
        }

        const chData = mapChannelRow(chTxRes.rows[0]);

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
        const cpm = Math.max(0, Number(chData.cpmPrice ?? CONFIG.MIN_CPM_PRICE));
        const prevUnbilled = Math.max(0, Number(freshLogData.unbilledCostUsd || 0));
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

        const publisherCommission =
          chargeableCost > 0
            ? calculatePublisherCommission(chargeableCost, config.platformFeeRate)
            : {
                grossAmountUsd: 0,
                platformFeeUsd: 0,
                netAmountUsd: 0
              };

        const netPublisherEarnings =
          chargeableCost > 0
            ? roundMoney(Math.max(0, publisherCommission.netAmountUsd - referralCommission))
            : 0;
        const nextSpent =
          chargeableCost > 0 ? roundMoney(prevSpent + chargeableCost) : prevSpent;
        const newRemainingBudget =
          totalCampaignBudget > 0
            ? roundMoney(Math.max(0, totalCampaignBudget - nextSpent))
            : chargeableCost > 0
              ? roundMoney(Math.max(0, latestRemaining - chargeableCost))
              : latestRemaining;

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

        const prevSettledAmount = roundMoney(
          Number(freshLogData.settledAmount ?? freshLogRaw.earned_usd ?? 0)
        );
        const nextSettledAmount = roundMoney(prevSettledAmount + chargeableCost);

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
              ...txPrevLogExtra,
              ...computedDelta.nextExtraPatch,
              unbilledCostUsd: nextUnbilledCostUsd,
              settledAmount: nextSettledAmount,
              lastCheckedAt: checkTimestamp,
              lastViewSyncAt: checkTimestamp,
              lastViewSyncReason: null,
              viewsUnavailableCount: 0,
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
           SET budget_usd = $2,
               spent_budget_usd = $3,
               remaining_budget_usd = $4,
               total_views = $5,
               stats = $6::jsonb,
               status = $7,
               budget_reward_tier_id = $8,
               budget_reward_rate = $9,
               budget_reward_percentage = $10,
               budget_reward_amount_usd = $11,
               budget_reward_status = $12,
               updated_at = $13
           WHERE id = $1`,
          [
            campaignId,
            totalCampaignBudget,
            nextSpent,
            newRemainingBudget,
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
              grossAmountUsd: publisherCommission.grossAmountUsd,
              platformFeeUsd: publisherCommission.platformFeeUsd,
              commissionPaidUsd: publisherCommission.platformFeeUsd,
              netAmountUsd: netPublisherEarnings,
              released: false,
              earnedAt: nowIso,
              releaseAt: releaseAtIso
            });

            await query(
              `INSERT INTO ${Tables.EARNING_HOLDS} (
                id, user_id, source_type, source_id, gross_amount_usd, platform_fee_usd,
                commission_paid_usd, net_amount_usd, released, earned_at, release_at, released_at
              ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, FALSE, $9::timestamptz, $10::timestamptz, NULL)`,
              [
                holdRec.id,
                holdRec.userId,
                holdRec.sourceType,
                holdRec.sourceId,
                holdRec.grossAmountUsd,
                holdRec.platformFeeUsd,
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
              feeUsd: 0,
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
          const nextRefTotal = roundMoney(
            (referrerData.referralEarningsUsd || 0) + referralCommission
          );
          const nextRefEarned = roundMoney(
            (referrerData.totalEarnedUsd || 0) + referralCommission
          );

          await query(
            `UPDATE ${Tables.USERS}
             SET referral_earnings_usd = $2,
                 total_earned_usd = $3,
                 updated_at = $4::timestamptz
             WHERE telegram_user_id = $1`,
            [referrerId, nextRefTotal, nextRefEarned, nowIso],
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
        }

        if (shouldUnlockReward && advertiserId) {
          const rewardLockRes = await query(
            `SELECT telegram_user_id, claimable_budget_rewards_usd
             FROM ${Tables.USERS}
             WHERE telegram_user_id = $1
             FOR UPDATE`,
            [advertiserId],
            client
          );
          if (rewardLockRes.rows.length > 0) {
            const currentClaimable = roundMoney(
              rewardLockRes.rows[0].claimable_budget_rewards_usd || 0
            );
            await query(
              `UPDATE ${Tables.USERS}
               SET claimable_budget_rewards_usd = $2,
                   updated_at = $3::timestamptz
               WHERE telegram_user_id = $1`,
              [advertiserId, roundMoney(currentClaimable + rewardAmountUsd), nowIso],
              client
            );
          }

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

      if (BATCH_INTER_ITEM_DELAY_MS > 0) {
        await sleepMs(BATCH_INTER_ITEM_DELAY_MS);
      }
    } catch (logErr) {
      failedLogs += 1;
      console.error(
        `[TG Ads syncViewsAndSettle error] (log=${log.id}, campaign=${campaignId}, channel=${channelId}): Failed settling views/budget -> ${logErr?.message || logErr}`
      );
      campaignCache.delete(campaignId);
      channelCache.delete(channelId);
    }
  }

  for (const exhaustedCampaignId of exhaustedCampaignIds) {
    if (Date.now() - syncStartedAt >= SYNC_TIME_BUDGET_MS) {
      stoppedByBudget = true;
      break;
    }
    try {
      await removeCampaignPostsFromChannels(exhaustedCampaignId, "paused");
    } catch (removeErr) {
      console.error(
        `[TG Ads syncViewsAndSettle error] (campaign=${exhaustedCampaignId}): Failed pausing/removing posts after budget exhaustion -> ${removeErr?.message || removeErr}`
      );
    }
  }

  for (const rewardInfo of rewardUnlockedNotifications.values()) {
    if (Date.now() - syncStartedAt >= SYNC_TIME_BUDGET_MS) {
      stoppedByBudget = true;
      break;
    }
    try {
      await sendSystemNotification(
        rewardInfo.advertiserId,
        "مكافأة استهلاك الميزانية جاهزة للمطالبة! 🎉",
        `تهانينا! تم استهلاك ميزانية حملتك "${rewardInfo.campaignTitle}" ($${rewardInfo.budgetUsd.toFixed(2)}) في TG Ads بالكامل. أصبحت مكافأتك بنسبة ${rewardInfo.rewardPercentage}% وقيمتها $${rewardInfo.rewardAmountUsd.toFixed(2)} جاهزة للمطالبة وإضافتها إلى رصيدك الإعلاني.`,
        "reward"
      );
    } catch (notifyErr) {
      console.error(
        `[TG Ads syncViewsAndSettle reward notification Error] (${rewardInfo.campaignId}):`,
        notifyErr?.message || notifyErr
      );
    }
  }

  return {
    syncedLogs,
    failedLogs,
    skippedRecentOrCooldownLogs,
    unavailableViewLogs,
    stoppedByBudget,
    status: failedLogs > 0 ? "partial_error" : "ok"
  };
}
