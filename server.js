import express from "express";
import cors from "cors";
import helmet from "helmet";
import { config } from "./config/envConfig.js";
import { checkNeonHealth } from "./config/neonConfig.js";
import { maintenanceMiddleware } from "./middlewares/maintenanceMiddleware.js";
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
import referralRoutes from "./routes/referralRoutes.js";
import supportRoutes from "./routes/supportRoutes.js";
import adminRoutes from "./routes/adminRoutes.js";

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

function authorizeCronRequest(req, res, next) {
  const configuredSecret = String(process.env.CRON_SECRET || "").trim();
  if (!configuredSecret) {
    return next();
  }

  const providedSecret = extractCronSecret(req);
  if (!providedSecret || providedSecret !== configuredSecret) {
    console.warn(
      `[TG-Ads Cron Auth Warning] Unauthorized cron attempt on ${req.method} ${req.originalUrl || req.url}`
    );
    return res.status(401).json({
      ok: false,
      error: "Unauthorized cron request"
    });
  }

  return next();
}

function invokeCronSyncRoute(req, res, next) {
  Promise.resolve(cronSyncHandler(req, res, next)).catch((err) => {
    console.error(
      `[TG-Ads Cron Route Error] (${req.method} ${req.originalUrl || req.url}):`,
      err?.message || err
    );
    if (res.headersSent) {
      return next(err);
    }
    return res.status(500).json({
      ok: false,
      error: "Cron synchronization failed",
      message: err?.message || "Unexpected server error during cron execution"
    });
  });
}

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

// معالجة خطأ JSON غير الصالح بشكل نظيف ومنسق
app.use((err, req, res, next) => {
  if (err instanceof SyntaxError && err.status === 400 && "body" in err) {
    return res.status(400).json({
      ok: false,
      error: "Invalid JSON payload"
    });
  }
  return next(err);
});

// فحص صحة الاتصال بقاعدة البيانات عند بدء التشغيل لتحديث حالة الصيانة تلقائياً
if (!globalForServer.__tgAdsStartupHealthChecked) {
  globalForServer.__tgAdsStartupHealthChecked = true;
  void checkNeonHealth(true).catch(() => {});
}

// اعتراض الطلبات بوضع الصيانة قبل الملفات الثابتة ومسارات التطبيق مع استثناء مسارات الإدارة
app.use(maintenanceMiddleware);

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

// مسارات البوت والـ Webhook والمزامنة الدورية
app.get("/api/bot/setup-webhook", setupWebhookHandler);
app.post("/api/bot/webhook", telegramWebhookHandler);
app.post("/webhook/telegram", telegramWebhookHandler);

app.all("/api/cron/sync", authorizeCronRequest, invokeCronSyncRoute);
app.all("/api/cron/run", authorizeCronRequest, invokeCronSyncRoute);

// مسارات التطبيق الرئيسية
app.use("/api", appRoutes);
app.use("/api", walletRoutes);
app.use("/api", channelRoutes);
app.use("/api", campaignRoutes);
app.use("/api", referralRoutes);
app.use("/api", supportRoutes);
app.use("/api", adminRoutes);

// معالجة مسارات API غير الموجودة والواجهة الثابتة والأخطاء العامة
app.use("/api", apiNotFoundHandler);
app.use(spaFallbackHandler);
app.use(globalErrorHandler);

// تهيئة مجدول الأرباح لمرة واحدة بأمان
if (!globalForServer.__tgAdsEarningsJobInitialized) {
  startReleaseEarningsJob();
  globalForServer.__tgAdsEarningsJobInitialized = true;
}

if (!config.isVercel && !globalForServer.__tgAdsHttpServerStarted) {
  globalForServer.__tgAdsHttpServerStarted = true;
  app.listen(config.port, () => {
    console.log(`TG-Ads server running securely on port ${config.port}`);
  });
}

export default app;

// روابط الملف:
// يستورد من: express وcors وhelmet و./config/envConfig.js و./config/neonConfig.js و./middlewares/maintenanceMiddleware.js و./middlewares/errorMiddleware.js و./bot/botCommands.js و./jobs/releaseEarningsJob.js وجميع ملفات routes/*.js.
// يصدّر: app الافتراضي لـ Express (لتوافقه مع Vercel وapi/dex.js)، ويشغّل الخادم محلياً عند عدم وجود بيئة Vercel.
// يرتبط بـ: جميع وحدات المشروع (config وmiddlewares وservices وbot وjobs وroutes) وملفات الواجهة في public/.
