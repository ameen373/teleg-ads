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

function getCachedPreview(cacheKey) {
  const entry = previewCache.get(cacheKey);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    previewCache.delete(cacheKey);
    return null;
  }
  return entry.value;
}

function setCachedPreview(cacheKey, value) {
  if (previewCache.size >= 500) {
    const oldestKey = previewCache.keys().next().value;
    if (oldestKey) previewCache.delete(oldestKey);
  }
  previewCache.set(cacheKey, {
    value,
    expiresAt: Date.now() + PREVIEW_CACHE_TTL_MS,
  });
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
    });
  }

  const cacheKey = `${lang}:${rawUrl.trim().toLowerCase()}`;
  let previewResult = getCachedPreview(cacheKey);

  if (!previewResult) {
    previewResult = await fetchQuickAdPreview(rawUrl, { timeoutMs: 3600 });
    if (previewResult.ok && previewResult.preview) {
      setCachedPreview(cacheKey, previewResult);
    }
  }

  if (!previewResult.ok || !previewResult.preview) {
    return res.status(422).json({
      ok: false,
      errorCode: previewResult.errorCode || 'INVALID_URL',
      errorKey: 'quick_ad_err_invalid_url',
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

  if (!formatted.ok) {
    return res.status(422).json({
      ok: false,
      errorCode: formatted.errorCode || 'INVALID_URL',
      errorKey: 'quick_ad_err_invalid_url',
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
