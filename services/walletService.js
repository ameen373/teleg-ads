import crypto from "crypto";
import {
  USER_ROLES,
  roundMoney,
  createUserRecord,
  createEarningHoldRecord,
  createTransactionRecord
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

  const userHoldsSnap = await collections.earningHolds
    .where("userId", "==", safeUid)
    .where("released", "==", false)
    .get();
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

export { roundMoney, createEarningHoldRecord, createTransactionRecord, config };

// روابط الملف:
// يستورد من: crypto و../models.js و../config/envConfig.js و../config/firebaseConfig.js.
// يصدّر: generateId, toTimeMs, sortByCreatedAtDesc, ensureUserDoc, releaseMatureEarningsForUser, roundMoney, createEarningHoldRecord, createTransactionRecord, config.
// يرتبط بـ: services/campaignService.js وbot/botCommands.js وjobs/releaseEarningsJob.js وroutes/appRoutes.js وroutes/walletRoutes.js وroutes/campaignRoutes.js وroutes/referralRoutes.js.
