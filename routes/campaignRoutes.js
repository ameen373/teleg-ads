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
  MEDIA_STORAGE_CHAT_ID,
  VIEW_PRECISION_DECIMALS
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
  syncViewsAndSettle
} from "../services/campaignService.js";
import {
  isForceSyncRequested,
  triggerPassiveMonitoringIfDue
} from "../jobs/releaseEarningsJob.js";

const router = express.Router();
const CAMPAIGNS_LIST_LIMIT = 50;
const POST_LOGS_PER_CAMPAIGN_LIMIT = 50;
const PRECISION_DECIMALS =
  Number.isInteger(VIEW_PRECISION_DECIMALS) && VIEW_PRECISION_DECIMALS >= 6
    ? VIEW_PRECISION_DECIMALS
    : 6;

function roundPreciseAmount(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  const rounded = Number(num.toFixed(PRECISION_DECIMALS));
  return Object.is(rounded, -0) ? 0 : rounded;
}

function resolveCampaignViews(docData) {
  const stats = docData?.stats || {};
  const candidates = [
    docData?.totalViews,
    docData?.total_views,
    stats?.totalViews,
    stats?.views
  ].map((v) => Number(v));

  let maxViews = 0;
  for (const val of candidates) {
    if (Number.isFinite(val) && val > maxViews) {
      maxViews = val;
    }
  }
  return maxViews;
}

function resolveCampaignSpent(docData) {
  const candidates = [
    docData?.spentUsd,
    docData?.spentBudgetUsd,
    docData?.spentBudget,
    docData?.spentAmount,
    docData?.spent
  ].map((v) => Number(v));

  for (const val of candidates) {
    if (Number.isFinite(val) && val >= 0) {
      return roundPreciseAmount(val);
    }
  }
  return 0;
}

function resolveCampaignBudget(docData) {
  const candidates = [
    docData?.budgetUsd,
    docData?.budgetAmount,
    docData?.budget
  ].map((v) => Number(v));

  for (const val of candidates) {
    if (Number.isFinite(val) && val >= 0) {
      return roundPreciseAmount(val);
    }
  }
  return 0;
}

function resolveCampaignRemaining(docData, budgetUsd, spentUsd) {
  const candidates = [
    docData?.remainingBudgetUsd,
    docData?.remainingBudget,
    docData?.remaining_budget_usd,
    docData?.remaining_budget
  ].map((v) => Number(v));

  for (const val of candidates) {
    if (Number.isFinite(val) && val >= 0) {
      return roundPreciseAmount(val);
    }
  }
  return roundPreciseAmount(Math.max(0, budgetUsd - spentUsd));
}

function enrichCampaignMetrics(docData, overrides = {}) {
  const budgetUsd = resolveCampaignBudget(docData);
  const spentUsd = resolveCampaignSpent(docData);
  const remainingBudgetUsd = resolveCampaignRemaining(docData, budgetUsd, spentUsd);
  const totalViews = resolveCampaignViews(docData);
  const storedStats = docData?.stats || {};
  const channelsPublished =
    overrides.channelsPublished !== undefined
      ? Number(overrides.channelsPublished)
      : Number(storedStats.channelsPublished ?? 0);

  const mergedStats = {
    ...storedStats,
    totalViews,
    spentUsd,
    spentBudgetUsd: spentUsd,
    remainingBudgetUsd,
    channelsPublished
  };

  return {
    ...docData,
    budget: budgetUsd,
    budgetUsd,
    spentAmount: spentUsd,
    spentBudget: spentUsd,
    spentUsd,
    remainingBudget: remainingBudgetUsd,
    remainingBudgetUsd,
    totalViews,
    stats: mergedStats
  };
}

function isPeriodicRefreshRequested(req) {
  const raw = String(
    req?.query?.refresh ??
      req?.query?.periodicSync ??
      req?.query?.autoSync ??
      req?.query?.live ??
      ""
  )
    .trim()
    .toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

async function runCampaignSyncIfRequestedOrDue(req, options = {}) {
  const force = isForceSyncRequested(req);
  const periodic = isPeriodicRefreshRequested(req);
  const includeChannelPermissions = Boolean(options?.includeChannelPermissions);

  if (force || periodic) {
    await triggerPassiveMonitoringIfDue({
      force: true,
      includeChannelPermissions
    }).catch((err) => {
      console.warn("[campaignRoutes sync error]:", err?.message || err);
    });
    return;
  }

  await triggerPassiveMonitoringIfDue({
    force: false,
    includeChannelPermissions
  }).catch((err) => {
    console.warn("[campaignRoutes passive sync error]:", err?.message || err);
  });
}

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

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

router.post(
  "/media/upload",
  telegramAuthMiddleware,
  uploadMiddleware,
  asyncHandler(async (req, res) => {
    if (!req.file) {
      return res.status(400).json({ error: "لم يتم اختيار ملف صورة أو فيديو" });
    }
    if (!BOT_TOKEN) {
      return res.status(503).json({ error: "BOT_TOKEN غير مضبوط على الخادم" });
    }
    if (!MEDIA_STORAGE_CHAT_ID) {
      return res.status(503).json({
        error: "لم يتم ضبط دردشة تخزين (MEDIA_STORAGE_CHAT_ID أو VIEWS_CHECK_CHAT_ID أو OWNER_ID)"
      });
    }

    const mediaKind = detectMediaKind(req.file.mimetype, req.file.originalname);
    if (!mediaKind) {
      return res.status(400).json({ error: "يُسمح فقط برفع الصور أو مقاطع الفيديو" });
    }
    const isVideo = mediaKind === "video";

    const fileName = `campaigns/${Date.now()}_${resolveDefaultFileName(
      mediaKind,
      req.file.originalname,
      req.file.mimetype
    )}`;
    const uploaded = await saveBufferToStorage(req.file.buffer, fileName, req.file.mimetype);

    return res.json({
      mediaUrl: uploaded.mediaUrl,
      mediaType: isVideo ? "video" : "photo"
    });
  })
);

router.get(
  "/campaigns/budget-rewards",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    await runCampaignSyncIfRequestedOrDue(req);

    const requestedStatus = String(req.query?.status || "")
      .trim()
      .toLowerCase();
    const validStatuses = new Set(Object.values(BUDGET_REWARD_STATUS));

    if (requestedStatus && requestedStatus !== "all" && !validStatuses.has(requestedStatus)) {
      return res.status(400).json({
        error: "حالة المكافأة غير صالحة؛ القيم المسموحة هي: pending أو claimable أو claimed"
      });
    }

    const data = await getAdvertiserBudgetRewards(req.uid);
    const filteredRewards =
      requestedStatus && requestedStatus !== "all"
        ? data.rewards.filter((item) => String(item.status || "").toLowerCase() === requestedStatus)
        : data.rewards;

    return res.json({
      success: true,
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
      return res.status(400).json({ error: "معرف الحملة مطلوب" });
    }

    await runCampaignSyncIfRequestedOrDue(req);

    const campRes = await query(
      `SELECT * FROM ${Tables.CAMPAIGNS} WHERE id = $1 LIMIT 1`,
      [campaignId]
    );
    if (campRes.rows.length === 0) {
      return res.status(404).json({ error: "الحملة غير موجودة" });
    }

    const campaignData = mapCampaignRow(campRes.rows[0]);
    const ownerId = String(campaignData.advertiserId || "").trim();

    if (!req.isAdmin && ownerId !== req.uid) {
      return res.status(403).json({ error: "غير مصرح لك بالاطلاع على مكافأة هذه الحملة" });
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
      campaignId,
      reward: rewardItem,
      claimsHistory: campaignClaims
    });
  })
);

router.get(
  "/campaigns",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    await runCampaignSyncIfRequestedOrDue(req);

    const includeLogs =
      String(req.query?.includeLogs ?? req.query?.withLogs ?? "")
        .trim()
        .toLowerCase() === "1" ||
      String(req.query?.includeLogs ?? req.query?.withLogs ?? "")
        .trim()
        .toLowerCase() === "true";

    const campRes = await query(
      `SELECT * FROM ${Tables.CAMPAIGNS} WHERE advertiser_id = $1 LIMIT $2`,
      [req.uid, CAMPAIGNS_LIST_LIMIT]
    );

    if (campRes.rows.length === 0) {
      return res.json({ campaigns: [] });
    }

    const campaigns = await Promise.all(
      campRes.rows.map(async (row) => {
        const docData = mapCampaignRow(row);

        if (!includeLogs) {
          return enrichCampaignMetrics(docData);
        }

        const logsRes = await query(
          `SELECT * FROM ${Tables.POST_LOGS} WHERE campaign_id = $1 LIMIT $2`,
          [docData.id, POST_LOGS_PER_CAMPAIGN_LIMIT]
        );

        const postLogs = logsRes.rows.map((lRow) => {
          const logData = mapPostLogRow(lRow);
          const countedViews = Number(
            logData.countedViews ?? logData.trackedViews ?? logData.views ?? 0
          );
          const settledAmount = roundPreciseAmount(
            logData.settledAmount ?? logData.earnedUsd ?? 0
          );
          return {
            id: logData.id,
            channelId: logData.channelId,
            countedViews: Number.isFinite(countedViews) ? countedViews : 0,
            settledAmount,
            status: logData.status || "published",
            publishedAt: logData.publishedAt
          };
        });

        const actualPublishedCount = postLogs.filter(
          (l) => String(l.status || "").toLowerCase() === "published"
        ).length;

        const enriched = enrichCampaignMetrics(docData, {
          channelsPublished: actualPublishedCount
        });

        return {
          ...enriched,
          logs: postLogs,
          postLogs
        };
      })
    );

    res.json({ campaigns: sortByCreatedAtDesc(campaigns) });
  })
);

router.post(
  "/campaigns",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const payload = req.body || {};
    const isDraft = payload.saveAsDraft === true;
    const title = (payload.title || "").toString().trim();
    const adText = (payload.adText || payload.postText || payload.content || "")
      .toString()
      .trim();
    const budgetUsd = roundMoney(payload.budgetUsd ?? payload.budget ?? 0);

    if (!isDraft && (!title || !adText || !Number.isFinite(budgetUsd) || budgetUsd <= 0)) {
      return res.status(400).json({ error: "يرجى استكمال بيانات الحملة والميزانية" });
    }

    await ensureUserDoc(req.uid);

    let mediaUrl = String(payload.mediaUrl || "").trim();
    let uploadedMediaType = "";
    if (payload.mediaBase64) {
      if (!BOT_TOKEN) {
        return res.status(503).json({ error: "BOT_TOKEN غير مضبوط على الخادم" });
      }
      if (!MEDIA_STORAGE_CHAT_ID) {
        return res.status(503).json({
          error: "لم يتم ضبط دردشة تخزين (MEDIA_STORAGE_CHAT_ID أو VIEWS_CHECK_CHAT_ID أو OWNER_ID)"
        });
      }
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
      title: title.slice(0, 100),
      adText: adText.slice(0, 1000),
      postText: adText.slice(0, 1000),
      content: adText.slice(0, 1000),
      mediaUrl,
      mediaType: resolvedMediaType,
      buttonText: payload.buttonText || "Open",
      buttonUrl: payload.buttonUrl || "",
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
          const uRes = await query(
            `SELECT * FROM ${Tables.USERS} WHERE telegram_user_id = $1 FOR UPDATE`,
            [req.uid],
            client
          );
          if (uRes.rows.length === 0) {
            throw new Error("حساب المعلن غير موجود");
          }
          const userData = mapUserRow(uRes.rows[0]);
          const currentBalance = roundMoney(userData.balanceUsd ?? 0);

          if (currentBalance < budgetUsd) {
            throw new Error("رصيد المحفظة غير كافٍ لتغطية ميزانية الحملة");
          }

          const nextBalance = roundMoney(currentBalance - budgetUsd);
          spendTx = createTransactionRecord({
            id: txId,
            userId: req.uid,
            userTelegramId: req.uid,
            walletType: "advertiser",
            type: TRANSACTION_TYPES.CAMPAIGN_SPEND,
            status: TRANSACTION_STATUS.COMPLETED,
            amountUsd: budgetUsd,
            feeUsd: 0,
            netAmountUsd: budgetUsd,
            campaignId,
            notes: `حجز ميزانية الحملة الإعلانية: ${campaignRecord.title}`,
            createdAt: nowIso,
            updatedAt: nowIso
          });

          await query(
            `UPDATE ${Tables.USERS}
             SET balance_usd = $2,
                 total_spent_usd = $3,
                 updated_at = $4::timestamptz
             WHERE telegram_user_id = $1`,
            [
              req.uid,
              nextBalance,
              roundMoney((userData.totalSpentUsd || 0) + budgetUsd),
              nowIso
            ],
            client
          );
          await insertTransactionInClient(spendTx, nowIso, client);
        }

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
            JSON.stringify(campaignRecord.stats || {}),
            campaignRecord.createdAt,
            campaignRecord.updatedAt
          ],
          client
        );

        return { id: campaignId, campaign: campaignRecord, transaction: spendTx };
      });

      if (budgetUsd > 0) {
        await initializeCampaignBudgetReward(campaignId, budgetUsd).catch((err) => {
          console.error(
            `[POST /campaigns initializeCampaignBudgetReward Error] (${campaignId}):`,
            err?.message || err
          );
        });
      }

      let dispatchSummary = { eligibleChannelsCount: 0, publishedChannelsCount: 0 };
      if (status === "active") {
        const cRes = await query(
          `SELECT * FROM ${Tables.CAMPAIGNS} WHERE id = $1 LIMIT 1`,
          [campaignId]
        );
        if (cRes.rows.length > 0) {
          dispatchSummary = await dispatchCampaign(mapCampaignRow(cRes.rows[0]));
        }
      }

      const freshRes = await query(
        `SELECT * FROM ${Tables.CAMPAIGNS} WHERE id = $1 LIMIT 1`,
        [campaignId]
      );
      const latestCampaign = freshRes.rows[0]
        ? enrichCampaignMetrics(mapCampaignRow(freshRes.rows[0]))
        : enrichCampaignMetrics(created.campaign);

      return res.status(201).json({
        success: true,
        id: created.id,
        campaign: latestCampaign,
        transaction: created.transaction,
        eligibleChannelsCount: dispatchSummary.eligibleChannelsCount,
        publishedChannelsCount: dispatchSummary.publishedChannelsCount,
        dispatchSummary
      });
    } catch (err) {
      return res.status(400).json({ error: err.message || "تعذر إنشاء الحملة" });
    }
  })
);

router.patch(
  "/campaigns/:id",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const campaignId = (req.params.id || "").toString().trim();
    const body = req.body || {};

    const campRes = await query(
      `SELECT * FROM ${Tables.CAMPAIGNS} WHERE id = $1 LIMIT 1`,
      [campaignId]
    );
    if (campRes.rows.length === 0) {
      return res.status(404).json({ error: "الحملة غير موجودة" });
    }

    const existingCampaign = mapCampaignRow(campRes.rows[0]);
    const ownerId = String(existingCampaign.advertiserId || "");
    if (!req.isAdmin && ownerId !== req.uid) {
      return res.status(403).json({ error: "غير مصرح لك بتعديل هذه الحملة" });
    }
    if (existingCampaign.settled) {
      return res.status(400).json({ error: "لا يمكن تعديل حملة تمت تسويتها وإنهاؤها" });
    }

    const allowedStatuses = new Set(["active", "paused", "draft"]);
    let nextStatus = existingCampaign.status || "draft";
    if (body.status !== undefined) {
      const candidateStatus = String(body.status || "").trim();
      if (!allowedStatuses.has(candidateStatus)) {
        return res.status(400).json({ error: "حالة الحملة غير صالحة" });
      }
      nextStatus = candidateStatus;
    }

    if (String(nextStatus).toLowerCase() === "paused") {
      await syncViewsAndSettle();
      await removeCampaignPostsFromChannels(campaignId, "paused");
    }

    const nowIso = new Date().toISOString();
    const hasBudgetUpdate = body.budgetUsd !== undefined || body.budget !== undefined;
    const requestedBudget = hasBudgetUpdate
      ? roundMoney(body.budgetUsd ?? body.budget)
      : null;

    if (hasBudgetUpdate && (!Number.isFinite(requestedBudget) || requestedBudget < 0)) {
      return res.status(400).json({ error: "قيمة الميزانية غير صالحة" });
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
          throw new Error("الحملة غير موجودة");
        }
        const curr = mapCampaignRow(freshRes.rows[0]);
        if (curr.settled) {
          throw new Error("لا يمكن تعديل حملة تمت تسويتها وإنهاؤها");
        }
        const currStatusLower = String(curr.status || "").toLowerCase();
        const nextStatusLower = String(nextStatus).toLowerCase();

        const currBudget = roundMoney(curr.budgetUsd ?? 0);
        const currSpent = roundPreciseAmount(curr.spentUsd ?? 0);
        const currRemaining = roundPreciseAmount(
          curr.remainingBudgetUsd ?? Math.max(0, currBudget - currSpent)
        );

        let nextBudget = currBudget;
        let nextRemaining = currRemaining;

        const targetOwnerId = String(curr.advertiserId || req.uid);
        const uRes = await query(
          `SELECT * FROM ${Tables.USERS} WHERE telegram_user_id = $1 FOR UPDATE`,
          [targetOwnerId],
          client
        );
        const userData = uRes.rows[0] ? mapUserRow(uRes.rows[0]) : null;

        if (hasBudgetUpdate && requestedBudget !== currBudget) {
          const diff = roundMoney(requestedBudget - currBudget);

          if (diff > 0) {
            if (nextStatusLower !== "draft") {
              if (!userData) {
                throw new Error("حساب المعلن غير موجود");
              }
              const currentBalance = roundMoney(userData.balanceUsd ?? 0);
              if (currentBalance < diff) {
                throw new Error("رصيد المحفظة غير كافٍ لتغطية الزيادة في ميزانية الحملة");
              }
              const nextBalance = roundMoney(currentBalance - diff);
              await query(
                `UPDATE ${Tables.USERS}
                 SET balance_usd = $2,
                     total_spent_usd = $3,
                     updated_at = $4::timestamptz
                 WHERE telegram_user_id = $1`,
                [
                  targetOwnerId,
                  nextBalance,
                  roundMoney((userData.totalSpentUsd || 0) + diff),
                  nowIso
                ],
                client
              );
              await insertTransactionInClient(
                createTransactionRecord({
                  id: budgetTxId,
                  userId: targetOwnerId,
                  userTelegramId: targetOwnerId,
                  walletType: "advertiser",
                  type: TRANSACTION_TYPES.CAMPAIGN_SPEND,
                  status: TRANSACTION_STATUS.COMPLETED,
                  amountUsd: diff,
                  feeUsd: 0,
                  netAmountUsd: diff,
                  campaignId,
                  notes: `زيادة ميزانية الحملة الإعلانية: ${curr.title || campaignId}`,
                  createdAt: nowIso,
                  updatedAt: nowIso
                }),
                nowIso,
                client
              );
            }
            nextBudget = requestedBudget;
            nextRemaining = roundPreciseAmount(currRemaining + diff);
          } else if (diff < 0) {
            const reduction = roundMoney(Math.abs(diff));
            const maxReducible = Math.min(reduction, currRemaining);
            nextBudget = roundPreciseAmount(Math.max(currSpent, currBudget - maxReducible));
            nextRemaining = roundPreciseAmount(Math.max(0, currRemaining - maxReducible));

            if (
              maxReducible > 0 &&
              (currStatusLower === "draft" || currStatusLower === "paused") &&
              userData
            ) {
              const currentBalance = roundMoney(userData.balanceUsd ?? 0);
              const nextBalance = roundMoney(currentBalance + maxReducible);
              await query(
                `UPDATE ${Tables.USERS}
                 SET balance_usd = $2,
                     total_spent_usd = $3,
                     updated_at = $4::timestamptz
                 WHERE telegram_user_id = $1`,
                [
                  targetOwnerId,
                  nextBalance,
                  roundMoney(Math.max(0, (userData.totalSpentUsd || 0) - maxReducible)),
                  nowIso
                ],
                client
              );
              await insertTransactionInClient(
                createTransactionRecord({
                  id: budgetTxId,
                  userId: targetOwnerId,
                  userTelegramId: targetOwnerId,
                  walletType: "advertiser",
                  type: TRANSACTION_TYPES.CAMPAIGN_REFUND,
                  status: TRANSACTION_STATUS.COMPLETED,
                  amountUsd: maxReducible,
                  feeUsd: 0,
                  netAmountUsd: maxReducible,
                  campaignId,
                  notes: `استرداد فرق تقليل ميزانية الحملة: ${curr.title || campaignId}`,
                  createdAt: nowIso,
                  updatedAt: nowIso
                }),
                nowIso,
                client
              );
            }
          }
        }

        const nextTitle =
          body.title !== undefined
            ? String(body.title || "").trim().slice(0, 100)
            : curr.title;

        const rawText = body.adText ?? body.postText ?? body.content;
        const nextAdText =
          rawText !== undefined
            ? String(rawText || "").trim().slice(0, 1000)
            : curr.adText;

        const nextMediaUrl =
          body.mediaUrl !== undefined ? String(body.mediaUrl || "").trim() : curr.mediaUrl;
        const nextMediaType =
          body.mediaType !== undefined
            ? String(body.mediaType || "none").trim().toLowerCase() || "none"
            : curr.mediaType;
        const nextButtonText =
          body.buttonText !== undefined
            ? String(body.buttonText || "").trim()
            : curr.buttonText;
        const nextButtonUrl =
          body.buttonUrl !== undefined
            ? String(body.buttonUrl || "").trim()
            : curr.buttonUrl;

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
               updated_at = $14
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
            Date.now()
          ],
          client
        );
      });

      if (hasBudgetUpdate) {
        await initializeCampaignBudgetReward(campaignId, requestedBudget).catch((err) => {
          console.error(
            `[PATCH /campaigns initializeCampaignBudgetReward Error] (${campaignId}):`,
            err?.message || err
          );
        });
      }

      const updatedRes = await query(
        `SELECT * FROM ${Tables.CAMPAIGNS} WHERE id = $1 LIMIT 1`,
        [campaignId]
      );
      const updatedCamp = mapCampaignRow(updatedRes.rows[0]);
      let dispatchSummary = { eligibleChannelsCount: 0, publishedChannelsCount: 0 };

      if (String(nextStatus).toLowerCase() === "active") {
        dispatchSummary = await dispatchCampaign(updatedCamp);
      }

      const finalRes = await query(
        `SELECT * FROM ${Tables.CAMPAIGNS} WHERE id = $1 LIMIT 1`,
        [campaignId]
      );
      const publishedCount = await syncCampaignPublishedStats(campaignId);
      const finalData = enrichCampaignMetrics(mapCampaignRow(finalRes.rows[0]), {
        channelsPublished: publishedCount
      });

      return res.json({
        success: true,
        id: campaignId,
        campaign: finalData,
        eligibleChannelsCount: dispatchSummary.eligibleChannelsCount,
        publishedChannelsCount: dispatchSummary.publishedChannelsCount,
        dispatchSummary
      });
    } catch (err) {
      return res.status(400).json({ error: err.message || "تعذر تعديل الحملة" });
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
      return res.status(400).json({ error: "قيمة الميزانية المضافة غير صالحة" });
    }

    const campRes = await query(
      `SELECT * FROM ${Tables.CAMPAIGNS} WHERE id = $1 LIMIT 1`,
      [campaignId]
    );
    if (campRes.rows.length === 0) {
      return res.status(404).json({ error: "الحملة غير موجودة" });
    }

    const initialCampaign = mapCampaignRow(campRes.rows[0]);
    const ownerId = String(initialCampaign.advertiserId || "");
    if (ownerId !== req.uid && !req.isAdmin) {
      return res.status(403).json({ error: "غير مصرح لك باستئناف هذه الحملة" });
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
          throw new Error("الحملة غير موجودة");
        }
        const camp = mapCampaignRow(freshRes.rows[0]);
        if (camp.settled) {
          throw new Error("لا يمكن استئناف حملة تمت تسويتها وإنهاؤها");
        }

        const targetOwnerId = String(camp.advertiserId || req.uid);
        const currBudget = roundMoney(camp.budgetUsd ?? 0);
        const currRemaining = roundPreciseAmount(camp.remainingBudgetUsd ?? 0);

        if (addBudget > 0) {
          const uRes = await query(
            `SELECT * FROM ${Tables.USERS} WHERE telegram_user_id = $1 FOR UPDATE`,
            [targetOwnerId],
            client
          );
          if (uRes.rows.length === 0) {
            throw new Error("حساب المعلن غير موجود");
          }
          const userData = mapUserRow(uRes.rows[0]);
          const currentBal = roundMoney(userData.balanceUsd ?? 0);
          if (currentBal < addBudget) {
            throw new Error("رصيد المحفظة غير كافٍ لشحن ميزانية الحملة");
          }
          const nextBal = roundMoney(currentBal - addBudget);
          const nextBudget = roundMoney(currBudget + addBudget);
          const nextRemaining = roundPreciseAmount(currRemaining + addBudget);
          const campaignTitle = camp.title || campaignId;

          const spendTx = createTransactionRecord({
            id: txId,
            userId: targetOwnerId,
            userTelegramId: targetOwnerId,
            walletType: "advertiser",
            type: TRANSACTION_TYPES.CAMPAIGN_SPEND,
            status: TRANSACTION_STATUS.COMPLETED,
            amountUsd: addBudget,
            feeUsd: 0,
            netAmountUsd: addBudget,
            campaignId,
            notes: `إضافة ميزانية للحملة الإعلانية عند الاستئناف: ${campaignTitle}`,
            createdAt: nowIso,
            updatedAt: nowIso
          });

          await query(
            `UPDATE ${Tables.USERS}
             SET balance_usd = $2,
                 total_spent_usd = $3,
                 updated_at = $4::timestamptz
             WHERE telegram_user_id = $1`,
            [
              targetOwnerId,
              nextBal,
              roundMoney((userData.totalSpentUsd || 0) + addBudget),
              nowIso
            ],
            client
          );
          await insertTransactionInClient(spendTx, nowIso, client);
          await query(
            `UPDATE ${Tables.CAMPAIGNS}
             SET budget_usd = $2,
                 remaining_budget_usd = $3,
                 status = 'active',
                 updated_at = $4
             WHERE id = $1`,
            [campaignId, nextBudget, nextRemaining, Date.now()],
            client
          );

          return { nextTotalBudget: nextBudget };
        }

        if (currRemaining <= 0) {
          throw new Error("ميزانية الحملة مستهلكة بالكامل؛ يرجى إضافة ميزانية للاستئناف");
        }

        await query(
          `UPDATE ${Tables.CAMPAIGNS} SET status = 'active', updated_at = $2 WHERE id = $1`,
          [campaignId, Date.now()],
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
            `[POST /campaigns/:id/resume initializeCampaignBudgetReward Error] (${campaignId}):`,
            err?.message || err
          );
        });
      }

      const refreshedRes = await query(
        `SELECT * FROM ${Tables.CAMPAIGNS} WHERE id = $1 LIMIT 1`,
        [campaignId]
      );
      const dispatchSummary = await dispatchCampaign(mapCampaignRow(refreshedRes.rows[0]));

      const updatedRes = await query(
        `SELECT * FROM ${Tables.CAMPAIGNS} WHERE id = $1 LIMIT 1`,
        [campaignId]
      );
      const publishedCount = await syncCampaignPublishedStats(campaignId);
      const updatedData = enrichCampaignMetrics(mapCampaignRow(updatedRes.rows[0]), {
        channelsPublished: publishedCount
      });

      res.json({
        success: true,
        id: campaignId,
        campaign: updatedData,
        eligibleChannelsCount: dispatchSummary.eligibleChannelsCount,
        publishedChannelsCount: dispatchSummary.publishedChannelsCount,
        dispatchSummary
      });
    } catch (err) {
      res.status(400).json({ error: err.message || "تعذر استئناف الحملة" });
    }
  })
);

router.post(
  "/campaigns/:campaignId/settle",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const campaignId = (req.params.campaignId || "").toString().trim();
    const providedSpentUsd =
      req.body?.spentUsd !== undefined ? roundPreciseAmount(req.body.spentUsd) : null;

    if (!campaignId) {
      return res.status(400).json({ error: "معرف الحملة مطلوب" });
    }

    const preRes = await query(
      `SELECT * FROM ${Tables.CAMPAIGNS} WHERE id = $1 LIMIT 1`,
      [campaignId]
    );
    if (preRes.rows.length === 0) {
      return res.status(404).json({ error: "الحملة غير موجودة" });
    }
    const preCheckData = mapCampaignRow(preRes.rows[0]);
    if (!req.isAdmin && preCheckData.advertiserId !== req.uid) {
      return res.status(403).json({ error: "غير مصرح لك بتسوية هذه الحملة" });
    }
    if (preCheckData.settled) {
      return res.status(400).json({ error: "تمت تسوية هذه الحملة مسبقاً" });
    }

    await syncViewsAndSettle();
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
          throw new Error("الحملة غير موجودة");
        }

        const campaignData = mapCampaignRow(cRes.rows[0]);
        if (!req.isAdmin && campaignData.advertiserId !== req.uid) {
          throw new Error("غير مصرح لك بتسوية هذه الحملة");
        }
        if (campaignData.settled) {
          throw new Error("تمت تسوية هذه الحملة مسبقاً");
        }

        const budgetUsd = resolveCampaignBudget(campaignData);
        const spentUsd =
          providedSpentUsd !== null
            ? roundPreciseAmount(Math.min(budgetUsd, Math.max(0, providedSpentUsd)))
            : resolveCampaignSpent(campaignData);

        const refundAmount = roundPreciseAmount(Math.max(0, budgetUsd - spentUsd));
        const uRes = await query(
          `SELECT * FROM ${Tables.USERS} WHERE telegram_user_id = $1 FOR UPDATE`,
          [campaignData.advertiserId],
          client
        );

        if (uRes.rows.length === 0) {
          throw new Error("حساب المعلن غير موجود");
        }

        const advertiserData = mapUserRow(uRes.rows[0]);
        const currentBal = roundMoney(advertiserData.balanceUsd ?? 0);
        const nextBalance = roundMoney(currentBal + refundAmount);
        const nextTotalSpent = roundPreciseAmount(
          Math.max(0, Number(advertiserData.totalSpentUsd || 0) - refundAmount)
        );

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

        await query(
          `UPDATE ${Tables.USERS}
           SET balance_usd = $2,
               total_spent_usd = $3,
               updated_at = $4::timestamptz
           WHERE telegram_user_id = $1`,
          [campaignData.advertiserId, nextBalance, nextTotalSpent, nowIso],
          client
        );

        let refundTx = null;
        if (refundAmount > 0) {
          refundTx = createTransactionRecord({
            id: refundTxId,
            userId: campaignData.advertiserId,
            userTelegramId: campaignData.advertiserId,
            walletType: "advertiser",
            type: TRANSACTION_TYPES.CAMPAIGN_REFUND,
            status: TRANSACTION_STATUS.COMPLETED,
            amountUsd: refundAmount,
            feeUsd: 0,
            netAmountUsd: refundAmount,
            campaignId,
            notes: `إعادة الميزانية المتبقية تلقائياً بعد انتهاء الحملة: ${campaignData.title || campaignId}`,
            createdAt: nowIso,
            updatedAt: nowIso
          });
          await insertTransactionInClient(refundTx, nowIso, client);
        }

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
        ...settlementResult
      });
    } catch (err) {
      return res.status(400).json({ error: err.message || "تعذر تسوية ميزانية الحملة" });
    }
  })
);

router.delete(
  "/campaigns/:id",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const campaignId = (req.params.id || "").toString().trim();
    if (!campaignId) {
      return res.status(400).json({ error: "معرف الحملة مطلوب" });
    }

    const campRes = await query(
      `SELECT * FROM ${Tables.CAMPAIGNS} WHERE id = $1 LIMIT 1`,
      [campaignId]
    );
    if (campRes.rows.length === 0) {
      return res.status(404).json({ error: "الحملة غير موجودة" });
    }

    const campaign = mapCampaignRow(campRes.rows[0]);
    const ownerId = String(campaign.advertiserId || "");
    if (!req.isAdmin && ownerId !== req.uid) {
      return res.status(403).json({ error: "غير مصرح لك بحذف هذه الحملة" });
    }

    const statusLower = String(campaign.status || "").toLowerCase();
    const isPublishedOrPaused = [
      "active",
      "published",
      "paused",
      "scheduled"
    ].includes(statusLower);

    if (isPublishedOrPaused) {
      await syncViewsAndSettle().catch(() => {});
    }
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
          throw new Error("الحملة غير موجودة");
        }
        const freshCampaign = mapCampaignRow(freshRes.rows[0]);
        const freshStatusLower = String(freshCampaign.status || "").toLowerCase();
        const freshIsDraft = freshStatusLower === "draft";
        const remainingBudgetUsd = roundPreciseAmount(freshCampaign.remainingBudgetUsd ?? 0);
        const notSettled = !freshCampaign.settled;

        let refundedAmountUsd = 0;
        let refundTransaction = null;

        if (!freshIsDraft && notSettled && remainingBudgetUsd > 0) {
          const targetOwnerId = String(freshCampaign.advertiserId || req.uid);
          const uRes = await query(
            `SELECT * FROM ${Tables.USERS} WHERE telegram_user_id = $1 FOR UPDATE`,
            [targetOwnerId],
            client
          );

          if (uRes.rows.length > 0) {
            const userData = mapUserRow(uRes.rows[0]);
            const currentBal = roundMoney(userData.balanceUsd ?? 0);
            const nextBal = roundMoney(currentBal + remainingBudgetUsd);
            const nextTotalSpent = roundPreciseAmount(
              Math.max(0, Number(userData.totalSpentUsd || 0) - remainingBudgetUsd)
            );

            await query(
              `UPDATE ${Tables.USERS}
               SET balance_usd = $2,
                   total_spent_usd = $3,
                   updated_at = $4::timestamptz
               WHERE telegram_user_id = $1`,
              [targetOwnerId, nextBal, nextTotalSpent, nowIso],
              client
            );

            refundedAmountUsd = remainingBudgetUsd;
            refundTransaction = createTransactionRecord({
              id: refundTxId,
              userId: targetOwnerId,
              userTelegramId: targetOwnerId,
              walletType: "advertiser",
              type: TRANSACTION_TYPES.CAMPAIGN_REFUND,
              status: TRANSACTION_STATUS.COMPLETED,
              amountUsd: refundedAmountUsd,
              feeUsd: 0,
              netAmountUsd: refundedAmountUsd,
              campaignId,
              notes: `إعادة الميزانية المتبقية عند حذف الحملة: ${freshCampaign.title || campaignId}`,
              createdAt: nowIso,
              updatedAt: nowIso
            });

            await insertTransactionInClient(refundTransaction, nowIso, client);
          }
        }

        await query(`DELETE FROM ${Tables.CAMPAIGNS} WHERE id = $1`, [campaignId], client);
        return { refundedAmountUsd, refundTransaction };
      });

      return res.json({
        success: true,
        id: campaignId,
        deleted: true,
        ...deleteResult
      });
    } catch (err) {
      return res.status(400).json({ error: err.message || "تعذر حذف الحملة" });
    }
  })
);

export default router;
