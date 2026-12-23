// routes/publisherAdRoutes.js
"use strict";

const express = require("express");
const { purchasePublisherAd } = require("../services/publisherAdPurchaseService");

const router = express.Router();

let authMiddlewarePromise = null;
function getTelegramAuthMiddleware() {
  if (!authMiddlewarePromise) {
    authMiddlewarePromise = import("../middlewares/authMiddleware.js").then(
      (mod) => mod.telegramAuthMiddleware
    );
  }
  return authMiddlewarePromise;
}

function requireTelegramAuth(req, res, next) {
  getTelegramAuthMiddleware()
    .then((mw) => mw(req, res, next))
    .catch(next);
}

/**
 * POST /api/publisher-ads/purchase
 * يتطلب X-Telegram-Init-Data (عبر telegramAuthMiddleware) و Idempotency-Key
 */
router.post("/publisher-ads/purchase", requireTelegramAuth, async (req, res, next) => {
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

module.exports = router;
