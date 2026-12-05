import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";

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
  console.error("[Server Error]:", err);
  res.status(500).json({ error: "Internal Server Error" });
}

// روابط الملف:
// يستورد من: path وfs وurl.
// يصدّر: publicDir, mimeTypesByExt, applyStaticContentType, apiNotFoundHandler, spaFallbackHandler, globalErrorHandler.
// يرتبط بـ: server.js لتقديم الملفات الثابتة، وتحديد أنواع MIME، ومعالجة المسارات غير الموجودة والأخطاء العامة.
