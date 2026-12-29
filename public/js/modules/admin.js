// public/js/modules/admin.js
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
import { handleApiMaintenanceResponse } from "./maintenance.js";

const WITHDRAWAL_STAGE_OPTIONS = [
  "submitted",
  "under_review",
  "trc20_broadcast",
  "completed"
];

const CLOSED_WITHDRAWAL_STATES = new Set([
  "completed",
  "rejected",
  "cancelled",
  "canceled"
]);

let isFinanceEventsBound = false;
let isPendingListBound = false;
let activeAdminPanel = null; // 'workspace' | 'pending-channels' | 'finance' | null
let currentApiService = null;
let currentUserId = "";
let currentWalletRefresh = async () => {};
let serverVerifiedAdmin = false;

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

function translate(key, fallback = "", params = null) {
  try {
    if (typeof t === "function") {
      const val = params ? t(key, params) : t(key);
      if (typeof val === "string" && val.trim() !== "" && val !== key) {
        return val;
      }
    }
  } catch {
    // تجاهل خطأ الترجمة واستخدام القيمة الاحتياطية
  }
  if (typeof fallback === "string" && params && typeof params === "object") {
    return Object.entries(params).reduce(
      (acc, [k, v]) => acc.replace(new RegExp(`\\{${k}\\}`, "g"), String(v ?? "")),
      fallback
    );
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
  if (currentUserId) return currentUserId;
  try {
    const uidInput = document.getElementById("activeUserIdInput")?.value?.trim();
    if (uidInput) return uidInput;
    const saved =
      localStorage.getItem("tgads_uid")?.trim() ||
      localStorage.getItem("telega_ads_uid")?.trim();
    if (saved) return saved;
  } catch {
    // تجاهل أخطاء الوصول إلى DOM أو localStorage
  }
  return "";
}

function hasAdminPrivilegeHint(apiServiceOrCtx, ignoredIsOwnerArg, options = {}) {
  if (Boolean(getAdminKey())) return true;
  if (ignoredIsOwnerArg === true) return true;

  if (apiServiceOrCtx && typeof apiServiceOrCtx === "object") {
    if (apiServiceOrCtx.isAdmin === true || apiServiceOrCtx.isOwner === true) return true;
    if (String(apiServiceOrCtx.role || "").toLowerCase() === "admin") return true;
    if (apiServiceOrCtx.api && typeof apiServiceOrCtx.api === "object") {
      if (apiServiceOrCtx.api.isAdmin === true || apiServiceOrCtx.api.isOwner === true) return true;
      if (String(apiServiceOrCtx.api.adminKey || "").trim()) return true;
    }
  }

  if (options && typeof options === "object") {
    if (options.isAdmin === true || options.isOwner === true) return true;
    if (String(options.adminKey || "").trim()) return true;
  }

  return false;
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
    adminSection.classList.remove("owner-unlocked");
    adminSection.classList.add("hidden");
    adminSection.remove();
  }
  if (adminNavBtn) {
    adminNavBtn.classList.remove("owner-unlocked");
    adminNavBtn.classList.add("hidden");
    adminNavBtn.remove();
  }
}

function unlockAdminSurface() {
  serverVerifiedAdmin = true;
  const adminSection = document.getElementById("section-admin");
  const adminNavBtn = document.getElementById("nav-admin-btn");

  if (adminSection) {
    adminSection.classList.remove("hidden");
    adminSection.classList.add("owner-unlocked");
  }
  if (adminNavBtn) {
    adminNavBtn.classList.remove("hidden");
    adminNavBtn.classList.add("owner-unlocked");
  }
}

function buildAdminHeaders(actorId = "", adminKey = "") {
  const headers = {};
  if (actorId) headers["x-user-id"] = String(actorId);
  if (adminKey) headers["x-admin-key"] = String(adminKey);
  return headers;
}

async function fetchMaintenanceStatusForAdmin() {
  const actorId = resolveActorId();
  const adminKey = getAdminKey();
  const headers = buildAdminHeaders(actorId, adminKey);

  try {
    const res = await fetch("/api/admin/maintenance", {
      method: "GET",
      headers,
      credentials: "same-origin"
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 503 || data?.maintenance === true) {
      try {
        handleApiMaintenanceResponse?.({ status: res.status, data });
      } catch {
        // تجاهل خطأ شاشة الصيانة
      }
    }
    if (!res.ok) {
      throw new Error(
        data?.error ||
          translate("adminMaintenanceLoadFailed", "Failed to load maintenance status")
      );
    }
    return data;
  } catch (err) {
    try {
      handleApiMaintenanceResponse?.({ error: err });
    } catch {
      // تجاهل خطأ شاشة الصيانة
    }
    throw err;
  }
}

async function updateMaintenanceStatusForAdmin(payload) {
  const actorId = resolveActorId();
  const adminKey = getAdminKey();
  const headers = {
    "Content-Type": "application/json",
    ...buildAdminHeaders(actorId, adminKey)
  };

  try {
    const res = await fetch("/api/admin/maintenance", {
      method: "POST",
      headers,
      credentials: "same-origin",
      body: JSON.stringify(payload || {})
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 503 || data?.maintenance === true) {
      try {
        handleApiMaintenanceResponse?.({ status: res.status, data });
      } catch {
        // تجاهل خطأ شاشة الصيانة
      }
    }
    if (!res.ok) {
      throw new Error(
        data?.error ||
          translate("adminMaintenanceUpdateFailed", "Failed to update maintenance mode")
      );
    }
    return data;
  } catch (err) {
    try {
      handleApiMaintenanceResponse?.({ error: err });
    } catch {
      // تجاهل خطأ شاشة الصيانة
    }
    throw err;
  }
}

function ensureMaintenanceToggleControl() {
  if (!serverVerifiedAdmin) return null;

  let toggleBtn = document.getElementById("adminMaintenanceToggleBtn");
  if (toggleBtn) return toggleBtn;

  const adminSection = document.getElementById("section-admin");
  const financePanel = document.getElementById("admin-finance-panel");
  const workspace = document.getElementById("admin-dynamic-workspace");
  const loadBtn = document.getElementById("loadAdminDataBtn");

  let mountTarget =
    adminSection?.querySelector(".admin-controls, .admin-actions, .panel-header, .card-header-row") ||
    loadBtn?.parentElement ||
    financePanel?.parentElement ||
    workspace?.parentElement ||
    adminSection;

  if (!mountTarget) return null;

  let hostCard = document.getElementById("admin-maintenance-control-card");
  if (!hostCard) {
    hostCard = document.createElement("div");
    hostCard.id = "admin-maintenance-control-card";
    hostCard.className = "item-card mb-12";
    hostCard.style.cssText =
      "display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;padding:12px;";
    hostCard.innerHTML = `
      <div>
        <strong id="adminMaintenanceTitle">${escapeHtml(
          translate("adminMaintenanceTitle", "Maintenance Mode")
        )}</strong>
        <div id="adminMaintenanceStatusText" class="muted-label" style="font-size:0.82rem;">—</div>
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;">
        <button type="button" id="adminMaintenanceToggleBtn" class="btn btn-primary btn-sm" data-action="admin-maintenance-toggle">
          ${escapeHtml(translate("adminMaintenanceEnableBtn", "Enable Maintenance"))}
        </button>
        <button type="button" id="adminMaintenanceClearAutoBtn" class="btn btn-outline btn-sm hidden" data-action="admin-maintenance-clear-auto">
          ${escapeHtml(translate("adminMaintenanceClearAutoBtn", "Clear Auto Maintenance"))}
        </button>
      </div>
    `;

    if (loadBtn && loadBtn.parentElement === mountTarget) {
      mountTarget.insertAdjacentElement("afterend", hostCard);
    } else if (financePanel && financePanel.parentElement === mountTarget) {
      mountTarget.insertBefore(hostCard, financePanel);
    } else {
      mountTarget.prepend(hostCard);
    }
  }

  toggleBtn = document.getElementById("adminMaintenanceToggleBtn");
  return toggleBtn;
}

function renderMaintenanceControlState(statePayload) {
  const toggleBtn = ensureMaintenanceToggleControl();
  if (!toggleBtn) return;

  const statusEl = document.getElementById("adminMaintenanceStatusText");
  const clearAutoBtn = document.getElementById("adminMaintenanceClearAutoBtn");

  const state = statePayload?.maintenance || statePayload?.state || statePayload || {};
  const manualEnabled = Boolean(state?.manualEnabled ?? state?.manual ?? false);
  const autoEnabled = Boolean(state?.autoEnabled ?? state?.auto ?? false);
  const isEnabled = Boolean(state?.enabled ?? state?.active ?? (manualEnabled || autoEnabled));

  toggleBtn.dataset.maintenanceEnabled = isEnabled ? "true" : "false";
  toggleBtn.dataset.manualEnabled = manualEnabled ? "true" : "false";
  toggleBtn.dataset.autoEnabled = autoEnabled ? "true" : "false";

  toggleBtn.textContent = isEnabled
    ? translate("adminMaintenanceDisableBtn", "Disable Maintenance")
    : translate("adminMaintenanceEnableBtn", "Enable Maintenance");

  toggleBtn.classList.toggle("btn-danger", isEnabled);
  toggleBtn.classList.toggle("btn-primary", !isEnabled);

  if (clearAutoBtn) {
    clearAutoBtn.classList.toggle("hidden", !autoEnabled);
  }

  if (statusEl) {
    let statusLabel = translate("adminMaintenanceOffStatus", "Off");
    if (manualEnabled && autoEnabled) {
      statusLabel = translate("adminMaintenanceManualAndAutoStatus", "Active (Manual + Auto)");
    } else if (manualEnabled) {
      statusLabel = translate("adminMaintenanceManualStatus", "Active (Manual)");
    } else if (autoEnabled) {
      statusLabel = translate("adminMaintenanceAutoStatus", "Active (Automatic)");
    } else if (isEnabled) {
      statusLabel = translate("adminMaintenanceOnStatus", "Active");
    }
    statusEl.textContent = `${translate("adminMaintenanceStatusLabel", "Status")}: ${statusLabel}`;
  }
}

async function refreshMaintenanceControl({ silent = true } = {}) {
  if (!serverVerifiedAdmin) return null;
  ensureMaintenanceToggleControl();
  try {
    const data = await fetchMaintenanceStatusForAdmin();
    renderMaintenanceControlState(data);
    return data;
  } catch (err) {
    if (!silent) {
      notify(
        err?.message ||
          translate("adminMaintenanceLoadFailed", "Failed to load maintenance status"),
        "error"
      );
    }
    return null;
  }
}

async function verifyAdminAccessWithServer(actorId, adminKey = "") {
  try {
    const lang =
      (typeof getCurrentLanguage === "function" ? getCurrentLanguage() : "") ||
      document.documentElement.lang ||
      "ar";
    const params = new URLSearchParams({ lang });
    if (actorId) params.set("userId", String(actorId));

    const headers = buildAdminHeaders(actorId, adminKey);

    const data = await requestApi(`/admin/health?${params.toString()}`, {
      method: "GET",
      headers
    });

    return Boolean(data?.serverOnline === true || data?.ok === true);
  } catch {
    return false;
  }
}

async function ensureVerifiedAdmin({ notifyUnauthorized = false } = {}) {
  const actorId = resolveActorId();
  const adminKey = getAdminKey();
  const allowed = await verifyAdminAccessWithServer(actorId, adminKey);

  if (!allowed) {
    lockAdminSurface();
    if (notifyUnauthorized) {
      notify(
        translate("adminUnauthorizedAccess", "You are not authorized to access TG Ads admin panel"),
        "error"
      );
    }
    return false;
  }

  unlockAdminSurface();
  ensureMaintenanceToggleControl();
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

function renderWorkspaceHeader(titleText) {
  const closeAriaLabel = escapeHtml(translate("closeLabel", "Close"));
  return `
    <div class="panel-header mb-12">
      <h3 class="card-title">${escapeHtml(titleText)}</h3>
      <button type="button" class="close-btn admin-close-workspace-btn" aria-label="${closeAriaLabel}">✕</button>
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
  if (typeof updateWithdrawalStep === "function") {
    return updateWithdrawalStep(adminKey, id, payload);
  }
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
  if (typeof formatUsd === "function") {
    return formatUsd(amount);
  }
  const num = Number(amount || 0);
  return `$${Number.isFinite(num) ? num.toFixed(2) : "0.00"}`;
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

function renderPlatformRevenueSummary(platformRevenue) {
  const financePanel = document.getElementById("admin-finance-panel");
  if (!financePanel || !platformRevenue || typeof platformRevenue !== "object") return;

  const grossVal = formatMoney(platformRevenue.grossAmount ?? 0);
  const feeVal = formatMoney(platformRevenue.platformFee ?? 0);
  const netVal = formatMoney(platformRevenue.netAmount ?? 0);

  let box = document.getElementById("adminPlatformRevenueSummary");
  if (!box) {
    box = document.createElement("div");
    box.id = "adminPlatformRevenueSummary";
    box.className = "glass-panel mb-12";
    box.style.cssText =
      "display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;padding:12px;border-radius:12px;";
    financePanel.prepend(box);
  }

  box.innerHTML = `
    <div>
      <small style="color:var(--text-muted)">${escapeHtml(
        translate("adminGrossEarningsLabel", "Gross Earnings")
      )}</small>
      <div style="font-weight:700;margin-top:4px;">${escapeHtml(grossVal)}</div>
    </div>
    <div>
      <small style="color:var(--text-muted)">${escapeHtml(
        translate("adminPlatformFeeLabel", "Platform Fee")
      )}</small>
      <div style="font-weight:700;margin-top:4px;">${escapeHtml(feeVal)}</div>
    </div>
    <div>
      <small style="color:var(--text-muted)">${escapeHtml(
        translate("adminNetEarningsLabel", "Net Earnings")
      )}</small>
      <div style="font-weight:700;margin-top:4px;">${escapeHtml(netVal)}</div>
    </div>
  `;
}

function renderPendingChannelsListElement(listEl, channels) {
  if (!listEl) return;
  const pending = Array.isArray(channels) ? channels : [];

  if (!pending.length) {
    listEl.innerHTML = `<div class="muted-label">—</div>`;
    return;
  }

  const subscribersLabel = escapeHtml(translate("adminSubscribersLabel", "Subscribers"));
  const ownerLabel = escapeHtml(translate("adminOwnerLabel", "Owner"));
  const approveText = escapeHtml(translate("adminApproveBtn", "Approve"));
  const rejectText = escapeHtml(translate("adminRejectBtn", "Reject"));

  listEl.innerHTML = pending
    .map(
      (ch) => `
      <div class="list-item">
        <div class="item-top">
          <div>
            <strong>${escapeHtml(ch.title || ch.username || ch.chatId || "")}</strong>
            <div class="muted-label" style="font-size:0.8rem;">
              ${subscribersLabel}: <strong>${Number(ch.subscribers || 0)}</strong> |
              ${ownerLabel}: <strong>${escapeHtml(ch.ownerTelegramId || ch.ownerId || "")}</strong>
            </div>
          </div>
          <div style="display:flex;gap:6px;">
            <button type="button" class="btn btn-success btn-sm btn-admin-approve" data-id="${escapeHtml(ch.id)}">${approveText}</button>
            <button type="button" class="btn btn-danger btn-sm btn-admin-reject" data-id="${escapeHtml(ch.id)}">${rejectText}</button>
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
    const fallbackErr = translate("error_generic", "Error");
    listEl.innerHTML = `<div class="muted-label">${escapeHtml(err?.message || fallbackErr)}</div>`;
    return [];
  }
}

export async function loadAdminPanel({ silentMissingKey = false } = {}) {
  try {
    const authorized = await ensureVerifiedAdmin({ notifyUnauthorized: !silentMissingKey });
    if (!authorized) return null;

    await refreshMaintenanceControl({ silent: true });

    const adminKey = getAdminKey();
    if (!adminKey) {
      if (!silentMissingKey) {
        notify(
          translate("adminKeyRequired", "Please enter the TG Ads admin key first"),
          "error"
        );
      }
      return null;
    }

    const data = await callFetchAdminOverview(adminKey);
    renderPlatformRevenueSummary(data?.platformRevenue);
    renderAdminDeposits(data?.deposits || []);
    renderAdminWithdrawals(data?.withdrawals || []);
    return data;
  } catch (err) {
    notify(
      err?.message || translate("adminOverviewLoadFailed", "Failed to load TG Ads admin data"),
      "error"
    );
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
      translate("noPendingDeposits", "No pending deposit requests")
    )}</p>`;
    return;
  }

  const approveAndCreditText = escapeHtml(
    translate("adminApproveDepositBtn", "Approve & Credit Balance")
  );
  const rejectText = escapeHtml(translate("adminRejectBtn", "Reject"));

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
            <button type="button" class="btn btn-primary btn-sm dep-approve-btn" data-id="${safeId}">${approveAndCreditText}</button>
            <button type="button" class="btn btn-outline btn-sm dep-reject-btn" data-id="${safeId}">${rejectText}</button>
          </div>
        </div>
      `;
    })
    .join("");
}

function isClosedWithdrawal(withdrawal) {
  const status = String(withdrawal?.status || "").trim().toLowerCase();
  const step = String(withdrawal?.step || "").trim().toLowerCase();
  return CLOSED_WITHDRAWAL_STATES.has(status) || CLOSED_WITHDRAWAL_STATES.has(step);
}

function renderAdminWithdrawals(withdrawals) {
  const container = document.getElementById("adminWithdrawalsList");
  if (!container) return;

  const list = Array.isArray(withdrawals) ? withdrawals : [];
  const filtered = list.filter((w) => {
    if (!w) return false;
    const status = String(w.status || "").trim().toLowerCase();
    const step = String(w.step || "").trim().toLowerCase();
    return (
      !CLOSED_WITHDRAWAL_STATES.has(status) &&
      !CLOSED_WITHDRAWAL_STATES.has(step) &&
      !isClosedWithdrawal(w)
    );
  });

  if (!filtered.length) {
    container.innerHTML = `<p class="muted-note">${escapeHtml(
      translate("noWithdrawalsFound", "No withdrawal requests")
    )}</p>`;
    return;
  }

  const netLabel = escapeHtml(translate("netReceiveLabel", "Net:"));
  const txHashPlaceholder = escapeHtml(
    translate("adminTxHashPlaceholder", "TX Hash (optional)")
  );
  const updateStepText = escapeHtml(
    translate("adminUpdateStepBtn", "Update Stage")
  );
  const rejectAndRefundText = escapeHtml(
    translate("adminRejectAndRefundBtn", "Reject & Refund")
  );

  container.innerHTML = filtered
    .map((w) => {
      const safeId = escapeHtml(w.id);
      const safeUserId = escapeHtml(w.userId);
      const safeAddress = escapeHtml(w.trc20Address);
      const safeTxHash = escapeHtml(w.txHash || "");
      const rawStep = String(w.step || "").trim();
      const rawStatus = String(w.status || "").trim();
      const badgeStage = rawStep || rawStatus;
      const safeBadgeClass = escapeHtml(badgeStage.toLowerCase());
      const safeBadgeLabel = escapeHtml(badgeStage);
      const selectedStage = badgeStage;

      const optionsHtml = WITHDRAWAL_STAGE_OPTIONS
        .map(
          (stepName) =>
            `<option value="${escapeHtml(stepName)}" ${
              selectedStage === stepName ? "selected" : ""
            }>${escapeHtml(stepName)}</option>`
        )
        .join("");

      return `
        <div class="admin-item" data-wd-id="${safeId}">
          <div class="card-header-row">
            <strong>${escapeHtml(formatMoney(w.amountUsd))} (${netLabel} ${escapeHtml(
              formatMoney(w.netAmountUsd)
            )})</strong>
            <span class="badge ${safeBadgeClass}">${safeBadgeLabel}</span>
          </div>
          <div class="tx-sub">UID: <code>${safeUserId}</code> • TRC20: <code>${safeAddress}</code></div>
          <div class="admin-actions">
            <select class="wd-step-select" data-id="${safeId}">
              ${optionsHtml}
            </select>
            <input type="text" class="input-sm wd-txhash-input" data-id="${safeId}" placeholder="${txHashPlaceholder}" value="${safeTxHash}" />
            <button type="button" class="btn btn-primary btn-sm wd-update-btn" data-id="${safeId}">${updateStepText}</button>
            <button type="button" class="btn btn-outline btn-sm wd-reject-btn" data-id="${safeId}">${rejectAndRefundText}</button>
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

    const pendingTitle = translate("adminPendingChannelsTitle", "Channels Awaiting Approval");
    const svc = resolveService();
    if (typeof svc?.getPendingAdminChannels !== "function" && typeof fetchPendingAdminChannels !== "function") {
      container.innerHTML = `
        <div class="item-card">
          ${renderWorkspaceHeader(pendingTitle)}
          <p class="hint-text">${escapeHtml(
            translate("adminPendingServiceUnavailable", "Pending channels service is currently unavailable in TG Ads.")
          )}</p>
        </div>
      `;
      return;
    }

    container.innerHTML = `
      <div class="item-card">
        ${renderWorkspaceHeader(pendingTitle)}
        <p class="hint-text">${escapeHtml(
          translate("adminLoadingPendingChannels", "Loading pending channels...")
        )}</p>
      </div>
    `;

    const res = await callFetchPendingAdminChannels(actorId);
    const pendingList = Array.isArray(res?.channels) ? res.channels : [];
    renderPendingChannelsListElement(document.getElementById("admin-pending-list"), pendingList);

    const subscribersLabel = escapeHtml(translate("adminSubscribersLabel", "Subscribers"));
    const priceLabel = escapeHtml(translate("adminPriceLabel", "Price"));
    const approveText = escapeHtml(translate("adminApproveBtn", "Approve"));
    const rejectText = escapeHtml(translate("adminRejectBtn", "Reject"));

    const pendingHtml = pendingList.length
      ? pendingList
          .map(
            (ch) => `
            <div class="item-card">
              <strong>${escapeHtml(ch.title)}</strong>
              <p class="hint-text">${subscribersLabel}: ${escapeHtml(ch.subscribers ?? 0)} | ${priceLabel}: $${escapeHtml(ch.cpmPrice ?? 0)}</p>
              <div class="row-gap mt-8">
                <button class="primary-btn btn-admin-decide" data-id="${escapeHtml(ch.id)}" data-decision="approve" type="button">${approveText}</button>
                <button class="ghost-btn btn-admin-decide" data-id="${escapeHtml(ch.id)}" data-decision="reject" type="button">${rejectText}</button>
              </div>
            </div>
          `
          )
          .join("")
      : `<p class="hint-text">${escapeHtml(
          translate("adminNoPendingChannels", "No channels awaiting approval in TG Ads right now.")
        )}</p>`;

    const under1kTitle = translate(
      "adminUnder1kPendingTitle",
      "Channels Under 1,000 Subscribers (Awaiting Decision)"
    );

    container.innerHTML = `
      <div class="item-card">
        ${renderWorkspaceHeader(under1kTitle)}
        <div class="cards-stack mt-8">${pendingHtml}</div>
      </div>
    `;

    container.querySelectorAll(".btn-admin-decide").forEach((btn) => {
      if (btn.dataset.bound) return;
      btn.dataset.bound = "true";
      btn.addEventListener("click", async () => {
        try {
          const ok = await ensureVerifiedAdmin({ notifyUnauthorized: true });
          if (!ok) return;

          const id = btn.getAttribute("data-id");
          const decision = btn.getAttribute("data-decision");
          await callDecidePendingChannel(id, actorId, decision);
          notify(
            decision === "approve"
              ? translate("adminChannelApprovedFreeAd", "Channel approved and free TG Ads post published")
              : translate("adminChannelRejectedToast", "Channel rejected"),
            "success"
          );
          await renderAdminPanel();
        } catch (err) {
          notify(
            err?.message || translate("adminDecisionFailed", "Failed to execute decision"),
            "error"
          );
        }
      });
    });
  } catch (err) {
    const container = document.getElementById("admin-container");
    if (container && serverVerifiedAdmin) {
      const errMsg = escapeHtml(
        err?.message || translate("adminOverviewLoadFailed", "Failed to load TG Ads admin data")
      );
      container.innerHTML = `
        <div class="item-card">
          ${renderWorkspaceHeader(translate("adminPendingChannelsTitle", "Channels Awaiting Approval"))}
          <p class="hint-text">${errMsg}</p>
        </div>
      `;
    }
    notify(
      err?.message || translate("adminOverviewLoadFailed", "Failed to load TG Ads admin data"),
      "error"
    );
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

    const decision = approveBtn ? "approve" : "reject";
    try {
      const ok = await ensureVerifiedAdmin({ notifyUnauthorized: true });
      if (!ok) return;

      await callDecidePendingChannel(targetBtn.dataset.id, actorId, decision);
      await loadAndRenderAdminPending(actorId);
      showToast(
        decision === "approve"
          ? translate("adminChannelApprovedToast", "Channel approved in TG Ads")
          : translate("adminChannelRejectedToast", "Channel rejected")
      );
    } catch (err) {
      showToast(
        err?.message || translate("adminDecisionFailed", "Failed to execute decision")
      );
    }
  });
}

async function runAdminFinanceAction({
  actionFn,
  successMessage,
  errorMessage,
  refreshWallet = false
}) {
  try {
    await actionFn();
    notify(successMessage, "success");
    await loadAdminPanel({ silentMissingKey: true });
    if (refreshWallet) {
      try {
        await currentWalletRefresh();
      } catch {
        // تجاهل فشل تحديث المحفظة حتى لا يمنع بقاء حالة لوحة الإدارة
      }
    }
  } catch (err) {
    notify(err?.message || errorMessage, "error");
  }
}

export function bindAdminEvents(onWalletRefresh) {
  if (typeof onWalletRefresh === "function") {
    currentWalletRefresh = onWalletRefresh;
  }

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
      try {
        const res = await loadAdminPanel({ silentMissingKey: false });
        if (res) {
          notify(
            translate("adminReviewDataLoaded", "Review requests loaded successfully"),
            "success"
          );
        }
      } catch (err) {
        notify(
          err?.message || translate("adminDataLoadError", "An error occurred while loading data"),
          "error"
        );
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

    const maintenanceToggleBtn = target.closest(
      '#adminMaintenanceToggleBtn, [data-action="admin-maintenance-toggle"]'
    );
    if (maintenanceToggleBtn) {
      if (maintenanceToggleBtn.hasAttribute("disabled") || maintenanceToggleBtn.disabled) return;
      const authorized = await ensureVerifiedAdmin({ notifyUnauthorized: true });
      if (!authorized) return;

      const currentlyEnabled = maintenanceToggleBtn.dataset.maintenanceEnabled === "true";
      const nextEnabled = !currentlyEnabled;
      maintenanceToggleBtn.disabled = true;
      try {
        const res = await updateMaintenanceStatusForAdmin({
          enabled: nextEnabled,
          manualEnabled: nextEnabled,
          clearAuto: !nextEnabled
        });
        renderMaintenanceControlState(res);
        notify(
          nextEnabled
            ? translate("adminMaintenanceEnabledSuccess", "Maintenance mode enabled")
            : translate("adminMaintenanceDisabledSuccess", "Maintenance mode disabled"),
          "success"
        );
      } catch (err) {
        notify(
          err?.message ||
            translate("adminMaintenanceUpdateFailed", "Failed to update maintenance mode"),
          "error"
        );
      } finally {
        maintenanceToggleBtn.disabled = false;
      }
      return;
    }

    const clearAutoBtn = target.closest(
      '#adminMaintenanceClearAutoBtn, [data-action="admin-maintenance-clear-auto"]'
    );
    if (clearAutoBtn) {
      if (clearAutoBtn.hasAttribute("disabled") || clearAutoBtn.disabled) return;
      const authorized = await ensureVerifiedAdmin({ notifyUnauthorized: true });
      if (!authorized) return;

      clearAutoBtn.disabled = true;
      try {
        const res = await updateMaintenanceStatusForAdmin({
          clearAuto: true,
          autoEnabled: false
        });
        renderMaintenanceControlState(res);
        notify(
          translate("adminMaintenanceAutoClearedSuccess", "Automatic maintenance cleared"),
          "success"
        );
      } catch (err) {
        notify(
          err?.message ||
            translate("adminMaintenanceUpdateFailed", "Failed to update maintenance mode"),
          "error"
        );
      } finally {
        clearAutoBtn.disabled = false;
      }
      return;
    }

    const approveBtn = target.closest(".dep-approve-btn");
    const rejectDepBtn = target.closest(".dep-reject-btn");
    const updateWdBtn = target.closest(".wd-update-btn");
    const rejectWdBtn = target.closest(".wd-reject-btn");

    if (!approveBtn && !rejectDepBtn && !updateWdBtn && !rejectWdBtn) return;

    const actionEl = approveBtn || rejectDepBtn || updateWdBtn || rejectWdBtn;
    if (actionEl.hasAttribute("disabled") || actionEl.disabled) return;

    const authorized = await ensureVerifiedAdmin({ notifyUnauthorized: true });
    if (!authorized) return;

    const adminKey = getAdminKey();
    if (!adminKey) {
      notify(
        translate("adminKeyRequired", "Please enter the TG Ads admin key first"),
        "error"
      );
      return;
    }

    if (approveBtn) {
      const id = approveBtn.getAttribute("data-id");
      actionEl.disabled = true;
      try {
        await runAdminFinanceAction({
          actionFn: () =>
            callReviewDeposit(
              adminKey,
              id,
              "approve",
              translate("adminDepositVerifiedNote", "Transfer verified")
            ),
          successMessage: translate(
            "adminDepositApprovedSuccess",
            "Deposit approved and balance credited"
          ),
          errorMessage: translate("adminDepositApproveFailed", "Failed to approve deposit"),
          refreshWallet: true
        });
      } finally {
        actionEl.disabled = false;
      }
      return;
    }

    if (rejectDepBtn) {
      const id = rejectDepBtn.getAttribute("data-id");
      actionEl.disabled = true;
      try {
        await runAdminFinanceAction({
          actionFn: () =>
            callReviewDeposit(
              adminKey,
              id,
              "reject",
              translate("adminDepositRejectNote", "Could not verify transaction")
            ),
          successMessage: translate("adminDepositRejectedSuccess", "Deposit request rejected"),
          errorMessage: translate("adminDepositRejectFailed", "Failed to reject deposit"),
          refreshWallet: false
        });
      } finally {
        actionEl.disabled = false;
      }
      return;
    }

    if (updateWdBtn) {
      const id = updateWdBtn.getAttribute("data-id") || "";
      const cardEl = updateWdBtn.closest(".admin-item");
      const selectEl = cardEl ? cardEl.querySelector(".wd-step-select") : null;
      const step = String(selectEl?.value || "").trim();

      if (!step || !WITHDRAWAL_STAGE_OPTIONS.includes(step)) {
        notify(
          translate("adminInvalidWithdrawStage", "Please select a valid withdrawal stage"),
          "error"
        );
        return;
      }

      if (step === "submitted") {
        notify(
          translate(
            "adminSelectNonSubmittedStage",
            "Please change the stage from submitted to under_review, trc20_broadcast, or completed before sending"
          ),
          "warning"
        );
        return;
      }

      const hashEl = cardEl ? cardEl.querySelector(".wd-txhash-input") : null;
      const txHash = hashEl ? hashEl.value.trim() : "";

      console.log("[TG Ads Admin] updateWithdrawalStep payload:", { id, step, txHash });

      actionEl.disabled = true;
      try {
        await runAdminFinanceAction({
          actionFn: () =>
            callUpdateWithdrawalStep(adminKey, id, {
              step,
              txHash
            }),
          successMessage: translate(
            "adminWithdrawStepUpdated",
            "Withdrawal stage updated successfully"
          ),
          errorMessage: translate(
            "adminWithdrawStepUpdateFailed",
            "Failed to update withdrawal stage"
          ),
          refreshWallet: true
        });
      } finally {
        actionEl.disabled = false;
      }
      return;
    }

    if (rejectWdBtn) {
      const id = rejectWdBtn.getAttribute("data-id");
      actionEl.disabled = true;
      try {
        await runAdminFinanceAction({
          actionFn: () =>
            callUpdateWithdrawalStep(adminKey, id, {
              reject: true,
              adminNote: translate(
                "adminWithdrawRejectNote",
                "Withdrawal rejected and balance refunded"
              )
            }),
          successMessage: translate(
            "adminWithdrawRejectedRefunded",
            "Withdrawal rejected and amount returned to available earnings"
          ),
          errorMessage: translate("adminWithdrawRejectFailed", "Failed to reject withdrawal"),
          refreshWallet: true
        });
      } finally {
        actionEl.disabled = false;
      }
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
      if (!ok || !workspace) return;

      const opened = openAdminPanel("workspace", { toggleIfSame: true });
      if (!opened) return;

      await handler(workspace);
    } catch (err) {
      notify(err?.message || errorFallback, "error");
    }
  });
}

async function renderAdminSupportInbox(targetWorkspace) {
  const supportTitle = translate("adminSupportInboxTitle", "Support Inbox - TG Ads");
  targetWorkspace.innerHTML = `
    ${renderWorkspaceHeader(supportTitle)}
    <p class="hint-text">${escapeHtml(
      translate("adminLoadingSupportMessages", "Loading user messages...")
    )}</p>
  `;

  const ticketsPayload = await callFetchAdminSupportTickets();
  const tickets = normalizeSupportTicketsList(ticketsPayload);

  if (!tickets.length) {
    targetWorkspace.innerHTML = `
      ${renderWorkspaceHeader(supportTitle)}
      <p class="hint-text">${escapeHtml(
        translate("adminNoSupportMessages", "No incoming support messages from users right now.")
      )}</p>
    `;
    return;
  }

  const currentReplyHeading = escapeHtml(translate("adminCurrentReplyLabel", "Current Reply:"));
  const replyPlaceholder = escapeHtml(
    translate("adminReplyPlaceholder", "Write TG Ads admin reply here...")
  );
  const sendReplyBtnText = escapeHtml(translate("adminSendReplyBtn", "Send Reply"));
  const defaultStatusText = escapeHtml(translate("statusPending", "Pending"));
  const repliedStatusText = escapeHtml(translate("statusReplied", "Replied"));

  const ticketsHtml = tickets
    .map((ticket, index) => {
      const ticketId = String(ticket?.id ?? ticket?.ticketId ?? index);
      const safeIdAttr = escapeHtml(ticketId);
      const defaultUserLabel = translate("adminDefaultUserLabel", `User #${index + 1}`, {
        num: index + 1
      });
      const userLabel = escapeHtml(
        ticket?.userName ||
          ticket?.username ||
          ticket?.userId ||
          ticket?.telegramId ||
          defaultUserLabel
      );
      const messageText = escapeHtml(ticket?.message || ticket?.text || ticket?.content || "");
      const dateText = escapeHtml(
        formatTimestamp(ticket?.createdAt || ticket?.date || ticket?.updatedAt)
      );
      const currentReply = ticket?.reply || ticket?.adminReply || ticket?.response || "";
      const statusLabel = escapeHtml(
        ticket?.status || (currentReply ? repliedStatusText : defaultStatusText)
      );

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
                  <strong style="font-size:0.82rem;color:var(--accent-secondary);">${currentReplyHeading}</strong>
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
              placeholder="${replyPlaceholder}"
            >${escapeHtml(currentReply)}</textarea>
            <button
              type="button"
              class="primary-btn btn-sm mt-8 admin-support-reply-btn"
              data-ticket-id="${safeIdAttr}"
            >${sendReplyBtnText}</button>
          </div>
        </div>
      `;
    })
    .join("");

  targetWorkspace.innerHTML = `
    ${renderWorkspaceHeader(supportTitle)}
    <div class="cards-stack">${ticketsHtml}</div>
  `;

  targetWorkspace.querySelectorAll(".admin-support-reply-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        const ok = await ensureVerifiedAdmin({ notifyUnauthorized: true });
        if (!ok) return;

        const ticketId = btn.getAttribute("data-ticket-id") || "";
        const escapedId = escapeAttrSelector(ticketId);
        const inputEl = targetWorkspace.querySelector(
          `.admin-support-reply-input[data-ticket-id="${escapedId}"]`
        );
        const replyText = inputEl ? inputEl.value.trim() : "";
        if (!replyText) {
          notify(translate("adminEnterReplyFirst", "Please write a reply first"), "warning");
          return;
        }

        btn.disabled = true;
        await callReplySupportTicket(ticketId, replyText);
        notify(translate("adminReplySentSuccess", "Reply sent successfully"), "success");
        await renderAdminSupportInbox(targetWorkspace);
      } catch (err) {
        notify(
          err?.message || translate("adminReplySendFailed", "Failed to send reply"),
          "error"
        );
      } finally {
        btn.disabled = false;
      }
    });
  });
}

export async function initAdminModule(apiServiceOrCtx, _ignoredIsOwnerArg, options = {}) {
  const isContextObj =
    apiServiceOrCtx &&
    typeof apiServiceOrCtx === "object" &&
    "api" in apiServiceOrCtx &&
    !("fetchAdminOverview" in apiServiceOrCtx);

  const apiService = isContextObj ? apiServiceOrCtx.api : apiServiceOrCtx;
  currentUserId =
    isContextObj && apiServiceOrCtx.userId ? String(apiServiceOrCtx.userId) : resolveActorId();

  currentApiService = apiService || null;
  if (typeof options.onWalletRefresh === "function") {
    currentWalletRefresh = options.onWalletRefresh;
  }

  closeAdminPanels();

  if (!hasAdminPrivilegeHint(apiServiceOrCtx, _ignoredIsOwnerArg, options)) {
    lockAdminSurface();
    return { renderAdminPanel, loadAndRenderAdminPending };
  }

  const isAuthorized = await verifyAdminAccessWithServer(currentUserId, getAdminKey());
  if (!isAuthorized) {
    lockAdminSurface();
    return { renderAdminPanel, loadAndRenderAdminPending };
  }

  unlockAdminSurface();
  ensureMaintenanceToggleControl();
  bindPendingChannelsList();
  bindAdminEvents(currentWalletRefresh);
  void refreshMaintenanceControl({ silent: true });

  const workspace = document.getElementById("admin-dynamic-workspace");

  const adminNavTrigger = document.querySelector('[data-target="section-admin"]');
  if (adminNavTrigger && !adminNavTrigger.dataset.bound) {
    adminNavTrigger.dataset.bound = "true";
    adminNavTrigger.addEventListener("click", async () => {
      const ok = await ensureVerifiedAdmin({ notifyUnauthorized: false });
      if (!ok) return;
      closeAdminPanels();
      void refreshMaintenanceControl({ silent: true });
    });
  }

  bindWorkspaceAction(
    workspace,
    '[data-action="admin-stats"]',
    translate("adminStatsLoadFailed", "Failed to load statistics"),
    async (targetWorkspace) => {
      const statsTitle = translate("adminLiveStatsTitle", "TG Ads Live Statistics");
      targetWorkspace.innerHTML = `${renderWorkspaceHeader(statsTitle)}<p>${escapeHtml(
        translate("adminLoadingTelemetry", "Loading live telemetry...")
      )}</p>`;
      try {
        const svc = resolveService();
        if (typeof svc?.getAdminStats !== "function") {
          throw new Error(
            translate("adminStatsFnUnavailable", "Statistics function is unavailable")
          );
        }
        const data = await svc.getAdminStats();
        const usersLabel = escapeHtml(translate("adminStatUsers", "Users"));
        const channelsLabel = escapeHtml(translate("adminStatChannels", "Channels"));
        const activeAdsLabel = escapeHtml(translate("adminStatActiveAds", "Active Ads"));
        const volumeLabel = escapeHtml(translate("adminStatVolume", "Volume"));
        const grossLabel = escapeHtml(translate("adminGrossEarningsLabel", "Gross Earnings"));
        const feeLabel = escapeHtml(translate("adminPlatformFeeLabel", "Platform Fee"));
        const netLabel = escapeHtml(translate("adminNetEarningsLabel", "Net Earnings"));

        const grossAmount = data?.platformRevenue?.grossAmount ?? data?.totalGrossEarnings ?? 0;
        const platformFee = data?.platformRevenue?.platformFee ?? data?.totalPlatformFee ?? 0;
        const netAmount = data?.platformRevenue?.netAmount ?? data?.totalNetEarnings ?? 0;

        targetWorkspace.innerHTML = `
          ${renderWorkspaceHeader(statsTitle)}
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
            <div class="glass-panel" style="padding:12px;border-radius:12px;">
              <small style="color:var(--text-muted)">${usersLabel}</small>
              <h3>${escapeHtml(data?.totalUsers ?? 0)}</h3>
            </div>
            <div class="glass-panel" style="padding:12px;border-radius:12px;">
              <small style="color:var(--text-muted)">${channelsLabel}</small>
              <h3>${escapeHtml(data?.totalChannels ?? 0)}</h3>
            </div>
            <div class="glass-panel" style="padding:12px;border-radius:12px;">
              <small style="color:var(--text-muted)">${activeAdsLabel}</small>
              <h3>${escapeHtml(data?.activeCampaigns ?? 0)}</h3>
            </div>
            <div class="glass-panel" style="padding:12px;border-radius:12px;">
              <small style="color:var(--text-muted)">${volumeLabel}</small>
              <h3>$${escapeHtml(data?.totalVolume ?? 0)}</h3>
            </div>
            <div class="glass-panel" style="padding:12px;border-radius:12px;">
              <small style="color:var(--text-muted)">${grossLabel}</small>
              <h3>${escapeHtml(formatMoney(grossAmount))}</h3>
            </div>
            <div class="glass-panel" style="padding:12px;border-radius:12px;">
              <small style="color:var(--text-muted)">${feeLabel}</small>
              <h3>${escapeHtml(formatMoney(platformFee))}</h3>
            </div>
            <div class="glass-panel" style="padding:12px;border-radius:12px;grid-column:1 / -1;">
              <small style="color:var(--text-muted)">${netLabel}</small>
              <h3>${escapeHtml(formatMoney(netAmount))}</h3>
            </div>
          </div>
        `;
      } catch (err) {
        if (serverVerifiedAdmin) {
          const errText = escapeHtml(
            err?.message || translate("adminStatsLoadFailed", "Failed to load statistics")
          );
          targetWorkspace.innerHTML = `${renderWorkspaceHeader(statsTitle)}<p>${errText}</p>`;
        }
        throw err;
      }
    }
  );

  bindWorkspaceAction(
    workspace,
    '[data-action="admin-broadcast"]',
    translate("adminBroadcastOpenFailed", "Failed to open broadcast window"),
    async (targetWorkspace) => {
      const broadcastTitle = translate("adminBroadcastTitle", "Send Broadcast - TG Ads");
      const broadcastPlaceholder = escapeHtml(
        translate("adminBroadcastPlaceholder", "Broadcast message to all TG Ads users...")
      );
      const sendBroadcastLabel = escapeHtml(
        translate("adminSendBroadcastBtn", "Send Broadcast Now")
      );

      targetWorkspace.innerHTML = `
        ${renderWorkspaceHeader(broadcastTitle)}
        <textarea id="broadcast-msg-input" class="modern-input" rows="3" placeholder="${broadcastPlaceholder}"></textarea>
        <button type="button" id="send-broadcast-btn" class="primary-btn full-width mt-8">${sendBroadcastLabel}</button>
      `;

      document.getElementById("send-broadcast-btn")?.addEventListener("click", async () => {
        try {
          const allowed = await ensureVerifiedAdmin({ notifyUnauthorized: true });
          if (!allowed) return;

          const msg = document.getElementById("broadcast-msg-input")?.value.trim();
          if (!msg) return;

          const svc = resolveService();
          if (typeof svc?.sendAdminBroadcast !== "function") {
            throw new Error(
              translate("adminBroadcastFnUnavailable", "Broadcast function is unavailable")
            );
          }
          await svc.sendAdminBroadcast(msg);
          notify(translate("adminBroadcastDispatched", "Broadcast dispatched!"), "success");
          closeAdminPanels();
        } catch (err) {
          notify(
            err?.message || translate("adminBroadcastSendFailed", "Failed to send broadcast"),
            "error"
          );
        }
      });
    }
  );

  bindWorkspaceAction(
    workspace,
    '[data-action="admin-security"]',
    translate("adminSecurityLoadFailed", "Failed to load security log"),
    async (targetWorkspace) => {
      const securityTitle = translate("adminSecurityTitle", "Security & Protection Log - TG Ads");
      const antiBotLine = escapeHtml(
        translate("adminAntiBotShieldActive", "🛡️ Anti-Bot Shield: ACTIVE")
      );
      const hmacLine = escapeHtml(
        translate(
          "adminHmacVerificationEnforced",
          "🔒 Telegram HMAC Signature Verification: ENFORCED"
        )
      );

      targetWorkspace.innerHTML = `
        ${renderWorkspaceHeader(securityTitle)}
        <div style="font-size:0.88rem;color:var(--accent-secondary);">
          ${antiBotLine}<br/>
          ${hmacLine}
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
        notify(
          err?.message || translate("adminPendingChannelsFailed", "Failed to display pending channels"),
          "error"
        );
      }
    });
  }

  bindWorkspaceAction(
    workspace,
    '[data-action="admin-health"]',
    translate("adminHealthCheckFailed", "Failed to check status"),
    async (targetWorkspace) => {
      const healthTitle = translate("adminHealthTitle", "TG Ads Server & Bot Health");
      targetWorkspace.innerHTML = `${renderWorkspaceHeader(healthTitle)}<p>${escapeHtml(
        translate("adminCheckingStatus", "Checking status...")
      )}</p>`;
      try {
        const svc = resolveService();
        if (typeof svc?.getAdminHealth !== "function") {
          throw new Error(
            translate("adminHealthFnUnavailable", "Health check function is unavailable")
          );
        }
        const health = await svc.getAdminHealth(resolveActorId());
        const serverLabel = escapeHtml(translate("adminServerLabel", "Server"));
        const botLabel = escapeHtml(translate("adminBotLabel", "Bot"));
        const onlineText = escapeHtml(translate("statusOnline", "Online"));
        const offlineText = escapeHtml(translate("statusOffline", "Offline"));

        targetWorkspace.innerHTML = `
          ${renderWorkspaceHeader(healthTitle)}
          <div style="font-size:0.88rem;">
            ${serverLabel}: <strong>${health?.serverOnline ? onlineText : offlineText}</strong><br/>
            ${botLabel} (@${escapeHtml(health?.botUsername || "")}): <strong>${
              health?.botOnline ? onlineText : offlineText
            }</strong>
          </div>
        `;
      } catch (err) {
        if (serverVerifiedAdmin) {
          const errText = escapeHtml(
            err?.message || translate("adminHealthCheckFailed", "Failed to check status")
          );
          targetWorkspace.innerHTML = `${renderWorkspaceHeader(healthTitle)}<p>${errText}</p>`;
        }
        throw err;
      }
    }
  );

  bindWorkspaceAction(
    workspace,
    '[data-action="admin-backup"]',
    translate("adminBackupOpenFailed", "Failed to open backup tool"),
    async (targetWorkspace) => {
      const backupTitle = translate("adminBackupTitle", "TG Ads Database Backup");
      const backupHint = escapeHtml(
        translate(
          "adminBackupHint",
          "Click to create an instant backup of the database."
        )
      );
      const runBackupLabel = escapeHtml(
        translate("adminRunBackupBtn", "💾 Create Backup Now")
      );

      targetWorkspace.innerHTML = `
        ${renderWorkspaceHeader(backupTitle)}
        <p class="hint-text">${backupHint}</p>
        <button type="button" id="run-admin-backup-btn" class="primary-btn full-width mt-8">${runBackupLabel}</button>
      `;

      document.getElementById("run-admin-backup-btn")?.addEventListener("click", async () => {
        try {
          const allowed = await ensureVerifiedAdmin({ notifyUnauthorized: true });
          if (!allowed) return;

          const svc = resolveService();
          if (typeof svc?.createBackup !== "function") {
            throw new Error(
              translate("adminBackupFnUnavailable", "Backup function is unavailable")
            );
          }
          await svc.createBackup(resolveActorId());
          notify(
            translate("adminBackupCreatedSuccess", "Backup record created successfully"),
            "success"
          );
        } catch (err) {
          notify(
            err?.message || translate("adminBackupCreateFailed", "Failed to create backup"),
            "error"
          );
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

        await refreshMaintenanceControl({ silent: true });

        const key = getAdminKey();
        if (key) {
          await loadAdminPanel({ silentMissingKey: true });
        }
      } catch (err) {
        notify(
          err?.message || translate("adminFinanceOpenFailed", "Failed to open TG Ads finance panel"),
          "error"
        );
      }
    });
  }

  bindWorkspaceAction(
    workspace,
    '[data-action="admin-support"]',
    translate("adminSupportLoadFailed", "Failed to load support messages"),
    async (targetWorkspace) => {
      await renderAdminSupportInbox(targetWorkspace);
    }
  );

  return { renderAdminPanel, loadAndRenderAdminPending };
}
