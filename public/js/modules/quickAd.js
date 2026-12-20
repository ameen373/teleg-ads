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
};

let debounceTimer = null;
let activeAbortController = null;
let lastRequestedUrlNormalized = '';
let onStandardModeSelected = null;
let onQuickAdStep1Confirmed = null;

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

function normalizeUrlForComparison(url) {
  const safe = sanitizeHttpUrl(url);
  if (safe === '#') return String(url || '').trim().toLowerCase();
  try {
    const parsed = new URL(safe);
    parsed.hash = '';
    return parsed.toString().replace(/\/+$/, '').toLowerCase();
  } catch {
    return safe.toLowerCase();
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
  if (quickAdState.ctaKey === 'custom' && custom) {
    return custom.slice(0, 40);
  }
  const lang = getLang();
  const found =
    DEFAULT_CTA_OPTIONS.find((item) => item.key === quickAdState.ctaKey) ||
    DEFAULT_CTA_OPTIONS.find((item) => item.key === 'open_app') ||
    DEFAULT_CTA_OPTIONS[0];
  return custom && quickAdState.ctaKey === 'custom' ? custom.slice(0, 40) : found[lang];
}

function renderCtaOptions(selectEl) {
  if (!selectEl) return;
  const lang = getLang();
  const current = quickAdState.ctaKey || 'open_app';
  selectEl.innerHTML = DEFAULT_CTA_OPTIONS.map(
    (opt) => `<option value="${opt.key}" ${opt.key === current ? 'selected' : ''}>${opt[lang]}</option>`
  ).join('');
}

function syncCustomCtaInputVisibility() {
  const customInput = document.getElementById('quick-ad-custom-cta-input');
  if (!customInput) return;
  const show = quickAdState.ctaKey === 'custom';
  customInput.classList.toggle('hidden', !show);
  customInput.hidden = !show;
  if (customInput.value !== quickAdState.customCtaLabel) {
    customInput.value = quickAdState.customCtaLabel || '';
  }
}

function updateLiveCardPreview() {
  const hostEl = document.getElementById('quick-ad-live-preview');
  if (!hostEl) return;

  const botUrl = sanitizeDirectBotUrl(quickAdState.botDirectUrl);
  const safeTarget = sanitizeHttpUrl(quickAdState.targetUrl);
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

export async function requestQuickAdPreview(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  const normalizedUrl = normalizeUrlForComparison(trimmed);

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
    quickAdState.preview = null;
    quickAdState.cardPayload = null;
    quickAdState.errorKey = '';
    lastRequestedUrlNormalized = '';
    setStatus('');
    updateLiveCardPreview();
    return null;
  }

  if (activeAbortController) {
    activeAbortController.abort();
  }
  activeAbortController = new AbortController();

  quickAdState.loading = true;
  quickAdState.errorKey = '';
  setStatus(translate('quick_ad_fetching_preview', 'جاري جلب المعاينة...', 'Fetching preview...'), false);

  try {
    const lang = getLang();
    const safeTarget = sanitizeHttpUrl(trimmed);
    const sameUrlAsPreview =
      quickAdState.preview &&
      normalizeUrlForComparison(quickAdState.preview.targetUrl || quickAdState.targetUrl) === normalizedUrl;
    const existingMediaUrl = sameUrlAsPreview ? resolvePreviewMediaUrl(quickAdState.preview) : '';
    const customCtaLabel = String(quickAdState.customCtaLabel || '').trim() || null;

    const response = await fetch('/api/quick-ads/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: activeAbortController.signal,
      body: JSON.stringify({
        targetUrl: trimmed,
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

    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) {
      quickAdState.preview = null;
      quickAdState.cardPayload = null;
      quickAdState.errorKey = data.errorKey || 'quick_ad_err_invalid_url';
      setStatus(
        translate(quickAdState.errorKey, 'الرابط غير صالح أو غير مدعوم.', 'Invalid or unsupported URL.'),
        true
      );
      updateLiveCardPreview();
      return null;
    }

    const normalizedPreview = normalizeClientPreview(
      data.preview || data.card?.preview || null,
      safeTarget !== '#' ? safeTarget : trimmed
    );

    quickAdState.preview = normalizedPreview;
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
    if (err?.name === 'AbortError') return null;
    quickAdState.errorKey = 'quick_ad_err_preview_timeout';
    setStatus(
      translate('quick_ad_err_preview_timeout', 'تعذر جلب المعاينة حالياً، يمكنك المتابعة.', 'Preview timed out; you can still continue.'),
      true
    );
    updateLiveCardPreview();
    return null;
  } finally {
    quickAdState.loading = false;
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
  if (urlInput) {
    urlInput.value = quickAdState.targetUrl || '';
    urlInput.focus();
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
  quickAdState.active = false;
  quickAdState.step = 1;
  quickAdState.targetUrl = '';
  quickAdState.ctaKey = 'open_app';
  quickAdState.customCtaLabel = '';
  quickAdState.preview = null;
  quickAdState.cardPayload = null;
  quickAdState.errorKey = '';
  lastRequestedUrlNormalized = '';
  syncCustomCtaInputVisibility();
  setStatus('');
  hideQuickAdStep1();
  updateLiveCardPreview();
}

export function getQuickAdSubmissionPayload() {
  if (!quickAdState.active) return null;
  const safeUrl = sanitizeHttpUrl(quickAdState.targetUrl);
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

  renderCtaOptions(ctaSelect);
  syncCustomCtaInputVisibility();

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
    quickAdState.ctaKey = event.target.value || 'open_app';
    syncCustomCtaInputVisibility();
    updateLiveCardPreview();
    if (quickAdState.targetUrl.trim()) {
      requestQuickAdPreview(quickAdState.targetUrl);
    }
  });

  customCtaInput?.addEventListener('input', (event) => {
    quickAdState.customCtaLabel = String(event.target.value || '').slice(0, 40);
    updateLiveCardPreview();
  });

  nextStepBtn?.addEventListener('click', async () => {
    if (!quickAdState.active) return;
    const currentUrl = (urlInput?.value || quickAdState.targetUrl || '').trim();
    const safeUrl = sanitizeHttpUrl(currentUrl);
    if (!currentUrl || safeUrl === '#') {
      setStatus(
        translate('quick_ad_err_url_required', 'يرجى إدخال رابط مستهدف صحيح أولاً.', 'Please enter a valid target URL first.'),
        true
      );
      urlInput?.focus();
      return;
    }

    if (!quickAdState.preview) {
      await requestQuickAdPreview(currentUrl);
    }

    const submission = getQuickAdSubmissionPayload();
    if (!submission) return;

    quickAdState.step = 2;
    hideQuickAdStep1();
    onQuickAdStep1Confirmed?.(submission);
  });

  document.addEventListener('tg-ads:lang-changed', () => {
    renderCtaOptions(ctaSelect);
    updateLiveCardPreview();
  });

  updateLiveCardPreview();
}
