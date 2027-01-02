// routes/appRoutes.js
import path from "path";
import express from "express";
import {
  CONFIG,
  WALLET_CONSTANTS,
  USER_ROLES,
  SUPPORTED_LANGUAGES,
  CHANNEL_CATEGORIES,
  mapUserRow
} from "../models.js";
import {
  BOT_TOKEN,
  BOT_USERNAME,
  config,
  isUserAdmin
} from "../config/envConfig.js";
import { query, withTransaction, Tables } from "../config/neonConfig.js";
import { mimeTypesByExt } from "../middlewares/errorMiddleware.js";
import { telegramAuthMiddleware } from "../middlewares/authMiddleware.js";
import { ensureUserDoc, releaseMatureEarningsForUser } from "../services/walletService.js";
import { upsertTelegramUser } from "../services/userStoreService.js";
import { buildReferralInvitePayload } from "../services/referralService.js";
import { triggerPassiveMonitoringIfDue } from "../jobs/releaseEarningsJob.js";

const router = express.Router();

const TELEGRAM_FILE_TIMEOUT_MS = 8000;
const RELEASE_EARNINGS_THROTTLE_MS = 60 * 1000;
const lastEarningsReleaseAt = new Map();

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

function shouldReleaseEarningsForUser(uid, nowMs = Date.now()) {
  const cleanUid = String(uid || "").trim();
  if (!cleanUid) return false;
  const lastAt = Number(lastEarningsReleaseAt.get(cleanUid) || 0);
  if (nowMs - lastAt < RELEASE_EARNINGS_THROTTLE_MS) {
    return false;
  }
  lastEarningsReleaseAt.set(cleanUid, nowMs);
  if (lastEarningsReleaseAt.size > 2000) {
    const oldestKey = lastEarningsReleaseAt.keys().next().value;
    if (oldestKey) lastEarningsReleaseAt.delete(oldestKey);
  }
  return true;
}

router.use((_req, res, next) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.setHeader("Surrogate-Control", "no-store");
  next();
});

router.get(
  "/telegram/file",
  asyncHandler(async (req, res) => {
    const rawPath = String(req.query.path || "").trim();
    if (
      !BOT_TOKEN ||
      !rawPath ||
      rawPath.includes("..") ||
      rawPath.includes("\\") ||
      rawPath.startsWith("http") ||
      rawPath.startsWith("/")
    ) {
      return res.status(400).json({ error: "Invalid file path", platform: "TG Ads" });
    }
    const tgFileUrl = `https://api.telegram.org/file/bot${BOT_TOKEN}/${rawPath}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TELEGRAM_FILE_TIMEOUT_MS);

    let tgRes;
    try {
      tgRes = await fetch(tgFileUrl, { signal: controller.signal });
    } catch (err) {
      const timeoutErr = new Error("Telegram file request timed out");
      timeoutErr.statusCode = 504;
      timeoutErr.name = err?.name === "AbortError" ? "AbortError" : err?.name || "Error";
      throw timeoutErr;
    } finally {
      clearTimeout(timer);
    }

    if (tgRes.status === 429) {
      const retryAfter = Number(tgRes.headers.get("retry-after") || 5);
      const safeRetry = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.ceil(retryAfter) : 5;
      res.setHeader("Retry-After", String(safeRetry));
      return res.status(429).json({
        ok: false,
        code: "RATE_LIMITED",
        retry_after: safeRetry,
        retryAfter: safeRetry,
        error: "Rate limited by Telegram",
        platform: "TG Ads"
      });
    }

    if (!tgRes.ok) {
      return res.status(404).json({ error: "File not found", platform: "TG Ads" });
    }
    const extContentType = mimeTypesByExt[path.extname(rawPath).toLowerCase()];
    const headerContentType = tgRes.headers.get("content-type");
    const contentType =
      headerContentType && headerContentType !== "application/octet-stream"
        ? headerContentType
        : extContentType || "application/octet-stream";
    const arrayBuffer = await tgRes.arrayBuffer();
    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", "public, max-age=300, stale-while-revalidate=600");
    return res.send(Buffer.from(arrayBuffer));
  })
);

router.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "TG Ads",
    platformName: "TG Ads",
    botUsername: BOT_USERNAME,
    timestamp: new Date().toISOString(),
    config: {
      depositAddress: config.depositAddress,
      depositNetwork: WALLET_CONSTANTS.DEPOSIT_NETWORK,
      withdrawalNetwork: WALLET_CONSTANTS.WITHDRAWAL_NETWORK,
      minDepositUsd: config.minDepositUsd,
      minWithdrawalUsd: config.minWithdrawalUsd,
      withdrawalFeeUsd: config.withdrawalFeeUsd,
      earningsHoldHours: config.earningsHoldHours,
      referralCommissionRate: config.referralCommissionRate
    }
  });
});

router.get("/meta", (_req, res) => {
  res.json({
    platformName: "TG Ads",
    botUsername: BOT_USERNAME,
    botLink: `https://t.me/${BOT_USERNAME}`,
    minPrice: CONFIG.MIN_CPM_PRICE,
    maxPrice: CONFIG.MAX_CPM_PRICE,
    priceMin: CONFIG.MIN_CPM_PRICE,
    priceMax: CONFIG.MAX_CPM_PRICE,
    autoApproveSubscribers: CONFIG.AUTO_APPROVE_SUBSCRIBERS,
    autoApproveSubscribersThreshold: CONFIG.AUTO_APPROVE_SUBSCRIBERS,
    openTargetingMinBudget: CONFIG.OPEN_TARGETING_MIN_BUDGET,
    openTargetingThreshold: CONFIG.OPEN_TARGETING_MIN_BUDGET,
    languages: SUPPORTED_LANGUAGES,
    categories: CHANNEL_CATEGORIES
  });
});

// مزامنة تسجيل الدخول السريعة في TG Ads دون تعطيل الواجهة بمزامنة ثقيلة
router.post(
  "/auth/sync",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    triggerPassiveMonitoringIfDue({ force: false }).catch(() => {});
    await upsertTelegramUser(req.tgUser);
    const fullName =
      [req.tgUser.first_name, req.tgUser.last_name].filter(Boolean).join(" ").trim() ||
      req.tgUser.username ||
      "User";

    await ensureUserDoc(req.uid, {
      telegram_user_id: req.uid,
      name: fullName,
      username: req.tgUser.username || "",
      firstName: req.tgUser.first_name || "",
      referredBy: req.body?.referredBy || req.query?.ref
    });

    if (shouldReleaseEarningsForUser(req.uid)) {
      releaseMatureEarningsForUser(req.uid).catch((err) => {
        console.warn("[TG Ads auth/sync releaseMatureEarnings warning]:", err?.message || err);
      });
    }

    const lang = req.body?.lang || req.tgUser.language_code || "ar";
    const invite = buildReferralInvitePayload(req.uid, lang);
    const ownerFlag = Boolean(req.isAdmin && isUserAdmin(req.uid));

    res.json({
      success: true,
      platformName: "TG Ads",
      role: ownerFlag ? USER_ROLES.ADMIN : USER_ROLES.USER,
      isOwner: ownerFlag,
      isAdmin: ownerFlag,
      ownerOnly: ownerFlag,
      officialChannel: process.env.OFFICIAL_CHANNEL_URL || "https://t.me/tg_ads",
      botUsername: BOT_USERNAME,
      referral: invite
    });
  })
);

// تهيئة بيانات المستخدم الأولية في TG Ads بسرعة
router.post(
  "/users/init",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    triggerPassiveMonitoringIfDue({ force: false }).catch(() => {});
    const fullName =
      req.body?.name ||
      [req.tgUser.first_name, req.tgUser.last_name].filter(Boolean).join(" ").trim() ||
      req.tgUser.username ||
      "User";

    const user = await ensureUserDoc(req.uid, {
      telegram_user_id: req.uid,
      email: req.body?.email,
      name: fullName,
      username: req.tgUser.username || "",
      firstName: req.tgUser.first_name || "",
      referredBy: req.body?.referredBy || req.body?.startParam
    });

    if (shouldReleaseEarningsForUser(req.uid)) {
      releaseMatureEarningsForUser(req.uid).catch((err) => {
        console.warn("[TG Ads users/init releaseMatureEarnings warning]:", err?.message || err);
      });
    }

    const userData = user || {};
    const ownerFlag = Boolean(req.isAdmin && isUserAdmin(req.uid));
    const safeUser = {
      ...userData,
      telegram_user_id: req.uid,
      role: ownerFlag ? USER_ROLES.ADMIN : USER_ROLES.USER,
      isAdmin: ownerFlag
    };
    const lang = req.body?.lang || req.tgUser.language_code || "ar";
    const invite = buildReferralInvitePayload(safeUser.referralCode || req.uid, lang);

    return res.json({
      platformName: "TG Ads",
      user: safeUser,
      role: safeUser.role,
      isOwner: ownerFlag,
      isAdmin: ownerFlag,
      ownerOnly: ownerFlag,
      referral: invite
    });
  })
);

router.post(
  "/user/favorites",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const channelId = String(req.body?.channelId || "").trim();
    if (!channelId) {
      return res.status(400).json({ error: "channelId required", platform: "TG Ads" });
    }

    const nextFavs = await withTransaction(async (client) => {
      const uRes = await query(
        `SELECT telegram_user_id, favorite_channels FROM ${Tables.USERS} WHERE telegram_user_id = $1 FOR UPDATE`,
        [req.uid],
        client
      );
      if (uRes.rows.length === 0) {
        const err = new Error("User not found");
        err.statusCode = 404;
        throw err;
      }

      const user = mapUserRow(uRes.rows[0]);
      const currentFavs = Array.isArray(user.favoriteChannels)
        ? user.favoriteChannels.map((id) => String(id))
        : [];
      const exists = currentFavs.includes(channelId);
      const updatedFavs = exists
        ? currentFavs.filter((id) => id !== channelId)
        : [...currentFavs, channelId];

      await query(
        `UPDATE ${Tables.USERS}
         SET favorite_channels = $2::jsonb,
             updated_at = NOW()
         WHERE telegram_user_id = $1`,
        [req.uid, JSON.stringify(updatedFavs)],
        client
      );
      return updatedFavs;
    });

    return res.json({ platformName: "TG Ads", favoriteChannels: nextFavs });
  })
);

export default router;
