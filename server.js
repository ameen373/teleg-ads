// server.js
import crypto from "crypto";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import { config, CRON_SECRET } from "./config/envConfig.js";
import {
  publicDir,
  applyStaticContentType,
  apiNotFoundHandler,
  spaFallbackHandler,
  globalErrorHandler
} from "./middlewares/errorMiddleware.js";
import { maintenanceMiddleware } from "./middlewares/maintenanceMiddleware.js";
import {
  setupWebhookHandler,
  telegramWebhookHandler
} from "./bot/botCommands.js";
import {
  cronSyncHandler,
  startReleaseEarningsJob
} from "./jobs/releaseEarningsJob.js";
import appRoutes from "./routes/appRoutes.js";
import walletRoutes from "./routes/walletRoutes.js";
import channelRoutes from "./routes/channelRoutes.js";
import campaignRoutes from "./routes/campaignRoutes.js";
import quickAdRoutes from "./routes/quickAdRoutes.js";
import referralRoutes from "./routes/referralRoutes.js";
import supportRoutes from "./routes/supportRoutes.js";
import adminRoutes from "./routes/adminRoutes.js";

const globalForServer = globalThis;
const ADMIN_RATE_LIMIT_WINDOW_MS = 60_000;
const ADMIN_RATE_LIMIT_MAX_REQUESTS = 60;
const adminRateLimitBuckets =
  globalForServer.__tgAdsAdminRateLimitBuckets || new Map();
globalForServer.__tgAdsAdminRateLimitBuckets = adminRateLimitBuckets;

function redactErrorText(input) {
  const raw =
    typeof input === "string"
      ? input
      : input?.message || input?.description || String(input || "");
  return raw
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, "[REDACTED_DATABASE_URL]")
    .replace(/(bot\d+:)[A-Za-z0-9_-]+/gi, "$1[REDACTED_BOT_TOKEN]")
    .replace(/(password|secret|token|api[_-]?key)=[^\s&'"]+/gi, "$1=[REDACTED]");
}

function isIgnorableDeleteMessageError(err) {
  const text = [
    err?.message,
    err?.description,
    err?.cause?.message,
    err?.response?.description
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  if (!text) return false;

  const isIgnorableReason =
    text.includes("message to delete not found") ||
    text.includes("message_id_invalid") ||
    text.includes("message can't be deleted");

  if (!isIgnorableReason) return false;

  return (
    text.includes("deletemessage") ||
    text.includes("delete message") ||
    text.includes("message to delete not found") ||
    text.includes("message_id_invalid") ||
    text.includes("message can't be deleted")
  );
}

if (!globalForServer.__tgAdsProcessGuardsRegistered) {
  globalForServer.__tgAdsProcessGuardsRegistered = true;

  process.on("unhandledRejection", (reason) => {
    if (isIgnorableDeleteMessageError(reason)) {
      console.warn(
        "[TG Ads Process Guard] Ignored deleteMessage rejection:",
        redactErrorText(reason)
      );
      return;
    }
    console.error(
      "[TG Ads Unhandled Rejection]:",
      redactErrorText(reason)
    );
  });

  process.on("uncaughtException", (err) => {
    if (isIgnorableDeleteMessageError(err)) {
      console.warn(
        "[TG Ads Process Guard] Ignored deleteMessage exception:",
        redactErrorText(err)
      );
      return;
    }
    console.error(
      "[TG Ads Uncaught Exception]:",
      redactErrorText(err)
    );
  });
}

function parseAllowedOrigins() {
  const raw = String(process.env.ALLOWED_ORIGINS || "").trim();
  if (!raw) return [];
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function buildCorsOptions() {
  const allowedOrigins = parseAllowedOrigins();
  const isProd = process.env.NODE_ENV === "production" || Boolean(config.isVercel);

  if (allowedOrigins.length === 0) {
    return {
      origin: isProd ? false : true,
      credentials: true
    };
  }

  const allowSet = new Set(allowedOrigins);
  return {
    origin(origin, callback) {
      if (!origin || allowSet.has(origin)) {
        return callback(null, true);
      }
      return callback(null, false);
    },
    credentials: true
  };
}

function adminRateLimitMiddleware(req, res, next) {
  // ملاحظة: Rate Limit خفيف في الذاكرة مناسب لـ Vercel Serverless؛ يُفضّل Redis/Upstash للتوزيع عبر عدة مثيلات.
  const now = Date.now();
  const clientIp = String(req.ip || req.socket?.remoteAddress || "unknown").trim();
  const bucketKey = `${clientIp}`;

  let bucket = adminRateLimitBuckets.get(bucketKey);
  if (!bucket || now - bucket.windowStart >= ADMIN_RATE_LIMIT_WINDOW_MS) {
    bucket = { count: 0, windowStart: now };
  }

  bucket.count += 1;
  adminRateLimitBuckets.set(bucketKey, bucket);

  if (adminRateLimitBuckets.size > 5000) {
    for (const [key, entry] of adminRateLimitBuckets.entries()) {
      if (now - entry.windowStart >= ADMIN_RATE_LIMIT_WINDOW_MS) {
        adminRateLimitBuckets.delete(key);
      }
    }
  }

  const remaining = Math.max(0, ADMIN_RATE_LIMIT_MAX_REQUESTS - bucket.count);
  res.setHeader("X-RateLimit-Limit", String(ADMIN_RATE_LIMIT_MAX_REQUESTS));
  res.setHeader("X-RateLimit-Remaining", String(remaining));

  if (bucket.count > ADMIN_RATE_LIMIT_MAX_REQUESTS) {
    const retryAfterSec = Math.max(
      1,
      Math.ceil((ADMIN_RATE_LIMIT_WINDOW_MS - (now - bucket.windowStart)) / 1000)
    );
    res.setHeader("Retry-After", String(retryAfterSec));
    return res.status(429).json({
      ok: false,
      error: "Too many admin requests"
    });
  }

  return next();
}

function extractCronSecret(req) {
  const bearerHeader = req.headers?.authorization;
  const bearerSecret =
    typeof bearerHeader === "string"
      ? bearerHeader.replace(/^Bearer\s+/i, "").trim()
      : "";
  const headerSecret = String(req.headers?.["x-cron-secret"] || "").trim();
  const querySecret = String(req.query?.secret || "").trim();
  return headerSecret || bearerSecret || querySecret || "";
}

function timingSafeEqualString(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length === 0 || bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function authorizeCronRequest(req, res, next) {
  const configuredSecret = String(CRON_SECRET || process.env.CRON_SECRET || "").trim();
  if (!configuredSecret) {
    if (config.isVercel) {
      console.warn(
        `[TG Ads Cron Auth Warning] CRON_SECRET is not configured on Vercel for ${req.method} ${req.originalUrl || req.url}`
      );
      return res.status(503).json({
        ok: false,
        platform: "TG Ads",
        error: "CRON_SECRET is not configured"
      });
    }
    return next();
  }

  const providedSecret = extractCronSecret(req);
  if (!timingSafeEqualString(providedSecret, configuredSecret)) {
    console.warn(
      `[TG Ads Cron Auth Warning] Unauthorized cron attempt on ${req.method} ${req.originalUrl || req.url}`
    );
    return res.status(401).json({
      ok: false,
      platform: "TG Ads",
      error: "Unauthorized cron request"
    });
  }

  return next();
}

function invokeCronSyncRoute(req, res, next) {
  Promise.resolve(cronSyncHandler(req, res, next)).catch((err) => {
    console.error(
      `[TG Ads Cron Route Error] (${req.method} ${req.originalUrl || req.url}):`,
      redactErrorText(err)
    );
    if (res.headersSent) {
      return next(err);
    }
    const statusErr = new Error("Cron synchronization failed");
    statusErr.statusCode =
      Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600
        ? err.statusCode
        : 500;
    return next(statusErr);
  });
}

function isMaintenanceExemptRequest(req) {
  const rawPath = String(req.originalUrl || req.url || "").split("?")[0];
  const normalizedPath =
    rawPath.length > 1 && rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;

  return (
    normalizedPath === "/health" ||
    normalizedPath === "/api/health" ||
    normalizedPath === "/api/admin/health" ||
    normalizedPath.startsWith("/api/admin/health/") ||
    normalizedPath === "/api/admin/maintenance" ||
    normalizedPath.startsWith("/api/admin/maintenance/")
  );
}

function createTgAdsApp() {
  const app = express();

  app.disable("x-powered-by");
  app.set("trust proxy", 1);

  // 1. رؤوس الأمان و CORS
  app.use(
    helmet({
      contentSecurityPolicy: false
    })
  );

  app.use(cors(buildCorsOptions()));

  // 2. تحليل JSON ومعالجة أخطاء الصياغة
  app.use(
    express.json({
      limit: config.jsonBodyLimit
    })
  );

  app.use((err, _req, _res, next) => {
    if (err instanceof SyntaxError && err.status === 400 && "body" in err) {
      const parseErr = new Error("Invalid JSON payload");
      parseErr.statusCode = 400;
      return next(parseErr);
    }
    return next(err);
  });

  // 3. فحص وضع الصيانة مع استثناء /api/health و /api/admin/health و /api/admin/maintenance
  app.use((req, res, next) => {
    if (isMaintenanceExemptRequest(req)) {
      return next();
    }
    return maintenanceMiddleware(req, res, (err) => {
      if (!err) {
        return next();
      }
      console.error(
        `[TG Ads Maintenance Middleware Error] (${req.method} ${req.originalUrl || req.url}):`,
        redactErrorText(err)
      );
      if (res.headersSent) {
        return next(err);
      }
      const statusErr = new Error("Service temporarily unavailable");
      statusErr.statusCode =
        Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600
          ? err.statusCode
          : 503;
      return next(statusErr);
    });
  });

  // 4. الملفات الثابتة و Webhook و Cron
  app.use(
    express.static(publicDir, {
      etag: true,
      setHeaders: (res, filePath) => {
        applyStaticContentType(res, filePath);
        if (filePath.endsWith("index.html") || filePath.endsWith("admin.js")) {
          res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
        } else {
          res.setHeader("Cache-Control", "public, max-age=3600");
        }
      }
    })
  );

  app.get("/api/bot/setup-webhook", setupWebhookHandler);
  app.post("/api/bot/webhook", telegramWebhookHandler);
  app.post("/webhook/telegram", telegramWebhookHandler);

  if (!globalForServer.__tgAdsCronRoutesRegistered) {
    globalForServer.__tgAdsCronRoutesRegistered = true;
    app.all("/api/cron/sync", authorizeCronRequest, invokeCronSyncRoute);
    app.all("/api/cron/run", authorizeCronRequest, invokeCronSyncRoute);
    app.post("/api/cron/channels-sync", authorizeCronRequest, invokeCronSyncRoute);
  }

  // 5. مسارات التطبيق والإدارة
  app.use("/api", appRoutes);
  app.use("/api", walletRoutes);
  app.use("/api", channelRoutes);
  app.use("/api", campaignRoutes);
  app.use("/api/quick-ad", quickAdRoutes);
  app.use("/api/quick-ads", quickAdRoutes);
  app.use("/api", referralRoutes);
  app.use("/api", supportRoutes);
  app.use("/api/admin", adminRateLimitMiddleware);
  app.use("/api", adminRoutes);

  // 6. معالجة 404 و SPA والأخطاء العامة
  app.use("/api", apiNotFoundHandler);
  app.use(spaFallbackHandler);
  app.use(globalErrorHandler);

  return app;
}

const app = globalForServer.__tgAdsExpressApp || createTgAdsApp();
if (!config.isVercel) {
  globalForServer.__tgAdsExpressApp = app;
}

if (!config.isVercel && !globalForServer.__tgAdsEarningsJobInitialized) {
  globalForServer.__tgAdsEarningsJobInitialized = true;
  startReleaseEarningsJob();
}

if (!config.isVercel && !globalForServer.__tgAdsHttpServerStarted) {
  globalForServer.__tgAdsHttpServerStarted = true;
  app.listen(config.port, () => {
    console.log(`TG Ads server running securely on port ${config.port}`);
  });
}

export default app;
