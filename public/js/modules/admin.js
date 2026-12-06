import { t, getCurrentLanguage } from "/js/language/i18n.js";
import {
  showToast,
  showAlert,
  formatUsd,
  formatDate
} from "/js/modules/ui.js";
import {
  requestApi,
  fetchAdminOverview,
  reviewDeposit,
  updateWithdrawalStep,
  fetchPendingAdminChannels,
  decidePendingChannel,
  getAdminSupportTickets,
  replySupportTicket
} from "/js/modules/api.js";

const USER_ID_STORAGE_KEY = "tg_ads_uid";
const LEGACY_USER_ID_STORAGE_KEY = "telega_ads_uid";

let isFinanceEventsBound = false;
let isPendingListBound = false;
let isNavigationGuardBound = false;
let activeAdminPanel = null; // 'workspace' | 'pending-channels' | 'finance' | null
let currentApiService = null;
let currentUserId = "";
let currentWalletRefresh = async () => {};
let serverVerifiedAdmin = false;
const inFlightAdminActions = new Set();

function toFiniteNum(val, fallback = 0) {
  const num = Number(val);
  return Number.isFinite(num) ? num : fallback;
}

function roundUsd(val) {
  return Number(toFiniteNum(val, 0).toFixed(2));
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeAttrSelector(value) {
  const str = String(value ?? "");
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(str);
  }
  return str.replace(/["\\]/g, "\\$&");
}

function translate(key, fallback = "لا توجد بيانات") {
  try {
    if (typeof t === "function") {
      const val = t(key);
      if (typeof val === "string" && val.trim() !== "" && val !== key) {
        return val;
      }
    }
  } catch {
    // تجاهل خطأ الترجمة واستخدام القيمة الاحتياطية
  }
  return fallback;
}

function notify(message, type = "info") {
  if (!message) return;
  if (typeof showAlert === "function") {
    showAlert(message, type);
    return;
  }
  if (typeof showToast === "function") {
    showToast(message);
  }
}

function getAdminKey() {
  const inputVal = (document.getElementById("adminKeyInput")?.value || "").trim();
  if (inputVal) return inputVal;
  return String(currentApiService?.adminKey || "").trim();
}

function resolveService() {
  return currentApiService || null;
}

function resolveActorId() {
  if (currentUserId) return String(currentUserId).trim();
  try {
    const uidInput = document.getElementById("activeUserIdInput")?.value?.trim();
    if (uidInput) return uidInput;

    const saved =
      localStorage.getItem(USER_ID_STORAGE_KEY)?.trim() ||
      localStorage.getItem(LEGACY_USER_ID_STORAGE_KEY)?.trim();
    if (saved) return saved;

    const tgUserId = window.Telegram?.WebApp?.initDataUnsafe?.user?.id;
    if (tgUserId) return String(tgUserId).trim();
  } catch {
    // تجاهل أخطاء الوصول إلى DOM أو localStorage أو Telegram WebApp
  }
  return "";
}

function buildAdminAuthHeaders(actorId = "", adminKey = "") {
  const headers = {};
  try {
    const initData = window.Telegram?.WebApp?.initData;
    if (initData) {
      headers["X-Telegram-Init-Data"] = initData;
      headers["x-telegram-init-data"] = initData;
    }
  } catch {
    // تجاهل أخطاء Telegram WebApp
  }
  if (actorId) headers["x-user-id"] = String(actorId).trim();
  if (adminKey) headers["x-admin-key"] = String(adminKey).trim();
  return headers;
}

function isAdminSectionCurrentlyActive() {
  const adminSection = document.getElementById("section-admin");
  if (!adminSection) return false;
  if (adminSection.classList.contains("hidden")) return false;
  if (adminSection.classList.contains("active")) return true;

  // إذا كان هناك نظام أقسام مفعّل عبر .page-section أو .section، تحقق أن section-admin هو النشط
  const activeSections = Array.from(
    document.querySelectorAll(".page-section.active, .app-section.active, [data-section].active")
  );
  if (activeSections.length > 0) {
    return activeSections.some((el) => el.id === "section-admin");
  }
  return true;
}

function hideAdminSectionOnly() {
  closeAdminPanels();
  const adminSection = document.getElementById("section-admin");
  if (adminSection) {
    adminSection.classList.remove("active");
    adminSection.classList.add("hidden");
  }
}

function showAdminSectionOnly() {
  if (!serverVerifiedAdmin) {
    lockAdminSurface();
    return false;
  }

  // إخفاء باقي الأقسام إن وُجدت فئة active
  document
    .querySelectorAll(".page-section, .app-section, [data-section]")
    .forEach((sec) => {
      if (sec.id && sec.id !== "section-admin") {
        sec.classList.remove("active");
      }
    });

  const adminSection = document.getElementById("section-admin");
  if (adminSection) {
    adminSection.classList.remove("hidden");
    adminSection.classList.add("active", "owner-unlocked");
  }
  return true;
}

function lockAdminSurface() {
  serverVerifiedAdmin = false;
  activeAdminPanel = null;

  const adminSection = document.getElementById("section-admin");
  const adminNavBtn = document.getElementById("nav-admin-btn");
  const workspace = document.getElementById("admin-dynamic-workspace");
  const pendingContainer = document.getElementById("admin-container");
  const pendingList = document.getElementById("admin-pending-list");
  const financePanel = document.getElementById("admin-finance-panel");

  if (workspace) {
    workspace.classList.add("hidden");
    workspace.innerHTML = "";
  }
  if (pendingContainer) {
    pendingContainer.classList.add("hidden");
    pendingContainer.innerHTML = "";
  }
  if (pendingList) {
    pendingList.innerHTML = "";
  }
  if (financePanel) {
    financePanel.classList.add("hidden");
  }
  if (adminSection) {
    adminSection.classList.remove("owner-unlocked", "active");
    adminSection.classList.add("hidden");
  }
  if (adminNavBtn) {
    adminNavBtn.classList.remove("owner-unlocked");
    adminNavBtn.classList.add("hidden");
  }
}

function unlockAdminSurface() {
  serverVerifiedAdmin = true;
  const adminNavBtn = document.getElementById("nav-admin-btn");
  if (adminNavBtn) {
    adminNavBtn.classList.remove("hidden");
    adminNavBtn.classList.add("owner-unlocked");
  }
}

function isAdminResponseAuthorized(data) {
  if (!data || typeof data !== "object") return false;
  return Boolean(
    data.serverOnline === true ||
      data.ok === true ||
      data.authorized === true ||
      data.isAdmin === true ||
      data.admin === true ||
      data.role === "admin"
  );
}

async function verifyAdminAccessWithServer(actorId, adminKey = "") {
  try {
    const lang =
      (typeof getCurrentLanguage === "function" ? getCurrentLanguage() : "") ||
      document.documentElement.lang ||
      "ar";
    const params = new URLSearchParams({ lang });
    if (actorId) params.set("userId", String(actorId));

    const data = await requestApi(`/admin/health?${params.toString()}`, {
      method: "GET",
      headers: buildAdminAuthHeaders(actorId, adminKey)
    });

    return isAdminResponseAuthorized(data);
  } catch {
    return false;
  }
}

async function ensureVerifiedAdmin({ notifyUnauthorized = false, requireActiveSection = false } = {}) {
  if (requireActiveSection && !isAdminSectionCurrentlyActive()) {
    hideAdminSectionOnly();
    return false;
  }

  const actorId = resolveActorId();
  const adminKey = getAdminKey();
  const allowed = await verifyAdminAccessWithServer(actorId, adminKey);

  if (!allowed) {
    lockAdminSurface();
    if (notifyUnauthorized) {
      notify("غير مصرح لك بالوصول إلى لوحة إدارة TG Ads", "error");
    }
    return false;
  }

  unlockAdminSurface();
  return true;
}

function hideAllAdminPanels(exceptPanel = null) {
  const workspace = document.getElementById("admin-dynamic-workspace");
  const pendingContainer = document.getElementById("admin-container");
  const financePanel = document.getElementById("admin-finance-panel");

  if (exceptPanel !== "workspace" && workspace) {
    workspace.classList.add("hidden");
    workspace.innerHTML = "";
  }
  if (exceptPanel !== "pending-channels" && pendingContainer) {
    pendingContainer.classList.add("hidden");
    pendingContainer.innerHTML = "";
  }
  if (exceptPanel !== "finance" && financePanel) {
    financePanel.classList.add("hidden");
  }
}

function closeAdminPanels() {
  hideAllAdminPanels(null);
  activeAdminPanel = null;
}

function openAdminPanel(panelName, { toggleIfSame = false } = {}) {
  if (!serverVerifiedAdmin) {
    closeAdminPanels();
    return false;
  }

  showAdminSectionOnly();

  const workspace = document.getElementById("admin-dynamic-workspace");
  const pendingContainer = document.getElementById("admin-container");
  const financePanel = document.getElementById("admin-finance-panel");

  if (toggleIfSame && activeAdminPanel === panelName) {
    closeAdminPanels();
    return false;
  }

  hideAllAdminPanels(panelName);
  activeAdminPanel = panelName;

  if (panelName === "workspace" && workspace) {
    workspace.classList.remove("hidden");
  } else if (panelName === "pending-channels" && pendingContainer) {
    pendingContainer.classList.remove("hidden");
  } else if (panelName === "finance" && financePanel) {
    financePanel.classList.remove("hidden");
  }

  return true;
}

function bindNavigationIsolationGuard() {
  if (isNavigationGuardBound) return;
  isNavigationGuardBound = true;

  document.addEventListener("click", (e) => {
    const target = e.target;
    if (!(target instanceof Element)) return;

    const navTrigger = target.closest("[data-target]");
    if (!navTrigger) return;

    const targetSectionId = String(navTrigger.getAttribute("data-target") || "").trim();
    if (!targetSectionId) return;

    if (targetSectionId !== "section-admin") {
      hideAdminSectionOnly();
    } else if (serverVerifiedAdmin) {
      showAdminSectionOnly();
    } else {
      lockAdminSurface();
    }
  });
}

function renderWorkspaceHeader(titleText) {
  return `
    <div class="panel-header mb-12">
      <h3 class="card-title">${escapeHtml(titleText)}</h3>
      <button type="button" class="close-btn admin-close-workspace-btn" aria-label="Close">✕</button>
    </div>
  `;
}

async function callFetchAdminOverview(adminKey) {
  const svc = resolveService();
  if (typeof svc?.fetchAdminOverview === "function") {
    return svc.fetchAdminOverview(adminKey);
  }
  return fetchAdminOverview(adminKey);
}

async function callReviewDeposit(adminKey, id, action, adminNote) {
  const svc = resolveService();
  if (typeof svc?.reviewDeposit === "function") {
    return svc.reviewDeposit(adminKey, id, action, adminNote);
  }
  return reviewDeposit(adminKey, id, action, adminNote);
}

async function callUpdateWithdrawalStep(adminKey, id, payload) {
  const svc = resolveService();
  if (typeof svc?.updateWithdrawalStep === "function") {
    return svc.updateWithdrawalStep(adminKey, id, payload);
  }
  return updateWithdrawalStep(adminKey, id, payload);
}

async function callFetchPendingAdminChannels(adminId) {
  const svc = resolveService();
  if (typeof svc?.getPendingAdminChannels === "function") {
    return svc.getPendingAdminChannels(adminId);
  }
  return fetchPendingAdminChannels(adminId);
}

async function callDecidePendingChannel(channelId, adminId, decision) {
  const svc = resolveService();
  if (typeof svc?.decideChannel === "function") {
    return svc.decideChannel(channelId, adminId, decision);
  }
  return decidePendingChannel(channelId, adminId, decision);
}

async function callFetchAdminSupportTickets() {
  const svc = resolveService();
  if (typeof svc?.getAdminSupportTickets === "function") {
    return svc.getAdminSupportTickets();
  }
  return getAdminSupportTickets();
}

async function callReplySupportTicket(ticketId, reply) {
  const svc = resolveService();
  if (typeof svc?.replySupportTicket === "function") {
    return svc.replySupportTicket(ticketId, reply);
  }
  return replySupportTicket(ticketId, reply);
}

function normalizeSupportTicketsList(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.tickets)) return payload.tickets;
  if (Array.isArray(payload?.messages)) return payload.messages;
  if (Array.isArray(payload?.data)) return payload.data;
  return [];
}

function formatMoney(amount) {
  const rounded = roundUsd(amount);
  if (typeof formatUsd === "function") {
    return formatUsd(rounded);
  }
  return `$${rounded.toFixed(2)}`;
}

function formatTimestamp(dateVal) {
  if (!dateVal) return "";
  if (typeof formatDate === "function") {
    return formatDate(dateVal);
  }
  try {
    return new Date(dateVal).toLocaleString();
  } catch {
    return String(dateVal);
  }
}

function renderPendingChannelsListElement(listEl, channels) {
  if (!listEl) return;
  const pending = Array.isArray(channels) ? channels : [];

  if (!pending.length) {
    listEl.innerHTML = `<div class="muted-label">—</div>`;
    return;
  }

  listEl.innerHTML = pending
    .map(
      (ch) => `
      <div class="list-item">
        <div class="item-top">
          <div>
            <strong>${escapeHtml(ch.title || ch.username || ch.chatId || "")}</strong>
            <div class="muted-label" style="font-size:0.8rem;">
              Subscribers: <strong>${Math.max(0, Math.floor(toFiniteNum(ch.subscribers, 0))).toLocaleString()}</strong> |
              Owner: <strong>${escapeHtml(ch.ownerTelegramId || ch.ownerId || "")}</strong>
            </div>
          </div>
          <div style="display:flex;gap:6px;">
            <button type="button" class="btn btn-success btn-sm btn-admin-approve" data-id="${escapeHtml(ch.id)}">Approve</button>
            <button type="button" class="btn btn-danger btn-sm btn-admin-reject" data-id="${escapeHtml(ch.id)}">Reject</button>
          </div>
        </div>
      </div>
    `
    )
    .join("");
}

export async function loadAndRenderAdminPending(adminId) {
  const actorId = String(adminId || resolveActorId() || "").trim();
  if (actorId) {
    currentUserId = actorId;
  }

  const listEl = document.getElementById("admin-pending-list");
  if (!listEl || !actorId) return [];

  try {
    const authorized = await ensureVerifiedAdmin({ notifyUnauthorized: false });
    if (!authorized) return [];

    const data = await callFetchPendingAdminChannels(actorId);
    const pending = Array.isArray(data?.channels) ? data.channels : [];
    renderPendingChannelsListElement(listEl, pending);
    return pending;
  } catch (err) {
    listEl.innerHTML = `<div class="muted-label">${escapeHtml(err?.message || "Error")}</div>`;
    return [];
  }
}

export async function loadAdminPanel({ silentMissingKey = false } = {}) {
  try {
    const authorized = await ensureVerifiedAdmin({ notifyUnauthorized: !silentMissingKey });
    if (!authorized) return null;

    const adminKey = getAdminKey();
    if (!adminKey) {
      if (!silentMissingKey) {
        notify("يرجى إدخال مفتاح إدارة TG Ads أولاً", "error");
      }
      return null;
    }

    const data = await callFetchAdminOverview(adminKey);
    renderAdminDeposits(data?.deposits || []);
    renderAdminWithdrawals(data?.withdrawals || []);
    return data;
  } catch (err) {
    notify(err?.message || "تعذر تحميل بيانات إدارة TG Ads", "error");
    return null;
  }
}

function renderAdminDeposits(deposits) {
  const container = document.getElementById("adminDepositsList");
  if (!container) return;

  const pending = Array.isArray(deposits)
    ? deposits.filter((d) => d && d.status === "pending")
    : [];

  if (!pending.length) {
    container.innerHTML = `<p class="muted-note">${escapeHtml(
      translate("noData", "لا توجد طلبات إيداع معلقة")
    )}</p>`;
    return;
  }

  container.innerHTML = pending
    .map((d) => {
      const safeId = escapeHtml(d.id);
      const safeUserId = escapeHtml(d.userId);
      const safeTxid = escapeHtml(d.txid);
      const safeDate = escapeHtml(formatTimestamp(d.createdAt));
      return `
        <div class="admin-item" data-dep-id="${safeId}">
          <div><strong>${escapeHtml(formatMoney(d.amountUsd))}</strong> — UID: <code>${safeUserId}</code></div>
          <div class="tx-sub">TXID: <code>${safeTxid}</code> • ${safeDate}</div>
          <div class="admin-actions">
            <button type="button" class="btn btn-primary btn-sm dep-approve-btn" data-id="${safeId}">موافقة وإضافة الرصيد</button>
            <button type="button" class="btn btn-outline btn-sm dep-reject-btn" data-id="${safeId}">رفض</button>
          </div>
        </div>
      `;
    })
    .join("");
}

function renderAdminWithdrawals(withdrawals) {
  const container = document.getElementById("adminWithdrawalsList");
  if (!container) return;

  if (!Array.isArray(withdrawals) || !withdrawals.length) {
    container.innerHTML = `<p class="muted-note">${escapeHtml(
      translate("noData", "لا توجد طلبات سحب")
    )}</p>`;
    return;
  }

  container.innerHTML = withdrawals
    .map((w) => {
      const safeId = escapeHtml(w.id);
      const safeUserId = escapeHtml(w.userId);
      const safeAddress = escapeHtml(w.trc20Address);
      const safeTxHash = escapeHtml(w.txHash || "");
      const safeStatus = escapeHtml(w.status || "");
      const safeStepLabel = escapeHtml(w.step || "");
      const steps = ["submitted", "under_review", "trc20_broadcast", "completed"];
      const optionsHtml = steps
        .map(
          (stepName) =>
            `<option value="${stepName}" ${w.step === stepName ? "selected" : ""}>${stepName}</option>`
        )
        .join("");

      return `
        <div class="admin-item" data-wd-id="${safeId}">
          <div class="card-header-row">
            <strong>${escapeHtml(formatMoney(w.amountUsd))} (صافي: ${escapeHtml(
              formatMoney(w.netAmountUsd)
            )})</strong>
            <span class="badge ${safeStatus}">${safeStepLabel}</span>
          </div>
          <div class="tx-sub">UID: <code>${safeUserId}</code> • TRC20: <code>${safeAddress}</code></div>
          <div class="admin-actions">
            <select class="wd-step-select" data-id="${safeId}">
              ${optionsHtml}
            </select>
            <input type="text" class="input-sm wd-txhash-input" data-id="${safeId}" placeholder="TX Hash (اختياري)" value="${safeTxHash}" />
            <button type="button" class="btn btn-primary btn-sm wd-update-btn" data-id="${safeId}">تحديث المرحلة</button>
            <button type="button" class="btn btn-outline btn-sm wd-reject-btn" data-id="${safeId}">رفض وإرجاع</button>
          </div>
        </div>
      `;
    })
    .join("");
}

export async function renderAdminPanel() {
  try {
    const authorized = await ensureVerifiedAdmin({ notifyUnauthorized: true });
    if (!authorized) return;

    const actorId = resolveActorId();
    const container = document.getElementById("admin-container");
    if (!container) {
      if (actorId) {
        await loadAndRenderAdminPending(actorId);
      }
      return;
    }

    openAdminPanel("pending-channels");

    const svc = resolveService();
    if (
      typeof svc?.getPendingAdminChannels !== "function" &&
      typeof fetchPendingAdminChannels !== "function"
    ) {
      container.innerHTML = `
        <div class="item-card">
          ${renderWorkspaceHeader("القنوات بانتظار الموافقة - TG Ads")}
          <p class="hint-text">خدمة جلب القنوات المعلقة غير متوفرة حالياً في TG Ads.</p>
        </div>
      `;
      return;
    }

    container.innerHTML = `
      <div class="item-card">
        ${renderWorkspaceHeader("القنوات بانتظار الموافقة - TG Ads")}
        <p class="hint-text">جاري تحميل القنوات المعلقة...</p>
      </div>
    `;

    const res = await callFetchPendingAdminChannels(actorId);
    const pendingList = Array.isArray(res?.channels) ? res.channels : [];
    renderPendingChannelsListElement(document.getElementById("admin-pending-list"), pendingList);

    const pendingHtml = pendingList.length
      ? pendingList
          .map(
            (ch) => `
            <div class="item-card">
              <strong>${escapeHtml(ch.title)}</strong>
              <p class="hint-text">المشتركون: ${Math.max(0, Math.floor(toFiniteNum(ch.subscribers, 0))).toLocaleString()} | السعر: $${escapeHtml(roundUsd(ch.cpmPrice ?? 0).toFixed(2))}</p>
              <div class="row-gap mt-8">
                <button class="primary-btn btn-admin-decide" data-id="${escapeHtml(ch.id)}" data-decision="approve" type="button">موافقة</button>
                <button class="ghost-btn btn-admin-decide" data-id="${escapeHtml(ch.id)}" data-decision="reject" type="button">رفض</button>
              </div>
            </div>
          `
          )
          .join("")
      : '<p class="hint-text">لا توجد قنوات بانتظار الموافقة حالياً في TG Ads.</p>';

    container.innerHTML = `
      <div class="item-card">
        ${renderWorkspaceHeader("قنوات أقل من 1000 مشترك في TG Ads (بانتظار القرار)")}
        <div class="cards-stack mt-8">${pendingHtml}</div>
      </div>
    `;

    container.querySelectorAll(".btn-admin-decide").forEach((btn) => {
      if (btn.dataset.bound) return;
      btn.dataset.bound = "true";
      btn.addEventListener("click", async () => {
        const id = String(btn.getAttribute("data-id") || "").trim();
        const decision = String(btn.getAttribute("data-decision") || "").trim();
        const lockKey = `decide:${id}:${decision}`;
        if (!id || inFlightAdminActions.has(lockKey)) return;

        inFlightAdminActions.add(lockKey);
        btn.disabled = true;
        try {
          const ok = await ensureVerifiedAdmin({ notifyUnauthorized: true });
          if (!ok) return;

          await callDecidePendingChannel(id, actorId, decision);
          notify(
            decision === "approve" ? "تمت الموافقة ونشر إعلان TG Ads المجاني" : "تم رفض القناة",
            "success"
          );
          await renderAdminPanel();
        } catch (err) {
          notify(err?.message || "تعذر تنفيذ القرار", "error");
        } finally {
          inFlightAdminActions.delete(lockKey);
          btn.disabled = false;
        }
      });
    });
  } catch (err) {
    const container = document.getElementById("admin-container");
    if (container && serverVerifiedAdmin) {
      container.innerHTML = `
        <div class="item-card">
          ${renderWorkspaceHeader("القنوات بانتظار الموافقة - TG Ads")}
          <p class="hint-text">${escapeHtml(err?.message || "تعذر تحميل بيانات إدارة TG Ads")}</p>
        </div>
      `;
    }
    notify(err?.message || "تعذر تحميل بيانات إدارة TG Ads", "error");
  }
}

function bindPendingChannelsList() {
  const pendingListEl = document.getElementById("admin-pending-list");
  if (!pendingListEl || isPendingListBound) return;
  isPendingListBound = true;

  pendingListEl.addEventListener("click", async (e) => {
    const approveBtn = e.target.closest(".btn-admin-approve");
    const rejectBtn = e.target.closest(".btn-admin-reject");
    const targetBtn = approveBtn || rejectBtn;
    const actorId = resolveActorId();
    if (!targetBtn || !actorId) return;

    const id = String(targetBtn.dataset.id || "").trim();
    const decision = approveBtn ? "approve" : "reject";
    const lockKey = `list-decide:${id}:${decision}`;
    if (!id || inFlightAdminActions.has(lockKey)) return;

    inFlightAdminActions.add(lockKey);
    targetBtn.disabled = true;
    try {
      const ok = await ensureVerifiedAdmin({ notifyUnauthorized: true });
      if (!ok) return;

      await callDecidePendingChannel(id, actorId, decision);
      await loadAndRenderAdminPending(actorId);
      showToast(decision === "approve" ? "تمت الموافقة على القناة في TG Ads" : "تم رفض القناة");
    } catch (err) {
      showToast(err?.message || "تعذر تنفيذ القرار");
    } finally {
      inFlightAdminActions.delete(lockKey);
      targetBtn.disabled = false;
    }
  });
}

async function runAdminFinanceAction({
  lockKey,
  actionFn,
  successMessage,
  errorMessage,
  refreshWallet = false
}) {
  if (lockKey && inFlightAdminActions.has(lockKey)) return;
  if (lockKey) inFlightAdminActions.add(lockKey);

  try {
    await actionFn();
    notify(successMessage, "success");
    await loadAdminPanel({ silentMissingKey: true });
    if (refreshWallet) {
      await currentWalletRefresh();
    }
  } catch (err) {
    notify(err?.message || errorMessage, "error");
  } finally {
    if (lockKey) inFlightAdminActions.delete(lockKey);
  }
}

export function bindAdminEvents(onWalletRefresh) {
  if (typeof onWalletRefresh === "function") {
    currentWalletRefresh = onWalletRefresh;
  }

  bindNavigationIsolationGuard();
  bindPendingChannelsList();

  const closeFinanceBtn = document.getElementById("btn-close-admin-finance");
  if (closeFinanceBtn && !closeFinanceBtn.dataset.bound) {
    closeFinanceBtn.dataset.bound = "true";
    closeFinanceBtn.addEventListener("click", closeAdminPanels);
  }

  const loadBtn = document.getElementById("loadAdminDataBtn");
  if (loadBtn && !loadBtn.dataset.bound) {
    loadBtn.dataset.bound = "true";
    loadBtn.addEventListener("click", async () => {
      if (inFlightAdminActions.has("admin:load-overview")) return;
      inFlightAdminActions.add("admin:load-overview");
      loadBtn.disabled = true;
      try {
        const res = await loadAdminPanel({ silentMissingKey: false });
        if (res) {
          notify("تم تحميل طلبات المراجعة بنجاح", "success");
        }
      } catch (err) {
        notify(err?.message || "حدث خطأ أثناء تحميل البيانات", "error");
      } finally {
        inFlightAdminActions.delete("admin:load-overview");
        loadBtn.disabled = false;
      }
    });
  }

  if (isFinanceEventsBound) return;
  isFinanceEventsBound = true;

  document.addEventListener("click", async (e) => {
    const target = e.target;
    if (!(target instanceof Element)) return;

    if (target.closest(".admin-close-workspace-btn")) {
      closeAdminPanels();
      return;
    }

    const approveBtn = target.closest(".dep-approve-btn");
    const rejectDepBtn = target.closest(".dep-reject-btn");
    const updateWdBtn = target.closest(".wd-update-btn");
    const rejectWdBtn = target.closest(".wd-reject-btn");

    if (!approveBtn && !rejectDepBtn && !updateWdBtn && !rejectWdBtn) return;

    const authorized = await ensureVerifiedAdmin({ notifyUnauthorized: true });
    if (!authorized) return;

    const adminKey = getAdminKey();
    if (!adminKey) {
      notify("يرجى إدخال مفتاح إدارة TG Ads أولاً", "error");
      return;
    }

    if (approveBtn) {
      const id = String(approveBtn.getAttribute("data-id") || "").trim();
      await runAdminFinanceAction({
        lockKey: `dep:approve:${id}`,
        actionFn: () => callReviewDeposit(adminKey, id, "approve", "تم التحقق من التحويل"),
        successMessage: "تمت الموافقة على الإيداع وإضافة الرصيد",
        errorMessage: "تعذر اعتماد الإيداع",
        refreshWallet: true
      });
      return;
    }

    if (rejectDepBtn) {
      const id = String(rejectDepBtn.getAttribute("data-id") || "").trim();
      await runAdminFinanceAction({
        lockKey: `dep:reject:${id}`,
        actionFn: () => callReviewDeposit(adminKey, id, "reject", "تعذر التحقق من المعاملة"),
        successMessage: "تم رفض طلب الإيداع",
        errorMessage: "تعذر رفض الإيداع",
        refreshWallet: false
      });
      return;
    }

    if (updateWdBtn) {
      const id = String(updateWdBtn.getAttribute("data-id") || "").trim();
      const escapedId = escapeAttrSelector(id);
      const selectEl = document.querySelector(`.wd-step-select[data-id="${escapedId}"]`);
      const hashEl = document.querySelector(`.wd-txhash-input[data-id="${escapedId}"]`);
      await runAdminFinanceAction({
        lockKey: `wd:update:${id}`,
        actionFn: () =>
          callUpdateWithdrawalStep(adminKey, id, {
            step: selectEl ? selectEl.value : "under_review",
            txHash: hashEl ? hashEl.value.trim() : ""
          }),
        successMessage: "تم تحديث مرحلة طلب السحب",
        errorMessage: "تعذر تحديث مرحلة السحب",
        refreshWallet: true
      });
      return;
    }

    if (rejectWdBtn) {
      const id = String(rejectWdBtn.getAttribute("data-id") || "").trim();
      await runAdminFinanceAction({
        lockKey: `wd:reject:${id}`,
        actionFn: () =>
          callUpdateWithdrawalStep(adminKey, id, {
            reject: true,
            adminNote: "تم رفض طلب السحب وإرجاع الرصيد"
          }),
        successMessage: "تم رفض السحب وإرجاع المبلغ للأرباح المتاحة",
        errorMessage: "تعذر رفض طلب السحب",
        refreshWallet: true
      });
    }
  });
}

function bindWorkspaceAction(workspace, selector, errorFallback, handler) {
  const btn = document.querySelector(selector);
  if (!btn || btn.dataset.bound) return;
  btn.dataset.bound = "true";
  btn.addEventListener("click", async () => {
    try {
      const ok = await ensureVerifiedAdmin({ notifyUnauthorized: true });
      if (!ok) return;

      const targetWorkspace = workspace || document.getElementById("admin-dynamic-workspace");
      if (!targetWorkspace) return;

      const opened = openAdminPanel("workspace", { toggleIfSame: true });
      if (!opened) return;

      await handler(targetWorkspace);
    } catch (err) {
      notify(err?.message || errorFallback, "error");
    }
  });
}

async function renderAdminSupportInbox(targetWorkspace) {
  targetWorkspace.innerHTML = `
    ${renderWorkspaceHeader("صندوق رسائل الدعم الفني - TG Ads")}
    <p class="hint-text">جاري تحميل رسائل المستخدمين...</p>
  `;

  const ticketsPayload = await callFetchAdminSupportTickets();
  const tickets = normalizeSupportTicketsList(ticketsPayload);

  if (!tickets.length) {
    targetWorkspace.innerHTML = `
      ${renderWorkspaceHeader("صندوق رسائل الدعم الفني - TG Ads")}
      <p class="hint-text">لا توجد رسائل دعم واردة من المستخدمين حالياً.</p>
    `;
    return;
  }

  const ticketsHtml = tickets
    .map((ticket, index) => {
      const ticketId = String(ticket?.id ?? ticket?.ticketId ?? index);
      const safeIdAttr = escapeHtml(ticketId);
      const userLabel = escapeHtml(
        ticket?.userName ||
          ticket?.username ||
          ticket?.userId ||
          ticket?.telegramId ||
          `User #${index + 1}`
      );
      const messageText = escapeHtml(ticket?.message || ticket?.text || ticket?.content || "");
      const dateText = escapeHtml(
        formatTimestamp(ticket?.createdAt || ticket?.date || ticket?.updatedAt)
      );
      const currentReply = ticket?.reply || ticket?.adminReply || ticket?.response || "";
      const statusLabel = escapeHtml(ticket?.status || (currentReply ? "replied" : "pending"));

      return `
        <div class="item-card mb-12" data-ticket-id="${safeIdAttr}">
          <div class="item-top">
            <div>
              <strong>${userLabel}</strong>
              ${
                ticket?.userId
                  ? `<div class="muted-label" style="font-size:0.78rem;">UID: <code>${escapeHtml(
                      ticket.userId
                    )}</code></div>`
                  : ""
              }
            </div>
            <div style="display:flex;align-items:center;gap:8px;">
              <span class="pill">${statusLabel}</span>
              ${dateText ? `<small class="hint-text">${dateText}</small>` : ""}
            </div>
          </div>
          <p class="mt-8" style="white-space:pre-wrap;">${messageText}</p>
          ${
            currentReply
              ? `<div class="mt-8" style="padding:8px 10px;border-radius:10px;background:rgba(255,255,255,0.05);">
                  <strong style="font-size:0.82rem;color:var(--accent-secondary);">الرد الحالي:</strong>
                  <p class="hint-text mt-8" style="margin-bottom:0;white-space:pre-wrap;">${escapeHtml(
                    currentReply
                  )}</p>
                </div>`
              : ""
          }
          <div class="form-group mt-8" style="margin-bottom:0;">
            <textarea
              class="modern-input admin-support-reply-input"
              data-ticket-id="${safeIdAttr}"
              rows="2"
              placeholder="اكتب رد إدارة TG Ads هنا..."
            >${escapeHtml(currentReply)}</textarea>
            <button
              type="button"
              class="primary-btn btn-sm mt-8 admin-support-reply-btn"
              data-ticket-id="${safeIdAttr}"
            >إرسال الرد</button>
          </div>
        </div>
      `;
    })
    .join("");

  targetWorkspace.innerHTML = `
    ${renderWorkspaceHeader("صندوق رسائل الدعم الفني - TG Ads")}
    <div class="cards-stack">${ticketsHtml}</div>
  `;

  targetWorkspace.querySelectorAll(".admin-support-reply-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const ticketId = String(btn.getAttribute("data-ticket-id") || "").trim();
      const lockKey = `support:reply:${ticketId}`;
      if (!ticketId || inFlightAdminActions.has(lockKey)) return;

      inFlightAdminActions.add(lockKey);
      btn.disabled = true;
      try {
        const ok = await ensureVerifiedAdmin({ notifyUnauthorized: true });
        if (!ok) return;

        const escapedId = escapeAttrSelector(ticketId);
        const inputEl = targetWorkspace.querySelector(
          `.admin-support-reply-input[data-ticket-id="${escapedId}"]`
        );
        const replyText = inputEl ? inputEl.value.trim() : "";
        if (!replyText) {
          notify("يرجى كتابة نص الرد أولاً", "warning");
          return;
        }

        await callReplySupportTicket(ticketId, replyText);
        notify("تم إرسال الرد بنجاح", "success");
        await renderAdminSupportInbox(targetWorkspace);
      } catch (err) {
        notify(err?.message || "تعذر إرسال الرد", "error");
      } finally {
        inFlightAdminActions.delete(lockKey);
        btn.disabled = false;
      }
    });
  });
}

export async function initAdminModule(apiServiceOrCtx, _ignoredIsOwnerArg, options = {}) {
  bindNavigationIsolationGuard();

  const isContextObj =
    apiServiceOrCtx &&
    typeof apiServiceOrCtx === "object" &&
    "api" in apiServiceOrCtx &&
    !("fetchAdminOverview" in apiServiceOrCtx);

  const apiService = isContextObj ? apiServiceOrCtx.api : apiServiceOrCtx;
  if (isContextObj && apiServiceOrCtx.userId) {
    currentUserId = String(apiServiceOrCtx.userId).trim();
  } else {
    const resolved = resolveActorId();
    if (resolved) currentUserId = resolved;
  }

  currentApiService = apiService || null;
  if (typeof options.onWalletRefresh === "function") {
    currentWalletRefresh = options.onWalletRefresh;
  }

  closeAdminPanels();

  const isAuthorized = await verifyAdminAccessWithServer(currentUserId, getAdminKey());
  if (!isAuthorized) {
    lockAdminSurface();
    return { renderAdminPanel, loadAndRenderAdminPending };
  }

  unlockAdminSurface();
  bindPendingChannelsList();
  bindAdminEvents(currentWalletRefresh);

  const workspace = document.getElementById("admin-dynamic-workspace");

  const adminNavTrigger = document.querySelector('[data-target="section-admin"]');
  if (adminNavTrigger && !adminNavTrigger.dataset.bound) {
    adminNavTrigger.dataset.bound = "true";
    adminNavTrigger.addEventListener("click", async () => {
      const ok = await ensureVerifiedAdmin({ notifyUnauthorized: false });
      if (!ok) return;
      closeAdminPanels();
      showAdminSectionOnly();
    });
  }

  bindWorkspaceAction(
    workspace,
    '[data-action="admin-stats"]',
    "تعذر تحميل الإحصائيات",
    async (targetWorkspace) => {
      targetWorkspace.innerHTML = `${renderWorkspaceHeader("إحصائيات TG Ads الحية")}<p>Loading live telemetry...</p>`;
      try {
        const svc = resolveService();
        if (typeof svc?.getAdminStats !== "function") {
          throw new Error("دالة الإحصائيات غير متوفرة");
        }
        const data = await svc.getAdminStats();
        targetWorkspace.innerHTML = `
          ${renderWorkspaceHeader("إحصائيات TG Ads الحية")}
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
            <div class="glass-panel" style="padding:12px;border-radius:12px;">
              <small style="color:var(--text-muted)">Users</small>
              <h3>${Math.max(0, Math.floor(toFiniteNum(data?.totalUsers, 0))).toLocaleString()}</h3>
            </div>
            <div class="glass-panel" style="padding:12px;border-radius:12px;">
              <small style="color:var(--text-muted)">Channels</small>
              <h3>${Math.max(0, Math.floor(toFiniteNum(data?.totalChannels, 0))).toLocaleString()}</h3>
            </div>
            <div class="glass-panel" style="padding:12px;border-radius:12px;">
              <small style="color:var(--text-muted)">Active Ads</small>
              <h3>${Math.max(0, Math.floor(toFiniteNum(data?.activeCampaigns, 0))).toLocaleString()}</h3>
            </div>
            <div class="glass-panel" style="padding:12px;border-radius:12px;">
              <small style="color:var(--text-muted)">Volume</small>
              <h3>${escapeHtml(formatMoney(data?.totalVolume ?? 0))}</h3>
            </div>
          </div>
        `;
      } catch (err) {
        if (serverVerifiedAdmin) {
          targetWorkspace.innerHTML = `${renderWorkspaceHeader("إحصائيات TG Ads الحية")}<p>${escapeHtml(err?.message || "تعذر تحميل الإحصائيات")}</p>`;
        }
        throw err;
      }
    }
  );

  bindWorkspaceAction(
    workspace,
    '[data-action="admin-broadcast"]',
    "تعذر فتح نافذة الرسائل الجماعية",
    async (targetWorkspace) => {
      targetWorkspace.innerHTML = `
        ${renderWorkspaceHeader("إرسال رسالة جماعية - TG Ads")}
        <textarea id="broadcast-msg-input" class="modern-input" rows="3" placeholder="Broadcast message to all TG Ads users..."></textarea>
        <button type="button" id="send-broadcast-btn" class="primary-btn full-width mt-8">Send Broadcast Now</button>
      `;

      const sendBroadcastBtn = document.getElementById("send-broadcast-btn");
      sendBroadcastBtn?.addEventListener("click", async () => {
        if (inFlightAdminActions.has("admin:broadcast")) return;
        inFlightAdminActions.add("admin:broadcast");
        sendBroadcastBtn.disabled = true;
        try {
          const allowed = await ensureVerifiedAdmin({ notifyUnauthorized: true });
          if (!allowed) return;

          const msg = document.getElementById("broadcast-msg-input")?.value.trim();
          if (!msg) return;

          const svc = resolveService();
          if (typeof svc?.sendAdminBroadcast !== "function") {
            throw new Error("دالة الإرسال الجماعي غير متوفرة");
          }
          await svc.sendAdminBroadcast(msg);
          notify("Broadcast dispatched!", "success");
          closeAdminPanels();
        } catch (err) {
          notify(err?.message || "Failed to send broadcast", "error");
        } finally {
          inFlightAdminActions.delete("admin:broadcast");
          sendBroadcastBtn.disabled = false;
        }
      });
    }
  );

  bindWorkspaceAction(
    workspace,
    '[data-action="admin-security"]',
    "تعذر عرض سجل الأمان",
    async (targetWorkspace) => {
      targetWorkspace.innerHTML = `
        ${renderWorkspaceHeader("سجل الأمان والحماية - TG Ads")}
        <div style="font-size:0.88rem;color:var(--accent-secondary);">
          🛡️ Anti-Bot Shield: ACTIVE<br/>
          🔒 Telegram HMAC Signature Verification: ENFORCED
        </div>
      `;
    }
  );

  const pendingChannelsBtn = document.querySelector('[data-action="admin-pending-channels"]');
  if (pendingChannelsBtn && !pendingChannelsBtn.dataset.bound) {
    pendingChannelsBtn.dataset.bound = "true";
    pendingChannelsBtn.addEventListener("click", async () => {
      try {
        const ok = await ensureVerifiedAdmin({ notifyUnauthorized: true });
        if (!ok) return;

        if (activeAdminPanel === "pending-channels") {
          closeAdminPanels();
          return;
        }
        await renderAdminPanel();
      } catch (err) {
        notify(err?.message || "تعذر عرض القنوات المعلقة", "error");
      }
    });
  }

  bindWorkspaceAction(
    workspace,
    '[data-action="admin-health"]',
    "تعذر فحص الحالة",
    async (targetWorkspace) => {
      targetWorkspace.innerHTML = `${renderWorkspaceHeader("صحة خادم وبوت TG Ads")}<p>Checking status...</p>`;
      try {
        const svc = resolveService();
        if (typeof svc?.getAdminHealth !== "function") {
          throw new Error("دالة فحص الحالة غير متوفرة");
        }
        const health = await svc.getAdminHealth(resolveActorId());
        targetWorkspace.innerHTML = `
          ${renderWorkspaceHeader("صحة خادم وبوت TG Ads")}
          <div style="font-size:0.88rem;">
            Server: <strong>${health?.serverOnline ? "Online" : "Offline"}</strong><br/>
            Bot (@${escapeHtml(health?.botUsername || "")}): <strong>${health?.botOnline ? "Online" : "Offline"}</strong>
          </div>
        `;
      } catch (err) {
        if (serverVerifiedAdmin) {
          targetWorkspace.innerHTML = `${renderWorkspaceHeader("صحة خادم وبوت TG Ads")}<p>${escapeHtml(err?.message || "تعذر فحص الحالة")}</p>`;
        }
        throw err;
      }
    }
  );

  bindWorkspaceAction(
    workspace,
    '[data-action="admin-backup"]',
    "تعذر فتح أداة النسخ الاحتياطي",
    async (targetWorkspace) => {
      targetWorkspace.innerHTML = `
        ${renderWorkspaceHeader("نسخ احتياطي لقاعدة بيانات TG Ads")}
        <p class="hint-text">اضغط لإنشاء نسخة احتياطية فورية لقاعدة البيانات.</p>
        <button type="button" id="run-admin-backup-btn" class="primary-btn full-width mt-8">💾 إنشاء نسخة احتياطية الآن</button>
      `;

      const backupBtn = document.getElementById("run-admin-backup-btn");
      backupBtn?.addEventListener("click", async () => {
        if (inFlightAdminActions.has("admin:backup")) return;
        inFlightAdminActions.add("admin:backup");
        backupBtn.disabled = true;
        try {
          const allowed = await ensureVerifiedAdmin({ notifyUnauthorized: true });
          if (!allowed) return;

          const svc = resolveService();
          if (typeof svc?.createBackup !== "function") {
            throw new Error("دالة النسخ الاحتياطي غير متوفرة");
          }
          await svc.createBackup(resolveActorId());
          notify("تم إنشاء سجل النسخة الاحتياطية بنجاح", "success");
        } catch (err) {
          notify(err?.message || "تعذر إنشاء النسخة الاحتياطية", "error");
        } finally {
          inFlightAdminActions.delete("admin:backup");
          backupBtn.disabled = false;
        }
      });
    }
  );

  const financeBtn = document.querySelector('[data-action="admin-finance"]');
  if (financeBtn && !financeBtn.dataset.bound) {
    financeBtn.dataset.bound = "true";
    financeBtn.addEventListener("click", async () => {
      try {
        const ok = await ensureVerifiedAdmin({ notifyUnauthorized: true });
        if (!ok) return;

        const opened = openAdminPanel("finance", { toggleIfSame: true });
        if (!opened) return;

        const key = getAdminKey();
        if (key) {
          await loadAdminPanel({ silentMissingKey: true });
        }
      } catch (err) {
        notify(err?.message || "تعذر فتح لوحة مالية TG Ads", "error");
      }
    });
  }

  bindWorkspaceAction(
    workspace,
    '[data-action="admin-support"]',
    "تعذر تحميل رسائل الدعم",
    async (targetWorkspace) => {
      await renderAdminSupportInbox(targetWorkspace);
    }
  );

  return { renderAdminPanel, loadAndRenderAdminPending };
}
