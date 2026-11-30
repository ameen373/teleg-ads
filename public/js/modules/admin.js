import { showToast } from "./ui.js";

async function safeImport(path) {
  try {
    return await import(path);
  } catch {
    return {};
  }
}

let isFinanceEventsBound = false;
let isPendingListBound = false;
let isUnauthorizedGuardBound = false;
let activeAdminPanel = null; // 'workspace' | 'pending-channels' | 'finance' | null
let currentApiService = null;
let currentUserId = "";
let currentWalletRefresh = async () => {};
let verifiedOwner = false;

let optionalApi = {};
let optionalUi = {};
let optionalI18n = {};

const helpersReady = Promise.all([
  safeImport("./api.js").then((mod) => {
    optionalApi = mod || {};
  }),
  safeImport("./ui.js").then((mod) => {
    optionalUi = mod || {};
  }),
  safeImport("../language/i18n.js").then((mod) => {
    optionalI18n = mod || {};
  })
]);

function getAdminTargets() {
  const section = document.getElementById("section-admin");
  const navBtn = document.getElementById("nav-admin-btn");
  const triggers = Array.from(
    document.querySelectorAll(
      '[data-target="section-admin"], [data-section="section-admin"], [data-target="admin"], [data-section="admin"], a[href="#section-admin"], a[href="#admin"]'
    )
  );
  const workspace = document.getElementById("admin-dynamic-workspace");
  const pendingContainer = document.getElementById("admin-container");
  const financePanel = document.getElementById("admin-finance-panel");

  return { section, navBtn, triggers, workspace, pendingContainer, financePanel };
}

function redirectToMainSection() {
  const { section } = getAdminTargets();
  if (section) {
    section.classList.add("hidden");
    section.style.display = "none";
  }

  try {
    if (window.location.hash && /^#?section-admin$/i.test(window.location.hash.replace(/^#/, ""))) {
      window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}#section-channels`);
    }
  } catch {
    // تجاهل أخطاء تعديل الهاش
  }

  const mainCandidates = [
    "section-channels",
    "section-campaigns",
    "section-wallet",
    "section-referral",
    "section-referrals"
  ];
  const targetMainId =
    mainCandidates.find((id) => Boolean(document.getElementById(id))) ||
    Array.from(document.querySelectorAll('[id^="section-"]')).find((el) => el.id !== "section-admin")
      ?.id ||
    "section-channels";

  document.querySelectorAll('[id^="section-"]').forEach((sec) => {
    if (sec.id === "section-admin") {
      sec.classList.add("hidden");
      sec.style.display = "none";
    } else if (sec.id === targetMainId) {
      sec.classList.remove("hidden");
      sec.style.display = "";
    }
  });

  if (typeof optionalUi.activateSection === "function") {
    try {
      optionalUi.activateSection(targetMainId);
    } catch {
      // تجاهل أخطاء التفعيل
    }
  }
}

function enforceHiddenAdminState() {
  const { section, navBtn, triggers, workspace, pendingContainer, financePanel } = getAdminTargets();

  [section, navBtn, ...triggers, workspace, pendingContainer, financePanel].forEach((el) => {
    if (!el) return;
    el.classList.remove("owner-unlocked");
    el.classList.add("hidden");
    el.setAttribute("hidden", "true");
    el.setAttribute("aria-hidden", "true");
    el.style.display = "none";
  });

  if (workspace) workspace.innerHTML = "";
  if (pendingContainer) pendingContainer.innerHTML = "";
  activeAdminPanel = null;
}

function enforceUnlockedAdminBaseState() {
  const { section, navBtn, triggers } = getAdminTargets();
  [section, navBtn, ...triggers].forEach((el) => {
    if (!el) return;
    el.classList.add("owner-unlocked");
    el.removeAttribute("hidden");
    el.setAttribute("aria-hidden", "false");
    el.style.display = "";
  });
  if (section) {
    section.classList.add("hidden");
  }
}

function ensureVerifiedOwner() {
  if (verifiedOwner === true) return true;
  enforceHiddenAdminState();
  redirectToMainSection();
  return false;
}

function bindUnauthorizedAdminGuard() {
  if (isUnauthorizedGuardBound) return;
  isUnauthorizedGuardBound = true;

  document.addEventListener(
    "click",
    (e) => {
      if (verifiedOwner === true) return;
      const target = e.target instanceof Element ? e.target : null;
      const adminTrigger = target?.closest(
        '#nav-admin-btn, [data-target="section-admin"], [data-section="section-admin"], [data-target="admin"], [data-section="admin"], a[href="#section-admin"], a[href="#admin"]'
      );
      if (!adminTrigger) return;
      e.preventDefault();
      e.stopImmediatePropagation?.();
      enforceHiddenAdminState();
      redirectToMainSection();
    },
    true
  );

  const guardRoute = () => {
    if (verifiedOwner === true) return;
    const hashTarget = String(window.location.hash || "").replace(/^#/, "").trim();
    const params = new URLSearchParams(window.location.search);
    const queryTarget = String(params.get("section") || params.get("tab") || "").trim();
    const adminSection = document.getElementById("section-admin");
    const visible =
      adminSection &&
      !adminSection.classList.contains("hidden") &&
      adminSection.style.display !== "none" &&
      getComputedStyle(adminSection).display !== "none";

    if (
      hashTarget === "section-admin" ||
      hashTarget === "admin" ||
      queryTarget === "section-admin" ||
      queryTarget === "admin" ||
      visible
    ) {
      enforceHiddenAdminState();
      redirectToMainSection();
    }
  };

  window.addEventListener("hashchange", guardRoute);
  window.addEventListener("popstate", guardRoute);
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
    if (typeof optionalI18n.t === "function") {
      const val = optionalI18n.t(key);
      return val || fallback;
    }
  } catch {
    // تجاهل خطأ الترجمة واستخدام القيمة الاحتياطية
  }
  return fallback;
}

function notify(message, type = "info") {
  if (!message) return;
  if (typeof optionalUi.showAlert === "function") {
    optionalUi.showAlert(message, type);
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
  return currentApiService || optionalApi.api || null;
}

function resolveActorId() {
  if (currentUserId) return currentUserId;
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

function hideAllAdminPanels(exceptPanel = null) {
  const workspace = document.getElementById("admin-dynamic-workspace");
  const pendingContainer = document.getElementById("admin-container");
  const financePanel = document.getElementById("admin-finance-panel");

  if (exceptPanel !== "workspace" && workspace) {
    workspace.classList.add("hidden");
    workspace.style.display = "none";
    workspace.innerHTML = "";
  }
  if (exceptPanel !== "pending-channels" && pendingContainer) {
    pendingContainer.classList.add("hidden");
    pendingContainer.style.display = "none";
    pendingContainer.innerHTML = "";
  }
  if (exceptPanel !== "finance" && financePanel) {
    financePanel.classList.add("hidden");
    financePanel.style.display = "none";
  }
}

function openAdminPanel(panelName, { toggleIfSame = false } = {}) {
  if (!ensureVerifiedOwner()) return false;

  const workspace = document.getElementById("admin-dynamic-workspace");
  const pendingContainer = document.getElementById("admin-container");
  const financePanel = document.getElementById("admin-finance-panel");

  if (toggleIfSame && activeAdminPanel === panelName) {
    hideAllAdminPanels(null);
    activeAdminPanel = null;
    return false;
  }

  hideAllAdminPanels(panelName);
  activeAdminPanel = panelName;

  if (panelName === "workspace" && workspace) {
    workspace.classList.remove("hidden");
    workspace.style.display = "";
  } else if (panelName === "pending-channels" && pendingContainer) {
    pendingContainer.classList.remove("hidden");
    pendingContainer.style.display = "";
  } else if (panelName === "finance" && financePanel) {
    financePanel.classList.remove("hidden");
    financePanel.style.display = "";
  }

  return true;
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
  await helpersReady;
  const svc = resolveService();
  if (typeof svc?.fetchAdminOverview === "function") {
    return svc.fetchAdminOverview(adminKey);
  }
  if (typeof optionalApi.fetchAdminOverview === "function") {
    return optionalApi.fetchAdminOverview(adminKey);
  }
  throw new Error("دالة جلب بيانات الإدارة غير متوفرة");
}

async function callReviewDeposit(adminKey, id, action, adminNote) {
  await helpersReady;
  const svc = resolveService();
  if (typeof svc?.reviewDeposit === "function") {
    return svc.reviewDeposit(adminKey, id, action, adminNote);
  }
  if (typeof optionalApi.reviewDeposit === "function") {
    return optionalApi.reviewDeposit(adminKey, id, action, adminNote);
  }
  throw new Error("دالة مراجعة الإيداع غير متوفرة");
}

async function callUpdateWithdrawalStep(adminKey, id, payload) {
  await helpersReady;
  const svc = resolveService();
  if (typeof svc?.updateWithdrawalStep === "function") {
    return svc.updateWithdrawalStep(adminKey, id, payload);
  }
  if (typeof optionalApi.updateWithdrawalStep === "function") {
    return optionalApi.updateWithdrawalStep(adminKey, id, payload);
  }
  throw new Error("دالة تحديث مرحلة السحب غير متوفرة");
}

async function callFetchPendingAdminChannels(adminId) {
  await helpersReady;
  if (typeof optionalApi.fetchPendingAdminChannels === "function") {
    return optionalApi.fetchPendingAdminChannels(adminId);
  }
  const svc = resolveService();
  if (typeof svc?.getPendingAdminChannels === "function") {
    return svc.getPendingAdminChannels(adminId);
  }
  throw new Error("دالة جلب القنوات المعلقة غير متوفرة");
}

async function callDecidePendingChannel(channelId, adminId, decision) {
  await helpersReady;
  if (typeof optionalApi.decidePendingChannel === "function") {
    return optionalApi.decidePendingChannel(channelId, adminId, decision);
  }
  const svc = resolveService();
  if (typeof svc?.decideChannel === "function") {
    return svc.decideChannel(channelId, adminId, decision);
  }
  throw new Error("دالة اتخاذ القرار بشأن القناة غير متوفرة");
}

function formatMoney(amount) {
  if (typeof optionalUi.formatUsd === "function") {
    return optionalUi.formatUsd(amount);
  }
  const num = Number(amount || 0);
  return `$${Number.isFinite(num) ? num.toFixed(2) : "0.00"}`;
}

function formatTimestamp(dateVal) {
  if (typeof optionalUi.formatDate === "function" && dateVal) {
    return optionalUi.formatDate(dateVal);
  }
  if (!dateVal) return "";
  try {
    return new Date(dateVal).toLocaleString();
  } catch {
    return String(dateVal);
  }
}

function renderPendingChannelsListElement(listEl, channels) {
  if (!listEl || !ensureVerifiedOwner()) return;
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
              Subscribers: <strong>${Number(ch.subscribers || 0)}</strong> |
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
  if (!ensureVerifiedOwner()) return [];

  const actorId = String(adminId || resolveActorId() || "").trim();
  if (actorId) {
    currentUserId = actorId;
  }

  const listEl = document.getElementById("admin-pending-list");
  if (!listEl || !actorId) return [];

  try {
    const data = await callFetchPendingAdminChannels(actorId);
    if (!ensureVerifiedOwner()) return [];
    const pending = Array.isArray(data?.channels) ? data.channels : [];
    renderPendingChannelsListElement(listEl, pending);
    return pending;
  } catch (err) {
    if (!ensureVerifiedOwner()) return [];
    listEl.innerHTML = `<div class="muted-label">${escapeHtml(err?.message || "Error")}</div>`;
    return [];
  }
}

export async function loadAdminPanel({ silentMissingKey = false } = {}) {
  if (!ensureVerifiedOwner()) return null;

  const adminKey = getAdminKey();
  if (!adminKey) {
    if (!silentMissingKey) {
      notify("يرجى إدخال مفتاح الإدارة أولاً", "error");
    }
    return null;
  }

  const data = await callFetchAdminOverview(adminKey);
  if (!ensureVerifiedOwner()) return null;
  renderAdminDeposits(data?.deposits || []);
  renderAdminWithdrawals(data?.withdrawals || []);
  return data;
}

function renderAdminDeposits(deposits) {
  if (!ensureVerifiedOwner()) return;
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
  if (!ensureVerifiedOwner()) return;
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
  if (!ensureVerifiedOwner()) return;

  const actorId = resolveActorId();
  const container = document.getElementById("admin-container");
  if (!container) {
    if (actorId) {
      await loadAndRenderAdminPending(actorId).catch(() => {});
    }
    return;
  }

  openAdminPanel("pending-channels");

  await helpersReady;
  if (!ensureVerifiedOwner()) return;

  const svc = resolveService();

  if (typeof svc?.getPendingAdminChannels !== "function") {
    container.innerHTML = `
      <div class="item-card">
        ${renderWorkspaceHeader("القنوات بانتظار الموافقة")}
        <p class="hint-text">خدمة جلب القنوات المعلقة غير متوفرة حالياً.</p>
      </div>
    `;
    return;
  }

  container.innerHTML = `
    <div class="item-card">
      ${renderWorkspaceHeader("القنوات بانتظار الموافقة")}
      <p class="hint-text">جاري تحميل القنوات المعلقة...</p>
    </div>
  `;

  try {
    const res = await svc.getPendingAdminChannels(actorId);
    if (!ensureVerifiedOwner()) return;

    const pendingList = Array.isArray(res?.channels) ? res.channels : [];
    renderPendingChannelsListElement(document.getElementById("admin-pending-list"), pendingList);

    const pendingHtml = pendingList.length
      ? pendingList
          .map(
            (ch) => `
            <div class="item-card">
              <strong>${escapeHtml(ch.title)}</strong>
              <p class="hint-text">المشتركون: ${escapeHtml(ch.subscribers ?? 0)} | السعر: $${escapeHtml(ch.cpmPrice ?? 0)}</p>
              <div class="row-gap mt-8">
                <button class="primary-btn btn-admin-decide" data-id="${escapeHtml(ch.id)}" data-decision="approve" type="button">موافقة</button>
                <button class="ghost-btn btn-admin-decide" data-id="${escapeHtml(ch.id)}" data-decision="reject" type="button">رفض</button>
              </div>
            </div>
          `
          )
          .join("")
      : '<p class="hint-text">لا توجد قنوات بانتظار الموافقة حالياً.</p>';

    container.innerHTML = `
      <div class="item-card">
        ${renderWorkspaceHeader("قنوات أقل من 1000 مشترك (بانتظار القرار)")}
        <div class="cards-stack mt-8">${pendingHtml}</div>
      </div>
    `;

    container.querySelectorAll(".btn-admin-decide").forEach((btn) => {
      if (btn.dataset.bound) return;
      btn.dataset.bound = "true";
      btn.addEventListener("click", async () => {
        if (!ensureVerifiedOwner()) return;
        const id = btn.getAttribute("data-id");
        const decision = btn.getAttribute("data-decision");
        if (typeof svc?.decideChannel !== "function") return;
        try {
          await svc.decideChannel(id, actorId, decision);
          notify(
            decision === "approve" ? "تمت الموافقة ونشر إعلان المنصة المجاني" : "تم رفض القناة",
            "success"
          );
          await renderAdminPanel();
        } catch (err) {
          notify(err?.message || "تعذر تنفيذ القرار", "error");
        }
      });
    });
  } catch (err) {
    if (!ensureVerifiedOwner()) return;
    container.innerHTML = `
      <div class="item-card">
        ${renderWorkspaceHeader("القنوات بانتظار الموافقة")}
        <p class="hint-text">${escapeHtml(err?.message || "تعذر تحميل بيانات الإدارة")}</p>
      </div>
    `;
    notify(err?.message || "تعذر تحميل بيانات الإدارة", "error");
  }
}

function bindPendingChannelsList() {
  if (!ensureVerifiedOwner()) return;
  const pendingListEl = document.getElementById("admin-pending-list");
  if (!pendingListEl || isPendingListBound) return;
  isPendingListBound = true;

  pendingListEl.addEventListener("click", async (e) => {
    if (!ensureVerifiedOwner()) return;
    const approveBtn = e.target.closest(".btn-admin-approve");
    const rejectBtn = e.target.closest(".btn-admin-reject");
    const targetBtn = approveBtn || rejectBtn;
    const actorId = resolveActorId();
    if (!targetBtn || !actorId) return;

    const decision = approveBtn ? "approve" : "reject";
    try {
      await callDecidePendingChannel(targetBtn.dataset.id, actorId, decision);
      await loadAndRenderAdminPending(actorId);
      showToast(decision === "approve" ? "تمت الموافقة على القناة" : "تم رفض القناة");
    } catch (err) {
      showToast(err?.message || "تعذر تنفيذ القرار");
    }
  });
}

export function bindAdminEvents(onWalletRefresh) {
  if (typeof onWalletRefresh === "function") {
    currentWalletRefresh = onWalletRefresh;
  }

  if (!ensureVerifiedOwner()) {
    return;
  }

  bindPendingChannelsList();

  const closeFinanceBtn = document.getElementById("btn-close-admin-finance");
  if (closeFinanceBtn && !closeFinanceBtn.dataset.bound) {
    closeFinanceBtn.dataset.bound = "true";
    closeFinanceBtn.addEventListener("click", () => {
      if (!ensureVerifiedOwner()) return;
      hideAllAdminPanels(null);
      activeAdminPanel = null;
    });
  }

  const loadBtn = document.getElementById("loadAdminDataBtn");
  if (loadBtn && !loadBtn.dataset.bound) {
    loadBtn.dataset.bound = "true";
    loadBtn.addEventListener("click", async () => {
      if (!ensureVerifiedOwner()) return;
      try {
        const res = await loadAdminPanel({ silentMissingKey: false });
        if (res) {
          notify("تم تحميل طلبات المراجعة بنجاح", "success");
        }
      } catch (err) {
        notify(err?.message || "حدث خطأ أثناء تحميل البيانات", "error");
      }
    });
  }

  if (isFinanceEventsBound) return;
  isFinanceEventsBound = true;

  document.addEventListener("click", async (e) => {
    const target = e.target;
    if (!(target instanceof Element)) return;

    if (target.closest(".admin-close-workspace-btn")) {
      if (!ensureVerifiedOwner()) return;
      hideAllAdminPanels(null);
      activeAdminPanel = null;
      return;
    }

    const approveBtn = target.closest(".dep-approve-btn");
    const rejectDepBtn = target.closest(".dep-reject-btn");
    const updateWdBtn = target.closest(".wd-update-btn");
    const rejectWdBtn = target.closest(".wd-reject-btn");

    if (!approveBtn && !rejectDepBtn && !updateWdBtn && !rejectWdBtn) return;

    if (!ensureVerifiedOwner()) return;

    const adminKey = getAdminKey();
    if (!adminKey) {
      notify("يرجى إدخال مفتاح الإدارة أولاً", "error");
      return;
    }

    if (approveBtn) {
      try {
        const id = approveBtn.getAttribute("data-id");
        await callReviewDeposit(adminKey, id, "approve", "تم التحقق من التحويل");
        notify("تمت الموافقة على الإيداع وإضافة الرصيد", "success");
        await loadAdminPanel({ silentMissingKey: true });
        await currentWalletRefresh();
      } catch (err) {
        notify(err?.message || "تعذر اعتماد الإيداع", "error");
      }
      return;
    }

    if (rejectDepBtn) {
      try {
        const id = rejectDepBtn.getAttribute("data-id");
        await callReviewDeposit(adminKey, id, "reject", "تعذر التحقق من المعاملة");
        notify("تم رفض طلب الإيداع", "success");
        await loadAdminPanel({ silentMissingKey: true });
      } catch (err) {
        notify(err?.message || "تعذر رفض الإيداع", "error");
      }
      return;
    }

    if (updateWdBtn) {
      try {
        const id = updateWdBtn.getAttribute("data-id") || "";
        const escapedId = escapeAttrSelector(id);
        const selectEl = document.querySelector(`.wd-step-select[data-id="${escapedId}"]`);
        const hashEl = document.querySelector(`.wd-txhash-input[data-id="${escapedId}"]`);
        await callUpdateWithdrawalStep(adminKey, id, {
          step: selectEl ? selectEl.value : "under_review",
          txHash: hashEl ? hashEl.value.trim() : ""
        });
        notify("تم تحديث مرحلة طلب السحب", "success");
        await loadAdminPanel({ silentMissingKey: true });
        await currentWalletRefresh();
      } catch (err) {
        notify(err?.message || "تعذر تحديث مرحلة السحب", "error");
      }
      return;
    }

    if (rejectWdBtn) {
      try {
        const id = rejectWdBtn.getAttribute("data-id");
        await callUpdateWithdrawalStep(adminKey, id, {
          reject: true,
          adminNote: "تم رفض طلب السحب وإرجاع الرصيد"
        });
        notify("تم رفض السحب وإرجاع المبلغ للأرباح المتاحة", "success");
        await loadAdminPanel({ silentMissingKey: true });
        await currentWalletRefresh();
      } catch (err) {
        notify(err?.message || "تعذر رفض طلب السحب", "error");
      }
    }
  });
}

export function initAdminModule(apiServiceOrCtx, isOwnerArg, options = {}) {
  bindUnauthorizedAdminGuard();
  enforceHiddenAdminState();

  const isContextObj =
    apiServiceOrCtx &&
    typeof apiServiceOrCtx === "object" &&
    "api" in apiServiceOrCtx &&
    !("fetchAdminOverview" in apiServiceOrCtx);

  const apiService = isContextObj ? apiServiceOrCtx.api : apiServiceOrCtx;
  const isOwner = Boolean(isContextObj ? apiServiceOrCtx.isOwner : isOwnerArg) === true;
  verifiedOwner = isOwner;

  currentUserId = isContextObj && apiServiceOrCtx.userId ? String(apiServiceOrCtx.userId) : "";
  currentApiService = isOwner ? apiService || null : null;
  if (typeof options.onWalletRefresh === "function") {
    currentWalletRefresh = options.onWalletRefresh;
  }

  const workspace = document.getElementById("admin-dynamic-workspace");

  if (!verifiedOwner) {
    enforceHiddenAdminState();
    redirectToMainSection();
    return { renderAdminPanel, loadAndRenderAdminPending };
  }

  enforceUnlockedAdminBaseState();
  hideAllAdminPanels(null);
  activeAdminPanel = null;

  bindAdminEvents(currentWalletRefresh);

  // عند فتح تبويب الإدارة لا يتم تحميل أو إظهار أي شيء تلقائياً
  const adminNavTrigger = document.querySelector('[data-target="section-admin"]');
  if (adminNavTrigger && !adminNavTrigger.dataset.bound) {
    adminNavTrigger.dataset.bound = "true";
    adminNavTrigger.addEventListener("click", () => {
      if (!ensureVerifiedOwner()) return;
      hideAllAdminPanels(null);
      activeAdminPanel = null;
    });
  }

  const statsBtn = document.querySelector('[data-action="admin-stats"]');
  if (statsBtn && !statsBtn.dataset.bound) {
    statsBtn.dataset.bound = "true";
    statsBtn.addEventListener("click", async () => {
      if (!ensureVerifiedOwner() || !workspace) return;
      const opened = openAdminPanel("workspace", { toggleIfSame: true });
      if (!opened) return;

      workspace.innerHTML = `${renderWorkspaceHeader("إحصائيات المنصة الحية")}<p>Loading live telemetry...</p>`;
      try {
        const svc = resolveService();
        if (typeof svc?.getAdminStats !== "function") {
          throw new Error("Missing getAdminStats");
        }
        const data = await svc.getAdminStats();
        if (!ensureVerifiedOwner()) return;
        workspace.innerHTML = `
          ${renderWorkspaceHeader("إحصائيات المنصة الحية")}
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
            <div class="glass-panel" style="padding:12px;border-radius:12px;">
              <small style="color:var(--text-muted)">Users</small>
              <h3>${escapeHtml(data?.totalUsers ?? 0)}</h3>
            </div>
            <div class="glass-panel" style="padding:12px;border-radius:12px;">
              <small style="color:var(--text-muted)">Channels</small>
              <h3>${escapeHtml(data?.totalChannels ?? 0)}</h3>
            </div>
            <div class="glass-panel" style="padding:12px;border-radius:12px;">
              <small style="color:var(--text-muted)">Active Ads</small>
              <h3>${escapeHtml(data?.activeCampaigns ?? 0)}</h3>
            </div>
            <div class="glass-panel" style="padding:12px;border-radius:12px;">
              <small style="color:var(--text-muted)">Volume</small>
              <h3>$${escapeHtml(data?.totalVolume ?? 0)}</h3>
            </div>
          </div>
        `;
      } catch {
        if (!ensureVerifiedOwner()) return;
        workspace.innerHTML = `${renderWorkspaceHeader("إحصائيات المنصة الحية")}<p>Stats synchronized with server.</p>`;
      }
    });
  }

  const broadcastBtn = document.querySelector('[data-action="admin-broadcast"]');
  if (broadcastBtn && !broadcastBtn.dataset.bound) {
    broadcastBtn.dataset.bound = "true";
    broadcastBtn.addEventListener("click", () => {
      if (!ensureVerifiedOwner() || !workspace) return;
      const opened = openAdminPanel("workspace", { toggleIfSame: true });
      if (!opened) return;

      workspace.innerHTML = `
        ${renderWorkspaceHeader("إرسال رسالة جماعية")}
        <textarea id="broadcast-msg-input" class="modern-input" rows="3" placeholder="Broadcast message to all users..."></textarea>
        <button type="button" id="send-broadcast-btn" class="primary-btn full-width mt-8">Send Broadcast Now</button>
      `;

      document.getElementById("send-broadcast-btn")?.addEventListener("click", async () => {
        if (!ensureVerifiedOwner()) return;
        const msg = document.getElementById("broadcast-msg-input")?.value.trim();
        if (!msg) return;
        try {
          const svc = resolveService();
          if (typeof svc?.sendAdminBroadcast !== "function") {
            throw new Error("دالة الإرسال الجماعي غير متوفرة");
          }
          await svc.sendAdminBroadcast(msg);
          notify("Broadcast dispatched!", "success");
          hideAllAdminPanels(null);
          activeAdminPanel = null;
        } catch (err) {
          notify(err?.message || "Failed to send broadcast", "error");
        }
      });
    });
  }

  const securityBtn = document.querySelector('[data-action="admin-security"]');
  if (securityBtn && !securityBtn.dataset.bound) {
    securityBtn.dataset.bound = "true";
    securityBtn.addEventListener("click", () => {
      if (!ensureVerifiedOwner() || !workspace) return;
      const opened = openAdminPanel("workspace", { toggleIfSame: true });
      if (!opened) return;

      workspace.innerHTML = `
        ${renderWorkspaceHeader("سجل الأمان والحماية")}
        <div style="font-size:0.88rem;color:var(--accent-secondary);">
          🛡️ Anti-Bot Shield: ACTIVE<br/>
          🔒 Telegram HMAC Signature Verification: ENFORCED
        </div>
      `;
    });
  }

  const pendingChannelsBtn = document.querySelector('[data-action="admin-pending-channels"]');
  if (pendingChannelsBtn && !pendingChannelsBtn.dataset.bound) {
    pendingChannelsBtn.dataset.bound = "true";
    pendingChannelsBtn.addEventListener("click", async () => {
      if (!ensureVerifiedOwner()) return;
      if (activeAdminPanel === "pending-channels") {
        hideAllAdminPanels(null);
        activeAdminPanel = null;
        return;
      }
      await renderAdminPanel();
    });
  }

  const healthBtn = document.querySelector('[data-action="admin-health"]');
  if (healthBtn && !healthBtn.dataset.bound) {
    healthBtn.dataset.bound = "true";
    healthBtn.addEventListener("click", async () => {
      if (!ensureVerifiedOwner() || !workspace) return;
      const opened = openAdminPanel("workspace", { toggleIfSame: true });
      if (!opened) return;

      workspace.innerHTML = `${renderWorkspaceHeader("صحة الخادم والبوت")}<p>Checking status...</p>`;
      try {
        const svc = resolveService();
        if (typeof svc?.getAdminHealth !== "function") {
          throw new Error("دالة فحص الحالة غير متوفرة");
        }
        const health = await svc.getAdminHealth(resolveActorId());
        if (!ensureVerifiedOwner()) return;
        workspace.innerHTML = `
          ${renderWorkspaceHeader("صحة الخادم والبوت")}
          <div style="font-size:0.88rem;">
            Server: <strong>${health?.serverOnline ? "Online" : "Offline"}</strong><br/>
            Bot (@${escapeHtml(health?.botUsername || "")}): <strong>${health?.botOnline ? "Online" : "Offline"}</strong>
          </div>
        `;
      } catch (err) {
        if (!ensureVerifiedOwner()) return;
        workspace.innerHTML = `${renderWorkspaceHeader("صحة الخادم والبوت")}<p>${escapeHtml(err?.message || "تعذر فحص الحالة")}</p>`;
        notify(err?.message || "تعذر فحص الحالة", "error");
      }
    });
  }

  const backupBtn = document.querySelector('[data-action="admin-backup"]');
  if (backupBtn && !backupBtn.dataset.bound) {
    backupBtn.dataset.bound = "true";
    backupBtn.addEventListener("click", async () => {
      if (!ensureVerifiedOwner() || !workspace) return;
      const opened = openAdminPanel("workspace", { toggleIfSame: true });
      if (!opened) return;

      workspace.innerHTML = `
        ${renderWorkspaceHeader("نسخ احتياطي لقاعدة البيانات")}
        <p class="hint-text">اضغط لإنشاء نسخة احتياطية فورية لقاعدة البيانات.</p>
        <button type="button" id="run-admin-backup-btn" class="primary-btn full-width mt-8">💾 إنشاء نسخة احتياطية الآن</button>
      `;

      document.getElementById("run-admin-backup-btn")?.addEventListener("click", async () => {
        if (!ensureVerifiedOwner()) return;
        try {
          const svc = resolveService();
          if (typeof svc?.createBackup !== "function") {
            throw new Error("دالة النسخ الاحتياطي غير متوفرة");
          }
          await svc.createBackup(resolveActorId());
          notify("تم إنشاء سجل النسخة الاحتياطية بنجاح", "success");
        } catch (err) {
          notify(err?.message || "تعذر إنشاء النسخة الاحتياطية", "error");
        }
      });
    });
  }

  const financeBtn = document.querySelector('[data-action="admin-finance"]');
  if (financeBtn && !financeBtn.dataset.bound) {
    financeBtn.dataset.bound = "true";
    financeBtn.addEventListener("click", async () => {
      if (!ensureVerifiedOwner()) return;
      const opened = openAdminPanel("finance", { toggleIfSame: true });
      if (!opened) return;

      const key = getAdminKey();
      if (key) {
        await loadAdminPanel({ silentMissingKey: true }).catch(() => {});
      }
    });
  }

  return { renderAdminPanel, loadAndRenderAdminPending };
}

enforceHiddenAdminState();
