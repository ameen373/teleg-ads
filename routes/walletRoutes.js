import crypto from "crypto";
import express from "express";
import {
  WALLET_CONSTANTS,
  TRANSACTION_TYPES,
  TRANSACTION_STATUS,
  isValidTrc20Address,
  isValidTxid,
  createUserRecord,
  createEarningHoldRecord,
  createTransactionRecord,
  createWithdrawalRequestRecord,
  logSecurityEvent
} from "../models.js";
import {
  LIVE_STATS_SYNC_INTERVAL_MS,
  config
} from "../config/envConfig.js";
import { collections, db } from "../config/firebaseConfig.js";
import {
  telegramAuthMiddleware,
  ownerOnlyMiddleware,
  roundMoney
} from "../middlewares/authMiddleware.js";
import {
  generateId,
  toTimeMs,
  sortByCreatedAtDesc,
  ensureUserDoc,
  releaseMatureEarningsForUser,
  claimBudgetReward
} from "../services/walletService.js";
import { getAdvertiserBudgetRewards } from "../services/campaignService.js";
import { buildReferralInvitePayload } from "../services/referralService.js";
import { notifyAdmins } from "../bot/botNotifications.js";
import {
  isForceSyncRequested,
  triggerPassiveMonitoringIfDue
} from "../jobs/releaseEarningsJob.js";

const router = express.Router();

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

router.get(
  "/stats/live",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    await triggerPassiveMonitoringIfDue({
      minIntervalMs: LIVE_STATS_SYNC_INTERVAL_MS,
      force: isForceSyncRequested(req)
    });
    await ensureUserDoc(req.uid);
    await releaseMatureEarningsForUser(req.uid);

    const [userSnap, campaignsSnap, channelsSnap, pubLogsSnap, advLogsSnap] = await Promise.all([
      collections.users.doc(req.uid).get(),
      collections.campaigns.where("advertiserId", "==", req.uid).get(),
      collections.channels.where("ownerId", "==", req.uid).get(),
      collections.postLogs.where("publisherId", "==", req.uid).get(),
      collections.postLogs.where("advertiserId", "==", req.uid).get()
    ]);

    const user = userSnap.data() || createUserRecord(req.uid);

    const campaigns = campaignsSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
    const activeCampaignsCount = campaigns.filter(
      (c) => String(c.status || "").toLowerCase() === "active"
    ).length;
    const totalAdvertiserViews = campaigns.reduce(
      (sum, c) => sum + Number(c.totalViews ?? c.stats?.totalViews ?? 0),
      0
    );
    const totalCampaignBudgetUsd = roundMoney(
      campaigns.reduce(
        (sum, c) => sum + Number(c.budgetUsd ?? c.totalBudget ?? c.budget ?? 0),
        0
      )
    );
    const totalCampaignSpentUsd = roundMoney(
      campaigns.reduce(
        (sum, c) => sum + Number(c.spentUsd ?? c.spentBudget ?? c.spentAmount ?? 0),
        0
      )
    );
    const remainingCampaignBudgetUsd = roundMoney(
      campaigns.reduce(
        (sum, c) => sum + Number(c.remainingBudgetUsd ?? c.remainingBudget ?? 0),
        0
      )
    );

    const channels = channelsSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
    const approvedChannelsCount = channels.filter((c) => c.status === "approved").length;
    const totalSubscribers = channels.reduce(
      (sum, c) => sum + Number(c.subscribers || 0),
      0
    );
    const totalPublisherViews = channels.reduce(
      (sum, c) => sum + Number(c.totalViewsDelivered || 0),
      0
    );
    const totalChannelEarningsUsd = roundMoney(
      channels.reduce((sum, c) => sum + Number(c.totalEarned || 0), 0)
    );
    const activePublishedPostsCount = pubLogsSnap.docs.filter(
      (d) => String(d.data()?.status || "").toLowerCase() === "published"
    ).length;

    return res.json({
      success: true,
      timestamp: Date.now(),
      wallet: {
        balanceUsd: roundMoney(user.balanceUsd ?? user.advertiserBalance ?? 0),
        pendingEarningsUsd: roundMoney(user.pendingEarningsUsd ?? 0),
        availableEarningsUsd: roundMoney(
          user.availableEarningsUsd ?? user.publisherBalance ?? 0
        ),
        totalSpentUsd: roundMoney(user.totalSpentUsd ?? 0),
        totalEarnedUsd: roundMoney(user.totalEarnedUsd ?? 0),
        referralEarningsUsd: roundMoney(user.referralEarningsUsd ?? 0),
        claimableBudgetRewardsUsd: roundMoney(user.claimableBudgetRewardsUsd ?? 0),
        claimedBudgetRewardsUsd: roundMoney(
          user.claimedBudgetRewardsUsd ?? user.totalBudgetRewardsClaimedUsd ?? 0
        ),
        trc20WalletAddress: user.trc20WalletAddress || ""
      },
      advertiserStats: {
        totalCampaigns: campaigns.length,
        activeCampaigns: activeCampaignsCount,
        totalViews: totalAdvertiserViews,
        totalBudgetUsd: totalCampaignBudgetUsd,
        totalSpentUsd: totalCampaignSpentUsd,
        remainingBudgetUsd: remainingCampaignBudgetUsd,
        publishedPostsCount: advLogsSnap.size
      },
      publisherStats: {
        totalChannels: channels.length,
        approvedChannels: approvedChannelsCount,
        totalSubscribers,
        totalViewsDelivered: totalPublisherViews,
        totalEarnedUsd: totalChannelEarningsUsd,
        pendingEarningsUsd: roundMoney(user.pendingEarningsUsd ?? 0),
        availableEarningsUsd: roundMoney(
          user.availableEarningsUsd ?? user.publisherBalance ?? 0
        ),
        referralEarningsUsd: roundMoney(user.referralEarningsUsd ?? 0),
        activePublishedPosts: activePublishedPostsCount
      }
    });
  })
);

router.get(
  "/wallet/overview",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    await triggerPassiveMonitoringIfDue({ force: isForceSyncRequested(req) });
    await ensureUserDoc(req.uid, {
      referredBy: req.query?.ref || req.query?.referredBy
    });
    await releaseMatureEarningsForUser(req.uid);

    const userSnap = await collections.users.doc(req.uid).get();
    const user = userSnap.data() || createUserRecord(req.uid);

    const [txSnap, depositsSnap, withdrawalsSnap, holdsSnap, budgetRewards] = await Promise.all([
      collections.transactions.where("userId", "==", req.uid).get(),
      collections.deposits.where("userId", "==", req.uid).get(),
      collections.withdrawals.where("userId", "==", req.uid).get(),
      collections.earningHolds.where("userId", "==", req.uid).get(),
      getAdvertiserBudgetRewards(req.uid).catch(() => null)
    ]);

    const recentTransactions = sortByCreatedAtDesc(
      txSnap.docs.map((d) => d.data())
    ).slice(0, WALLET_CONSTANTS.RECENT_TRANSACTIONS_LIMIT);

    const deposits = sortByCreatedAtDesc(depositsSnap.docs.map((d) => d.data())).slice(0, 25);
    const withdrawals = sortByCreatedAtDesc(withdrawalsSnap.docs.map((d) => d.data())).slice(
      0,
      25
    );
    const pendingHolds = holdsSnap.docs
      .map((d) => d.data())
      .filter((h) => h && h.released === false)
      .sort((a, b) => toTimeMs(a?.releaseAt) - toTimeMs(b?.releaseAt));

    const lang = req.query?.lang || req.tgUser?.language_code || "ar";
    const referralInvite = buildReferralInvitePayload(user.referralCode || req.uid, lang);

    return res.json({
      wallet: {
        balanceUsd: roundMoney(user.balanceUsd ?? user.advertiserBalance ?? 0),
        pendingEarningsUsd: roundMoney(user.pendingEarningsUsd ?? 0),
        availableEarningsUsd: roundMoney(
          user.availableEarningsUsd ?? user.publisherBalance ?? 0
        ),
        totalSpentUsd: roundMoney(user.totalSpentUsd ?? 0),
        totalEarnedUsd: roundMoney(user.totalEarnedUsd ?? 0),
        referralEarningsUsd: roundMoney(user.referralEarningsUsd ?? 0),
        claimableBudgetRewardsUsd: roundMoney(user.claimableBudgetRewardsUsd ?? 0),
        claimedBudgetRewardsUsd: roundMoney(
          user.claimedBudgetRewardsUsd ?? user.totalBudgetRewardsClaimedUsd ?? 0
        ),
        trc20WalletAddress: user.trc20WalletAddress || ""
      },
      rules: {
        depositAddress: config.depositAddress,
        depositNetwork: WALLET_CONSTANTS.DEPOSIT_NETWORK,
        withdrawalNetwork: WALLET_CONSTANTS.WITHDRAWAL_NETWORK,
        minDepositUsd: config.minDepositUsd,
        minWithdrawalUsd: config.minWithdrawalUsd,
        withdrawalFeeUsd: config.withdrawalFeeUsd,
        earningsHoldHours: config.earningsHoldHours,
        referralCommissionRate: config.referralCommissionRate
      },
      referral: referralInvite,
      budgetRewards,
      recentTransactions,
      deposits,
      withdrawals,
      pendingHolds
    });
  })
);

router.post(
  "/wallet/budget-rewards/claim",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const campaignId = (
      req.body?.campaignId ||
      req.query?.campaignId ||
      ""
    )
      .toString()
      .trim();

    if (!campaignId) {
      return res.status(400).json({ error: "معرف الحملة مطلوب للمطالبة بالمكافأة" });
    }

    await triggerPassiveMonitoringIfDue({ force: isForceSyncRequested(req) });

    try {
      const claimResult = await claimBudgetReward(req.uid, campaignId);
      const userSnap = await collections.users.doc(req.uid).get();
      const user = userSnap.data() || createUserRecord(req.uid);

      return res.json({
        success: true,
        ...claimResult,
        wallet: {
          balanceUsd: roundMoney(user.balanceUsd ?? user.advertiserBalance ?? 0),
          pendingEarningsUsd: roundMoney(user.pendingEarningsUsd ?? 0),
          availableEarningsUsd: roundMoney(
            user.availableEarningsUsd ?? user.publisherBalance ?? 0
          ),
          totalSpentUsd: roundMoney(user.totalSpentUsd ?? 0),
          totalEarnedUsd: roundMoney(user.totalEarnedUsd ?? 0),
          referralEarningsUsd: roundMoney(user.referralEarningsUsd ?? 0),
          claimableBudgetRewardsUsd: roundMoney(user.claimableBudgetRewardsUsd ?? 0),
          claimedBudgetRewardsUsd: roundMoney(
            user.claimedBudgetRewardsUsd ?? user.totalBudgetRewardsClaimedUsd ?? 0
          ),
          trc20WalletAddress: user.trc20WalletAddress || ""
        }
      });
    } catch (err) {
      const statusCode =
        Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600
          ? err.statusCode
          : 400;
      return res
        .status(statusCode)
        .json({ error: err.message || "تعذر صرف مكافأة استهلاك الميزانية" });
    }
  })
);

router.put(
  "/wallet/trc20-address",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const address = (req.body?.trc20WalletAddress || req.body?.address || "").toString().trim();

    if (!isValidTrc20Address(address)) {
      return res.status(400).json({ error: "عنوان محفظة USDT - TRC20 غير صالح" });
    }

    await ensureUserDoc(req.uid);
    const nowIso = new Date().toISOString();
    await collections.users.doc(req.uid).update({
      trc20WalletAddress: address,
      updatedAt: nowIso
    });

    return res.json({
      success: true,
      trc20WalletAddress: address,
      updatedAt: nowIso
    });
  })
);

router.post(
  "/wallet/deposits",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const amountUsd = roundMoney(req.body?.amountUsd ?? req.body?.amount);
    const txid = (req.body?.txid || req.body?.txHash || "").toString().trim();

    if (!Number.isFinite(amountUsd) || amountUsd < config.minDepositUsd) {
      return res.status(400).json({
        error: `الحد الأدنى للإيداع في TG Ads هو $${config.minDepositUsd.toFixed(2)}`
      });
    }
    if (!isValidTxid(txid)) {
      return res.status(400).json({ error: "رقم المعاملة (TXID) غير صالح" });
    }

    await ensureUserDoc(req.uid);

    const existingTxidSnap = await collections.deposits.where("txid", "==", txid).limit(1).get();
    if (!existingTxidSnap.empty) {
      return res.status(409).json({ error: "رقم المعاملة (TXID) مسجل مسبقاً" });
    }

    const nowIso = new Date().toISOString();
    const txidHash = crypto.createHash("sha256").update(txid.toLowerCase()).digest("hex").slice(0, 24);
    const depositId = `dep_${txidHash}`;
    const transactionId = generateId("tx");

    const depositRecord = {
      id: depositId,
      transactionId,
      userId: req.uid,
      amountUsd,
      network: WALLET_CONSTANTS.DEPOSIT_NETWORK,
      depositAddress: config.depositAddress,
      txid,
      status: TRANSACTION_STATUS.PENDING,
      adminNote: "",
      createdAt: nowIso,
      updatedAt: nowIso
    };

    const txRecord = createTransactionRecord({
      id: transactionId,
      userId: req.uid,
      userTelegramId: req.uid,
      walletType: "advertiser",
      type: TRANSACTION_TYPES.DEPOSIT,
      status: TRANSACTION_STATUS.PENDING,
      amountUsd,
      feeUsd: 0,
      netAmountUsd: amountUsd,
      network: WALLET_CONSTANTS.DEPOSIT_NETWORK,
      address: config.depositAddress,
      txid,
      notes: "طلب شحن رصيد عبر USDT - BEP20 بانتظار المراجعة الإدارية",
      createdAt: nowIso,
      updatedAt: nowIso
    });

    try {
      await db.runTransaction(async (tx) => {
        const depRef = collections.deposits.doc(depositId);
        const existingDep = await tx.get(depRef);
        if (existingDep.exists) {
          const err = new Error("رقم المعاملة (TXID) مسجل مسبقاً");
          err.statusCode = 409;
          throw err;
        }
        tx.set(depRef, depositRecord);
        tx.set(collections.transactions.doc(transactionId), txRecord);
      });
    } catch (err) {
      if (err?.statusCode === 409) {
        return res.status(409).json({ error: err.message });
      }
      throw err;
    }

    await notifyAdmins(
      "طلب إيداع جديد USDT - BEP20 في TG Ads",
      `المستخدم ${req.uid} أرسل طلب إيداع بمبلغ $${amountUsd.toFixed(2)} (TXID: ${txid}).`
    );

    return res.status(201).json({
      success: true,
      deposit: depositRecord,
      transaction: txRecord
    });
  })
);

router.post(
  "/wallet/withdrawals",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const amountUsd = roundMoney(req.body?.amountUsd ?? req.body?.amount);
    const requestedAddress = (req.body?.trc20WalletAddress || req.body?.address || "")
      .toString()
      .trim();

    if (!Number.isFinite(amountUsd) || amountUsd < config.minWithdrawalUsd) {
      return res.status(400).json({
        error: `الحد الأدنى للسحب في TG Ads هو $${config.minWithdrawalUsd.toFixed(2)}`
      });
    }

    await ensureUserDoc(req.uid);
    await releaseMatureEarningsForUser(req.uid);

    const userRef = collections.users.doc(req.uid);
    const nowIso = new Date().toISOString();
    const withdrawalId = generateId("wd");
    const withdrawalTxId = generateId("tx");
    const feeTxId = generateId("tx");

    try {
      const result = await db.runTransaction(async (tx) => {
        const userSnap = await tx.get(userRef);
        if (!userSnap.exists) {
          throw new Error("المستخدم غير موجود");
        }
        const userData = userSnap.data() || {};
        const targetAddress = requestedAddress || userData.trc20WalletAddress || "";

        if (!isValidTrc20Address(targetAddress)) {
          throw new Error("يرجى إدخال أو حفظ عنوان محفظة USDT - TRC20 صالح قبل السحب");
        }

        const availableEarnings = roundMoney(
          userData.availableEarningsUsd ?? userData.publisherBalance ?? 0
        );
        if (availableEarnings < amountUsd) {
          throw new Error("الرصيد المتاح للسحب من الأرباح المحررة غير كافٍ");
        }

        const feeUsd = roundMoney(config.withdrawalFeeUsd);
        if (amountUsd <= feeUsd) {
          throw new Error(`مبلغ السحب يجب أن يكون أكبر من رسوم السحب ($${feeUsd.toFixed(2)})`);
        }

        const netAmountUsd = roundMoney(amountUsd - feeUsd);
        const nextAvailable = roundMoney(availableEarnings - amountUsd);

        const withdrawalRecord = createWithdrawalRequestRecord({
          id: withdrawalId,
          userId: req.uid,
          amountUsd,
          feeUsd,
          netAmountUsd,
          trc20Address: targetAddress,
          status: "pending",
          step: "submitted",
          stepHistory: [
            {
              step: "submitted",
              label: "تم إرسال طلب السحب وخصم المبلغ من الأرباح المتاحة",
              timestamp: nowIso
            }
          ],
          createdAt: nowIso,
          updatedAt: nowIso
        });

        const withdrawalTx = createTransactionRecord({
          id: withdrawalTxId,
          userId: req.uid,
          userTelegramId: req.uid,
          walletType: "publisher",
          type: TRANSACTION_TYPES.WITHDRAWAL,
          status: TRANSACTION_STATUS.PENDING,
          amountUsd,
          feeUsd,
          netAmountUsd,
          network: WALLET_CONSTANTS.WITHDRAWAL_NETWORK,
          address: targetAddress,
          notes: `طلب سحب صافي $${netAmountUsd.toFixed(2)} عبر USDT - TRC20`,
          createdAt: nowIso,
          updatedAt: nowIso
        });

        const feeTx = createTransactionRecord({
          id: feeTxId,
          userId: req.uid,
          userTelegramId: req.uid,
          walletType: "publisher",
          type: TRANSACTION_TYPES.WITHDRAWAL_FEE,
          status: TRANSACTION_STATUS.COMPLETED,
          amountUsd: feeUsd,
          feeUsd: 0,
          netAmountUsd: feeUsd,
          network: WALLET_CONSTANTS.WITHDRAWAL_NETWORK,
          address: targetAddress,
          notes: `رسوم سحب ($${feeUsd.toFixed(2)}) لطلب السحب ${withdrawalId}`,
          createdAt: nowIso,
          updatedAt: nowIso
        });

        tx.update(userRef, {
          availableEarningsUsd: nextAvailable,
          publisherBalance: nextAvailable,
          trc20WalletAddress: targetAddress,
          updatedAt: nowIso
        });
        tx.set(collections.withdrawals.doc(withdrawalId), withdrawalRecord);
        tx.set(collections.transactions.doc(withdrawalTxId), withdrawalTx);
        tx.set(collections.transactions.doc(feeTxId), feeTx);

        return { withdrawal: withdrawalRecord, transaction: withdrawalTx };
      });

      await notifyAdmins(
        "طلب سحب جديد USDT - TRC20 في TG Ads",
        `المستخدم ${req.uid} طلب سحب $${amountUsd.toFixed(2)} (الصافي $${result.withdrawal.netAmountUsd.toFixed(2)}) إلى ${result.withdrawal.trc20Address}.`
      );

      return res.status(201).json({
        success: true,
        withdrawal: result.withdrawal,
        transaction: result.transaction
      });
    } catch (err) {
      return res.status(400).json({ error: err.message || "تعذر إتمام طلب السحب" });
    }
  })
);

router.post(
  "/earnings/credit",
  telegramAuthMiddleware,
  ownerOnlyMiddleware,
  asyncHandler(async (req, res) => {
    const targetUserId = (req.body?.userId || "").toString().trim();
    const grossAmountUsd = roundMoney(req.body?.amountUsd);
    const sourceType = (req.body?.sourceType || "ad_earning").toString().trim();
    const sourceId = (req.body?.sourceId || generateId("src")).toString().trim();

    if (!targetUserId) {
      return res.status(400).json({ error: "معرف المستخدم المستحق للربح مطلوب" });
    }
    if (!Number.isFinite(grossAmountUsd) || grossAmountUsd <= 0) {
      return res.status(400).json({ error: "قيمة الربح يجب أن تكون أكبر من صفر" });
    }

    await ensureUserDoc(targetUserId);

    const now = new Date();
    const nowIso = now.toISOString();
    const releaseAtIso = new Date(
      now.getTime() + config.earningsHoldHours * 60 * 60 * 1000
    ).toISOString();
    const holdId = generateId("hold");
    const userTxId = generateId("tx");

    try {
      const result = await db.runTransaction(async (tx) => {
        const userRef = collections.users.doc(targetUserId);
        const userSnap = await tx.get(userRef);
        if (!userSnap.exists) {
          throw new Error("المستخدم غير موجود");
        }
        const userData = userSnap.data() || {};

        let referrerId =
          userData.referredBy && userData.referredBy !== targetUserId
            ? userData.referredBy
            : null;
        let referrerSnap = null;
        if (referrerId) {
          referrerSnap = await tx.get(collections.users.doc(referrerId));
          if (!referrerSnap.exists) {
            referrerId = null;
            referrerSnap = null;
          }
        }

        const commissionAmount = referrerId
          ? roundMoney(grossAmountUsd * config.referralCommissionRate)
          : 0;
        const userNetEarning = roundMoney(grossAmountUsd - commissionAmount);

        const holdRecord = createEarningHoldRecord({
          id: holdId,
          userId: targetUserId,
          sourceType,
          sourceId,
          grossAmountUsd,
          commissionPaidUsd: commissionAmount,
          netAmountUsd: userNetEarning,
          released: false,
          earnedAt: nowIso,
          releaseAt: releaseAtIso
        });

        const userTxRecord = createTransactionRecord({
          id: userTxId,
          userId: targetUserId,
          userTelegramId: targetUserId,
          walletType: "publisher",
          type: TRANSACTION_TYPES.EARNING,
          status: TRANSACTION_STATUS.COMPLETED,
          amountUsd: userNetEarning,
          feeUsd: commissionAmount,
          netAmountUsd: userNetEarning,
          notes: `ربح مكتسب (يُتاح للسحب تلقائياً بعد ${config.earningsHoldHours} ساعة)`,
          createdAt: nowIso,
          updatedAt: nowIso
        });

        tx.update(userRef, {
          pendingEarningsUsd: roundMoney((userData.pendingEarningsUsd || 0) + userNetEarning),
          totalEarnedUsd: roundMoney((userData.totalEarnedUsd || 0) + userNetEarning),
          updatedAt: nowIso
        });
        tx.set(collections.earningHolds.doc(holdId), holdRecord);
        tx.set(collections.transactions.doc(userTxId), userTxRecord);

        let commissionRecord = null;
        if (referrerId && referrerSnap && commissionAmount > 0) {
          const refData = referrerSnap.data() || {};
          const refHoldId = generateId("hold");
          const refTxId = generateId("tx");

          commissionRecord = createEarningHoldRecord({
            id: refHoldId,
            userId: referrerId,
            sourceType: "referral_commission",
            sourceId: holdId,
            grossAmountUsd: commissionAmount,
            commissionPaidUsd: 0,
            netAmountUsd: commissionAmount,
            released: false,
            earnedAt: nowIso,
            releaseAt: releaseAtIso
          });

          const refTxRecord = createTransactionRecord({
            id: refTxId,
            userId: referrerId,
            userTelegramId: referrerId,
            walletType: "publisher",
            type: TRANSACTION_TYPES.REFERRAL_COMMISSION,
            status: TRANSACTION_STATUS.COMPLETED,
            amountUsd: commissionAmount,
            feeUsd: 0,
            netAmountUsd: commissionAmount,
            fromUserId: targetUserId,
            notes: `عمولة إحالة من أرباح المستخدم ${targetUserId}`,
            createdAt: nowIso,
            updatedAt: nowIso
          });

          tx.update(collections.users.doc(referrerId), {
            pendingEarningsUsd: roundMoney((refData.pendingEarningsUsd || 0) + commissionAmount),
            totalEarnedUsd: roundMoney((refData.totalEarnedUsd || 0) + commissionAmount),
            referralEarningsUsd: roundMoney((refData.referralEarningsUsd || 0) + commissionAmount),
            updatedAt: nowIso
          });
          tx.set(collections.earningHolds.doc(refHoldId), commissionRecord);
          tx.set(collections.transactions.doc(refTxId), refTxRecord);
        }

        return {
          hold: holdRecord,
          transaction: userTxRecord,
          referralCommission: commissionRecord
        };
      });

      await logSecurityEvent("ADMIN_MANUAL_EARNING_CREDIT", {
        adminId: req.uid,
        targetUserId,
        grossAmountUsd,
        holdId,
        ip: req.ip,
        path: req.path
      });

      return res.status(201).json({
        success: true,
        ...result
      });
    } catch (err) {
      return res.status(400).json({ error: err.message || "تعذر إضافة الربح" });
    }
  })
);

export default router;

// روابط الملف:
// يستورد من: crypto وexpress و../models.js و../config/envConfig.js و../config/firebaseConfig.js و../middlewares/authMiddleware.js و../services/walletService.js و../services/campaignService.js و../services/referralService.js و../bot/botNotifications.js و../jobs/releaseEarningsJob.js.
// يصدّر: router الافتراضي لمسارات الإحصائيات الحية والمحفظة والمطالبة بمكافآت الميزانية والإيداع والسحب وإضافة الأرباح.
// يرتبط بـ: server.js تحت البادئة /api.
