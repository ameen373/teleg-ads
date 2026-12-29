import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import {
  isNeonOrDbOutageError,
  triggerAutoMaintenance
} from "../services/maintenanceService.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const publicDir = path.resolve(__dirname, "..", "public");

const AUTO_MAINTENANCE_COOLDOWN_MS = 10000;
let lastAutoMaintenanceAttemptAt = 0;
let autoMaintenanceInFlight = null;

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

export function applyStaticContentType(res, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (mimeTypesByExt[ext]) {
    res.setHeader("Content-Type", mimeTypesByExt[ext]);
  }
}

export function apiNotFoundHandler(_req, res) {
  return res.status(404).json({
    error: "API route not found",
    platform: "TG Ads"
  });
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
    return res.status(404).json({
      error: "Static asset not found",
      platform: "TG Ads"
    });
  }

  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  return res.sendFile(path.join(publicDir, "index.html"));
}

function resolveStatusCode(err) {
  if (Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600) {
    return err.statusCode;
  }
  if (Number.isInteger(err?.status) && err.status >= 400 && err.status < 600) {
    return err.status;
  }
  if (err?.code === 429 || err?.code === "429") {
    return 429;
  }
  if (err?.type === "entity.parse.failed" || err instanceof SyntaxError) {
    return 400;
  }
  if (err?.type === "entity.too.large") {
    return 413;
  }
  const msg = String(err?.message || "").toLowerCase();
  if (msg.includes("timed out") || msg.includes("timeout") || err?.name === "AbortError") {
    return 504;
  }
  if (msg.includes("too many requests") || msg.includes("retry after")) {
    return 429;
  }
  return 500;
}

function sanitizePublicErrorMessage(err, statusCode) {
  if (statusCode === 503) {
    return "Service temporarily unavailable due to maintenance.";
  }
  if (statusCode === 429) {
    return "Too many requests. Please wait a moment and retry.";
  }
  if (statusCode === 504) {
    return "Request timed out while communicating with upstream services.";
  }
  if (statusCode === 413) {
    return "Request payload exceeds the allowed size limit.";
  }
  if (statusCode === 400) {
    return "Invalid request payload.";
  }
  if (statusCode < 500 && err?.message) {
    return String(err.message).replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, "[REDACTED]");
  }
  return "Internal Server Error";
}

function redactSensitiveLogs(text) {
  return String(text || "")
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, "[REDACTED_DATABASE_URL]")
    .replace(/(password|secret|token|api[_-]?key)=[^\s&'"]+/gi, "$1=[REDACTED]");
}

async function activateAutoMaintenanceSafely(err, _req, statusCode, isDbOutage) {
  const now = Date.now();
  if (autoMaintenanceInFlight) {
    return autoMaintenanceInFlight;
  }
  if (now - lastAutoMaintenanceAttemptAt < AUTO_MAINTENANCE_COOLDOWN_MS) {
    return;
  }

  lastAutoMaintenanceAttemptAt = now;
  const reasonCode = isDbOutage ? "DB_OUTAGE" : `HTTP_${statusCode}`;

  autoMaintenanceInFlight = (async () => {
    try {
      await triggerAutoMaintenance(reasonCode, err);
    } catch (maintenanceErr) {
      const safeMaintenanceMsg = redactSensitiveLogs(
        maintenanceErr?.message || maintenanceErr || "Unknown maintenance error"
      );
      console.error(
        "[TG Ads Maintenance Trigger Error]:",
        safeMaintenanceMsg
      );
    } finally {
      autoMaintenanceInFlight = null;
    }
  })();

  return autoMaintenanceInFlight;
}

export function globalErrorHandler(err, req, res, _next) {
  if (res.headersSent) {
    return;
  }

  const resolvedStatusCode = resolveStatusCode(err);
  const isDbOutage = Boolean(isNeonOrDbOutageError(err));
  const shouldTriggerMaintenance = resolvedStatusCode >= 500 || isDbOutage;
  const statusCode = shouldTriggerMaintenance ? 503 : resolvedStatusCode;

  const rawMessage = String(err?.message || err || "Unknown error");
  const safeLogMessage = redactSensitiveLogs(rawMessage);
  const safeStack =
    typeof err?.stack === "string" ? redactSensitiveLogs(err.stack) : undefined;

  console.error(
    `[TG Ads Server Error] (resolved=${resolvedStatusCode}, final=${statusCode}, dbOutage=${isDbOutage}):`,
    safeLogMessage,
    safeStack ? `\n${safeStack}` : ""
  );

  if (shouldTriggerMaintenance) {
    void activateAutoMaintenanceSafely(err, req, resolvedStatusCode, isDbOutage);
  }

  const retryAfterSec = Number(err?.retryAfter);
  if (statusCode === 429 && Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
    res.setHeader("Retry-After", String(Math.ceil(retryAfterSec)));
  }

  const message = sanitizePublicErrorMessage(err, statusCode);
  const payload = {
    error: message,
    maintenance: statusCode === 503,
    platform: "TG Ads"
  };

  if (statusCode === 429 && Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
    payload.retryAfterSeconds = Math.ceil(retryAfterSec);
  }

  res.status(statusCode).json(payload);
}
