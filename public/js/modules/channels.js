import { t, getLang } from "/js/language/i18n.js";
import { showToast, showOnlyPanel, activateSection } from "/js/modules/ui.js";
import {
  fetchMyChannels,
  createOrLinkChannel,
  updateChannelSettings
} from "/js/modules/api.js";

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
    approved: { label: safeTranslate("statusApproved", "Approved"), cls: "status-approved" },
    pending_admin: {
      label: safeTranslate("statusPendingAdmin", "Pending Admin"),
      cls: "status-pending_admin"
    },
    awaiting_setup: {
      label: safeTranslate("statusAwaitingSetup", "Awaiting Setup"),
      cls: "status-awaiting_setup"
    },
    permission_lost: {
      label: safeTranslate("statusPermissionLost", "Bot Permission Lost"),
      cls: "status-permission_lost"
    },
    rejected: { label: safeTranslate("statusRejected", "Rejected"), cls: "status-rejected" }
  };
  return map[status] || { label: String(status || "Active"), cls: "status-pending_admin" };
}

function getCategoryLabel(categoryId) {
  const lang = typeof getLang === "function" ? getLang() : "ar";
  const found = (window.__TELEGA_META__?.categories || []).find(
    (c) =>
      c.id === categoryId ||
      c.name === categoryId ||
      c.ar === categoryId ||
      c.en === categoryId
  );
  if (!found) return String(categoryId ?? "");
  return lang === "ar" ? found.ar : found.en;
}

function isBotAdminInChannel(ch) {
  return Boolean(ch?.botHasAdmin ?? ch?.botIsAdmin);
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
 * تحديد قناة لتمريرها تلقائياً إلى الخطوة الثانية في معالج إنشاء الحملة عند الضغط على "نشر هنا"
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
      el.innerHTML = languages
        .map((lang) => {
          const val = typeof lang === "string" ? lang : lang?.code || lang?.name || "";
          const label = typeof lang === "string" ? lang : lang?.label || lang?.name || val;
          return `<option value="${escapeHtml(val)}">${escapeHtml(label)}</option>`;
        })
        .join("");
    }
  });

  catSelectIds.forEach((id) => {
    const el = document.getElementById(id);
    if (el) {
      el.innerHTML = categories
        .map((cat) => {
          const val = typeof cat === "string" ? cat : cat?.id || cat?.name || "";
          const label = typeof cat === "string" ? cat : cat?.ar || cat?.name || val;
          return `<option value="${escapeHtml(val)}">${escapeHtml(label)}</option>`;
        })
        .join("");
    }
  });
}

function renderMyChannelsListElement(container, channels) {
  if (!container) return;

  if (!Array.isArray(channels) || !channels.length) {
    container.innerHTML = `<div class="item-card"><p class="hint-text">${escapeHtml(
      safeTranslate("empty_channels", "لا توجد قنوات مسجلة بعد.")
    )}</p></div>`;
    return;
  }

  const fallbackAvatar =
    'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="44" height="44"><rect width="44" height="44" fill="%23dbeafe"/></svg>';
  const publishHereText = escapeHtml(safeTranslate("btnPublishHere", "نشر هنا"));

  container.innerHTML = channels
    .map((ch) => {
      const chId = String(ch?.id ?? ch?.chatId ?? "");
      const isExpanded = expandedChannelIds.has(chId);
      const badge = getStatusBadge(ch?.status);
      const title = escapeHtml(ch?.title || ch?.username || ch?.chatId || "");
      const avatar = escapeHtml(ch?.photoUrl || fallbackAvatar);
      const subscribers = Number.isFinite(Number(ch?.subscribers)) ? Number(ch.subscribers) : 0;
      const cpmPrice = Number.isFinite(Number(ch?.cpmPrice)) ? Number(ch.cpmPrice) : 0;
      const lang = escapeHtml(ch?.language || "");
      const category = escapeHtml(getCategoryLabel(ch?.category));
      const views = Number.isFinite(Number(ch?.totalViewsDelivered))
        ? Number(ch.totalViewsDelivered)
        : 0;
      const earned = Number.isFinite(Number(ch?.totalEarned))
        ? Number(ch.totalEarned).toFixed(2)
        : "0.00";
      const safeId = escapeHtml(chId);
      const botAdminOk = isBotAdminInChannel(ch);
      const canPublishHere = ch?.status === "approved" && botAdminOk;

      return `
        <div class="item-card" data-channel-id="${safeId}">
          <div class="item-top">
            <div class="item-header" style="margin-bottom:0;">
              <img src="${avatar}" alt="${title}" class="channel-avatar" />
              <div>
                <strong>${title}</strong>
                <div><span class="status-pill ${badge.cls}">${escapeHtml(badge.label)}</span></div>
              </div>
            </div>
            <div style="display:flex;align-items:center;gap:6px;">
              <span class="pill">$${escapeHtml(String(cpmPrice))} / 1K</span>
              ${
                canPublishHere
                  ? `<button type="button" class="btn btn-primary btn-sm btn-publish-here" data-channel-id="${safeId}">${publishHereText}</button>`
                  : ""
              }
              <button type="button" class="btn btn-ghost btn-sm btn-toggle-channel-details" data-id="${safeId}">
                ${isExpanded ? "▲" : "▼"}
              </button>
            </div>
          </div>

          <p class="hint-text">المشتركون: ${subscribers} | السعر لكل 1000 مشاهدة: $${cpmPrice}</p>
          <p class="hint-text">اللغة: ${lang} | التصنيف: ${category}</p>
          <p class="hint-text">المشاهدات المحققة: ${views} | الأرباح: $${earned}</p>

          <div class="item-details ${isExpanded ? "" : "hidden"}" id="ch-details-${safeId}">
            <div>Bot Admin: <strong>${botAdminOk ? "Yes ✓" : "No ✕"}</strong></div>
            <div class="inline-two" style="margin-top:10px;">
              <label class="field">
                <span>Price ($1 - $3)</span>
                <select class="ch-edit-price" data-id="${safeId}">
                  ${[1, 1.5, 2, 2.5, 3]
                    .map(
                      (p) =>
                        `<option value="${p}" ${Number(ch?.cpmPrice) === p ? "selected" : ""}>$${p}</option>`
                    )
                    .join("")}
                </select>
              </label>
              <button type="button" class="btn btn-primary btn-sm btn-save-channel-price" data-id="${safeId}" style="align-self:end;">
                Save
              </button>
            </div>
          </div>
        </div>
      `;
    })
    .join("");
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
  const listContainer = document.getElementById("channels-list");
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

  function syncBotLinks() {
    const cleanBot = String(
      window.__TELEGA_META__?.botUsername || activeBotUsername || "adTelega_bot"
    ).replace(/^@/, "");
    activeBotUsername = cleanBot;
    if (addBotLinkEl) {
      addBotLinkEl.href = `https://t.me/${cleanBot}?startchannel=true&admin=post_messages+edit_messages+delete_messages`;
      addBotLinkEl.textContent = `إضافة @${cleanBot} كمسؤول في القناة`;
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

    // بدء التحقق التلقائي فوراً عند فتح الخطوة الأولى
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
        goToStep(
          selectedDetectedChannel && isBotAdminInChannel(selectedDetectedChannel) ? 2 : 1,
          { silent: true }
        );
      } else {
        stopPolling();
      }
    }
  }

  function renderEmptyState() {
    if (!listContainer) return;
    const emptyText = escapeHtml(safeTranslate("empty_channels", "No channels"));
    listContainer.innerHTML = `<div class="glass-panel data-card"><span style="color:var(--text-muted)">${emptyText}</span></div>`;
  }

  function renderMyChannelsList() {
    renderMyChannelsListElement(myChannelsListEl, moduleState.channels);
  }

  function renderDetectedChannelPreview(ch) {
    if (!detectedChannelCardEl) return;
    if (!ch) {
      detectedChannelCardEl.innerHTML = `<p class="hint-text">لم يتم تحديد قناة بعد — يمكنك اختيار قناة مرصودة أو إدخال معرف القناة أدناه.</p>`;
      return;
    }

    const title = escapeHtml(ch.title || ch.username || ch.chatId || "");
    const username = ch.username
      ? `@${escapeHtml(String(ch.username).replace(/^@/, ""))}`
      : "";
    const subs = Number.isFinite(Number(ch.subscribers)) ? Number(ch.subscribers) : 0;
    const isAdmin = isBotAdminInChannel(ch);

    detectedChannelCardEl.innerHTML = `
      <div class="item-top">
        <div>
          <strong>${title}</strong>
          ${username ? `<div class="hint-text">${username}</div>` : ""}
        </div>
        <span class="pill">${isAdmin ? "البوت مسؤول ✓" : "بانتظار الإشراف"}</span>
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
    const cpmPrice = document.getElementById("channel-cpm-price")?.value || "1";
    const language = document.getElementById("channel-language")?.value || "ar";
    const category = document.getElementById("channel-category")?.value || "other";

    step3SummaryEl.innerHTML = `
      <div class="item-card">
        <p><strong>القناة:</strong> ${escapeHtml(chTitle)}</p>
        <p class="hint-text">السعر لكل 1000 مشاهدة: $${escapeHtml(String(cpmPrice))}</p>
        <p class="hint-text">اللغة: ${escapeHtml(String(language))} | التصنيف: ${escapeHtml(
          getCategoryLabel(category)
        )}</p>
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
      opt.textContent = `لم يتم رصد قناة بعد — أضف @${activeBotUsername} كمسؤول ثم اضغط تحقق`;
      selectElement.appendChild(opt);
      return;
    }

    channelsList.forEach((ch) => {
      const opt = document.createElement("option");
      const val = String(ch?.id ?? ch?.chatId ?? "");
      opt.value = val;
      opt.textContent = `${ch?.title || ch?.username || ""} (${Number(ch?.subscribers) || 0} مشترك)`;
      if (
        selectedDetectedChannel &&
        String(selectedDetectedChannel.id ?? selectedDetectedChannel.chatId) === val
      ) {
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
        if (input && !input.value.trim() && candidate.username) {
          input.value = String(candidate.username).startsWith("@")
            ? String(candidate.username)
            : `@${candidate.username}`;
        }
      } else {
        selectedDetectedChannel = null;
      }

      syncDetectedSelectOptions(fetched);
      if (selectElement && candidate && !selectElement.value) {
        selectElement.value = String(candidate.id ?? candidate.chatId ?? "");
      }
      renderDetectedChannelPreview(selectedDetectedChannel);

      if (candidate && isBotAdminInChannel(candidate)) {
        stopPolling();
        if (botDetectionStatusEl) {
          botDetectionStatusEl.textContent = `تم التعرف على إضافة البوت كمسؤول في "${candidate.title || candidate.username}". جارٍ الانتقال للخطوة الثانية...`;
        }
        if (autoAdvance && currentStep === 1) {
          goToStep(2);
        }
        return true;
      }

      if (botDetectionStatusEl && currentStep === 1) {
        botDetectionStatusEl.textContent = `بانتظار إضافتك للبوت @${activeBotUsername} كمسؤول بصلاحية النشر في القناة العامة...`;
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

      if (!listContainer) {
        return { channels: [...moduleState.channels] };
      }

      if (!apiService || typeof apiService.getChannels !== "function") {
        if (!moduleState.channels.length) {
          renderEmptyState();
        }
        return { channels: [...moduleState.channels] };
      }

      const res = await apiService.getChannels();
      const channels = Array.isArray(res?.channels) ? res.channels : moduleState.channels;
      moduleState.channels = channels;
      if (isContextObj) {
        apiServiceOrCtx.myChannels = channels;
      }
      renderMyChannelsList();

      if (channels.length === 0) {
        renderEmptyState();
        return { channels: [] };
      }

      const publishHereText = escapeHtml(safeTranslate("btnPublishHere", "نشر هنا"));

      listContainer.innerHTML = channels
        .map((ch) => {
          const chId = escapeHtml(String(ch?.id ?? ch?.chatId ?? ""));
          const title = escapeHtml(ch?.title || ch?.username || "");
          const subscribers = Number.isFinite(Number(ch?.subscribers))
            ? Number(ch.subscribers)
            : 0;
          const status = escapeHtml(ch?.status || "Active");
          const canPublishHere = ch?.status === "approved" && isBotAdminInChannel(ch);

          return `
            <div class="glass-panel data-card">
              <div>
                <strong>${title}</strong>
                <div style="font-size:0.8rem;color:var(--text-muted)">${subscribers} subscribers</div>
              </div>
              <div style="display:flex;align-items:center;gap:8px;">
                ${
                  canPublishHere
                    ? `<button type="button" class="btn btn-primary btn-sm btn-publish-here" data-channel-id="${chId}">${publishHereText}</button>`
                    : ""
                }
                <span style="color:var(--accent-secondary);font-weight:700">${status}</span>
              </div>
            </div>`;
        })
        .join("");

      return { channels: [...moduleState.channels] };
    } catch {
      moduleState.channels = [];
      renderEmptyState();
      return { channels: [] };
    }
  }

  async function finalizeChannelRegistration() {
    const selectEl = document.getElementById("channel-select-detected");
    const chosenId =
      selectEl?.value || String(selectedDetectedChannel?.id ?? selectedDetectedChannel?.chatId ?? "");
    const manualIdentifier = input?.value?.trim() || "";
    const cpmPrice = Number(document.getElementById("channel-cpm-price")?.value ?? 1);
    const language = document.getElementById("channel-language")?.value || "ar";
    const category = document.getElementById("channel-category")?.value || "other";
    const ownerId = resolveUserId();

    if (Number.isNaN(cpmPrice) || cpmPrice < 1 || cpmPrice > 3) {
      showToast("يجب أن يكون السعر بين 1$ و 3$");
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
            ? "تمت إضافة القناة وقبولها تلقائياً بنجاح"
            : "تمت إضافة القناة وحفظ إعداداتها بنجاح"
        );
      } else if (manualIdentifier && typeof apiService?.addChannel === "function") {
        await apiService.addChannel(manualIdentifier);
        showToast("تمت إضافة القناة بنجاح");
      } else {
        showToast("يرجى إضافة البوت كمسؤول أو إدخال معرف القناة أولاً");
        return;
      }

      stopPolling();
      selectedDetectedChannel = null;
      if (input) input.value = "";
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

  if (myChannelsListEl && !myChannelsListEl.dataset.publishHereBound) {
    myChannelsListEl.dataset.publishHereBound = "true";
    myChannelsListEl.addEventListener("click", handlePublishHereClick);
  }

  if (listContainer && !listContainer.dataset.publishHereBound) {
    listContainer.dataset.publishHereBound = "true";
    listContainer.addEventListener("click", handlePublishHereClick);
  }

  // ==================== معالج الخطوات الثلاث ====================
  stepTabs.forEach((btn) => {
    if (btn.dataset.stepBound) return;
    btn.dataset.stepBound = "true";
    btn.addEventListener("click", () => {
      const targetStep = Number(btn.dataset.channelStep || 1);
      goToStep(targetStep);
    });
  });

  if (checkBotNowBtn && !checkBotNowBtn.dataset.bound) {
    checkBotNowBtn.dataset.bound = "true";
    checkBotNowBtn.addEventListener("click", async () => {
      checkBotNowBtn.disabled = true;
      try {
        const detected = await loadDetectedChannels(
          document.getElementById("channel-select-detected"),
          { autoAdvance: true }
        );
        if (detected) {
          showToast("تم التعرف على البوت والانتقال للخطوة الثانية");
        } else {
          showToast("لم يتم رصد البوت كمسؤول بعد، تأكد من إضافته ثم أعد المحاولة");
        }
      } catch (err) {
        showToast(getErrorMessage(err));
      } finally {
        checkBotNowBtn.disabled = false;
      }
    });
  }

  const detectedSelectEl = document.getElementById("channel-select-detected");
  if (detectedSelectEl && !detectedSelectEl.dataset.bound) {
    detectedSelectEl.dataset.bound = "true";
    detectedSelectEl.addEventListener("change", (e) => {
      const val = e.target.value;
      const found = detectedChannelsList.find(
        (ch) => String(ch?.id ?? ch?.chatId ?? "") === String(val)
      );
      if (found) {
        selectedDetectedChannel = found;
        renderDetectedChannelPreview(found);
      }
    });
  }

  if (nextToStep3Btn && !nextToStep3Btn.dataset.bound) {
    nextToStep3Btn.dataset.bound = "true";
    nextToStep3Btn.addEventListener("click", () => {
      const selectEl = document.getElementById("channel-select-detected");
      const manualVal = input?.value?.trim() || "";
      if (!selectEl?.value && !selectedDetectedChannel && !manualVal) {
        showToast("يرجى اختيار قناة مرصودة أو إدخال معرف القناة أولاً");
        return;
      }
      goToStep(3);
    });
  }

  if (backToStep1Btn && !backToStep1Btn.dataset.bound) {
    backToStep1Btn.dataset.bound = "true";
    backToStep1Btn.addEventListener("click", () => goToStep(1));
  }

  if (backToStep2Btn && !backToStep2Btn.dataset.bound) {
    backToStep2Btn.dataset.bound = "true";
    backToStep2Btn.addEventListener("click", () => goToStep(2));
  }

  if (confirmAddChannelBtn && !confirmAddChannelBtn.dataset.bound) {
    confirmAddChannelBtn.dataset.bound = "true";
    confirmAddChannelBtn.addEventListener("click", finalizeChannelRegistration);
  }

  // ==================== Wizard & Detailed Bindings ====================
  const openWizardBtn = document.getElementById("btn-open-add-channel-wizard");
  if (openWizardBtn && !openWizardBtn.dataset.bound) {
    openWizardBtn.dataset.bound = "true";
    openWizardBtn.addEventListener("click", () => {
      setPanelState("add-channel-wizard");
    });
  }

  const closeAddChannelBtn = document.getElementById("btn-close-add-channel");
  if (closeAddChannelBtn && !closeAddChannelBtn.dataset.bound) {
    closeAddChannelBtn.dataset.bound = "true";
    closeAddChannelBtn.addEventListener("click", () => {
      stopPolling();
      setPanelState("add-channel-panel", false);
      setPanelState("add-channel-wizard", false);
    });
  }

  const formAddChannel = document.getElementById("form-add-channel");
  if (formAddChannel && !formAddChannel.dataset.bound) {
    formAddChannel.dataset.bound = "true";
    formAddChannel.addEventListener("submit", async (e) => {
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
        setPanelState("add-channel-wizard", false);
        await loadAndRenderMyChannels(uid);
        showToast("تم حفظ وربط القناة بنجاح");
      } catch (err) {
        showToast(getErrorMessage(err));
      }
    });
  }

  if (myChannelsListEl && !myChannelsListEl.dataset.detailsBound) {
    myChannelsListEl.dataset.detailsBound = "true";
    myChannelsListEl.addEventListener("click", async (e) => {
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
        const cpmPrice = selectEl ? Number(selectEl.value) : 1;
        const uid = resolveUserId();
        try {
          await updateChannelSettings(id, { cpmPrice, ownerTelegramId: uid });
          await loadAndRenderMyChannels(uid);
          showToast("تم تحديث سعر القناة");
        } catch (err) {
          showToast(getErrorMessage(err));
        }
      }
    });
  }

  // ==================== Classic Panel Bindings ====================
  if (toggleBtn && !toggleBtn.dataset.channelToggleBound) {
    toggleBtn.dataset.channelToggleBound = "true";
    toggleBtn.addEventListener("click", async () => {
      setPanelState("add-channel-panel");

      if (panel && !panel.classList.contains("hidden")) {
        const selectEl = document.getElementById("channel-select-detected");
        const detected = await loadDetectedChannels(selectEl, { autoAdvance: false }).catch(
          () => false
        );
        goToStep(detected ? 2 : 1);
      }
    });
  }

  if (refreshDetectedBtn && !refreshDetectedBtn.dataset.channelRefreshBound) {
    refreshDetectedBtn.dataset.channelRefreshBound = "true";
    refreshDetectedBtn.addEventListener("click", async () => {
      const selectEl = document.getElementById("channel-select-detected");
      try {
        const detected = await loadDetectedChannels(selectEl, { autoAdvance: true });
        showToast(
          detected
            ? "تم التعرف على القناة والانتقال للخطوة الثانية"
            : "تم تحديث قائمة القنوات المرصودة"
        );
      } catch (err) {
        showToast(getErrorMessage(err));
      }
    });
  }

  if (toggleListBtn && !toggleListBtn.dataset.channelListToggleBound) {
    toggleListBtn.dataset.channelListToggleBound = "true";
    toggleListBtn.addEventListener("click", async () => {
      stopPolling();
      setPanelState("my-channels-panel");
      const myPanel = document.getElementById("my-channels-panel");
      if (myPanel && !myPanel.classList.contains("hidden")) {
        const selectEl = document.getElementById("channel-select-detected");
        await loadDetectedChannels(selectEl, { autoAdvance: false }).catch(() => {});
        renderMyChannelsList();
      }
    });
  }

  if (submitConfigBtn && !submitConfigBtn.dataset.channelConfigBound) {
    submitConfigBtn.dataset.channelConfigBound = "true";
    submitConfigBtn.addEventListener("click", finalizeChannelRegistration);
  }

  if (submitBtn && !submitBtn.dataset.channelSubmitBound) {
    submitBtn.dataset.channelSubmitBound = "true";
    submitBtn.addEventListener("click", async () => {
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
  }

  return {
    loadChannels,
    selectChannelForCampaign,
    getActiveChannelsState: () => ({
      channels: [...moduleState.channels],
      preselectedCampaignChannelIds: [...moduleState.preselectedCampaignChannelIds]
    })
  };
}
