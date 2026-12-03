import { t, getLang } from "/js/language/i18n.js";
import { showToast, showOnlyPanel, activateSection } from "/js/modules/ui.js";
import {
  fetchLiveStats,
  fetchMyChannels,
  createOrLinkChannel,
  updateChannelSettings
} from "/js/modules/api.js";

const LIVE_STATS_INTERVAL_MS = 15 * 1000;

let activeUserId = null;
let activeBotUsername = "adTelega_bot";
const expandedChannelIds = new Set();

let latestChannelsState = {
  channels: [],
  preselectedCampaignChannelIds: []
};

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeTranslate(key, fallback = "") {
  try {
    if (typeof t === "function") {
      const result = t(key);
      if (typeof result === "string" && result.trim() !== "" && result !== key) {
        return result;
      }
    }
  } catch {
    // تجاهل أخطاء الترجمة واستخدام القيمة الاحتياطية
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
    approved: { label: safeTranslate("statusApproved", "معتمد"), cls: "status-approved" },
    pending_admin: {
      label: safeTranslate("statusPendingAdmin", "بانتظار المراجعة"),
      cls: "status-pending_admin"
    },
    awaiting_setup: {
      label: safeTranslate("statusAwaitingSetup", "بانتظار الإعداد"),
      cls: "status-awaiting_setup"
    },
    permission_lost: {
      label: safeTranslate("statusPermissionLost", "فقدان صلاحية البوت"),
      cls: "status-permission_lost"
    },
    rejected: { label: safeTranslate("statusRejected", "مرفوض"), cls: "status-rejected" }
  };
  return map[status] || { label: safeTranslate("statusActive", "نشط"), cls: "status-pending_admin" };
}

function getCategoryLabel(categoryId) {
  if (!categoryId) return safeTranslate("notSpecified", "غير محدد");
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

function getChannelAvatarInitial(ch) {
  const title = String(getChannelDisplayTitle(ch, false) || "").trim();
  const cleanTitle = title.replace(/^@/, "");
  if (cleanTitle) {
    return Array.from(cleanTitle)[0].toUpperCase();
  }
  return "📺";
}

function renderChannelAvatarHtml(ch, titleText) {
  const safeTitle = escapeHtml(titleText || safeTranslate("channelLabel", "قناة"));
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
  const publishHereText = escapeHtml(safeTranslate("btnPublishHere", "نشر هنا"));
  return `<button type="button" class="${buttonClass}" data-channel-id="${safeId}">${publishHereText}</button>`;
}

function bindOnceListener(el, boundAttr, eventName, handler) {
  if (!el || el.dataset[boundAttr]) return;
  el.dataset[boundAttr] = "true";
  el.addEventListener(eventName, handler);
}

function getAuthHeaders(userId = "") {
  const headers = { "Content-Type": "application/json" };
  try {
    const initData = window.Telegram?.WebApp?.initData;
    if (initData) {
      headers["X-Telegram-Init-Data"] = initData;
      headers["x-telegram-init-data"] = initData;
    }
    if (userId) {
      headers["x-user-id"] = String(userId);
    }
  } catch {
    // تجاهل أخطاء الوصول إلى Telegram WebApp
  }
  return headers;
}

export function getActiveChannelsState() {
  return {
    channels: [...latestChannelsState.channels],
    preselectedCampaignChannelIds: [...latestChannelsState.preselectedCampaignChannelIds]
  };
}

/**
 * تحديد قناة في TG Ads لتمريرها تلقائياً إلى الخطوة الثانية في معالج إنشاء الحملة عند الضغط على "نشر هنا"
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

  activateSection("promotion");
  return [cleanId];
}

export function populateChannelSelects(languages = [], categories = []) {
  const langSelectIds = ["channel-language", "channel-wizard-language"];
  const catSelectIds = ["channel-category", "channel-wizard-category"];

  langSelectIds.forEach((id) => {
    const el = document.getElementById(id);
    if (el) {
      const placeholderLabel = escapeHtml(safeTranslate("selectLanguagePlaceholder", "اختر اللغة"));
      const optionsHtml = languages
        .map((lang) => {
          const val = typeof lang === "string" ? lang : lang?.code || lang?.name || "";
          const label = typeof lang === "string" ? lang : lang?.label || lang?.name || val;
          return `<option value="${escapeHtml(val)}">${escapeHtml(label)}</option>`;
        })
        .join("");
      el.innerHTML = `<option value="" selected disabled>${placeholderLabel}</option>${optionsHtml}`;
      el.value = "";
    }
  });

  catSelectIds.forEach((id) => {
    const el = document.getElementById(id);
    if (el) {
      const placeholderLabel = escapeHtml(safeTranslate("selectCategoryPlaceholder", "اختر التصنيف"));
      const optionsHtml = categories
        .map((cat) => {
          const val = typeof cat === "string" ? cat : cat?.id || cat?.name || "";
          const label = typeof cat === "string" ? cat : cat?.ar || cat?.name || val;
          return `<option value="${escapeHtml(val)}">${escapeHtml(label)}</option>`;
        })
        .join("");
      el.innerHTML = `<option value="" selected disabled>${placeholderLabel}</option>${optionsHtml}`;
      el.value = "";
    }
  });
}

function resetChannelSetupInputsWithoutDefaults() {
  const priceInput = document.getElementById("channel-cpm-price");
  if (priceInput) {
    priceInput.value = "";
  }

  const wizardPriceInput = document.getElementById("channel-price");
  if (wizardPriceInput) {
    wizardPriceInput.value = "";
  }

  ["channel-language", "channel-wizard-language"].forEach((id) => {
    const selectEl = document.getElementById(id);
    if (!selectEl) return;
    const hasEmptyOption = Array.from(selectEl.options).some((opt) => opt.value === "");
    if (!hasEmptyOption) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = safeTranslate("selectLanguagePlaceholder", "اختر اللغة");
      opt.disabled = true;
      selectEl.insertBefore(opt, selectEl.firstChild);
    }
    selectEl.value = "";
    selectEl.selectedIndex = 0;
  });

  ["channel-category", "channel-wizard-category"].forEach((id) => {
    const selectEl = document.getElementById(id);
    if (!selectEl) return;
    const hasEmptyOption = Array.from(selectEl.options).some((opt) => opt.value === "");
    if (!hasEmptyOption) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = safeTranslate("selectCategoryPlaceholder", "اختر التصنيف");
      opt.disabled = true;
      selectEl.insertBefore(opt, selectEl.firstChild);
    }
    selectEl.value = "";
    selectEl.selectedIndex = 0;
  });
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

    return {
      ...ch,
      ...(nextViews !== undefined ? { totalViewsDelivered: Number(nextViews) } : {}),
      ...(nextEarned !== undefined ? { totalEarned: Number(nextEarned) } : {}),
      ...(matched.subscribers !== undefined ? { subscribers: Number(matched.subscribers) } : {}),
      ...(matched.status !== undefined ? { status: matched.status } : {})
    };
  });
}

function renderMyChannelsListElement(container, channels) {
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

  if (!Array.isArray(channels) || !channels.length) {
    container.innerHTML = `<div class="item-card"><p class="hint-text">${escapeHtml(
      safeTranslate("empty_channels", "لا توجد قنوات مسجلة بعد في TG Ads.")
    )}</p></div>`;
    return;
  }

  container.innerHTML = channels
    .map((ch) => {
      const chId = getChannelId(ch);
      const isExpanded = expandedChannelIds.has(chId);
      const badge = getStatusBadge(ch?.status);
      const displayTitle = getChannelDisplayTitle(ch, true);
      const title = escapeHtml(displayTitle);
      const avatarHtml = renderChannelAvatarHtml(ch, displayTitle);
      const subscribers = getChannelSubscribersCount(ch);
      const hasCpm =
        ch?.cpmPrice !== undefined &&
        ch?.cpmPrice !== null &&
        ch?.cpmPrice !== "" &&
        Number.isFinite(Number(ch?.cpmPrice));
      const cpmPrice = hasCpm ? Number(ch.cpmPrice) : null;
      const cpmBadgeText =
        cpmPrice !== null
          ? `$${escapeHtml(String(cpmPrice))} / 1K`
          : escapeHtml(safeTranslate("cpmNotSet", "غير محدد"));
      const cpmText =
        cpmPrice !== null
          ? `$${escapeHtml(String(cpmPrice))}`
          : escapeHtml(safeTranslate("notSpecified", "غير محدد"));
      const lang = escapeHtml(ch?.language || safeTranslate("notSpecified", "غير محدد"));
      const category = escapeHtml(getCategoryLabel(ch?.category));
      const views = getChannelViewsDelivered(ch);
      const earned = getChannelEarnedUsd(ch).toFixed(2);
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

          <p class="hint-text">المشتركون: ${subscribers} | السعر لكل 1000 مشاهدة: ${cpmText}</p>
          <p class="hint-text">اللغة: ${lang} | التصنيف: ${category}</p>
          <p class="hint-text">المشاهدات المحققة: ${views} | الأرباح: $${earned}</p>

          <div class="item-details ${isExpanded ? "" : "hidden"}" id="ch-details-${safeId}">
            <div>صلاحية بوت TG Ads كمشرف: <strong>${botAdminOk ? "نعم ✓" : "لا ✕"}</strong></div>
            <div class="inline-two" style="margin-top:10px;">
              <label class="field">
                <span>السعر ($1 - $3)</span>
                <select class="ch-edit-price" data-id="${safeId}">
                  <option value="" ${selectedEditPrice === null ? "selected" : ""} disabled>اختر السعر</option>
                  ${[1, 1.5, 2, 2.5, 3]
                    .map(
                      (p) =>
                        `<option value="${p}" ${selectedEditPrice === p ? "selected" : ""}>$${p}</option>`
                    )
                    .join("")}
                </select>
              </label>
              <button type="button" class="btn btn-primary btn-sm btn-save-channel-price" data-id="${safeId}" style="align-self:end;">
                حفظ
              </button>
            </div>
          </div>
        </div>
      `;
    })
    .join("");
}

export async function syncLiveChannelStats(userId = "") {
  try {
    const uid = String(userId || activeUserId || "").trim();
    if (!uid) return null;
    activeUserId = uid;

    const liveData = await fetchLiveStats(uid);
    if (!liveData) return null;

    const prevChannels = [...latestChannelsState.channels];
    const nextChannels = mergeChannelsWithLiveStats(prevChannels, liveData);

    if (hasChannelStatsChanged(prevChannels, nextChannels)) {
      latestChannelsState.channels = nextChannels;
      renderMyChannelsListElement(
        document.getElementById("my-channels-list"),
        latestChannelsState.channels
      );
    }

    return liveData;
  } catch {
    return null;
  }
}

export async function loadAndRenderMyChannels(userId) {
  try {
    if (userId) activeUserId = String(userId);
    const data = await fetchMyChannels(activeUserId || userId);
    latestChannelsState.channels = Array.isArray(data?.channels) ? data.channels : [];
    renderMyChannelsListElement(
      document.getElementById("my-channels-list"),
      latestChannelsState.channels
    );
  } catch (err) {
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
  const submitBtn = document.getElementById("submit-channel-btn");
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
      const saved = localStorage.getItem("telega_ads_uid")?.trim();
      if (saved) return saved;
    } catch {
      // تجاهل أخطاء الوصول إلى DOM أو localStorage
    }
    return "";
  }

  function startLiveChannelStatsPolling() {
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
    const cleanBot = String(
      window.__TELEGA_META__?.botUsername || activeBotUsername || "adTelega_bot"
    ).replace(/^@/, "");
    activeBotUsername = cleanBot;
    if (addBotLinkEl) {
      addBotLinkEl.href = `https://t.me/${cleanBot}?startchannel=true&admin=post_messages+edit_messages+delete_messages`;
      addBotLinkEl.textContent = `إضافة بوت TG Ads (@${cleanBot}) كمسؤول في القناة`;
    }
  }

  async function runAutoDetectCycle() {
    if (!panel || panel.classList.contains("hidden") || currentStep !== 1) {
      stopPolling();
      return false;
    }
    if (isCheckingDetected) return false;
    isCheckingDetected = true;
    try {
      const detected = await loadDetectedChannels(
        document.getElementById("channel-select-detected"),
        { autoAdvance: true }
      ).catch(() => false);
      if (detected) {
        stopPolling();
        return true;
      }
      return false;
    } finally {
      isCheckingDetected = false;
    }
  }

  function handleVisibilityChange() {
    if (document.visibilityState === "visible") {
      runAutoDetectCycle();
    }
  }

  function handleWindowFocus() {
    runAutoDetectCycle();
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

    runAutoDetectCycle();

    pollTimerId = setInterval(() => {
      if (!panel || panel.classList.contains("hidden") || currentStep !== 1) {
        stopPolling();
        return;
      }
      runAutoDetectCycle();
    }, 3500);
  }

  function goToStep(stepNumber, { silent = false } = {}) {
    const clamped = Math.min(3, Math.max(1, Number(stepNumber) || 1));
    const enteringSetupStep = clamped === 2 && currentStep !== 2;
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

    if (enteringSetupStep) {
      resetChannelSetupInputsWithoutDefaults();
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
        const canJumpToStep2 =
          selectedDetectedChannel && isBotAdminInChannel(selectedDetectedChannel);
        if (canJumpToStep2) {
          resetChannelSetupInputsWithoutDefaults();
        }
        goToStep(canJumpToStep2 ? 2 : 1, { silent: true });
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
    if (!ch) {
      detectedChannelCardEl.innerHTML = `<p class="hint-text">لم يتم تحديد قناة في TG Ads بعد — يمكنك اختيار قناة مرصودة أو إدخال معرف القناة أدناه.</p>`;
      return;
    }

    const displayTitle = getChannelDisplayTitle(ch, true);
    const title = escapeHtml(displayTitle);
    const avatarHtml = renderChannelAvatarHtml(ch, displayTitle);
    const username = escapeHtml(getChannelUsernameText(ch));
    const subs = getChannelSubscribersCount(ch);
    const isAdmin = isBotAdminInChannel(ch);

    detectedChannelCardEl.innerHTML = `
      <div class="item-top">
        <div class="item-header" style="margin-bottom:0;min-width:0;flex:1;">
          ${avatarHtml}
          <div style="min-width:0;">
            <strong style="display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${title}</strong>
            ${username ? `<div class="hint-text">${username}</div>` : ""}
          </div>
        </div>
        <span class="pill" style="flex-shrink:0;">${isAdmin ? "بوت TG Ads مسؤول ✓" : "بانتظار الإشراف"}</span>
      </div>
      <p class="hint-text" style="margin-top:6px;">المشتركون: ${subs}</p>
    `;
  }

  function renderStep3Summary() {
    if (!step3SummaryEl) return;
    const manualInputVal = input?.value?.trim() || "";
    const chTitle =
      selectedDetectedChannel?.title ||
      selectedDetectedChannel?.username ||
      manualInputVal ||
      "قناة مختارة";
    const rawCpm = document.getElementById("channel-cpm-price")?.value?.trim() || "";
    const language = document.getElementById("channel-language")?.value || "";
    const category = document.getElementById("channel-category")?.value || "";

    step3SummaryEl.innerHTML = `
      <div class="item-card">
        <p><strong>القناة:</strong> ${escapeHtml(chTitle)}</p>
        <p class="hint-text">السعر لكل 1000 مشاهدة: ${
          rawCpm !== "" ? `$${escapeHtml(rawCpm)}` : "غير محدد"
        }</p>
        <p class="hint-text">اللغة: ${
          language ? escapeHtml(language) : "غير محدد"
        } | التصنيف: ${category ? escapeHtml(getCategoryLabel(category)) : "غير محدد"}</p>
      </div>
    `;
  }

  function syncDetectedSelectOptions(channelsList) {
    const selectElement = document.getElementById("channel-select-detected");
    if (!selectElement) return;

    selectElement.innerHTML = "";
    if (!Array.isArray(channelsList) || !channelsList.length) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = `لم يتم رصد قناة في TG Ads بعد — أضف @${activeBotUsername} كمسؤول ثم اضغط تحقق`;
      selectElement.appendChild(opt);
      return;
    }

    channelsList.forEach((ch) => {
      const opt = document.createElement("option");
      const val = getChannelId(ch);
      opt.value = val;
      opt.textContent = `${getChannelDisplayTitle(ch)} (${getChannelSubscribersCount(ch)} مشترك)`;
      if (selectedDetectedChannel && getChannelId(selectedDetectedChannel) === val) {
        opt.selected = true;
      }
      selectElement.appendChild(opt);
    });
  }

  async function fetchDetectedFromServer(userId = "") {
    try {
      if (typeof apiService?.getDetectedChannels === "function") {
        const data = await apiService.getDetectedChannels(userId);
        return Array.isArray(data?.channels) ? data.channels : [];
      }
      const query = userId ? `?userId=${encodeURIComponent(String(userId))}` : "";
      const resp = await fetch(`/api/channels/detected${query}`, {
        method: "GET",
        headers: getAuthHeaders(userId)
      });
      if (!resp.ok) return null;
      const data = await resp.json();
      return Array.isArray(data?.channels) ? data.channels : [];
    } catch {
      return null;
    }
  }

  async function loadDetectedChannels(selectElement, { autoAdvance = false } = {}) {
    try {
      const userId = resolveUserId();
      let fetched = [];

      const serverDetected = await fetchDetectedFromServer(userId);
      if (Array.isArray(serverDetected)) {
        fetched = serverDetected;
      } else if (typeof apiService?.getMyChannels === "function" && userId) {
        const res = await apiService.getMyChannels(userId);
        fetched = Array.isArray(res?.channels) ? res.channels : moduleState.channels;
      } else {
        fetched = moduleState.channels.filter((c) => isBotAdminInChannel(c));
      }

      if (isContextObj) {
        apiServiceOrCtx.myChannels = fetched;
      }
      detectedChannelsList = fetched;

      const adminChannels = fetched.filter((c) => isBotAdminInChannel(c));
      const candidate = adminChannels[0] || null;

      if (candidate) {
        selectedDetectedChannel = candidate;
        const handleText = getChannelUsernameText(candidate);
        if (input && !input.value.trim() && handleText) {
          input.value = handleText;
        }
      } else {
        selectedDetectedChannel = null;
      }

      syncDetectedSelectOptions(fetched);
      if (selectElement && candidate && !selectElement.value) {
        selectElement.value = getChannelId(candidate);
      }
      renderDetectedChannelPreview(selectedDetectedChannel);

      if (candidate && isBotAdminInChannel(candidate)) {
        stopPolling();
        if (botDetectionStatusEl) {
          botDetectionStatusEl.textContent = `تم التعرف على إضافة بوت TG Ads كمسؤول في "${getChannelDisplayTitle(candidate)}". جارٍ الانتقال للخطوة الثانية...`;
        }
        if (autoAdvance && currentStep === 1) {
          goToStep(2);
        }
        return true;
      }

      if (botDetectionStatusEl && currentStep === 1) {
        botDetectionStatusEl.textContent = `بانتظار إضافتك لبوت TG Ads (@${activeBotUsername}) كمسؤول بصلاحية النشر في القناة العامة...`;
      }
      return false;
    } catch {
      return false;
    }
  }

  async function loadChannels() {
    try {
      if (typeof apiService?.getMyChannels === "function") {
        const userId = resolveUserId();
        if (userId) {
          try {
            const res = await apiService.getMyChannels(userId);
            if (Array.isArray(res?.channels)) {
              moduleState.channels = res.channels;
              if (isContextObj) {
                apiServiceOrCtx.myChannels = res.channels;
              }
              renderMyChannelsList();
            }
          } catch {
            // الانتقال إلى جلب القنوات في حال عدم توفر getMyChannels للمستخدم
          }
        }
      }

      if (!typeof apiService?.getChannels === "function") {
        renderMyChannelsList();
        return { channels: [...moduleState.channels] };
      }

      const res = await apiService.getChannels();
      const channels = Array.isArray(res?.channels) ? res.channels : moduleState.channels;
      moduleState.channels = channels;
      if (isContextObj) {
        apiServiceOrCtx.myChannels = channels;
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
      showToast("يرجى اختيار أو إدخال سعر CPM أولاً");
      return;
    }

    const cpmPrice = Number(rawPriceVal);
    if (Number.isNaN(cpmPrice) || cpmPrice < 1 || cpmPrice > 3) {
      showToast("يجب أن يكون السعر بين 1$ و 3$");
      return;
    }

    if (!language) {
      showToast("يرجى اختيار لغة القناة أولاً");
      return;
    }

    if (!category) {
      showToast("يرجى اختيار تصنيف القناة أولاً");
      return;
    }

    const activeBtn = confirmAddChannelBtn || submitConfigBtn;
    if (activeBtn) activeBtn.disabled = true;

    try {
      let targetChannelId = chosenId;

      if (!targetChannelId && manualIdentifier && typeof apiService?.addChannel === "function") {
        const added = await apiService.addChannel(manualIdentifier);
        targetChannelId = String(added?.id || added?.channel?.id || "");
      }

      if (targetChannelId && typeof apiService?.configureChannel === "function") {
        const res = await apiService.configureChannel({
          channelId: targetChannelId,
          ownerId,
          cpmPrice,
          language,
          category
        });
        showToast(
          res?.channel?.status === "approved"
            ? "تمت إضافة القناة في TG Ads وقبولها تلقائياً بنجاح"
            : "تمت إضافة القناة في TG Ads وحفظ إعداداتها بنجاح"
        );
      } else if (manualIdentifier && typeof apiService?.addChannel === "function") {
        await apiService.addChannel(manualIdentifier);
        showToast("تمت إضافة القناة في TG Ads بنجاح");
      } else {
        showToast("يرجى إضافة بوت TG Ads كمسؤول أو إدخال معرف القناة أولاً");
        return;
      }

      stopPolling();
      selectedDetectedChannel = null;
      if (input) input.value = "";
      resetChannelSetupInputsWithoutDefaults();
      panel?.classList.add("hidden");
      goToStep(1, { silent: true });

      await loadChannels();
      if (ownerId) {
        await loadAndRenderMyChannels(ownerId).catch(() => {});
      }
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
        { autoAdvance: true }
      );
      if (detected) {
        showToast("تم التعرف على بوت TG Ads والانتقال للخطوة الثانية");
      } else {
        showToast("لم يتم رصد بوت TG Ads كمسؤول بعد، تأكد من إضافته ثم أعد المحاولة");
      }
    } catch (err) {
      showToast(getErrorMessage(err));
    } finally {
      checkBotNowBtn.disabled = false;
    }
  });

  const detectedSelectEl = document.getElementById("channel-select-detected");
  bindOnceListener(detectedSelectEl, "bound", "change", (e) => {
    const val = e.target.value;
    const found = detectedChannelsList.find((ch) => getChannelId(ch) === String(val));
    if (found) {
      selectedDetectedChannel = found;
      renderDetectedChannelPreview(found);
    }
  });

  bindOnceListener(nextToStep3Btn, "bound", "click", () => {
    const selectEl = document.getElementById("channel-select-detected");
    const manualVal = input?.value?.trim() || "";
    if (!selectEl?.value && !selectedDetectedChannel && !manualVal) {
      showToast("يرجى اختيار قناة مرصودة أو إدخال معرف القناة أولاً");
      return;
    }
    goToStep(3);
  });

  bindOnceListener(backToStep1Btn, "bound", "click", () => goToStep(1));
  bindOnceListener(backToStep2Btn, "bound", "click", () => goToStep(2));
  bindOnceListener(confirmAddChannelBtn, "bound", "click", finalizeChannelRegistration);

  // ==================== Wizard & Detailed Bindings ====================
  const openWizardBtn = document.getElementById("btn-open-add-channel-wizard");
  bindOnceListener(openWizardBtn, "bound", "click", () => {
    resetChannelSetupInputsWithoutDefaults();
    setPanelState("add-channel-wizard");
  });

  const closeAddChannelBtn = document.getElementById("btn-close-add-channel");
  bindOnceListener(closeAddChannelBtn, "bound", "click", () => {
    stopPolling();
    setPanelState("add-channel-panel", false);
    setPanelState("add-channel-wizard", false);
  });

  const formAddChannel = document.getElementById("form-add-channel");
  bindOnceListener(formAddChannel, "bound", "submit", async (e) => {
    e.preventDefault();
    const uid = resolveUserId();
    if (!uid) return;

    const chatId = document.getElementById("channel-chat-id")?.value.trim();
    const cpmPrice = document.getElementById("channel-price")?.value;
    const language = (
      document.getElementById("channel-wizard-language") ||
      document.getElementById("channel-language")
    )?.value;
    const category = (
      document.getElementById("channel-wizard-category") ||
      document.getElementById("channel-category")
    )?.value;

    try {
      await createOrLinkChannel({
        ownerTelegramId: uid,
        chatId,
        cpmPrice,
        language,
        category
      });
      e.target.reset();
      resetChannelSetupInputsWithoutDefaults();
      setPanelState("add-channel-wizard", false);
      await loadAndRenderMyChannels(uid);
      showToast("تم حفظ وربط القناة في TG Ads بنجاح");
    } catch (err) {
      showToast(getErrorMessage(err));
    }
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
        showToast("يرجى اختيار سعر صالح بين 1$ و 3$");
        return;
      }
      const uid = resolveUserId();
      try {
        await updateChannelSettings(id, { cpmPrice, ownerTelegramId: uid });
        await loadAndRenderMyChannels(uid);
        showToast("تم تحديث سعر القناة في TG Ads");
      } catch (err) {
        showToast(getErrorMessage(err));
      }
    }
  });

  // ==================== Classic Panel Bindings ====================
  bindOnceListener(toggleBtn, "channelToggleBound", "click", async () => {
    resetChannelSetupInputsWithoutDefaults();
    setPanelState("add-channel-panel");

    if (panel && !panel.classList.contains("hidden")) {
      const selectEl = document.getElementById("channel-select-detected");
      const detected = await loadDetectedChannels(selectEl, { autoAdvance: false }).catch(
        () => false
      );
      if (detected) {
        resetChannelSetupInputsWithoutDefaults();
      }
      goToStep(detected ? 2 : 1);
    }
  });

  bindOnceListener(refreshDetectedBtn, "channelRefreshBound", "click", async () => {
    const selectEl = document.getElementById("channel-select-detected");
    try {
      const detected = await loadDetectedChannels(selectEl, { autoAdvance: true });
      showToast(
        detected
          ? "تم التعرف على القناة والانتقال للخطوة الثانية"
          : "تم تحديث قائمة القنوات المرصودة في TG Ads"
      );
    } catch (err) {
      showToast(getErrorMessage(err));
    }
  });

  bindOnceListener(toggleListBtn, "channelListToggleBound", "click", async () => {
    stopPolling();
    setPanelState("my-channels-panel");
    const myPanel = document.getElementById("my-channels-panel");
    if (myPanel && !myPanel.classList.contains("hidden")) {
      const selectEl = document.getElementById("channel-select-detected");
      await loadDetectedChannels(selectEl, { autoAdvance: false }).catch(() => {});
      renderMyChannelsList();
    }
  });

  bindOnceListener(submitConfigBtn, "channelConfigBound", "click", finalizeChannelRegistration);

  bindOnceListener(submitBtn, "channelSubmitBound", "click", async () => {
    if (!input) return;
    const username = input.value.trim();
    if (!username) return;

    if (!apiService || typeof apiService.addChannel !== "function") {
      showToast(safeTranslate("error_generic", "Error"));
      return;
    }

    submitBtn.disabled = true;
    try {
      await apiService.addChannel(username);
      input.value = "";
      resetChannelSetupInputsWithoutDefaults();
      stopPolling();
      panel?.classList.add("hidden");
      goToStep(1, { silent: true });
      showToast("✓");
      await loadChannels();
    } catch (err) {
      showToast(getErrorMessage(err));
    } finally {
      submitBtn.disabled = false;
    }
  });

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
