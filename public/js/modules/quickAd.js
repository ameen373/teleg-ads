// ============================================================================
// TG Ads Frontend Module: Quick Ad Chooser & Step 1 Live Sponsored Card
// Keeps state isolated from standard campaigns.js while sharing Step 2 & 3 flow
// ============================================================================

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

function getLang() {
  const docLang = document.documentElement.lang || localStorage.getItem('tg_ads_lang') || 'ar';
  return docLang.toLowerCase().startsWith('en') ? 'en' : 'ar';
}

function translate(key, fallbackAr, fallbackEn) {
  const lang = getLang();
  if (typeof window.t === 'function') {
    const val = window.t(key);
    if (val && val !== key) return val;
  }
  const dict = window.TG_ADS_I18N?.[lang];
  if (dict && dict[key]) return dict[key];
  return lang === 'en' ? fallbackEn : fallbackAr;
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

/**
 * تطبيع الرابط قبل الإرسال إلى /api/quick-ads/preview:
 * - يضيف https:// إذا لم يوجد بروتوكول.
 * - يحول http:// إلى https:// عند الإمكان (باستثناء النطاقات المحلية الصريحة إن لزم، مع إبقاء التحقق آمناً).
 * - يزيل الفراغات والـ hash غير الضروري للمقارنة الموحدة.
 */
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
  return {
    sourceType: String(src.sourceType || (mediaUrl ? 'og_media' : 'fallback_private')),
    isPrivateFallback: Boolean(src.isPrivateFallback ?? !mediaUrl),
    title: String(src.title || host).slice(0, 140),
    description: String(src.description || '').slice(0, 260),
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
    return custom ? custom.slice(0, 40) : translate('quick_ad_cta_custom', 'زر مخصص', 'Custom Button');
  }
  const lang = getLang();
  const found =
    DEFAULT_CTA_OPTIONS.find((item) => item.key === quickAdState.ctaKey) ||
    DEFAULT_CTA_OPTIONS.find((item) => item.key === 'open_app') ||
    DEFAULT_CTA_OPTIONS[0];
  return found[lang];
}

function renderCtaOptions(selectEl) {
  if (!selectEl) return;
  const lang = getLang();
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
        optionEl.textContent = opt[lang];
        optionEl.selected = opt.key === current;
        fragment.appendChild(optionEl);
      }
      selectEl.replaceChildren(fragment);
    } else {
      for (const optionEl of selectEl.options) {
        const item = DEFAULT_CTA_OPTIONS.find((o) => o.key === optionEl.value);
        if (item) optionEl.textContent = item[lang];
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
  const brandText = translate('quick_ad_brand_badge', 'TG Ads', 'TG Ads');
  const whatText = translate('quick_ad_what_is_this', 'ما هذا؟', 'What is this?');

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

  const whatLink = document.createElement('a');
  whatLink.className = 'quick-ad-what-link';
  whatLink.href = botUrl;
  whatLink.target = '_blank';
  whatLink.rel = 'noopener noreferrer';
  whatLink.textContent = whatText;

  header.append(brandLink, whatLink);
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

  if (preview?.title && !preview?.isPrivateFallback) {
    const titleEl = document.createElement('div');
    titleEl.className = 'quick-ad-card-title';
    titleEl.textContent = preview.title;
    body.appendChild(titleEl);
  }

  const descEl = document.createElement('div');
  descEl.className = 'quick-ad-card-desc';
  if (preview?.description) {
    descEl.textContent = preview.description;
  } else if (preview?.isPrivateFallback) {
    descEl.textContent = translate(
      'quick_ad_private_fallback_desc',
      'بطاقة رابط مباشر بدون نص إضافي.',
      'Direct destination link card.'
    );
  } else {
    descEl.textContent = translate(
      'quick_ad_preview_placeholder',
      'أدخل الرابط المستهدف لعرض المعاينة الحية تلقائياً.',
      'Enter a target URL to load the live card preview.'
    );
  }
  body.appendChild(descEl);

  const footer = document.createElement('div');
  footer.className = 'quick-ad-card-footer';

  const ctaBtn = document.createElement('a');
  ctaBtn.className = 'primary-btn btn-sm quick-ad-cta-btn';
  ctaBtn.href = safeTarget;
  ctaBtn.target = '_blank';
  ctaBtn.rel = 'noopener noreferrer';
  ctaBtn.textContent = ctaLabel;

  const metaBtn = document.createElement('a');
  metaBtn.className = 'quick-ad-meta-link';
  metaBtn.href = botUrl;
  metaBtn.target = '_blank';
  metaBtn.rel = 'noopener noreferrer';
  metaBtn.textContent = `${brandText} · ${whatText}`;

  footer.append(ctaBtn, metaBtn);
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

function applyFallbackPreview(safeTargetUrl, customCtaLabel, statusCode, errorCode, errorKey, message) {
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

  setStatus(message, false);
  updateLiveCardPreview();
}

export async function requestQuickAdPreview(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  const normalizedForRequest = normalizeTargetUrlForPreview(trimmed);
  const normalizedUrl = normalizeUrlForComparison(normalizedForRequest);

  if (lastRequestedUrlNormalized && normalizedUrl !== lastRequestedUrlNormalized) {
    if (quickAdState.preview) {
      quickAdState.preview = {
        ...quickAdState.preview,
        mediaUrl: null,
        photoUrl: null,
        mediaType: 'none',
      };
    }
    if (quickAdState.cardPayload) {
      quickAdState.cardPayload = {
        ...quickAdState.cardPayload,
        preview: quickAdState.preview,
        telegram: quickAdState.cardPayload.telegram
          ? { ...quickAdState.cardPayload.telegram, photoUrl: null }
          : undefined,
      };
    }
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

  try {
    const sameUrlAsPreview =
      quickAdState.preview &&
      normalizeUrlForComparison(quickAdState.preview.targetUrl || quickAdState.targetUrl) === normalizedUrl;
    const existingMediaUrl = sameUrlAsPreview ? resolvePreviewMediaUrl(quickAdState.preview) : '';

    const response = await fetch('/api/quick-ads/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        targetUrl: normalizedForRequest || trimmed,
        ctaKey: quickAdState.ctaKey,
        customCtaLabel,
        lang,
        preview: sameUrlAsPreview && quickAdState.preview
          ? {
              ...quickAdState.preview,
              mediaUrl: existingMediaUrl || null,
              photoUrl: existingMediaUrl || null,
            }
          : undefined,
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
      applyFallbackPreview(effectiveTargetUrl, customCtaLabel, response.status, errorCode, errorKey, fallbackMsg);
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
          ? 'تم تجهيز بطاقة افتراضية نظيفة للرابط.'
          : 'تم تحديث المعاينة الحية بنجاح.',
        normalizedPreview.isPrivateFallback
          ? 'Clean fallback card ready for this link.'
          : 'Live preview updated.'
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
          'تعذر جلب المعاينة ضمن المهلة المحددة، يمكنك المتابعة بالبطاقة الافتراضية.',
          'Preview timed out; you can continue with the default card.'
        )
      : translate(
          'quick_ad_err_preview_generic',
          'تعذر جلب المعاينة حالياً بسبب مشكلة في الشبكة، يمكنك المتابعة بالبطاقة الافتراضية.',
          'Unable to fetch preview due to a network error; you can continue with the default card.'
        );

    applyFallbackPreview(effectiveTargetUrl, customCtaLabel, 'network_error', errorCode, errorKey, fallbackMsg);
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
      if (lastRequestedUrlNormalized && normalized !== lastRequestedUrlNormalized && quickAdState.preview) {
        quickAdState.preview = {
          ...quickAdState.preview,
          mediaUrl: null,
          photoUrl: null,
          mediaType: 'none',
        };
      }
      quickAdState.targetUrl = val;
      updateLiveCardPreview();

      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        requestQuickAdPreview(val);
      }, 420);
    });

    ctaSelect?.addEventListener('change', (event) => {
      if (isRenderingCtaOptions) return;
      quickAdState.ctaKey = event.target.value || 'open_app';
      syncCustomCtaInputVisibility();
      updateLiveCardPreview();
      if (quickAdState.targetUrl.trim()) {
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          requestQuickAdPreview(quickAdState.targetUrl);
        }, 120);
      }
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
          translate('quick_ad_err_url_required', 'يرجى إدخال رابط مستهدف صحيح أولاً.', 'Please enter a valid target URL first.'),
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

    document.addEventListener('tg-ads:lang-changed', () => {
      const currentSelect = document.getElementById('quick-ad-cta-select');
      renderCtaOptions(currentSelect);
      syncCustomCtaInputVisibility();
      updateLiveCardPreview();
    });
  }

  updateLiveCardPreview();
}
