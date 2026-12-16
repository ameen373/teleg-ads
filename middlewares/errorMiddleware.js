import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import {
  getMaintenanceState,
  reportCriticalFailure
} from "../services/maintenanceService.js";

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

function isNetworkOrDbError(err) {
  const code = String(err?.code || "").toUpperCase();
  if (
    code === "ECONNREFUSED" ||
    code === "ETIMEDOUT" ||
    code === "ENOTFOUND" ||
    code === "ECONNRESET" ||
    code === "EPIPE" ||
    code === "57P01" ||
    code === "57P02" ||
    code === "57P03" ||
    code === "08000" ||
    code === "08003" ||
    code === "08006"
  ) {
    return true;
  }
  const msg = String(err?.message || "").toLowerCase();
  return (
    msg.includes("database") ||
    msg.includes("postgres") ||
    msg.includes("neon") ||
    msg.includes("econnrefused") ||
    msg.includes("etimedout") ||
    msg.includes("network")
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

export function globalErrorHandler(err, req, res, _next) {
  console.error("[TG-Ads Server Error]:", err?.message || err);

  const rawStatusCode =
    Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600
      ? err.statusCode
      : 500;

  if (rawStatusCode >= 500 || isNetworkOrDbError(err)) {
    const reason = isNetworkOrDbError(err) ? "db_connection_failed" : "critical_server_error";
    reportCriticalFailure(reason, err);
  }

  const maintenanceState = getMaintenanceState();
  const isOutageOrMaintenance =
    maintenanceState.active || rawStatusCode === 503 || isNetworkOrDbError(err);

  const isApiRequest =
    Boolean(req?.path?.startsWith("/api/")) ||
    String(req?.headers?.accept || "").includes("application/json");

  if (isOutageOrMaintenance && isApiRequest) {
    const retryAfter = maintenanceState.retryAfter || 15;
    res.setHeader("Retry-After", String(retryAfter));
    return res.status(503).json({
      success: false,
      code: "MAINTENANCE_MODE",
      message: "Service is temporarily unavailable due to maintenance.",
      reason: maintenanceState.reason || "critical_server_error",
      retryAfter
    });
  }

  const message =
    rawStatusCode < 500 && err?.message ? err.message : "Internal Server Error";
  res.status(rawStatusCode).json({ error: message });
}
