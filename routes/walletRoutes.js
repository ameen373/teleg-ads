// routes/walletRoutes.js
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
  mapUserRow,
  mapCampaignRow,
  mapChannelRow,
  mapPostLogRow,
  mapTransactionRow,
  mapDepositRow,
  mapWithdrawalRow,
  mapEarningHoldRow,
  logSecurityEvent
} from "../models.js";
import {
  LIVE_STATS_SYNC_INTERVAL_MS,
  config
} from "../config/envConfig.js";
import { query, withTransaction, Tables } from "../config/neonConfig.js";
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
  claimBudgetReward,
  buildWalletSummary
} from "../services/walletService.js";
import { getAdvertiserBudgetRewards } from "../services/campaignService.js";
import { buildReferralInvitePayload } from "../services/referralService.js";
import { notifyAdmins } from "../bot/botNotifications.js";
import {
  isForceSyncRequested,
  triggerPassiveMonitoringIfDue
} from "../jobs/releaseEarningsJob.js";

const router = express.Router();

const RECENT_LIST_LIMIT = 25;
const STATS_COLLECTION_LIMIT = 100;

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

async function hasDueEarningHoldsForUser(userId, nowIso) {
  try {
    const res = await query(
      `SELECT 1 FROM ${Tables.EARNING_HOLDS}
       WHERE user_id = $1 AND released = FALSE AND release_at <= $2::timestamptz
       LIMIT 1`,
      [userId, nowIso]
    );
    return res.rows.length > 0;
  } catch {
    return false;
  }
}

router.get(
  "/stats/live",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const forceSync = isForceSyncRequested(req);
    if (forceSync) {
      await triggerPassiveMonitoringIfDue({
        minIntervalMs: LIVE_STATS_SYNC_INTERVAL_MS,
        force: true
      });
    }

    const nowIso = new Date().toISOString();
    const [userDocData, hasDueHolds] = await Promise.all([
      ensureUserDoc(req.uid),
      forceSync ? Promise.resolve(true) : hasDueEarningHoldsForUser(req.uid, nowIso)
    ]);

    const releaseRes = hasDueHolds
      ? await releaseMatureEarningsForUser(req.uid)
      : { releasedHoldsCount: 0 };

    const [uRes, campRes, chRes, pubLogsRes, advLogsRes] = await Promise.all([
      releaseRes?.releasedHoldsCount > 0 || !userDocData
        ? query(`SELECT * FROM ${Tables.USERS} WHERE telegram_user_id = $1 LIMIT 1`, [req.uid])
        : Promise.resolve({ rows: [] }),
      query(
        `SELECT id, status, budget_usd, spent_budget_usd, remaining_budget_usd, total_views, stats
         FROM ${Tables.CAMPAIGNS}
         WHERE advertiser_id = $1
         LIMIT $2`,
        [req.uid, STATS_COLLECTION_LIMIT]
      ),
      query(
        `SELECT id, status, subscribers, total_views_delivered, total_earned
         FROM ${Tables.CHANNELS}
         WHERE owner_id = $1
         LIMIT $2`,
        [req.uid, STATS_COLLECTION_LIMIT]
      ),
      query(
        `SELECT id, status, extra
         FROM ${Tables.POST_LOGS}
         WHERE extra->>'publisherId' = $1
         LIMIT $2`,
        [req.uid, STATS_COLLECTION_LIMIT]
      ),
      query(
        `SELECT id, status, extra
         FROM ${Tables.POST_LOGS}
         WHERE extra->>'advertiserId' = $1
         LIMIT $2`,
        [req.uid, STATS_COLLECTION_LIMIT]
      )
    ]);

    const user = uRes.rows[0] ? mapUserRow(uRes.rows[0]) : userDocData || createUserRecord(req.uid);

    let activeCampaignsCount = 0;
    let totalAdvertiserViews = 0;
    let totalCampaignBudgetUsd = 0;
    let totalCampaignSpentUsd = 0;
    let remainingCampaignBudgetUsd = 0;

    for (const row of campRes.rows) {
      const c = mapCampaignRow(row);
      if (String(c.status || "").toLowerCase() === "active") {
        activeCampaignsCount += 1;
      }
      totalAdvertiserViews += Number(c.totalViews ?? c.stats?.totalViews ?? 0);
      totalCampaignBudgetUsd += Number(c.budgetUsd ?? 0);
      totalCampaignSpentUsd += Number(c.spentUsd ?? 0);
      remainingCampaignBudgetUsd += Number(c.remainingBudgetUsd ?? 0);
    }

    totalCampaignBudgetUsd = roundMoney(totalCampaignBudgetUsd);
    totalCampaignSpentUsd = roundMoney(totalCampaignSpentUsd);
    remainingCampaignBudgetUsd = roundMoney(remainingCampaignBudgetUsd);

    let approvedChannelsCount = 0;
    let totalSubscribers = 0;
    let totalPublisherViews = 0;
    let channelEarningsUsd = 0;

    for (const row of chRes.rows) {
      const ch = mapChannelRow(row);
      if (ch.status === "approved") {
        approvedChannelsCount += 1;
      }
      totalSubscribers += Number(ch.subscribers || 0);
      totalPublisherViews += Number(ch.totalViewsDelivered || 0);
      channelEarningsUsd += Number(ch.totalEarned || 0);
    }

    channelEarningsUsd = roundMoney(channelEarningsUsd);

    let activePublishedPostsCount = 0;
    for (const row of pubLogsRes.rows) {
      const l = mapPostLogRow(row);
      if (l.publisherId === req.uid && String(l.status || "").toLowerCase() === "published") {
        activePublishedPostsCount += 1;
      }
    }

    let advLogsCount = 0;
    for (const row of advLogsRes.rows) {
      const l = mapPostLogRow(row);
      if (l.advertiserId === req.uid) {
        advLogsCount += 1;
      }
    }

    const walletTotalEarnedUsd = roundMoney(user.totalEarnedUsd ?? 0);
    const walletSummary = await buildWalletSummary(req.uid, user);

    return res.json({
      success: true,
      timestamp: Date.now(),
      wallet: {
        balanceUsd: walletSummary.balanceUsd,
        pendingEarningsUsd: walletSummary.pendingEarningsUsd,
        availableEarningsUsd: walletSummary.availableEarningsUsd,
        unifiedBalance: walletSummary.unifiedBalance,
        pendingReleaseBreakdown: walletSummary.pendingReleaseBreakdown,
        totalSpentUsd: roundMoney(user.totalSpentUsd ?? 0),
        totalEarnedUsd: walletTotalEarnedUsd,
        referralEarningsUsd: walletSummary.referralEarningsUsd,
        claimableBudgetRewardsUsd: roundMoney(user.claimableBudgetRewardsUsd ?? 0),
        claimedBudgetRewardsUsd: roundMoney(user.claimedBudgetRewardsUsd ?? 0),
        trc20WalletAddress: user.trc20WalletAddress || ""
      },
      advertiserStats: {
        totalCampaigns: campRes.rows.length,
        activeCampaigns: activeCampaignsCount,
        totalViews: totalAdvertiserViews,
        totalBudgetUsd: totalCampaignBudgetUsd,
        totalSpentUsd: totalCampaignSpentUsd,
        remainingBudgetUsd: remainingCampaignBudgetUsd,
        publishedPostsCount: advLogsCount
      },
      publisherStats: {
        totalChannels: chRes.rows.length,
        approvedChannels: approvedChannelsCount,
        totalSubscribers,
        totalViewsDelivered: totalPublisherViews,
        channelEarningsUsd,
        walletTotalEarnedUsd,
        totalEarnedUsd: channelEarningsUsd,
        pendingEarningsUsd: walletSummary.pendingEarningsUsd,
        availableEarningsUsd: walletSummary.availableEarningsUsd,
        referralEarningsUsd: walletSummary.referralEarningsUsd,
        pendingReleaseBreakdown: walletSummary.pendingReleaseBreakdown,
        activePublishedPosts: activePublishedPostsCount
      }
    });
  })
);

router.get(
  "/wallet/overview",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const forceSync = isForceSyncRequested(req);
    if (forceSync) {
      await triggerPassiveMonitoringIfDue({ force: true });
    }

    const nowIso = new Date().toISOString();
    const [userDocData, hasDueHolds] = await Promise.all([
      ensureUserDoc(req.uid, {
        referredBy: req.query?.ref || req.query?.referredBy
      }),
      forceSync ? Promise.resolve(true) : hasDueEarningHoldsForUser(req.uid, nowIso)
    ]);

    const releaseRes = hasDueHolds
      ? await releaseMatureEarningsForUser(req.uid)
      : { releasedHoldsCount: 0 };

    const txLimit = Math.max(
      1,
      Number(WALLET_CONSTANTS.RECENT_TRANSACTIONS_LIMIT) || RECENT_LIST_LIMIT
    );

    const [uRes, txRes, depRes, wdRes, holdsRes, budgetRewards] = await Promise.all([
      releaseRes?.releasedHoldsCount > 0 || !userDocData
        ? query(`SELECT * FROM ${Tables.USERS} WHERE telegram_user_id = $1 LIMIT 1`, [req.uid])
        : Promise.resolve({ rows: [] }),
      query(
        `SELECT * FROM ${Tables.TRANSACTIONS} WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2`,
        [req.uid, txLimit]
      ),
      query(
        `SELECT * FROM ${Tables.DEPOSITS} WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2`,
        [req.uid, RECENT_LIST_LIMIT]
      ),
      query(
        `SELECT * FROM ${Tables.WITHDRAWALS} WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2`,
        [req.uid, RECENT_LIST_LIMIT]
      ),
      query(
        `SELECT * FROM ${Tables.EARNING_HOLDS} WHERE user_id = $1 AND released = FALSE LIMIT $2`,
        [req.uid, RECENT_LIST_LIMIT]
      ),
      getAdvertiserBudgetRewards(req.uid).catch(() => null)
    ]);

    const user = uRes.rows[0] ? mapUserRow(uRes.rows[0]) : userDocData || createUserRecord(req.uid);
    const walletSummary = await buildWalletSummary(req.uid, user);

    const recentTransactions = sortByCreatedAtDesc(
      txRes.rows.map((r) => mapTransactionRow(r))
    ).slice(0, txLimit);

    const deposits = sortByCreatedAtDesc(depRes.rows.map((r) => mapDepositRow(r))).slice(
      0,
      RECENT_LIST_LIMIT
    );
    const withdrawals = sortByCreatedAtDesc(
      wdRes.rows.map((r) => mapWithdrawalRow(r))
    ).slice(0, RECENT_LIST_LIMIT);

    const pendingHolds = holdsRes.rows
      .map((r) => mapEarningHoldRow(r))
      .filter((h) => h && h.released === false)
      .sort((a, b) => toTimeMs(a?.releaseAt) - toTimeMs(b?.releaseAt));

    const lang = req.query?.lang || req.tgUser?.language_code || "ar";
    const referralInvite = buildReferralInvitePayload(user.referralCode || req.uid, lang);

    return res.json({
      wallet: {
        balanceUsd: walletSummary.balanceUsd,
        pendingEarningsUsd: walletSummary.pendingEarningsUsd,
        availableEarningsUsd: walletSummary.availableEarningsUsd,
        unifiedBalance: walletSummary.unifiedBalance,
        pendingReleaseBreakdown: walletSummary.pendingReleaseBreakdown,
        totalSpentUsd: roundMoney(user.totalSpentUsd ?? 0),
        totalEarnedUsd: roundMoney(user.totalEarnedUsd ?? 0),
        referralEarningsUsd: walletSummary.referralEarningsUsd,
        claimableBudgetRewardsUsd: roundMoney(user.claimableBudgetRewardsUsd ?? 0),
        claimedBudgetRewardsUsd: roundMoney(user.claimedBudgetRewardsUsd ?? 0),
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
    const campaignId = (req.body?.campaignId || req.query?.campaignId || "")
      .toString()
      .trim();

    if (!campaignId) {
      return res.status(400).json({ error: "معرف الحملة مطلوب للمطالبة بالمكافأة" });
    }

    if (isForceSyncRequested(req)) {
      await triggerPassiveMonitoringIfDue({ force: true });
    }

    try {
      const claimResult = await claimBudgetReward(req.uid, campaignId);
      const uRes = await query(
        `SELECT * FROM ${Tables.USERS} WHERE telegram_user_id = $1 LIMIT 1`,
        [req.uid]
      );
      const user = uRes.rows[0] ? mapUserRow(uRes.rows[0]) : createUserRecord(req.uid);
      const walletSummary = await buildWalletSummary(req.uid, user);

      return res.json({
        success: true,
        ...claimResult,
        wallet: {
          balanceUsd: walletSummary.balanceUsd,
          pendingEarningsUsd: walletSummary.pendingEarningsUsd,
          availableEarningsUsd: walletSummary.availableEarningsUsd,
          unifiedBalance: walletSummary.unifiedBalance,
          pendingReleaseBreakdown: walletSummary.pendingReleaseBreakdown,
          totalSpentUsd: roundMoney(user.totalSpentUsd ?? 0),
          totalEarnedUsd: roundMoney(user.totalEarnedUsd ?? 0),
          referralEarningsUsd: walletSummary.referralEarningsUsd,
          claimableBudgetRewardsUsd: roundMoney(user.claimableBudgetRewardsUsd ?? 0),
          claimedBudgetRewardsUsd: roundMoney(user.claimedBudgetRewardsUsd ?? 0),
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
    const address = (req.body?.trc20WalletAddress || req.body?.address || "")
      .toString()
      .trim();

    if (!isValidTrc20Address(address)) {
      return res.status(400).json({ error: "عنوان محفظة USDT - TRC20 غير صالح" });
    }

    await ensureUserDoc(req.uid);
    const nowIso = new Date().toISOString();
    await query(
      `UPDATE ${Tables.USERS}
       SET trc20_wallet_address = $2,
           updated_at = $3::timestamptz
       WHERE telegram_user_id = $1`,
      [req.uid, address, nowIso]
    );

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

    const nowIso = new Date().toISOString();
    const txidHash = crypto
      .createHash("sha256")
      .update(txid.toLowerCase())
      .digest("hex")
      .slice(0, 24);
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
      await withTransaction(async (client) => {
        const dupRes = await query(
          `SELECT id FROM ${Tables.DEPOSITS} WHERE id = $1 OR address_or_tx = $2 LIMIT 1`,
          [depositId, txid],
          client
        );
        if (dupRes.rows.length > 0) {
          const err = new Error("رقم المعاملة (TXID) مسجل مسبقاً");
          err.statusCode = 409;
          throw err;
        }

        await query(
          `INSERT INTO ${Tables.DEPOSITS} (
            id, user_id, amount_usd, fee_usd, net_amount_usd, network, address_or_tx,
            status, step, step_history, tx_hash, admin_note, created_at, updated_at
          ) VALUES ($1, $2, $3, 0, $3, $4, $5, $6, 'submitted', $7::jsonb, $8, '', $9::timestamptz, $10::timestamptz)`,
          [
            depositId,
            req.uid,
            amountUsd,
            WALLET_CONSTANTS.DEPOSIT_NETWORK,
            txid,
            TRANSACTION_STATUS.PENDING,
            JSON.stringify([{ transactionId, depositAddress: config.depositAddress }]),
            transactionId,
            nowIso,
            nowIso
          ],
          client
        );

        await insertTransactionInClient(txRecord, nowIso, client);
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

    const nowIso = new Date().toISOString();
    const withdrawalId = generateId("wd");
    const withdrawalTxId = generateId("tx");
    const feeTxId = generateId("tx");

    try {
      const result = await withTransaction(async (client) => {
        const uRes = await query(
          `SELECT * FROM ${Tables.USERS} WHERE telegram_user_id = $1 FOR UPDATE`,
          [req.uid],
          client
        );
        if (uRes.rows.length === 0) {
          throw new Error("المستخدم غير موجود");
        }
        const userData = mapUserRow(uRes.rows[0]);
        const targetAddress = requestedAddress || userData.trc20WalletAddress || "";

        if (!isValidTrc20Address(targetAddress)) {
          throw new Error("يرجى إدخال أو حفظ عنوان محفظة USDT - TRC20 صالح قبل السحب");
        }

        const availableEarnings = roundMoney(userData.availableEarningsUsd ?? 0);
        const depositedBalance = roundMoney(userData.balanceUsd ?? 0);
        const totalWithdrawableBalance = roundMoney(availableEarnings + depositedBalance);
        if (totalWithdrawableBalance < amountUsd) {
          throw new Error("الرصيد الإجمالي المتاح للسحب غير كافٍ");
        }

        const feeUsd = roundMoney(config.withdrawalFeeUsd);
        if (amountUsd <= feeUsd) {
          throw new Error(
            `مبلغ السحب يجب أن يكون أكبر من رسوم السحب ($${feeUsd.toFixed(2)})`
          );
        }

        const netAmountUsd = roundMoney(amountUsd - feeUsd);
        const deductFromEarnings = roundMoney(Math.min(availableEarnings, amountUsd));
        const deductFromDeposit = roundMoney(Math.max(0, amountUsd - deductFromEarnings));
        const nextAvailable = roundMoney(availableEarnings - deductFromEarnings);
        const nextBalance = roundMoney(depositedBalance - deductFromDeposit);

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
          notes: `طلب سحب (${withdrawalId}) صافي $${netAmountUsd.toFixed(2)} عبر USDT - TRC20`,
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
          notes: `رسوم السحب ($${feeUsd.toFixed(2)}) لطلب السحب [withdrawalId: ${withdrawalId}]`,
          createdAt: nowIso,
          updatedAt: nowIso
        });

        await query(
          `UPDATE ${Tables.USERS}
           SET available_earnings_usd = $2,
               balance_usd = $3,
               trc20_wallet_address = $4,
               updated_at = $5::timestamptz
           WHERE telegram_user_id = $1`,
          [req.uid, nextAvailable, nextBalance, targetAddress, nowIso],
          client
        );

        await query(
          `INSERT INTO ${Tables.WITHDRAWALS} (
            id, user_id, amount_usd, fee_usd, net_amount_usd, network, address_or_tx,
            status, step, step_history, tx_hash, admin_note, created_at, updated_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13::timestamptz, $14::timestamptz)`,
          [
            withdrawalRecord.id,
            withdrawalRecord.userId,
            withdrawalRecord.amountUsd,
            withdrawalRecord.feeUsd,
            withdrawalRecord.netAmountUsd,
            withdrawalRecord.network,
            withdrawalRecord.trc20Address,
            withdrawalRecord.status,
            withdrawalRecord.step,
            JSON.stringify(withdrawalRecord.stepHistory || []),
            withdrawalRecord.txHash,
            withdrawalRecord.adminNote,
            nowIso,
            nowIso
          ],
          client
        );

        await insertTransactionInClient(withdrawalTx, nowIso, client);
        await insertTransactionInClient(feeTx, nowIso, client);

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
      const result = await withTransaction(async (client) => {
        const uRes = await query(
          `SELECT * FROM ${Tables.USERS} WHERE telegram_user_id = $1 FOR UPDATE`,
          [targetUserId],
          client
        );
        if (uRes.rows.length === 0) {
          throw new Error("المستخدم غير موجود");
        }
        const userData = mapUserRow(uRes.rows[0]);

        let referrerId =
          userData.referredBy && userData.referredBy !== targetUserId
            ? userData.referredBy
            : null;
        let referrerData = null;
        if (referrerId) {
          const refRes = await query(
            `SELECT * FROM ${Tables.USERS} WHERE telegram_user_id = $1 FOR UPDATE`,
            [referrerId],
            client
          );
          if (refRes.rows.length > 0) {
            referrerData = mapUserRow(refRes.rows[0]);
          } else {
            referrerId = null;
          }
        }

        const commissionAmount = referrerData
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

        await query(
          `UPDATE ${Tables.USERS}
           SET pending_earnings_usd = $2,
               total_earned_usd = $3,
               updated_at = $4::timestamptz
           WHERE telegram_user_id = $1`,
          [
            targetUserId,
            roundMoney((userData.pendingEarningsUsd || 0) + userNetEarning),
            roundMoney((userData.totalEarnedUsd || 0) + userNetEarning),
            nowIso
          ],
          client
        );

        await query(
          `INSERT INTO ${Tables.EARNING_HOLDS} (
            id, user_id, source_type, source_id, gross_amount_usd, commission_paid_usd,
            net_amount_usd, released, earned_at, release_at, released_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, FALSE, $8::timestamptz, $9::timestamptz, NULL)`,
          [
            holdRecord.id,
            holdRecord.userId,
            holdRecord.sourceType,
            holdRecord.sourceId,
            holdRecord.grossAmountUsd,
            holdRecord.commissionPaidUsd,
            holdRecord.netAmountUsd,
            holdRecord.earnedAt,
            holdRecord.releaseAt
          ],
          client
        );

        await insertTransactionInClient(userTxRecord, nowIso, client);

        let commissionRecord = null;
        if (referrerData && referrerId && commissionAmount > 0) {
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

          await query(
            `UPDATE ${Tables.USERS}
             SET pending_earnings_usd = $2,
                 total_earned_usd = $3,
                 referral_earnings_usd = $4,
                 updated_at = $5::timestamptz
             WHERE telegram_user_id = $1`,
            [
              referrerId,
              roundMoney((referrerData.pendingEarningsUsd || 0) + commissionAmount),
              roundMoney((referrerData.totalEarnedUsd || 0) + commissionAmount),
              roundMoney((referrerData.referralEarningsUsd || 0) + commissionAmount),
              nowIso
            ],
            client
          );

          await query(
            `INSERT INTO ${Tables.EARNING_HOLDS} (
              id, user_id, source_type, source_id, gross_amount_usd, commission_paid_usd,
              net_amount_usd, released, earned_at, release_at, released_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, FALSE, $8::timestamptz, $9::timestamptz, NULL)`,
            [
              commissionRecord.id,
              commissionRecord.userId,
              commissionRecord.sourceType,
              commissionRecord.sourceId,
              commissionRecord.grossAmountUsd,
              commissionRecord.commissionPaidUsd,
              commissionRecord.netAmountUsd,
              commissionRecord.earnedAt,
              commissionRecord.releaseAt
            ],
            client
          );

          await insertTransactionInClient(refTxRecord, nowIso, client);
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
