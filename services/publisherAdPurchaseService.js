// services/publisherAdPurchaseService.js
"use strict";

const crypto = require("crypto");

/**
 * ملاحظة توافق ESM/CJS:
 * الملفات المرفقة (config/neonConfig.js, models.js, bot/botNotifications.js) تستخدم ESM.
 * نستخدم دالة تحميل كسولة عبر dynamic import() داخل CommonJS لتفادي ERR_REQUIRE_ESM
 * مع الحفاظ على واجهة CommonJS بالكامل (require / module.exports).
 */
let depsPromise = null;
function loadDeps() {
  if (!depsPromise) {
    depsPromise = Promise.all([
      import("../config/neonConfig.js"),
      import("../models.js"),
      import("../bot/botNotifications.js").catch(() => ({}))
    ]).then(([neonMod, modelsMod, notifMod]) => ({
      pool: neonMod.pool,
      getPool: neonMod.getPool,
      Tables: neonMod.Tables,
      sanitizeDbError: neonMod.sanitizeDbError,
      TRANSACTION_TYPES: modelsMod.TRANSACTION_TYPES,
      TRANSACTION_STATUS: modelsMod.TRANSACTION_STATUS,
      CAMPAIGN_STATUS: modelsMod.CAMPAIGN_STATUS,
      roundMoney: modelsMod.roundMoney,
      notifyAdPurchase:
        typeof notifMod.notifyAdPurchase === "function"
          ? notifMod.notifyAdPurchase
          : typeof notifMod.sendNotificationToUser === "function"
            ? notifMod.sendNotificationToUser
            : null
    }));
  }
  return depsPromise;
}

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
    budgetCents: toCents(payload.budgetUsd)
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

/**
 * تنفيذ شراء/نشر إعلان من الرصيد الداخلي داخل معاملة ذرية واحدة (BEGIN/COMMIT/ROLLBACK)
 * مع منع التكرار عبر Idempotency-Key وإرسال الإشعارات بعد COMMIT فقط.
 */
async function purchasePublisherAd({ userId, idempotencyKey, payload = {} }) {
  const cleanUserId = String(userId || "").trim();
  const cleanKey = String(idempotencyKey || "").trim();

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

  const deps = await loadDeps();
  const activePool = typeof deps.getPool === "function" ? deps.getPool() : deps.pool;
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

    // 2. قفل سجل المستخدم والتحقق من الرصيد الداخلي (balance_usd)
    const userRes = await client.query(
      `SELECT telegram_user_id, balance_usd, total_spent_usd
       FROM ${deps.Tables.USERS}
       WHERE telegram_user_id = $1
       FOR UPDATE`,
      [cleanUserId]
    );

    if (userRes.rows.length === 0) {
      throw createHttpError(404, "USER_NOT_FOUND", "User wallet not found");
    }

    const userRow = userRes.rows[0];
    const currentBalanceCents = toCents(userRow.balance_usd) ?? 0;
    if (currentBalanceCents < budgetCents) {
      throw createHttpError(
        400,
        "INSUFFICIENT_BALANCE",
        "Insufficient internal balance for this ad purchase",
        {
          requiredUsd: amountUsd,
          availableUsd: centsToUsd(currentBalanceCents)
        }
      );
    }

    const nextBalanceCents = currentBalanceCents - budgetCents;
    const balanceBeforeUsd = centsToUsd(currentBalanceCents);
    const balanceAfterUsd = centsToUsd(nextBalanceCents);

    // 3. خصم ذري من balance_usd وتحديث total_spent_usd
    const deductRes = await client.query(
      `UPDATE ${deps.Tables.USERS}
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
    const targetingJson = JSON.stringify({
      specificChannelIds: payload.channelId ? [String(payload.channelId).trim()] : []
    });

    if (!adText) {
      throw createHttpError(400, "INVALID_AD_TEXT", "adText is required");
    }

    if (payload.campaignId) {
      const campRes = await client.query(
        `UPDATE ${deps.Tables.CAMPAIGNS}
         SET budget_usd = COALESCE(budget_usd, 0) + $2,
             remaining_budget_usd = COALESCE(remaining_budget_usd, 0) + $2,
             status = $3,
             updated_at = $4
         WHERE id = $1 AND advertiser_id = $5
         RETURNING id, status, budget_usd, remaining_budget_usd`,
        [
          campaignId,
          amountUsd,
          deps.CAMPAIGN_STATUS.ACTIVE,
          nowMs,
          cleanUserId
        ]
      );
      if (campRes.rows.length === 0) {
        throw createHttpError(404, "CAMPAIGN_NOT_FOUND", "Campaign not found for this user");
      }
    } else {
      await client.query(
        `INSERT INTO ${deps.Tables.CAMPAIGNS} (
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
          targetingJson,
          deps.CAMPAIGN_STATUS.ACTIVE,
          nowMs
        ]
      );
    }

    // 5. تسجيل المعاملة المالية في transactions
    const transactionId = generateId("tx");
    await client.query(
      `INSERT INTO ${deps.Tables.TRANSACTIONS} (
         id, user_id, wallet_type, type, status, amount_usd, fee_usd, net_amount_usd,
         campaign_id, notes, created_at, updated_at
       ) VALUES (
         $1, $2, 'advertiser', $3, $4, $5, 0, $5,
         $6, $7, NOW(), NOW()
       )`,
      [
        transactionId,
        cleanUserId,
        deps.TRANSACTION_TYPES.CAMPAIGN_SPEND,
        deps.TRANSACTION_STATUS.COMPLETED,
        amountUsd,
        campaignId,
        `Publisher ad purchase (key=${cleanKey})`
      ]
    );

    const responsePayload = {
      ok: true,
      campaignId,
      transactionId,
      idempotencyKey: cleanKey,
      amountCents: budgetCents,
      amountUsd,
      balanceBeforeUsd,
      balanceAfterUsd,
      status: deps.CAMPAIGN_STATUS.ACTIVE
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
        payload.channelId ? String(payload.channelId).trim() : null,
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
      amountUsd,
      balanceAfterUsd
    };

    return {
      idempotentReplay: false,
      ...responsePayload
    };
  } catch (err) {
    if (txOpen) {
      await client.query("ROLLBACK").catch(() => {});
    }
    const sanitized =
      typeof deps.sanitizeDbError === "function" ? deps.sanitizeDbError(err) : err;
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

  // إرسال إشعار البوت بعد COMMIT فقط (خارج المعاملة)
  if (postCommitNotification && deps.notifyAdPurchase) {
    setImmediate(() => {
      Promise.resolve(deps.notifyAdPurchase(postCommitNotification)).catch((notifErr) => {
        console.warn("[TG Ads Notification Warning]:", notifErr?.message || notifErr);
      });
    });
  }
}

module.exports = {
  purchasePublisherAd,
  toCents,
  centsToUsd
};
