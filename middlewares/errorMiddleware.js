import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import {
  BOT_TOKEN,
  OWNER_ID,
  ADMIN_IDS,
  MAINTENANCE_MODE,
  MAINTENANCE_MESSAGE
} from "../config/envConfig.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const publicDir = path.resolve(__dirname, "..", "public");

export const mimeTypesByExt = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska"
};

// تتبع حالة الصيانة والأخطاء الحرجة لمنع تكرار الإشعارات والرسائل المزعجة
let runtimeMaintenanceActive = false;
let runtimeMaintenanceReason = "";
const adminAlertCooldownMap = new Map();
const ADMIN_ALERT_COOLDOWN_MS = 5 * 60 * 1000;

const DB_AND_SERVER_CRITICAL_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "57P01",
  "57P02",
  "57P03",
  "53300",
  "08000",
  "08003",
  "08006"
]);

export function setRuntimeMaintenance(active, reason = "") {
  runtimeMaintenanceActive = Boolean(active);
  runtimeMaintenanceReason = active ? String(reason || "critical_failure") : "";
}

export function clearRuntimeMaintenance() {
  runtimeMaintenanceActive = false;
  runtimeMaintenanceReason = "";
}

export function getMaintenanceStatus(err = null) {
  const manualActive = Boolean(MAINTENANCE_MODE);
  const criticalError = err ? isCriticalInfrastructureError(err) : false;
  const active = manualActive || runtimeMaintenanceActive || criticalError;
  const source = manualActive
    ? "manual"
    : runtimeMaintenanceActive || criticalError
      ? "automatic"
      : "none";

  return {
    active,
    manual: manualActive,
    automatic: runtimeMaintenanceActive || criticalError,
    source,
    reason:
      (manualActive && "MAINTENANCE_MODE") ||
      runtimeMaintenanceReason ||
      (criticalError ? err?.code || err?.name || "critical_error" : ""),
    message: MAINTENANCE_MESSAGE
  };
}

export function isCriticalInfrastructureError(err) {
  if (!err || typeof err !== "object") return false;

  const code = String(err.code || err.errno || "").toUpperCase();
  if (DB_AND_SERVER_CRITICAL_CODES.has(code)) {
    return true;
  }

  const statusCode = Number(err.statusCode || err.status || 0);
  if (statusCode === 503 || statusCode === 502 || statusCode === 504) {
    return true;
  }

  const combinedText = `${err.name || ""} ${err.message || ""}`.toLowerCase();
  return (
    combinedText.includes("connection terminated") ||
    combinedText.includes("connect etimedout") ||
    combinedText.includes("connection refused") ||
    combinedText.includes("remaining connection slots") ||
    combinedText.includes("too many clients") ||
    combinedText.includes("database is not available") ||
    combinedText.includes("server selection timeout") ||
    combinedText.includes("pool is closed") ||
    combinedText.includes("out of memory") ||
    combinedText.includes("heap out of memory")
  );
}

async function notifyAdminsOnce(alertKey, text) {
  if (!BOT_TOKEN || typeof fetch !== "function") return;

  const recipients = Array.from(
    new Set([OWNER_ID, ...Array.from(ADMIN_IDS || [])].filter(Boolean))
  );
  if (recipients.length === 0) return;

  const now = Date.now();
  const lastSentAt = adminAlertCooldownMap.get(alertKey) || 0;
  if (now - lastSentAt < ADMIN_ALERT_COOLDOWN_MS) {
    return;
  }
  adminAlertCooldownMap.set(alertKey, now);

  await Promise.allSettled(
    recipients.map((chatId) =>
      fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text
        })
      })
    )
  );
}

export function applyStaticContentType(res, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (mimeTypesByExt[ext]) {
    res.setHeader("Content-Type", mimeTypesByExt[ext]);
  }
}

export function apiNotFoundHandler(_req, res) {
  return res.status(404).json({ error: "API route not found" });
}

export function spaFallbackHandler(req, res, next) {
  if (req.method !== "GET" || req.path.startsWith("/webhook/")) {
    return next();
  }

  const hasFileExt = Boolean(path.extname(req.path));
  if (hasFileExt) {
    const candidatePath = path.resolve(publicDir, req.path.replace(/^\/+/, ""));
    if (
      candidatePath.startsWith(publicDir) &&
      fs.existsSync(candidatePath) &&
      fs.statSync(candidatePath).isFile()
    ) {
      applyStaticContentType(res, candidatePath);
      return res.sendFile(candidatePath);
    }
    return res.status(404).json({ error: "Static asset not found" });
  }

  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  return res.sendFile(path.join(publicDir, "index.html"));
}

export function globalErrorHandler(err, _req, res, _next) {
  console.error("[TG-Ads Server Error]:", err?.message || err);

  const maintenance = getMaintenanceStatus(err);
  if (maintenance.active) {
    if (maintenance.automatic) {
      setRuntimeMaintenance(true, maintenance.reason || "critical_failure");
      void notifyAdminsOnce(
        `auto-maintenance:${maintenance.reason || "critical_failure"}`,
        `⚠️ تم تفعيل وضع الصيانة التلقائي في TG Ads بسبب عطل حرج:\nالسبب: ${maintenance.reason || "خطأ غير متوقع"}\nالرسالة: ${err?.message || "تعذر إتمام الطلب"}`
      );
    }

    return res.status(503).json({
      error: maintenance.message,
      message: maintenance.message,
      maintenance: true,
      maintenanceMode: maintenance.source
    });
  }

  const statusCode =
    Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600
      ? err.statusCode
      : 500;
  const message =
    statusCode < 500 && err?.message ? err.message : "Internal Server Error";
  res.status(statusCode).json({ error: message });
}
