// services/walletService.js
import crypto from "crypto";
import {
  USER_ROLES,
  TRANSACTION_TYPES,
  TRANSACTION_STATUS,
  BUDGET_REWARD_STATUS,
  roundMoney,
  roundExact,
  calculatePublisherCommission,
  calculateBudgetReward,
  createUserRecord,
  mapUserRow,
  mapEarningHoldRow,
  createEarningHoldRecord,
  createTransactionRecord,
  createBudgetRewardClaimRecord
} from "../models.js";
import { config, isUserAdmin } from "../config/envConfig.js";
import { query, withTransaction, Tables } from "../config/neonConfig.js";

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

function getUnifiedBalanceFromRow(row) {
  if (!row) return 0;
  if (row.wallet_balance !== undefined && row.wallet_balance !== null) {
    return roundMoney(Number(row.wallet_balance) || 0);
  }
  return roundMoney(
    Number(row.balance_usd ?? row.balance ?? 0) +
      Number(row.available_earnings_usd ?? row.earnings_balance ?? 0)
  );
}

async function appendWalletAuditLog(
  txClient,
  {
    userId,
    sourceType,
    amount,
    commissionAmount = 0,
    balanceBefore,
    balanceAfter,
    referenceId = null,
    metadata = {}
  }
) {
  try {
    await query(
      `INSERT INTO wallet_audit_log (
        user_id, source_type, amount, commission_amount,
        balance_before, balance_after, reference_id, metadata, created_at
      ) VALUES (
        $1::bigint, $2, $3, $4,
        $5, $6, $7, $8::jsonb, NOW()
      )
      ON CONFLICT (source_type, reference_id) WHERE reference_id IS NOT NULL
      DO NOTHING`,
      [
        String(userId),
        String(sourceType),
        roundMoney(amount),
        roundMoney(commissionAmount),
        roundMoney(balanceBefore),
        roundMoney(balanceAfter),
        referenceId ? String(referenceId) : null,
        JSON.stringify(metadata || {})
      ],
      txClient
    );
  } catch (err) {
    if (err?.code === "42P01") {
      return;
    }
    throw err;
  }
}

export async function getUnifiedWalletBalance(uid, client = null) {
  const safeUid = String(uid || "").trim();
  if (!safeUid) return 0;
  const res = await query(
    `SELECT wallet_balance, balance_usd, available_earnings_usd
     FROM ${Tables.USERS}
     WHERE telegram_user_id = $1
     LIMIT 1`,
    [safeUid],
    client
  );
  if (res.rows.length === 0) return 0;
  return getUnifiedBalanceFromRow(res.rows[0]);
}

export async function creditUnifiedWallet(
  uid,
  amountUsd,
  {
    sourceType = TRANSACTION_TYPES.DEPOSIT,
    status = TRANSACTION_STATUS.COMPLETED,
    feeUsd = 0,
    commissionAmount = 0,
    network = null,
    address = null,
    txid = null,
    campaignId = null,
    rewardClaimId = null,
    fromUserId = null,
    referenceId = null,
    notes = "",
    incrementTotalEarned = false,
    client = null
  } = {}
) {
  const safeUid = String(uid || "").trim();
  const safeAmount = roundMoney(Number(amountUsd) || 0);
  if (!safeUid || safeAmount <= 0) {
    return { ok: false, amountUsd: safeAmount };
  }

  const runInTx = async (txClient) => {
    const userRes = await query(
      `SELECT * FROM ${Tables.USERS} WHERE telegram_user_id = $1 FOR UPDATE`,
      [safeUid],
      txClient
    );
    if (userRes.rows.length === 0) {
      return { ok: false, amountUsd: safeAmount };
    }

    const nowIso = new Date().toISOString();
    const balanceBefore = getUnifiedBalanceFromRow(userRes.rows[0]);
    const balanceAfter = roundMoney(balanceBefore + safeAmount);
    const txId = generateId("tx");

    const transactionRecord = createTransactionRecord({
      id: txId,
      userId: safeUid,
      userTelegramId: safeUid,
      walletType: "unified",
      type: sourceType,
      status,
      amountUsd: safeAmount,
      feeUsd: roundMoney(feeUsd),
      netAmountUsd: roundMoney(Math.max(0, safeAmount - roundMoney(feeUsd))),
      network,
      address,
      txid,
      campaignId,
      rewardClaimId,
      fromUserId,
      notes,
      createdAt: nowIso,
      updatedAt: nowIso
    });

    await query(
      `INSERT INTO ${Tables.TRANSACTIONS} (
        id, user_id, wallet_type, type, status, amount_usd, fee_usd, net_amount_usd,
        network, address, txid, campaign_id, reward_claim_id, from_user_id, notes,
        created_at, updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8,
        $9, $10, $11, $12, $13, $14, $15,
        $16::timestamptz, $17::timestamptz
      )`,
      [
        transactionRecord.id,
        transactionRecord.userId,
        transactionRecord.walletType,
        transactionRecord.type,
        transactionRecord.status,
        transactionRecord.amountUsd,
        transactionRecord.feeUsd,
        transactionRecord.netAmountUsd,
        transactionRecord.network,
        transactionRecord.address,
        transactionRecord.txid,
        transactionRecord.campaignId,
        transactionRecord.rewardClaimId,
        transactionRecord.fromUserId,
        transactionRecord.notes,
        nowIso,
        nowIso
      ],
      txClient
    );

    await query(
      `UPDATE ${Tables.USERS}
       SET wallet_balance = $2,
           balance_usd = $2,
           available_earnings_usd = $2,
           total_earned_usd = CASE WHEN $3::boolean THEN ROUND((COALESCE(total_earned_usd, 0) + $4)::numeric, 2) ELSE total_earned_usd END,
           wallet_unified_at = COALESCE(wallet_unified_at, $5::timestamptz),
           updated_at = $5::timestamptz
       WHERE telegram_user_id = $1`,
      [safeUid, balanceAfter, Boolean(incrementTotalEarned), safeAmount, nowIso],
      txClient
    );

    await appendWalletAuditLog(txClient, {
      userId: safeUid,
      sourceType,
      amount: safeAmount,
      commissionAmount,
      balanceBefore,
      balanceAfter,
      referenceId: referenceId || txId,
      metadata: { transactionId: txId, campaignId, notes }
    });

    return {
      ok: true,
      transactionId: txId,
      previousBalanceUsd: balanceBefore,
      newBalanceUsd: balanceAfter
    };
  };

  if (client) return runInTx(client);
  return withTransaction(runInTx);
}

export async function debitUnifiedWallet(
  uid,
  amountUsd,
  {
    sourceType = TRANSACTION_TYPES.CAMPAIGN_SPEND,
    status = TRANSACTION_STATUS.COMPLETED,
    feeUsd = 0,
    campaignId = null,
    referenceId = null,
    notes = "",
    incrementTotalSpent = true,
    client = null
  } = {}
) {
  const safeUid = String(uid || "").trim();
  const safeAmount = roundMoney(Number(amountUsd) || 0);
  if (!safeUid || safeAmount <= 0) {
    const err = new Error("مبلغ الخصم غير صالح");
    err.statusCode = 400;
    throw err;
  }

  const runInTx = async (txClient) => {
    const userRes = await query(
      `SELECT * FROM ${Tables.USERS} WHERE telegram_user_id = $1 FOR UPDATE`,
      [safeUid],
      txClient
    );
    if (userRes.rows.length === 0) {
      const err = new Error("حساب المستخدم غير موجود");
      err.statusCode = 404;
      throw err;
    }

    const balanceBefore = getUnifiedBalanceFromRow(userRes.rows[0]);
    if (balanceBefore < safeAmount) {
      const err = new Error("الرصيد الموحّد غير كافٍ لإتمام العملية");
      err.statusCode = 400;
      throw err;
    }

    const nowIso = new Date().toISOString();
    const balanceAfter = roundMoney(balanceBefore - safeAmount);
    const txId = generateId("tx");

    const transactionRecord = createTransactionRecord({
      id: txId,
      userId: safeUid,
      userTelegramId: safeUid,
      walletType: "unified",
      type: sourceType,
      status,
      amountUsd: safeAmount,
      feeUsd: roundMoney(feeUsd),
      netAmountUsd: safeAmount,
      campaignId,
      notes,
      createdAt: nowIso,
      updatedAt: nowIso
    });

    await query(
      `INSERT INTO ${Tables.TRANSACTIONS} (
        id, user_id, wallet_type, type, status, amount_usd, fee_usd, net_amount_usd,
        network, address, txid, campaign_id, reward_claim_id, from_user_id, notes,
        created_at, updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8,
        $9, $10, $11, $12, $13, $14, $15,
        $16::timestamptz, $17::timestamptz
      )`,
      [
        transactionRecord.id,
        transactionRecord.userId,
        transactionRecord.walletType,
        transactionRecord.type,
        transactionRecord.status,
        transactionRecord.amountUsd,
        transactionRecord.feeUsd,
        transactionRecord.netAmountUsd,
        transactionRecord.network,
        transactionRecord.address,
        transactionRecord.txid,
        transactionRecord.campaignId,
        transactionRecord.rewardClaimId,
        transactionRecord.fromUserId,
        transactionRecord.notes,
        nowIso,
        nowIso
      ],
      txClient
    );

    await query(
      `UPDATE ${Tables.USERS}
       SET wallet_balance = $2,
           balance_usd = $2,
           available_earnings_usd = $2,
           total_spent_usd = CASE WHEN $3::boolean THEN ROUND((COALESCE(total_spent_usd, 0) + $4)::numeric, 2) ELSE total_spent_usd END,
           wallet_unified_at = COALESCE(wallet_unified_at, $5::timestamptz),
           updated_at = $5::timestamptz
       WHERE telegram_user_id = $1`,
      [safeUid, balanceAfter, Boolean(incrementTotalSpent), safeAmount, nowIso],
      txClient
    );

    await appendWalletAuditLog(txClient, {
      userId: safeUid,
      sourceType,
      amount: -safeAmount,
      commissionAmount: feeUsd,
      balanceBefore,
      balanceAfter,
      referenceId: referenceId || txId,
      metadata: { transactionId: txId, campaignId, notes }
    });

    return {
      ok: true,
      transactionId: txId,
      previousBalanceUsd: balanceBefore,
      newBalanceUsd: balanceAfter
    };
  };

  if (client) return runInTx(client);
  return withTransaction(runInTx);
}

function buildUpdatedUserFields(existing, safeUid, extra, targetRole, shouldBeAdmin) {
  const nextEmail = extra.email && !existing.email ? String(extra.email).trim() : existing.email;
  const nextName =
    extra.name && (!existing.name || existing.name === "مستخدم")
      ? String(extra.name).trim()
      : existing.name;
  const nextUsername = extra.username ? String(extra.username).trim() : existing.username;
  const nextFirstName =
    extra.firstName && !existing.firstName ? String(extra.firstName).trim() : existing.firstName;
  const nextLastName =
    extra.lastName && !existing.lastName ? String(extra.lastName).trim() : existing.lastName;
  const nextReferralCode = existing.referralCode || safeUid;

  const existingRef = existing.referredBy || null;
  const candidateRefId = extra.referredBy
    ? String(extra.referredBy).trim().replace(/^ref_/i, "")
    : "";
  const canCheckCandidateRef = Boolean(candidateRefId && !existingRef && candidateRefId !== safeUid);

  const hasDirectChanges =
    nextEmail !== existing.email ||
    nextName !== existing.name ||
    nextUsername !== existing.username ||
    nextFirstName !== existing.firstName ||
    nextLastName !== existing.lastName ||
    nextReferralCode !== existing.referralCode ||
    existing.role !== targetRole ||
    Boolean(existing.isAdmin) !== shouldBeAdmin;

  return {
    nextEmail,
    nextName,
    nextUsername,
    nextFirstName,
    nextLastName,
    nextReferralCode,
    existingRef,
    candidateRefId,
    canCheckCandidateRef,
    hasDirectChanges
  };
}

export async function ensureUserDoc(uid, extra = {}) {
  const safeUid = String(uid || "").trim();
  if (!safeUid) return null;

  const shouldBeAdmin = isUserAdmin(safeUid);
  const targetRole = shouldBeAdmin ? USER_ROLES.ADMIN : USER_ROLES.USER;

  const initialSnapRes = await query(
    `SELECT * FROM ${Tables.USERS} WHERE telegram_user_id = $1 LIMIT 1`,
    [safeUid]
  );

  if (initialSnapRes.rows.length > 0) {
    const existing = mapUserRow(initialSnapRes.rows[0]);
    const fields = buildUpdatedUserFields(existing, safeUid, extra, targetRole, shouldBeAdmin);

    if (!fields.hasDirectChanges && !fields.canCheckCandidateRef) {
      return existing;
    }

    if (fields.canCheckCandidateRef && !fields.hasDirectChanges) {
      const refCheckRes = await query(
        `SELECT 1 FROM ${Tables.USERS} WHERE telegram_user_id = $1 LIMIT 1`,
        [fields.candidateRefId]
      );
      if (refCheckRes.rows.length === 0) {
        return existing;
      }
    }
  }

  const nowIso = new Date().toISOString();

  return withTransaction(async (client) => {
    const snapRes = await query(
      `SELECT * FROM ${Tables.USERS} WHERE telegram_user_id = $1 FOR UPDATE`,
      [safeUid],
      client
    );

    if (snapRes.rows.length === 0) {
      let referredBy = extra.referredBy
        ? String(extra.referredBy).trim().replace(/^ref_/i, "")
        : null;
      if (referredBy === safeUid) {
        referredBy = null;
      }
      if (referredBy) {
        const refRes = await query(
          `SELECT 1 FROM ${Tables.USERS} WHERE telegram_user_id = $1 LIMIT 1`,
          [referredBy],
          client
        );
        if (refRes.rows.length === 0) {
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
        referredByPublisherId: referredBy,
        createdAt: nowIso,
        updatedAt: nowIso
      });

      const insRes = await query(
        `INSERT INTO ${Tables.USERS} (
          telegram_user_id, username, first_name, last_name, name, language_code, email,
          role, is_admin, wallet_balance, balance_usd, available_earnings_usd, pending_earnings_usd,
          referral_earnings_usd, claimable_budget_rewards_usd, claimed_budget_rewards_usd,
          total_spent_usd, total_earned_usd, referred_by_publisher_id, trc20_wallet_address,
          referral_code, favorite_channels, wallet_unified_at, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7,
          $8, $9, $10, $10, $10, $11,
          $12, $13, $14,
          $15, $16, $17, $18,
          $19, $20::jsonb, $21::timestamptz, $21::timestamptz, $22::timestamptz
        ) RETURNING *`,
        [
          record.telegram_user_id,
          record.username,
          record.firstName,
          record.lastName,
          record.name,
          record.languageCode,
          record.email,
          record.role,
          record.isAdmin,
          record.walletBalanceUsd,
          record.pendingEarningsUsd,
          record.referralEarningsUsd,
          record.claimableBudgetRewardsUsd,
          record.claimedBudgetRewardsUsd,
          record.totalSpentUsd,
          record.totalEarnedUsd,
          record.referredByPublisherId,
          record.trc20WalletAddress,
          record.referralCode,
          JSON.stringify(record.favoriteChannels || []),
          nowIso,
          nowIso
        ],
        client
      );

      return mapUserRow(insRes.rows[0]);
    }

    const existing = mapUserRow(snapRes.rows[0]);
    const fields = buildUpdatedUserFields(existing, safeUid, extra, targetRole, shouldBeAdmin);

    let nextReferredBy = fields.existingRef;
    if (fields.canCheckCandidateRef) {
      const refRes = await query(
        `SELECT 1 FROM ${Tables.USERS} WHERE telegram_user_id = $1 LIMIT 1`,
        [fields.candidateRefId],
        client
      );
      if (refRes.rows.length > 0) {
        nextReferredBy = fields.candidateRefId;
      }
    }

    const hasChanged =
      fields.hasDirectChanges || nextReferredBy !== (existing.referredBy || null);

    if (!hasChanged) {
      return existing;
    }

    const updRes = await query(
      `UPDATE ${Tables.USERS}
       SET email = $2,
           name = $3,
           username = $4,
           first_name = $5,
           last_name = $6,
           referral_code = $7,
           referred_by_publisher_id = $8,
           role = $9,
           is_admin = $10,
           updated_at = $11::timestamptz
       WHERE telegram_user_id = $1
       RETURNING *`,
      [
        safeUid,
        fields.nextEmail,
        fields.nextName,
        fields.nextUsername,
        fields.nextFirstName,
        fields.nextLastName,
        fields.nextReferralCode,
        nextReferredBy,
        targetRole,
        shouldBeAdmin,
        nowIso
      ],
      client
    );

    return mapUserRow(updRes.rows[0]);
  });
}

export async function recordPublisherEarningHold(
  publisherId,
  grossAmount,
  {
    sourceType = "ad_payout",
    sourceId = "",
    campaignId = null,
    notes = "أرباح إعلانية",
    client = null
  } = {}
) {
  const safePublisherId = String(publisherId || "").trim();
  const { grossAmountUsd, platformFeeUsd, netAmountUsd } =
    calculatePublisherCommission(grossAmount);

  if (!safePublisherId || netAmountUsd <= 0) {
    return {
      ok: false,
      grossAmountUsd,
      platformFeeUsd,
      netAmountUsd
    };
  }

  const runInTx = async (txClient) => {
    const userRes = await query(
      `SELECT * FROM ${Tables.USERS} WHERE telegram_user_id = $1 FOR UPDATE`,
      [safePublisherId],
      txClient
    );
    if (userRes.rows.length === 0) {
      return {
        ok: false,
        grossAmountUsd,
        platformFeeUsd,
        netAmountUsd
      };
    }

    const nowIso = new Date().toISOString();
    const holdId = generateId("hold");
    const txId = generateId("tx");

    const holdRecord = createEarningHoldRecord({
      id: holdId,
      userId: safePublisherId,
      sourceType,
      sourceId,
      grossAmountUsd,
      platformFeeUsd,
      netAmountUsd,
      released: false,
      earnedAt: nowIso
    });

    const transactionRecord = createTransactionRecord({
      id: txId,
      userId: safePublisherId,
      userTelegramId: safePublisherId,
      walletType: "unified",
      type: TRANSACTION_TYPES.EARNING,
      status: TRANSACTION_STATUS.PENDING,
      amountUsd: netAmountUsd,
      feeUsd: platformFeeUsd,
      netAmountUsd,
      campaignId: campaignId || null,
      notes: String(notes || "أرباح إعلانية"),
      createdAt: nowIso,
      updatedAt: nowIso
    });

    await query(
      `INSERT INTO ${Tables.EARNING_HOLDS} (
        id, user_id, source_type, source_id, gross_amount_usd, platform_fee_usd,
        commission_paid_usd, net_amount_usd, released, earned_at, release_at, released_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6,
        $7, $8, $9, $10::timestamptz, $11::timestamptz, $12
      )`,
      [
        holdRecord.id,
        holdRecord.userId,
        holdRecord.sourceType,
        holdRecord.sourceId,
        holdRecord.grossAmountUsd,
        holdRecord.platformFeeUsd,
        holdRecord.platformFeeUsd,
        holdRecord.netAmountUsd,
        holdRecord.released,
        holdRecord.earnedAt,
        holdRecord.releaseAt,
        holdRecord.releasedAt
      ],
      txClient
    );

    await query(
      `INSERT INTO ${Tables.TRANSACTIONS} (
        id, user_id, wallet_type, type, status, amount_usd, fee_usd, net_amount_usd,
        network, address, txid, campaign_id, reward_claim_id, from_user_id, notes,
        created_at, updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8,
        $9, $10, $11, $12, $13, $14, $15,
        $16::timestamptz, $17::timestamptz
      )`,
      [
        transactionRecord.id,
        transactionRecord.userId,
        transactionRecord.walletType,
        transactionRecord.type,
        transactionRecord.status,
        transactionRecord.amountUsd,
        transactionRecord.feeUsd,
        transactionRecord.netAmountUsd,
        transactionRecord.network,
        transactionRecord.address,
        transactionRecord.txid,
        transactionRecord.campaignId,
        transactionRecord.rewardClaimId,
        transactionRecord.fromUserId,
        transactionRecord.notes,
        nowIso,
        nowIso
      ],
      txClient
    );

    const balanceBefore = getUnifiedBalanceFromRow(userRes.rows[0]);

    await query(
      `UPDATE ${Tables.USERS}
       SET pending_earnings_usd = ROUND((COALESCE(pending_earnings_usd, 0) + $2)::numeric, 2),
           total_earned_usd = ROUND((COALESCE(total_earned_usd, 0) + $2)::numeric, 2),
           updated_at = $3::timestamptz
       WHERE telegram_user_id = $1`,
      [safePublisherId, netAmountUsd, nowIso],
      txClient
    );

    await appendWalletAuditLog(txClient, {
      userId: safePublisherId,
      sourceType: `hold_${sourceType}`,
      amount: netAmountUsd,
      commissionAmount: platformFeeUsd,
      balanceBefore,
      balanceAfter: balanceBefore,
      referenceId: holdId,
      metadata: { transactionId: txId, campaignId, grossAmountUsd }
    });

    return {
      ok: true,
      holdId,
      transactionId: txId,
      grossAmountUsd,
      platformFeeUsd,
      netAmountUsd
    };
  };

  if (client) {
    return runInTx(client);
  }
  return withTransaction(runInTx);
}

export async function creditPublisherNetEarning(
  publisherId,
  grossAmount,
  {
    campaignId = null,
    notes = "أرباح إعلانية",
    client = null
  } = {}
) {
  const safePublisherId = String(publisherId || "").trim();
  const { grossAmountUsd, platformFeeUsd, netAmountUsd } =
    calculatePublisherCommission(grossAmount);

  if (!safePublisherId || netAmountUsd <= 0) {
    return {
      ok: false,
      grossAmountUsd,
      platformFeeUsd,
      netAmountUsd
    };
  }

  const runInTx = async (txClient) => {
    const res = await creditUnifiedWallet(safePublisherId, netAmountUsd, {
      sourceType: TRANSACTION_TYPES.EARNING,
      status: TRANSACTION_STATUS.COMPLETED,
      feeUsd: platformFeeUsd,
      commissionAmount: platformFeeUsd,
      campaignId,
      referenceId: campaignId ? `earn_${campaignId}_${generateId("ref")}` : null,
      notes,
      incrementTotalEarned: true,
      client: txClient
    });

    if (!res.ok) {
      return {
        ok: false,
        grossAmountUsd,
        platformFeeUsd,
        netAmountUsd
      };
    }

    return {
      ok: true,
      transactionId: res.transactionId,
      grossAmountUsd,
      platformFeeUsd,
      netAmountUsd,
      previousBalanceUsd: res.previousBalanceUsd,
      newBalanceUsd: res.newBalanceUsd
    };
  };

  if (client) {
    return runInTx(client);
  }
  return withTransaction(runInTx);
}

export async function releaseMatureEarningsForUser(uid) {
  const safeUid = String(uid || "").trim();
  if (!safeUid) {
    return { releasedAmountUsd: 0, releasedHoldsCount: 0, referralCommissionUsd: 0 };
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  return withTransaction(async (client) => {
    const holdsRes = await query(
      `SELECT * FROM ${Tables.EARNING_HOLDS}
       WHERE user_id = $1 AND released = FALSE AND release_at <= $2::timestamptz
       FOR UPDATE`,
      [safeUid, nowIso],
      client
    );

    if (holdsRes.rows.length === 0) {
      return { releasedAmountUsd: 0, releasedHoldsCount: 0, referralCommissionUsd: 0 };
    }

    let totalToRelease = 0;
    let totalCommissionReleased = 0;
    let releasedReferralFromHolds = 0;
    const validHolds = [];

    for (const row of holdsRes.rows) {
      const hold = mapEarningHoldRow(row);
      if (!hold.released && toTimeMs(hold.releaseAt) > 0 && toTimeMs(hold.releaseAt) <= nowMs) {
        const netAmt = roundMoney(Number(hold.netAmountUsd || 0));
        totalToRelease = roundMoney(totalToRelease + netAmt);
        totalCommissionReleased = roundMoney(
          totalCommissionReleased + Number(hold.platformFeeUsd || 0)
        );
        if (hold.sourceType === "referral_commission") {
          releasedReferralFromHolds = roundMoney(releasedReferralFromHolds + netAmt);
        }
        validHolds.push(hold);
      }
    }

    const validIds = validHolds.map((h) => h.id);

    if (totalToRelease <= 0 || validIds.length === 0) {
      return { releasedAmountUsd: 0, releasedHoldsCount: 0, referralCommissionUsd: 0 };
    }

    const userRes = await query(
      `SELECT * FROM ${Tables.USERS} WHERE telegram_user_id = $1 FOR UPDATE`,
      [safeUid],
      client
    );
    if (userRes.rows.length === 0) {
      return { releasedAmountUsd: 0, releasedHoldsCount: 0, referralCommissionUsd: 0 };
    }

    const nonReferralReleased = roundMoney(
      Math.max(0, totalToRelease - releasedReferralFromHolds)
    );

    const userData = mapUserRow(userRes.rows[0]);
    const currentPending = roundMoney(userData.pendingEarningsUsd || 0);
    const balanceBefore = getUnifiedBalanceFromRow(userRes.rows[0]);
    const newPending = roundMoney(Math.max(0, currentPending - nonReferralReleased));
    const newUnifiedBalance = roundMoney(balanceBefore + totalToRelease);

    await query(
      `UPDATE ${Tables.EARNING_HOLDS}
       SET released = TRUE, released_at = $1::timestamptz
       WHERE id = ANY($2::text[]) AND released = FALSE`,
      [nowIso, validIds],
      client
    );

    for (const hold of validHolds) {
      if (hold.sourceType === "referral_commission") {
        const netAmt = roundMoney(Number(hold.netAmountUsd || 0));
        if (netAmt > 0) {
          const refTxId = generateId("tx");
          const refTxRec = createTransactionRecord({
            id: refTxId,
            userId: safeUid,
            userTelegramId: safeUid,
            walletType: "unified",
            type: TRANSACTION_TYPES.REFERRAL_COMMISSION,
            status: TRANSACTION_STATUS.COMPLETED,
            amountUsd: netAmt,
            feeUsd: 0,
            netAmountUsd: netAmt,
            notes: `تحرير عمولة إحالة مستحقة (${hold.id})`,
            createdAt: nowIso,
            updatedAt: nowIso
          });

          await query(
            `INSERT INTO ${Tables.TRANSACTIONS} (
              id, user_id, wallet_type, type, status, amount_usd, fee_usd, net_amount_usd,
              network, address, txid, campaign_id, reward_claim_id, from_user_id, notes,
              created_at, updated_at
            ) VALUES (
              $1, $2, $3, $4, $5, $6, $7, $8,
              $9, $10, $11, $12, $13, $14, $15,
              $16::timestamptz, $17::timestamptz
            )`,
            [
              refTxRec.id,
              refTxRec.userId,
              refTxRec.walletType,
              refTxRec.type,
              refTxRec.status,
              refTxRec.amountUsd,
              refTxRec.feeUsd,
              refTxRec.netAmountUsd,
              refTxRec.network,
              refTxRec.address,
              refTxRec.txid,
              refTxRec.campaignId,
              refTxRec.rewardClaimId,
              refTxRec.fromUserId,
              refTxRec.notes,
              nowIso,
              nowIso
            ],
            client
          );
        }
      }
    }

    await query(
      `UPDATE ${Tables.USERS}
       SET pending_earnings_usd = $2,
           wallet_balance = $3,
           balance_usd = $3,
           available_earnings_usd = $3,
           wallet_unified_at = COALESCE(wallet_unified_at, $4::timestamptz),
           updated_at = $4::timestamptz
       WHERE telegram_user_id = $1`,
      [safeUid, newPending, newUnifiedBalance, nowIso],
      client
    );

    await appendWalletAuditLog(client, {
      userId: safeUid,
      sourceType: "release_earnings_hold",
      amount: totalToRelease,
      commissionAmount: totalCommissionReleased,
      balanceBefore,
      balanceAfter: newUnifiedBalance,
      referenceId: `release_${safeUid}_${nowMs}`,
      metadata: {
        releasedHoldsCount: validIds.length,
        referralCommissionUsd: releasedReferralFromHolds
      }
    });

    return {
      releasedAmountUsd: totalToRelease,
      releasedHoldsCount: validIds.length,
      referralCommissionUsd: releasedReferralFromHolds
    };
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

  return withTransaction(async (client) => {
    const campRes = await query(
      `SELECT * FROM ${Tables.CAMPAIGNS} WHERE id = $1 FOR UPDATE`,
      [safeCampaignId],
      client
    );
    const userRes = await query(
      `SELECT * FROM ${Tables.USERS} WHERE telegram_user_id = $1 FOR UPDATE`,
      [safeAdvertiserId],
      client
    );

    if (campRes.rows.length === 0) {
      const err = new Error("الحملة الإعلانية غير موجودة");
      err.statusCode = 404;
      throw err;
    }

    if (userRes.rows.length === 0) {
      const err = new Error("حساب المعلن غير موجود");
      err.statusCode = 404;
      throw err;
    }

    const campRow = campRes.rows[0];
    const ownerId = String(campRow.advertiser_id || "").trim();

    if (!ownerId || ownerId !== safeAdvertiserId) {
      const err = new Error("غير مصرح لك بالمطالبة بمكافأة هذه الحملة");
      err.statusCode = 403;
      throw err;
    }

    const existingClaimRes = await query(
      `SELECT id FROM ${Tables.BUDGET_REWARD_CLAIMS} WHERE campaign_id = $1 LIMIT 1`,
      [safeCampaignId],
      client
    );

    if (existingClaimRes.rows.length > 0) {
      const err = new Error("تمت المطالبة بمكافأة هذه الحملة وإضافتها إلى رصيدك مسبقاً");
      err.statusCode = 409;
      throw err;
    }

    const totalBudgetUsd = roundMoney(campRow.budget_usd ?? 0);
    const spentBudgetUsd = roundMoney(campRow.spent_budget_usd ?? 0);
    const remainingBudgetUsd = roundMoney(
      campRow.remaining_budget_usd ?? Math.max(0, totalBudgetUsd - spentBudgetUsd)
    );

    const isBudgetExhausted =
      totalBudgetUsd > 0 && (remainingBudgetUsd <= 0 || spentBudgetUsd >= totalBudgetUsd);

    const rewardCalc = calculateBudgetReward(
      totalBudgetUsd,
      spentBudgetUsd,
      isBudgetExhausted
    );

    const rewardRate = roundExact(
      campRow.budget_reward_rate ?? rewardCalc.rewardRate,
      4
    );
    const rewardPercentage = Number(
      campRow.budget_reward_percentage ?? rewardCalc.rewardPercentage
    );
    const rewardAmountUsd = roundMoney(
      campRow.budget_reward_amount_usd ?? roundMoney(totalBudgetUsd * rewardRate)
    );

    const currentStatus = Object.values(BUDGET_REWARD_STATUS).includes(
      campRow.budget_reward_status
    )
      ? campRow.budget_reward_status
      : campRow.budget_reward_claimed === true || campRow.budget_reward_claimed_at
        ? BUDGET_REWARD_STATUS.CLAIMED
        : isBudgetExhausted
          ? BUDGET_REWARD_STATUS.CLAIMABLE
          : BUDGET_REWARD_STATUS.PENDING;

    if (
      currentStatus === BUDGET_REWARD_STATUS.CLAIMED ||
      campRow.budget_reward_claimed === true ||
      Boolean(campRow.budget_reward_claimed_at) ||
      Boolean(campRow.budget_reward_claim_id)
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
    const nowMs = Date.now();
    const claimId = generateId("rwclaim");
    const txId = generateId("tx");

    const userData = mapUserRow(userRes.rows[0]);
    const currentBalance = getUnifiedBalanceFromRow(userRes.rows[0]);
    const nextBalance = roundMoney(currentBalance + rewardAmountUsd);

    const currentClaimable = roundMoney(userData.claimableBudgetRewardsUsd ?? 0);
    const nextClaimable = roundMoney(Math.max(0, currentClaimable - rewardAmountUsd));

    const currentClaimedTotal = roundMoney(userData.claimedBudgetRewardsUsd ?? 0);
    const nextClaimedTotal = roundMoney(currentClaimedTotal + rewardAmountUsd);
    const tierId = String(campRow.budget_reward_tier_id || rewardCalc.tierId);
    const campaignTitle = String(campRow.title || "").trim();

    const claimRecord = createBudgetRewardClaimRecord({
      id: claimId,
      userId: safeAdvertiserId,
      advertiserId: safeAdvertiserId,
      campaignId: safeCampaignId,
      campaignTitle,
      campaignBudgetUsd: totalBudgetUsd,
      spentBudgetUsd,
      tierId,
      rewardRate,
      rewardPercentage,
      rewardAmountUsd,
      amountUsd: rewardAmountUsd,
      status: BUDGET_REWARD_STATUS.CLAIMED,
      creditedToWallet: "unified",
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
      walletType: "unified",
      type: TRANSACTION_TYPES.BUDGET_REWARD,
      status: TRANSACTION_STATUS.COMPLETED,
      amountUsd: rewardAmountUsd,
      feeUsd: 0,
      netAmountUsd: rewardAmountUsd,
      campaignId: safeCampaignId,
      rewardClaimId: claimId,
      notes: `مكافأة استهلاك الميزانية (${rewardPercentage}%) للحملة "${campaignTitle || safeCampaignId}"`,
      createdAt: nowIso,
      updatedAt: nowIso
    });

    await query(
      `INSERT INTO ${Tables.BUDGET_REWARD_CLAIMS} (
        id, user_id, campaign_id, campaign_title, campaign_budget_usd, spent_budget_usd,
        tier_id, reward_rate, reward_percentage, reward_amount_usd, status,
        credited_to_wallet, transaction_id, notes, created_at, updated_at, claimed_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6,
        $7, $8, $9, $10, $11,
        $12, $13, $14, $15::timestamptz, $16::timestamptz, $17::timestamptz
      )`,
      [
        claimRecord.id,
        claimRecord.userId,
        claimRecord.campaignId,
        claimRecord.campaignTitle,
        claimRecord.campaignBudgetUsd,
        claimRecord.spentBudgetUsd,
        claimRecord.tierId,
        claimRecord.rewardRate,
        claimRecord.rewardPercentage,
        claimRecord.rewardAmountUsd,
        claimRecord.status,
        claimRecord.creditedToWallet,
        claimRecord.transactionId,
        claimRecord.notes,
        nowIso,
        nowIso,
        nowIso
      ],
      client
    );

    await query(
      `INSERT INTO ${Tables.TRANSACTIONS} (
        id, user_id, wallet_type, type, status, amount_usd, fee_usd, net_amount_usd,
        network, address, txid, campaign_id, reward_claim_id, from_user_id, notes,
        created_at, updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8,
        $9, $10, $11, $12, $13, $14, $15,
        $16::timestamptz, $17::timestamptz
      )`,
      [
        transactionRecord.id,
        transactionRecord.userId,
        transactionRecord.walletType,
        transactionRecord.type,
        transactionRecord.status,
        transactionRecord.amountUsd,
        transactionRecord.feeUsd,
        transactionRecord.netAmountUsd,
        transactionRecord.network,
        transactionRecord.address,
        transactionRecord.txid,
        transactionRecord.campaignId,
        transactionRecord.rewardClaimId,
        transactionRecord.fromUserId,
        transactionRecord.notes,
        nowIso,
        nowIso
      ],
      client
    );

    await query(
      `UPDATE ${Tables.CAMPAIGNS}
       SET budget_reward_tier_id = $2,
           budget_reward_rate = $3,
           budget_reward_percentage = $4,
           budget_reward_amount_usd = $5,
           budget_reward_status = $6,
           budget_reward_claimed = TRUE,
           budget_reward_claimed_at = $7,
           budget_reward_claim_id = $8,
           updated_at = $9
       WHERE id = $1`,
      [
        safeCampaignId,
        tierId,
        rewardRate,
        rewardPercentage,
        rewardAmountUsd,
        BUDGET_REWARD_STATUS.CLAIMED,
        nowIso,
        claimId,
        nowMs
      ],
      client
    );

    await query(
      `UPDATE ${Tables.USERS}
       SET wallet_balance = $2,
           balance_usd = $2,
           available_earnings_usd = $2,
           claimable_budget_rewards_usd = $3,
           claimed_budget_rewards_usd = $4,
           wallet_unified_at = COALESCE(wallet_unified_at, $5::timestamptz),
           updated_at = $5::timestamptz
       WHERE telegram_user_id = $1`,
      [safeAdvertiserId, nextBalance, nextClaimable, nextClaimedTotal, nowIso],
      client
    );

    await appendWalletAuditLog(client, {
      userId: safeAdvertiserId,
      sourceType: TRANSACTION_TYPES.BUDGET_REWARD,
      amount: rewardAmountUsd,
      commissionAmount: 0,
      balanceBefore: currentBalance,
      balanceAfter: nextBalance,
      referenceId: claimId,
      metadata: { transactionId: txId, campaignId: safeCampaignId, rewardPercentage }
    });

    return {
      ok: true,
      claimId,
      transactionId: txId,
      campaignId: safeCampaignId,
      campaignTitle,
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
