// server.js
import crypto from "crypto";
import { createRequire } from "module";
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

const require = createRequire(import.meta.url);
const publisherAdRoutes = require("./routes/publisherAdRoutes.js");

const globalForServer = globalThis;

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
      err?.message || err
    );
    if (res.headersSent) {
      return next(err);
    }
    const statusErr = new Error(err?.message || "Cron synchronization failed");
    statusErr.statusCode =
      Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600
        ? err.statusCode
        : 500;
    return next(statusErr);
  });
}

function createTgAdsApp() {
  const app = express();

  app.disable("x-powered-by");
  app.set("trust proxy", 1);

  app.use(
    helmet({
      contentSecurityPolicy: false
    })
  );

  app.use(
    cors({
      origin: true,
      credentials: true
    })
  );

  app.use(
    express.json({
      limit: config.jsonBodyLimit
    })
  );

  // تمرير أخطاء تحليل JSON إلى معالج الأخطاء الموحّد في TG Ads
  app.use((err, _req, _res, next) => {
    if (err instanceof SyntaxError && err.status === 400 && "body" in err) {
      const parseErr = new Error("Invalid JSON payload");
      parseErr.statusCode = 400;
      return next(parseErr);
    }
    return next(err);
  });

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

  // مسارات البوت والـ Webhook والمزامنة الدورية لمنصة TG Ads
  app.get("/api/bot/setup-webhook", setupWebhookHandler);
  app.post("/api/bot/webhook", telegramWebhookHandler);
  app.post("/webhook/telegram", telegramWebhookHandler);

  if (!globalForServer.__tgAdsCronRoutesRegistered) {
    globalForServer.__tgAdsCronRoutesRegistered = true;
    app.all("/api/cron/sync", authorizeCronRequest, invokeCronSyncRoute);
    app.all("/api/cron/run", authorizeCronRequest, invokeCronSyncRoute);
    app.post("/api/cron/channels-sync", authorizeCronRequest, invokeCronSyncRoute);
  }

  // مسارات التطبيق الرئيسية لمنصة TG Ads (ترتيب دقيق لتجنب التضارب)
  app.use("/api", appRoutes);
  app.use("/api", walletRoutes);
  app.use("/api", channelRoutes);
  app.use("/api", publisherAdRoutes);
  app.use("/api", campaignRoutes);
  app.use("/api/quick-ad", quickAdRoutes);
  app.use("/api/quick-ads", quickAdRoutes);
  app.use("/api", referralRoutes);
  app.use("/api", supportRoutes);
  app.use("/api", adminRoutes);

  // معالجة مسارات API غير الموجودة والواجهة الثابتة والأخطاء العامة
  app.use("/api", apiNotFoundHandler);
  app.use(spaFallbackHandler);
  app.use(globalErrorHandler);

  return app;
}

const app = globalForServer.__tgAdsExpressApp || createTgAdsApp();
if (!config.isVercel) {
  globalForServer.__tgAdsExpressApp = app;
}

// تهيئة مجدول الأرباح لمرة واحدة خارج بيئة Vercel Serverless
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

// روابط الملف:
// يستورد من: express وcors وhelmet و./config/envConfig.js و./middlewares/errorMiddleware.js و./bot/botCommands.js و./jobs/releaseEarningsJob.js وجميع ملفات routes/*.js (بما فيها routes/publisherAdRoutes.js عبر createRequire).
// يصدّر: app الافتراضي لـ Express (لتوافقه مع Vercel وapi/dex.js)، ويشغّل الخادم محلياً عند عدم وجود بيئة Vercel.
// يرتبط بـ: جميع وحدات المشروع (config وmiddlewares وservices وbot وjobs وroutes) وملفات الواجهة في public/.
