// services/publisherAdPurchaseService.js
import crypto from "crypto";
import { withTransaction, Tables } from "../config/neonConfig.js";
import { dispatchCampaign } from "./campaignService.js";
import {
  CAMPAIGN_STATUS,
  CAMPAIGN_FORMATS,
  TRANSACTION_TYPES,
  TRANSACTION_STATUS,
  calculateBudgetReward,
  normalizeCampaignFormat,
  mapCampaignRow
} from "../models.js";

export function toCents(amount) {
  const num = Number(amount);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.round((num + Number.EPSILON) * 100);
}

export function centsToUsd(cents) {
  return Math.round(Number(cents)) / 100;
}

function createHttpError(message, statusCode = 400, code = "PURCHASE_ERROR") {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function sanitizeIdempotencyKey(rawKey) {
  const key = String(rawKey || "").trim();
  if (!key || key.length < 8 || key.length > 128) {
    throw createHttpError(
      "Idempotency-Key header is required (8-128 chars)",
      400,
      "INVALID_IDEMPOTENCY_KEY"
    );
  }
  if (!/^[a-zA-Z0-9._:-]+$/.test(key)) {
    throw createHttpError(
      "Idempotency-Key contains invalid characters",
      400,
      "INVALID_IDEMPOTENCY_KEY"
    );
  }
  return key;
}

function parsePreviewPayload(rawPreview) {
  if (rawPreview == null || rawPreview === "") return null;
  if (typeof rawPreview === "object") return rawPreview;
  if (typeof rawPreview === "string") {
    const trimmed = rawPreview.trim();
    if (!trimmed) return null;
    try {
      return JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  return null;
}

function isValidTargetUrl(value) {
  const str = String(value || "").trim();
  if (!str) return false;
  try {
    const parsed = new URL(str);
    return parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "tg:";
  } catch {
    return false;
  }
}

function collectChannelIds(payload = {}) {
  const candidates = [];
  const listSources = [
    payload.specificChannelIds,
    payload.selectedChannelIds,
    payload.channelIds
  ];

  for (const list of listSources) {
    if (Array.isArray(list)) {
      candidates.push(...list);
    }
  }

  if (payload.channelId != null) {
    candidates.push(payload.channelId);
  }

  const seen = new Set();
  const result = [];
  for (const item of candidates) {
    if (item == null) continue;
    const val = String(item).trim();
    if (!val || seen.has(val)) continue;
    seen.add(val);
    result.push(val);
  }
  return result;
}

function normalizePurchasePayload(payload = {}) {
  const adFormat = normalizeCampaignFormat(
    payload.adFormat || CAMPAIGN_FORMATS.STANDARD
  );
  const rawAdText = payload.adText ?? payload.content ?? "";
  const rawTargetUrl = payload.targetUrl ?? payload.buttonUrl ?? "";
  const scheduleType = String(
    payload.scheduleType ?? payload.schedule ?? "immediate"
  ).trim();
  const scheduledAt = payload.scheduledAt ?? payload.scheduleAt ?? null;
  const previewPayload = parsePreviewPayload(
    payload.previewPayload ?? payload.quickAdPayload ?? null
  );
  const buttonText = String(payload.buttonText || "Open").trim().slice(0, 64);

  let title = String(payload.title || "").trim().slice(0, 160);
  let adText = String(rawAdText || "").trim().slice(0, 4000);
  const targetUrl = String(rawTargetUrl || "").trim();

  const hasValidTargetUrl = isValidTargetUrl(targetUrl);
  const hasValidPreviewPayload =
    previewPayload !== null && typeof previewPayload === "object";

  if (adFormat === "quick_ad") {
    if (!title && hasValidPreviewPayload) {
      const previewTitle = String(
        previewPayload.title || previewPayload.headline || ""
      )
        .trim()
        .slice(0, 160);
      if (previewTitle) title = previewTitle;
    }

    if (!adText && hasValidPreviewPayload) {
      const previewText = String(
        previewPayload.adText ||
          previewPayload.content ||
          previewPayload.text ||
          previewPayload.description ||
          ""
      )
        .trim()
        .slice(0, 4000);
      if (previewText) adText = previewText;
    }

    if (hasValidTargetUrl || hasValidPreviewPayload) {
      if (!title) {
        if (hasValidTargetUrl) {
          try {
            const parsed = new URL(targetUrl);
            title = `Quick Ad - ${parsed.hostname}`.slice(0, 160);
          } catch {
            title = "Quick Ad".slice(0, 160);
          }
        } else {
          title = "Quick Ad".slice(0, 160);
        }
      }

      if (!adText) {
        adText = hasValidTargetUrl
          ? `Sponsored link: ${targetUrl}`.slice(0, 4000)
          : "Sponsored quick ad".slice(0, 4000);
      }
    }
  }

  const collectedChannelIds = collectChannelIds(payload);

  return {
    channelId: payload.channelId ? String(payload.channelId).trim() : null,
    specificChannelIds: collectedChannelIds,
    adFormat,
    title,
    adText,
    targetUrl,
    buttonText,
    mediaUrl: String(payload.mediaUrl || "").trim(),
    mediaType: String(payload.mediaType || "none").trim(),
    ctaKey: String(payload.ctaKey || "").trim(),
    scheduleType,
    scheduledAt,
    previewPayload,
    budgetUsd: payload.budgetUsd,
    languages: Array.isArray(payload.languages) ? payload.languages : [],
    categories: Array.isArray(payload.categories) ? payload.categories : [],
    openTargeting: Boolean(payload.openTargeting)
  };
}

function computeRequestHash(normalized = {}) {
  const canonical = JSON.stringify({
    channelId: String(normalized.channelId || "").trim(),
    adFormat: String(normalized.adFormat || CAMPAIGN_FORMATS.STANDARD).trim(),
    title: String(normalized.title || "").trim(),
    adText: String(normalized.adText || "").trim(),
    targetUrl: String(normalized.targetUrl || "").trim(),
    buttonText: String(normalized.buttonText || "Open").trim(),
    budgetCents: toCents(normalized.budgetUsd)
  });
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

async function sendPostCommitNotification(userId, result) {
  try {
    const botMod = await import("../bot/botNotifications.js").catch(() => null);
    if (botMod && typeof botMod.notifyPublisherAdPurchased === "function") {
      await botMod.notifyPublisherAdPurchased(userId, result);
    }
  } catch (err) {
    // لا نُفشل عملية الشراء بعد الـ COMMIT بسبب فشل إشعار البوت
    console.warn("[TG Ads Post-Commit Notification Warning]:", err?.message || err);
  }
}

export async function purchasePublisherAd({ userId, idempotencyKey, payload = {} }) {
  const cleanUserId = String(userId || "").trim();
  if (!cleanUserId) {
    throw createHttpError("Unauthorized user", 401, "UNAUTHORIZED");
  }

  const cleanKey = sanitizeIdempotencyKey(idempotencyKey);
  const amountCents = toCents(payload.budgetUsd);
  if (amountCents <= 0) {
    throw createHttpError(
      "Budget amount must be greater than zero",
      400,
      "INVALID_AMOUNT"
    );
  }

  const normalized = normalizePurchasePayload(payload);
  const {
    channelId,
    specificChannelIds,
    adFormat,
    title,
    adText,
    targetUrl,
    buttonText,
    mediaUrl,
    mediaType,
    ctaKey,
    scheduleType,
    scheduledAt,
    previewPayload
  } = normalized;

  if (!title || !adText) {
    throw createHttpError(
      "Ad title and text are required",
      400,
      "MISSING_AD_CONTENT"
    );
  }

  const amountUsd = centsToUsd(amountCents);
  const requestHash = computeRequestHash(normalized);

  let campaignStatus = CAMPAIGN_STATUS.ACTIVE;

  const purchaseResult = await withTransaction(async (client) => {
    // 1. فحص Idempotency أولاً قبل أي قفل أو خصم
    const existingRes = await client.query(
      `SELECT id, user_id, request_hash, response_payload, status
       FROM publisher_ad_purchases
       WHERE idempotency_key = $1
       LIMIT 1`,
      [cleanKey]
    );

    if (existingRes.rows.length > 0) {
      const existing = existingRes.rows[0];
      if (String(existing.user_id) !== cleanUserId) {
        throw createHttpError(
          "Idempotency-Key belongs to another user",
          409,
          "IDEMPOTENCY_KEY_CONFLICT"
        );
      }
      if (existing.request_hash && existing.request_hash !== requestHash) {
        throw createHttpError(
          "Idempotency-Key was already used with a different request payload",
          409,
          "IDEMPOTENCY_PAYLOAD_MISMATCH"
        );
      }
      return {
        ...(existing.response_payload || {}),
        idempotentReplay: true,
        purchaseId: existing.id
      };
    }

    // 2. التحقق من القناة المستهدفة إن أُرسلت
    if (channelId) {
      const chRes = await client.query(
        `SELECT id, owner_id, status, deleted_at
         FROM ${Tables.CHANNELS}
         WHERE CAST(id AS TEXT) = $1 OR CAST(chat_id AS TEXT) = $1
         LIMIT 1`,
        [channelId]
      );
      if (chRes.rows.length === 0) {
        throw createHttpError("Channel not found", 404, "CHANNEL_NOT_FOUND");
      }
      const ch = chRes.rows[0];
      if (ch.deleted_at || ch.status === "archived") {
        throw createHttpError("Channel is archived", 409, "CHANNEL_ARCHIVED");
      }
    }

    // 3. قفل صف المستخدم داخل المعاملة (FOR UPDATE) لمنع سباق الطلبات المتزامنة
    const userRes = await client.query(
      `SELECT telegram_user_id, balance_usd, total_spent_usd
       FROM ${Tables.USERS}
       WHERE CAST(telegram_user_id AS TEXT) = $1
       FOR UPDATE`,
      [cleanUserId]
    );

    if (userRes.rows.length === 0) {
      throw createHttpError("User not found", 404, "USER_NOT_FOUND");
    }

    const currentBalanceCents = toCents(userRes.rows[0].balance_usd);
    if (currentBalanceCents < amountCents) {
      throw createHttpError(
        "Insufficient balance for this ad purchase",
        402,
        "INSUFFICIENT_BALANCE"
      );
    }

    // 4. الخصم الذري من رصيد المعلن
    const newBalanceCents = currentBalanceCents - amountCents;
    const newBalanceUsd = centsToUsd(newBalanceCents);
    const currentSpentCents = toCents(userRes.rows[0].total_spent_usd);
    const newTotalSpentUsd = centsToUsd(currentSpentCents + amountCents);

    await client.query(
      `UPDATE ${Tables.USERS}
       SET balance_usd = $1,
           total_spent_usd = $2,
           updated_at = NOW()
       WHERE CAST(telegram_user_id AS TEXT) = $3`,
      [newBalanceUsd, newTotalSpentUsd, cleanUserId]
    );

    // 5. إنشاء الحملة/الإعلان
    const nowMs = Date.now();
    const campaignId = `cmp_${nowMs}_${crypto.randomBytes(4).toString("hex")}`;
    const transactionId = `tx_${nowMs}_${crypto.randomBytes(4).toString("hex")}`;
    const purchaseId = `pap_${nowMs}_${crypto.randomBytes(4).toString("hex")}`;

    campaignStatus =
      scheduleType === "scheduled" && scheduledAt
        ? CAMPAIGN_STATUS.SCHEDULED
        : CAMPAIGN_STATUS.ACTIVE;

    const rewardCalc = calculateBudgetReward(amountUsd, 0, false);
    const targetingObj = {
      specificChannelIds,
      languages: normalized.languages,
      categories: normalized.categories,
      openTargeting: normalized.openTargeting
    };
    const statsObj = {
      totalViews: 0,
      channelsPublished: 0,
      lastSyncAt: nowMs
    };

    const insertCampaignRes = await client.query(
      `INSERT INTO ${Tables.CAMPAIGNS} (
        id, advertiser_id, ad_format, target_url, cta_key, preview_payload,
        title, ad_text, media_url, media_type, button_text, button_url,
        budget_usd, spent_budget_usd, remaining_budget_usd, settled,
        settled_refund_usd, ended_at, budget_reward_tier_id,
        budget_reward_rate, budget_reward_percentage,
        budget_reward_amount_usd, budget_reward_status,
        budget_reward_claimed, targeting, schedule_type, scheduled_at,
        status, total_views, stats, created_at, updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6::jsonb,
        $7, $8, $9, $10, $11, $12,
        $13, 0, $13, FALSE,
        0, NULL, $14,
        $15, $16,
        $17, 'pending',
        FALSE, $18::jsonb, $19, $20,
        $21, 0, $22::jsonb, $23, $23
      )
      RETURNING *`,
      [
        campaignId,
        cleanUserId,
        adFormat,
        targetUrl,
        ctaKey,
        JSON.stringify(previewPayload),
        title,
        adText,
        mediaUrl,
        mediaType,
        buttonText,
        targetUrl,
        amountUsd,
        rewardCalc.tierId,
        rewardCalc.rewardRate,
        rewardCalc.rewardPercentage,
        rewardCalc.rewardAmountUsd,
        JSON.stringify(targetingObj),
        scheduleType,
        scheduledAt,
        campaignStatus,
        JSON.stringify(statsObj),
        nowMs
      ]
    );

    // 6. تسجيل المعاملة المالية في جدول transactions
    await client.query(
      `INSERT INTO ${Tables.TRANSACTIONS} (
        id, user_id, wallet_type, type, status,
        amount_usd, fee_usd, net_amount_usd,
        campaign_id, notes, created_at, updated_at
      ) VALUES (
        $1, $2, 'advertiser', $3, $4,
        $5, 0, $5,
        $6, $7, NOW(), NOW()
      )`,
      [
        transactionId,
        cleanUserId,
        TRANSACTION_TYPES.CAMPAIGN_SPEND,
        TRANSACTION_STATUS.COMPLETED,
        amountUsd,
        campaignId,
        `Publisher ad purchase: ${title}`.slice(0, 500)
      ]
    );

    const responsePayload = {
      ok: true,
      purchaseId,
      campaignId,
      transactionId,
      idempotencyKey: cleanKey,
      amountUsd,
      amountCents,
      balanceUsdAfter: newBalanceUsd,
      campaign: mapCampaignRow(insertCampaignRes.rows[0]),
      idempotentReplay: false
    };

    // 7. حفظ سجل Idempotency مع النتيجة داخل نفس المعاملة
    await client.query(
      `INSERT INTO publisher_ad_purchases (
        id, idempotency_key, user_id, channel_id, campaign_id, transaction_id,
        amount_cents, amount_usd, currency, status, request_hash, response_payload,
        created_at, updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6,
        $7, $8, 'USD', 'completed', $9, $10::jsonb,
        NOW(), NOW()
      )`,
      [
        purchaseId,
        cleanKey,
        cleanUserId,
        channelId,
        campaignId,
        transactionId,
        amountCents,
        amountUsd,
        requestHash,
        JSON.stringify(responsePayload)
      ]
    );

    return responsePayload;
  });

  // 8. إرسال الحملة بعد COMMIT فقط (وليس عند إعادة الطلب المكرر)
  if (!purchaseResult.idempotentReplay && campaignStatus === CAMPAIGN_STATUS.ACTIVE) {
    try {
      const dispatchResult = await dispatchCampaign(purchaseResult.campaignId);
      purchaseResult.dispatch = dispatchResult;
    } catch (err) {
      console.warn("[TG Ads Post-Commit Dispatch Warning]:", err?.message || err);
      purchaseResult.dispatch = {
        ok: false,
        error: err?.message || String(err)
      };
    }
  }

  // 9. إرسال الإشعار بعد COMMIT فقط (وليس عند إعادة الطلب المكرر)
  if (!purchaseResult.idempotentReplay) {
    await sendPostCommitNotification(cleanUserId, purchaseResult);
  }

  return purchaseResult;
}
