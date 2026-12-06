import express from "express";
import { TRANSACTION_TYPES, createUserRecord } from "../models.js";
import { config } from "../config/envConfig.js";
import { collections } from "../config/firebaseConfig.js";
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
    await ensureUserDoc(req.uid);
    const userSnap = await collections.users.doc(req.uid).get();
    const userData = userSnap.data() || createUserRecord(req.uid);
    const refCode = userData.referralCode || req.uid;
    const lang = req.query?.lang || req.tgUser?.language_code || "ar";

    return res.json({
      success: true,
      ...buildReferralInvitePayload(refCode, lang)
    });
  })
);

router.get(
  "/referrals",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    await ensureUserDoc(req.uid);
    const userSnap = await collections.users.doc(req.uid).get();
    const userData = userSnap.data() || createUserRecord(req.uid);

    const [referredSnap, userTxSnap] = await Promise.all([
      collections.users.where("referredBy", "==", req.uid).get(),
      collections.transactions.where("userId", "==", req.uid).get()
    ]);

    const referredUsers = referredSnap.docs.map((d) => {
      const u = d.data() || {};
      return {
        uid: u.uid,
        name: u.name,
        totalEarnedUsd: roundMoney(u.totalEarnedUsd || 0),
        createdAt: u.createdAt
      };
    });

    const commissionTransactions = sortByCreatedAtDesc(
      userTxSnap.docs
        .map((d) => d.data())
        .filter((tx) => tx && tx.type === TRANSACTION_TYPES.REFERRAL_COMMISSION)
    ).slice(0, 25);

    const refCode = userData.referralCode || req.uid;
    const lang = req.query?.lang || req.tgUser?.language_code || "ar";
    const invitePayload = buildReferralInvitePayload(refCode, lang);

    return res.json({
      ...invitePayload,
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

// روابط الملف:
// يستورد من: express و../models.js و../config/envConfig.js و../config/firebaseConfig.js و../middlewares/authMiddleware.js و../services/walletService.js و../services/referralService.js.
// يصدّر: router الافتراضي لمسارات دعوات الإحالة وإحصائيات وعمولات الإحالات.
// يرتبط بـ: server.js تحت البادئة /api.
