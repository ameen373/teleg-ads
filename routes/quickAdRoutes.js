// ============================================================================
// TG Ads Routes: Quick Ad Preview & Metadata Endpoints
// Lightweight ESM Express router compatible with Vercel Serverless Hobby
// ============================================================================

import { Router } from 'express';
import { fetchQuickAdPreview } from '../services/quickAdPreviewService.js';
import {
  QUICK_AD_CTA_OPTIONS,
  buildQuickAdPayload,
  getQuickAdBotDirectUrl,
  normalizeQuickAdPreviewPayload,
  sanitizeCustomCtaLabel,
} from '../services/quickAdFormatterService.js';

const router = Router();

const PREVIEW_CACHE_TTL_MS = 5 * 60 * 1000;
const previewCache = new Map();

function normalizeUrlForCacheKey(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';

  const withScheme = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;

  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return trimmed.toLowerCase();
    }

    const host = parsed.hostname.toLowerCase();
    const isLocalHost =
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '0.0.0.0' ||
      host.endsWith('.local');

    if (parsed.protocol === 'http:' && !isLocalHost) {
      parsed.protocol = 'https:';
    }

    parsed.hash = '';
    const pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    parsed.pathname = pathname;
    return parsed.toString().toLowerCase();
  } catch {
    return trimmed.replace(/\/+$/, '').toLowerCase();
  }
}

function getCachedPreview(cacheKey) {
  const entry = previewCache.get(cacheKey);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    previewCache.delete(cacheKey);
    return null;
  }
  if (!entry.value || !entry.value.ok || !entry.value.preview) {
    previewCache.delete(cacheKey);
    return null;
  }
  return entry.value;
}

function setCachedPreview(cacheKey, value) {
  if (!value || !value.ok || !value.preview) return;
  if (previewCache.size >= 500) {
    const oldestKey = previewCache.keys().next().value;
    if (oldestKey) previewCache.delete(oldestKey);
  }
  previewCache.set(cacheKey, {
    value,
    expiresAt: Date.now() + PREVIEW_CACHE_TTL_MS,
  });
}

function sanitizeErrorDetails(details) {
  if (!details) return undefined;
  if (typeof details === 'string') {
    return details.slice(0, 240);
  }
  if (typeof details === 'object') {
    const safe = {};
    if (typeof details.reason === 'string') safe.reason = details.reason.slice(0, 120);
    if (typeof details.field === 'string') safe.field = details.field.slice(0, 60);
    if (typeof details.protocol === 'string') safe.protocol = details.protocol.slice(0, 20);
    if (typeof details.hostname === 'string') safe.hostname = details.hostname.slice(0, 120);
    if (typeof details.statusCode === 'number') safe.statusCode = details.statusCode;
    return Object.keys(safe).length ? safe : undefined;
  }
  return undefined;
}

function extractIncomingPreview(body = {}, targetUrl = '') {
  const rawPreview =
    body?.preview && typeof body.preview === 'object' ? body.preview : {};
  const mediaUrl =
    rawPreview.mediaUrl ??
    rawPreview.photoUrl ??
    rawPreview.imageUrl ??
    body?.mediaUrl ??
    body?.photoUrl ??
    body?.imageUrl ??
    null;

  return normalizeQuickAdPreviewPayload(
    {
      ...rawPreview,
      title: rawPreview.title ?? body?.title ?? '',
      description: rawPreview.description ?? body?.description ?? body?.adText ?? '',
      mediaUrl,
      photoUrl: mediaUrl,
      targetUrl,
    },
    targetUrl
  );
}

router.get('/cta-options', (req, res) => {
  const lang = req.query?.lang === 'en' ? 'en' : 'ar';
  return res.json({
    ok: true,
    lang,
    brandName: 'TG Ads',
    brandUrl: getQuickAdBotDirectUrl(),
    options: QUICK_AD_CTA_OPTIONS.map((item) => ({
      key: item.key,
      label: item[lang],
      labels: { ar: item.ar, en: item.en },
    })),
  });
});

router.post('/preview', async (req, res) => {
  const rawUrl = req.body?.targetUrl ?? req.body?.url ?? '';
  const ctaKey = req.body?.ctaKey ?? 'open_app';
  const customCtaLabel = sanitizeCustomCtaLabel(
    req.body?.customCtaLabel ?? req.body?.custom_cta_label ?? req.body?.ctaLabel ?? ''
  );
  const lang = req.body?.lang === 'en' ? 'en' : 'ar';

  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return res.status(400).json({
      ok: false,
      errorCode: 'TARGET_URL_REQUIRED',
      errorKey: 'quick_ad_err_url_required',
      details: { field: 'targetUrl', reason: 'missing_or_empty' },
    });
  }

  const normalizedUrlForCache = normalizeUrlForCacheKey(rawUrl);
  const cacheKey = `${lang}:${normalizedUrlForCache}`;
  let previewResult = getCachedPreview(cacheKey);

  if (!previewResult) {
    previewResult = await fetchQuickAdPreview(rawUrl, { timeoutMs: 3600 });
    if (previewResult?.ok && previewResult?.preview) {
      setCachedPreview(cacheKey, previewResult);
    } else if (normalizedUrlForCache) {
      previewCache.delete(cacheKey);
    }
  }

  if (!previewResult?.ok || !previewResult?.preview) {
    const errorCode = previewResult?.errorCode || 'PREVIEW_FETCH_FAILED';
    const isInvalidUrl = errorCode === 'INVALID_URL' || errorCode === 'UNSUPPORTED_PROTOCOL';
    const statusCode = isInvalidUrl ? 400 : 422;

    return res.status(statusCode).json({
      ok: false,
      errorCode,
      errorKey: isInvalidUrl ? 'quick_ad_err_invalid_url' : 'quick_ad_err_preview_generic',
      details: sanitizeErrorDetails(
        previewResult?.details || {
          reason: errorCode.toLowerCase(),
          normalizedUrl: normalizedUrlForCache,
        }
      ),
    });
  }

  const mergedPreview = extractIncomingPreview(
    {
      ...req.body,
      preview: {
        ...previewResult.preview,
        ...(req.body?.preview && typeof req.body.preview === 'object' ? req.body.preview : {}),
      },
    },
    previewResult.preview.targetUrl
  );

  const formatted = buildQuickAdPayload({
    targetUrl: mergedPreview.targetUrl,
    ctaKey,
    customCtaLabel,
    preview: mergedPreview,
    lang,
  });

  if (!formatted?.ok) {
    const errorCode = formatted?.errorCode || 'FORMAT_FAILED';
    const statusCode = errorCode === 'INVALID_URL' ? 400 : 422;

    return res.status(statusCode).json({
      ok: false,
      errorCode,
      errorKey: errorCode === 'INVALID_URL' ? 'quick_ad_err_invalid_url' : 'quick_ad_err_format_failed',
      details: sanitizeErrorDetails(
        formatted?.details || {
          reason: errorCode.toLowerCase(),
          ctaKey,
        }
      ),
    });
  }

  const card = {
    ...formatted.payload,
    customCtaLabel: customCtaLabel || null,
  };

  res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=120');
  return res.json({
    ok: true,
    preview: mergedPreview,
    mediaUrl: mergedPreview.mediaUrl,
    photoUrl: mergedPreview.photoUrl,
    card,
  });
});

export default router;
