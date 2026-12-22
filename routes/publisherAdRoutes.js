// routes/publisherAdRoutes.js
const express = require("express");
const { purchasePublisherAd } = require("../services/publisherAdPurchaseService");

const router = express.Router();

let _authMiddlewarePromise = null;
async function loadAuthMiddleware() {
  if (!_authMiddlewarePromise) {
    _authMiddlewarePromise = import("../middlewares/authMiddleware.js");
  }
  return _authMiddlewarePromise;
}

function requireTelegramAuth(req, res, next) {
  loadAuthMiddleware()
    .then((mod) => mod.telegramAuthMiddleware(req, res, next))
    .catch(next);
}

// POST /api/publisher-ads/purchase
router.post("/purchase", requireTelegramAuth, async (req, res, next) => {
  try {
    const idempotencyKey =
      req.headers["idempotency-key"] ||
      req.headers["x-idempotency-key"] ||
      req.body?.idempotencyKey;

    const result = await purchasePublisherAd({
      userId: req.uid || req.telegramUserId,
      idempotencyKey,
      payload: req.body || {}
    });

    const statusCode = result.idempotentReplay ? 200 : 201;
    return res.status(statusCode).json(result);
  } catch (err) {
    const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
    return res.status(status).json({
      ok: false,
      error: err?.message || "Failed to process publisher ad purchase",
      code: err?.code || "PURCHASE_ERROR"
    });
  }
});

module.exports = router;
