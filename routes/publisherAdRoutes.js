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
    const userId = req.uid || req.telegramUserId || req.tgUser?.id;
    const idempotencyKey = String(
      req.header("Idempotency-Key") ||
        req.header("x-idempotency-key") ||
        req.body?.idempotencyKey ||
        ""
    ).trim();

    const result = await purchasePublisherAd({
      userId,
      idempotencyKey,
      payload: req.body || {}
    });

    return res.status(result.idempotentReplay ? 200 : 201).json(result);
  } catch (err) {
    if (err && Number.isInteger(err.statusCode)) {
      return res.status(err.statusCode).json({
        ok: false,
        code: err.code || "PURCHASE_ERROR",
        error: err.message,
        ...(err.requiredUsd !== undefined ? { requiredUsd: err.requiredUsd } : {}),
        ...(err.availableUsd !== undefined ? { availableUsd: err.availableUsd } : {})
      });
    }
    return next(err);
  }
});

export default router;
