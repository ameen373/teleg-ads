// api/dex.js
import app from "../server.js";

const globalState = globalThis.__tgAdsServerlessState || {
  activeRequests: 0,
  lastColdStartAt: Date.now()
};
globalThis.__tgAdsServerlessState = globalState;

function isCronRequest(req) {
  const rawUrl = String(req?.url || req?.originalUrl || "");
  return rawUrl.startsWith("/api/cron/sync") || rawUrl.startsWith("/api/cron/run");
}

function attachRequestGuardHeaders(req, res) {
  if (res.headersSent) return;
  res.setHeader("X-Platform", "TG Ads");
  res.setHeader("X-Runtime-Mode", "vercel-hobby-serverless");
  if (isCronRequest(req)) {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  }
}

export default async function handler(req, res) {
  globalState.activeRequests += 1;
  attachRequestGuardHeaders(req, res);

  try {
    return await new Promise((resolve, reject) => {
      let settled = false;

      const finish = (err) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve();
      };

      res.once("finish", () => finish());
      res.once("close", () => finish());
      res.once("error", (err) => finish(err));

      Promise.resolve(app(req, res)).catch(finish);
    });
  } catch (err) {
    if (!res.headersSent) {
      const statusCode =
        Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600
          ? err.statusCode
          : 500;
      const safeMessage =
        statusCode < 500 && err?.message
          ? String(err.message).replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, "[REDACTED]")
          : "Internal Server Error";
      console.error("[TG Ads Vercel Serverless Error]:", err?.message || err);
      res.status(statusCode).json({
        error: safeMessage,
        platform: "TG Ads"
      });
    }
  } finally {
    globalState.activeRequests = Math.max(0, globalState.activeRequests - 1);
  }
}
