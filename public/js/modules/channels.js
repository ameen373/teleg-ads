import { t, getLang } from "/js/language/i18n.js";
import { showToast, showOnlyPanel, activateSection } from "/js/modules/ui.js";
import {
  fetchLiveStats,
  fetchMyChannels,
  updateChannelSettings,
  deleteChannel
} from "/js/modules/api.js";

const LIVE_STATS_INTERVAL_MS = 60 * 1000;
const SYNC_DEBOUNCE_MS = 1500;
const UNCONFIGURED_CHANNEL_STATUSES = new Set(["awaiting_setup", "discovered"]);
const PASSIVE_SYNC_OPTIONS = Object.freeze({ forceSync: false });
const FORCE_SYNC_OPTIONS = Object.freeze({ forceSync: true });
const DEFAULT_BOT_USERNAME = "AdTelega_bot";

let activeUserId = null;
let activeBotUsername = DEFAULT_BOT_USERNAME;
let activeDetailChannelId = null;
const expandedChannelIds = new Set();

let latestChannelsState = {
  channels: [],
  preselectedCampaignChannelIds: []
};

// حالة المزامنة الصامتة في الخلفية (منع التكرار + Debounce + احترام retry_after)
let inFlightSyncPromise = null;
let debounceSyncTimerId = null;
let pendingDebounceUserId = "";
let syncRateLimitUntilMs = 0;

const numberFormatterEnUs = new Intl.NumberFormat("en-US", {
  maximumFractionDigits: 0
});

const currencyFormatterEnUs = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2
});

function formatNumberEnUs(value) {
  const num = Number(value);
  return Number.isFinite(num) ? numberFormatterEnUs.format(num) : "0";
}

function formatUsdEnUs(value) {
  const num = Number(value);
  return Number.isFinite(num) ? currencyFormatterEnUs.format(num) : "0.00";
}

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

function extractRetryAfterMs(source) {
  if (!source || typeof source !== "object") return 0;
  const raw =
    source.retry_after ??
    source.retryAfter ??
    source.retryAfterSeconds ??
    source.data?.retry_after ??
    source.data?.retryAfter ??
    source.error?.retry_after ??
    source.error?.retryAfter;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return 0;
  // إذا كانت القيمة صغيرة يُفترض أنها بالثواني، وإلا فهي بالمللي ثانية
  return num < 10000 ? Math.ceil(num * 1000) : Math.ceil(num);
}

function recordSyncRetryAfter(source) {
  const waitMs = extractRetryAfterMs(source);
  if (waitMs > 0) {
    syncRateLimitUntilMs = Math.max(syncRateLimitUntilMs, Date.now() + waitMs);
  }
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
    bot_removed: {
      label: safeTranslate("statusPermissionLost", "Bot Permission Lost"),
      cls: "status-permission_lost"
    },
    archived: {
      label: safeTranslate("statusArchived", "Archived"),
      cls: "status-rejected"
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

function getLanguagesList() {
  const metaLangs = window.__TELEGA_META__?.languages;
  if (Array.isArray(metaLangs) && metaLangs.length > 0) {
    return metaLangs;
  }
  return [
    { code: "ar", label: "العربية" },
    { code: "en", label: "English" },
    { code: "ru", label: "Русский" },
    { code: "fa", label: "فارسی" },
    { code: "other", label: "Other" }
  ];
}

function getCategoriesList() {
  const metaCats = window.__TELEGA_META__?.categories;
  if (Array.isArray(metaCats) && metaCats.length > 0) {
    return metaCats;
  }
  const lang = typeof getLang === "function" ? getLang() : "ar";
  return [
    { id: "tech", ar: "تقنية", en: "Tech" },
    { id: "news", ar: "أخبار", en: "News" },
    { id: "crypto", ar: "عملات رقمية", en: "Crypto" },
    { id: "education", ar: "تعليم", en: "Education" },
    { id: "entertainment", ar: "ترفيه", en: "Entertainment" },
    { id: "business", ar: "أعمال", en: "Business" },
    { id: "other", ar: "أخرى", en: "Other" }
  ].map((c) => ({ id: c.id, label: lang === "ar" ? c.ar : c.en }));
}

function isBotAdminInChannel(ch) {
  return Boolean(ch?.isBotAdmin ?? ch?.botHasAdmin ?? ch?.botIsAdmin);
}

function isUnconfiguredChannel(ch) {
  const status = String(ch?.status || "").trim();
  return UNCONFIGURED_CHANNEL_STATUSES.has(status);
}

function isArchivedChannel(ch) {
  return Boolean(ch?.deletedAt || ch?.isArchived || String(ch?.status || "") === "archived");
}

function isRegisteredChannel(ch) {
  return Boolean(ch) && !isUnconfiguredChannel(ch) && !isArchivedChannel(ch);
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

function getChannelSubscriberDelta24h(ch) {
  if (ch?.subscribersDelta24h !== undefined && ch?.subscribersDelta24h !== null) {
    const val = Number(ch.subscribersDelta24h);
    return Number.isFinite(val) ? val : 0;
  }
  const current = getChannelSubscribersCount(ch);
  const prev = Number(ch?.subscribersPrev24h);
  if (Number.isFinite(prev)) {
    return current - prev;
  }
  return 0;
}

function getChannelViewsDelivered(ch) {
  const val = ch?.totalViewsDelivered ?? ch?.viewsDelivered ?? ch?.totalViews ?? 0;
  return Number.isFinite(Number(val)) ? Number(val) : 0;
}

function getChannelEarnedUsd(ch) {
  const val = ch?.totalEarned ?? ch?.totalEarnedUsd ?? ch?.earnedUsd ?? 0;
  return Number.isFinite(Number(val)) ? Number(val) : 0;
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

function getChannelPhotoVersion(ch) {
  const photoUrl = getValidChannelPhotoUrl(ch);
  if (!photoUrl) return "";
  const versionRaw =
    ch?.photoVersion ??
    ch?.photoUpdatedAt ??
    ch?.avatarVersion ??
    ch?.lastSyncedAt ??
    "";
  const versionStr = String(versionRaw || "").trim();
  if (!versionStr) return "";
  let hash = 0;
  const seed = `${photoUrl}|${versionStr}`;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return hash.toString(36);
}

function buildCacheBustedPhotoUrl(ch) {
  const photoUrl = getValidChannelPhotoUrl(ch);
  if (!photoUrl) return "";
  if (/^data:image\//i.test(photoUrl)) return photoUrl;
  const version = getChannelPhotoVersion(ch);
  if (!version) return photoUrl;
  const sep = photoUrl.includes("?") ? "&" : "?";
  return `${photoUrl}${sep}v=${encodeURIComponent(version)}`;
}

function getChannelAvatarInitial(ch) {
  const title = String(getChannelDisplayTitle(ch, false) || "").trim();
  const cleanTitle = title.replace(/^@/, "");
  if (cleanTitle) {
    return Array.from(cleanTitle)[0].toUpperCase();
  }
  return "T";
}

function renderChannelAvatarHtml(ch, titleText) {
  const safeTitle = escapeHtml(titleText || safeTranslate("channelLabel", "Channel"));
  const initial = escapeHtml(getChannelAvatarInitial(ch));
  const photoSrc = buildCacheBustedPhotoUrl(ch);
  const photoVersion = escapeHtml(getChannelPhotoVersion(ch));

  if (!photoSrc) {
    return `
      <div class="channel-avatar-wrap" data-photo-fallback="true">
        <div class="channel-avatar channel-avatar-fallback" aria-label="${safeTitle}">${initial}</div>
      </div>
    `;
  }

  const safeSrc = escapeHtml(photoSrc);
  return `
    <div class="channel-avatar-wrap" data-photo-version="${photoVersion}">
      <img
        src="${safeSrc}"
        alt="${safeTitle}"
        class="channel-avatar channel-avatar-img"
        loading="lazy"
        decoding="async"
      />
      <div class="channel-avatar channel-avatar-fallback is-hidden" style="display:none;" aria-hidden="true">${initial}</div>
    </div>
  `;
}

function bindAvatarFallbackDelegation(rootEl) {
  if (!rootEl || rootEl.dataset.avatarFallbackBound) return;
  rootEl.dataset.avatarFallbackBound = "true";
  rootEl.addEventListener(
    "error",
    (e) => {
      const img = e.target;
      if (!(img instanceof HTMLImageElement) || !img.classList.contains("channel-avatar-img")) {
        return;
      }
      img.style.display = "none";
      img.classList.add("is-hidden");
      const wrap = img.closest(".channel-avatar-wrap");
      if (wrap) {
        wrap.dataset.photoFallback = "true";
        const fallback = wrap.querySelector(".channel-avatar-fallback");
        if (fallback) {
          fallback.style.display = "flex";
          fallback.classList.remove("is-hidden");
        }
      }
    },
    true
  );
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
    const stored =
      sessionStorage.getItem("telega_ads_init_data") ||
      localStorage.getItem("telega_ads_init_data");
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

function renderChannelDetailPanel(channelId) {
  const panel = document.getElementById("channel-detail-panel");
  const content = document.getElementById("channel-detail-content");
  const listPanel = document.getElementById("my-channels-panel");
  const addPanel = document.getElementById("add-channel-panel");

  if (!panel || !content) return;

  bindAvatarFallbackDelegation(panel);

  const ch = latestChannelsState.channels.find((item) => getChannelId(item) === String(channelId));
  if (!ch) {
    activeDetailChannelId = null;
    panel.classList.add("hidden");
    content.innerHTML = "";
    if (listPanel) listPanel.classList.remove("hidden");
    return;
  }

  activeDetailChannelId = getChannelId(ch);
  if (addPanel) addPanel.classList.add("hidden");
  if (listPanel) listPanel.classList.add("hidden");
  panel.classList.remove("hidden");

  const chId = getChannelId(ch);
  const safeId = escapeHtml(chId);
  const badge = getStatusBadge(ch?.status);
  const displayTitle = getChannelDisplayTitle(ch, true);
  const title = escapeHtml(displayTitle);
  const usernameText = escapeHtml(getChannelUsernameText(ch));
  const avatarHtml = renderChannelAvatarHtml(ch, displayTitle);
  const subscribers = formatNumberEnUs(getChannelSubscribersCount(ch));
  const views = formatNumberEnUs(getChannelViewsDelivered(ch));
  const earned = formatUsdEnUs(getChannelEarnedUsd(ch));
  const botAdminOk = isBotAdminInChannel(ch);

  const hasCpm =
    ch?.cpmPrice !== undefined &&
    ch?.cpmPrice !== null &&
    ch?.cpmPrice !== "" &&
    Number.isFinite(Number(ch?.cpmPrice));
  const cpmValue = hasCpm ? Number(ch.cpmPrice) : 1;
  const currentLang = String(ch?.language || "ar");
  const currentCategory = String(ch?.category || "other");

  const langOptions = getLanguagesList();
  const catOptions = getCategoriesList();

  const backBtnText = escapeHtml(safeTranslate("backToChannelsBtn", "← رجوع للقائمة"));
  const subscribersLabel = escapeHtml(safeTranslate("channelSubscribersLabel", "Subscribers"));
  const deliveredViewsLabel = escapeHtml(safeTranslate("channelDeliveredViewsLabel", "Views delivered"));
  const earningsLabel = escapeHtml(safeTranslate("channelEarningsLabel", "Earnings"));
  const botAdminPermLabel = escapeHtml(
    safeTranslate("channelBotAdminLabel", "TG Ads bot admin permission")
  );
  const yesLabel = escapeHtml(safeTranslate("yesLabel", "Yes"));
  const noLabel = escapeHtml(safeTranslate("noLabel", "No"));
  const priceRangeLabel = escapeHtml(safeTranslate("channelPriceRangeLabel", "Price ($1 - $3)"));
  const languageLabel = escapeHtml(safeTranslate("languageLabel", "Language"));
  const categoryLabel = escapeHtml(safeTranslate("categoryLabel", "Category"));
  const saveBtnText = escapeHtml(safeTranslate("saveBtn", "Save"));
  const archiveBtnText = escapeHtml(safeTranslate("archiveChannelBtn", "أرشفة القناة"));

  content.innerHTML = `
    <div class="panel-header" style="margin-bottom:12px;">
      <button type="button" class="secondary-btn btn-sm btn-back-to-channels">${backBtnText}</button>
      <span class="status-pill ${badge.cls}">${escapeHtml(badge.label)}</span>
    </div>

    <div class="item-top" style="margin-bottom:12px;">
      <div class="item-header" style="margin-bottom:0;min-width:0;flex:1;">
        ${avatarHtml}
        <div style="min-width:0;">
          <h3 class="card-title" style="margin:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${title}</h3>
          ${usernameText ? `<div class="hint-text" dir="ltr">${usernameText}</div>` : ""}
        </div>
      </div>
      <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;flex-wrap:wrap;">
        <button type="button" class="btn btn-danger btn-sm btn-detail-archive" data-id="${safeId}">${archiveBtnText}</button>
      </div>
    </div>

    <div class="stats-grid compact-grid" style="margin-bottom:14px;">
      <div class="stat-card glass-panel">
        <span class="stat-label">${subscribersLabel}</span>
        <strong class="stat-value" dir="ltr">${subscribers}</strong>
      </div>
      <div class="stat-card glass-panel">
        <span class="stat-label">${deliveredViewsLabel}</span>
        <strong class="stat-value" dir="ltr">${views}</strong>
      </div>
      <div class="stat-card glass-panel">
        <span class="stat-label">${earningsLabel}</span>
        <strong class="stat-value highlight-success" dir="ltr">$${earned}</strong>
      </div>
      <div class="stat-card glass-panel">
        <span class="stat-label">${botAdminPermLabel}</span>
        <strong class="stat-value">${botAdminOk ? yesLabel : noLabel}</strong>
      </div>
    </div>

    <form id="channel-detail-edit-form" class="form-stack" data-id="${safeId}">
      <div class="inline-two">
        <label class="field">
          <span>${priceRangeLabel}</span>
          <input
            type="number"
            id="detail-cpm-input"
            class="modern-input"
            dir="ltr"
            step="0.5"
            min="1"
            max="3"
            value="${escapeHtml(String(cpmValue))}"
          />
        </label>
        <label class="field">
          <span>${languageLabel}</span>
          <select id="detail-language-select" class="modern-input">
            ${langOptions
              .map((l) => {
                const val = typeof l === "string" ? l : l?.code || l?.name || "";
                const lbl = typeof l === "string" ? l : l?.label || l?.name || val;
                return `<option value="${escapeHtml(val)}" ${currentLang === val ? "selected" : ""}>${escapeHtml(lbl)}</option>`;
              })
              .join("")}
          </select>
        </label>
      </div>

      <label class="field" style="margin-top:8px;">
        <span>${categoryLabel}</span>
        <select id="detail-category-select" class="modern-input">
          ${catOptions
            .map((c) => {
              const val = typeof c === "string" ? c : c?.id || c?.name || "";
              const lbl =
                typeof c === "string" ? c : c?.label || c?.ar || c?.en || c?.name || val;
              return `<option value="${escapeHtml(val)}" ${currentCategory === val ? "selected" : ""}>${escapeHtml(lbl)}</option>`;
            })
            .join("")}
        </select>
      </label>

      <div style="display:flex;gap:8px;margin-top:12px;flex-wrap:wrap;">
        <button type="submit" class="primary-btn btn-sm btn-detail-save" data-id="${safeId}">${saveBtnText}</button>
      </div>
    </form>
  `;
}

function closeChannelDetailPanel() {
  activeDetailChannelId = null;
  const detailPanel = document.getElementById("channel-detail-panel");
  const detailContent = document.getElementById("channel-detail-content");
  const listPanel = document.getElementById("my-channels-panel");
  if (detailPanel) detailPanel.classList.add("hidden");
  if (detailContent) detailContent.innerHTML = "";
  if (listPanel) listPanel.classList.remove("hidden");
}

export function getActiveChannelsState() {
  return {
    channels: [...latestChannelsState.channels],
    preselectedCampaignChannelIds: [...latestChannelsState.preselectedCampaignChannelIds]
  };
}

/**
 * محفوظة للتوافق الخلفي فقط؛ تم إلغاء تحديد قناة لإنشاء حملة من قسم القنوات المسجلة
 */
export function selectChannelForCampaign(_channelId) {
  latestChannelsState.preselectedCampaignChannelIds = [];
  try {
    delete window.__TELEGA_CAMPAIGN_PRESELECT__;
  } catch {
    // تجاهل أخطاء الوصول إلى window
  }
  return [];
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
      getChannelEarnedUsd(oldCh).toFixed(4) !== getChannelEarnedUsd(ch).toFixed(4) ||
      getChannelSubscribersCount(oldCh) !== getChannelSubscribersCount(ch) ||
      getChannelSubscriberDelta24h(oldCh) !== getChannelSubscriberDelta24h(ch) ||
      String(oldCh?.lastSyncedAt || "") !== String(ch?.lastSyncedAt || "") ||
      String(oldCh?.status || "") !== String(ch?.status || "") ||
      String(oldCh?.cpmPrice ?? "") !== String(ch?.cpmPrice ?? "") ||
      String(oldCh?.title || "") !== String(ch?.title || "") ||
      String(getValidChannelPhotoUrl(oldCh)) !== String(getValidChannelPhotoUrl(ch)) ||
      String(getChannelPhotoVersion(oldCh)) !== String(getChannelPhotoVersion(ch)) ||
      Boolean(oldCh?.syncError || oldCh?.lastSyncError) !== Boolean(ch?.syncError || ch?.lastSyncError)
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

    recordSyncRetryAfter(matched);

    const nextViews =
      matched.totalViewsDelivered ??
      matched.viewsDelivered ??
      matched.totalViews ??
      ch.totalViewsDelivered;
    const nextEarned =
      matched.totalEarned ??
      matched.totalEarnedUsd ??
      matched.earnedUsd ??
      ch.totalEarned;
    const nextPhoto =
      matched.photoUrl ?? matched.photo ?? matched.photo_url ?? matched.avatar ?? ch.photoUrl;

    return {
      ...ch,
      ...(nextViews !== undefined ? { totalViewsDelivered: Number(nextViews) } : {}),
      ...(nextEarned !== undefined ? { totalEarned: Number(nextEarned) } : {}),
      ...(matched.subscribers !== undefined ? { subscribers: Number(matched.subscribers) } : {}),
      ...(matched.subscribersDelta24h !== undefined
        ? { subscribersDelta24h: Number(matched.subscribersDelta24h) }
        : {}),
      ...(matched.lastSyncedAt !== undefined ? { lastSyncedAt: matched.lastSyncedAt } : {}),
      ...(matched.photoUpdatedAt !== undefined ? { photoUpdatedAt: matched.photoUpdatedAt } : {}),
      ...(nextPhoto !== undefined ? { photoUrl: nextPhoto } : {}),
      ...(matched.status !== undefined ? { status: matched.status } : {}),
      ...(matched.syncError !== undefined ? { syncError: matched.syncError } : {}),
      ...(matched.lastSyncError !== undefined ? { lastSyncError: matched.lastSyncError } : {})
    };
  });
}

function renderMyChannelsListElement(container, channels) {
  if (!container) return;

  bindAvatarFallbackDelegation(container);
  container.innerHTML = "";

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
  const botAdminPermLabel = escapeHtml(
    safeTranslate("channelBotAdminLabel", "TG Ads bot admin permission")
  );
  const delta24hLabel = escapeHtml(safeTranslate("delta24hLabel", "24h"));
  const syncErrorText = escapeHtml(safeTranslate("channelSyncErrorBadge", "Sync error"));
  const yesLabel = escapeHtml(safeTranslate("yesLabel", "Yes"));
  const noLabel = escapeHtml(safeTranslate("noLabel", "No"));
  const editBtnText = escapeHtml(safeTranslate("editChannelBtn", "تعديل القناة"));
  const archiveBtnText = escapeHtml(safeTranslate("archiveChannelBtn", "أرشفة القناة"));

  container.innerHTML = uniqueRegisteredChannels
    .map((ch) => {
      const chId = getChannelId(ch);
      const isExpanded = expandedChannelIds.has(chId);
      const badge = getStatusBadge(ch?.status);
      const displayTitle = getChannelDisplayTitle(ch, true);
      const title = escapeHtml(displayTitle);
      const avatarHtml = renderChannelAvatarHtml(ch, displayTitle);
      const subscribersRaw = getChannelSubscribersCount(ch);
      const subscribersText = formatNumberEnUs(subscribersRaw);
      const delta24h = getChannelSubscriberDelta24h(ch);
      const deltaPrefix = delta24h > 0 ? "+" : "";
      const delta24hText = `${deltaPrefix}${formatNumberEnUs(delta24h)}`;

      const hasCpm =
        ch?.cpmPrice !== undefined &&
        ch?.cpmPrice !== null &&
        ch?.cpmPrice !== "" &&
        Number.isFinite(Number(ch?.cpmPrice));
      const cpmPrice = hasCpm ? Number(ch.cpmPrice) : null;
      const cpmBadgeText =
        cpmPrice !== null ? `$${escapeHtml(String(cpmPrice))} / 1K` : cpmNotSetText;
      const cpmText = cpmPrice !== null ? `$${escapeHtml(String(cpmPrice))}` : notSpecifiedText;
      const currentLang = String(ch?.language || "ar");
      const currentCategory = String(ch?.category || "other");
      const lang = escapeHtml(currentLang || notSpecifiedText);
      const category = escapeHtml(getCategoryLabel(currentCategory));
      const views = formatNumberEnUs(getChannelViewsDelivered(ch));
      const earned = formatUsdEnUs(getChannelEarnedUsd(ch));
      const safeId = escapeHtml(chId);
      const botAdminOk = isBotAdminInChannel(ch);
      const hasSyncError = Boolean(ch?.syncError || ch?.lastSyncError);

      return `
        <div class="item-card channel-card" data-channel-id="${safeId}">
          <div class="item-top">
            <div class="item-header" style="margin-bottom:0;min-width:0;flex:1;">
              ${avatarHtml}
              <div style="min-width:0;">
                <strong style="display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${title}</strong>
                <div class="channel-tags-row">
                  <span class="status-pill ${badge.cls}">${escapeHtml(badge.label)}</span>
                  ${hasSyncError ? `<span class="channel-meta-sep">|</span><span class="status-pill status-rejected">${syncErrorText}</span>` : ""}
                </div>
              </div>
            </div>
            <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;flex-wrap:wrap;">
              <span class="pill" dir="ltr">${cpmBadgeText}</span>
              <button type="button" class="btn btn-ghost btn-sm btn-toggle-channel-details" data-id="${safeId}">
                ${isExpanded ? "▲" : "▼"}
              </button>
            </div>
          </div>

          <p class="hint-text channel-metrics-line">
            <span>${subscribersLabel}: <strong dir="ltr">${subscribersText}</strong></span>
            <span class="channel-meta-sep">|</span>
            <span>${delta24hLabel}: <strong dir="ltr">${delta24hText}</strong></span>
            <span class="channel-meta-sep">|</span>
            <span>${cpmPer1kLabel}: <strong dir="ltr">${cpmText}</strong></span>
          </p>
          <p class="hint-text channel-metrics-line">
            <span>${languageLabel}: <strong>${lang}</strong></span>
            <span class="channel-meta-sep">|</span>
            <span>${categoryLabel}: <strong>${category}</strong></span>
          </p>
          <p class="hint-text channel-metrics-line">
            <span>${deliveredViewsLabel}: <strong dir="ltr">${views}</strong></span>
            <span class="channel-meta-sep">|</span>
            <span>${earningsLabel}: <strong dir="ltr">$${earned}</strong></span>
          </p>

          <div class="item-details ${isExpanded ? "" : "hidden"}" id="ch-details-${safeId}">
            <div>${botAdminPermLabel}: <strong>${botAdminOk ? yesLabel : noLabel}</strong></div>
            <div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap;">
              <button type="button" class="btn btn-secondary btn-sm btn-edit-channel" data-id="${safeId}">${editBtnText}</button>
              <button type="button" class="btn btn-danger btn-sm btn-archive-channel" data-id="${safeId}">${archiveBtnText}</button>
            </div>
          </div>
        </div>
      `;
    })
    .join("");
}

async function performSilentSyncNow(uid) {
  const now = Date.now();
  if (now < syncRateLimitUntilMs) {
    return null;
  }
  if (inFlightSyncPromise) {
    return inFlightSyncPromise;
  }

  inFlightSyncPromise = (async () => {
    try {
      const [liveData, freshChannelsRes] = await Promise.all([
        fetchLiveStats(uid, PASSIVE_SYNC_OPTIONS).catch((err) => {
          recordSyncRetryAfter(err);
          return null;
        }),
        fetchMyChannels(uid, PASSIVE_SYNC_OPTIONS).catch((err) => {
          recordSyncRetryAfter(err);
          return null;
        })
      ]);

      if (liveData) recordSyncRetryAfter(liveData);
      if (freshChannelsRes) recordSyncRetryAfter(freshChannelsRes);

      const freshChannels = Array.isArray(freshChannelsRes?.channels)
        ? freshChannelsRes.channels.filter(isRegisteredChannel)
        : null;

      const baseChannels = freshChannels || [...latestChannelsState.channels];
      const nextChannels = liveData
        ? mergeChannelsWithLiveStats(baseChannels, liveData).filter(isRegisteredChannel)
        : baseChannels;

      if (hasChannelStatsChanged(latestChannelsState.channels, nextChannels)) {
        latestChannelsState.channels = nextChannels;
        renderMyChannelsListElement(
          document.getElementById("my-channels-list"),
          latestChannelsState.channels
        );
        if (activeDetailChannelId) {
          renderChannelDetailPanel(activeDetailChannelId);
        }
      }

      return liveData || (freshChannels ? { channels: nextChannels } : null);
    } catch (err) {
      recordSyncRetryAfter(err);
      return null;
    } finally {
      inFlightSyncPromise = null;
    }
  })();

  return inFlightSyncPromise;
}

export async function syncLiveChannelStats(userId = "") {
  const uid = String(userId || activeUserId || "").trim();
  if (!uid) return null;
  activeUserId = uid;
  pendingDebounceUserId = uid;

  if (Date.now() < syncRateLimitUntilMs) {
    return null;
  }

  if (inFlightSyncPromise) {
    return inFlightSyncPromise;
  }

  return new Promise((resolve) => {
    if (debounceSyncTimerId) {
      clearTimeout(debounceSyncTimerId);
    }
    debounceSyncTimerId = setTimeout(async () => {
      debounceSyncTimerId = null;
      const targetUid = pendingDebounceUserId || uid;
      const result = await performSilentSyncNow(targetUid);
      resolve(result);
    }, SYNC_DEBOUNCE_MS);
  });
}

export async function loadAndRenderMyChannels(userId, options = FORCE_SYNC_OPTIONS) {
  try {
    if (userId) activeUserId = String(userId);
    const syncOpts = options?.forceSync === false ? PASSIVE_SYNC_OPTIONS : FORCE_SYNC_OPTIONS;
    const data = await fetchMyChannels(activeUserId || userId, syncOpts);
    recordSyncRetryAfter(data);
    const rawChannels = Array.isArray(data?.channels) ? data.channels : [];
    latestChannelsState.channels = rawChannels.filter(isRegisteredChannel);
    renderMyChannelsListElement(
      document.getElementById("my-channels-list"),
      latestChannelsState.channels
    );
    if (activeDetailChannelId) {
      renderChannelDetailPanel(activeDetailChannelId);
    }
  } catch (err) {
    recordSyncRetryAfter(err);
    showToast(getErrorMessage(err));
  }
}

export function initChannelsModule(apiServiceOrCtx) {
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
  const channelDetailPanelEl = document.getElementById("channel-detail-panel");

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

  bindAvatarFallbackDelegation(panel);
  bindAvatarFallbackDelegation(myChannelsListEl);
  bindAvatarFallbackDelegation(channelDetailPanelEl);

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
    recordSyncRetryAfter(liveData);
    const prevChannels = [...moduleState.channels];
    const nextChannels = mergeChannelsWithLiveStats(prevChannels, liveData).filter(
      isRegisteredChannel
    );

    if (hasChannelStatsChanged(prevChannels, nextChannels)) {
      moduleState.channels = nextChannels;
      if (isContextObj) {
        apiServiceOrCtx.myChannels = nextChannels;
      }
      renderMyChannelsList();
      if (activeDetailChannelId) {
        renderChannelDetailPanel(activeDetailChannelId);
      }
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
        syncLiveChannelStats(uid).catch(() => {});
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
            syncLiveChannelStats(uid).catch(() => {});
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
        syncLiveChannelStats(uid).catch(() => {});
      }
    }, LIVE_STATS_INTERVAL_MS);
  }

  startLiveChannelStatsPolling();

  function syncBotLinks() {
    const metaUsername =
      window.TELEGA_META?.botUsername ?? window.__TELEGA_META__?.botUsername;
    const cleanBot = String(
      metaUsername || activeBotUsername || DEFAULT_BOT_USERNAME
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

    if (panelId !== "channel-detail-panel" && channelDetailPanelEl) {
      activeDetailChannelId = null;
      channelDetailPanelEl.classList.add("hidden");
    }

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
    const subs = formatNumberEnUs(getChannelSubscribersCount(ch));
    const isAdmin = isBotAdminInChannel(ch);
    const adminBadgeText = escapeHtml(
      isAdmin
        ? safeTranslate("botIsAdminBadge", "TG Ads bot is admin")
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
            ${username ? `<div class="hint-text" dir="ltr">${username}</div>` : ""}
          </div>
        </div>
        <span class="pill" style="flex-shrink:0;">${adminBadgeText}</span>
      </div>
      <p class="hint-text" style="margin-top:6px;">${subscribersLabel}: <strong dir="ltr">${subs}</strong></p>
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
          rawCpm !== "" ? `<span dir="ltr">$${escapeHtml(rawCpm)}</span>` : notSpecifiedText
        }</p>
        <p class="hint-text">${languageLabel}: ${
          language ? escapeHtml(language) : notSpecifiedText
        } <span class="channel-meta-sep">|</span> ${categoryLabel}: ${category ? escapeHtml(getCategoryLabel(category)) : notSpecifiedText}</p>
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
      opt.textContent = `${getChannelDisplayTitle(ch)} (${formatNumberEnUs(getChannelSubscribersCount(ch))} ${subscribersWord})`;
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
      recordSyncRetryAfter(data);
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
      let errBody = null;
      try {
        errBody = await resp.json();
        recordSyncRetryAfter(errBody);
        serverError = errBody?.error || errBody?.message || "";
      } catch {
        // تجاهل خطأ تحليل JSON
      }
      const err = new Error(serverError || formatDetectionFailureMessage(resp.status));
      err.status = resp.status;
      if (errBody && typeof errBody === "object") {
        err.retry_after = errBody.retry_after ?? errBody.retryAfter;
      }
      throw err;
    }

    const data = await resp.json();
    recordSyncRetryAfter(data);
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

      selectedDetectedChannel = candidate || null;

      syncDetectedSelectOptions(unconfiguredFetched);
      if (selectElement) {
        selectElement.value = candidate ? getChannelId(candidate) : "";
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

  async function loadChannels(options = PASSIVE_SYNC_OPTIONS) {
    const syncOpts = options?.forceSync ? FORCE_SYNC_OPTIONS : PASSIVE_SYNC_OPTIONS;
    try {
      const userId = resolveUserId();
      if (userId) activeUserId = userId;

      if (typeof apiService?.getMyChannels === "function" && userId) {
        try {
          const res = await apiService.getMyChannels(userId, syncOpts);
          recordSyncRetryAfter(res);
          if (Array.isArray(res?.channels)) {
            const registeredOnly = res.channels.filter(isRegisteredChannel);
            moduleState.channels = registeredOnly;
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

      if (typeof apiService?.getChannels === "function") {
        const res = await apiService.getChannels(syncOpts);
        recordSyncRetryAfter(res);
        const channels = Array.isArray(res?.channels)
          ? res.channels.filter(isRegisteredChannel)
          : moduleState.channels.filter(isRegisteredChannel);
        moduleState.channels = channels;
        if (isContextObj) {
          apiServiceOrCtx.myChannels = channels;
        }
        renderMyChannelsList();
        return { channels: [...moduleState.channels] };
      }

      const data = await fetchMyChannels(userId, syncOpts);
      recordSyncRetryAfter(data);
      const rawChannels = Array.isArray(data?.channels) ? data.channels : [];
      const registeredOnly = rawChannels.filter(isRegisteredChannel);
      moduleState.channels = registeredOnly;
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
      const isInDetectedList =
        Boolean(chosenId) &&
        detectedChannelsList.some((ch) => getChannelId(ch) === String(chosenId));

      const shouldAddViaApi =
        Boolean(manualIdentifier) &&
        (!chosenId || !isInDetectedList) &&
        typeof apiService?.addChannel === "function";

      if (shouldAddViaApi) {
        const added = await apiService.addChannel(manualIdentifier, {
          ownerId,
          cpmPrice,
          language,
          category
        });
        const addedChannel = added?.channel || null;
        const resolvedAddedId = String(added?.id || addedChannel?.id || addedChannel?.chatId || "");
        if (resolvedAddedId) {
          targetChannelId = resolvedAddedId;
        }
        if (addedChannel && isRegisteredChannel(addedChannel)) {
          registeredChannelDoc = { id: targetChannelId || resolvedAddedId, ...addedChannel };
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
      } else if (registeredChannelDoc) {
        showToast(safeTranslate("channelAddedSuccess", "Channel added to TG Ads successfully"));
      } else if (manualIdentifier && typeof apiService?.addChannel === "function") {
        const added = await apiService.addChannel(manualIdentifier, {
          ownerId,
          cpmPrice,
          language,
          category
        });
        if (added?.channel) {
          registeredChannelDoc = {
            id: String(added?.id || added?.channel?.id || added?.channel?.chatId || ""),
            ...added.channel
          };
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

      await loadChannels(FORCE_SYNC_OPTIONS);
      await loadAndRenderMyChannels(ownerId, FORCE_SYNC_OPTIONS);
      setPanelState("my-channels-panel", true);
    } catch (err) {
      showToast(getErrorMessage(err));
    } finally {
      if (activeBtn) activeBtn.disabled = false;
    }
  }

  async function archiveChannelById(id, triggerBtn = null) {
    if (!id) return false;
    const ch = moduleState.channels.find((item) => getChannelId(item) === id);
    const chTitle = getChannelDisplayTitle(ch, true) || id;

    const confirmMsg = safeTranslate(
      "confirmArchiveChannelMsg",
      `هل أنت متأكد من أرشفة القناة "${chTitle}" في TG Ads؟ لن تظهر في السوق بعد الأرشفة، وسيتم رفض الأرشفة تلقائيا إذا كانت مرتبطة بحملات نشطة أو أرباح معلقة.`,
      { title: chTitle }
    );
    if (!window.confirm(confirmMsg)) {
      return false;
    }

    const uid = resolveUserId();
    if (triggerBtn) triggerBtn.disabled = true;
    try {
      const res = await deleteChannel(id, uid);
      if (res?.ok === false) {
        showToast(res?.error || safeTranslate("channelArchiveBlockedToast", "تعذر أرشفة القناة"));
        return false;
      }
      expandedChannelIds.delete(id);
      if (activeDetailChannelId === id) {
        closeChannelDetailPanel();
      }
      await loadAndRenderMyChannels(uid, FORCE_SYNC_OPTIONS);
      showToast(safeTranslate("channelArchivedToast", "تمت أرشفة القناة في TG Ads"));
      return true;
    } catch (err) {
      showToast(getErrorMessage(err));
      return false;
    } finally {
      if (triggerBtn) triggerBtn.disabled = false;
    }
  }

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
      // تم عرض رسالة التنبيه مسبقا عبر reportDetectionError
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

    const editBtn = e.target.closest(".btn-edit-channel");
    if (editBtn) {
      const id = editBtn.dataset.id;
      if (!id) return;
      stopPolling();
      renderChannelDetailPanel(id);
      return;
    }

    const archiveBtn = e.target.closest(".btn-archive-channel");
    if (archiveBtn) {
      const id = archiveBtn.dataset.id;
      await archiveChannelById(id, archiveBtn);
    }
  });

  // ==================== واجهة القناة المستقلة (#channel-detail-panel) ====================
  bindOnceListener(channelDetailPanelEl, "detailClickBound", "click", async (e) => {
    if (e.target.closest(".btn-back-to-channels")) {
      closeChannelDetailPanel();
      return;
    }

    const archiveBtn = e.target.closest(".btn-detail-archive");
    if (archiveBtn) {
      const id = archiveBtn.dataset.id || activeDetailChannelId;
      await archiveChannelById(id, archiveBtn);
    }
  });

  bindOnceListener(channelDetailPanelEl, "detailSubmitBound", "submit", async (e) => {
    const form = e.target.closest("#channel-detail-edit-form");
    if (!form) return;
    e.preventDefault();

    const id = form.dataset.id || activeDetailChannelId;
    if (!id) return;

    const cpmVal = Number(document.getElementById("detail-cpm-input")?.value);
    const language = String(document.getElementById("detail-language-select")?.value || "").trim();
    const category = String(document.getElementById("detail-category-select")?.value || "").trim();

    if (!Number.isFinite(cpmVal) || cpmVal < 1 || cpmVal > 3) {
      showToast(safeTranslate("cpmRangeValidation", "Price must be between $1 and $3"));
      return;
    }

    const saveBtn = form.querySelector(".btn-detail-save");
    const uid = resolveUserId();
    if (saveBtn) saveBtn.disabled = true;
    try {
      await updateChannelSettings(id, {
        cpmPrice: cpmVal,
        language,
        category,
        ownerTelegramId: uid
      });
      await loadAndRenderMyChannels(uid, FORCE_SYNC_OPTIONS);
      renderChannelDetailPanel(id);
      showToast(safeTranslate("channelUpdatedToast", "تم تحديث إعدادات القناة في TG Ads"));
    } catch (err) {
      showToast(getErrorMessage(err));
    } finally {
      if (saveBtn) saveBtn.disabled = false;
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
      // تم عرض رسالة التنبيه مسبقا عبر reportDetectionError
    }
  });

  bindOnceListener(toggleListBtn, "channelListToggleBound", "click", async () => {
    stopPolling();
    setPanelState("my-channels-panel");
    const myPanel = document.getElementById("my-channels-panel");
    if (myPanel && !myPanel.classList.contains("hidden")) {
      await loadChannels(FORCE_SYNC_OPTIONS).catch(() => {});
    }
  });

  bindOnceListener(submitConfigBtn, "channelConfigBound", "click", finalizeChannelRegistration);

  return {
    loadChannels,
    syncLiveChannelStats,
    selectChannelForCampaign,
    getActiveChannelsState: () => ({
      channels: [...moduleState.channels],
      preselectedCampaignChannelIds: [...moduleState.preselectedCampaignChannelIds]
    })
  };
}
