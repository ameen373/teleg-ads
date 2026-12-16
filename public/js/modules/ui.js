import { SUPPORTED_LANGUAGES, getCurrentLanguage, setLanguage, t } from "/js/language/i18n.js";

let alertTimer = null;
let toastTimer = null;
let maintenanceRetryHandler = null;

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeT(key, params = {}, fallback = "") {
  try {
    if (typeof t === "function") {
      const res = t(key, params, fallback);
      return res;
    }
    return fallback || key;
  } catch {
    return fallback || key;
  }
}

function normalizeMaintenanceReason(reason) {
  const raw = String(reason ?? "").trim().toLowerCase();
  if (
    raw === "db" ||
    raw === "database" ||
    raw === "server" ||
    raw === "server_error" ||
    raw === "db_error" ||
    raw === "database_error" ||
    raw === "service_unavailable" ||
    raw === "outage" ||
    raw === "incident"
  ) {
    return "server";
  }
  return "scheduled";
}

function bindMaintenanceRetryButton(onRetry) {
  const retryBtn = document.getElementById("maintenanceRetryBtn");
  if (!retryBtn) return;

  if (typeof onRetry === "function") {
    maintenanceRetryHandler = onRetry;
  }

  if (retryBtn.dataset.maintenanceRetryBound !== "true") {
    retryBtn.dataset.maintenanceRetryBound = "true";
    retryBtn.addEventListener("click", () => {
      if (typeof maintenanceRetryHandler !== "function") return;
      retryBtn.disabled = true;
      Promise.resolve()
        .then(() => maintenanceRetryHandler())
        .finally(() => {
          retryBtn.disabled = false;
        });
    });
  }
}

export function showMaintenanceScreen({ reason = "scheduled", retryAfter = null, onRetry = null } = {}) {
  document.getElementById("app-loader")?.classList.add("hidden");

  const screenEl = document.getElementById("maintenanceScreen");
  if (!screenEl) return;

  const iconEl = document.getElementById("maintenanceIcon");
  const titleEl = document.getElementById("maintenanceTitle");
  const descEl = document.getElementById("maintenanceDescription");
  const retryBtn = document.getElementById("maintenanceRetryBtn");

  const normalizedReason = normalizeMaintenanceReason(reason);
  const isServerIssue = normalizedReason === "server";

  const retrySeconds =
    retryAfter !== null && retryAfter !== undefined && Number.isFinite(Number(retryAfter)) && Number(retryAfter) > 0
      ? Math.ceil(Number(retryAfter))
      : null;

  const titleKey = isServerIssue ? "maintenanceServerTitle" : "maintenanceScheduledTitle";
  const descKey = isServerIssue ? "maintenanceServerDesc" : "maintenanceScheduledDesc";

  const defaultTitle = isServerIssue
    ? "Temporary Server or Database Issue"
    : "App Under Maintenance";
  const defaultDesc = isServerIssue
    ? "We are experiencing a temporary server or database issue and working to restore service immediately."
    : "We are currently performing scheduled maintenance to improve performance and stability. We will be back as soon as possible.";

  let titleText = safeT(titleKey, {}, safeT("maintenanceTitle", {}, defaultTitle));
  if (!titleText || titleText === titleKey || titleText === "maintenanceTitle") {
    titleText = defaultTitle;
  }

  let descText = safeT(descKey, { seconds: retrySeconds, retryAfter: retrySeconds }, safeT("maintenanceDescription", {}, defaultDesc));
  if (!descText || descText === descKey || descText === "maintenanceDescription") {
    descText = defaultDesc;
  }

  if (retrySeconds !== null) {
    const retryAfterText = safeT(
      "maintenanceRetryAfter",
      { seconds: retrySeconds, minutes: Math.max(1, Math.ceil(retrySeconds / 60)) },
      `Estimated retry in ~${retrySeconds}s.`
    );
    if (retryAfterText && !descText.includes(String(retrySeconds))) {
      descText = `${descText} ${retryAfterText}`.trim();
    }
  }

  if (iconEl) {
    iconEl.textContent = isServerIssue ? "⚠️" : "🛠️";
  }

  if (titleEl) {
    titleEl.textContent = titleText;
  }

  if (descEl) {
    descEl.textContent = descText;
  }

  if (retryBtn) {
    const retryLabel = safeT("maintenanceRetryBtn", {}, "Retry");
    if (retryLabel && retryLabel !== "maintenanceRetryBtn") {
      retryBtn.textContent = retryLabel;
    }
    retryBtn.disabled = false;
  }

  bindMaintenanceRetryButton(onRetry);
  screenEl.dataset.maintenanceReason = normalizedReason;
  screenEl.classList.remove("hidden");
}

export function hideMaintenanceScreen() {
  const screenEl = document.getElementById("maintenanceScreen");
  const retryBtn = document.getElementById("maintenanceRetryBtn");
  if (retryBtn) {
    retryBtn.disabled = false;
  }
  if (!screenEl) {
    document.getElementById("app-container")?.classList.remove("hidden");
    return;
  }
  delete screenEl.dataset.maintenanceReason;
  screenEl.classList.add("hidden");
  document.getElementById("app-container")?.classList.remove("hidden");
}

function isAdminTarget(targetOrSection) {
  const raw = String(targetOrSection ?? "").trim();
  return raw === "admin" || raw === "section-admin";
}

function canAccessAdminSection() {
  const adminSection = document.getElementById("section-admin");
  const adminNavBtn = document.getElementById("nav-admin-btn");
  if (!adminSection || !adminNavBtn) return false;
  if (
    adminSection.classList.contains("hidden-admin") &&
    !adminSection.classList.contains("owner-unlocked")
  ) {
    return false;
  }
  return true;
}

function formatNotificationItemHtml(item) {
  return `
    <div class="item-card">
      <div class="item-top">
        <strong>${escapeHtml(item?.title ?? "")}</strong>
        <span class="pill">${escapeHtml(item?.type || "info")}</span>
      </div>
      <p class="hint-text">${escapeHtml(item?.message ?? "")}</p>
    </div>
  `;
}

function setCountBadgeElement(el, count) {
  if (!el) return;
  const num = Number(count) || 0;
  if (num > 0) {
    el.textContent = num > 999 ? "999+" : String(num);
    el.classList.remove("hidden");
  } else {
    el.classList.add("hidden");
  }
}

export function formatUsd(amount) {
  const num = Number(amount);
  return `$${(Number.isFinite(num) ? num : 0).toFixed(2)}`;
}

export function formatDate(isoString) {
  if (!isoString) return "-";
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return String(isoString);
  try {
    const activeLang = typeof getCurrentLanguage === "function" ? getCurrentLanguage() : "ar";
    const locale = String(activeLang).toLowerCase().startsWith("en") ? "en-US" : "ar-EG";
    return date.toLocaleString(locale, {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit"
    });
  } catch {
    return date.toISOString();
  }
}

export function getTransactionIcon(type) {
  const map = {
    deposit: "⬇️",
    withdrawal: "⬆️",
    earning: "💰",
    referral_commission: "🤝",
    campaign_spend: "📢",
    campaign_refund: "↩️",
    withdrawal_fee: "🧾",
    budget_reward: "🎁"
  };
  return map[type] || "💳";
}

export function getTransactionTypeLabel(type) {
  const keyMap = {
    deposit: "tx_deposit",
    withdrawal: "tx_withdrawal",
    earning: "tx_earning",
    referral_commission: "tx_referral_commission",
    campaign_spend: "tx_campaign_spend",
    campaign_refund: "tx_campaign_refund",
    withdrawal_fee: "tx_withdrawal_fee",
    budget_reward: "tx_budget_reward"
  };
  const fallbackMap = {
    deposit: "إيداع USDT - BEP20",
    withdrawal: "سحب USDT - TRC20",
    earning: "ربح مكتسب",
    referral_commission: "عمولة إحالة (10%)",
    campaign_spend: "صرف حملة إعلانية",
    campaign_refund: "استرداد ميزانية حملة",
    withdrawal_fee: "رسوم سحب",
    budget_reward: "مكافأة استهلاك الميزانية"
  };
  const i18nKey = keyMap[type];
  if (i18nKey) {
    const translated = safeT(i18nKey);
    if (translated && translated !== i18nKey) return translated;
  }
  return fallbackMap[type] || String(type || "");
}

function resolveBudgetRewardStatusUi(status) {
  const normalized = String(status || "pending").toLowerCase();
  if (normalized === "claimed") {
    return {
      key: "claimed",
      label: safeT("budget_reward_status_claimed", {}, "Already Claimed"),
      badgeClass: "completed"
    };
  }
  if (normalized === "claimable") {
    return {
      key: "claimable",
      label: safeT("budget_reward_status_claimable", {}, "Ready to Claim"),
      badgeClass: "approved"
    };
  }
  return {
    key: "pending",
    label: safeT("budget_reward_status_pending", {}, "Pending"),
    badgeClass: "pending"
  };
}

export function setBudgetRewardClaimButtonState(campaignId, options = {}) {
  const targetId = String(campaignId ?? "").trim();
  if (!targetId) return;

  const {
    loading = false,
    claimed = false,
    claimable = true,
    label = ""
  } = options || {};

  const buttons = document.querySelectorAll("[data-claim-budget-reward]");
  buttons.forEach((btn) => {
    const btnId = String(btn.getAttribute("data-claim-budget-reward") || "").trim();
    if (btnId !== targetId) return;

    if (claimed) {
      btn.disabled = true;
      btn.classList.remove("btn-primary");
      btn.classList.add("btn-secondary");
      btn.textContent = label || safeT("budget_reward_btn_claimed", {}, "✓ Claimed");
      return;
    }

    if (loading) {
      btn.disabled = true;
      btn.textContent = label || safeT("budget_reward_btn_claiming", {}, "Claiming...");
      return;
    }

    btn.disabled = !claimable;
    btn.textContent = label || safeT("budget_reward_btn_claim", {}, "Claim Reward to Balance");
  });
}

export function showBudgetRewardClaimedAlert(claimedAmountUsd, newBalanceUsd = null, campaignTitle = "") {
  const amountText = formatUsd(claimedAmountUsd);
  const cleanTitle = String(campaignTitle || "").trim();
  const titlePart = cleanTitle ? ` "${cleanTitle}"` : "";
  const balancePart =
    newBalanceUsd !== null && newBalanceUsd !== undefined && Number.isFinite(Number(newBalanceUsd))
      ? ` (${formatUsd(newBalanceUsd)})`
      : "";

  const message = safeT(
    "budget_reward_claimed_alert",
    {
      amount: amountText,
      campaign: titlePart,
      balance: balancePart
    },
    `Budget completion reward (${amountText})${titlePart} has been added to your balance${balancePart}.`
  );
  showAlert(message, "success");
  showToast(
    safeT("budget_reward_claimed_toast", { amount: amountText }, `🎁 Added ${amountText} to your balance`)
  );
}

export function renderBudgetRewardsOverview(payload = {}, containerId = "budgetRewardsContainer") {
  const container = document.getElementById(containerId);
  if (!container) return;

  const rewards = Array.isArray(payload?.rewards) ? payload.rewards : [];
  const activeFilter = String(payload?.activeFilter || "all").toLowerCase();
  const claimingIds =
    payload?.claimingIds instanceof Set
      ? payload.claimingIds
      : new Set(Array.isArray(payload?.claimingIds) ? payload.claimingIds.map(String) : []);

  let pendingAmountUsd = 0;
  let claimableAmountUsd = 0;
  let claimedAmountUsd = 0;
  let pendingCount = 0;
  let claimableCount = 0;
  let claimedCount = 0;

  const defaultCampaignLabel = safeT("budget_reward_default_campaign", {}, "Ad Campaign");

  const normalized = rewards.map((item) => {
    const status = String(item?.status || "pending").toLowerCase();
    const rewardAmountUsd = Number(item?.rewardAmountUsd ?? item?.amountUsd ?? 0);
    const rewardPercentage = Number(item?.rewardPercentage ?? 0);
    const budgetUsd = Number(item?.budgetUsd ?? item?.budget ?? 0);
    const spentUsd = Number(item?.spentUsd ?? item?.spentBudget ?? 0);

    if (status === "claimed") {
      claimedAmountUsd = Number((claimedAmountUsd + rewardAmountUsd).toFixed(2));
      claimedCount += 1;
    } else if (status === "claimable") {
      claimableAmountUsd = Number((claimableAmountUsd + rewardAmountUsd).toFixed(2));
      claimableCount += 1;
    } else {
      pendingAmountUsd = Number((pendingAmountUsd + rewardAmountUsd).toFixed(2));
      pendingCount += 1;
    }

    return {
      ...item,
      campaignId: String(item?.campaignId || item?.id || ""),
      campaignTitle: String(item?.campaignTitle || item?.title || item?.campaignId || defaultCampaignLabel),
      status,
      rewardAmountUsd,
      rewardPercentage,
      budgetUsd,
      spentUsd
    };
  });

  if (payload?.summary && typeof payload.summary === "object") {
    pendingAmountUsd = Number(payload.summary.pendingAmountUsd ?? pendingAmountUsd);
    claimableAmountUsd = Number(payload.summary.claimableAmountUsd ?? claimableAmountUsd);
    claimedAmountUsd = Number(payload.summary.claimedAmountUsd ?? claimedAmountUsd);
    pendingCount = Number(payload.summary.pendingCount ?? pendingCount);
    claimableCount = Number(payload.summary.claimableCount ?? claimableCount);
    claimedCount = Number(payload.summary.claimedCount ?? claimedCount);
  }

  const pendingSummaryEl = document.getElementById("budgetRewardsPendingAmount");
  const claimableSummaryEl = document.getElementById("budgetRewardsClaimableAmount");
  const claimedSummaryEl = document.getElementById("budgetRewardsClaimedAmount");
  if (pendingSummaryEl) pendingSummaryEl.textContent = formatUsd(pendingAmountUsd);
  if (claimableSummaryEl) claimableSummaryEl.textContent = formatUsd(claimableAmountUsd);
  if (claimedSummaryEl) claimedSummaryEl.textContent = formatUsd(claimedAmountUsd);

  const filtered =
    activeFilter === "all"
      ? normalized
      : normalized.filter((item) => item.status === activeFilter);

  const filterChips = [
    {
      key: "all",
      label: safeT("budget_reward_filter_all", { count: normalized.length }, `All (${normalized.length})`)
    },
    {
      key: "pending",
      label: safeT("budget_reward_filter_pending", { count: pendingCount }, `Pending (${pendingCount})`)
    },
    {
      key: "claimable",
      label: safeT(
        "budget_reward_filter_claimable",
        { count: claimableCount },
        `Claimable (${claimableCount})`
      )
    },
    {
      key: "claimed",
      label: safeT("budget_reward_filter_claimed", { count: claimedCount }, `Claimed (${claimedCount})`)
    }
  ]
    .map(
      (chip) => `
      <button
        type="button"
        class="btn btn-sm ${activeFilter === chip.key ? "btn-primary active" : "btn-secondary"}"
        data-budget-reward-filter="${escapeHtml(chip.key)}"
      >
        ${escapeHtml(chip.label)}
      </button>
    `
    )
    .join("");

  const emptyRewardsText = safeT(
    "budget_reward_empty",
    {},
    "No budget rewards in this tab right now."
  );
  const budgetLabel = safeT("budget_reward_budget_label", {}, "Budget");
  const spentLabel = safeT("budget_reward_spent_label", {}, "Spent");
  const rewardLabel = safeT("budget_reward_amount_label", {}, "Reward");
  const claimingLabel = safeT("budget_reward_btn_claiming", {}, "Claiming...");
  const claimBtnLabel = safeT("budget_reward_btn_claim", {}, "Claim Reward to Balance");

  const rowsHtml =
    filtered.length === 0
      ? `<p class="muted-note">${escapeHtml(emptyRewardsText)}</p>`
      : filtered
          .map((item) => {
            const statusUi = resolveBudgetRewardStatusUi(item.status);
            const isClaimable = item.status === "claimable";
            const isClaiming = claimingIds.has(item.campaignId);
            return `
              <div class="list-item budget-reward-item" data-campaign-id="${escapeHtml(item.campaignId)}">
                <div class="item-top">
                  <div>
                    <strong>${escapeHtml(item.campaignTitle)}</strong>
                    <div class="muted-label" style="font-size:0.8rem;margin-top:2px;">
                      ${escapeHtml(budgetLabel)}: ${escapeHtml(formatUsd(item.budgetUsd))} • ${escapeHtml(spentLabel)}: ${escapeHtml(
                        formatUsd(item.spentUsd)
                      )}
                    </div>
                  </div>
                  <span class="badge ${escapeHtml(statusUi.badgeClass)}">${escapeHtml(statusUi.label)}</span>
                </div>
                <div class="card-header-row" style="margin-top:8px;align-items:center;">
                  <div>
                    <span>${escapeHtml(rewardLabel)}: <strong>${escapeHtml(formatUsd(item.rewardAmountUsd))}</strong></span>
                    <span class="muted-label" style="font-size:0.8rem;"> (${escapeHtml(
                      String(item.rewardPercentage)
                    )}%)</span>
                  </div>
                  ${
                    isClaimable
                      ? `<button
                          type="button"
                          class="btn btn-primary btn-sm"
                          data-claim-budget-reward="${escapeHtml(item.campaignId)}"
                          ${isClaiming ? "disabled" : ""}
                        >
                          ${escapeHtml(isClaiming ? claimingLabel : claimBtnLabel)}
                        </button>`
                      : ""
                  }
                </div>
              </div>
            `;
          })
          .join("");

  container.innerHTML = `
    <div class="budget-rewards-filters" style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px;">
      ${filterChips}
    </div>
    <div class="budget-rewards-list">
      ${rowsHtml}
    </div>
  `;
}

export async function copyToClipboard(text) {
  const value = String(text ?? "");
  if (!value) return false;

  if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      // الانتقال إلى النسخ البديل في حال رفض الصلاحية في WebView
    }
  }

  try {
    const helper = document.createElement("textarea");
    helper.value = value;
    helper.setAttribute("readonly", "");
    helper.style.position = "fixed";
    helper.style.top = "-9999px";
    helper.style.left = "-9999px";
    helper.style.opacity = "0";
    document.body.appendChild(helper);
    helper.focus();
    helper.select();
    helper.setSelectionRange(0, value.length);
    const copied = document.execCommand("copy");
    document.body.removeChild(helper);
    return Boolean(copied);
  } catch {
    return false;
  }
}

export function showOnlyPanel(panelId, groupSelector = ".collapsible-panel") {
  const panels = document.querySelectorAll(groupSelector);
  panels.forEach((p) => {
    if (p.id === panelId) {
      p.classList.toggle("hidden");
    } else {
      p.classList.add("hidden");
    }
  });
}

export function togglePanelVisibility(elementId, forceState) {
  const el = document.getElementById(elementId);
  if (!el) return;
  const shouldShow = typeof forceState === "boolean" ? forceState : el.classList.contains("hidden");
  el.classList.toggle("hidden", !shouldShow);
}

export function showAlert(message, type = "success") {
  const alertEl = document.getElementById("globalAlert");
  if (!alertEl) return;

  const safeType = ["success", "error", "warning", "info"].includes(type) ? type : "success";
  alertEl.textContent = String(message ?? "");
  alertEl.className = `alert ${safeType}`;

  if (alertTimer) {
    clearTimeout(alertTimer);
  }
  alertTimer = setTimeout(() => {
    alertEl.className = "alert hidden";
    alertTimer = null;
  }, 5000);
}

export function showToast(message) {
  const text = String(message ?? "");
  const container = document.getElementById("toast-container");
  if (container) {
    const toast = document.createElement("div");
    toast.className = "toast-msg toast";
    toast.textContent = text;
    container.appendChild(toast);

    setTimeout(() => {
      toast.style.opacity = "0";
      toast.style.transition = "opacity 0.3s ease";
      setTimeout(() => {
        toast.remove();
      }, 300);
    }, 2800);
  }

  const box = document.getElementById("toast-box");
  if (box) {
    box.textContent = text;
    box.classList.remove("hidden");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      box.classList.add("hidden");
    }, 3200);
  }
}

export function renderNotificationsModal(notifications = []) {
  const items = Array.isArray(notifications) ? notifications : [];
  const countEl = document.getElementById("notif-count");
  const badgeEl = document.getElementById("notif-badge");
  const drawerListEl = document.getElementById("notifications-drawer-list");
  const listEl = document.getElementById("notifications-list");

  setCountBadgeElement(countEl, items.length);
  setCountBadgeElement(badgeEl, items.length);

  const emptyHtml = `<div class="item-card"><p class="hint-text">${escapeHtml(safeT("noData", {}, "No data available."))}</p></div>`;
  const renderedHtml = items.length ? items.map(formatNotificationItemHtml).join("") : emptyHtml;

  if (drawerListEl) {
    drawerListEl.innerHTML = renderedHtml;
  }

  if (listEl) {
    listEl.innerHTML = renderedHtml;
  }
}

export function renderNotifications(notifications = []) {
  renderNotificationsModal(notifications);
}

export function openModal(title, contentNodeOrHtml) {
  const backdrop = document.getElementById("modal-backdrop");
  const titleEl = document.getElementById("modal-title");
  const bodyEl = document.getElementById("modal-body");
  if (!backdrop || !titleEl || !bodyEl) return;

  titleEl.textContent = String(title ?? "");
  bodyEl.innerHTML = "";

  if (typeof contentNodeOrHtml === "string") {
    bodyEl.innerHTML = contentNodeOrHtml;
  } else if (contentNodeOrHtml instanceof HTMLElement) {
    bodyEl.appendChild(contentNodeOrHtml);
  }

  backdrop.classList.remove("hidden");
}

export function closeModal() {
  const backdrop = document.getElementById("modal-backdrop");
  if (!backdrop) return;
  backdrop.classList.add("hidden");
}

export function openLanguageModal(onLanguageChanged) {
  const wrapper = document.createElement("div");
  wrapper.style.display = "flex";
  wrapper.style.flexDirection = "column";
  wrapper.style.gap = "8px";

  const activeCode = typeof getCurrentLanguage === "function" ? getCurrentLanguage() : "en";
  const languages = Array.isArray(SUPPORTED_LANGUAGES) ? SUPPORTED_LANGUAGES : [];

  languages.forEach((lang) => {
    const btn = document.createElement("button");
    btn.type = "button";
    const isSelected = lang.code === activeCode;
    const isComingSoon = !lang.active;
    btn.className = `lang-option-btn ${isSelected ? "selected" : ""} ${isComingSoon ? "coming-soon" : ""}`;

    const safeFlag = escapeHtml(lang.flag || "");
    const safeLabel = escapeHtml(lang.label || lang.code || "");
    const rightBadge = lang.active
      ? isSelected
        ? "<span>✓</span>"
        : ""
      : `<span class="badge-soon">${escapeHtml(safeT("soon", {}, "Soon"))}</span>`;

    btn.innerHTML = `<span>${safeFlag} &nbsp; ${safeLabel}</span>${rightBadge}`;

    btn.addEventListener("click", () => {
      const targetLang = lang.active ? lang.code : "en";
      if (typeof setLanguage === "function") {
        setLanguage(targetLang);
      }
      closeModal();
      requestAnimationFrame(() => updateActiveNavPill());
      if (!lang.active) {
        showToast(safeT("lang_not_ready", {}, "This language is not ready yet."));
      }
      if (typeof onLanguageChanged === "function") {
        onLanguageChanged(targetLang);
      }
    });

    wrapper.appendChild(btn);
  });

  openModal(safeT("modal_select_lang", {}, "Select Language"), wrapper);
}

export function openFaqModal() {
  const wrapper = document.createElement("div");
  wrapper.style.display = "flex";
  wrapper.style.flexDirection = "column";
  wrapper.style.gap = "10px";

  const faqItems = [
    { qKey: "faq_1_q", aKey: "faq_1_a" },
    { qKey: "faq_2_q", aKey: "faq_2_a" },
    { qKey: "faq_3_q", aKey: "faq_3_a" },
    { qKey: "faq_4_q", aKey: "faq_4_a" },
    { qKey: "faq_5_q", aKey: "faq_5_a" }
  ];

  faqItems.forEach((item) => {
    const qText = safeT(item.qKey, {}, "");
    const aText = safeT(item.aKey, {}, "");
    if (!qText && !aText) return;

    const card = document.createElement("div");
    card.className = "item-card";
    card.innerHTML = `
      <strong>${escapeHtml(qText)}</strong>
      <p class="hint-text mt-8" style="margin-bottom:0;">${escapeHtml(aText)}</p>
    `;
    wrapper.appendChild(card);
  });

  if (!wrapper.children.length) {
    const emptyBox = document.createElement("div");
    emptyBox.style.padding = "28px 12px";
    emptyBox.style.textAlign = "center";
    emptyBox.style.color = "var(--text-muted)";
    emptyBox.textContent = safeT("noData", {}, "No data available.");
    openModal(safeT("modal_faq_title", {}, "Frequently Asked Questions"), emptyBox);
    return;
  }

  openModal(safeT("modal_faq_title", {}, "Frequently Asked Questions"), wrapper);
}

function normalizeSupportTicketsList(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.tickets)) return payload.tickets;
  if (Array.isArray(payload?.messages)) return payload.messages;
  if (Array.isArray(payload?.data)) return payload.data;
  return [];
}

function renderSupportTicketsHtml(tickets) {
  if (!Array.isArray(tickets) || !tickets.length) {
    return `<div class="item-card"><p class="hint-text">${escapeHtml(
      safeT("support_empty", {}, "No previous support messages.")
    )}</p></div>`;
  }

  const adminReplyLabel = safeT("support_admin_reply_label", {}, "Admin Reply:");
  const waitingReplyText = safeT("support_waiting_reply", {}, "Waiting for admin reply...");

  return tickets
    .map((ticket) => {
      const msgText = escapeHtml(ticket?.message || ticket?.text || ticket?.content || "");
      const rawStatus = ticket?.status || (ticket?.reply || ticket?.adminReply ? "answered" : "open");
      const statusText = escapeHtml(
        String(rawStatus).toLowerCase() === "answered"
          ? safeT("support_status_answered", {}, "answered")
          : String(rawStatus).toLowerCase() === "open"
            ? safeT("support_status_open", {}, "open")
            : rawStatus
      );
      const dateText = escapeHtml(formatDate(ticket?.createdAt || ticket?.date || ticket?.updatedAt));
      const replyText = ticket?.reply || ticket?.adminReply || ticket?.response || "";

      return `
        <div class="item-card">
          <div class="item-top">
            <span class="pill">${statusText}</span>
            <small class="hint-text">${dateText}</small>
          </div>
          <p class="mt-8" style="margin-bottom:0;white-space:pre-wrap;">${msgText}</p>
          ${
            replyText
              ? `<div class="mt-8" style="padding:8px 10px;border-radius:10px;background:rgba(255,255,255,0.05);">
                  <strong style="font-size:0.82rem;color:var(--accent-secondary);">${escapeHtml(adminReplyLabel)}</strong>
                  <p class="hint-text mt-8" style="margin-bottom:0;white-space:pre-wrap;">${escapeHtml(replyText)}</p>
                </div>`
              : `<p class="hint-text mt-8" style="margin-bottom:0;">${escapeHtml(waitingReplyText)}</p>`
          }
        </div>
      `;
    })
    .join("");
}

export function openSupportModal(apiService, _tgWebApp, _botUsername) {
  const container = document.createElement("div");
  container.style.display = "flex";
  container.style.flexDirection = "column";
  container.style.gap = "12px";

  const desc = document.createElement("p");
  desc.style.fontSize = "0.9rem";
  desc.style.color = "var(--text-muted)";
  desc.textContent = safeT(
    "modal_support_desc",
    {},
    "Write your message to the support team and we will reply as soon as possible."
  );

  const textarea = document.createElement("textarea");
  textarea.className = "modern-input";
  textarea.rows = 4;
  textarea.placeholder = safeT("placeholder_support_msg", {}, "Write your message here...");

  const sendBtn = document.createElement("button");
  sendBtn.type = "button";
  sendBtn.className = "primary-btn full-width";
  sendBtn.textContent = safeT("btn_send_support", {}, "Send Message");

  const historyHeading = document.createElement("h4");
  historyHeading.style.margin = "4px 0 0";
  historyHeading.style.fontSize = "0.92rem";
  historyHeading.textContent = safeT("support_history_title", {}, "Support Messages & Replies");

  const ticketsBox = document.createElement("div");
  ticketsBox.className = "cards-stack";
  ticketsBox.style.maxHeight = "260px";
  ticketsBox.style.overflowY = "auto";
  ticketsBox.innerHTML = `<div class="item-card"><p class="hint-text">${escapeHtml(
    safeT("support_loading", {}, "Loading support messages...")
  )}</p></div>`;

  async function refreshTicketsHistory() {
    if (!apiService || typeof apiService.getSupportTickets !== "function") {
      ticketsBox.innerHTML = `<div class="item-card"><p class="hint-text">${escapeHtml(
        safeT("support_empty", {}, "No previous support messages.")
      )}</p></div>`;
      return;
    }

    try {
      const res = await apiService.getSupportTickets();
      const tickets = normalizeSupportTicketsList(res);
      ticketsBox.innerHTML = renderSupportTicketsHtml(tickets);
    } catch (err) {
      ticketsBox.innerHTML = `<div class="item-card"><p class="hint-text">${escapeHtml(
        err?.message || safeT("support_load_error", {}, "Failed to load support messages.")
      )}</p></div>`;
    }
  }

  sendBtn.addEventListener("click", async () => {
    const msg = textarea.value.trim();
    if (!msg) return;
    sendBtn.disabled = true;
    try {
      if (apiService && typeof apiService.sendSupportTicket === "function") {
        await apiService.sendSupportTicket(msg);
      }
      textarea.value = "";
      showToast(safeT("support_sent", {}, "Your message has been sent."));
      await refreshTicketsHistory();
    } catch (err) {
      showToast(err?.message || safeT("support_sent", {}, "Your message has been sent."));
    } finally {
      sendBtn.disabled = false;
    }
  });

  container.append(desc, textarea, sendBtn, historyHeading, ticketsBox);
  openModal(safeT("modal_support_title", {}, "Support"), container);
  void refreshTicketsHistory();
}

export function updateActiveNavPill(targetBtn) {
  const nav = document.getElementById("bottom-nav");
  const pill = document.getElementById("nav-active-pill");
  const activeBtn = targetBtn || document.querySelector(".bottom-nav .nav-item.active");

  if (!nav || !pill || !activeBtn) return;

  const navRect = nav.getBoundingClientRect();
  const btnRect = activeBtn.getBoundingClientRect();

  if (btnRect.width === 0) return;

  const offsetLeft = btnRect.left - navRect.left;
  pill.style.width = `${btnRect.width}px`;
  pill.style.transform = `translateX(${offsetLeft}px)`;
}

export function setNavBadge(sectionKey, count) {
  if (isAdminTarget(sectionKey) && !canAccessAdminSection()) return;
  setCountBadgeElement(document.getElementById(`badge-${sectionKey}`), count);
}

export function activateSection(sectionName) {
  const safeName = isAdminTarget(sectionName) && !canAccessAdminSection() ? "account" : sectionName;
  const targetSectionId = `section-${safeName}`;

  document.querySelectorAll(".nav-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-section") === safeName);
  });
  document.querySelectorAll(".nav-tab").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === safeName);
  });
  document.querySelectorAll(".nav-item").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-target") === targetSectionId);
  });
  document.querySelectorAll(".tab-section").forEach((sec) => {
    sec.classList.toggle("active", sec.id === targetSectionId);
  });
  document.querySelectorAll(".view-section").forEach((sec) => {
    const isMatch = sec.id === targetSectionId;
    sec.classList.toggle("active-view", isMatch);
    sec.classList.toggle("active", isMatch);
  });
  requestAnimationFrame(() => updateActiveNavPill());
}

export function initNavigation(onSectionChange) {
  const navItems = document.querySelectorAll(".nav-item");
  const sections = document.querySelectorAll(".view-section");

  navItems.forEach((btn) => {
    if (btn.dataset.navBound === "true") return;
    btn.dataset.navBound = "true";

    btn.addEventListener("click", () => {
      const targetId = btn.getAttribute("data-target");
      if (!targetId) return;

      if (isAdminTarget(targetId) && !canAccessAdminSection()) {
        return;
      }

      try {
        window.Telegram?.WebApp?.HapticFeedback?.selectionChanged();
      } catch {
        // تجاهل في حال الفتح خارج تيليجرام
      }

      navItems.forEach((n) => n.classList.remove("active"));
      btn.classList.add("active");
      updateActiveNavPill(btn);

      sections.forEach((sec) => {
        sec.classList.toggle("active-view", sec.id === targetId);
      });

      if (typeof onSectionChange === "function") {
        onSectionChange(targetId);
      }
    });
  });

  if (!window.__uiNavResizeBound) {
    window.__uiNavResizeBound = true;
    window.addEventListener("resize", () => updateActiveNavPill());
  }
  requestAnimationFrame(() => updateActiveNavPill());

  const closeBtn = document.getElementById("modal-close-btn");
  if (closeBtn && closeBtn.dataset.modalCloseBound !== "true") {
    closeBtn.dataset.modalCloseBound = "true";
    closeBtn.addEventListener("click", closeModal);
  }

  const backdrop = document.getElementById("modal-backdrop");
  if (backdrop && backdrop.dataset.modalBackdropBound !== "true") {
    backdrop.dataset.modalBackdropBound = "true";
    backdrop.addEventListener("click", (e) => {
      if (e.target.id === "modal-backdrop") closeModal();
    });
  }
}
