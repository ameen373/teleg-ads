import { t, getLang } from "/js/language/i18n.js";
import { showToast, showOnlyPanel, activateSection } from "/js/modules/ui.js";
import {
  fetchLiveStats,
  fetchMyChannels,
  updateChannelSettings
} from "/js/modules/api.js";

const LIVE_STATS_INTERVAL_MS = 15 * 1000;
const UNCONFIGURED_CHANNEL_STATUSES = new Set(["awaiting_setup", "discovered"]);
const FORCE_SYNC_OPTIONS = Object.freeze({ forceSync: true });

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
    pending_review: {
      label: safeTranslate("statusPendingAdmin", "بانتظار المراجعة"),
      cls: "status-pending_admin"
    },
    awaiting_setup: {
      label: safeTranslate("statusAwaitingSetup", "بانتظار الإعداد"),
      cls: "status-awaiting_setup"
    },
    discovered: {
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

export function getActiveChannelsState() {
  return {
    channels: [...latestChannelsState.channels],
    preselectedCampaignChannelIds: [...latestChannelsState.preselectedCampaignChannelIds]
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
    const placeholderLabel = escapeHtml(safeTranslate("selectLanguagePlaceholder", "اختر اللغة"));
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
    const placeholderLabel = escapeHtml(safeTranslate("selectCategoryPlaceholder", "اختر التصنيف"));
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
      opt.textContent = safeTranslate("selectLanguagePlaceholder", "اختر اللغة");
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
      opt.textContent = safeTranslate("selectCategoryPlaceholder", "اختر التصنيف");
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
      safeTranslate("empty_channels", "لا توجد قنوات مسجلة بعد في TG Ads.")
    )}</p></div>`;
    return;
  }

  container.innerHTML = uniqueRegisteredChannels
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

    const [liveData, freshChannelsRes] = await Promise.all([
      fetchLiveStats(uid, FORCE_SYNC_OPTIONS).catch(() => null),
      fetchMyChannels(uid, FORCE_SYNC_OPTIONS).catch(() => null)
    ]);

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
    }

    return liveData || (freshChannels ? { channels: nextChannels } : null);
  } catch {
    return null;
  }
}

export async function loadAndRenderMyChannels(userId) {
  try {
    if (userId) activeUserId = String(userId);
    const data = await fetchMyChannels(activeUserId || userId, FORCE_SYNC_OPTIONS);
    const rawChannels = Array.isArray(data?.channels) ? data.channels : [];
    latestChannelsState.channels = rawChannels.filter(isRegisteredChannel);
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
        return "انتهت صلاحية جلسة تيليجرام (401). يرجى إعادة فتح التطبيق المصغر من تيليجرام والمحاولة مرة أخرى.";
      }
      if (statusOrError === 403) {
        return "تعذر التحقق من صلاحية الوصول للقنوات المرصودة (403). تأكد من تسجيل الدخول بحسابك الصحيح.";
      }
      if (statusOrError >= 500) {
        return `حدث خطأ في الخادم (${statusOrError}) أثناء التحقق من القنوات المرصودة. يرجى المحاولة بعد قليل.`;
      }
      return `تعذر جلب القنوات المرصودة من الخادم (رمز الحالة ${statusOrError}).`;
    }
    const rawMsg = getErrorMessage(statusOrError);
    if (/401|unauthorized|expired/i.test(rawMsg)) {
      return "انتهت صلاحية جلسة تيليجرام. يرجى إعادة فتح التطبيق المصغر من تيليجرام والمحاولة مرة أخرى.";
    }
    if (/403|forbidden/i.test(rawMsg)) {
      return "تم رفض الوصول إلى قائمة القنوات المرصودة (403).";
    }
    if (/network|failed to fetch|fetch/i.test(rawMsg)) {
      return "تعذر الاتصال بالخادم للتحقق من القنوات المرصودة. تحقق من اتصالك بالإنترنت ثم أعد المحاولة.";
    }
    return `تعذر التحقق من القنوات المرصودة: ${rawMsg}`;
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
    const selectElement = document.getElementById("channel-select-detected");
    if (selectElement) {
      selectElement.innerHTML = "";
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "لم يتم رصد قناة جديدة في TG Ads بعد — أضف بوت TG Ads كمسؤول ثم اضغط تحقق";
      selectElement.appendChild(opt);
      selectElement.value = "";
    }
    if (detectedChannelCardEl) {
      detectedChannelCardEl.innerHTML = `<p class="hint-text">لم يتم تحديد قناة جديدة في TG Ads بعد — يمكنك اختيار قناة مرصودة أو إدخال معرف القناة أدناه.</p>`;
    }
    if (botDetectionStatusEl) {
      botDetectionStatusEl.textContent =
        "بانتظار إضافتك لبوت TG Ads كمسؤول بصلاحية النشر في القناة العامة. بمجرد الرصد ستنتقل إلى الخطوة 2 ثم الخطوة 3 لحفظها نهائياً في قائمة القنوات المسجلة.";
    }
  }

  function applyLiveStatsPayload(liveData) {
    if (!liveData || typeof liveData !== "object") return;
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
    const cleanBot = String(
      window.__TELEGA_META__?.botUsername || activeBotUsername || "adTelega_bot"
    ).replace(/^@/, "");
    activeBotUsername = cleanBot;
    if (addBotLinkEl) {
      addBotLinkEl.href = `https://t.me/${cleanBot}?startchannel=true&admin=post_messages+edit_messages+delete_messages`;
      addBotLinkEl.textContent = "إضافة بوت TG Ads كمسؤول في القناة";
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
    }, 3500);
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
      detectedChannelCardEl.innerHTML = `<p class="hint-text">لم يتم تحديد قناة جديدة في TG Ads بعد — يمكنك اختيار قناة مرصودة أو إدخال معرف القناة أدناه.</p>`;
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
      <p class="hint-text" style="margin-top:4px;">جاهزة للانتقال إلى الخطوة 2 (تحديد السعر واللغة والتصنيف) ثم الخطوة 3 لحفظها نهائياً في قائمة القنوات المسجلة.</p>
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

    const unconfiguredOnly = (Array.isArray(channelsList) ? channelsList : []).filter(
      isUnconfiguredChannel
    );

    selectElement.innerHTML = "";
    if (!unconfiguredOnly.length) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "لم يتم رصد قناة جديدة في TG Ads بعد — أضف بوت TG Ads كمسؤول ثم اضغط تحقق";
      selectElement.appendChild(opt);
      return;
    }

    unconfiguredOnly.forEach((ch) => {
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
          botDetectionStatusEl.textContent = `تم رصد القناة "${getChannelDisplayTitle(candidate)}" وصلاحية بوت TG Ads كمشرف — القناة جاهزة للانتقال إلى الخطوة 2 ثم الخطوة 3 لحفظها نهائياً في قائمة القنوات المسجلة.`;
        }
        if (autoAdvance && currentStep === 1) {
          goToStep(2);
        }
        return true;
      }

      if (botDetectionStatusEl && currentStep === 1) {
        botDetectionStatusEl.textContent =
          "بانتظار إضافتك لبوت TG Ads كمسؤول بصلاحية النشر في القناة العامة. بمجرد الرصد ستنتقل إلى الخطوة 2 ثم الخطوة 3 لحفظها نهائياً في قائمة القنوات المسجلة.";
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
            ? "تمت إضافة القناة في TG Ads وقبولها تلقائياً بنجاح"
            : "تمت إضافة القناة في TG Ads وحفظ إعداداتها بنجاح"
        );
      } else if (manualIdentifier && typeof apiService?.addChannel === "function") {
        const added = await apiService.addChannel(manualIdentifier, { ownerId });
        if (added?.channel) {
          registeredChannelDoc = { id: String(added?.id || added?.channel?.id || ""), ...added.channel };
        }
        showToast("تمت إضافة القناة في TG Ads بنجاح");
      } else {
        showToast("يرجى إضافة بوت TG Ads كمسؤول أو إدخال معرف القناة أولاً");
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
          "تم رصد القناة وبوت TG Ads كمشرف — القناة جاهزة للانتقال إلى الخطوة 2 ثم الخطوة 3 لحفظها نهائياً في قائمة القنوات المسجلة"
        );
      } else {
        showToast("لم يتم رصد قناة جديدة ببوت TG Ads كمسؤول بعد، تأكد من إضافته ثم أعد المحاولة");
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
      showToast("يرجى اختيار قناة مرصودة أو إدخال معرف القناة أولاً");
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
          ? "تم رصد القناة وبوت TG Ads كمشرف — القناة جاهزة للانتقال إلى الخطوة 2 ثم الخطوة 3 لحفظها نهائياً في قائمة القنوات المسجلة"
          : "تم تحديث قائمة القنوات الجديدة المرصودة في TG Ads"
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
    selectChannelForCampaign,
    getActiveChannelsState: () => ({
      channels: [...moduleState.channels],
      preselectedCampaignChannelIds: [...moduleState.preselectedCampaignChannelIds]
    })
  };
}
