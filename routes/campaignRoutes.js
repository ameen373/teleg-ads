import express from "express";
import {
  TRANSACTION_TYPES,
  TRANSACTION_STATUS,
  BUDGET_REWARD_STATUS,
  createCampaignSchema,
  createTransactionRecord
} from "../models.js";
import {
  BOT_TOKEN,
  MEDIA_STORAGE_CHAT_ID
} from "../config/envConfig.js";
import { collections, db } from "../config/firebaseConfig.js";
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

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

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
    await triggerPassiveMonitoringIfDue({ force: isForceSyncRequested(req) });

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

    await triggerPassiveMonitoringIfDue({ force: isForceSyncRequested(req) });

    const campaignSnap = await collections.campaigns.doc(campaignId).get();
    if (!campaignSnap.exists) {
      return res.status(404).json({ error: "الحملة غير موجودة" });
    }

    const campaignData = campaignSnap.data() || {};
    const ownerId = String(
      campaignData.advertiserId || campaignData.advertiserTelegramId || ""
    ).trim();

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
    await triggerPassiveMonitoringIfDue({ force: isForceSyncRequested(req) });
    const snap = await collections.campaigns.where("advertiserId", "==", req.uid).get();

    const campaigns = await Promise.all(
      snap.docs.map(async (doc) => {
        const logsSnap = await collections.postLogs.where("campaignId", "==", doc.id).get();
        const postLogs = logsSnap.docs.map((l) => ({
          id: l.id,
          channelId: l.data().channelId,
          countedViews: l.data().countedViews ?? l.data().trackedViews ?? 0,
          settledAmount: l.data().settledAmount ?? 0,
          status: l.data().status || "published",
          publishedAt: l.data().publishedAt
        }));

        const actualPublishedCount = postLogs.filter(
          (l) => String(l.status || "").toLowerCase() === "published"
        ).length;

        const docData = doc.data() || {};
        const storedStats = docData.stats || {};
        if (Number(storedStats.channelsPublished ?? -1) !== actualPublishedCount) {
          await doc.ref
            .update({
              "stats.channelsPublished": actualPublishedCount
            })
            .catch(() => {});
        }

        return {
          id: doc.id,
          ...docData,
          stats: {
            ...storedStats,
            channelsPublished: actualPublishedCount
          },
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

    const baseSchema = createCampaignSchema({
      advertiserId: req.uid,
      advertiserTelegramId: req.uid,
      title: title.slice(0, 100),
      adText: adText.slice(0, 1000),
      postText: adText.slice(0, 1000),
      mediaUrl,
      mediaType: resolvedMediaType,
      buttonText: payload.buttonText || "Open",
      buttonUrl: payload.buttonUrl || "",
      budget: budgetUsd,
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

    const campaignRecord = {
      ...baseSchema,
      id: campaignId,
      content: adText.slice(0, 1000),
      budgetUsd,
      spentUsd: 0,
      remainingBudgetUsd: budgetUsd,
      settled: false,
      settledRefundUsd: 0,
      endedAt: null
    };

    try {
      const created = await db.runTransaction(async (tx) => {
        const campaignRef = collections.campaigns.doc(campaignId);
        let spendTx = null;

        if (!isDraft && budgetUsd > 0) {
          const userRef = collections.users.doc(req.uid);
          const userSnap = await tx.get(userRef);
          if (!userSnap.exists) {
            throw new Error("حساب المعلن غير موجود");
          }
          const userData = userSnap.data() || {};
          const currentBalance = roundMoney(
            userData.balanceUsd ?? userData.advertiserBalance ?? 0
          );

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

          tx.update(userRef, {
            balanceUsd: nextBalance,
            advertiserBalance: nextBalance,
            totalSpentUsd: roundMoney((userData.totalSpentUsd || 0) + budgetUsd),
            updatedAt: nowIso
          });
          tx.set(collections.transactions.doc(txId), spendTx);
        }

        tx.set(campaignRef, campaignRecord);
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

      let dispatchSummary = {
        eligibleChannelsCount: 0,
        publishedChannelsCount: 0
      };

      if (status === "active") {
        const campaignSnap = await collections.campaigns.doc(campaignId).get();
        dispatchSummary = await dispatchCampaign(campaignSnap);
      }

      const freshCampaignSnap = await collections.campaigns.doc(campaignId).get();
      const latestCampaign = freshCampaignSnap.exists
        ? { id: freshCampaignSnap.id, ...freshCampaignSnap.data() }
        : created.campaign;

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

    const campaignRef = collections.campaigns.doc(campaignId);
    const snap = await campaignRef.get();
    if (!snap.exists) {
      return res.status(404).json({ error: "الحملة غير موجودة" });
    }

    const existingCampaign = snap.data() || {};
    const ownerId = String(existingCampaign.advertiserId || existingCampaign.advertiserTelegramId || "");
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
      await db.runTransaction(async (tx) => {
        const freshSnap = await tx.get(campaignRef);
        if (!freshSnap.exists) {
          throw new Error("الحملة غير موجودة");
        }
        const curr = freshSnap.data() || {};
        if (curr.settled) {
          throw new Error("لا يمكن تعديل حملة تمت تسويتها وإنهاؤها");
        }
        const currStatusLower = String(curr.status || "").toLowerCase();
        const nextStatusLower = String(nextStatus).toLowerCase();

        const currBudget = roundMoney(curr.budgetUsd ?? curr.totalBudget ?? curr.budget ?? 0);
        const currSpent = roundMoney(curr.spentUsd ?? curr.spentBudget ?? curr.spentAmount ?? 0);
        const currRemaining = roundMoney(
          curr.remainingBudgetUsd ?? curr.remainingBudget ?? Math.max(0, currBudget - currSpent)
        );

        let nextBudget = currBudget;
        let nextRemaining = currRemaining;

        const targetOwnerId = String(curr.advertiserId || curr.advertiserTelegramId || req.uid);
        const userRef = collections.users.doc(targetOwnerId);
        const userSnap = await tx.get(userRef);

        if (hasBudgetUpdate && requestedBudget !== currBudget) {
          const diff = roundMoney(requestedBudget - currBudget);

          if (diff > 0) {
            if (nextStatusLower !== "draft") {
              if (!userSnap.exists) {
                throw new Error("حساب المعلن غير موجود");
              }
              const userData = userSnap.data() || {};
              const currentBalance = roundMoney(
                userData.balanceUsd ?? userData.advertiserBalance ?? 0
              );
              if (currentBalance < diff) {
                throw new Error("رصيد المحفظة غير كافٍ لتغطية الزيادة في ميزانية الحملة");
              }
              const nextBalance = roundMoney(currentBalance - diff);
              tx.update(userRef, {
                balanceUsd: nextBalance,
                advertiserBalance: nextBalance,
                totalSpentUsd: roundMoney((userData.totalSpentUsd || 0) + diff),
                updatedAt: nowIso
              });
              tx.set(
                collections.transactions.doc(budgetTxId),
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
                })
              );
            }
            nextBudget = requestedBudget;
            nextRemaining = roundMoney(currRemaining + diff);
          } else if (diff < 0) {
            const reduction = roundMoney(Math.abs(diff));
            const maxReducible = Math.min(reduction, currRemaining);
            nextBudget = roundMoney(Math.max(currSpent, currBudget - maxReducible));
            nextRemaining = roundMoney(Math.max(0, currRemaining - maxReducible));

            if (
              maxReducible > 0 &&
              (currStatusLower === "draft" || currStatusLower === "paused") &&
              userSnap.exists
            ) {
              const userData = userSnap.data() || {};
              const currentBalance = roundMoney(
                userData.balanceUsd ?? userData.advertiserBalance ?? 0
              );
              const nextBalance = roundMoney(currentBalance + maxReducible);
              tx.update(userRef, {
                balanceUsd: nextBalance,
                advertiserBalance: nextBalance,
                totalSpentUsd: roundMoney(
                  Math.max(0, (userData.totalSpentUsd || 0) - maxReducible)
                ),
                updatedAt: nowIso
              });
              tx.set(
                collections.transactions.doc(budgetTxId),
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
                })
              );
            }
          }
        }

        const updates = {
          status: nextStatus,
          budgetUsd: nextBudget,
          totalBudget: nextBudget,
          budget: nextBudget,
          remainingBudgetUsd: nextRemaining,
          remainingBudget: nextRemaining,
          updatedAt: Date.now()
        };

        if (body.title !== undefined) {
          updates.title = String(body.title || "").trim().slice(0, 100);
        }

        const rawText = body.adText ?? body.postText ?? body.content;
        if (rawText !== undefined) {
          const cleanText = String(rawText || "").trim().slice(0, 1000);
          updates.adText = cleanText;
          updates.postText = cleanText;
          updates.content = cleanText;
        }

        if (body.mediaUrl !== undefined) {
          updates.mediaUrl = String(body.mediaUrl || "").trim();
        }
        if (body.mediaType !== undefined) {
          updates.mediaType = String(body.mediaType || "none").trim().toLowerCase() || "none";
        }
        if (body.buttonText !== undefined) {
          updates.buttonText = String(body.buttonText || "").trim();
        }
        if (body.buttonUrl !== undefined) {
          updates.buttonUrl = String(body.buttonUrl || "").trim();
        }

        if (body.targeting !== undefined && body.targeting && typeof body.targeting === "object") {
          const prevTargeting = curr.targeting || {};
          const mergedTargeting = {
            ...prevTargeting,
            ...body.targeting
          };
          if (Array.isArray(body.targeting.specificChannelIds)) {
            mergedTargeting.specificChannelIds = body.targeting.specificChannelIds;
            updates.selectedChannelIds = body.targeting.specificChannelIds;
          }
          if (Array.isArray(body.targeting.languages)) {
            mergedTargeting.languages = body.targeting.languages;
          }
          if (Array.isArray(body.targeting.categories)) {
            mergedTargeting.categories = body.targeting.categories;
          }
          if (body.targeting.minPrice !== undefined) {
            mergedTargeting.minPrice = Number(body.targeting.minPrice);
            updates.targetPriceMin = Number(body.targeting.minPrice);
          }
          if (body.targeting.maxPrice !== undefined) {
            mergedTargeting.maxPrice = Number(body.targeting.maxPrice);
            updates.targetPriceMax = Number(body.targeting.maxPrice);
          }
          if (body.targeting.openTargeting !== undefined) {
            mergedTargeting.openTargeting = Boolean(body.targeting.openTargeting);
            updates.openTargeting = Boolean(body.targeting.openTargeting);
          }
          updates.targeting = mergedTargeting;
        }

        if (body.scheduleType !== undefined) {
          updates.scheduleType = String(body.scheduleType || "immediate").trim();
        }
        if (body.scheduledAt !== undefined) {
          updates.scheduledAt = body.scheduledAt || null;
        }

        tx.update(campaignRef, updates);
      });

      if (hasBudgetUpdate) {
        await initializeCampaignBudgetReward(campaignId, requestedBudget).catch((err) => {
          console.error(
            `[PATCH /campaigns initializeCampaignBudgetReward Error] (${campaignId}):`,
            err?.message || err
          );
        });
      }

      const updatedSnap = await campaignRef.get();
      let dispatchSummary = {
        eligibleChannelsCount: 0,
        publishedChannelsCount: 0
      };

      if (String(nextStatus).toLowerCase() === "active") {
        dispatchSummary = await dispatchCampaign(updatedSnap);
      }

      const finalSnap = await campaignRef.get();
      const publishedCount = await syncCampaignPublishedStats(campaignId);
      const finalData = finalSnap.data() || {};

      return res.json({
        success: true,
        id: campaignId,
        campaign: {
          id: campaignId,
          ...finalData,
          stats: {
            ...(finalData.stats || {}),
            channelsPublished: publishedCount
          }
        },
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

    const campaignRef = collections.campaigns.doc(campaignId);
    const campaignSnap = await campaignRef.get();
    if (!campaignSnap.exists) return res.status(404).json({ error: "الحملة غير موجودة" });

    const initialCampaign = campaignSnap.data() || {};
    const ownerId = String(
      initialCampaign.advertiserId || initialCampaign.advertiserTelegramId || ""
    );
    if (ownerId !== req.uid && !req.isAdmin) {
      return res.status(403).json({ error: "غير مصرح لك باستئناف هذه الحملة" });
    }

    const nowIso = new Date().toISOString();
    const txId = generateId("tx");
    try {
      const resumeResult = await db.runTransaction(async (tx) => {
        const freshCampSnap = await tx.get(campaignRef);
        if (!freshCampSnap.exists) {
          throw new Error("الحملة غير موجودة");
        }
        const camp = freshCampSnap.data() || {};
        if (camp.settled) {
          throw new Error("لا يمكن استئناف حملة تمت تسويتها وإنهاؤها");
        }

        const targetOwnerId = String(camp.advertiserId || camp.advertiserTelegramId || req.uid);
        const currBudget = roundMoney(camp.budgetUsd ?? camp.totalBudget ?? camp.budget ?? 0);
        const currRemaining = roundMoney(
          camp.remainingBudgetUsd ?? camp.remainingBudget ?? 0
        );

        if (addBudget > 0) {
          const userRef = collections.users.doc(targetOwnerId);
          const userSnap = await tx.get(userRef);
          if (!userSnap.exists) {
            throw new Error("حساب المعلن غير موجود");
          }
          const userData = userSnap.data() || {};
          const currentBal = roundMoney(
            userData.balanceUsd ?? userData.advertiserBalance ?? 0
          );
          if (currentBal < addBudget) {
            throw new Error("رصيد المحفظة غير كافٍ لشحن ميزانية الحملة");
          }
          const nextBal = roundMoney(currentBal - addBudget);
          const nextBudget = roundMoney(currBudget + addBudget);
          const nextRemaining = roundMoney(currRemaining + addBudget);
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

          tx.update(userRef, {
            balanceUsd: nextBal,
            advertiserBalance: nextBal,
            totalSpentUsd: roundMoney((userData.totalSpentUsd || 0) + addBudget),
            updatedAt: nowIso
          });
          tx.set(collections.transactions.doc(txId), spendTx);
          tx.update(campaignRef, {
            budgetUsd: nextBudget,
            totalBudget: nextBudget,
            budget: nextBudget,
            remainingBudgetUsd: nextRemaining,
            remainingBudget: nextRemaining,
            status: "active",
            updatedAt: Date.now()
          });

          return { nextTotalBudget: nextBudget };
        }

        if (currRemaining <= 0) {
          throw new Error("ميزانية الحملة مستهلكة بالكامل؛ يرجى إضافة ميزانية للاستئناف");
        }

        tx.update(campaignRef, { status: "active", updatedAt: Date.now() });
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

      const refreshedSnap = await campaignRef.get();
      const dispatchSummary = await dispatchCampaign(refreshedSnap);

      const updatedSnap = await campaignRef.get();
      const publishedCount = await syncCampaignPublishedStats(campaignId);
      const updatedData = updatedSnap.data() || {};
      res.json({
        success: true,
        id: campaignId,
        campaign: {
          id: campaignId,
          ...updatedData,
          stats: {
            ...(updatedData.stats || {}),
            channelsPublished: publishedCount
          }
        },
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
      req.body?.spentUsd !== undefined ? roundMoney(req.body.spentUsd) : null;

    if (!campaignId) {
      return res.status(400).json({ error: "معرف الحملة مطلوب" });
    }

    const preCheckRef = collections.campaigns.doc(campaignId);
    const preCheckSnap = await preCheckRef.get();
    if (!preCheckSnap.exists) {
      return res.status(404).json({ error: "الحملة غير موجودة" });
    }
    const preCheckData = preCheckSnap.data() || {};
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
      const settlementResult = await db.runTransaction(async (tx) => {
        const campaignRef = collections.campaigns.doc(campaignId);
        const campaignSnap = await tx.get(campaignRef);
        if (!campaignSnap.exists) {
          throw new Error("الحملة غير موجودة");
        }

        const campaignData = campaignSnap.data() || {};
        if (!req.isAdmin && campaignData.advertiserId !== req.uid) {
          throw new Error("غير مصرح لك بتسوية هذه الحملة");
        }
        if (campaignData.settled) {
          throw new Error("تمت تسوية هذه الحملة مسبقاً");
        }

        const budgetUsd = roundMoney(
          campaignData.budgetUsd ?? campaignData.totalBudget ?? campaignData.budget ?? 0
        );
        const spentUsd =
          providedSpentUsd !== null
            ? Math.min(budgetUsd, Math.max(0, providedSpentUsd))
            : roundMoney(
                campaignData.spentUsd ??
                  campaignData.spentBudget ??
                  campaignData.spentAmount ??
                  0
              );

        const refundAmount = roundMoney(Math.max(0, budgetUsd - spentUsd));
        const advertiserRef = collections.users.doc(campaignData.advertiserId);
        const advertiserSnap = await tx.get(advertiserRef);

        if (!advertiserSnap.exists) {
          throw new Error("حساب المعلن غير موجود");
        }

        const advertiserData = advertiserSnap.data() || {};
        const currentBal = roundMoney(
          advertiserData.balanceUsd ?? advertiserData.advertiserBalance ?? 0
        );
        const nextBalance = roundMoney(currentBal + refundAmount);
        const nextTotalSpent = roundMoney(
          Math.max(0, (advertiserData.totalSpentUsd || 0) - refundAmount)
        );

        tx.update(campaignRef, {
          spentUsd,
          spentAmount: spentUsd,
          remainingBudgetUsd: 0,
          remainingBudget: 0,
          status: "ended",
          settled: true,
          settledRefundUsd: refundAmount,
          endedAt: nowIso,
          updatedAt: nowIso
        });

        tx.update(advertiserRef, {
          balanceUsd: nextBalance,
          advertiserBalance: nextBalance,
          totalSpentUsd: nextTotalSpent,
          updatedAt: nowIso
        });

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
          tx.set(collections.transactions.doc(refundTxId), refundTx);
        }

        return {
          campaign: {
            ...campaignData,
            spentUsd,
            remainingBudgetUsd: 0,
            status: "ended",
            settled: true,
            settledRefundUsd: refundAmount,
            endedAt: nowIso,
            updatedAt: nowIso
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

    const campaignRef = collections.campaigns.doc(campaignId);
    const snap = await campaignRef.get();
    if (!snap.exists) {
      return res.status(404).json({ error: "الحملة غير موجودة" });
    }

    const campaign = snap.data() || {};
    const ownerId = String(campaign.advertiserId || campaign.advertiserTelegramId || "");
    if (!req.isAdmin && ownerId !== req.uid) {
      return res.status(403).json({ error: "غير مصرح لك بحذف هذه الحملة" });
    }

    const statusLower = String(campaign.status || "").toLowerCase();
    const isPublishedOrPaused =
      statusLower === "active" ||
      statusLower === "published" ||
      statusLower === "paused" ||
      statusLower === "scheduled";

    if (isPublishedOrPaused) {
      await syncViewsAndSettle().catch(() => {});
      await removeCampaignPostsFromChannels(campaignId, "deleted", true);
    } else {
      await removeCampaignPostsFromChannels(campaignId, "deleted", true);
    }

    const nowIso = new Date().toISOString();
    const refundTxId = generateId("tx");

    try {
      const deleteResult = await db.runTransaction(async (tx) => {
        const freshSnap = await tx.get(campaignRef);
        if (!freshSnap.exists) {
          throw new Error("الحملة غير موجودة");
        }
        const freshCampaign = freshSnap.data() || {};
        const freshStatusLower = String(freshCampaign.status || "").toLowerCase();
        const freshIsDraft = freshStatusLower === "draft";
        const remainingBudgetUsd = roundMoney(
          freshCampaign.remainingBudgetUsd ?? freshCampaign.remainingBudget ?? 0
        );
        const notSettled = !freshCampaign.settled;

        let refundedAmountUsd = 0;
        let refundTransaction = null;

        if (!freshIsDraft && notSettled && remainingBudgetUsd > 0) {
          const targetOwnerId = String(
            freshCampaign.advertiserId || freshCampaign.advertiserTelegramId || req.uid
          );
          const userRef = collections.users.doc(targetOwnerId);
          const userSnap = await tx.get(userRef);

          if (userSnap.exists) {
            const userData = userSnap.data() || {};
            const currentBal = roundMoney(
              userData.balanceUsd ?? userData.advertiserBalance ?? 0
            );
            const nextBal = roundMoney(currentBal + remainingBudgetUsd);
            const nextTotalSpent = roundMoney(
              Math.max(0, (userData.totalSpentUsd || 0) - remainingBudgetUsd)
            );

            tx.update(userRef, {
              balanceUsd: nextBal,
              advertiserBalance: nextBal,
              totalSpentUsd: nextTotalSpent,
              updatedAt: nowIso
            });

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

            tx.set(collections.transactions.doc(refundTxId), refundTransaction);
          }
        }

        tx.delete(campaignRef);
        return {
          refundedAmountUsd,
          refundTransaction
        };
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

// روابط الملف:
// يستورد من: express و../models.js و../config/envConfig.js و../config/firebaseConfig.js و../middlewares/authMiddleware.js و../middlewares/uploadMiddleware.js و../services/walletService.js و../services/campaignService.js و../jobs/releaseEarningsJob.js.
// يصدّر: router الافتراضي لمسارات رفع الوسائط والحملات الإعلانية ومكافآت الميزانية وإنشائها وتعديلها واستئنافها وتسويتها وحذفها.
// يرتبط بـ: server.js تحت البادئة /api.
