// middlewares/maintenanceMiddleware.js
import crypto from 'crypto';
import { getMaintenanceState } from '../services/maintenanceService.js';
import { BOT_TOKEN, config, isUserAdmin } from '../config/envConfig.js';

const ALLOWLIST_PREFIXES = [
  '/api/admin/health',
  '/api/admin/maintenance',
  '/admin/maintenance',
  '/health',
  '/api/health',
  '/css/maintenance.css',
  '/js/modules/maintenance.js'
];

function extractRequestPath(req) {
  const raw = req.originalUrl || req.url || req.path || '';
  const clean = String(raw).split('?')[0];
  return clean || req.path || '';
}

function extractInitDataHeader(req) {
  const raw =
    req.get?.('x-telegram-init-data') ??
    req.header?.('x-telegram-init-data') ??
    req.headers?.['x-telegram-init-data'] ??
    '';
  if (Array.isArray(raw)) return String(raw[0] ?? '');
  return typeof raw === 'string' ? raw : '';
}

function verifyInitDataAdmin(initData) {
  if (!initData || typeof initData !== 'string' || !BOT_TOKEN) return false;
  try {
    const params = new URLSearchParams(initData);
    const hash = params.get('hash');
    const authDateRaw = params.get('auth_date');
    if (!hash || !authDateRaw) return false;

    const authDateSeconds = Number(authDateRaw);
    const nowSeconds = Math.floor(Date.now() / 1000);
    const maxAge = Number(config?.initDataMaxAgeSeconds || 86400);
    if (
      !Number.isFinite(authDateSeconds) ||
      authDateSeconds <= 0 ||
      nowSeconds - authDateSeconds > maxAge ||
      authDateSeconds - nowSeconds > 300
    ) {
      return false;
    }

    params.delete('hash');
    const dataCheckString = Array.from(params.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join('\n');

    const secretKey = crypto
      .createHmac('sha256', 'WebAppData')
      .update(BOT_TOKEN)
      .digest();
    const calculatedHash = crypto
      .createHmac('sha256', secretKey)
      .update(dataCheckString)
      .digest('hex');

    const hashBuf = Buffer.from(hash, 'hex');
    const calcBuf = Buffer.from(calculatedHash, 'hex');
    if (hashBuf.length !== calcBuf.length || !crypto.timingSafeEqual(hashBuf, calcBuf)) {
      return false;
    }

    const userRaw = params.get('user');
    if (!userRaw) return false;
    const parsedUser = JSON.parse(userRaw);
    const userId = String(parsedUser?.id || '').trim();
    if (!userId) return false;

    return Boolean(isUserAdmin(userId));
  } catch {
    return false;
  }
}

function isAuthorizedAdminRequest(req) {
  const providedKey = String(req.header?.('x-admin-key') ?? req.headers?.['x-admin-key'] ?? '').trim();
  if (config?.adminApiKey && providedKey && providedKey === config.adminApiKey) {
    return true;
  }

  if (req.isAdmin === true || req.isOwner === true) {
    const actorId = String(req.uid || req.telegramUserId || req.tgUser?.id || '').trim();
    if (actorId && isUserAdmin(actorId)) {
      return true;
    }
  }

  const initData = extractInitDataHeader(req);
  if (verifyInitDataAdmin(initData)) {
    return true;
  }

  return false;
}

export async function maintenanceMiddleware(req, res, next) {
  const path = extractRequestPath(req);
  if (ALLOWLIST_PREFIXES.some((prefix) => path.startsWith(prefix))) {
    return next();
  }

  const state = await getMaintenanceState();
  if (!state.active) {
    return next();
  }

  if (isAuthorizedAdminRequest(req)) {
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
