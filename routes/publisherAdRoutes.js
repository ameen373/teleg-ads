// routes/publisherAdRoutes.js
import express from "express";
import { purchasePublisherAd } from "../services/publisherAdPurchaseService.js";
import { telegramAuthMiddleware } from "../middlewares/authMiddleware.js";

const router = express.Router();

/**
 * POST /api/publisher-ads/purchase
 * يتطلب X-Telegram-Init-Data (عبر telegramAuthMiddleware) و Idempotency-Key
 */
router.post("/publisher-ads/purchase", telegramAuthMiddleware, async (req, res, next) => {
  try {
    const authenticatedUserId = String(
      req.uid || req.telegramUserId || req.tgUser?.id || ""
    ).trim();

    if (!authenticatedUserId) {
      return res.status(401).json({
        ok: false,
        code: "UNAUTHORIZED_USER",
        error: "Authenticated Telegram user identity is required"
      });
    }

    const idempotencyKey = String(
      req.header("Idempotency-Key") ||
        req.header("x-idempotency-key") ||
        req.body?.idempotencyKey ||
        ""
    ).trim();

    const sanitizedPayload = { ...(req.body || {}) };
    delete sanitizedPayload.userId;
    delete sanitizedPayload.telegramUserId;
    delete sanitizedPayload.advertiserId;

    const result = await purchasePublisherAd({
      userId: authenticatedUserId,
      idempotencyKey,
      payload: sanitizedPayload
    });

    return res.status(result.idempotentReplay ? 200 : 201).json(result);
  } catch (err) {
    if (err && Number.isInteger(err.statusCode)) {
      return res.status(err.statusCode).json({
        ok: false,
        code: err.code || "PURCHASE_ERROR",
        error: err.message,
        ...(err.requiredUsd !== undefined ? { requiredUsd: err.requiredUsd } : {}),
        ...(err.availableUsd !== undefined ? { availableUsd: err.availableUsd } : {}),
        ...(err.availableBalanceUsd !== undefined
          ? { availableBalanceUsd: err.availableBalanceUsd }
          : {}),
        ...(err.availableEarningsUsd !== undefined
          ? { availableEarningsUsd: err.availableEarningsUsd }
          : {})
      });
    }
    return next(err);
  }
});

export default router;
