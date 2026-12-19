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
  { key: 'view_channel', ar: 'عرض القناة', en: 'View Channel' },
];

const DEFAULT_BOT_URL = 'https://t.me/TGAdsBot';

export const quickAdState = {
  active: false,
  step: 1,
  targetUrl: '',
  ctaKey: 'open_app',
  botDirectUrl: DEFAULT_BOT_URL,
  preview: null,
  cardPayload: null,
  loading: false,
  errorKey: '',
};

let debounceTimer = null;
let activeAbortController = null;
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

function getCtaLabel(ctaKey) {
  const lang = getLang();
  const found = DEFAULT_CTA_OPTIONS.find((item) => item.key === ctaKey) || DEFAULT_CTA_OPTIONS[1];
  return found[lang];
}

function renderCtaOptions(selectEl) {
  if (!selectEl) return;
  const lang = getLang();
  const current = quickAdState.ctaKey || 'open_app';
  selectEl.innerHTML = DEFAULT_CTA_OPTIONS.map(
    (opt) => `<option value="${opt.key}" ${opt.key === current ? 'selected' : ''}>${opt[lang]}</option>`
  ).join('');
}

function updateLiveCardPreview() {
  const mediaWrap = document.getElementById('qaPreviewMediaWrap');
  const mediaImg = document.getElementById('qaPreviewMedia');
  const brandLink = document.getElementById('qaPreviewBrandLink');
  const whatLink = document.getElementById('qaPreviewWhatLink');
  const titleEl = document.getElementById('qaPreviewTitle');
  const descEl = document.getElementById('qaPreviewDesc');
  const ctaBtn = document.getElementById('qaPreviewCtaBtn');
  const metaBtn = document.getElementById('qaPreviewMetaBtn');

  const botUrl = sanitizeDirectBotUrl(quickAdState.botDirectUrl);
  const safeTarget = sanitizeHttpUrl(quickAdState.targetUrl);
  const ctaLabel = getCtaLabel(quickAdState.ctaKey);
  const preview = quickAdState.preview;
  const mediaUrl = resolvePreviewMediaUrl(preview);

  if (brandLink) {
    brandLink.href = botUrl;
    brandLink.textContent = translate('quick_ad_brand_badge', 'TG Ads', 'TG Ads');
  }

  if (whatLink) {
    whatLink.href = botUrl;
    whatLink.textContent = translate('quick_ad_what_is_this', 'ما هذا؟', 'What is this?');
  }

  if (ctaBtn) {
    ctaBtn.href = safeTarget;
    ctaBtn.textContent = ctaLabel;
  }

  if (metaBtn) {
    metaBtn.href = botUrl;
    metaBtn.textContent = `${translate('quick_ad_brand_badge', 'TG Ads', 'TG Ads')} · ${translate('quick_ad_what_is_this', 'ما هذا؟', 'What is this?')}`;
  }

  if (mediaWrap && mediaImg) {
    if (mediaUrl) {
      mediaImg.src = mediaUrl;
      mediaImg.alt = preview?.title || 'TG Ads';
      mediaWrap.hidden = false;
    } else {
      mediaImg.removeAttribute('src');
      mediaWrap.hidden = true;
    }
  }

  if (titleEl) {
    if (preview?.title && !preview?.isPrivateFallback) {
      titleEl.textContent = preview.title;
      titleEl.hidden = false;
    } else {
      titleEl.textContent = '';
      titleEl.hidden = true;
    }
  }

  if (descEl) {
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
  }
}

function setStatus(message, isError = false) {
  const statusEl = document.getElementById('qaPreviewStatus');
  if (!statusEl) return;
  statusEl.textContent = message || '';
  statusEl.classList.toggle('is-error', Boolean(isError));
}

export async function requestQuickAdPreview(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  quickAdState.targetUrl = trimmed;
  updateLiveCardPreview();

  if (!trimmed) {
    quickAdState.preview = null;
    quickAdState.cardPayload = null;
    quickAdState.errorKey = '';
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
    const existingMediaUrl = resolvePreviewMediaUrl(quickAdState.preview);

    const response = await fetch('/api/quick-ads/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: activeAbortController.signal,
      body: JSON.stringify({
        targetUrl: trimmed,
        ctaKey: quickAdState.ctaKey,
        lang,
        preview: quickAdState.preview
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
    return null;
  } finally {
    quickAdState.loading = false;
  }
}

export function openNewCampaignChooser() {
  const backdrop = document.getElementById('newCampaignChooserModal');
  if (!backdrop) {
    onStandardModeSelected?.();
    return;
  }
  backdrop.hidden = false;
}

export function closeNewCampaignChooser() {
  const backdrop = document.getElementById('newCampaignChooserModal');
  if (backdrop) {
    backdrop.hidden = true;
  }
}

export function openQuickAdStep1() {
  closeNewCampaignChooser();
  quickAdState.active = true;
  quickAdState.step = 1;

  const section = document.getElementById('quickAdStep1Section');
  const urlInput = document.getElementById('qaTargetUrlInput');
  const ctaSelect = document.getElementById('qaCtaSelect');

  renderCtaOptions(ctaSelect);
  if (urlInput) {
    urlInput.value = quickAdState.targetUrl || '';
    urlInput.focus();
  }
  updateLiveCardPreview();

  if (section) {
    section.hidden = false;
    section.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  if (quickAdState.targetUrl) {
    requestQuickAdPreview(quickAdState.targetUrl);
  }
}

export function hideQuickAdStep1() {
  const section = document.getElementById('quickAdStep1Section');
  if (section) section.hidden = true;
}

export function resetQuickAdState() {
  quickAdState.active = false;
  quickAdState.step = 1;
  quickAdState.targetUrl = '';
  quickAdState.ctaKey = 'open_app';
  quickAdState.preview = null;
  quickAdState.cardPayload = null;
  quickAdState.errorKey = '';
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

  return {
    ad_format: 'quick_ad',
    target_url: safeUrl,
    cta_key: quickAdState.ctaKey,
    media_url: mediaUrl,
    media_type: mediaUrl ? 'photo' : null,
    preview_payload: normalizedPreview,
    quick_ad_card: quickAdState.cardPayload
      ? {
          ...quickAdState.cardPayload,
          ctaKey: quickAdState.ctaKey,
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

  const chooserBackdrop = document.getElementById('newCampaignChooserModal');
  const closeChooserBtn = document.getElementById('closeCampaignChooserBtn');
  const chooseStandardBtn = document.getElementById('chooseStandardCampaignBtn');
  const chooseQuickAdBtn = document.getElementById('chooseQuickAdBtn');
  const urlInput = document.getElementById('qaTargetUrlInput');
  const ctaSelect = document.getElementById('qaCtaSelect');
  const nextStepBtn = document.getElementById('qaNextToStep2Btn');
  const cancelQuickAdBtn = document.getElementById('qaCancelBtn');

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

  urlInput?.addEventListener('input', (event) => {
    const val = event.target.value;
    quickAdState.targetUrl = val;
    updateLiveCardPreview();

    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      requestQuickAdPreview(val);
    }, 420);
  });

  ctaSelect?.addEventListener('change', (event) => {
    quickAdState.ctaKey = event.target.value || 'open_app';
    updateLiveCardPreview();
    if (quickAdState.targetUrl.trim()) {
      requestQuickAdPreview(quickAdState.targetUrl);
    }
  });

  nextStepBtn?.addEventListener('click', async () => {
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

  cancelQuickAdBtn?.addEventListener('click', () => {
    resetQuickAdState();
  });

  document.addEventListener('tg-ads:lang-changed', () => {
    renderCtaOptions(ctaSelect);
    updateLiveCardPreview();
  });

  updateLiveCardPreview();
}
