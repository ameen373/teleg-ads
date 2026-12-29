import { getMaintenanceState } from '../services/maintenanceService.js';

const ALLOWLIST_PREFIXES = [
  '/api/admin/maintenance',
  '/health',
  '/api/health',
  '/css/maintenance.css',
  '/js/modules/maintenance.js'
];

export async function maintenanceMiddleware(req, res, next) {
  const path = req.path || req.originalUrl || '';
  if (ALLOWLIST_PREFIXES.some((prefix) => path.startsWith(prefix))) {
    return next();
  }

  const state = await getMaintenanceState();
  if (!state.active) {
    return next();
  }

  res.setHeader('Retry-After', '60');

  if (path.startsWith('/api/') || req.xhr || req.headers.accept?.includes('application/json')) {
    return res.status(503).json({
      ok: false,
      maintenance: true,
      mode: state.envManual || state.manualEnabled ? 'manual' : 'auto',
      code: 'MAINTENANCE_MODE'
    });
  }

  return res.status(503).send(`<!doctype html>
<html lang="en" dir="ltr">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Maintenance</title>
  <link rel="stylesheet" href="/css/maintenance.css" />
</head>
<body data-maintenance-ssr="1">
  <main class="tg-maint-card" role="status" aria-live="polite">
    <h1 class="tg-maint-title">Under Maintenance</h1>
    <p class="tg-maint-desc">We are restoring service. Please try again shortly.</p>
    <button type="button" class="tg-maint-btn" onclick="location.reload()">Retry</button>
  </main>
  <script type="module" src="/js/modules/maintenance.js"></script>
</body>
</html>`);
}
