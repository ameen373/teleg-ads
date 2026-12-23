import express from "express";
import { TRANSACTION_TYPES, createUserRecord, mapUserRow, mapTransactionRow } from "../models.js";
import { config } from "../config/envConfig.js";
import { query, Tables } from "../config/neonConfig.js";
import {
  telegramAuthMiddleware,
  roundMoney
} from "../middlewares/authMiddleware.js";
import {
  sortByCreatedAtDesc,
  ensureUserDoc
} from "../services/walletService.js";
import { buildReferralInvitePayload } from "../services/referralService.js";

const router = express.Router();

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

router.get(
  "/referrals/invite",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const ensuredUser = await ensureUserDoc(req.uid);
    const userData = ensuredUser || createUserRecord(req.uid);
    const refCode = userData.referralCode || req.uid;
    const lang = req.query?.lang || req.tgUser?.language_code || "ar";

    return res.json({
      success: true,
      walletMode: "unified",
      ...buildReferralInvitePayload(refCode, lang)
    });
  })
);

router.get(
  "/referrals",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const ensuredUser = await ensureUserDoc(req.uid);
    const [refUsersRes, txRes] = await Promise.all([
      query(`SELECT * FROM ${Tables.USERS} WHERE referred_by_publisher_id = $1`, [req.uid]),
      query(
        `SELECT * FROM ${Tables.TRANSACTIONS} WHERE user_id = $1 AND type = $2`,
        [req.uid, TRANSACTION_TYPES.REFERRAL_COMMISSION]
      )
    ]);

    const userData = ensuredUser || createUserRecord(req.uid);

    const referredUsers = refUsersRes.rows.map((r) => {
      const u = mapUserRow(r);
      return {
        uid: u.uid,
        name: u.name,
        totalEarnedUsd: roundMoney(u.totalEarnedUsd || 0),
        createdAt: u.createdAt
      };
    });

    const commissionTransactions = sortByCreatedAtDesc(
      txRes.rows.map((r) => mapTransactionRow(r))
    ).slice(0, 25);

    const refCode = userData.referralCode || req.uid;
    const lang = req.query?.lang || req.tgUser?.language_code || "ar";
    const invitePayload = buildReferralInvitePayload(refCode, lang);
    const unifiedBalanceUsd = roundMoney(
      userData.walletBalanceUsd ?? userData.balanceUsd ?? 0
    );

    return res.json({
      ...invitePayload,
      walletMode: "unified",
      unifiedBalanceUsd,
      balanceUsd: unifiedBalanceUsd,
      buttonText: "Open",
      commissionRate: config.referralCommissionRate,
      referralEarningsUsd: roundMoney(userData.referralEarningsUsd || 0),
      referredCount: referredUsers.length,
      referredUsers,
      commissionTransactions
    });
  })
);

export default router;
