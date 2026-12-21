// ============================================================================
// TG Ads Frontend Module: Quick Ad Chooser & Step 1 Live Sponsored Card
// Keeps state isolated from standard campaigns.js while sharing Step 2 & 3 flow
// ============================================================================

import { t as i18nTranslate, getLang as getI18nLang } from '../language/i18n.js';

const DEFAULT_CTA_OPTIONS = [
  { key: 'play', ar: 'تشغيل', en: 'Play' },
  { key: 'open_app', ar: 'افتح التطبيق', en: 'Open App' },
  { key: 'website', ar: 'الموقع', en: 'Website' },
  { key: 'channel', ar: 'القناة', en: 'Channel' },
  { key: 'bot', ar: 'البوت', en: 'Bot' },
  { key: 'view_bot', ar: 'عرض البوت', en: 'View Bot' },
  { key: 'view_channel', ar: 'عرض القناة', en: 'View Channel' },
  { key: 'custom', ar: 'زر مخصص', en: 'Custom Button' },
];

const DEFAULT_BOT_URL = 'https://t.me/TGAdsBot';

export const quickAdState = {
  active: false,
  step: 1,
  targetUrl: '',
  ctaKey: 'open_app',
  customCtaLabel: '',
  botDirectUrl: DEFAULT_BOT_URL,
  preview: null,
  cardPayload: null,
  loading: false,
  errorKey: '',
  errorCode: '',
  status: null,
};

let debounceTimer = null;
let activeAbortController = null;
let requestSeq = 0;
let lastRequestedUrlNormalized = '';
let onStandardModeSelected = null;
let onQuickAdStep1Confirmed = null;
let listenersBound = false;
let isSyncingCustomInput = false;
let isRenderingCtaOptions = false;

function normalizeLangCode(rawLang) {
  const normalized = String(rawLang || '').trim().toLowerCase().replace(/_/g, '-');
  if (!normalized) return '';
  const base = normalized.split('-')[0];
  return /^[a-z]{2,8}$/.test(base) ? base : '';
}

function getLang() {
  const fromI18n = typeof getI18nLang === 'function' ? normalizeLangCode(getI18nLang()) : '';
  if (fromI18n) return fromI18n;

  const fromDoc =
    typeof document !== 'undefined' ? normalizeLangCode(document.documentElement?.lang) : '';
  if (fromDoc) return fromDoc;

  let fromStorage = '';
  try {
    fromStorage =
      typeof localStorage !== 'undefined'
        ? normalizeLangCode(localStorage.getItem('tg_ads_lang'))
        : '';
  } catch {
    fromStorage = '';
  }
  if (fromStorage) return fromStorage;

  return 'ar';
}

function interpolateParams(template, params = {}) {
  if (!params || typeof params !== 'object') return template;
  return String(template).replace(/\{(\w+)\}/g, (match, token) =>
    Object.prototype.hasOwnProperty.call(params, token) ? String(params[token]) : match
  );
}

function translate(key, fallbackAr, fallbackEn, params = {}) {
  const lang = getLang();
  const fallback = lang === 'ar' ? fallbackAr : fallbackEn;

  const dict = typeof window !== 'undefined' ? window.TG_ADS_I18N?.[lang] : null;
  if (dict && Object.prototype.hasOwnProperty.call(dict, key) && dict[key] != null && dict[key] !== '') {
    return interpolateParams(dict[key], params);
  }

  if (typeof i18nTranslate === 'function') {
    const val = i18nTranslate(key, params, fallback);
    if (val && val !== key) return val;
  }

  if (typeof window !== 'undefined' && typeof window.t === 'function') {
    const val = window.t(key, params, fallback);
    if (val && val !== key) return val;
  }

  return interpolateParams(fallback, params);
}

function getCtaOptionLabel(item) {
  if (!item || typeof item !== 'object') return '';
  if (item.key === 'custom') {
    return translate('customButtonOption', item.ar || 'زر مخصص', item.en || 'Custom Button');
  }

  const lang = getLang();
  const key = `quick_ad_cta_${item.key}`;
  const dict = typeof window !== 'undefined' ? window.TG_ADS_I18N?.[lang] : null;
  if (dict && Object.prototype.hasOwnProperty.call(dict, key) && dict[key] != null && dict[key] !== '') {
    return String(dict[key]);
  }

  const defaultFallback = lang === 'ar' ? item.ar || item.en || '' : item.en || item.ar || '';
  if (typeof i18nTranslate === 'function') {
    const val = i18nTranslate(key, {}, defaultFallback);
    if (val && val !== key && val !== defaultFallback) return val;
  }
  if (typeof window !== 'undefined' && typeof window.t === 'function') {
    const val = window.t(key, {}, defaultFallback);
    if (val && val !== key && val !== defaultFallback) return val;
  }

  if (item[lang]) return String(item[lang]);
  if (item.en) return String(item.en);
  if (item.ar) return String(item.ar);
  return defaultFallback;
}

function syncChooserSurfaceTheme(backdrop) {
  if (!backdrop) return;
  const modal = backdrop.querySelector('.qa-chooser-modal');
  if (!modal) return;

  const computedBg = getComputedStyle(modal).backgroundColor;
  const rgbMatch = computedBg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
  if (rgbMatch) {
    const r = Number(rgbMatch[1]);
    const g = Number(rgbMatch[2]);
    const b = Number(rgbMatch[3]);
    const luminance = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    modal.dataset.qaSurface = luminance > 0.65 ? 'light' : 'dark';
  }
}

function sanitizeDirectBotUrl(url) {
  try {
    const parsed = new URL(String(url || DEFAULT_BOT_URL));
    if (parsed.hostname === 't.me' || parsed.hostname === 'telegram.me') {
      const cleanPath = parsed.pathname.replace(/\/+$/, '') || '/TGAdsBot';
      return `https://t.me${cleanPath}`;
    }
    return DEFAULT_BOT_URL;
  } catch {
    return DEFAULT_BOT_URL;
  }
}

function sanitizeHttpUrl(url) {
  try {
    const trimmed = String(url || '').trim();
    if (!trimmed) return '#';
    const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    const parsed = new URL(withScheme);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
    return '#';
  } catch {
    return '#';
  }
}

function normalizeTargetUrlForPreview(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';

  const withScheme = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;

  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return trimmed;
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
    return parsed.toString();
  } catch {
    return trimmed;
  }
}

function normalizeUrlForComparison(url) {
  const normalized = normalizeTargetUrlForPreview(url);
  if (!normalized) return '';
  try {
    const parsed = new URL(normalized);
    parsed.hash = '';
    return parsed.toString().replace(/\/+$/, '').toLowerCase();
  } catch {
    return normalized.replace(/\/+$/, '').toLowerCase();
  }
}

function resolvePreviewMediaUrl(preview) {
  if (!preview || typeof preview !== 'object') return '';
  const candidate = String(preview.mediaUrl || preview.photoUrl || preview.imageUrl || '').trim();
  if (!candidate) return '';
  if (candidate.startsWith('/api/telegram/file')) return candidate;
  const safe = sanitizeHttpUrl(candidate);
  return safe === '#' ? '' : safe;
}

function normalizeClientPreview(rawPreview, safeTargetUrl) {
  const host = (() => {
    try {
      return new URL(safeTargetUrl).hostname;
    } catch {
      return 'TG Ads';
    }
  })();
  const src = rawPreview && typeof rawPreview === 'object' ? rawPreview : {};
  const mediaUrl = resolvePreviewMediaUrl(src) || null;
  const title = String(src.title || '').trim().slice(0, 140);
  const description = String(src.description || '').trim().slice(0, 260);
  const hasRealContent = Boolean(mediaUrl || description || (title && title !== host));

  return {
    sourceType: String(src.sourceType || (mediaUrl ? 'og_media' : 'fallback_private')),
    isPrivateFallback: hasRealContent ? false : Boolean(src.isPrivateFallback ?? true),
    title: title || host,
    description,
    mediaUrl,
    photoUrl: mediaUrl,
    mediaType: mediaUrl ? 'image' : 'none',
    siteName: String(src.siteName || host).slice(0, 100),
    targetUrl: String(src.targetUrl || safeTargetUrl),
    fetchedAt: src.fetchedAt || new Date().toISOString(),
  };
}

function getEffectiveCtaLabel() {
  const custom = String(quickAdState.customCtaLabel || '').trim();
  if (quickAdState.ctaKey === 'custom') {
    return custom ? custom.slice(0, 40) : translate('customButtonOption', 'زر مخصص', 'Custom Button');
  }
  const found =
    DEFAULT_CTA_OPTIONS.find((item) => item.key === quickAdState.ctaKey) ||
    DEFAULT_CTA_OPTIONS.find((item) => item.key === 'open_app') ||
    DEFAULT_CTA_OPTIONS[0];
  return getCtaOptionLabel(found);
}

function renderCtaOptions(selectEl) {
  if (!selectEl) return;
  const current = DEFAULT_CTA_OPTIONS.some((o) => o.key === quickAdState.ctaKey)
    ? quickAdState.ctaKey
    : 'open_app';

  const hasCustomOption =
    selectEl.options.length === DEFAULT_CTA_OPTIONS.length &&
    Array.from(selectEl.options).every((opt, i) => opt.value === DEFAULT_CTA_OPTIONS[i].key);

  isRenderingCtaOptions = true;
  try {
    if (!hasCustomOption) {
      const fragment = document.createDocumentFragment();
      for (const opt of DEFAULT_CTA_OPTIONS) {
        const optionEl = document.createElement('option');
        optionEl.value = opt.key;
        optionEl.textContent = getCtaOptionLabel(opt);
        optionEl.selected = opt.key === current;
        fragment.appendChild(optionEl);
      }
      selectEl.replaceChildren(fragment);
    } else {
      for (const optionEl of selectEl.options) {
        const item = DEFAULT_CTA_OPTIONS.find((o) => o.key === optionEl.value);
        if (item) optionEl.textContent = getCtaOptionLabel(item);
        optionEl.selected = optionEl.value === current;
      }
    }
    selectEl.value = current;
  } finally {
    isRenderingCtaOptions = false;
  }
}

function syncCustomCtaInputVisibility() {
  const customInput = document.getElementById('quick-ad-custom-cta-input');
  if (!customInput) return;

  const isCustom = quickAdState.ctaKey === 'custom';
  const wrapEl =
    customInput.closest('[data-custom-cta-wrap]') ||
    customInput.closest('.quick-ad-custom-cta-wrap') ||
    null;

  customInput.classList.toggle('hidden', !isCustom);
  customInput.hidden = !isCustom;
  customInput.setAttribute('aria-hidden', String(!isCustom));
  customInput.setAttribute('aria-required', 'false');
  customInput.dataset.optional = 'true';

  if (wrapEl) {
    wrapEl.classList.toggle('hidden', !isCustom);
    wrapEl.hidden = !isCustom;
  }

  if (document.activeElement !== customInput && customInput.value !== (quickAdState.customCtaLabel || '')) {
    isSyncingCustomInput = true;
    try {
      customInput.value = quickAdState.customCtaLabel || '';
    } finally {
      isSyncingCustomInput = false;
    }
  }
}

function updateLiveCardPreview() {
  const hostEl = document.getElementById('quick-ad-live-preview');
  if (!hostEl) return;

  const botUrl = sanitizeDirectBotUrl(quickAdState.botDirectUrl);
  const safeTarget = sanitizeHttpUrl(normalizeTargetUrlForPreview(quickAdState.targetUrl) || quickAdState.targetUrl);
  const ctaLabel = getEffectiveCtaLabel();
  const preview = quickAdState.preview;
  const mediaUrl = resolvePreviewMediaUrl(preview);
  const brandText = translate('quick_ad_badge_label', 'TG Ads', 'TG Ads');

  const card = document.createElement('div');
  card.className = 'quick-ad-sponsored-card';

  const header = document.createElement('div');
  header.className = 'quick-ad-card-header';

  const brandLink = document.createElement('a');
  brandLink.className = 'quick-ad-brand-link';
  brandLink.href = botUrl;
  brandLink.target = '_blank';
  brandLink.rel = 'noopener noreferrer';
  brandLink.textContent = brandText;

  header.append(brandLink);
  card.appendChild(header);

  if (mediaUrl) {
    const mediaWrap = document.createElement('div');
    mediaWrap.className = 'quick-ad-media-wrap';
    const mediaImg = document.createElement('img');
    mediaImg.className = 'quick-ad-media-img';
    mediaImg.src = mediaUrl;
    mediaImg.alt = preview?.title || 'TG Ads';
    mediaWrap.appendChild(mediaImg);
    card.appendChild(mediaWrap);
  }

  const body = document.createElement('div');
  body.className = 'quick-ad-card-body';

  if (preview?.title) {
    const titleEl = document.createElement('div');
    titleEl.className = 'quick-ad-card-title';
    titleEl.textContent = preview.title;
    body.appendChild(titleEl);
  }

  if (preview?.description) {
    const descEl = document.createElement('div');
    descEl.className = 'quick-ad-card-desc';
    descEl.textContent = preview.description;
    body.appendChild(descEl);
  } else if (!preview) {
    const descEl = document.createElement('div');
    descEl.className = 'quick-ad-card-desc';
    descEl.textContent = translate(
      'quick_ad_preview_loading',
      'أدخل الرابط المستهدف لعرض المعاينة الحية تلقائياً.',
      'Enter a target URL to load the live card preview.'
    );
    body.appendChild(descEl);
  }

  const footer = document.createElement('div');
  footer.className = 'quick-ad-card-footer';

  const ctaBtn = document.createElement('a');
  ctaBtn.className = 'primary-btn btn-sm quick-ad-cta-btn';
  ctaBtn.href = safeTarget;
  ctaBtn.target = '_blank';
  ctaBtn.rel = 'noopener noreferrer';
  ctaBtn.textContent = ctaLabel;

  footer.append(ctaBtn);
  body.appendChild(footer);
  card.appendChild(body);

  hostEl.replaceChildren(card);
}

function setStatus(message, isError = false) {
  const statusEl = document.getElementById('quick-ad-preview-status');
  if (!statusEl) return;
  statusEl.textContent = message || '';
  statusEl.classList.toggle('is-error', Boolean(isError));
}

function resolvePreviewErrorMessage(responseStatus, errorCode, errorKey) {
  const code = String(errorCode || '').toUpperCase();
  if (code === 'INVALID_URL' || errorKey === 'quick_ad_err_invalid_url') {
    return translate('quick_ad_err_invalid_url', 'الرابط غير صالح أو غير مدعوم.', 'Invalid or unsupported URL.');
  }
  if (responseStatus === 429 || code === 'RATE_LIMITED') {
    return translate('quick_ad_err_rate_limit', 'تم تجاوز حد الطلبات مؤقتاً، يمكنك المتابعة.', 'Rate limit reached; you can still continue.');
  }
  if (responseStatus >= 500 || code === 'PREVIEW_UPSTREAM_ERROR' || code === 'FETCH_FAILED') {
    return translate('quick_ad_err_server', 'تعذر جلب المعاينة بسبب خطأ في الخادم، يمكنك المتابعة.', 'Preview failed due to a server error; you can still continue.');
  }
  if (errorKey && errorKey !== 'quick_ad_err_invalid_url') {
    return translate(errorKey, 'تعذر جلب المعاينة حالياً، يمكنك المتابعة.', 'Unable to fetch preview right now; you can still continue.');
  }
  return translate('quick_ad_err_preview_generic', 'تعذر جلب المعاينة حالياً، يمكنك المتابعة.', 'Unable to fetch preview right now; you can still continue.');
}

function applyFallbackPreview(safeTargetUrl, customCtaLabel, statusCode, errorCode, errorKey, message, isError = true) {
  const fallbackPreview = normalizeClientPreview(
    {
      sourceType: 'fallback_client',
      isPrivateFallback: true,
      targetUrl: safeTargetUrl,
    },
    safeTargetUrl
  );

  quickAdState.preview = fallbackPreview;
  quickAdState.errorCode = String(errorCode || '');
  quickAdState.errorKey = String(errorKey || '');
  quickAdState.status = statusCode;
  quickAdState.cardPayload = {
    ad_format: 'quick_ad',
    targetUrl: safeTargetUrl,
    brandUrl: quickAdState.botDirectUrl,
    ctaKey: quickAdState.ctaKey,
    customCtaLabel,
    preview: fallbackPreview,
    telegram: {
      photoUrl: null,
    },
  };

  setStatus(message, isError);
  updateLiveCardPreview();
}

export async function requestQuickAdPreview(rawUrl, options = {}) {
  const trimmed = String(rawUrl || '').trim();
  const normalizedForRequest = normalizeTargetUrlForPreview(trimmed);
  const normalizedUrl = normalizeUrlForComparison(normalizedForRequest);
  const urlChanged = Boolean(lastRequestedUrlNormalized && normalizedUrl !== lastRequestedUrlNormalized);

  if (urlChanged) {
    quickAdState.preview = null;
    quickAdState.cardPayload = null;
  }
  lastRequestedUrlNormalized = normalizedUrl;

  quickAdState.targetUrl = trimmed;
  updateLiveCardPreview();

  if (!trimmed) {
    requestSeq += 1;
    if (activeAbortController) {
      activeAbortController.abort();
      activeAbortController = null;
    }
    quickAdState.loading = false;
    quickAdState.preview = null;
    quickAdState.cardPayload = null;
    quickAdState.errorKey = '';
    quickAdState.errorCode = '';
    quickAdState.status = null;
    lastRequestedUrlNormalized = '';
    setStatus('');
    updateLiveCardPreview();
    return null;
  }

  if (activeAbortController) {
    activeAbortController.abort();
  }
  const controller = new AbortController();
  activeAbortController = controller;
  const seq = ++requestSeq;
  const isStale = () => seq !== requestSeq || controller.signal.aborted;

  quickAdState.loading = true;
  quickAdState.errorKey = '';
  quickAdState.errorCode = '';
  quickAdState.status = 'loading';
  setStatus(translate('quick_ad_fetching_preview', 'جاري جلب المعاينة...', 'Fetching preview...'), false);

  const lang = getLang();
  const safeTarget = sanitizeHttpUrl(normalizedForRequest);
  const effectiveTargetUrl = safeTarget !== '#' ? safeTarget : normalizedForRequest || trimmed;
  const customCtaLabel = String(quickAdState.customCtaLabel || '').trim() || null;
  const forceRefresh = Boolean(options.forceRefresh || urlChanged);

  try {
    const response = await fetch('/api/quick-ads/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        targetUrl: normalizedForRequest || trimmed,
        ctaKey: quickAdState.ctaKey,
        customCtaLabel,
        lang,
        forceRefresh,
      }),
    });

    if (isStale()) return null;

    const data = await response.json().catch(() => ({}));
    if (isStale()) return null;

    if (!response.ok || !data.ok) {
      const errorCode = String(
        data.errorCode ||
          data.code ||
          (response.status === 400 ? 'INVALID_URL' : `HTTP_${response.status}`)
      ).toUpperCase();
      const errorKey =
        data.errorKey ||
        (errorCode === 'INVALID_URL' ? 'quick_ad_err_invalid_url' : 'quick_ad_err_preview_generic');

      const isInvalidUrl = errorCode === 'INVALID_URL' || errorKey === 'quick_ad_err_invalid_url';

      if (isInvalidUrl) {
        quickAdState.preview = null;
        quickAdState.cardPayload = null;
        quickAdState.errorCode = 'INVALID_URL';
        quickAdState.errorKey = 'quick_ad_err_invalid_url';
        quickAdState.status = response.status;
        setStatus(resolvePreviewErrorMessage(response.status, 'INVALID_URL', 'quick_ad_err_invalid_url'), true);
        updateLiveCardPreview();
        return null;
      }

      const fallbackMsg = resolvePreviewErrorMessage(response.status, errorCode, errorKey);
      applyFallbackPreview(effectiveTargetUrl, customCtaLabel, response.status, errorCode, errorKey, fallbackMsg, true);
      return null;
    }

    const normalizedPreview = normalizeClientPreview(
      data.preview || data.card?.preview || null,
      effectiveTargetUrl
    );

    quickAdState.preview = normalizedPreview;
    quickAdState.errorCode = '';
    quickAdState.errorKey = '';
    quickAdState.status = response.status;
    quickAdState.cardPayload = data.card
      ? {
          ...data.card,
          ctaKey: quickAdState.ctaKey,
          customCtaLabel,
          preview: normalizedPreview,
          telegram: data.card.telegram
            ? {
                ...data.card.telegram,
                photoUrl: normalizedPreview.mediaUrl,
              }
            : undefined,
        }
      : null;

    if (data.card?.brandUrl) {
      quickAdState.botDirectUrl = sanitizeDirectBotUrl(data.card.brandUrl);
    }

    const statusKey = normalizedPreview.isPrivateFallback
      ? 'quick_ad_status_fallback'
      : 'quick_ad_status_ready';
    setStatus(
      translate(
        statusKey,
        normalizedPreview.isPrivateFallback
          ? 'بطاقة افتراضية'
          : 'المعاينة جاهزة',
        normalizedPreview.isPrivateFallback
          ? 'Default card'
          : 'Preview ready'
      ),
      false
    );
    updateLiveCardPreview();
    return data;
  } catch (err) {
    if (err?.name === 'AbortError' || isStale()) return null;

    const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    const errorCode = isTimeout ? 'PREVIEW_TIMEOUT' : 'NETWORK_ERROR';
    const errorKey = isTimeout ? 'quick_ad_err_preview_timeout' : 'quick_ad_err_preview_generic';
    const fallbackMsg = isTimeout
      ? translate(
          'quick_ad_err_preview_timeout',
          'انتهت مهلة جلب المعاينة. يمكنك المتابعة بالبطاقة الافتراضية.',
          'Preview request timed out. You can continue with the default card.'
        )
      : translate(
          'quick_ad_err_preview_generic',
          'تعذر جلب معاينة الرابط حالياً. يمكنك المتابعة بالبطاقة الافتراضية.',
          'Could not fetch link preview right now. You can continue with the default card.'
        );

    applyFallbackPreview(effectiveTargetUrl, customCtaLabel, 'network_error', errorCode, errorKey, fallbackMsg, true);
    return null;
  } finally {
    if (activeAbortController === controller) {
      activeAbortController = null;
    }
    if (seq === requestSeq) {
      quickAdState.loading = false;
    }
  }
}

export function openNewCampaignChooser() {
  const backdrop = document.getElementById('ad-format-chooser-modal');
  if (!backdrop) {
    onStandardModeSelected?.();
    return;
  }
  backdrop.classList.remove('hidden');
  backdrop.hidden = false;
  syncChooserSurfaceTheme(backdrop);
}

export function closeNewCampaignChooser() {
  const backdrop = document.getElementById('ad-format-chooser-modal');
  if (backdrop) {
    backdrop.classList.add('hidden');
    backdrop.hidden = true;
  }
}

export function openQuickAdStep1() {
  closeNewCampaignChooser();
  quickAdState.active = true;
  quickAdState.step = 1;

  const section = document.getElementById('quick-ad-step1-container');
  const urlInput = document.getElementById('quick-ad-target-url');
  const ctaSelect = document.getElementById('quick-ad-cta-select');

  renderCtaOptions(ctaSelect);
  syncCustomCtaInputVisibility();
  if (urlInput && document.activeElement !== urlInput) {
    urlInput.value = quickAdState.targetUrl || '';
  }
  updateLiveCardPreview();

  if (section) {
    section.classList.remove('hidden');
    section.hidden = false;
    section.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  if (quickAdState.targetUrl) {
    requestQuickAdPreview(quickAdState.targetUrl);
  }
}

export function hideQuickAdStep1() {
  const section = document.getElementById('quick-ad-step1-container');
  if (section) {
    section.classList.add('hidden');
    section.hidden = true;
  }
}

export function resetQuickAdState() {
  clearTimeout(debounceTimer);
  debounceTimer = null;
  requestSeq += 1;
  if (activeAbortController) {
    activeAbortController.abort();
    activeAbortController = null;
  }

  quickAdState.active = false;
  quickAdState.step = 1;
  quickAdState.targetUrl = '';
  quickAdState.ctaKey = 'open_app';
  quickAdState.customCtaLabel = '';
  quickAdState.preview = null;
  quickAdState.cardPayload = null;
  quickAdState.loading = false;
  quickAdState.errorKey = '';
  quickAdState.errorCode = '';
  quickAdState.status = null;
  lastRequestedUrlNormalized = '';

  const ctaSelect = document.getElementById('quick-ad-cta-select');
  renderCtaOptions(ctaSelect);
  syncCustomCtaInputVisibility();
  setStatus('');
  hideQuickAdStep1();
  updateLiveCardPreview();
}

export function getQuickAdSubmissionPayload() {
  if (!quickAdState.active) return null;
  const normalizedUrl = normalizeTargetUrlForPreview(quickAdState.targetUrl);
  const safeUrl = sanitizeHttpUrl(normalizedUrl);
  if (safeUrl === '#') return null;

  const normalizedPreview = normalizeClientPreview(quickAdState.preview, safeUrl);
  const mediaUrl = normalizedPreview.mediaUrl;
  const customCtaLabel = String(quickAdState.customCtaLabel || '').trim() || null;

  return {
    ad_format: 'quick_ad',
    target_url: safeUrl,
    cta_key: quickAdState.ctaKey,
    custom_cta_label: customCtaLabel,
    customCtaLabel,
    media_url: mediaUrl,
    media_type: mediaUrl ? 'photo' : null,
    preview_payload: normalizedPreview,
    quick_ad_card: quickAdState.cardPayload
      ? {
          ...quickAdState.cardPayload,
          ctaKey: quickAdState.ctaKey,
          customCtaLabel,
          preview: normalizedPreview,
          telegram: quickAdState.cardPayload.telegram
            ? {
                ...quickAdState.cardPayload.telegram,
                photoUrl: mediaUrl,
              }
            : undefined,
        }
      : null,
  };
}

function handleCustomCtaChangeOrInput(event) {
  if (isSyncingCustomInput) return;
  quickAdState.customCtaLabel = String(event.target.value || '').slice(0, 40);
  updateLiveCardPreview();
}

function refreshQuickAdLanguageUi() {
  const currentSelect = document.getElementById('quick-ad-cta-select');
  renderCtaOptions(currentSelect);
  syncCustomCtaInputVisibility();
  updateLiveCardPreview();
  syncChooserSurfaceTheme(document.getElementById('ad-format-chooser-modal'));
}

export function initQuickAdModule(hooks = {}) {
  onStandardModeSelected = hooks.onStandardModeSelected || null;
  onQuickAdStep1Confirmed = hooks.onQuickAdStep1Confirmed || null;

  const chooserBackdrop = document.getElementById('ad-format-chooser-modal');
  const closeChooserBtn = document.getElementById('btn-close-ad-format-chooser');
  const chooseStandardBtn = document.getElementById('btn-choose-standard-ad');
  const chooseQuickAdBtn = document.getElementById('btn-choose-quick-ad');
  const urlInput = document.getElementById('quick-ad-target-url');
  const ctaSelect = document.getElementById('quick-ad-cta-select');
  const customCtaInput = document.getElementById('quick-ad-custom-cta-input');
  const nextStepBtn = document.getElementById('btn-camp-step1-next');

  renderCtaOptions(ctaSelect);
  syncCustomCtaInputVisibility();
  syncChooserSurfaceTheme(chooserBackdrop);

  if (!listenersBound) {
    listenersBound = true;

    closeChooserBtn?.addEventListener('click', closeNewCampaignChooser);
    chooserBackdrop?.addEventListener('click', (event) => {
      if (event.target === chooserBackdrop) closeNewCampaignChooser();
    });

    chooseStandardBtn?.addEventListener('click', () => {
      closeNewCampaignChooser();
      resetQuickAdState();
      onStandardModeSelected?.();
    });

    chooseQuickAdBtn?.addEventListener('click', () => {
      openQuickAdStep1();
    });

    urlInput?.addEventListener('input', (event) => {
      const val = event.target.value;
      const normalized = normalizeUrlForComparison(val);
      if (lastRequestedUrlNormalized && normalized !== lastRequestedUrlNormalized) {
        quickAdState.preview = null;
        quickAdState.cardPayload = null;
      }
      quickAdState.targetUrl = val;
      updateLiveCardPreview();

      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        requestQuickAdPreview(val, { forceRefresh: true });
      }, 420);
    });

    ctaSelect?.addEventListener('change', (event) => {
      if (isRenderingCtaOptions) return;
      quickAdState.ctaKey = event.target.value || 'open_app';
      syncCustomCtaInputVisibility();
      updateLiveCardPreview();
    });

    customCtaInput?.addEventListener('change', handleCustomCtaChangeOrInput);
    customCtaInput?.addEventListener('input', handleCustomCtaChangeOrInput);

    nextStepBtn?.addEventListener('click', async () => {
      if (!quickAdState.active) return;
      const currentUrl = (urlInput?.value || quickAdState.targetUrl || '').trim();
      const normalizedUrl = normalizeTargetUrlForPreview(currentUrl);
      const safeUrl = sanitizeHttpUrl(normalizedUrl);
      if (!currentUrl || safeUrl === '#') {
        setStatus(
          translate(
            'quick_ad_validation_url_required',
            'يرجى إدخال رابط مستهدف صالح (https:// أو t.me/)',
            'Please enter a valid target URL (https:// or t.me/)'
          ),
          true
        );
        urlInput?.focus();
        return;
      }

      if (!quickAdState.preview) {
        await requestQuickAdPreview(normalizedUrl);
      }

      const submission = getQuickAdSubmissionPayload();
      if (!submission) return;

      quickAdState.step = 2;
      hideQuickAdStep1();
      onQuickAdStep1Confirmed?.(submission);
    });

    document.addEventListener('tg-ads:lang-changed', refreshQuickAdLanguageUi);
    if (typeof window !== 'undefined') {
      window.addEventListener('languagechange', refreshQuickAdLanguageUi);
    }
  }

  updateLiveCardPreview();
}

export function setLanguage() {
  refreshQuickAdLanguageUi();
}
