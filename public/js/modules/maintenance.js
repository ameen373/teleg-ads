const COPY = {
  en: {
    title: 'Under Maintenance',
    desc: 'Service is temporarily unavailable. Please try again shortly.',
    retry: 'Retry',
    dir: 'ltr'
  },
  ar: {
    title: 'المنصة قيد الصيانة',
    desc: 'الخدمة متوقفة مؤقتًا لإجراء الصيانة. يرجى المحاولة بعد قليل.',
    retry: 'إعادة المحاولة',
    dir: 'rtl'
  }
};

let getCurrentLanguageFn = null;
let getLangFn = null;
let i18nLoadPromise = null;

function ensureI18nHelpers() {
  if (i18nLoadPromise) return i18nLoadPromise;

  i18nLoadPromise = (async () => {
    try {
      const mod = await import('../language/i18n.js');
      if (typeof mod?.getCurrentLanguage === 'function') {
        getCurrentLanguageFn = mod.getCurrentLanguage;
      }
      if (typeof mod?.getLang === 'function') {
        getLangFn = mod.getLang;
      }
    } catch {
      // Keep safe fallbacks if language module cannot be loaded
    }
  })();

  return i18nLoadPromise;
}

// Kick off non-blocking load on module evaluation
void ensureI18nHelpers();

function resolveLanguageValue() {
  try {
    if (typeof getCurrentLanguageFn === 'function') {
      const val = getCurrentLanguageFn();
      if (val) return val;
    }
  } catch {
    // Ignore helper errors
  }

  try {
    if (typeof getLangFn === 'function') {
      const val = getLangFn();
      if (val) return val;
    }
  } catch {
    // Ignore helper errors
  }

  const globalI18n = typeof window !== 'undefined' ? window.i18n : undefined;
  return (
    globalI18n?.currentLang ||
    globalI18n?.lang ||
    document.documentElement.lang ||
    'en'
  );
}

function resolveLocaleCopy() {
  const lang = String(resolveLanguageValue())
    .toLowerCase()
    .split('-')[0];
  return COPY[lang] || COPY.en;
}

function applyLocaleToOverlay(overlay) {
  const locale = resolveLocaleCopy();
  document.documentElement.setAttribute('dir', locale.dir);

  const titleEl = overlay.querySelector('[data-maint-title]');
  const descEl = overlay.querySelector('[data-maint-desc]');
  const retryBtn = overlay.querySelector('[data-maint-retry]');

  if (titleEl) titleEl.textContent = locale.title;
  if (descEl) descEl.textContent = locale.desc;
  if (retryBtn) {
    retryBtn.textContent = locale.retry;
    retryBtn.onclick = () => window.location.reload();
  }
}

export function showMaintenanceScreen() {
  let overlay = document.getElementById('tg-maintenance-overlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'tg-maintenance-overlay';
    overlay.className = 'tg-maint-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.innerHTML = `
      <div class="tg-maint-card">
        <h1 class="tg-maint-title" data-maint-title></h1>
        <p class="tg-maint-desc" data-maint-desc></p>
        <button type="button" class="tg-maint-btn" data-maint-retry></button>
      </div>
    `;
    document.body.appendChild(overlay);
  }

  applyLocaleToOverlay(overlay);

  // Refresh locale once helpers finish loading if the overlay is still mounted
  void ensureI18nHelpers().then(() => {
    const currentOverlay = document.getElementById('tg-maintenance-overlay');
    if (currentOverlay) {
      applyLocaleToOverlay(currentOverlay);
    }
  });
}

export function hideMaintenanceScreen() {
  document.getElementById('tg-maintenance-overlay')?.remove();
}

export function handleApiMaintenanceResponse(status, payload) {
  if (status === 503 || payload?.maintenance === true || payload?.code === 'MAINTENANCE_MODE') {
    showMaintenanceScreen();
    return true;
  }
  return false;
}
