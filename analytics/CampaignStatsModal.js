import { getAnalyticsDict } from './analytics.i18n.js';

function toAsciiDigits(value) {
  return String(value ?? '').replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 1632));
}

function formatInt(value) {
  const num = Number(value || 0);
  return toAsciiDigits(new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }).format(num));
}

function formatPercent(value) {
  const num = Number(value || 0);
  return `${toAsciiDigits(num.toFixed(2))}%`;
}

function formatCents(cents) {
  const usd = Number(cents || 0) / 100;
  return `$${toAsciiDigits(usd.toFixed(2))}`;
}

function formatUpdatedAt(isoString) {
  if (!isoString) return '--';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return '--';
  const formatted = date.toISOString().replace('T', ' ').slice(0, 16);
  return toAsciiDigits(formatted);
}

export function renderCampaignCardSummary(summary, lang = 'en', onOpenStats = null) {
  const dict = getAnalyticsDict(lang);
  const container = document.createElement('div');
  container.className = 'tg-campaign-stats-inline';

  const metrics = [
    { label: dict.impressions, value: formatInt(summary?.impressions) },
    { label: dict.clicks, value: formatInt(summary?.clicks) },
    { label: dict.spend, value: formatCents(summary?.spendCents) },
  ];

  const strip = document.createElement('div');
  strip.className = 'tg-stats-strip';

  metrics.forEach((m) => {
    const item = document.createElement('div');
    item.className = 'tg-stat-pill';
    item.innerHTML = `<span class="tg-stat-label">${m.label}</span><strong class="tg-stat-value">${m.value}</strong>`;
    strip.appendChild(item);
  });

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'tg-stats-open-btn';
  btn.textContent = dict.stats;
  btn.addEventListener('click', () => {
    if (typeof onOpenStats === 'function') {
      onOpenStats();
    }
  });

  container.appendChild(strip);
  container.appendChild(btn);
  return container;
}

export class CampaignStatsModal {
  constructor({ fetchSummary, lang = 'en' }) {
    this.fetchSummary = fetchSummary;
    this.lang = lang;
    this.campaignId = null;
    this.range = '7d';
    this.root = null;
    this.bodyEl = null;
    this.updatedEl = null;
    this.onKeyDown = this.handleKeyDown.bind(this);
  }

  setLang(lang) {
    this.lang = lang === 'ar' ? 'ar' : 'en';
  }

  handleKeyDown(event) {
    if (event.key === 'Escape') {
      this.close();
    }
  }

  open(campaignId, initialRange = '7d') {
    this.campaignId = campaignId;
    this.range = ['7d', '30d', 'all'].includes(initialRange) ? initialRange : '7d';
    this.mount();
    this.loadRange(this.range);
  }

  close() {
    document.removeEventListener('keydown', this.onKeyDown);
    if (this.root && this.root.parentNode) {
      this.root.parentNode.removeChild(this.root);
    }
    this.root = null;
    this.bodyEl = null;
    this.updatedEl = null;
  }

  mount() {
    this.close();
    const dict = getAnalyticsDict(this.lang);

    const backdrop = document.createElement('div');
    backdrop.className = 'tg-modal-backdrop';
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) this.close();
    });

    const modal = document.createElement('div');
    modal.className = 'tg-modal-card';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');

    const header = document.createElement('div');
    header.className = 'tg-modal-header';

    const title = document.createElement('h3');
    title.className = 'tg-modal-title';
    title.textContent = dict.campaignStats;

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'tg-modal-close';
    closeBtn.textContent = dict.close;
    closeBtn.addEventListener('click', () => this.close());

    header.appendChild(title);
    header.appendChild(closeBtn);

    const rangeBar = document.createElement('div');
    rangeBar.className = 'tg-range-bar';

    const ranges = [
      { key: '7d', label: dict.range7d },
      { key: '30d', label: dict.range30d },
      { key: 'all', label: dict.rangeAll },
    ];

    ranges.forEach((r) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.range = r.key;
      btn.className = `tg-range-btn ${this.range === r.key ? 'is-active' : ''}`;
      btn.textContent = r.label;
      btn.addEventListener('click', () => {
        if (this.range === r.key) return;
        this.range = r.key;
        rangeBar.querySelectorAll('.tg-range-btn').forEach((el) => {
          el.classList.toggle('is-active', el.dataset.range === r.key);
        });
        this.loadRange(r.key);
      });
      rangeBar.appendChild(btn);
    });

    const grid = document.createElement('div');
    grid.className = 'tg-metrics-grid';

    const footer = document.createElement('div');
    footer.className = 'tg-modal-footer';

    const updatedEl = document.createElement('span');
    updatedEl.className = 'tg-updated-at';
    updatedEl.textContent = `${dict.updated}: --`;
    footer.appendChild(updatedEl);

    modal.appendChild(header);
    modal.appendChild(rangeBar);
    modal.appendChild(grid);
    modal.appendChild(footer);
    backdrop.appendChild(modal);

    document.body.appendChild(backdrop);
    document.addEventListener('keydown', this.onKeyDown);

    this.root = backdrop;
    this.bodyEl = grid;
    this.updatedEl = updatedEl;
  }

  async loadRange(range) {
    if (!this.bodyEl || !this.campaignId) return;
    const dict = getAnalyticsDict(this.lang);
    this.bodyEl.innerHTML = `<div class="tg-metrics-loading">${dict.loading}</div>`;

    try {
      const res = await this.fetchSummary(this.campaignId, range);
      const data = res?.data || res || {};
      this.renderMetrics(data);
    } catch {
      this.bodyEl.innerHTML = `<div class="tg-metrics-empty">${dict.noData}</div>`;
    }
  }

  renderMetrics(data) {
    if (!this.bodyEl || !this.updatedEl) return;
    const dict = getAnalyticsDict(this.lang);

    const tiles = [
      { label: dict.impressions, value: formatInt(data.impressions) },
      { label: dict.clicks, value: formatInt(data.clicks) },
      { label: dict.ctr, value: formatPercent(data.ctr) },
      { label: dict.spend, value: formatCents(data.spendCents) },
      { label: dict.cpm, value: formatCents(data.cpmCents) },
      { label: dict.cpc, value: formatCents(data.cpcCents) },
      { label: dict.placements, value: formatInt(data.placements) },
    ];

    this.bodyEl.innerHTML = tiles
      .map(
        (t) =>
          `<div class="tg-metric-tile"><span class="tg-metric-label">${t.label}</span><strong class="tg-metric-value">${t.value}</strong></div>`
      )
      .join('');

    this.updatedEl.textContent = `${dict.updated}: ${formatUpdatedAt(data.updatedAt)}`;
  }
}
