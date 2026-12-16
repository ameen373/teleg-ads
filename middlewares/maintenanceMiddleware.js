import { getMaintenanceState } from "../services/maintenanceService.js";

function isAdminExemptPath(reqPath) {
  return reqPath === "/api/admin" || reqPath.startsWith("/api/admin/");
}

function isApiOrJsonRequest(req) {
  return (
    req.path.startsWith("/api/") ||
    req.path === "/api" ||
    String(req.headers?.accept || "").includes("application/json")
  );
}

export function maintenanceMiddleware(req, res, next) {
  if (isAdminExemptPath(req.path)) {
    return next();
  }

  const state = getMaintenanceState();
  if (!state.active) {
    return next();
  }

  const retryAfter = state.retryAfter || 15;
  res.setHeader("Retry-After", String(retryAfter));

  if (isApiOrJsonRequest(req)) {
    return res.status(503).json({
      success: false,
      code: "MAINTENANCE_MODE",
      message: "Service is temporarily unavailable due to maintenance.",
      reason: state.reason,
      retryAfter
    });
  }

  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  return res.status(503).send(
    `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Maintenance Mode - TG-Ads</title>
</head>
<body>
  <main>
    <h1>Service Under Maintenance</h1>
    <p>We are temporarily performing maintenance. Please try again shortly.</p>
  </main>
</body>
</html>`
  );
}
