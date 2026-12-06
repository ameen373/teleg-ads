import crypto from "crypto";
import {
  USER_ROLES,
  TRANSACTION_TYPES,
  TRANSACTION_STATUS,
  BUDGET_REWARD_STATUS,
  roundMoney,
  roundExact,
  calculateBudgetReward,
  createUserRecord,
  createEarningHoldRecord,
  createTransactionRecord,
  createBudgetRewardClaimRecord
} from "../models.js";
import { config, isUserAdmin } from "../config/envConfig.js";
import { collections, db } from "../config/firebaseConfig.js";

export function generateId(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString("hex")}`;
}

export function toTimeMs(val) {
  if (!val) return 0;
  if (typeof val === "object" && typeof val.toMillis === "function") {
    return val.toMillis();
  }
  if (typeof val === "object" && typeof val._seconds === "number") {
    return val._seconds * 1000;
  }
  if (typeof val === "number") return val;
  const parsed = new Date(val).getTime();
  return Number.isNaN(parsed) ? 0 : parsed;
}

export function sortByCreatedAtDesc(items) {
  return [...items].sort((a, b) => toTimeMs(b?.createdAt) - toTimeMs(a?.createdAt));
}

export async function ensureUserDoc(uid, extra = {}) {
  const safeUid = String(uid || "").trim();
  if (!safeUid) return null;

  const shouldBeAdmin = isUserAdmin(safeUid);
  const targetRole = shouldBeAdmin ? USER_ROLES.ADMIN : USER_ROLES.USER;
  const userRef = collections.users.doc(safeUid);

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(userRef);
    if (!snap.exists) {
      let referredBy = extra.referredBy
        ? String(extra.referredBy).trim().replace(/^ref_/i, "")
        : null;
      if (referredBy === safeUid) {
        referredBy = null;
      }
      if (referredBy) {
        const refSnap = await tx.get(collections.users.doc(referredBy));
        if (!refSnap.exists) {
          referredBy = null;
        }
      }
      const record = createUserRecord(safeUid, {
        ...extra,
        telegram_user_id: safeUid,
        telegramId: safeUid,
        role: targetRole,
        isAdmin: shouldBeAdmin,
        referredBy,
        referredByPublisherId: referredBy
      });
      tx.set(userRef, record);
      return record;
    }

    const existing = snap.data() || {};
    const updates = {};
    if (existing.telegram_user_id !== safeUid) updates.telegram_user_id = safeUid;
    if (existing.telegramId !== safeUid) updates.telegramId = safeUid;
    if (extra.email && !existing.email) updates.email = extra.email;
    if (extra.name && (!existing.name || existing.name === "مستخدم")) updates.name = extra.name;
    if (extra.username && existing.username !== extra.username) updates.username = extra.username;
    if (extra.firstName && !existing.firstName) updates.firstName = extra.firstName;
    if (extra.lastName && !existing.lastName) updates.lastName = extra.lastName;

    if (existing.role !== targetRole) {
      updates.role = targetRole;
    }
    if (Boolean(existing.isAdmin) !== shouldBeAdmin) {
      updates.isAdmin = shouldBeAdmin;
    }

    if (!existing.referralCode) updates.referralCode = safeUid;

    const candidateRefId = extra.referredBy
      ? String(extra.referredBy).trim().replace(/^ref_/i, "")
      : "";
    if (candidateRefId && !existing.referredBy && candidateRefId !== safeUid) {
      const refSnap = await tx.get(collections.users.doc(candidateRefId));
      if (refSnap.exists) {
        updates.referredBy = candidateRefId;
        updates.referredByPublisherId = candidateRefId;
      }
    }

    if (Object.keys(updates).length > 0) {
      updates.updatedAt = new Date().toISOString();
      tx.update(userRef, updates);
      return { ...existing, ...updates };
    }
    return existing;
  });
}

export async function releaseMatureEarningsForUser(uid) {
  const safeUid = String(uid || "").trim();
  if (!safeUid) return;

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const userRef = collections.users.doc(safeUid);

  const userHoldsSnap = await collections.earningHolds.where("userId", "==", safeUid).get();
  if (userHoldsSnap.empty) return;

  const candidateRefs = userHoldsSnap.docs
    .filter((docSnap) => {
      const d = docSnap.data() || {};
      return d.released === false && toTimeMs(d.releaseAt) > 0 && toTimeMs(d.releaseAt) <= nowMs;
    })
    .map((docSnap) => docSnap.ref);

  if (candidateRefs.length === 0) return;

  await db.runTransaction(async (tx) => {
    const userSnap = await tx.get(userRef);
    if (!userSnap.exists) return;

    let totalToRelease = 0;
    const validDocs = [];

    for (const ref of candidateRefs) {
      const freshSnap = await tx.get(ref);
      if (!freshSnap.exists) continue;
      const holdData = freshSnap.data() || {};
      if (!holdData.released && toTimeMs(holdData.releaseAt) <= nowMs) {
        totalToRelease = roundMoney(totalToRelease + Number(holdData.netAmountUsd || 0));
        validDocs.push(ref);
      }
    }

    if (totalToRelease <= 0 || validDocs.length === 0) return;

    const userData = userSnap.data() || {};
    const currentPending = roundMoney(userData.pendingEarningsUsd || 0);
    const currentAvailable = roundMoney(
      userData.availableEarningsUsd ?? userData.publisherBalance ?? 0
    );
    const newPending = roundMoney(Math.max(0, currentPending - totalToRelease));
    const newAvailable = roundMoney(currentAvailable + totalToRelease);

    for (const ref of validDocs) {
      tx.update(ref, {
        released: true,
        releasedAt: nowIso
      });
    }

    tx.update(userRef, {
      pendingEarningsUsd: newPending,
      availableEarningsUsd: newAvailable,
      publisherBalance: newAvailable,
      updatedAt: nowIso
    });
  });
}

export async function claimBudgetReward(advertiserId, campaignId) {
  const safeAdvertiserId = String(advertiserId || "").trim();
  const safeCampaignId = String(campaignId || "").trim();

  if (!safeAdvertiserId) {
    const err = new Error("معرّف المعلن مطلوب للمطالبة بالمكافأة");
    err.statusCode = 400;
    throw err;
  }

  if (!safeCampaignId) {
    const err = new Error("معرّف الحملة مطلوب للمطالبة بالمكافأة");
    err.statusCode = 400;
    throw err;
  }

  await ensureUserDoc(safeAdvertiserId, {
    telegram_user_id: safeAdvertiserId,
    telegramId: safeAdvertiserId
  });

  const campaignRef = collections.campaigns.doc(safeCampaignId);
  const userRef = collections.users.doc(safeAdvertiserId);
  const claimsCollection =
    collections.budgetRewardClaims || db.collection("budget_reward_claims");

  return db.runTransaction(async (tx) => {
    const [campSnap, userSnap] = await Promise.all([
      tx.get(campaignRef),
      tx.get(userRef)
    ]);

    if (!campSnap.exists) {
      const err = new Error("الحملة الإعلانية غير موجودة");
      err.statusCode = 404;
      throw err;
    }

    if (!userSnap.exists) {
      const err = new Error("حساب المعلن غير موجود");
      err.statusCode = 404;
      throw err;
    }

    const campData = campSnap.data() || {};
    const ownerId = String(
      campData.advertiserId ?? campData.advertiserTelegramId ?? ""
    ).trim();

    if (!ownerId || ownerId !== safeAdvertiserId) {
      const err = new Error("غير مصرح لك بالمطالبة بمكافأة هذه الحملة");
      err.statusCode = 403;
      throw err;
    }

    const totalBudgetUsd = roundMoney(
      campData.budgetUsd ?? campData.totalBudget ?? campData.budget ?? 0
    );
    const spentBudgetUsd = roundMoney(
      campData.spentUsd ?? campData.spentBudget ?? campData.spentAmount ?? 0
    );
    const remainingBudgetUsd = roundMoney(
      campData.remainingBudgetUsd ??
        campData.remainingBudget ??
        Math.max(0, totalBudgetUsd - spentBudgetUsd)
    );

    const isBudgetExhausted =
      totalBudgetUsd > 0 &&
      (remainingBudgetUsd <= 0 || spentBudgetUsd >= totalBudgetUsd);

    const rewardCalc = calculateBudgetReward(
      totalBudgetUsd,
      spentBudgetUsd,
      isBudgetExhausted
    );

    const rewardRate = roundExact(
      campData.budgetRewardRate ?? rewardCalc.rewardRate,
      4
    );
    const rewardPercentage = Number(
      campData.budgetRewardPercentage ?? rewardCalc.rewardPercentage
    );
    const rewardAmountUsd = roundMoney(
      campData.budgetRewardAmountUsd ?? roundMoney(totalBudgetUsd * rewardRate)
    );

    const currentStatus = Object.values(BUDGET_REWARD_STATUS).includes(
      campData.budgetRewardStatus
    )
      ? campData.budgetRewardStatus
      : campData.budgetRewardClaimed === true || campData.budgetRewardClaimedAt
        ? BUDGET_REWARD_STATUS.CLAIMED
        : isBudgetExhausted
          ? BUDGET_REWARD_STATUS.CLAIMABLE
          : BUDGET_REWARD_STATUS.PENDING;

    if (
      currentStatus === BUDGET_REWARD_STATUS.CLAIMED ||
      campData.budgetRewardClaimed === true ||
      Boolean(campData.budgetRewardClaimedAt) ||
      Boolean(campData.budgetRewardClaimId)
    ) {
      const err = new Error("تمت المطالبة بمكافأة هذه الحملة وإضافتها إلى رصيدك مسبقاً");
      err.statusCode = 409;
      throw err;
    }

    if (currentStatus !== BUDGET_REWARD_STATUS.CLAIMABLE || !isBudgetExhausted) {
      const err = new Error(
        "المكافأة غير متاحة للمطالبة بعد؛ يجب استهلاك ميزانية الحملة بالكامل أولاً"
      );
      err.statusCode = 400;
      throw err;
    }

    if (rewardAmountUsd <= 0) {
      const err = new Error("قيمة المكافأة المحسوبة غير صالحة للصرف");
      err.statusCode = 400;
      throw err;
    }

    const nowIso = new Date().toISOString();
    const claimId = generateId("rwclaim");
    const txId = generateId("tx");

    const userData = userSnap.data() || {};
    const currentBalance = roundMoney(
      userData.balanceUsd ?? userData.advertiserBalance ?? 0
    );
    const nextBalance = roundMoney(currentBalance + rewardAmountUsd);

    const currentClaimable = roundMoney(userData.claimableBudgetRewardsUsd ?? 0);
    const nextClaimable = roundMoney(Math.max(0, currentClaimable - rewardAmountUsd));

    const currentClaimedTotal = roundMoney(
      userData.claimedBudgetRewardsUsd ?? userData.totalBudgetRewardsClaimedUsd ?? 0
    );
    const nextClaimedTotal = roundMoney(currentClaimedTotal + rewardAmountUsd);

    const claimRecord = createBudgetRewardClaimRecord({
      id: claimId,
      userId: safeAdvertiserId,
      advertiserId: safeAdvertiserId,
      campaignId: safeCampaignId,
      campaignTitle: String(campData.title || "").trim(),
      campaignBudgetUsd: totalBudgetUsd,
      spentBudgetUsd,
      tierId: String(campData.budgetRewardTierId || rewardCalc.tierId),
      rewardRate,
      rewardPercentage,
      rewardAmountUsd,
      amountUsd: rewardAmountUsd,
      status: BUDGET_REWARD_STATUS.CLAIMED,
      creditedToWallet: "advertiser",
      transactionId: txId,
      notes: `مطالبة بمكافأة استهلاك ميزانية الحملة (${rewardPercentage}%)`,
      createdAt: nowIso,
      updatedAt: nowIso,
      claimedAt: nowIso
    });

    const transactionRecord = createTransactionRecord({
      id: txId,
      userId: safeAdvertiserId,
      userTelegramId: safeAdvertiserId,
      walletType: "advertiser",
      type: TRANSACTION_TYPES.BUDGET_REWARD,
      status: TRANSACTION_STATUS.COMPLETED,
      amountUsd: rewardAmountUsd,
      feeUsd: 0,
      netAmountUsd: rewardAmountUsd,
      campaignId: safeCampaignId,
      rewardClaimId: claimId,
      notes: `مكافأة استهلاك الميزانية (${rewardPercentage}%) للحملة "${String(campData.title || safeCampaignId).trim()}"`,
      createdAt: nowIso,
      updatedAt: nowIso
    });

    tx.set(claimsCollection.doc(claimId), claimRecord);
    tx.set(collections.transactions.doc(txId), transactionRecord);

    tx.update(campaignRef, {
      budgetRewardTierId: String(campData.budgetRewardTierId || rewardCalc.tierId),
      budgetRewardRate: rewardRate,
      budgetRewardPercentage: rewardPercentage,
      budgetRewardAmountUsd: rewardAmountUsd,
      budgetRewardStatus: BUDGET_REWARD_STATUS.CLAIMED,
      budgetRewardClaimed: true,
      budgetRewardClaimedAt: nowIso,
      budgetRewardClaimId: claimId,
      updatedAt: Date.now()
    });

    tx.update(userRef, {
      balanceUsd: nextBalance,
      advertiserBalance: nextBalance,
      claimableBudgetRewardsUsd: nextClaimable,
      claimedBudgetRewardsUsd: nextClaimedTotal,
      totalBudgetRewardsClaimedUsd: nextClaimedTotal,
      updatedAt: nowIso
    });

    return {
      ok: true,
      claimId,
      transactionId: txId,
      campaignId: safeCampaignId,
      campaignTitle: String(campData.title || "").trim(),
      rewardPercentage,
      rewardAmountUsd,
      previousBalanceUsd: currentBalance,
      newBalanceUsd: nextBalance,
      status: BUDGET_REWARD_STATUS.CLAIMED,
      claimedAt: nowIso
    };
  });
}

export { roundMoney, createEarningHoldRecord, createTransactionRecord, config };

// روابط الملف:
// يستورد من: crypto و../models.js و../config/envConfig.js و../config/firebaseConfig.js.
// يصدّر: generateId, toTimeMs, sortByCreatedAtDesc, ensureUserDoc, releaseMatureEarningsForUser, claimBudgetReward, roundMoney, createEarningHoldRecord, createTransactionRecord, config.
// يرتبط بـ: services/campaignService.js وbot/botCommands.js وjobs/releaseEarningsJob.js وroutes/appRoutes.js وroutes/walletRoutes.js وroutes/campaignRoutes.js وroutes/referralRoutes.js.
