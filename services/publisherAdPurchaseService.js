// services/publisherAdPurchaseService.js
import crypto from "crypto";
import {
  pool,
  getPool,
  Tables,
  sanitizeDbError
} from "../config/neonConfig.js";
import {
  TRANSACTION_TYPES,
  TRANSACTION_STATUS,
  CAMPAIGN_STATUS
} from "../models.js";
import * as notifMod from "../bot/botNotifications.js";

function toCents(amountUsd) {
  const num = Number(amountUsd);
  if (!Number.isFinite(num) || num <= 0) return null;
  const cents = Math.round((num + Number.EPSILON) * 100);
  return cents > 0 ? cents : null;
}

function centsToUsd(cents) {
  return Number((Number(cents) / 100).toFixed(2));
}

function buildRequestHash(userId, payload) {
  const normalized = JSON.stringify({
    userId: String(userId || "").trim(),
    campaignId: payload.campaignId ? String(payload.campaignId).trim() : null,
    channelId: payload.channelId ? String(payload.channelId).trim() : null,
    title: String(payload.title || "").trim(),
    adText: String(payload.adText || "").trim(),
    buttonText: String(payload.buttonText || "Open").trim(),
    buttonUrl: String(payload.buttonUrl || "").trim(),
    budgetCents: toCents(payload.budgetUsd),
    useEarningsTransfer: Boolean(payload.useEarningsTransfer)
  });
  return crypto.createHash("sha256").update(normalized).digest("hex");
}

function createHttpError(statusCode, code, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function generateId(prefix) {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
}

function normalizeTargeting(rawTargeting) {
  let obj = {};
  if (rawTargeting && typeof rawTargeting === "string") {
    try {
      obj = JSON.parse(rawTargeting);
    } catch {
      obj = {};
    }
  } else if (rawTargeting && typeof rawTargeting === "object") {
    obj = { ...rawTargeting };
  }

  const existing = Array.isArray(obj.specificChannelIds)
    ? obj.specificChannelIds.map((id) => String(id || "").trim()).filter(Boolean)
    : [];

  return {
    ...obj,
    specificChannelIds: Array.from(new Set(existing))
  };
}

function mergeChannelIntoTargeting(rawTargeting, channelId) {
  const normalized = normalizeTargeting(rawTargeting);
  const cleanChannelId = channelId ? String(channelId).trim() : "";
  if (cleanChannelId && !normalized.specificChannelIds.includes(cleanChannelId)) {
    normalized.specificChannelIds.push(cleanChannelId);
  }
  return normalized;
}

function dispatchPostCommitNotification(payload) {
  const message =
    `TG Ads: Campaign ${payload.campaignId} is active ($${payload.amountUsd.toFixed(2)}). ` +
    `Balance: $${payload.balanceAfterUsd.toFixed(2)}.`;

  if (typeof notifMod.notifyAdPurchase === "function") {
    return Promise.resolve(notifMod.notifyAdPurchase(payload));
  }
  if (typeof notifMod.sendNotificationToUser === "function") {
    return Promise.resolve(notifMod.sendNotificationToUser(payload.userId, message));
  }
  return Promise.resolve();
}

/**
 * تنفيذ شراء/نشر إعلان من الرصيد الداخلي داخل معاملة ذرية واحدة (BEGIN/COMMIT/ROLLBACK)
 * مع دعم التحويل الذري من available_earnings_usd إلى balance_usd عند الحاجة،
 * ومنع التكرار عبر Idempotency-Key وإرسال الإشعارات بعد COMMIT فقط.
 */
export async function purchasePublisherAd({ userId, idempotencyKey, payload = {} }) {
  const cleanUserId = String(userId || "").trim();
  const cleanKey = String(idempotencyKey || "").trim();
  const cleanChannelId = payload.channelId ? String(payload.channelId).trim() : "";

  if (!cleanUserId) {
    throw createHttpError(401, "UNAUTHORIZED_USER", "Missing authenticated user id");
  }
  if (!cleanKey || cleanKey.length > 128) {
    throw createHttpError(
      400,
      "INVALID_IDEMPOTENCY_KEY",
      "Idempotency-Key header is required and must be <= 128 chars"
    );
  }

  const budgetCents = toCents(payload.budgetUsd);
  if (!budgetCents) {
    throw createHttpError(400, "INVALID_BUDGET", "budgetUsd must be a positive number");
  }

  const activePool = typeof getPool === "function" ? getPool() : pool;
  const requestHash = buildRequestHash(cleanUserId, payload);
  const amountUsd = centsToUsd(budgetCents);

  const client = await activePool.connect();
  let txOpen = false;
  let postCommitNotification = null;

  try {
    await client.query("BEGIN");
    txOpen = true;

    // 1. التحقق من وجود سجل Idempotency مسبق مع قفل الصف
    const existingRes = await client.query(
      `SELECT id, request_hash, status, response_payload, error_message
       FROM publisher_ad_purchases
       WHERE user_id = $1 AND idempotency_key = $2
       FOR UPDATE`,
      [cleanUserId, cleanKey]
    );

    if (existingRes.rows.length > 0) {
      const existing = existingRes.rows[0];
      if (existing.request_hash !== requestHash) {
        throw createHttpError(
          409,
          "IDEMPOTENCY_KEY_CONFLICT",
          "Idempotency-Key was already used with a different payload"
        );
      }
      await client.query("COMMIT");
      txOpen = false;

      if (existing.status === "completed") {
        return {
          idempotentReplay: true,
          ...(existing.response_payload || {})
        };
      }
      throw createHttpError(
        409,
        "PREVIOUS_ATTEMPT_FAILED",
        existing.error_message || "Previous purchase attempt failed"
      );
    }

    // 2. قفل سجل المستخدم والتحقق من الرصيد الداخلي والأرباح المتاحة
    const userRes = await client.query(
      `SELECT telegram_user_id, balance_usd, available_earnings_usd, total_spent_usd
       FROM ${Tables.USERS}
       WHERE telegram_user_id = $1
       FOR UPDATE`,
      [cleanUserId]
    );

    if (userRes.rows.length === 0) {
      throw createHttpError(404, "USER_NOT_FOUND", "User wallet not found");
    }

    const userRow = userRes.rows[0];
    const currentBalanceCents = toCents(userRow.balance_usd) ?? 0;
    const currentEarningsCents = toCents(userRow.available_earnings_usd) ?? 0;
    const balanceBeforeUsd = centsToUsd(currentBalanceCents);

    let internalTransferUsd = 0;
    let internalTransferId = null;
    let workingBalanceCents = currentBalanceCents;
    let nextEarningsCents = currentEarningsCents;

    if (workingBalanceCents < budgetCents) {
      const shortfallCents = budgetCents - workingBalanceCents;
      if (currentEarningsCents < shortfallCents) {
        throw createHttpError(
          400,
          "INSUFFICIENT_BALANCE",
          "Insufficient internal balance and available earnings for this ad purchase",
          {
            requiredUsd: amountUsd,
            availableBalanceUsd: centsToUsd(currentBalanceCents),
            availableEarningsUsd: centsToUsd(currentEarningsCents)
          }
        );
      }

      internalTransferUsd = centsToUsd(shortfallCents);
      nextEarningsCents = currentEarningsCents - shortfallCents;
      workingBalanceCents = currentBalanceCents + shortfallCents;

      const transferRes = await client.query(
        `UPDATE ${Tables.USERS}
         SET available_earnings_usd = $2,
             balance_usd = $3,
             updated_at = NOW()
         WHERE telegram_user_id = $1
           AND COALESCE(available_earnings_usd, 0) >= $4
         RETURNING balance_usd, available_earnings_usd`,
        [
          cleanUserId,
          centsToUsd(nextEarningsCents),
          centsToUsd(workingBalanceCents),
          internalTransferUsd
        ]
      );

      if (transferRes.rows.length === 0) {
        throw createHttpError(
          409,
          "EARNINGS_TRANSFER_RACE_CONDITION",
          "Could not atomically transfer available earnings to balance"
        );
      }

      internalTransferId = generateId("trf");
      await client.query(
        `INSERT INTO ${Tables.TRANSACTIONS} (
           id, user_id, wallet_type, type, status, amount_usd, fee_usd, net_amount_usd,
           notes, created_at, updated_at
         ) VALUES (
           $1, $2, 'internal_transfer', $3, $4, $5, 0, $5,
           $6, NOW(), NOW()
         )`,
        [
          internalTransferId,
          cleanUserId,
          TRANSACTION_TYPES.INTERNAL_TRANSFER || "internal_transfer",
          TRANSACTION_STATUS.COMPLETED,
          internalTransferUsd,
          `Internal earnings-to-balance transfer for purchase (key=${cleanKey})`
        ]
      );
    }

    const nextBalanceCents = workingBalanceCents - budgetCents;
    const balanceAfterUsd = centsToUsd(nextBalanceCents);

    // 3. خصم ذري من balance_usd وتحديث total_spent_usd
    const deductRes = await client.query(
      `UPDATE ${Tables.USERS}
       SET balance_usd = $2,
           total_spent_usd = COALESCE(total_spent_usd, 0) + $3,
           updated_at = NOW()
       WHERE telegram_user_id = $1
         AND COALESCE(balance_usd, 0) >= $3
       RETURNING balance_usd, total_spent_usd`,
      [cleanUserId, balanceAfterUsd, amountUsd]
    );

    if (deductRes.rows.length === 0) {
      throw createHttpError(
        409,
        "BALANCE_RACE_CONDITION",
        "Could not atomically deduct balance"
      );
    }

    // 4. إنشاء أو تحديث الحملة/الإعلان
    const nowMs = Date.now();
    const campaignId = payload.campaignId
      ? String(payload.campaignId).trim()
      : generateId("cmp");
    const adText = String(payload.adText || "").trim();
    const title = String(payload.title || "").trim() || `Ad ${campaignId.slice(-6)}`;
    const buttonText = String(payload.buttonText || "Open").trim() || "Open";
    const buttonUrl = String(payload.buttonUrl || "").trim();
    const mediaUrl = String(payload.mediaUrl || "").trim();
    const mediaType = String(payload.mediaType || "none").trim();
    const targetingObj = mergeChannelIntoTargeting({}, cleanChannelId);

    if (!adText) {
      throw createHttpError(400, "INVALID_AD_TEXT", "adText is required");
    }

    if (payload.campaignId) {
      const existingCampRes = await client.query(
        `SELECT id, targeting
         FROM ${Tables.CAMPAIGNS}
         WHERE id = $1 AND advertiser_id = $2
         FOR UPDATE`,
        [campaignId, cleanUserId]
      );
      if (existingCampRes.rows.length === 0) {
        throw createHttpError(404, "CAMPAIGN_NOT_FOUND", "Campaign not found for this user");
      }

      const mergedTargeting = mergeChannelIntoTargeting(
        existingCampRes.rows[0].targeting,
        cleanChannelId
      );

      const campRes = await client.query(
        `UPDATE ${Tables.CAMPAIGNS}
         SET budget_usd = COALESCE(budget_usd, 0) + $2,
             remaining_budget_usd = COALESCE(remaining_budget_usd, 0) + $2,
             targeting = $3::jsonb,
             status = $4,
             updated_at = $5
         WHERE id = $1 AND advertiser_id = $6
         RETURNING id, status, budget_usd, remaining_budget_usd`,
        [
          campaignId,
          amountUsd,
          JSON.stringify(mergedTargeting),
          CAMPAIGN_STATUS.ACTIVE,
          nowMs,
          cleanUserId
        ]
      );
      if (campRes.rows.length === 0) {
        throw createHttpError(404, "CAMPAIGN_NOT_FOUND", "Campaign not found for this user");
      }
    } else {
      await client.query(
        `INSERT INTO ${Tables.CAMPAIGNS} (
           id, advertiser_id, title, ad_text, media_url, media_type,
           button_text, button_url, budget_usd, remaining_budget_usd,
           spent_budget_usd, targeting, status, created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           $7, $8, $9, $9,
           0, $10::jsonb, $11, $12, $12
         )`,
        [
          campaignId,
          cleanUserId,
          title,
          adText,
          mediaUrl,
          mediaType,
          buttonText,
          buttonUrl,
          amountUsd,
          JSON.stringify(targetingObj),
          CAMPAIGN_STATUS.ACTIVE,
          nowMs
        ]
      );
    }

    // 5. تسجيل المعاملة المالية في transactions
    const transactionId = generateId("tx");
    await client.query(
      `INSERT INTO ${Tables.TRANSACTIONS} (
         id, user_id, wallet_type, type, status, amount_usd, fee_usd, net_amount_usd,
         campaign_id, notes, created_at, updated_at
       ) VALUES (
         $1, $2, 'advertiser', $3, $4, $5, 0, $5,
         $6, $7, NOW(), NOW()
       )`,
      [
        transactionId,
        cleanUserId,
        TRANSACTION_TYPES.CAMPAIGN_SPEND,
        TRANSACTION_STATUS.COMPLETED,
        amountUsd,
        campaignId,
        `Publisher ad purchase (key=${cleanKey})`
      ]
    );

    const responsePayload = {
      ok: true,
      campaignId,
      transactionId,
      internalTransferId,
      internalTransferUsd,
      idempotencyKey: cleanKey,
      amountCents: budgetCents,
      amountUsd,
      balanceBeforeUsd,
      balanceAfterUsd,
      availableEarningsAfterUsd: centsToUsd(nextEarningsCents),
      status: CAMPAIGN_STATUS.ACTIVE
    };

    // 6. تسجيل عملية الشراء في جدول Idempotency
    await client.query(
      `INSERT INTO publisher_ad_purchases (
         idempotency_key, user_id, channel_id, campaign_id, transaction_id,
         amount_cents, amount_usd, balance_before_usd, balance_after_usd,
         request_hash, status, response_payload, created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5,
         $6, $7, $8, $9,
         $10, 'completed', $11::jsonb, NOW(), NOW()
       )`,
      [
        cleanKey,
        cleanUserId,
        cleanChannelId || null,
        campaignId,
        transactionId,
        budgetCents,
        amountUsd,
        balanceBeforeUsd,
        balanceAfterUsd,
        requestHash,
        JSON.stringify(responsePayload)
      ]
    );

    await client.query("COMMIT");
    txOpen = false;

    postCommitNotification = {
      userId: cleanUserId,
      campaignId,
      transactionId,
      internalTransferId,
      internalTransferUsd,
      amountUsd,
      balanceAfterUsd
    };

    setImmediate(() => {
      dispatchPostCommitNotification(postCommitNotification).catch((notifErr) => {
        console.warn("[TG Ads Notification Warning]:", notifErr?.message || notifErr);
      });
    });

    return {
      idempotentReplay: false,
      ...responsePayload
    };
  } catch (err) {
    if (txOpen) {
      await client.query("ROLLBACK").catch(() => {});
    }
    const sanitized =
      typeof sanitizeDbError === "function" ? sanitizeDbError(err) : err;
    if (sanitized && sanitized.code === "23505") {
      throw createHttpError(
        409,
        "IDEMPOTENCY_CONCURRENT_CONFLICT",
        "Duplicate purchase request is currently being processed"
      );
    }
    throw sanitized;
  } finally {
    client.release();
  }
}

export { toCents, centsToUsd };
