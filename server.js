import express from "express";
import cors from "cors";
import helmet from "helmet";
import { config, isUserAdmin, sanitizeEnvId } from "./config/envConfig.js";
import {
  publicDir,
  applyStaticContentType,
  apiNotFoundHandler,
  spaFallbackHandler,
  globalErrorHandler,
  getMaintenanceStatus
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

function extractTelegramUserIdFromRequest(req) {
  const directCandidate =
    req.headers?.["x-telegram-user-id"] ||
    req.headers?.["x-user-id"] ||
    req.query?.user_id ||
    req.query?.telegram_id ||
    req.body?.user_id ||
    req.body?.telegram_id ||
    "";

  const sanitizedDirect = sanitizeEnvId(directCandidate);
  if (sanitizedDirect) {
    return sanitizedDirect;
  }

  const initDataRaw = String(
    req.headers?.["x-telegram-init-data"] || req.body?.initData || ""
  ).trim();
  if (initDataRaw) {
    try {
      const params = new URLSearchParams(initDataRaw);
      const userJson = params.get("user");
      if (userJson) {
        const parsedUser = JSON.parse(userJson);
        const sanitizedInitUser = sanitizeEnvId(parsedUser?.id);
        if (sanitizedInitUser) {
          return sanitizedInitUser;
        }
      }
    } catch {
      // تجاهل أخطاء تحليل initData غير الموثقة في فحص الصيانة
    }
  }

  return "";
}

function isMaintenanceBypassed(req) {
  // السماح لطلبات Cron والمصادقة الإدارية والأدمن بالمرور عند الحاجة
  const pathName = String(req.path || req.originalUrl || "").split("?")[0];
  if (pathName.startsWith("/api/cron/")) {
    return true;
  }

  const providedAdminKey = String(
    req.headers?.["x-admin-api-key"] || req.query?.admin_key || ""
  ).trim();
  if (config.adminApiKey && providedAdminKey && providedAdminKey === config.adminApiKey) {
    return true;
  }

  const userId = extractTelegramUserIdFromRequest(req);
  if (userId && isUserAdmin(userId)) {
    return true;
  }

  return false;
}

function maintenanceGuardMiddleware(req, res, next) {
  const status = getMaintenanceStatus();
  if (!status.active || isMaintenanceBypassed(req)) {
    return next();
  }

  const wantsJson =
    req.path.startsWith("/api/") ||
    req.xhr ||
    (typeof req.headers?.accept === "string" &&
      req.headers.accept.includes("application/json"));

  if (wantsJson) {
    return res.status(503).json({
      ok: false,
      error: status.message,
      message: status.message,
      maintenance: true,
      maintenanceMode: status.source
    });
  }

  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  return res.status(503).send(
    `<!doctype html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>وضع الصيانة - TG Ads</title>
  <style>
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      background: #0f172a;
      color: #f8fafc;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      padding: 24px;
      box-sizing: border-box;
    }
    .card {
      max-width: 460px;
      width: 100%;
      background: #1e293b;
      border: 1px solid rgba(148, 163, 184, 0.2);
      border-radius: 16px;
      padding: 28px;
      text-align: center;
      box-shadow: 0 20px 45px rgba(0, 0, 0, 0.35);
    }
    h1 {
      margin: 0 0 12px;
      font-size: 1.4rem;
    }
    p {
      margin: 0;
      color: #cbd5e1;
      line-height: 1.7;
      font-size: 1rem;
    }
  </style>
</head>
<body>
  <div class="card">
    <h1>التطبيق قيد الصيانة</h1>
    <p>${status.message}</p>
  </div>
</body>
</html>`
  );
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

// التحقق من تفعيل وضع الصيانة قبل خدمة المسارات والواجهة
app.use(maintenanceGuardMiddleware);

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
// يستورد من: express وcors وhelmet و./config/envConfig.js و./middlewares/errorMiddleware.js و./bot/botCommands.js و./jobs/releaseEarningsJob.js وجميع ملفات routes/*.js.
// يصدّر: app الافتراضي لـ Express (لتوافقه مع Vercel وapi/dex.js)، ويشغّل الخادم محلياً عند عدم وجود بيئة Vercel.
// يرتبط بـ: جميع وحدات المشروع (config وmiddlewares وservices وbot وjobs وroutes) وملفات الواجهة في public/.
