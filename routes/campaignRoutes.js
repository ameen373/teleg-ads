import express from "express";
import {
  TRANSACTION_TYPES,
  TRANSACTION_STATUS,
  BUDGET_REWARD_STATUS,
  createCampaignSchema,
  createTransactionRecord,
  mapCampaignRow,
  mapPostLogRow,
  mapUserRow
} from "../models.js";
import {
  BOT_TOKEN,
  MEDIA_STORAGE_CHAT_ID
} from "../config/envConfig.js";
import { query, withTransaction, Tables } from "../config/neonConfig.js";
import {
  telegramAuthMiddleware,
  roundMoney
} from "../middlewares/authMiddleware.js";
import { uploadMiddleware } from "../middlewares/uploadMiddleware.js";
import {
  generateId,
  sortByCreatedAtDesc,
  ensureUserDoc
} from "../services/walletService.js";
import {
  detectMediaKind,
  resolveDefaultFileName,
  saveBufferToStorage,
  initializeCampaignBudgetReward,
  getAdvertiserBudgetRewards,
  syncCampaignPublishedStats,
  removeCampaignPostsFromChannels,
  dispatchCampaign,
  settleViewsForScope
} from "../services/campaignService.js";
import { fetchQuickAdPreview } from "../services/quickAdPreviewService.js";
import { buildQuickAdPayload } from "../services/quickAdFormatterService.js";
import {
  isForceSyncRequested,
  triggerPassiveMonitoringIfDue
} from "../jobs/releaseEarningsJob.js";

const router = express.Router();
const CAMPAIGNS_LIST_LIMIT = 50;
const POST_LOGS_PER_CAMPAIGN_LIMIT = 50;
const SETTLE_SYNC_TIMEOUT_MS = 8500;

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

function createHttpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function shouldRunExplicitSync(req) {
  if (!isForceSyncRequested(req)) return false;
  const rawSync = String(req?.query?.sync ?? "").trim().toLowerCase();
  return rawSync === "1" || rawSync === "true" || rawSync === "yes";
}

function normalizeCampaignFormat(payload = {}, existing = null) {
  const raw = String(
    payload.adFormat ??
      payload.ad_format ??
      payload.campaignType ??
      payload.campaign_type ??
      ""
  )
    .trim()
    .toLowerCase();

  if (raw === "quick_ad" || raw === "quick") return "quick_ad";
  if (raw === "standard" || raw === "custom") return "standard";

  const existingFormat = String(
    existing?.adFormat ?? existing?.ad_format ?? existing?.campaignType ?? ""
  )
    .trim()
    .toLowerCase();
  return existingFormat === "quick_ad" ? "quick_ad" : "standard";
}

function extractCustomCtaLabel(payload = {}, existing = null, ctaKey = "") {
  const rawCustom =
    payload.customCtaLabel ??
    payload.custom_cta_label ??
    existing?.customCtaLabel ??
    existing?.custom_cta_label ??
    "";
  const normalizedCustom = String(rawCustom ?? "").trim();
  if (normalizedCustom) return normalizedCustom;

  if (String(ctaKey || "").trim().toLowerCase() === "custom") {
    const fallbackButtonText = String(
      payload.buttonText ?? existing?.buttonText ?? ""
    ).trim();
    if (fallbackButtonText) return fallbackButtonText;
  }

  return "";
}

async function resolveQuickAdFields(payload = {}, existing = null) {
  const lang = payload.lang === "en" ? "en" : "ar";
  const targetUrl = String(
    payload.targetUrl ??
      payload.target_url ??
      existing?.targetUrl ??
      existing?.target_url ??
      payload.buttonUrl ??
      existing?.buttonUrl ??
      ""
  ).trim();
  const ctaKey = String(
    payload.ctaKey ??
      payload.cta_key ??
      existing?.ctaKey ??
      existing?.cta_key ??
      "open_app"
  ).trim();

  const customCtaLabel = extractCustomCtaLabel(payload, existing, ctaKey);
  const buttonTextFallback =
    String(payload.buttonText ?? "").trim() ||
    (ctaKey.toLowerCase() === "custom" ? customCtaLabel : "");

  let preview =
    payload.previewPayload && typeof payload.previewPayload === "object"
      ? payload.previewPayload
      : payload.preview_payload && typeof payload.preview_payload === "object"
        ? payload.preview_payload
        : existing?.previewPayload && typeof existing.previewPayload === "object"
          ? existing.previewPayload
          : null;

  if (!preview && targetUrl) {
    const previewRes = await fetchQuickAdPreview(targetUrl, { timeoutMs: 3200 });
    if (previewRes?.ok && previewRes.preview) {
      preview = previewRes.preview;
    }
  }

  const formatted = buildQuickAdPayload({
    targetUrl,
    ctaKey,
    customCtaLabel: customCtaLabel || undefined,
    custom_cta_label: customCtaLabel || undefined,
    buttonText: buttonTextFallback || undefined,
    preview,
    lang
  });

  if (!formatted?.ok || !formatted.payload) {
    return {
      ok: false,
      error: formatted?.error || "الرابط المستهدف غير صالح لإعلان سريع"
    };
  }

  const card = formatted.payload;
  const telegramButtonText =
    formatted?.payload?.telegram?.replyMarkup?.inline_keyboard?.[0]?.[0]?.text;
  const ctaLabels =
    card?.ctaLabels && typeof card.ctaLabels === "object" ? card.ctaLabels : {};

  const resolvedButtonText = String(
    telegramButtonText ||
      customCtaLabel ||
      ctaLabels[lang] ||
      ctaLabels.en ||
      payload.buttonText ||
      card.buttonText ||
      "Open"
  ).slice(0, 64);

  const resolvedMediaUrl = String(
    payload.mediaUrl || card.mediaUrl || existing?.mediaUrl || ""
  ).trim();
  const resolvedMediaType = resolvedMediaUrl
    ? String(payload.mediaType || card.mediaType || "photo").toLowerCase()
    : "none";

  return {
    ok: true,
    adFormat: "quick_ad",
    targetUrl: card.targetUrl,
    ctaKey: card.ctaKey,
    customCtaLabel,
    previewPayload: card,
    title: String(payload.title || card.title || "TG Ads").slice(0, 100),
    adText: String(payload.adText || card.description || card.title || "TG Ads").slice(0, 1000),
    mediaUrl: resolvedMediaUrl,
    mediaType: resolvedMediaType,
    buttonText: resolvedButtonText,
    buttonUrl: String(card.buttonUrl || card.targetUrl).slice(0, 500)
  };
}

function ensureStorageConfigured(res) {
  if (!BOT_TOKEN) {
    res.status(503).json({ error: "BOT_TOKEN غير مضبوط على الخادم", platform: "TG Ads" });
    return false;
  }
  if (!MEDIA_STORAGE_CHAT_ID) {
    res.status(503).json({
      error: "لم يتم ضبط دردشة تخزين (MEDIA_STORAGE_CHAT_ID أو VIEWS_CHECK_CHAT_ID أو OWNER_ID)",
      platform: "TG Ads"
    });
    return false;
  }
  return true;
}

async function insertTransactionInClient(txRec, nowIso, client) {
  await query(
    `INSERT INTO ${Tables.TRANSACTIONS} (
      id, user_id, wallet_type, type, status, amount_usd, fee_usd, net_amount_usd,
      network, address, txid, campaign_id, reward_claim_id, from_user_id, notes,
      created_at, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::timestamptz, $17::timestamptz)`,
    [
      txRec.id,
      txRec.userId,
      txRec.walletType,
      txRec.type,
      txRec.status,
      txRec.amountUsd,
      txRec.feeUsd,
      txRec.netAmountUsd,
      txRec.network,
      txRec.address,
      txRec.txid,
      txRec.campaignId,
      txRec.rewardClaimId,
      txRec.fromUserId,
      txRec.notes,
      nowIso,
      nowIso
    ],
    client
  );
}

function formatFundingSplitTag(fromBalance, fromEarnings) {
  return `[funding_split: balance=${roundMoney(fromBalance)}, earnings=${roundMoney(fromEarnings)}]`;
}

function parseFundingSplitFromNotes(notes) {
  const text = String(notes || "");
  const match = text.match(/\[funding_split:\s*balance=([0-9.]+),\s*earnings=([0-9.]+)\]/i);
  if (!match) return null;
  const balance = roundMoney(Number(match[1]));
  const earnings = roundMoney(Number(match[2]));
  if (!Number.isFinite(balance) || !Number.isFinite(earnings)) return null;
  return { balance, earnings };
}

async function debitAdvertiserWalletInTx({
  client,
  userId,
  amountUsd,
  txId,
  campaignId,
  notes,
  nowIso
}) {
  const uRes = await query(
    `SELECT telegram_user_id, balance_usd, available_earnings_usd, total_spent_usd
     FROM ${Tables.USERS}
     WHERE telegram_user_id = $1
     FOR UPDATE`,
    [userId],
    client
  );
  if (uRes.rows.length === 0) {
    throw createHttpError(400, "حساب المعلن غير موجود");
  }

  const userData = mapUserRow(uRes.rows[0]);
  const balance = Math.max(0, roundMoney(userData.balanceUsd ?? 0));
  const earnings = Math.max(0, roundMoney(userData.availableEarningsUsd ?? 0));
  const unifiedBalance = roundMoney(balance + earnings);

  if (unifiedBalance < amountUsd) {
    throw createHttpError(400, "رصيد المحفظة غير كافٍ لتغطية ميزانية الحملة");
  }

  const fromBalance = Math.min(balance, amountUsd);
  const fromEarnings = roundMoney(Math.max(0, amountUsd - fromBalance));
  const nextBalance = Math.max(0, roundMoney(balance - fromBalance));
  const nextEarnings = Math.max(0, roundMoney(earnings - fromEarnings));
  const splitTag = formatFundingSplitTag(fromBalance, fromEarnings);
  const annotatedNotes = String(notes || "").includes("[funding_split:")
    ? String(notes || "")
    : `${String(notes || "").trim()} ${splitTag}`.trim();

  const txRec = createTransactionRecord({
    id: txId,
    userId,
    userTelegramId: userId,
    walletType: "advertiser",
    type: TRANSACTION_TYPES.CAMPAIGN_SPEND,
    status: TRANSACTION_STATUS.COMPLETED,
    amountUsd,
    feeUsd: 0,
    netAmountUsd: amountUsd,
    campaignId,
    notes: annotatedNotes,
    createdAt: nowIso,
    updatedAt: nowIso
  });

  await query(
    `UPDATE ${Tables.USERS}
     SET balance_usd = $2,
         available_earnings_usd = $3,
         total_spent_usd = $4,
         updated_at = $5::timestamptz
     WHERE telegram_user_id = $1`,
    [
      userId,
      nextBalance,
      nextEarnings,
      roundMoney((userData.totalSpentUsd || 0) + amountUsd),
      nowIso
    ],
    client
  );
  await insertTransactionInClient(txRec, nowIso, client);
  return txRec;
}

async function resolveRefundSplitInTx({ client, userId, campaignId, refundAmountUsd }) {
  const spendRes = await query(
    `SELECT amount_usd, notes
     FROM ${Tables.TRANSACTIONS}
     WHERE user_id = $1
       AND campaign_id = $2
       AND type = $3
       AND status = $4
     ORDER BY created_at DESC`,
    [userId, campaignId, TRANSACTION_TYPES.CAMPAIGN_SPEND, TRANSACTION_STATUS.COMPLETED],
    client
  );

  const refundRes = await query(
    `SELECT amount_usd, notes
     FROM ${Tables.TRANSACTIONS}
     WHERE user_id = $1
       AND campaign_id = $2
       AND type = $3
       AND status = $4`,
    [userId, campaignId, TRANSACTION_TYPES.CAMPAIGN_REFUND, TRANSACTION_STATUS.COMPLETED],
    client
  );

  let totalSpendBalance = 0;
  let totalSpendEarnings = 0;
  let hasSpendSplit = false;

  for (const row of spendRes.rows) {
    const split = parseFundingSplitFromNotes(row.notes);
    if (split) {
      hasSpendSplit = true;
      totalSpendBalance = roundMoney(totalSpendBalance + split.balance);
      totalSpendEarnings = roundMoney(totalSpendEarnings + split.earnings);
    }
  }

  if (!hasSpendSplit) {
    return { fromBalance: refundAmountUsd, fromEarnings: 0 };
  }

  let totalRefundedBalance = 0;
  let totalRefundedEarnings = 0;
  for (const row of refundRes.rows) {
    const split = parseFundingSplitFromNotes(row.notes);
    if (split) {
      totalRefundedBalance = roundMoney(totalRefundedBalance + split.balance);
      totalRefundedEarnings = roundMoney(totalRefundedEarnings + split.earnings);
    }
  }

  const remainingSpendBalance = Math.max(0, roundMoney(totalSpendBalance - totalRefundedBalance));
  const remainingSpendEarnings = Math.max(0, roundMoney(totalSpendEarnings - totalRefundedEarnings));

  const fromBalance = Math.min(refundAmountUsd, remainingSpendBalance);
  const leftover = roundMoney(Math.max(0, refundAmountUsd - fromBalance));
  const fromEarnings = Math.min(leftover, remainingSpendEarnings);
  const overflowToBalance = roundMoney(Math.max(0, leftover - fromEarnings));

  return {
    fromBalance: roundMoney(fromBalance + overflowToBalance),
    fromEarnings
  };
}

async function refundAdvertiserWalletInTx({
  client,
  userId,
  refundAmountUsd,
  txId,
  campaignId,
  notes,
  nowIso,
  adjustTotalSpent = true
}) {
  if (refundAmountUsd <= 0) return null;

  const uRes = await query(
    `SELECT telegram_user_id, balance_usd, available_earnings_usd, total_spent_usd
     FROM ${Tables.USERS}
     WHERE telegram_user_id = $1
     FOR UPDATE`,
    [userId],
    client
  );
  if (uRes.rows.length === 0) {
    throw createHttpError(400, "حساب المعلن غير موجود");
  }

  const userData = mapUserRow(uRes.rows[0]);
  const currentBal = roundMoney(userData.balanceUsd ?? 0);
  const currentEarnings = roundMoney(userData.availableEarningsUsd ?? 0);

  const { fromBalance, fromEarnings } = await resolveRefundSplitInTx({
    client,
    userId,
    campaignId,
    refundAmountUsd
  });

  const nextBal = roundMoney(currentBal + fromBalance);
  const nextEarnings = roundMoney(currentEarnings + fromEarnings);
  const nextTotalSpent = adjustTotalSpent
    ? roundMoney(Math.max(0, (userData.totalSpentUsd || 0) - refundAmountUsd))
    : roundMoney(userData.totalSpentUsd || 0);

  const splitTag = formatFundingSplitTag(fromBalance, fromEarnings);
  const annotatedNotes = String(notes || "").includes("[funding_split:")
    ? String(notes || "")
    : `${String(notes || "").trim()} ${splitTag}`.trim();

  await query(
    `UPDATE ${Tables.USERS}
     SET balance_usd = $2,
         available_earnings_usd = $3,
         total_spent_usd = $4,
         updated_at = $5::timestamptz
     WHERE telegram_user_id = $1`,
    [userId, nextBal, nextEarnings, nextTotalSpent, nowIso],
    client
  );

  const refundTx = createTransactionRecord({
    id: txId,
    userId,
    userTelegramId: userId,
    walletType: "advertiser",
    type: TRANSACTION_TYPES.CAMPAIGN_REFUND,
    status: TRANSACTION_STATUS.COMPLETED,
    amountUsd: refundAmountUsd,
    feeUsd: 0,
    netAmountUsd: refundAmountUsd,
    campaignId,
    notes: annotatedNotes,
    createdAt: nowIso,
    updatedAt: nowIso
  });

  await insertTransactionInClient(refundTx, nowIso, client);
  return refundTx;
}

async function runScopedCampaignSettlement(campaignId, { budgetMs = SETTLE_SYNC_TIMEOUT_MS, force = false } = {}) {
  const cleanId = String(campaignId || "").trim();
  if (!cleanId) return null;

  let timerId = null;
  try {
    return await Promise.race([
      settleViewsForScope({
        campaignId: cleanId,
        budgetMs,
        force
      }),
      new Promise((resolve) => {
        timerId = setTimeout(
          () => resolve({ status: "timeout", syncedLogs: 0 }),
          Math.max(1500, Number(budgetMs) || SETTLE_SYNC_TIMEOUT_MS)
        );
      })
    ]);
  } catch (err) {
    console.warn(
      `[TG Ads scoped settlement warning] (${cleanId}):`,
      err?.message || err
    );
    return { status: "error", syncedLogs: 0 };
  } finally {
    if (timerId) clearTimeout(timerId);
  }
}

async function runScopedSettleCheckBeforeClose(campaignId) {
  await runScopedCampaignSettlement(campaignId, {
    budgetMs: SETTLE_SYNC_TIMEOUT_MS,
    force: false
  });
  await syncCampaignPublishedStats(campaignId).catch(() => {});
}

async function updateQuickAdColumnsIfPresent(client, campaignId, data, contextLabel) {
  const payloadToStore =
    data.customCtaLabel && data.previewPayload && typeof data.previewPayload === "object"
      ? {
          ...data.previewPayload,
          customCtaLabel: data.customCtaLabel,
          custom_cta_label: data.customCtaLabel
        }
      : data.previewPayload || {};

  try {
    await query(
      `UPDATE ${Tables.CAMPAIGNS}
       SET ad_format = $2,
           target_url = $3,
           cta_key = $4,
           preview_payload = $5::jsonb
       WHERE id = $1`,
      [
        campaignId,
        data.adFormat,
        data.targetUrl || null,
        data.ctaKey || null,
        JSON.stringify(payloadToStore)
      ],
      client
    );
  } catch (err) {
    console.warn(
      `[TG Ads ${contextLabel} quick_ad columns skipped/warning] (${campaignId}):`,
      err?.message || err
    );
  }
}

async function fetchCampaignById(campaignId, client = null) {
  const res = await query(
    `SELECT * FROM ${Tables.CAMPAIGNS} WHERE id = $1 LIMIT 1`,
    [campaignId],
    client
  );
  return res.rows[0] ? mapCampaignRow(res.rows[0]) : null;
}

// رفع وسائط الحملات الإعلانية في TG Ads
router.post(
  "/media/upload",
  telegramAuthMiddleware,
  uploadMiddleware,
  asyncHandler(async (req, res) => {
    if (!req.file) {
      return res.status(400).json({ error: "لم يتم اختيار ملف صورة أو فيديو", platform: "TG Ads" });
    }
    if (!ensureStorageConfigured(res)) return;

    const mediaKind = detectMediaKind(req.file.mimetype, req.file.originalname);
    if (!mediaKind) {
      return res.status(400).json({ error: "يُسمح فقط برفع الصور أو مقاطع الفيديو", platform: "TG Ads" });
    }
    const isVideo = mediaKind === "video";

    const fileName = `campaigns/${Date.now()}_${resolveDefaultFileName(
      mediaKind,
      req.file.originalname,
      req.file.mimetype
    )}`;
    const uploaded = await saveBufferToStorage(req.file.buffer, fileName, req.file.mimetype);

    return res.json({
      platform: "TG Ads",
      mediaUrl: uploaded.mediaUrl,
      mediaType: isVideo ? "video" : "photo"
    });
  })
);

// جلب مكافآت الميزانية للمعلن (اعتماداً على البيانات المخزنة مسبقاً)
router.get(
  "/campaigns/budget-rewards",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    if (shouldRunExplicitSync(req)) {
      await triggerPassiveMonitoringIfDue({ force: true, includeChannelPermissions: false });
    }

    const requestedStatus = String(req.query?.status || "")
      .trim()
      .toLowerCase();
    const validStatuses = new Set(Object.values(BUDGET_REWARD_STATUS));

    if (requestedStatus && requestedStatus !== "all" && !validStatuses.has(requestedStatus)) {
      return res.status(400).json({
        error: "حالة المكافأة غير صالحة؛ القيم المسموحة هي: pending أو claimable أو claimed",
        platform: "TG Ads"
      });
    }

    const data = await getAdvertiserBudgetRewards(req.uid);
    const filteredRewards =
      requestedStatus && requestedStatus !== "all"
        ? data.rewards.filter((item) => String(item.status || "").toLowerCase() === requestedStatus)
        : data.rewards;

    return res.json({
      success: true,
      platform: "TG Ads",
      advertiserId: data.advertiserId,
      filterStatus: requestedStatus || "all",
      summary: data.summary,
      rewards: filteredRewards,
      claimsHistory: data.claimsHistory
    });
  })
);

router.get(
  "/campaigns/:id/budget-reward",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const campaignId = (req.params.id || "").toString().trim();
    if (!campaignId) {
      return res.status(400).json({ error: "معرف الحملة مطلوب", platform: "TG Ads" });
    }

    if (shouldRunExplicitSync(req)) {
      await runScopedCampaignSettlement(campaignId, { budgetMs: 6000, force: false });
    }

    const campaignData = await fetchCampaignById(campaignId);
    if (!campaignData) {
      return res.status(404).json({ error: "الحملة غير موجودة", platform: "TG Ads" });
    }

    const ownerId = String(campaignData.advertiserId || "").trim();

    if (!req.isAdmin && ownerId !== req.uid) {
      return res.status(403).json({ error: "غير مصرح لك بالاطلاع على مكافأة هذه الحملة", platform: "TG Ads" });
    }

    const targetOwnerId = ownerId || req.uid;
    const rewardData = await getAdvertiserBudgetRewards(targetOwnerId);
    const rewardItem =
      rewardData.rewards.find((item) => item.campaignId === campaignId) || null;
    const campaignClaims = rewardData.claimsHistory.filter(
      (claim) => String(claim.campaignId || "") === campaignId
    );

    return res.json({
      success: true,
      platform: "TG Ads",
      campaignId,
      reward: rewardItem,
      claimsHistory: campaignClaims
    });
  })
);

// تسوية محصورة لحملة واحدة عند الطلب الصريح
router.post(
  "/campaigns/:id/sync-settlement",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const campaignId = (req.params.id || "").toString().trim();
    if (!campaignId) {
      return res.status(400).json({ error: "معرف الحملة مطلوب", platform: "TG Ads" });
    }

    const campaignData = await fetchCampaignById(campaignId);
    if (!campaignData) {
      return res.status(404).json({ error: "الحملة غير موجودة", platform: "TG Ads" });
    }

    const ownerId = String(campaignData.advertiserId || "").trim();
    if (!req.isAdmin && ownerId !== req.uid) {
      return res.status(403).json({ error: "غير مصرح لك بمزامنة هذه الحملة", platform: "TG Ads" });
    }

    const settlement = await runScopedCampaignSettlement(campaignId, {
      budgetMs: SETTLE_SYNC_TIMEOUT_MS,
      force: false
    });
    const [latestCampaign, publishedCount] = await Promise.all([
      fetchCampaignById(campaignId),
      syncCampaignPublishedStats(campaignId).catch(() => 0)
    ]);

    return res.json({
      success: true,
      platform: "TG Ads",
      campaignId,
      settlement,
      campaign: latestCampaign
        ? {
            ...latestCampaign,
            stats: {
              ...(latestCampaign.stats || {}),
              channelsPublished: publishedCount
            }
          }
        : null
    });
  })
);

// قائمة الحملات السريعة (مع دعم التسوية المحصورة عند طلب المزامنة)
router.get(
  "/campaigns",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const explicitSync = shouldRunExplicitSync(req);
    const scopedId = String(req.query?.campaignId || "").trim();

    if (explicitSync && scopedId) {
      await runScopedCampaignSettlement(scopedId, { budgetMs: 6500, force: false });
    } else if (explicitSync) {
      await triggerPassiveMonitoringIfDue({ force: true, includeChannelPermissions: false });
    }

    const rawIncludeLogs = String(req.query?.includeLogs ?? req.query?.withLogs ?? "")
      .trim()
      .toLowerCase();
    const includeLogs = rawIncludeLogs === "1" || rawIncludeLogs === "true";

    const campRes = await query(
      `SELECT * FROM ${Tables.CAMPAIGNS} WHERE advertiser_id = $1 ORDER BY created_at DESC LIMIT $2`,
      [req.uid, CAMPAIGNS_LIST_LIMIT]
    );

    if (campRes.rows.length === 0) {
      return res.json({ campaigns: [], platform: "TG Ads" });
    }

    const campaignsMapped = campRes.rows.map((row) => mapCampaignRow(row));
    const logsByCampaignId = new Map();

    if (includeLogs) {
      const campaignIds = campaignsMapped.map((c) => c.id);
      const logsRes = await query(
        `SELECT id, campaign_id, channel_id, chat_id, message_id, views, earned_usd, status, extra, created_at, updated_at
         FROM (
           SELECT id, campaign_id, channel_id, chat_id, message_id, views, earned_usd, status, extra, created_at, updated_at,
                  ROW_NUMBER() OVER (PARTITION BY campaign_id ORDER BY updated_at DESC NULLS LAST) AS rn
           FROM ${Tables.POST_LOGS}
           WHERE campaign_id = ANY($1::text[])
         ) ranked
         WHERE rn <= $2`,
        [campaignIds, POST_LOGS_PER_CAMPAIGN_LIMIT]
      );

      for (const lRow of logsRes.rows) {
        const logData = mapPostLogRow(lRow);
        const list = logsByCampaignId.get(logData.campaignId) || [];
        list.push({
          id: logData.id,
          campaignId: logData.campaignId,
          channelId: logData.channelId,
          chatId: logData.chatId,
          messageId: logData.messageId,
          views: logData.views ?? 0,
          countedViews: logData.countedViews ?? logData.trackedViews ?? logData.views ?? 0,
          settledAmount: logData.settledAmount ?? logData.earnedUsd ?? 0,
          earnedUsd: logData.earnedUsd ?? logData.settledAmount ?? 0,
          status: logData.status || "published",
          publishedAt: logData.publishedAt || logData.createdAt || null,
          updatedAt: logData.updatedAt || null
        });
        logsByCampaignId.set(logData.campaignId, list);
      }
    }

    const campaigns = campaignsMapped.map((docData) => {
      const storedStats = docData.stats || {};
      if (!includeLogs) {
        return {
          ...docData,
          stats: {
            ...storedStats,
            channelsPublished: Number(storedStats.channelsPublished ?? 0)
          }
        };
      }

      const postLogs = logsByCampaignId.get(docData.id) || [];
      const actualPublishedCount = postLogs.filter(
        (l) => String(l.status || "").toLowerCase() === "published"
      ).length;

      return {
        ...docData,
        stats: {
          ...storedStats,
          channelsPublished: actualPublishedCount
        },
        logs: postLogs,
        postLogs
      };
    });

    res.json({ campaigns: sortByCreatedAtDesc(campaigns), platform: "TG Ads" });
  })
);

// إنشاء حملة إعلانية جديدة في TG Ads (يدعم standard و quick_ad)
router.post(
  "/campaigns",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const payload = req.body || {};
    const isDraft = payload.saveAsDraft === true;
    const adFormat = normalizeCampaignFormat(payload);
    const budgetUsd = roundMoney(payload.budgetUsd ?? payload.budget ?? 0);

    let title = (payload.title || "").toString().trim();
    let adText = (payload.adText || payload.postText || payload.content || "")
      .toString()
      .trim();
    let mediaUrl = String(payload.mediaUrl || "").trim();
    let buttonText = payload.buttonText || "Open";
    let buttonUrl = payload.buttonUrl || "";
    let targetUrl = String(payload.targetUrl || payload.target_url || "").trim();
    let ctaKey = String(payload.ctaKey || payload.cta_key || "").trim();
    let customCtaLabel = extractCustomCtaLabel(payload, null, ctaKey);
    let previewPayload = null;

    if (adFormat === "quick_ad") {
      const quickResolved = await resolveQuickAdFields(payload);
      if (!quickResolved.ok && !isDraft) {
        return res.status(400).json({ error: quickResolved.error, platform: "TG Ads" });
      }
      if (quickResolved.ok) {
        title = quickResolved.title;
        adText = quickResolved.adText;
        mediaUrl = quickResolved.mediaUrl;
        buttonText = quickResolved.buttonText;
        buttonUrl = quickResolved.buttonUrl;
        targetUrl = quickResolved.targetUrl;
        ctaKey = quickResolved.ctaKey;
        customCtaLabel = quickResolved.customCtaLabel;
        previewPayload = quickResolved.previewPayload;
      }
    } else if (!isDraft && (!title || !adText)) {
      return res.status(400).json({ error: "يرجى استكمال بيانات الحملة والميزانية", platform: "TG Ads" });
    }

    if (!isDraft && (!Number.isFinite(budgetUsd) || budgetUsd <= 0)) {
      return res.status(400).json({ error: "يرجى استكمال بيانات الحملة والميزانية", platform: "TG Ads" });
    }

    await ensureUserDoc(req.uid);

    let uploadedMediaType = "";
    if (payload.mediaBase64) {
      if (!ensureStorageConfigured(res)) return;
      const rawMime = String(payload.mediaMimeType || "").trim();
      const inferredKind =
        detectMediaKind(rawMime, payload.mediaFileName || payload.mediaType || "") || "photo";
      const base64Data = String(payload.mediaBase64).replace(/^data:.*?;base64,/, "");
      const buffer = Buffer.from(base64Data, "base64");
      const safeFileName = resolveDefaultFileName(
        inferredKind,
        payload.mediaFileName,
        rawMime
      );
      const filePath = `campaigns/${req.uid}/${Date.now()}_${safeFileName}`;
      const uploaded = await saveBufferToStorage(
        buffer,
        filePath,
        rawMime || (inferredKind === "video" ? "video/mp4" : "image/jpeg")
      );
      mediaUrl = uploaded.mediaUrl;
      uploadedMediaType = uploaded.mediaType;
    }

    const rawMimeType = String(payload.mediaMimeType || "").toLowerCase();
    let resolvedMediaType =
      uploadedMediaType || String(payload.mediaType || "").trim().toLowerCase();
    if ((!resolvedMediaType || resolvedMediaType === "none") && (mediaUrl || payload.mediaBase64)) {
      if (rawMimeType.startsWith("video/") || /\.(mp4|mov|webm|mkv)(\?|$)/i.test(mediaUrl)) {
        resolvedMediaType = "video";
      } else if (
        rawMimeType.startsWith("image/") ||
        /\.(jpg|jpeg|png|gif|webp)(\?|$)/i.test(mediaUrl)
      ) {
        resolvedMediaType = "photo";
      } else {
        resolvedMediaType = "photo";
      }
    }
    if (!resolvedMediaType) {
      resolvedMediaType = "none";
    }

    const status = isDraft
      ? "draft"
      : payload.scheduleType === "peak_hours" ||
          payload.scheduleType === "custom_date" ||
          payload.status === "scheduled"
        ? "scheduled"
        : "active";

    const campaignId = generateId("cmp");
    const txId = generateId("tx");
    const nowIso = new Date().toISOString();

    const campaignRecord = createCampaignSchema({
      id: campaignId,
      advertiserId: req.uid,
      advertiserTelegramId: req.uid,
      adFormat,
      campaignType: adFormat,
      targetUrl,
      ctaKey,
      customCtaLabel,
      previewPayload,
      title: (title || "TG Ads").slice(0, 100),
      adText: (adText || "TG Ads").slice(0, 1000),
      postText: (adText || "TG Ads").slice(0, 1000),
      content: (adText || "TG Ads").slice(0, 1000),
      mediaUrl,
      mediaType: resolvedMediaType,
      buttonText,
      buttonUrl,
      budget: budgetUsd,
      budgetUsd,
      spentUsd: 0,
      remainingBudgetUsd: budgetUsd,
      settled: false,
      settledRefundUsd: 0,
      endedAt: null,
      targeting: payload.targeting,
      selectedChannelIds: payload.selectedChannelIds,
      targetPriceMin: payload.targetPriceMin,
      targetPriceMax: payload.targetPriceMax,
      targetLanguage: payload.targetLanguage,
      targetCategory: payload.targetCategory,
      openTargeting: payload.openTargeting,
      scheduleType: payload.scheduleType,
      scheduledAt: payload.scheduledAt || payload.scheduleAt,
      status
    });

    try {
      const created = await withTransaction(async (client) => {
        let spendTx = null;

        if (!isDraft && budgetUsd > 0) {
          spendTx = await debitAdvertiserWalletInTx({
            client,
            userId: req.uid,
            amountUsd: budgetUsd,
            txId,
            campaignId,
            notes: `حجز ميزانية الحملة الإعلانية في TG Ads: ${campaignRecord.title}`,
            nowIso
          });
        }

        const initialStats = {
          ...(campaignRecord.stats || {}),
          pendingDraftDebitUsd: isDraft && budgetUsd > 0 ? budgetUsd : 0
        };

        await query(
          `INSERT INTO ${Tables.CAMPAIGNS} (
            id, advertiser_id, title, ad_text, media_url, media_type, button_text, button_url,
            budget_usd, remaining_budget_usd, spent_budget_usd, settled, settled_refund_usd, ended_at,
            budget_reward_tier_id, budget_reward_rate, budget_reward_percentage, budget_reward_amount_usd,
            budget_reward_status, budget_reward_claimed, budget_reward_claimed_at, budget_reward_claim_id,
            targeting, schedule_type, scheduled_at, status, total_views, stats, created_at, updated_at
          ) VALUES (
            $1, $2, $3, $4, $5, $6, $7, $8,
            $9, $10, $11, $12, $13, $14,
            $15, $16, $17, $18,
            $19, $20, $21, $22,
            $23::jsonb, $24, $25, $26, $27, $28::jsonb, $29, $30
          )`,
          [
            campaignRecord.id,
            campaignRecord.advertiserId,
            campaignRecord.title,
            campaignRecord.adText,
            campaignRecord.mediaUrl,
            campaignRecord.mediaType,
            campaignRecord.buttonText,
            campaignRecord.buttonUrl,
            campaignRecord.budgetUsd,
            campaignRecord.remainingBudgetUsd,
            campaignRecord.spentUsd,
            campaignRecord.settled,
            campaignRecord.settledRefundUsd,
            campaignRecord.endedAt,
            campaignRecord.budgetRewardTierId,
            campaignRecord.budgetRewardRate,
            campaignRecord.budgetRewardPercentage,
            campaignRecord.budgetRewardAmountUsd,
            campaignRecord.budgetRewardStatus,
            campaignRecord.budgetRewardClaimed,
            campaignRecord.budgetRewardClaimedAt,
            campaignRecord.budgetRewardClaimId,
            JSON.stringify(campaignRecord.targeting || {}),
            campaignRecord.scheduleType,
            campaignRecord.scheduledAt,
            campaignRecord.status,
            campaignRecord.totalViews,
            JSON.stringify(initialStats),
            campaignRecord.createdAt,
            campaignRecord.updatedAt
          ],
          client
        );

        if (adFormat === "quick_ad") {
          await updateQuickAdColumnsIfPresent(
            client,
            campaignId,
            { adFormat, targetUrl, ctaKey, customCtaLabel, previewPayload },
            "POST /campaigns"
          );
        }

        return { id: campaignId, campaign: campaignRecord, transaction: spendTx };
      });

      if (budgetUsd > 0) {
        await initializeCampaignBudgetReward(campaignId, budgetUsd).catch((err) => {
          console.error(
            `[TG Ads POST /campaigns initializeCampaignBudgetReward Error] (${campaignId}):`,
            err?.message || err
          );
        });
      }

      let dispatchSummary = { eligibleChannelsCount: 0, publishedChannelsCount: 0 };
      if (status === "active") {
        const activeCampaign = await fetchCampaignById(campaignId);
        if (activeCampaign) {
          dispatchSummary = await dispatchCampaign(activeCampaign);
        }
      }

      const latestCampaign = (await fetchCampaignById(campaignId)) || created.campaign;

      return res.status(201).json({
        success: true,
        platform: "TG Ads",
        id: created.id,
        campaign: {
          ...latestCampaign,
          adFormat,
          targetUrl: targetUrl || latestCampaign.targetUrl || "",
          ctaKey: ctaKey || latestCampaign.ctaKey || "",
          customCtaLabel: customCtaLabel || latestCampaign.customCtaLabel || "",
          previewPayload: previewPayload || latestCampaign.previewPayload || null
        },
        transaction: created.transaction,
        eligibleChannelsCount: dispatchSummary.eligibleChannelsCount,
        publishedChannelsCount: dispatchSummary.publishedChannelsCount,
        dispatchSummary
      });
    } catch (err) {
      if (err?.statusCode) {
        return res.status(err.statusCode).json({ error: err.message, platform: "TG Ads" });
      }
      return res.status(400).json({ error: err.message || "تعذر إنشاء الحملة", platform: "TG Ads" });
    }
  })
);

router.patch(
  "/campaigns/:id",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const campaignId = (req.params.id || "").toString().trim();
    const body = req.body || {};

    const existingCampaign = await fetchCampaignById(campaignId);
    if (!existingCampaign) {
      return res.status(404).json({ error: "الحملة غير موجودة", platform: "TG Ads" });
    }

    const ownerId = String(existingCampaign.advertiserId || "");
    if (!req.isAdmin && ownerId !== req.uid) {
      return res.status(403).json({ error: "غير مصرح لك بتعديل هذه الحملة", platform: "TG Ads" });
    }
    if (existingCampaign.settled) {
      return res.status(400).json({ error: "لا يمكن تعديل حملة تمت تسويتها وإنهاؤها", platform: "TG Ads" });
    }

    const allowedStatuses = new Set(["active", "paused", "draft"]);
    let nextStatus = existingCampaign.status || "draft";
    if (body.status !== undefined) {
      const candidateStatus = String(body.status || "").trim();
      if (!allowedStatuses.has(candidateStatus)) {
        return res.status(400).json({ error: "حالة الحملة غير صالحة", platform: "TG Ads" });
      }
      nextStatus = candidateStatus;
    }

    if (String(nextStatus).toLowerCase() === "paused") {
      await runScopedCampaignSettlement(campaignId, { budgetMs: 6000, force: false });
      await removeCampaignPostsFromChannels(campaignId, "paused");
    }

    const nowIso = new Date().toISOString();
    const hasBudgetUpdate = body.budgetUsd !== undefined || body.budget !== undefined;
    const requestedBudget = hasBudgetUpdate
      ? roundMoney(body.budgetUsd ?? body.budget)
      : null;

    if (hasBudgetUpdate && (!Number.isFinite(requestedBudget) || requestedBudget < 0)) {
      return res.status(400).json({ error: "قيمة الميزانية غير صالحة", platform: "TG Ads" });
    }

    const adFormat = normalizeCampaignFormat(body, existingCampaign);
    const shouldRecomputeQuickAd =
      adFormat === "quick_ad" &&
      (body.targetUrl !== undefined ||
        body.target_url !== undefined ||
        body.ctaKey !== undefined ||
        body.cta_key !== undefined ||
        body.customCtaLabel !== undefined ||
        body.custom_cta_label !== undefined ||
        body.buttonText !== undefined);

    let quickUpdate = null;
    if (shouldRecomputeQuickAd) {
      const resolvedQuick = await resolveQuickAdFields(body, existingCampaign);
      if (resolvedQuick.ok) {
        quickUpdate = resolvedQuick;
      }
    }

    const budgetTxId = generateId("tx");

    try {
      await withTransaction(async (client) => {
        const freshRes = await query(
          `SELECT * FROM ${Tables.CAMPAIGNS} WHERE id = $1 FOR UPDATE`,
          [campaignId],
          client
        );
        if (freshRes.rows.length === 0) {
          throw createHttpError(404, "الحملة غير موجودة");
        }
        const curr = mapCampaignRow(freshRes.rows[0]);
        if (curr.settled) {
          throw createHttpError(400, "لا يمكن تعديل حملة تمت تسويتها وإنهاؤها");
        }
        const currStatusLower = String(curr.status || "").toLowerCase();
        const nextStatusLower = String(nextStatus).toLowerCase();

        const currBudget = roundMoney(curr.budgetUsd ?? 0);
        const currSpent = roundMoney(curr.spentUsd ?? 0);
        const currRemaining = roundMoney(
          curr.remainingBudgetUsd ?? Math.max(0, currBudget - currSpent)
        );

        const currStats = { ...(curr.stats || {}) };
        let pendingDraftDebit = Math.max(0, roundMoney(currStats.pendingDraftDebitUsd ?? 0));

        let nextBudget = currBudget;
        let nextRemaining = currRemaining;
        const targetOwnerId = String(curr.advertiserId || req.uid);

        if (hasBudgetUpdate && requestedBudget !== currBudget) {
          const diff = roundMoney(requestedBudget - currBudget);

          if (diff > 0) {
            if (nextStatusLower === "draft") {
              pendingDraftDebit = roundMoney(pendingDraftDebit + diff);
            } else {
              await debitAdvertiserWalletInTx({
                client,
                userId: targetOwnerId,
                amountUsd: diff,
                txId: budgetTxId,
                campaignId,
                notes: `زيادة ميزانية الحملة الإعلانية في TG Ads: ${curr.title || campaignId}`,
                nowIso
              });
            }
            nextBudget = requestedBudget;
            nextRemaining = roundMoney(currRemaining + diff);
          } else if (diff < 0) {
            const reduction = roundMoney(Math.abs(diff));
            const maxReducible = Math.min(reduction, currRemaining);
            nextBudget = roundMoney(Math.max(currSpent, currBudget - maxReducible));
            nextRemaining = roundMoney(Math.max(0, currRemaining - maxReducible));

            const coveredByPending = Math.min(maxReducible, pendingDraftDebit);
            pendingDraftDebit = roundMoney(Math.max(0, pendingDraftDebit - coveredByPending));
            const refundableAmount = roundMoney(Math.max(0, maxReducible - coveredByPending));

            if (
              refundableAmount > 0 &&
              (currStatusLower === "draft" || currStatusLower === "paused")
            ) {
              await refundAdvertiserWalletInTx({
                client,
                userId: targetOwnerId,
                refundAmountUsd: refundableAmount,
                txId: budgetTxId,
                campaignId,
                notes: `استرداد فرق تقليل ميزانية الحملة في TG Ads: ${curr.title || campaignId}`,
                nowIso,
                adjustTotalSpent: true
              });
            }
          }
        }

        // عند الانتقال من مسودة إلى حالة غير مسودة، خصم أي فرق ميزانية لم يُخصم مسبقاً
        if (nextStatusLower !== "draft" && pendingDraftDebit > 0) {
          await debitAdvertiserWalletInTx({
            client,
            userId: targetOwnerId,
            amountUsd: pendingDraftDebit,
            txId: generateId("tx"),
            campaignId,
            notes: `خصم ميزانية المسودة عند التفعيل في TG Ads: ${curr.title || campaignId}`,
            nowIso
          });
          pendingDraftDebit = 0;
        }

        currStats.pendingDraftDebitUsd = pendingDraftDebit;

        const nextTitle =
          quickUpdate?.title ??
          (body.title !== undefined
            ? String(body.title || "").trim().slice(0, 100)
            : curr.title);

        const rawText = body.adText ?? body.postText ?? body.content;
        const nextAdText =
          quickUpdate?.adText ??
          (rawText !== undefined
            ? String(rawText || "").trim().slice(0, 1000)
            : curr.adText);

        const nextMediaUrl =
          quickUpdate?.mediaUrl ??
          (body.mediaUrl !== undefined ? String(body.mediaUrl || "").trim() : curr.mediaUrl);
        const nextMediaType =
          quickUpdate?.mediaType ??
          (body.mediaType !== undefined
            ? String(body.mediaType || "none").trim().toLowerCase() || "none"
            : curr.mediaType);
        const nextButtonText =
          quickUpdate?.buttonText ??
          (body.buttonText !== undefined
            ? String(body.buttonText || "").trim()
            : curr.buttonText);
        const nextButtonUrl =
          quickUpdate?.buttonUrl ??
          (body.buttonUrl !== undefined
            ? String(body.buttonUrl || "").trim()
            : curr.buttonUrl);

        const mergedTargeting = { ...(curr.targeting || {}) };
        if (body.targeting !== undefined && body.targeting && typeof body.targeting === "object") {
          Object.assign(mergedTargeting, body.targeting);
          if (Array.isArray(body.targeting.specificChannelIds)) {
            mergedTargeting.specificChannelIds = body.targeting.specificChannelIds;
          }
          if (Array.isArray(body.targeting.languages)) {
            mergedTargeting.languages = body.targeting.languages;
          }
          if (Array.isArray(body.targeting.categories)) {
            mergedTargeting.categories = body.targeting.categories;
          }
          if (body.targeting.minPrice !== undefined) {
            mergedTargeting.minPrice = Number(body.targeting.minPrice);
          }
          if (body.targeting.maxPrice !== undefined) {
            mergedTargeting.maxPrice = Number(body.targeting.maxPrice);
          }
          if (body.targeting.openTargeting !== undefined) {
            mergedTargeting.openTargeting = Boolean(body.targeting.openTargeting);
          }
        }

        const nextScheduleType =
          body.scheduleType !== undefined
            ? String(body.scheduleType || "immediate").trim()
            : curr.scheduleType;
        const nextScheduledAt =
          body.scheduledAt !== undefined ? body.scheduledAt || null : curr.scheduledAt;

        await query(
          `UPDATE ${Tables.CAMPAIGNS}
           SET status = $2,
               budget_usd = $3,
               remaining_budget_usd = $4,
               title = $5,
               ad_text = $6,
               media_url = $7,
               media_type = $8,
               button_text = $9,
               button_url = $10,
               targeting = $11::jsonb,
               schedule_type = $12,
               scheduled_at = $13,
               stats = $14::jsonb,
               updated_at = $15
           WHERE id = $1`,
          [
            campaignId,
            nextStatus,
            nextBudget,
            nextRemaining,
            nextTitle,
            nextAdText,
            nextMediaUrl,
            nextMediaType,
            nextButtonText,
            nextButtonUrl,
            JSON.stringify(mergedTargeting),
            nextScheduleType,
            nextScheduledAt,
            JSON.stringify(currStats),
            Date.now()
          ],
          client
        );

        if (quickUpdate) {
          await updateQuickAdColumnsIfPresent(
            client,
            campaignId,
            {
              adFormat,
              targetUrl: quickUpdate.targetUrl,
              ctaKey: quickUpdate.ctaKey,
              customCtaLabel: quickUpdate.customCtaLabel,
              previewPayload: quickUpdate.previewPayload
            },
            "PATCH /campaigns/:id"
          );
        } else if (
          adFormat === "quick_ad" &&
          (body.customCtaLabel !== undefined || body.custom_cta_label !== undefined)
        ) {
          const explicitCustomCtaLabel = extractCustomCtaLabel(
            body,
            curr,
            body.ctaKey ?? body.cta_key ?? curr.ctaKey
          );
          await updateQuickAdColumnsIfPresent(
            client,
            campaignId,
            {
              adFormat,
              targetUrl: curr.targetUrl,
              ctaKey: curr.ctaKey,
              customCtaLabel: explicitCustomCtaLabel,
              previewPayload: curr.previewPayload
            },
            "PATCH /campaigns/:id"
          );
        }
      });

      if (hasBudgetUpdate) {
        await initializeCampaignBudgetReward(campaignId, requestedBudget).catch((err) => {
          console.error(
            `[TG Ads PATCH /campaigns initializeCampaignBudgetReward Error] (${campaignId}):`,
            err?.message || err
          );
        });
      }

      let dispatchSummary = { eligibleChannelsCount: 0, publishedChannelsCount: 0 };
      if (String(nextStatus).toLowerCase() === "active") {
        const updatedCamp = await fetchCampaignById(campaignId);
        if (updatedCamp) {
          dispatchSummary = await dispatchCampaign(updatedCamp);
        }
      }

      const [finalData, publishedCount] = await Promise.all([
        fetchCampaignById(campaignId),
        syncCampaignPublishedStats(campaignId)
      ]);

      return res.json({
        success: true,
        platform: "TG Ads",
        id: campaignId,
        campaign: {
          ...finalData,
          adFormat,
          stats: {
            ...(finalData?.stats || {}),
            channelsPublished: publishedCount
          }
        },
        eligibleChannelsCount: dispatchSummary.eligibleChannelsCount,
        publishedChannelsCount: dispatchSummary.publishedChannelsCount,
        dispatchSummary
      });
    } catch (err) {
      if (err?.statusCode) {
        return res.status(err.statusCode).json({ error: err.message, platform: "TG Ads" });
      }
      return res.status(400).json({ error: err.message || "تعذر تعديل الحملة", platform: "TG Ads" });
    }
  })
);

router.post(
  "/campaigns/:id/resume",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const campaignId = (req.params.id || "").toString().trim();
    const addBudget = roundMoney(req.body?.addBudget || 0);

    if (!Number.isFinite(addBudget) || addBudget < 0) {
      return res.status(400).json({ error: "قيمة الميزانية المضافة غير صالحة", platform: "TG Ads" });
    }

    const initialCampaign = await fetchCampaignById(campaignId);
    if (!initialCampaign) {
      return res.status(404).json({ error: "الحملة غير موجودة", platform: "TG Ads" });
    }

    const ownerId = String(initialCampaign.advertiserId || "");
    if (ownerId !== req.uid && !req.isAdmin) {
      return res.status(403).json({ error: "غير مصرح لك باستئناف هذه الحملة", platform: "TG Ads" });
    }

    const nowIso = new Date().toISOString();
    const txId = generateId("tx");

    try {
      const resumeResult = await withTransaction(async (client) => {
        const freshRes = await query(
          `SELECT * FROM ${Tables.CAMPAIGNS} WHERE id = $1 FOR UPDATE`,
          [campaignId],
          client
        );
        if (freshRes.rows.length === 0) {
          throw createHttpError(404, "الحملة غير موجودة");
        }
        const camp = mapCampaignRow(freshRes.rows[0]);
        if (camp.settled) {
          throw createHttpError(400, "لا يمكن استئناف حملة تمت تسويتها وإنهاؤها");
        }

        const targetOwnerId = String(camp.advertiserId || req.uid);
        const currBudget = roundMoney(camp.budgetUsd ?? 0);
        const currRemaining = roundMoney(camp.remainingBudgetUsd ?? 0);
        const currStats = { ...(camp.stats || {}) };
        const pendingDraftDebit = Math.max(0, roundMoney(currStats.pendingDraftDebitUsd ?? 0));

        if (pendingDraftDebit > 0) {
          await debitAdvertiserWalletInTx({
            client,
            userId: targetOwnerId,
            amountUsd: pendingDraftDebit,
            txId: generateId("tx"),
            campaignId,
            notes: `خصم ميزانية المسودة عند الاستئناف في TG Ads: ${camp.title || campaignId}`,
            nowIso
          });
          currStats.pendingDraftDebitUsd = 0;
        }

        if (addBudget > 0) {
          const nextBudget = roundMoney(currBudget + addBudget);
          const nextRemaining = roundMoney(currRemaining + addBudget);
          const campaignTitle = camp.title || campaignId;

          await debitAdvertiserWalletInTx({
            client,
            userId: targetOwnerId,
            amountUsd: addBudget,
            txId,
            campaignId,
            notes: `إضافة ميزانية للحملة الإعلانية في TG Ads عند الاستئناف: ${campaignTitle}`,
            nowIso
          });

          await query(
            `UPDATE ${Tables.CAMPAIGNS}
             SET budget_usd = $2,
                 remaining_budget_usd = $3,
                 status = 'active',
                 stats = $4::jsonb,
                 updated_at = $5
             WHERE id = $1`,
            [campaignId, nextBudget, nextRemaining, JSON.stringify(currStats), Date.now()],
            client
          );

          return { nextTotalBudget: nextBudget };
        }

        if (currRemaining <= 0) {
          throw createHttpError(400, "ميزانية الحملة مستهلكة بالكامل؛ يرجى إضافة ميزانية للاستئناف");
        }

        await query(
          `UPDATE ${Tables.CAMPAIGNS}
           SET status = 'active', stats = $2::jsonb, updated_at = $3
           WHERE id = $1`,
          [campaignId, JSON.stringify(currStats), Date.now()],
          client
        );
        return { nextTotalBudget: currBudget };
      });

      if (addBudget > 0) {
        await initializeCampaignBudgetReward(
          campaignId,
          resumeResult.nextTotalBudget
        ).catch((err) => {
          console.error(
            `[TG Ads POST /campaigns/:id/resume initializeCampaignBudgetReward Error] (${campaignId}):`,
            err?.message || err
          );
        });
      }

      const refreshedCamp = await fetchCampaignById(campaignId);
      const dispatchSummary = refreshedCamp
        ? await dispatchCampaign(refreshedCamp)
        : { eligibleChannelsCount: 0, publishedChannelsCount: 0 };

      const [updatedData, publishedCount] = await Promise.all([
        fetchCampaignById(campaignId),
        syncCampaignPublishedStats(campaignId)
      ]);

      res.json({
        success: true,
        platform: "TG Ads",
        id: campaignId,
        campaign: {
          ...updatedData,
          stats: {
            ...(updatedData?.stats || {}),
            channelsPublished: publishedCount
          }
        },
        eligibleChannelsCount: dispatchSummary.eligibleChannelsCount,
        publishedChannelsCount: dispatchSummary.publishedChannelsCount,
        dispatchSummary
      });
    } catch (err) {
      if (err?.statusCode) {
        return res.status(err.statusCode).json({ error: err.message, platform: "TG Ads" });
      }
      res.status(400).json({ error: err.message || "تعذر استئناف الحملة", platform: "TG Ads" });
    }
  })
);

router.post(
  "/campaigns/:campaignId/settle",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const campaignId = (req.params.campaignId || "").toString().trim();
    const hasAdminSpentOverride =
      Boolean(req.isAdmin) && req.body?.spentUsd !== undefined;
    const providedAdminSpentUsd = hasAdminSpentOverride
      ? roundMoney(req.body.spentUsd)
      : null;
    const adminOverrideReason = String(
      req.body?.overrideReason || req.body?.reason || ""
    ).trim();

    if (!campaignId) {
      return res.status(400).json({ error: "معرف الحملة مطلوب", platform: "TG Ads" });
    }

    const preCheckData = await fetchCampaignById(campaignId);
    if (!preCheckData) {
      return res.status(404).json({ error: "الحملة غير موجودة", platform: "TG Ads" });
    }
    if (!req.isAdmin && preCheckData.advertiserId !== req.uid) {
      return res.status(403).json({ error: "غير مصرح لك بتسوية هذه الحملة", platform: "TG Ads" });
    }
    if (preCheckData.settled) {
      return res.status(400).json({ error: "تمت تسوية هذه الحملة مسبقاً", platform: "TG Ads" });
    }

    // فحص وتسوية محصورة بالحملة المطلوبة فقط قبل إغلاقها
    await runScopedSettleCheckBeforeClose(campaignId);
    await removeCampaignPostsFromChannels(campaignId, "ended");

    const nowIso = new Date().toISOString();
    const refundTxId = generateId("tx");

    try {
      const settlementResult = await withTransaction(async (client) => {
        const cRes = await query(
          `SELECT * FROM ${Tables.CAMPAIGNS} WHERE id = $1 FOR UPDATE`,
          [campaignId],
          client
        );
        if (cRes.rows.length === 0) {
          throw createHttpError(404, "الحملة غير موجودة");
        }

        const campaignData = mapCampaignRow(cRes.rows[0]);
        if (!req.isAdmin && campaignData.advertiserId !== req.uid) {
          throw createHttpError(403, "غير مصرح لك بتسوية هذه الحملة");
        }
        if (campaignData.settled) {
          throw createHttpError(400, "تمت تسوية هذه الحملة مسبقاً");
        }

        const budgetUsd = roundMoney(campaignData.budgetUsd ?? 0);
        const settledSpentUsd = roundMoney(campaignData.spentUsd ?? 0);
        const spentUsd =
          hasAdminSpentOverride && Number.isFinite(providedAdminSpentUsd)
            ? Math.min(budgetUsd, Math.max(0, providedAdminSpentUsd))
            : settledSpentUsd;

        const refundAmount = roundMoney(Math.max(0, budgetUsd - spentUsd));

        await query(
          `UPDATE ${Tables.CAMPAIGNS}
           SET spent_budget_usd = $2,
               remaining_budget_usd = 0,
               status = 'ended',
               settled = TRUE,
               settled_refund_usd = $3,
               ended_at = $4,
               updated_at = $5
           WHERE id = $1`,
          [campaignId, spentUsd, refundAmount, nowIso, Date.now()],
          client
        );

        const overrideNote = hasAdminSpentOverride
          ? ` [admin_spent_override: from=${settledSpentUsd} to=${spentUsd}, reason=${adminOverrideReason || "not_provided"}]`
          : "";

        const refundTx = await refundAdvertiserWalletInTx({
          client,
          userId: campaignData.advertiserId,
          refundAmountUsd: refundAmount,
          txId: refundTxId,
          campaignId,
          notes: `إعادة الميزانية المتبقية تلقائياً في TG Ads بعد انتهاء الحملة: ${campaignData.title || campaignId}${overrideNote}`,
          nowIso,
          adjustTotalSpent: true
        });

        return {
          campaign: {
            ...campaignData,
            spentUsd,
            spentBudget: spentUsd,
            spentAmount: spentUsd,
            remainingBudgetUsd: 0,
            remainingBudget: 0,
            status: "ended",
            settled: true,
            settledRefundUsd: refundAmount,
            endedAt: nowIso
          },
          refundAmountUsd: refundAmount,
          refundTransaction: refundTx
        };
      });

      return res.json({
        success: true,
        platform: "TG Ads",
        ...settlementResult
      });
    } catch (err) {
      if (err?.statusCode) {
        return res.status(err.statusCode).json({ error: err.message, platform: "TG Ads" });
      }
      return res.status(400).json({ error: err.message || "تعذر تسوية ميزانية الحملة", platform: "TG Ads" });
    }
  })
);

router.delete(
  "/campaigns/:id",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const campaignId = (req.params.id || "").toString().trim();
    if (!campaignId) {
      return res.status(400).json({ error: "معرف الحملة مطلوب", platform: "TG Ads" });
    }

    const campaign = await fetchCampaignById(campaignId);
    if (!campaign) {
      return res.status(404).json({ error: "الحملة غير موجودة", platform: "TG Ads" });
    }

    const ownerId = String(campaign.advertiserId || "");
    if (!req.isAdmin && ownerId !== req.uid) {
      return res.status(403).json({ error: "غير مصرح لك بحذف هذه الحملة", platform: "TG Ads" });
    }

    await runScopedCampaignSettlement(campaignId, { budgetMs: 6000, force: false });
    await removeCampaignPostsFromChannels(campaignId, "deleted", true);

    const nowIso = new Date().toISOString();
    const refundTxId = generateId("tx");

    try {
      const deleteResult = await withTransaction(async (client) => {
        const freshRes = await query(
          `SELECT * FROM ${Tables.CAMPAIGNS} WHERE id = $1 FOR UPDATE`,
          [campaignId],
          client
        );
        if (freshRes.rows.length === 0) {
          throw createHttpError(404, "الحملة غير موجودة");
        }
        const freshCampaign = mapCampaignRow(freshRes.rows[0]);
        const freshStatusLower = String(freshCampaign.status || "").toLowerCase();
        const freshIsDraft = freshStatusLower === "draft";
        const remainingBudgetUsd = roundMoney(freshCampaign.remainingBudgetUsd ?? 0);
        const notSettled = !freshCampaign.settled;
        const pendingDraftDebit = Math.max(
          0,
          roundMoney(freshCampaign.stats?.pendingDraftDebitUsd ?? 0)
        );
        const refundableRemaining = roundMoney(
          Math.max(0, remainingBudgetUsd - pendingDraftDebit)
        );

        let refundedAmountUsd = 0;
        let refundTransaction = null;

        if (!freshIsDraft && notSettled && refundableRemaining > 0) {
          const targetOwnerId = String(freshCampaign.advertiserId || req.uid);
          refundTransaction = await refundAdvertiserWalletInTx({
            client,
            userId: targetOwnerId,
            refundAmountUsd: refundableRemaining,
            txId: refundTxId,
            campaignId,
            notes: `إعادة الميزانية المتبقية في TG Ads عند حذف الحملة: ${freshCampaign.title || campaignId}`,
            nowIso,
            adjustTotalSpent: true
          });
          refundedAmountUsd = refundableRemaining;
        }

        await query(`DELETE FROM ${Tables.CAMPAIGNS} WHERE id = $1`, [campaignId], client);
        return { refundedAmountUsd, refundTransaction };
      });

      return res.json({
        success: true,
        platform: "TG Ads",
        id: campaignId,
        deleted: true,
        ...deleteResult
      });
    } catch (err) {
      if (err?.statusCode) {
        return res.status(err.statusCode).json({ error: err.message, platform: "TG Ads" });
      }
      return res.status(400).json({ error: err.message || "تعذر حذف الحملة", platform: "TG Ads" });
    }
  })
);

export default router;
