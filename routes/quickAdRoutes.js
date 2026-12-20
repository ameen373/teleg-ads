// ============================================================================
// TG Ads Routes: Quick Ad Preview & Metadata Endpoints
// Lightweight ESM Express router compatible with Vercel Serverless Hobby
// ============================================================================

import { Router } from 'express';
import { buildFallbackPreview, fetchQuickAdPreview } from '../services/quickAdPreviewService.js';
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
  const cachedPreview = entry.value.preview;
  const cachedMedia = cachedPreview.mediaUrl || cachedPreview.photoUrl || cachedPreview.imageUrl || null;
  if (cachedPreview.isPrivateFallback && !cachedMedia) {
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

function mergeFetchedWithIncomingPreview(basePreview = {}, body = {}, targetUrl = '') {
  const rawPreview =
    body?.preview && typeof body.preview === 'object' ? body.preview : {};

  const fetchedMedia =
    basePreview.mediaUrl ?? basePreview.photoUrl ?? basePreview.imageUrl ?? null;
  const incomingMedia =
    rawPreview.mediaUrl ??
    rawPreview.photoUrl ??
    rawPreview.imageUrl ??
    body?.mediaUrl ??
    body?.photoUrl ??
    body?.imageUrl ??
    null;

  const fetchedTitle = String(basePreview.title || '').trim();
  const incomingTitle = String(rawPreview.title ?? body?.title ?? '').trim();

  const fetchedDesc = String(basePreview.description || '').trim();
  const incomingDesc = String(
    rawPreview.description ?? body?.description ?? body?.adText ?? ''
  ).trim();

  const resolvedMedia = fetchedMedia || incomingMedia || null;
  const resolvedTitle = fetchedTitle || incomingTitle || '';
  const resolvedDesc = fetchedDesc || incomingDesc || '';

  const hasFetchedRealData = Boolean(fetchedMedia || fetchedDesc || fetchedTitle);
  const resolvedFallbackFlag = hasFetchedRealData
    ? false
    : Boolean(basePreview.isPrivateFallback);

  return normalizeQuickAdPreviewPayload(
    {
      ...rawPreview,
      ...basePreview,
      title: resolvedTitle,
      description: resolvedDesc,
      mediaUrl: resolvedMedia,
      photoUrl: resolvedMedia,
      isPrivateFallback: resolvedFallbackFlag,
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
  const forceRefresh = req.body?.forceRefresh === true;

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
  let previewResult = forceRefresh ? null : getCachedPreview(cacheKey);

  if (!previewResult) {
    try {
      previewResult = await fetchQuickAdPreview(rawUrl, { timeoutMs: 4500 });
    } catch (err) {
      previewResult = {
        ok: false,
        errorCode: 'PREVIEW_FETCH_FAILED',
        details: { reason: err?.name || 'fetch_error' },
      };
    }

    if (previewResult?.ok && previewResult?.preview) {
      setCachedPreview(cacheKey, previewResult);
    } else if (normalizedUrlForCache) {
      previewCache.delete(cacheKey);
    }
  }

  let usedFallback = false;
  let basePreview = previewResult?.preview;

  if (!previewResult?.ok || !basePreview) {
    const errorCode = String(previewResult?.errorCode || 'PREVIEW_FETCH_FAILED').toUpperCase();
    const isInvalidUrl =
      errorCode === 'INVALID_URL' ||
      errorCode === 'UNSUPPORTED_PROTOCOL' ||
      errorCode === 'BLOCKED_URL' ||
      errorCode === 'TARGET_URL_REQUIRED';

    if (isInvalidUrl) {
      return res.status(400).json({
        ok: false,
        errorCode: 'INVALID_URL',
        errorKey: 'quick_ad_err_invalid_url',
        details: sanitizeErrorDetails(
          previewResult?.details || {
            reason: errorCode.toLowerCase(),
            normalizedUrl: normalizedUrlForCache,
          }
        ),
      });
    }

    const fallbackCandidate = buildFallbackPreview(rawUrl);
    if (!fallbackCandidate?.targetUrl) {
      return res.status(400).json({
        ok: false,
        errorCode: 'INVALID_URL',
        errorKey: 'quick_ad_err_invalid_url',
        details: { reason: 'unparseable_target_url' },
      });
    }

    usedFallback = true;
    basePreview = {
      ...fallbackCandidate,
      isPrivateFallback: true,
    };
  }

  const mergedPreview = mergeFetchedWithIncomingPreview(
    basePreview,
    req.body,
    basePreview.targetUrl
  );

  const formatted = buildQuickAdPayload({
    targetUrl: mergedPreview.targetUrl,
    ctaKey,
    customCtaLabel,
    preview: mergedPreview,
    lang,
  });

  if (!formatted?.ok) {
    const errorCode = String(formatted?.errorCode || 'FORMAT_FAILED').toUpperCase();
    const isInvalidUrl = errorCode === 'INVALID_URL' || errorCode === 'UNSUPPORTED_PROTOCOL';

    if (isInvalidUrl) {
      return res.status(400).json({
        ok: false,
        errorCode: 'INVALID_URL',
        errorKey: 'quick_ad_err_invalid_url',
        details: sanitizeErrorDetails(
          formatted?.details || {
            reason: errorCode.toLowerCase(),
            ctaKey,
          }
        ),
      });
    }

    const fallbackUrl = normalizedUrlForCache || getQuickAdBotDirectUrl();
    const fallbackCard = buildQuickAdPayload({
      targetUrl: fallbackUrl,
      ctaKey,
      customCtaLabel,
      preview: normalizeQuickAdPreviewPayload({ isPrivateFallback: true }, fallbackUrl),
      lang,
    });

    if (fallbackCard?.ok && fallbackCard?.payload) {
      res.setHeader('Cache-Control', 'public, max-age=30, s-maxage=60');
      return res.json({
        ok: true,
        fallback: true,
        preview: fallbackCard.payload.preview,
        mediaUrl: fallbackCard.payload.preview.mediaUrl,
        photoUrl: fallbackCard.payload.preview.photoUrl,
        card: {
          ...fallbackCard.payload,
          customCtaLabel: customCtaLabel || null,
        },
      });
    }

    return res.status(200).json({
      ok: true,
      fallback: true,
      preview: mergedPreview,
      mediaUrl: mergedPreview.mediaUrl,
      photoUrl: mergedPreview.photoUrl,
      card: null,
    });
  }

  const card = {
    ...formatted.payload,
    customCtaLabel: customCtaLabel || null,
  };

  res.setHeader('Cache-Control', usedFallback ? 'public, max-age=30, s-maxage=60' : 'public, max-age=60, s-maxage=120');
  return res.json({
    ok: true,
    fallback: usedFallback,
    preview: mergedPreview,
    mediaUrl: mergedPreview.mediaUrl,
    photoUrl: mergedPreview.photoUrl,
    card,
  });
});

export default router;
