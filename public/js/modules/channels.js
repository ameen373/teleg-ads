import { t, getLang } from "/js/language/i18n.js";
import { showToast, showOnlyPanel, activateSection } from "/js/modules/ui.js";
import {
  fetchLiveStats,
  fetchMyChannels,
  updateChannelSettings
} from "/js/modules/api.js";

const LIVE_STATS_INTERVAL_MS = 60 * 1000;
const UNCONFIGURED_CHANNEL_STATUSES = new Set(["awaiting_setup", "discovered"]);
const PASSIVE_SYNC_OPTIONS = Object.freeze({ forceSync: false });
const FORCE_SYNC_OPTIONS = Object.freeze({ forceSync: true });

let activeUserId = null;
let activeBotUsername = "adTelega_bot";
const expandedChannelIds = new Set();

let latestChannelsState = {
  channels: [],
  preselectedCampaignChannelIds: [],
  liveStats: null,
  lastSyncedAt: null
};

let globalLiveStatsIntervalId = null;
let globalLanguageWatcherIntervalId = null;
let lastObservedLang = null;

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeTranslate(key, fallback = "", params = null) {
  try {
    if (typeof t === "function") {
      const result = params ? t(key, params) : t(key);
      if (typeof result === "string" && result.trim() !== "" && result !== key) {
        return result;
      }
    }
  } catch {
    // تجاهل أخطاء الترجمة واستخدام القيمة الاحتياطية
  }
  if (typeof fallback === "string" && params && typeof params === "object") {
    return Object.entries(params).reduce(
      (acc, [k, v]) => acc.replace(new RegExp(`\\{${k}\\}`, "g"), String(v ?? "")),
      fallback
    );
  }
  return fallback;
}

function getErrorMessage(err) {
  if (!err) return safeTranslate("error_generic", "Error");
  if (typeof err === "string") return err;
  if (typeof err.message === "string" && err.message.trim() !== "") {
    return err.message;
  }
  return safeTranslate("error_generic", "Error");
}

function getStatusBadge(status) {
  const map = {
    approved: {
      label: safeTranslate("statusApproved", "Approved"),
      cls: "status-approved"
    },
    pending_admin: {
      label: safeTranslate("statusPendingAdmin", "Pending Review"),
      cls: "status-pending_admin"
    },
    pending_review: {
      label: safeTranslate("statusPendingAdmin", "Pending Review"),
      cls: "status-pending_admin"
    },
    awaiting_setup: {
      label: safeTranslate("statusAwaitingSetup", "Awaiting Setup"),
      cls: "status-awaiting_setup"
    },
    discovered: {
      label: safeTranslate("statusAwaitingSetup", "Awaiting Setup"),
      cls: "status-awaiting_setup"
    },
    permission_lost: {
      label: safeTranslate("statusPermissionLost", "Bot Permission Lost"),
      cls: "status-permission_lost"
    },
    rejected: {
      label: safeTranslate("statusRejected", "Rejected"),
      cls: "status-rejected"
    }
  };
  return (
    map[status] || {
      label: safeTranslate("statusActive", "Active"),
      cls: "status-pending_admin"
    }
  );
}

function getCategoryLabel(categoryId) {
  if (!categoryId) return safeTranslate("notSpecified", "Not specified");
  const lang = typeof getLang === "function" ? getLang() : "ar";
  const found = (window.__TELEGA_META__?.categories || []).find(
    (c) =>
      c.id === categoryId ||
      c.name === categoryId ||
      c.ar === categoryId ||
      c.en === categoryId
  );
  if (!found) return String(categoryId ?? "");
  return lang === "ar" ? found.ar || found.name : found.en || found.name;
}

function isBotAdminInChannel(ch) {
  return Boolean(ch?.botHasAdmin ?? ch?.botIsAdmin);
}

function isUnconfiguredChannel(ch) {
  const status = String(ch?.status || "").trim();
  return UNCONFIGURED_CHANNEL_STATUSES.has(status);
}

function isRegisteredChannel(ch) {
  return Boolean(ch) && !isUnconfiguredChannel(ch);
}

function getChannelId(ch) {
  return String(ch?.id ?? ch?.chatId ?? "");
}

function getChannelDisplayTitle(ch, includeChatId = false) {
  return ch?.title || ch?.username || (includeChatId ? ch?.chatId : "") || "";
}

function getChannelUsernameText(ch) {
  return ch?.username ? `@${String(ch.username).replace(/^@/, "")}` : "";
}

function getChannelSubscribersCount(ch) {
  return Number.isFinite(Number(ch?.subscribers)) ? Number(ch.subscribers) : 0;
}

function getChannelViewsDelivered(ch) {
  const val = ch?.totalViewsDelivered ?? ch?.viewsDelivered ?? ch?.totalViews ?? 0;
  const num = Number(val);
  return Number.isFinite(num) ? Math.max(0, Math.round(num)) : 0;
}

function getChannelEarnedUsd(ch) {
  const val = ch?.totalEarned ?? ch?.totalEarnedUsd ?? ch?.earnedUsd ?? 0;
  const num = Number(val);
  return Number.isFinite(num) ? num : 0;
}

function getChannelCpmPrice(ch) {
  const raw = ch?.cpmPrice ?? ch?.cpm ?? ch?.pricePer1k ?? null;
  if (raw === undefined || raw === null || raw === "") return null;
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function formatIntegerViews(views) {
  const safeInt = Number.isFinite(Number(views))
    ? Math.max(0, Math.round(Number(views)))
    : 0;
  try {
    return safeInt.toLocaleString("en-US", { maximumFractionDigits: 0 });
  } catch {
    return String(safeInt);
  }
}

function formatExactUsd(amount) {
  const num = Number(amount);
  const safeNum = Number.isFinite(num) ? num : 0;
  if (safeNum === 0) return "$0.000000";
  const absVal = Math.abs(safeNum);
  const sign = safeNum < 0 ? "-" : "";
  if (absVal < 0.01) {
    return `${sign}$${absVal.toFixed(6)}`;
  }
  return `${sign}$${absVal.toFixed(6).replace(/0+$/, "").replace(/\.$/, "") || "0.000000"}`;
}

function formatShortUsd(amount) {
  const num = Number(amount);
  const safeNum = Number.isFinite(num) ? num : 0;
  return `$${safeNum.toFixed(2)}`;
}

function formatSyncClock(timestampMs) {
  const date = timestampMs ? new Date(timestampMs) : new Date();
  if (Number.isNaN(date.getTime())) return "--:--";
  try {
    const lang = typeof getLang === "function" ? getLang() : "ar";
    return date.toLocaleTimeString(lang === "ar" ? "ar-EG" : "en-US", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit"
    });
  } catch {
    const hh = String(date.getHours()).padStart(2, "0");
    const mm = String(date.getMinutes()).padStart(2, "0");
    const ss = String(date.getSeconds()).padStart(2, "0");
    return `${hh}:${mm}:${ss}`;
  }
}

function getValidChannelPhotoUrl(ch) {
  const rawUrl =
    ch?.photoUrl ||
    ch?.photo ||
    ch?.photo_url ||
    ch?.avatar ||
    ch?.avatarUrl ||
    ch?.image ||
    "";
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed) return "";
  if (/^(https?:\/\/|data:image\/|\/)/i.test(trimmed)) {
    return trimmed;
  }
  return "";
}

function getChannelAvatarInitial(ch) {
  const title = String(getChannelDisplayTitle(ch, false) || "").trim();
  const cleanTitle = title.replace(/^@/, "");
  if (cleanTitle) {
    return Array.from(cleanTitle)[0].toUpperCase();
  }
  return "📺";
}

function renderChannelAvatarHtml(ch, titleText) {
  const safeTitle = escapeHtml(titleText || safeTranslate("channelLabel", "Channel"));
  const initial = escapeHtml(getChannelAvatarInitial(ch));
  const photoUrl = getValidChannelPhotoUrl(ch);

  if (!photoUrl) {
    return `
      <div class="channel-avatar-wrap">
        <div class="channel-avatar channel-avatar-fallback" aria-label="${safeTitle}">${initial}</div>
      </div>
    `;
  }

  const safeSrc = escapeHtml(photoUrl);
  return `
    <div class="channel-avatar-wrap">
      <img
        src="${safeSrc}"
        alt="${safeTitle}"
        class="channel-avatar"
        loading="lazy"
        onerror="this.style.display='none'; if (this.nextElementSibling) this.nextElementSibling.style.display='flex';"
      />
      <div class="channel-avatar channel-avatar-fallback" style="display:none;" aria-hidden="true">${initial}</div>
    </div>
  `;
}

function buildPublishHereButtonHtml(ch, safeId, buttonClass) {
  if (!(ch?.status === "approved" && isBotAdminInChannel(ch))) return "";
  const publishHereText = escapeHtml(safeTranslate("btnPublishHere", "Publish Here"));
  return `<button type="button" class="${buttonClass}" data-channel-id="${safeId}">${publishHereText}</button>`;
}

function bindOnceListener(el, boundAttr, eventName, handler) {
  if (!el || el.dataset[boundAttr]) return;
  el.dataset[boundAttr] = "true";
  el.addEventListener(eventName, handler);
}

function resolveTelegramInitData() {
  try {
    const tgInitData = window.Telegram?.WebApp?.initData;
    if (typeof tgInitData === "string" && tgInitData.trim() !== "") {
      return tgInitData.trim();
    }
  } catch {
    // تجاهل أخطاء الوصول إلى Telegram WebApp
  }
  try {
    if (typeof window.__TELEGA_INIT_DATA__ === "string" && window.__TELEGA_INIT_DATA__.trim() !== "") {
      return window.__TELEGA_INIT_DATA__.trim();
    }
    const stored = sessionStorage.getItem("telega_ads_init_data") || localStorage.getItem("telega_ads_init_data");
    if (typeof stored === "string" && stored.trim() !== "") {
      return stored.trim();
    }
  } catch {
    // تجاهل أخطاء التخزين المحلي
  }
  return "";
}

function getAuthHeaders(userId = "") {
  const headers = { "Content-Type": "application/json" };
  const initData = resolveTelegramInitData();
  if (initData) {
    headers["X-Telegram-Init-Data"] = initData;
    headers["x-telegram-init-data"] = initData;
  }
  if (userId) {
    headers["x-user-id"] = String(userId);
  }
  return headers;
}

function computePublisherMetrics(channels = [], liveStats = null) {
  const registered = (Array.isArray(channels) ? channels : []).filter(isRegisteredChannel);

  let sumViews = 0;
  let sumEarned = 0;
  let cpmSum = 0;
  let cpmCount = 0;
  let approvedOrActiveCount = 0;

  registered.forEach((ch) => {
    sumViews += getChannelViewsDelivered(ch);
    sumEarned += getChannelEarnedUsd(ch);
    const cpm = getChannelCpmPrice(ch);
    if (cpm !== null) {
      cpmSum += cpm;
      cpmCount += 1;
    }
    const st = String(ch?.status || "").toLowerCase();
    if (st === "approved" || st === "active") {
      approvedOrActiveCount += 1;
    }
  });

  const payloadViewsRaw =
    liveStats?.totalViewsDelivered ??
    liveStats?.totalViews ??
    liveStats?.viewsDelivered ??
    liveStats?.publisherViews ??
    null;
  const payloadViews =
    payloadViewsRaw !== null && Number.isFinite(Number(payloadViewsRaw))
      ? Math.max(0, Math.round(Number(payloadViewsRaw)))
      : null;

  const totalViews =
    payloadViews !== null && payloadViews > 0 ? payloadViews : sumViews > 0 ? sumViews : (payloadViews ?? 0);

  const payloadEarnedRaw =
    liveStats?.totalEarned ??
    liveStats?.totalEarnedUsd ??
    liveStats?.publisherEarnings ??
    liveStats?.earnedUsd ??
    null;
  const payloadEarned =
    payloadEarnedRaw !== null && Number.isFinite(Number(payloadEarnedRaw))
      ? Number(payloadEarnedRaw)
      : null;

  const totalEarned =
    payloadEarned !== null && payloadEarned > 0
      ? payloadEarned
      : sumEarned > 0
        ? sumEarned
        : (payloadEarned ?? 0);

  const avgEcpmRaw =
    liveStats?.avgEcpm ??
    liveStats?.averageEcpm ??
    liveStats?.avgCpm ??
    null;
  const avgEcpm =
    avgEcpmRaw !== null && Number.isFinite(Number(avgEcpmRaw)) && Number(avgEcpmRaw) > 0
      ? Number(avgEcpmRaw)
      : cpmCount > 0
        ? cpmSum / cpmCount
        : totalViews > 0 && totalEarned > 0
          ? (totalEarned / totalViews) * 1000
          : 0;

  const singleViewExact =
    totalViews > 0
      ? totalEarned / totalViews
      : avgEcpm > 0
        ? avgEcpm / 1000
        : 0;

  const returnRateRaw =
    liveStats?.returnRate ??
    liveStats?.retentionRate ??
    liveStats?.viewReturnRate ??
    null;
  const returnRatePct =
    returnRateRaw !== null && Number.isFinite(Number(returnRateRaw))
      ? Math.min(100, Math.max(0, Number(returnRateRaw) <= 1 ? Number(returnRateRaw) * 100 : Number(returnRateRaw)))
      : registered.length > 0
        ? Math.min(100, Math.round((approvedOrActiveCount / registered.length) * 100))
        : 0;

  return {
    totalViews,
    totalEarned,
    avgEcpm,
    singleViewExact,
    returnRatePct,
    registeredCount: registered.length,
    approvedOrActiveCount,
    channels: registered
  };
}

function ensurePublisherBoardStructure(boardEl) {
  if (!boardEl) return;

  if (!document.getElementById("publisher-kpi-grid")) {
    const kpiGrid = document.createElement("div");
    kpiGrid.id = "publisher-kpi-grid";
    kpiGrid.className = "stats-grid mb-12";
    kpiGrid.innerHTML = `
      <div class="stat-card glass-panel">
        <span class="stat-label" data-i18n="totalImpressionsViewsLabel">${escapeHtml(
          safeTranslate("totalImpressionsViewsLabel", "Total Views")
        )}</span>
        <strong class="stat-value" id="pub-stat-total-views">0</strong>
        <small class="hint-text" id="pub-stat-single-view">${escapeHtml(
          safeTranslate("singleViewHighlightLabel", "Single View Value (1 view)")
        )}: $0.000000</small>
      </div>
      <div class="stat-card glass-panel">
        <span class="stat-label" data-i18n="totalPublisherEarningsLabel">${escapeHtml(
          safeTranslate("totalPublisherEarningsLabel", "Total Channel Earnings")
        )}</span>
        <strong class="stat-value highlight-success" id="pub-stat-total-earned">$0.000000</strong>
        <small class="hint-text" id="pub-stat-exact-earnings" data-i18n="exactPrecisionLabel">${escapeHtml(
          safeTranslate("exactPrecisionLabel", "Exact Value (Up to 6 decimals)")
        )}</small>
      </div>
      <div class="stat-card glass-panel">
        <span class="stat-label" data-i18n="avgEcpmLabel">${escapeHtml(
          safeTranslate("avgEcpmLabel", "Avg. eCPM")
        )}</span>
        <strong class="stat-value" id="pub-stat-avg-ecpm">$0.00 / 1K</strong>
        <small class="hint-text" id="pub-stat-active-channels">0</small>
      </div>
      <div class="stat-card glass-panel">
        <span class="stat-label" data-i18n="returnRateLabel">${escapeHtml(
          safeTranslate("returnRateLabel", "Return Rate")
        )}</span>
        <strong class="stat-value" id="pub-stat-return-rate">0%</strong>
        <small class="hint-text" data-i18n="autoSyncEveryMinuteLabel">${escapeHtml(
          safeTranslate("autoSyncEveryMinuteLabel", "Auto-sync every 1 minute (1m)")
        )}</small>
      </div>
    `;
    boardEl.appendChild(kpiGrid);
  }

  if (!document.getElementById("publisher-performance-summary")) {
    const summaryEl = document.createElement("div");
    summaryEl.id = "publisher-performance-summary";
    summaryEl.className = "item-card";
    summaryEl.innerHTML = `
      <div class="item-top mb-12">
        <strong data-i18n="performanceSummaryTitle">${escapeHtml(
          safeTranslate("performanceSummaryTitle", "Performance Summary")
        )}</strong>
        <span id="publisher-performance-ratio-text" class="hint-text">0%</span>
      </div>
      <div id="publisher-visual-chart" class="cards-stack"></div>
    `;
    boardEl.appendChild(summaryEl);
  }
}

export function renderPublisherAnalyticsBoard(channels = latestChannelsState.channels, liveStats = latestChannelsState.liveStats) {
  const sectionChannels = document.getElementById("section-channels");
  if (!sectionChannels) return;

  let boardEl = document.getElementById("publisher-analytics-board");
  if (!boardEl) {
    boardEl = document.createElement("div");
    boardEl.id = "publisher-analytics-board";
    boardEl.className = "collapsible-panel glass-panel mb-12";
    boardEl.innerHTML = `
      <div class="item-top mb-12">
        <div class="row-gap">
          <strong data-i18n="publisherAnalyticsTitle">${escapeHtml(
            safeTranslate("publisherAnalyticsTitle", "Publisher Stats")
          )}</strong>
          <span id="publisher-live-badge" class="status-pill status-approved">${escapeHtml(
            safeTranslate("liveStatusBadge", "LIVE • Real-time")
          )}</span>
        </div>
        <div class="row-gap">
          <span id="publisher-sync-interval-badge" class="pill">${escapeHtml(
            safeTranslate("autoSyncInterval1mBadge", "Auto-sync 1m")
          )}</span>
          <span id="publisher-last-sync-time" class="hint-text">${escapeHtml(
            formatSyncClock(latestChannelsState.lastSyncedAt)
          )}</span>
          <button id="btn-sync-publisher-stats" class="secondary-btn btn-sm" type="button">${escapeHtml(
            safeTranslate("syncNowBtn", "Sync Now")
          )}</button>
        </div>
      </div>
    `;

    const myChannelsPanel = document.getElementById("my-channels-panel");
    const addPanel = document.getElementById("add-channel-panel");
    if (addPanel && addPanel.parentElement === sectionChannels) {
      sectionChannels.insertBefore(boardEl, addPanel);
    } else if (myChannelsPanel && myChannelsPanel.parentElement === sectionChannels) {
      sectionChannels.insertBefore(boardEl, myChannelsPanel);
    } else {
      sectionChannels.appendChild(boardEl);
    }
  }

  ensurePublisherBoardStructure(boardEl);

  const metrics = computePublisherMetrics(channels, liveStats);

  const liveBadgeEl = document.getElementById("publisher-live-badge");
  if (liveBadgeEl) {
    liveBadgeEl.textContent = safeTranslate("liveStatusBadge", "LIVE • Real-time");
  }

  const intervalBadgeEl = document.getElementById("publisher-sync-interval-badge");
  if (intervalBadgeEl) {
    intervalBadgeEl.textContent = safeTranslate("autoSyncInterval1mBadge", "Auto-sync 1m");
  }

  const lastSyncEl = document.getElementById("publisher-last-sync-time");
  if (lastSyncEl) {
    lastSyncEl.textContent = formatSyncClock(latestChannelsState.lastSyncedAt || Date.now());
  }

  const syncBtnEl = document.getElementById("btn-sync-publisher-stats");
  if (syncBtnEl) {
    syncBtnEl.textContent = safeTranslate("syncNowBtn", "Sync Now");
    bindOnceListener(syncBtnEl, "pubSyncBound", "click", async () => {
      syncBtnEl.disabled = true;
      try {
        await syncLiveChannelStats(activeUserId || "", FORCE_SYNC_OPTIONS);
        showToast(safeTranslate("statsSyncedToast", "Statistics synced"));
      } catch (err) {
        showToast(getErrorMessage(err));
      } finally {
        syncBtnEl.disabled = false;
      }
    });
  }

  const viewsEl = document.getElementById("pub-stat-total-views");
  if (viewsEl) {
    viewsEl.textContent = formatIntegerViews(metrics.totalViews);
  }

  const singleViewEl = document.getElementById("pub-stat-single-view");
  if (singleViewEl) {
    const singleLabel = safeTranslate("singleViewHighlightLabel", "Single View Value (1 view)");
    singleViewEl.textContent = `${singleLabel}: ${formatExactUsd(metrics.singleViewExact)}`;
  }

  const earnedEl = document.getElementById("pub-stat-total-earned");
  if (earnedEl) {
    earnedEl.textContent = formatExactUsd(metrics.totalEarned);
  }

  const exactEarningsEl = document.getElementById("pub-stat-exact-earnings");
  if (exactEarningsEl) {
    const exactLabel = safeTranslate("exactPrecisionLabel", "Exact Value (Up to 6 decimals)");
    exactEarningsEl.textContent = `${exactLabel} • ${formatExactUsd(metrics.totalEarned)}`;
  }

  const avgEcpmEl = document.getElementById("pub-stat-avg-ecpm");
  if (avgEcpmEl) {
    avgEcpmEl.textContent = `${formatShortUsd(metrics.avgEcpm)} / 1K`;
  }

  const activeChannelsEl = document.getElementById("pub-stat-active-channels");
  if (activeChannelsEl) {
    const activeWord = safeTranslate("activeChannelsCountLabel", "Active Channels");
    activeChannelsEl.textContent = `${activeWord}: ${metrics.approvedOrActiveCount} / ${metrics.registeredCount}`;
  }

  const returnRateEl = document.getElementById("pub-stat-return-rate");
  if (returnRateEl) {
    returnRateEl.textContent = `${Math.round(metrics.returnRatePct)}%`;
  }

  const ratioTextEl = document.getElementById("publisher-performance-ratio-text");
  if (ratioTextEl) {
    ratioTextEl.textContent = `${formatIntegerViews(metrics.totalViews)} ${safeTranslate(
      "viewsWord",
      "views"
    )} • ${formatExactUsd(metrics.totalEarned)}`;
  }

  const chartEl = document.getElementById("publisher-visual-chart");
  if (chartEl) {
    if (!metrics.channels.length) {
      chartEl.innerHTML = `<p class="hint-text">${escapeHtml(
        safeTranslate("empty_channels", "No channels registered in TG Ads yet.")
      )}</p>`;
    } else {
      const maxViews = Math.max(
        1,
        ...metrics.channels.map((ch) => getChannelViewsDelivered(ch))
      );
      const viewsWord = escapeHtml(safeTranslate("viewsWord", "views"));
      const singleViewShort = escapeHtml(safeTranslate("singleViewShort", "1 view"));

      chartEl.innerHTML = metrics.channels
        .slice(0, 6)
        .map((ch) => {
          const chViews = getChannelViewsDelivered(ch);
          const chEarned = getChannelEarnedUsd(ch);
          const chSingle = chViews > 0 ? chEarned / chViews : (getChannelCpmPrice(ch) || 0) / 1000;
          const pct = Math.max(4, Math.min(100, Math.round((chViews / maxViews) * 100)));
          const title = escapeHtml(getChannelDisplayTitle(ch, true));

          return `
            <div class="tg-progress-item">
              <div class="tg-progress-meta">
                <span class="tg-progress-label">${title}</span>
                <span class="tg-progress-value">${escapeHtml(
                  formatIntegerViews(chViews)
                )} ${viewsWord} • ${escapeHtml(formatExactUsd(chEarned))}</span>
              </div>
              <div class="tg-progress-track">
                <div class="tg-progress-fill is-success" style="width:${pct}%"></div>
              </div>
              <div class="hint-text" style="margin-top:2px;">${singleViewShort}: ${escapeHtml(
                formatExactUsd(chSingle)
              )}</div>
            </div>
          `;
        })
        .join("");
    }
  }
}

function clearGlobalTimers() {
  if (globalLiveStatsIntervalId) {
    clearInterval(globalLiveStatsIntervalId);
    globalLiveStatsIntervalId = null;
  }
  if (globalLanguageWatcherIntervalId) {
    clearInterval(globalLanguageWatcherIntervalId);
    globalLanguageWatcherIntervalId = null;
  }
}

function startGlobalBackgroundWatchers() {
  const currentLang = typeof getLang === "function" ? getLang() : document.documentElement?.lang || "ar";
  if (lastObservedLang === null) {
    lastObservedLang = currentLang;
  }

  if (!globalLanguageWatcherIntervalId && typeof document !== "undefined") {
    globalLanguageWatcherIntervalId = setInterval(() => {
      const nextLang =
        typeof getLang === "function"
          ? getLang()
          : document.documentElement?.lang || "ar";
      if (nextLang !== lastObservedLang) {
        lastObservedLang = nextLang;
        renderMyChannelsListElement(
          document.getElementById("my-channels-list"),
          latestChannelsState.channels
        );
        renderPublisherAnalyticsBoard(
          latestChannelsState.channels,
          latestChannelsState.liveStats
        );
      }
    }, 1000);
  }

  if (!globalLiveStatsIntervalId) {
    globalLiveStatsIntervalId = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") {
        return;
      }
      const uid = String(activeUserId || "").trim();
      if (uid) {
        syncLiveChannelStats(uid, FORCE_SYNC_OPTIONS).catch(() => {});
      }
    }, LIVE_STATS_INTERVAL_MS);
  }
}

export function getActiveChannelsState() {
  return {
    channels: [...latestChannelsState.channels],
    preselectedCampaignChannelIds: [...latestChannelsState.preselectedCampaignChannelIds],
    liveStats: latestChannelsState.liveStats,
    lastSyncedAt: latestChannelsState.lastSyncedAt
  };
}

/**
 * تحديد قناة في TG Ads لتمريرها تلقائياً إلى معالج إنشاء الحملة عند الضغط على "نشر هنا"
 */
export function selectChannelForCampaign(channelId) {
  const cleanId = String(channelId ?? "").trim();
  if (!cleanId) return [];

  latestChannelsState.preselectedCampaignChannelIds = [cleanId];

  try {
    window.__TELEGA_CAMPAIGN_PRESELECT__ = {
      channelIds: [cleanId],
      step: 2,
      timestamp: Date.now()
    };
    window.dispatchEvent(
      new CustomEvent("telega:select-campaign-channel", {
        detail: { channelId: cleanId, channelIds: [cleanId], step: 2 }
      })
    );
  } catch {
    // تجاهل أخطاء dispatchEvent في البيئات غير القياسية
  }

  activateSection("section-campaigns");
  return [cleanId];
}

export function populateChannelSelects(languages = [], categories = []) {
  const langSelect = document.getElementById("channel-language");
  if (langSelect) {
    const placeholderLabel = escapeHtml(
      safeTranslate("selectLanguagePlaceholder", "Select language")
    );
    const optionsHtml = languages
      .map((lang) => {
        const val = typeof lang === "string" ? lang : lang?.code || lang?.name || "";
        const label = typeof lang === "string" ? lang : lang?.label || lang?.name || val;
        return `<option value="${escapeHtml(val)}">${escapeHtml(label)}</option>`;
      })
      .join("");
    langSelect.innerHTML = `<option value="" selected disabled>${placeholderLabel}</option>${optionsHtml}`;
    langSelect.value = "";
  }

  const catSelect = document.getElementById("channel-category");
  if (catSelect) {
    const placeholderLabel = escapeHtml(
      safeTranslate("selectCategoryPlaceholder", "Select category")
    );
    const optionsHtml = categories
      .map((cat) => {
        const val = typeof cat === "string" ? cat : cat?.id || cat?.name || "";
        const label = typeof cat === "string" ? cat : cat?.ar || cat?.name || val;
        return `<option value="${escapeHtml(val)}">${escapeHtml(label)}</option>`;
      })
      .join("");
    catSelect.innerHTML = `<option value="" selected disabled>${placeholderLabel}</option>${optionsHtml}`;
    catSelect.value = "";
  }
}

function resetChannelSetupInputsWithoutDefaults() {
  const priceInput = document.getElementById("channel-cpm-price");
  if (priceInput) {
    priceInput.value = "";
  }

  const langSelect = document.getElementById("channel-language");
  if (langSelect) {
    const hasEmptyOption = Array.from(langSelect.options).some((opt) => opt.value === "");
    if (!hasEmptyOption) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = safeTranslate("selectLanguagePlaceholder", "Select language");
      opt.disabled = true;
      langSelect.insertBefore(opt, langSelect.firstChild);
    }
    langSelect.value = "";
    langSelect.selectedIndex = 0;
  }

  const catSelect = document.getElementById("channel-category");
  if (catSelect) {
    const hasEmptyOption = Array.from(catSelect.options).some((opt) => opt.value === "");
    if (!hasEmptyOption) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = safeTranslate("selectCategoryPlaceholder", "Select category");
      opt.disabled = true;
      catSelect.insertBefore(opt, catSelect.firstChild);
    }
    catSelect.value = "";
    catSelect.selectedIndex = 0;
  }
}

function hasChannelStatsChanged(prevList = [], nextList = []) {
  if (!Array.isArray(prevList) || !Array.isArray(nextList)) return true;
  if (prevList.length !== nextList.length) return true;

  const prevMap = new Map(prevList.map((ch) => [getChannelId(ch), ch]));
  return nextList.some((ch) => {
    const id = getChannelId(ch);
    const oldCh = prevMap.get(id);
    if (!oldCh) return true;
    return (
      getChannelViewsDelivered(oldCh) !== getChannelViewsDelivered(ch) ||
      getChannelEarnedUsd(oldCh).toFixed(6) !== getChannelEarnedUsd(ch).toFixed(6) ||
      getChannelSubscribersCount(oldCh) !== getChannelSubscribersCount(ch) ||
      String(oldCh?.status || "") !== String(ch?.status || "") ||
      String(oldCh?.cpmPrice ?? "") !== String(ch?.cpmPrice ?? "")
    );
  });
}

function mergeChannelsWithLiveStats(currentChannels = [], liveStatsPayload = {}) {
  const incomingList = Array.isArray(liveStatsPayload?.channels)
    ? liveStatsPayload.channels
    : Array.isArray(liveStatsPayload?.publisherChannels)
      ? liveStatsPayload.publisherChannels
      : null;

  const statsById = new Map();
  if (incomingList) {
    incomingList.forEach((item) => {
      const id = getChannelId(item);
      if (id) statsById.set(id, item);
    });
  }

  const perChannelMap =
    liveStatsPayload?.channelStats && typeof liveStatsPayload.channelStats === "object"
      ? liveStatsPayload.channelStats
      : null;

  return currentChannels.map((ch) => {
    const id = getChannelId(ch);
    const matched = statsById.get(id) || (perChannelMap ? perChannelMap[id] : null);
    if (!matched) return ch;

    const nextViewsRaw =
      matched.totalViewsDelivered ??
      matched.viewsDelivered ??
      matched.totalViews ??
      ch.totalViewsDelivered;
    const nextEarnedRaw =
      matched.totalEarned ??
      matched.totalEarnedUsd ??
      matched.earnedUsd ??
      ch.totalEarned;

    const parsedViews = Number(nextViewsRaw);
    const parsedEarned = Number(nextEarnedRaw);

    return {
      ...ch,
      ...(Number.isFinite(parsedViews)
        ? { totalViewsDelivered: Math.max(0, Math.round(parsedViews)) }
        : {}),
      ...(Number.isFinite(parsedEarned) ? { totalEarned: parsedEarned } : {}),
      ...(matched.subscribers !== undefined && Number.isFinite(Number(matched.subscribers))
        ? { subscribers: Number(matched.subscribers) }
        : {}),
      ...(matched.status !== undefined ? { status: matched.status } : {})
    };
  });
}

function renderMyChannelsListElement(container, channels) {
  renderPublisherAnalyticsBoard(channels, latestChannelsState.liveStats);
  if (!container) return;

  // الحفاظ على قيم القوائم المنسدلة المفتوحة حالياً أثناء إعادة الرسم حتى لا تُغلق التفاصيل
  const openPriceSelections = new Map();
  container.querySelectorAll(".ch-edit-price").forEach((sel) => {
    const id = sel.getAttribute("data-id");
    if (id && sel.value) {
      openPriceSelections.set(id, sel.value);
    }
  });

  // تفريغ الحاوية بالكامل قبل إعادة الرسم لمنع تكرار العناصر
  container.innerHTML = "";

  // عرض القنوات المسجلة فقط واستبعاد القنوات التي لا تزال في حالة awaiting_setup أو discovered
  const uniqueRegisteredChannels = [];
  const seenChannelIds = new Set();
  for (const ch of Array.isArray(channels) ? channels : []) {
    if (!isRegisteredChannel(ch)) continue;
    const id = getChannelId(ch);
    if (id && seenChannelIds.has(id)) continue;
    if (id) seenChannelIds.add(id);
    uniqueRegisteredChannels.push(ch);
  }

  if (!uniqueRegisteredChannels.length) {
    container.innerHTML = `<div class="item-card"><p class="hint-text">${escapeHtml(
      safeTranslate("empty_channels", "No channels registered in TG Ads yet.")
    )}</p></div>`;
    return;
  }

  const notSpecifiedText = escapeHtml(safeTranslate("notSpecified", "Not specified"));
  const cpmNotSetText = escapeHtml(safeTranslate("cpmNotSet", "Not set"));
  const subscribersLabel = escapeHtml(safeTranslate("channelSubscribersLabel", "Subscribers"));
  const cpmPer1kLabel = escapeHtml(safeTranslate("channelCpmPer1kLabel", "Price per 1,000 views"));
  const languageLabel = escapeHtml(safeTranslate("languageLabel", "Language"));
  const categoryLabel = escapeHtml(safeTranslate("categoryLabel", "Category"));
  const deliveredViewsLabel = escapeHtml(safeTranslate("channelDeliveredViewsLabel", "Views delivered"));
  const earningsLabel = escapeHtml(safeTranslate("channelEarningsLabel", "Earnings"));
  const exactValueLabel = escapeHtml(safeTranslate("exactValueLabel", "Exact value"));
  const botAdminPermLabel = escapeHtml(safeTranslate("channelBotAdminLabel", "TG Ads bot admin permission"));
  const yesLabel = escapeHtml(safeTranslate("yesLabel", "Yes ✓"));
  const noLabel = escapeHtml(safeTranslate("noLabel", "No ✕"));
  const priceRangeLabel = escapeHtml(safeTranslate("channelPriceRangeLabel", "Price ($1 - $3)"));
  const selectPricePlaceholder = escapeHtml(safeTranslate("selectPricePlaceholder", "Select price"));
  const saveBtnText = escapeHtml(safeTranslate("saveBtn", "Save"));

  container.innerHTML = uniqueRegisteredChannels
    .map((ch) => {
      const chId = getChannelId(ch);
      const isExpanded = expandedChannelIds.has(chId);
      const badge = getStatusBadge(ch?.status);
      const displayTitle = getChannelDisplayTitle(ch, true);
      const title = escapeHtml(displayTitle);
      const avatarHtml = renderChannelAvatarHtml(ch, displayTitle);
      const subscribers = formatIntegerViews(getChannelSubscribersCount(ch));
      const hasCpm =
        ch?.cpmPrice !== undefined &&
        ch?.cpmPrice !== null &&
        ch?.cpmPrice !== "" &&
        Number.isFinite(Number(ch?.cpmPrice));
      const cpmPrice = hasCpm ? Number(ch.cpmPrice) : null;
      const cpmBadgeText =
        cpmPrice !== null ? `$${escapeHtml(String(cpmPrice))} / 1K` : cpmNotSetText;
      const cpmText = cpmPrice !== null ? `$${escapeHtml(String(cpmPrice))}` : notSpecifiedText;
      const lang = escapeHtml(ch?.language || safeTranslate("notSpecified", "Not specified"));
      const category = escapeHtml(getCategoryLabel(ch?.category));
      const views = getChannelViewsDelivered(ch);
      const viewsFormatted = escapeHtml(formatIntegerViews(views));
      const earnedNum = getChannelEarnedUsd(ch);
      const earnedExactFormatted = escapeHtml(formatExactUsd(earnedNum));
      const safeId = escapeHtml(chId);
      const botAdminOk = isBotAdminInChannel(ch);
      const publishHereBtnHtml = buildPublishHereButtonHtml(
        ch,
        safeId,
        "btn btn-primary btn-sm btn-publish-here"
      );
      const selectedEditPrice = openPriceSelections.has(chId)
        ? Number(openPriceSelections.get(chId))
        : cpmPrice;

      return `
        <div class="item-card" data-channel-id="${safeId}">
          <div class="item-top">
            <div class="item-header" style="margin-bottom:0;min-width:0;flex:1;">
              ${avatarHtml}
              <div style="min-width:0;">
                <strong style="display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${title}</strong>
                <div><span class="status-pill ${badge.cls}">${escapeHtml(badge.label)}</span></div>
              </div>
            </div>
            <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
              <span class="pill">${cpmBadgeText}</span>
              ${publishHereBtnHtml}
              <button type="button" class="btn btn-ghost btn-sm btn-toggle-channel-details" data-id="${safeId}">
                ${isExpanded ? "▲" : "▼"}
              </button>
            </div>
          </div>

          <p class="hint-text">${subscribersLabel}: ${subscribers} | ${cpmPer1kLabel}: ${cpmText}</p>
          <p class="hint-text">${languageLabel}: ${lang} | ${categoryLabel}: ${category}</p>
          <p class="hint-text">${deliveredViewsLabel}: <strong>${viewsFormatted}</strong> | ${earningsLabel}: <strong>${earnedExactFormatted}</strong> (${exactValueLabel})</p>

          <div class="item-details ${isExpanded ? "" : "hidden"}" id="ch-details-${safeId}">
            <div>${botAdminPermLabel}: <strong>${botAdminOk ? yesLabel : noLabel}</strong></div>
            <div class="inline-two" style="margin-top:10px;">
              <label class="field">
                <span>${priceRangeLabel}</span>
                <select class="ch-edit-price" data-id="${safeId}">
                  <option value="" ${selectedEditPrice === null ? "selected" : ""} disabled>${selectPricePlaceholder}</option>
                  ${[1, 1.5, 2, 2.5, 3]
                    .map(
                      (p) =>
                        `<option value="${p}" ${selectedEditPrice === p ? "selected" : ""}>$${p}</option>`
                    )
                    .join("")}
                </select>
              </label>
              <button type="button" class="btn btn-primary btn-sm btn-save-channel-price" data-id="${safeId}" style="align-self:end;">
                ${saveBtnText}
              </button>
            </div>
          </div>
        </div>
      `;
    })
    .join("");
}

export async function syncLiveChannelStats(userId = "", options = FORCE_SYNC_OPTIONS) {
  try {
    const uid = String(userId || activeUserId || "").trim();
    if (!uid) {
      renderPublisherAnalyticsBoard(latestChannelsState.channels, latestChannelsState.liveStats);
      return null;
    }
    activeUserId = uid;

    const syncOpts =
      options && typeof options === "object"
        ? { ...options, forceSync: options.forceSync !== false }
        : FORCE_SYNC_OPTIONS;

    const [liveData, freshChannelsRes] = await Promise.all([
      fetchLiveStats(uid, syncOpts).catch(() => null),
      fetchMyChannels(uid, syncOpts).catch(() => null)
    ]);

    const freshChannels = Array.isArray(freshChannelsRes?.channels)
      ? freshChannelsRes.channels.filter(isRegisteredChannel)
      : null;

    const baseChannels = freshChannels || [...latestChannelsState.channels];
    const nextChannels = liveData
      ? mergeChannelsWithLiveStats(baseChannels, liveData).filter(isRegisteredChannel)
      : baseChannels;

    if (liveData && typeof liveData === "object") {
      latestChannelsState.liveStats = liveData;
    }
    latestChannelsState.lastSyncedAt = Date.now();

    if (hasChannelStatsChanged(latestChannelsState.channels, nextChannels)) {
      latestChannelsState.channels = nextChannels;
      renderMyChannelsListElement(
        document.getElementById("my-channels-list"),
        latestChannelsState.channels
      );
    } else {
      renderPublisherAnalyticsBoard(
        latestChannelsState.channels,
        latestChannelsState.liveStats
      );
    }

    return liveData || (freshChannels ? { channels: nextChannels } : null);
  } catch {
    renderPublisherAnalyticsBoard(latestChannelsState.channels, latestChannelsState.liveStats);
    return null;
  }
}

export async function loadAndRenderMyChannels(userId) {
  try {
    if (userId) activeUserId = String(userId);
    const data = await fetchMyChannels(activeUserId || userId, FORCE_SYNC_OPTIONS);
    const rawChannels = Array.isArray(data?.channels) ? data.channels : [];
    latestChannelsState.channels = rawChannels.filter(isRegisteredChannel);
    if (data && typeof data === "object" && data.liveStats) {
      latestChannelsState.liveStats = data.liveStats;
    }
    latestChannelsState.lastSyncedAt = Date.now();
    renderMyChannelsListElement(
      document.getElementById("my-channels-list"),
      latestChannelsState.channels
    );
  } catch (err) {
    showToast(getErrorMessage(err));
  }
}

export function initChannelsModule(apiServiceOrCtx) {
  clearGlobalTimers();

  const isContextObj =
    apiServiceOrCtx &&
    typeof apiServiceOrCtx === "object" &&
    "api" in apiServiceOrCtx &&
    !("getChannels" in apiServiceOrCtx);

  const apiService = isContextObj ? apiServiceOrCtx.api : apiServiceOrCtx;
  if (isContextObj && apiServiceOrCtx.userId) {
    activeUserId = String(apiServiceOrCtx.userId);
  }
  if (isContextObj && apiServiceOrCtx.botUsername) {
    activeBotUsername = String(apiServiceOrCtx.botUsername).replace(/^@/, "");
  }

  const toggleBtn =
    document.querySelector('[data-action="toggle-add-channel"]') ||
    document.getElementById("btn-open-add-channel");
  const toggleListBtn = document.getElementById("btn-toggle-my-channels");
  const refreshDetectedBtn = document.getElementById("btn-refresh-detected");
  const submitConfigBtn = document.getElementById("btn-submit-channel-config");
  const input = document.getElementById("channel-input");
  const panel = document.getElementById("add-channel-panel");
  const myChannelsListEl = document.getElementById("my-channels-list");

  const step1El = document.getElementById("channel-step-1");
  const step2El = document.getElementById("channel-step-2");
  const step3El = document.getElementById("channel-step-3");
  const stepTabs = Array.from(document.querySelectorAll("#add-channel-panel .channel-step-tab"));
  const addBotLinkEl = document.getElementById("channel-step1-bot-link");
  const checkBotNowBtn = document.getElementById("btn-check-bot-added");
  const botDetectionStatusEl = document.getElementById("bot-detection-status");
  const detectedChannelCardEl = document.getElementById("detected-channel-card");
  const nextToStep3Btn = document.getElementById("btn-step2-next");
  const backToStep1Btn = document.getElementById("btn-step2-back");
  const backToStep2Btn = document.getElementById("btn-step3-back");
  const step3SummaryEl = document.getElementById("channel-step3-summary");
  const confirmAddChannelBtn = document.getElementById("btn-confirm-add-channel");

  const moduleState = latestChannelsState;
  let currentStep = 1;
  let pollTimerId = null;
  let pollingListenersActive = false;
  let isCheckingDetected = false;
  let detectedChannelsList = [];
  let selectedDetectedChannel = null;
  let liveStatsTimerId = null;
  let liveStatsVisibilityBound = false;
  let liveStatsEventBound = false;
  let lastNotifiedDetectionErrorKey = "";

  resetChannelSetupInputsWithoutDefaults();
  renderPublisherAnalyticsBoard(moduleState.channels, moduleState.liveStats);
  startGlobalBackgroundWatchers();

  function resolveUserId() {
    if (isContextObj && apiServiceOrCtx.userId) {
      return String(apiServiceOrCtx.userId);
    }
    if (activeUserId) {
      return String(activeUserId);
    }
    try {
      const uidInput = document.getElementById("activeUserIdInput")?.value?.trim();
      if (uidInput) return uidInput;
      const tgUserId = window.Telegram?.WebApp?.initDataUnsafe?.user?.id;
      if (tgUserId) return String(tgUserId);
      const saved = localStorage.getItem("telega_ads_uid")?.trim();
      if (saved) return saved;
    } catch {
      // تجاهل أخطاء الوصول إلى DOM أو localStorage
    }
    return "";
  }

  function formatDetectionFailureMessage(statusOrError) {
    if (typeof statusOrError === "number") {
      if (statusOrError === 401) {
        return safeTranslate(
          "detectSessionExpired401",
          "Telegram session expired (401). Please reopen the Mini App from Telegram and try again."
        );
      }
      if (statusOrError === 403) {
        return safeTranslate(
          "detectForbidden403",
          "Unable to verify access to detected channels (403). Make sure you are signed in with the right account."
        );
      }
      if (statusOrError >= 500) {
        return safeTranslate(
          "detectServerError5xx",
          `Server error (${statusOrError}) while checking detected channels. Please try again shortly.`,
          { status: statusOrError }
        );
      }
      return safeTranslate(
        "detectHttpStatusError",
        `Unable to fetch detected channels from server (status ${statusOrError}).`,
        { status: statusOrError }
      );
    }
    const rawMsg = getErrorMessage(statusOrError);
    if (/401|unauthorized|expired/i.test(rawMsg)) {
      return safeTranslate(
        "detectSessionExpired",
        "Telegram session expired. Please reopen the Mini App from Telegram and try again."
      );
    }
    if (/403|forbidden/i.test(rawMsg)) {
      return safeTranslate(
        "detectAccessDenied403",
        "Access to detected channels list was denied (403)."
      );
    }
    if (/network|failed to fetch|fetch/i.test(rawMsg)) {
      return safeTranslate(
        "detectNetworkError",
        "Unable to connect to the server to check detected channels. Check your internet connection and try again."
      );
    }
    return safeTranslate(
      "detectCheckFailedWithReason",
      `Unable to check detected channels: ${rawMsg}`,
      { reason: rawMsg }
    );
  }

  function reportDetectionError(errOrStatus, { notifyToast = true, silentRepeat = false } = {}) {
    const message = formatDetectionFailureMessage(errOrStatus);
    if (botDetectionStatusEl && currentStep === 1) {
      botDetectionStatusEl.textContent = message;
    }
    if (notifyToast) {
      const key = `${message}`;
      if (!silentRepeat || lastNotifiedDetectionErrorKey !== key) {
        lastNotifiedDetectionErrorKey = key;
        showToast(message);
      }
    }
    return message;
  }

  function clearDetectedUIState() {
    detectedChannelsList = [];
    selectedDetectedChannel = null;
    lastNotifiedDetectionErrorKey = "";
    if (input) {
      input.value = "";
    }
    const noDetectedSelectOptionText = safeTranslate(
      "noDetectedChannelSelectOption",
      "No new channel detected in TG Ads yet — add TG Ads bot as admin then tap Check"
    );
    const selectElement = document.getElementById("channel-select-detected");
    if (selectElement) {
      selectElement.innerHTML = "";
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = noDetectedSelectOptionText;
      selectElement.appendChild(opt);
      selectElement.value = "";
    }
    if (detectedChannelCardEl) {
      const noDetectedCardText = safeTranslate(
        "noDetectedChannelCardHint",
        "No new channel selected in TG Ads yet — choose a detected channel or enter a channel identifier below."
      );
      detectedChannelCardEl.innerHTML = `<p class="hint-text">${escapeHtml(noDetectedCardText)}</p>`;
    }
    if (botDetectionStatusEl) {
      botDetectionStatusEl.textContent = safeTranslate(
        "waitingBotAdminStatus",
        "Waiting for you to add TG Ads bot as an admin with posting permission in the public channel. Once detected, you will move to Step 2 then Step 3 to save it to registered channels."
      );
    }
  }

  function applyLiveStatsPayload(liveData) {
    if (!liveData || typeof liveData !== "object") return;
    const prevChannels = [...moduleState.channels];
    const nextChannels = mergeChannelsWithLiveStats(prevChannels, liveData).filter(
      isRegisteredChannel
    );

    moduleState.liveStats = liveData;
    moduleState.lastSyncedAt = Date.now();

    if (hasChannelStatsChanged(prevChannels, nextChannels)) {
      moduleState.channels = nextChannels;
      if (isContextObj) {
        apiServiceOrCtx.myChannels = nextChannels;
      }
      renderMyChannelsList();
    } else {
      renderPublisherAnalyticsBoard(moduleState.channels, moduleState.liveStats);
    }
  }

  function bindLiveStatsEventListener() {
    if (liveStatsEventBound || typeof window === "undefined") return;
    liveStatsEventBound = true;

    window.addEventListener("tgads:live-stats-updated", (event) => {
      const detail = event?.detail;
      if (detail && typeof detail === "object") {
        applyLiveStatsPayload(detail);
      }
      const uid = resolveUserId();
      if (uid) {
        syncLiveChannelStats(uid, FORCE_SYNC_OPTIONS).catch(() => {});
      }
    });
  }

  function startLiveChannelStatsPolling() {
    bindLiveStatsEventListener();

    if (!liveStatsVisibilityBound && typeof document !== "undefined") {
      liveStatsVisibilityBound = true;
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") {
          const uid = resolveUserId();
          if (uid) {
            syncLiveChannelStats(uid, FORCE_SYNC_OPTIONS).catch(() => {});
          }
        }
      });
    }

    if (liveStatsTimerId) {
      clearInterval(liveStatsTimerId);
      liveStatsTimerId = null;
    }

    liveStatsTimerId = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") {
        return;
      }
      const uid = resolveUserId();
      if (uid) {
        syncLiveChannelStats(uid, FORCE_SYNC_OPTIONS).catch(() => {});
      }
    }, LIVE_STATS_INTERVAL_MS);
  }

  startLiveChannelStatsPolling();

  function syncBotLinks() {
    const cleanBot = String(
      window.__TELEGA_META__?.botUsername || activeBotUsername || "adTelega_bot"
    ).replace(/^@/, "");
    activeBotUsername = cleanBot;
    if (addBotLinkEl) {
      addBotLinkEl.href = `https://t.me/${cleanBot}?startchannel=true&admin=post_messages+edit_messages+delete_messages`;
      addBotLinkEl.textContent = safeTranslate(
        "addBotAsAdminLinkText",
        "Add TG Ads Bot as Channel Admin"
      );
    }
  }

  async function runAutoDetectCycle({ notifyOnError = false } = {}) {
    if (!panel || panel.classList.contains("hidden") || currentStep !== 1) {
      stopPolling();
      return false;
    }
    if (isCheckingDetected) return false;
    isCheckingDetected = true;
    try {
      const detected = await loadDetectedChannels(
        document.getElementById("channel-select-detected"),
        {
          autoAdvance: true,
          notifyOnError,
          silentRepeatError: !notifyOnError
        }
      );
      if (detected) {
        stopPolling();
        return true;
      }
      return false;
    } catch (err) {
      reportDetectionError(err, {
        notifyToast: notifyOnError,
        silentRepeat: !notifyOnError
      });
      return false;
    } finally {
      isCheckingDetected = false;
    }
  }

  function handleVisibilityChange() {
    if (document.visibilityState === "visible") {
      runAutoDetectCycle({ notifyOnError: false });
    }
  }

  function handleWindowFocus() {
    runAutoDetectCycle({ notifyOnError: false });
  }

  function stopPolling() {
    if (pollTimerId) {
      clearInterval(pollTimerId);
      pollTimerId = null;
    }
    if (pollingListenersActive) {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("focus", handleWindowFocus);
      pollingListenersActive = false;
    }
    isCheckingDetected = false;
  }

  function startPollingIfOpen() {
    stopPolling();
    if (!panel || panel.classList.contains("hidden") || currentStep !== 1) return;

    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("focus", handleWindowFocus);
    pollingListenersActive = true;

    runAutoDetectCycle({ notifyOnError: false });

    pollTimerId = setInterval(() => {
      if (!panel || panel.classList.contains("hidden") || currentStep !== 1) {
        stopPolling();
        return;
      }
      runAutoDetectCycle({ notifyOnError: false });
    }, 8000);
  }

  function goToStep(stepNumber, { silent = false } = {}) {
    const clamped = Math.min(3, Math.max(1, Number(stepNumber) || 1));
    currentStep = clamped;

    if (step1El) step1El.classList.toggle("hidden", clamped !== 1);
    if (step2El) step2El.classList.toggle("hidden", clamped !== 2);
    if (step3El) step3El.classList.toggle("hidden", clamped !== 3);

    stepTabs.forEach((btn) => {
      const btnStep = Number(btn.dataset.channelStep || 0);
      btn.classList.toggle("active", btnStep === clamped);
      btn.classList.toggle("completed", btnStep < clamped);
    });

    if (clamped === 1) {
      startPollingIfOpen();
    } else {
      stopPolling();
    }

    if (clamped === 3) {
      renderStep3Summary();
    }

    if (!silent && clamped === 2 && selectedDetectedChannel) {
      renderDetectedChannelPreview(selectedDetectedChannel);
    }
  }

  function setPanelState(panelId, forceState) {
    const target = document.getElementById(panelId);
    if (!target) return;
    if (typeof forceState === "boolean") {
      target.classList.toggle("hidden", !forceState);
    } else if (document.querySelector("#section-channels .collapsible-panel")) {
      showOnlyPanel(panelId, "#section-channels .collapsible-panel");
    } else {
      target.classList.toggle("hidden");
    }

    if (panelId === "add-channel-panel") {
      const isOpen = !target.classList.contains("hidden");
      if (isOpen) {
        syncBotLinks();
        goToStep(1, { silent: true });
      } else {
        stopPolling();
      }
    }
  }

  function renderMyChannelsList() {
    renderMyChannelsListElement(myChannelsListEl, moduleState.channels);
  }

  function renderDetectedChannelPreview(ch) {
    if (!detectedChannelCardEl) return;
    if (!ch || !isUnconfiguredChannel(ch)) {
      const noDetectedCardText = safeTranslate(
        "noDetectedChannelCardHint",
        "No new channel selected in TG Ads yet — choose a detected channel or enter a channel identifier below."
      );
      detectedChannelCardEl.innerHTML = `<p class="hint-text">${escapeHtml(noDetectedCardText)}</p>`;
      return;
    }

    const displayTitle = getChannelDisplayTitle(ch, true);
    const title = escapeHtml(displayTitle);
    const avatarHtml = renderChannelAvatarHtml(ch, displayTitle);
    const username = escapeHtml(getChannelUsernameText(ch));
    const subs = formatIntegerViews(getChannelSubscribersCount(ch));
    const isAdmin = isBotAdminInChannel(ch);
    const adminBadgeText = escapeHtml(
      isAdmin
        ? safeTranslate("botIsAdminBadge", "TG Ads bot is admin ✓")
        : safeTranslate("awaitingAdminBadge", "Awaiting admin permission")
    );
    const subscribersLabel = escapeHtml(safeTranslate("channelSubscribersLabel", "Subscribers"));
    const readyForStep2Hint = escapeHtml(
      safeTranslate(
        "detectedChannelReadyHint",
        "Ready to proceed to Step 2 (set price, language, and category) then Step 3 to save permanently to registered channels."
      )
    );

    detectedChannelCardEl.innerHTML = `
      <div class="item-top">
        <div class="item-header" style="margin-bottom:0;min-width:0;flex:1;">
          ${avatarHtml}
          <div style="min-width:0;">
            <strong style="display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${title}</strong>
            ${username ? `<div class="hint-text">${username}</div>` : ""}
          </div>
        </div>
        <span class="pill" style="flex-shrink:0;">${adminBadgeText}</span>
      </div>
      <p class="hint-text" style="margin-top:6px;">${subscribersLabel}: ${subs}</p>
      <p class="hint-text" style="margin-top:4px;">${readyForStep2Hint}</p>
    `;
  }

  function renderStep3Summary() {
    if (!step3SummaryEl) return;
    const manualInputVal = input?.value?.trim() || "";
    const chTitle =
      selectedDetectedChannel?.title ||
      selectedDetectedChannel?.username ||
      manualInputVal ||
      safeTranslate("selectedChannelDefault", "Selected channel");
    const rawCpm = document.getElementById("channel-cpm-price")?.value?.trim() || "";
    const language = document.getElementById("channel-language")?.value || "";
    const category = document.getElementById("channel-category")?.value || "";

    const channelLabel = escapeHtml(safeTranslate("channelLabel", "Channel"));
    const cpmLabel = escapeHtml(safeTranslate("channelCpmPer1kLabel", "Price per 1,000 views"));
    const notSpecifiedText = escapeHtml(safeTranslate("notSpecified", "Not specified"));
    const languageLabel = escapeHtml(safeTranslate("languageLabel", "Language"));
    const categoryLabel = escapeHtml(safeTranslate("categoryLabel", "Category"));

    step3SummaryEl.innerHTML = `
      <div class="item-card">
        <p><strong>${channelLabel}:</strong> ${escapeHtml(chTitle)}</p>
        <p class="hint-text">${cpmLabel}: ${
          rawCpm !== "" ? `$${escapeHtml(rawCpm)}` : notSpecifiedText
        }</p>
        <p class="hint-text">${languageLabel}: ${
          language ? escapeHtml(language) : notSpecifiedText
        } | ${categoryLabel}: ${category ? escapeHtml(getCategoryLabel(category)) : notSpecifiedText}</p>
      </div>
    `;
  }

  function syncDetectedSelectOptions(channelsList) {
    const selectElement = document.getElementById("channel-select-detected");
    if (!selectElement) return;

    const unconfiguredOnly = (Array.isArray(channelsList) ? channelsList : []).filter(
      isUnconfiguredChannel
    );

    selectElement.innerHTML = "";
    if (!unconfiguredOnly.length) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = safeTranslate(
        "noDetectedChannelSelectOption",
        "No new channel detected in TG Ads yet — add TG Ads bot as admin then tap Check"
      );
      selectElement.appendChild(opt);
      return;
    }

    const subscribersWord = safeTranslate("subscribersLabel", "subscribers");
    unconfiguredOnly.forEach((ch) => {
      const opt = document.createElement("option");
      const val = getChannelId(ch);
      opt.value = val;
      opt.textContent = `${getChannelDisplayTitle(ch)} (${formatIntegerViews(
        getChannelSubscribersCount(ch)
      )} ${subscribersWord})`;
      if (selectedDetectedChannel && getChannelId(selectedDetectedChannel) === val) {
        opt.selected = true;
      }
      selectElement.appendChild(opt);
    });
  }

  async function fetchDetectedFromServer(userId = "") {
    const effectiveUserId = String(userId || resolveUserId() || "").trim();
    const initData = resolveTelegramInitData();

    if (typeof apiService?.getDetectedChannels === "function") {
      const data = await apiService.getDetectedChannels(effectiveUserId, { initData });
      const list = Array.isArray(data?.channels) ? data.channels : [];
      return list.filter(isUnconfiguredChannel);
    }

    const params = new URLSearchParams();
    if (effectiveUserId) params.set("userId", effectiveUserId);
    const query = params.toString() ? `?${params.toString()}` : "";

    const resp = await fetch(`/api/channels/detected${query}`, {
      method: "GET",
      cache: "no-store",
      headers: getAuthHeaders(effectiveUserId)
    });

    if (!resp.ok) {
      let serverError = "";
      try {
        const errBody = await resp.json();
        serverError = errBody?.error || errBody?.message || "";
      } catch {
        // تجاهل خطأ تحليل JSON
      }
      const err = new Error(serverError || formatDetectionFailureMessage(resp.status));
      err.status = resp.status;
      throw err;
    }

    const data = await resp.json();
    const list = Array.isArray(data?.channels) ? data.channels : [];
    return list.filter(isUnconfiguredChannel);
  }

  async function loadDetectedChannels(
    selectElement,
    { autoAdvance = false, notifyOnError = true, silentRepeatError = false } = {}
  ) {
    try {
      const userId = resolveUserId();
      const fetched = await fetchDetectedFromServer(userId);
      lastNotifiedDetectionErrorKey = "";

      const unconfiguredFetched = (Array.isArray(fetched) ? fetched : []).filter(
        isUnconfiguredChannel
      );

      detectedChannelsList = unconfiguredFetched;

      const adminUnconfiguredChannels = unconfiguredFetched.filter((c) => isBotAdminInChannel(c));
      const candidate = adminUnconfiguredChannels[0] || null;

      if (candidate) {
        selectedDetectedChannel = candidate;
      } else {
        selectedDetectedChannel = null;
      }

      syncDetectedSelectOptions(unconfiguredFetched);
      if (selectElement) {
        if (candidate) {
          selectElement.value = getChannelId(candidate);
        } else {
          selectElement.value = "";
        }
      }
      renderDetectedChannelPreview(selectedDetectedChannel);

      if (candidate && isBotAdminInChannel(candidate)) {
        stopPolling();
        if (botDetectionStatusEl) {
          const chTitle = getChannelDisplayTitle(candidate);
          botDetectionStatusEl.textContent = safeTranslate(
            "channelDetectedReadyForSetup",
            `Channel "${chTitle}" and TG Ads bot admin permission detected — ready for Step 2 then Step 3 to save permanently to registered channels.`,
            { title: chTitle }
          );
        }
        if (autoAdvance && currentStep === 1) {
          goToStep(2);
        }
        return true;
      }

      if (botDetectionStatusEl && currentStep === 1) {
        botDetectionStatusEl.textContent = safeTranslate(
          "waitingBotAdminStatus",
          "Waiting for you to add TG Ads bot as an admin with posting permission in the public channel. Once detected, you will move to Step 2 then Step 3 to save it to registered channels."
        );
      }
      return false;
    } catch (err) {
      reportDetectionError(err, {
        notifyToast: notifyOnError,
        silentRepeat: silentRepeatError
      });
      throw err;
    }
  }

  async function loadChannels() {
    try {
      const userId = resolveUserId();
      if (userId) activeUserId = userId;

      if (typeof apiService?.getMyChannels === "function") {
        if (userId) {
          try {
            const res = await apiService.getMyChannels(userId, FORCE_SYNC_OPTIONS);
            if (Array.isArray(res?.channels)) {
              const registeredOnly = res.channels.filter(isRegisteredChannel);
              moduleState.channels = registeredOnly;
              if (res?.liveStats) moduleState.liveStats = res.liveStats;
              moduleState.lastSyncedAt = Date.now();
              if (isContextObj) {
                apiServiceOrCtx.myChannels = registeredOnly;
              }
              renderMyChannelsList();
              return { channels: [...moduleState.channels] };
            }
          } catch {
            // الانتقال إلى جلب القنوات في حال عدم توفر getMyChannels للمستخدم
          }
        }
      }

      if (typeof apiService?.getChannels === "function") {
        const res = await apiService.getChannels(FORCE_SYNC_OPTIONS);
        const channels = Array.isArray(res?.channels)
          ? res.channels.filter(isRegisteredChannel)
          : moduleState.channels.filter(isRegisteredChannel);
        moduleState.channels = channels;
        if (res?.liveStats) moduleState.liveStats = res.liveStats;
        moduleState.lastSyncedAt = Date.now();
        if (isContextObj) {
          apiServiceOrCtx.myChannels = channels;
        }
        renderMyChannelsList();

        return { channels: [...moduleState.channels] };
      }

      const data = await fetchMyChannels(userId, FORCE_SYNC_OPTIONS);
      const rawChannels = Array.isArray(data?.channels) ? data.channels : [];
      const registeredOnly = rawChannels.filter(isRegisteredChannel);
      moduleState.channels = registeredOnly;
      if (data?.liveStats) moduleState.liveStats = data.liveStats;
      moduleState.lastSyncedAt = Date.now();
      if (isContextObj) {
        apiServiceOrCtx.myChannels = registeredOnly;
      }
      renderMyChannelsList();
      return { channels: [...moduleState.channels] };
    } catch {
      moduleState.channels = [];
      renderMyChannelsList();
      return { channels: [] };
    }
  }

  async function finalizeChannelRegistration() {
    const selectEl = document.getElementById("channel-select-detected");
    const chosenId = selectEl?.value || getChannelId(selectedDetectedChannel);
    const manualIdentifier = input?.value?.trim() || "";
    const rawPriceVal = document.getElementById("channel-cpm-price")?.value?.trim() ?? "";
    const language = document.getElementById("channel-language")?.value || "";
    const category = document.getElementById("channel-category")?.value || "";
    const ownerId = resolveUserId();

    if (rawPriceVal === "") {
      showToast(safeTranslate("enterOrSelectCpmFirst", "Please select or enter a CPM price first"));
      return;
    }

    const cpmPrice = Number(rawPriceVal);
    if (Number.isNaN(cpmPrice) || cpmPrice < 1 || cpmPrice > 3) {
      showToast(safeTranslate("cpmRangeValidation", "Price must be between $1 and $3"));
      return;
    }

    if (!language) {
      showToast(safeTranslate("selectLanguageFirst", "Please select the channel language first"));
      return;
    }

    if (!category) {
      showToast(safeTranslate("selectCategoryFirst", "Please select the channel category first"));
      return;
    }

    const activeBtn = confirmAddChannelBtn || submitConfigBtn;
    if (activeBtn) activeBtn.disabled = true;

    try {
      let targetChannelId = chosenId;
      let registeredChannelDoc = null;

      if (!targetChannelId && manualIdentifier && typeof apiService?.addChannel === "function") {
        const added = await apiService.addChannel(manualIdentifier, { ownerId });
        targetChannelId = String(added?.id || added?.channel?.id || "");
        if (added?.channel && isRegisteredChannel(added.channel)) {
          registeredChannelDoc = { id: targetChannelId, ...added.channel };
        }
      }

      if (targetChannelId && typeof apiService?.configureChannel === "function") {
        const res = await apiService.configureChannel({
          channelId: targetChannelId,
          ownerId,
          ownerTelegramId: ownerId,
          cpmPrice,
          language,
          category
        });
        if (res?.channel) {
          registeredChannelDoc = { id: targetChannelId, ...res.channel };
        }
        showToast(
          res?.channel?.status === "approved"
            ? safeTranslate(
                "channelAddedAndAutoApproved",
                "Channel added to TG Ads and auto-approved successfully"
              )
            : safeTranslate(
                "channelAddedAndConfigured",
                "Channel added to TG Ads and settings saved successfully"
              )
        );
      } else if (manualIdentifier && typeof apiService?.addChannel === "function") {
        const added = await apiService.addChannel(manualIdentifier, { ownerId });
        if (added?.channel) {
          registeredChannelDoc = { id: String(added?.id || added?.channel?.id || ""), ...added.channel };
        }
        showToast(safeTranslate("channelAddedSuccess", "Channel added to TG Ads successfully"));
      } else {
        showToast(
          safeTranslate(
            "addBotOrEnterChannelFirst",
            "Please add TG Ads bot as admin or enter a channel identifier first"
          )
        );
        return;
      }

      stopPolling();
      clearDetectedUIState();
      resetChannelSetupInputsWithoutDefaults();
      panel?.classList.add("hidden");
      goToStep(1, { silent: true });

      if (registeredChannelDoc && isRegisteredChannel(registeredChannelDoc)) {
        const regId = getChannelId(registeredChannelDoc);
        const existingIdx = moduleState.channels.findIndex((c) => getChannelId(c) === regId);
        if (existingIdx >= 0) {
          moduleState.channels[existingIdx] = {
            ...moduleState.channels[existingIdx],
            ...registeredChannelDoc
          };
        } else {
          moduleState.channels = [registeredChannelDoc, ...moduleState.channels];
        }
        if (isContextObj) {
          apiServiceOrCtx.myChannels = [...moduleState.channels];
        }
        renderMyChannelsList();
      }

      await loadChannels();
      setPanelState("my-channels-panel", true);
    } catch (err) {
      showToast(getErrorMessage(err));
    } finally {
      if (activeBtn) activeBtn.disabled = false;
    }
  }

  // ==================== تفويض زر "نشر هنا" ====================
  function handlePublishHereClick(e) {
    const btn = e.target.closest(".btn-publish-here");
    if (!btn) return;
    const channelId = btn.dataset.channelId;
    if (!channelId) return;
    selectChannelForCampaign(channelId);
  }

  bindOnceListener(myChannelsListEl, "publishHereBound", "click", handlePublishHereClick);

  // ==================== معالج الخطوات الثلاث ====================
  stepTabs.forEach((btn) => {
    bindOnceListener(btn, "stepBound", "click", () => {
      const targetStep = Number(btn.dataset.channelStep || 1);
      goToStep(targetStep);
    });
  });

  bindOnceListener(checkBotNowBtn, "bound", "click", async () => {
    checkBotNowBtn.disabled = true;
    try {
      const detected = await loadDetectedChannels(
        document.getElementById("channel-select-detected"),
        { autoAdvance: true, notifyOnError: true }
      );
      if (detected) {
        showToast(
          safeTranslate(
            "channelDetectedReadyForSetupToast",
            "Channel and TG Ads bot admin detected — ready for Step 2 then Step 3 to save permanently to registered channels"
          )
        );
      } else {
        showToast(
          safeTranslate(
            "noNewChannelDetectedYetToast",
            "No new channel with TG Ads bot as admin detected yet; make sure it is added then try again"
          )
        );
      }
    } catch {
      // تم عرض رسالة التنبيه مسبقاً عبر reportDetectionError
    } finally {
      checkBotNowBtn.disabled = false;
    }
  });

  const detectedSelectEl = document.getElementById("channel-select-detected");
  bindOnceListener(detectedSelectEl, "bound", "change", (e) => {
    const val = e.target.value;
    const found = detectedChannelsList.find(
      (ch) => isUnconfiguredChannel(ch) && getChannelId(ch) === String(val)
    );
    if (found) {
      selectedDetectedChannel = found;
      renderDetectedChannelPreview(found);
    } else {
      selectedDetectedChannel = null;
      renderDetectedChannelPreview(null);
    }
  });

  bindOnceListener(nextToStep3Btn, "bound", "click", () => {
    const selectEl = document.getElementById("channel-select-detected");
    const manualVal = input?.value?.trim() || "";
    if (!selectEl?.value && !selectedDetectedChannel && !manualVal) {
      showToast(
        safeTranslate(
          "selectDetectedOrEnterChannelFirst",
          "Please select a detected channel or enter a channel identifier first"
        )
      );
      return;
    }
    goToStep(3);
  });

  bindOnceListener(backToStep1Btn, "bound", "click", () => goToStep(1));
  bindOnceListener(backToStep2Btn, "bound", "click", () => goToStep(2));
  bindOnceListener(confirmAddChannelBtn, "bound", "click", finalizeChannelRegistration);

  // ==================== إدارة القنوات المسجلة ====================
  const closeAddChannelBtn = document.getElementById("btn-close-add-channel");
  bindOnceListener(closeAddChannelBtn, "bound", "click", () => {
    stopPolling();
    clearDetectedUIState();
    setPanelState("add-channel-panel", false);
  });

  bindOnceListener(myChannelsListEl, "detailsBound", "click", async (e) => {
    const expBtn = e.target.closest(".btn-toggle-channel-details");
    if (expBtn) {
      const id = expBtn.dataset.id;
      if (expandedChannelIds.has(id)) expandedChannelIds.delete(id);
      else expandedChannelIds.add(id);
      renderMyChannelsList();
      return;
    }

    const saveBtn = e.target.closest(".btn-save-channel-price");
    if (saveBtn) {
      const id = saveBtn.dataset.id;
      const selectEl = myChannelsListEl.querySelector(`.ch-edit-price[data-id="${id}"]`);
      const cpmPrice = selectEl ? Number(selectEl.value) : NaN;
      if (!Number.isFinite(cpmPrice) || cpmPrice < 1 || cpmPrice > 3) {
        showToast(safeTranslate("cpmRangeValidation", "Price must be between $1 and $3"));
        return;
      }
      const uid = resolveUserId();
      try {
        await updateChannelSettings(id, { cpmPrice, ownerTelegramId: uid });
        await loadAndRenderMyChannels(uid);
        showToast(safeTranslate("channelPriceUpdatedToast", "Channel price updated in TG Ads"));
      } catch (err) {
        showToast(getErrorMessage(err));
      }
    }
  });

  // ==================== أزرار قسم قنواتي ====================
  bindOnceListener(toggleBtn, "channelToggleBound", "click", async () => {
    clearDetectedUIState();
    resetChannelSetupInputsWithoutDefaults();
    setPanelState("add-channel-panel");

    if (panel && !panel.classList.contains("hidden")) {
      goToStep(1, { silent: true });
      const selectEl = document.getElementById("channel-select-detected");
      await loadDetectedChannels(selectEl, { autoAdvance: true, notifyOnError: true }).catch(
        () => false
      );
    }
  });

  bindOnceListener(refreshDetectedBtn, "channelRefreshBound", "click", async () => {
    const selectEl = document.getElementById("channel-select-detected");
    try {
      const detected = await loadDetectedChannels(selectEl, {
        autoAdvance: true,
        notifyOnError: true
      });
      showToast(
        detected
          ? safeTranslate(
              "channelDetectedReadyForSetupToast",
              "Channel and TG Ads bot admin detected — ready for Step 2 then Step 3 to save permanently to registered channels"
            )
          : safeTranslate(
              "detectedChannelsRefreshedToast",
              "Detected new channels list refreshed in TG Ads"
            )
      );
    } catch {
      // تم عرض رسالة التنبيه مسبقاً عبر reportDetectionError
    }
  });

  bindOnceListener(toggleListBtn, "channelListToggleBound", "click", async () => {
    stopPolling();
    setPanelState("my-channels-panel");
    const myPanel = document.getElementById("my-channels-panel");
    if (myPanel && !myPanel.classList.contains("hidden")) {
      await loadChannels().catch(() => {});
    }
  });

  bindOnceListener(submitConfigBtn, "channelConfigBound", "click", finalizeChannelRegistration);

  return {
    loadChannels,
    syncLiveChannelStats,
    renderPublisherAnalyticsBoard,
    selectChannelForCampaign,
    getActiveChannelsState: () => ({
      channels: [...moduleState.channels],
      preselectedCampaignChannelIds: [...moduleState.preselectedCampaignChannelIds],
      liveStats: moduleState.liveStats,
      lastSyncedAt: moduleState.lastSyncedAt
    }),
    destroy: () => {
      stopPolling();
      if (liveStatsTimerId) {
        clearInterval(liveStatsTimerId);
        liveStatsTimerId = null;
      }
      clearGlobalTimers();
    }
  };
}
