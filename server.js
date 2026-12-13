import express from "express";
import cors from "cors";
import helmet from "helmet";
import { config } from "./config/envConfig.js";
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
app.get("/api/cron/sync", cronSyncHandler);
app.post("/api/cron/run", cronSyncHandler);

// مسارات معاينة الإعلانات/التحويل المباشرة قبل spaFallbackHandler
app.use("/", campaignRoutes);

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
// يستورد من: express وcors وhelmet و./config/envConfig.js و./middlewares/errorMiddleware.js و./bot/botCommands.js و./jobs/releaseEarningsJob.js وجميع ملفات routes/*.js.
// يصدّر: app الافتراضي لـ Express (لتوافقه مع Vercel وapi/dex.js)، ويشغّل الخادم محلياً عند عدم وجود بيئة Vercel.
// يرتبط بـ: جميع وحدات المشروع (config وmiddlewares وservices وbot وjobs وroutes) وملفات الواجهة في public/.
