import { i18n } from '../language/i18n.js';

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

function resolveLocaleCopy() {
  const lang = String(i18n?.currentLang || i18n?.lang || document.documentElement.lang || 'en')
    .toLowerCase()
    .split('-')[0];
  return COPY[lang] || COPY.en;
}

export function showMaintenanceScreen() {
  const locale = resolveLocaleCopy();
  document.documentElement.setAttribute('dir', locale.dir);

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

  overlay.querySelector('[data-maint-title]').textContent = locale.title;
  overlay.querySelector('[data-maint-desc]').textContent = locale.desc;
  const retryBtn = overlay.querySelector('[data-maint-retry]');
  retryBtn.textContent = locale.retry;
  retryBtn.onclick = () => window.location.reload();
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
