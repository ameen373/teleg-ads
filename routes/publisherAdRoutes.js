// routes/publisherAdRoutes.js
import express from "express";
import { purchasePublisherAd } from "../services/publisherAdPurchaseService.js";
import { telegramAuthMiddleware } from "../middlewares/authMiddleware.js";

const router = express.Router();

// POST /api/publisher-ads/purchase
router.post("/purchase", telegramAuthMiddleware, async (req, res) => {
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

export default router;
