import { SUPPORTED_LANGUAGES, getCurrentLanguage, setLanguage, t } from "/js/language/i18n.js";

let alertTimer = null;
let toastTimer = null;

const TG_ADS_ESSENTIAL_FAQ = [
  {
    q: "كيف يتم شحن الرصيد في TG Ads؟",
    a: "يتم الإيداع عبر شبكة USDT-BEP20 بحد أدنى $10.00 مع إدخال رقم المعاملة (TXID) للمراجعة والتأكيد."
  },
  {
    q: "ما شروط السحب والرسوم المطبقة؟",
    a: "يتم السحب عبر شبكة USDT-TRC20 بحد أدنى $30.00 ورسوم شبكة/معالجة قدرها $3.00 لكل طلب سحب."
  },
  {
    q: "كيف يتم ربط القناة والموافقة عليها؟",
    a: "أضف البوت الرسمي كمشرف في قناتك العامة، وتتم الموافقة تلقائياً للقنوات التي يتجاوز عدد مشتركيها 1,000 مشترك."
  },
  {
    q: "كيف تُحتسب الأرباح ومكافآت الميزانية؟",
    a: "تُضاف الأرباح ومكافآت استهلاك الميزانية وفق السجلات المعتمدة في المحفظة، وتخضع الأرباح لفترة حجز/تأكيد قبل قابليتها للسحب."
  }
];

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeT(key) {
  try {
    return typeof t === "function" ? t(key) : key;
  } catch {
    return key;
  }
}

function toSafeNumber(value, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function roundMoney(value) {
  return Number(toSafeNumber(value, 0).toFixed(2));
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
  const num = toSafeNumber(count, 0);
  if (num > 0) {
    el.textContent = num > 999 ? "999+" : String(Math.floor(num));
    el.classList.remove("hidden");
  } else {
    el.classList.add("hidden");
  }
}

export function formatUsd(amount) {
  return `$${roundMoney(amount).toFixed(2)}`;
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
      label: "مضافة سابقاً",
      badgeClass: "completed"
    };
  }
  if (normalized === "claimable") {
    return {
      key: "claimable",
      label: "جاهزة للمطالبة",
      badgeClass: "approved"
    };
  }
  return {
    key: "pending",
    label: "معلقة",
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
      btn.textContent = label || "✓ تمت الإضافة";
      return;
    }

    if (loading) {
      btn.disabled = true;
      btn.textContent = label || "جاري الإضافة...";
      return;
    }

    btn.disabled = !claimable;
    btn.textContent = label || "إضافة المكافأة إلى الرصيد";
  });
}

export function showBudgetRewardClaimedAlert(claimedAmountUsd, newBalanceUsd = null, campaignTitle = "") {
  const amountText = formatUsd(claimedAmountUsd);
  const titlePart = campaignTitle ? ` لحملة "${String(campaignTitle).trim()}"` : "";
  const hasBalance =
    newBalanceUsd !== null && newBalanceUsd !== undefined && Number.isFinite(Number(newBalanceUsd));
  const balancePart = hasBalance ? ` • رصيدك الحالي: ${formatUsd(newBalanceUsd)}` : "";

  const message = `تمت إضافة مكافأة استهلاك الميزانية (${amountText})${titlePart} إلى رصيدك في TG Ads${balancePart}.`;
  showAlert(message, "success");
  showToast(`🎁 تمت إضافة ${amountText} إلى رصيدك`);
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

  const normalized = rewards.map((item) => {
    const status = String(item?.status || "pending").toLowerCase();
    const rewardAmountUsd = roundMoney(item?.rewardAmountUsd ?? item?.amountUsd ?? 0);
    const rewardPercentage = toSafeNumber(item?.rewardPercentage ?? 0, 0);
    const budgetUsd = roundMoney(item?.budgetUsd ?? item?.budget ?? 0);
    const spentUsd = roundMoney(item?.spentUsd ?? item?.spentBudget ?? 0);

    if (status === "claimed") {
      claimedAmountUsd = roundMoney(claimedAmountUsd + rewardAmountUsd);
      claimedCount += 1;
    } else if (status === "claimable") {
      claimableAmountUsd = roundMoney(claimableAmountUsd + rewardAmountUsd);
      claimableCount += 1;
    } else {
      pendingAmountUsd = roundMoney(pendingAmountUsd + rewardAmountUsd);
      pendingCount += 1;
    }

    return {
      ...item,
      campaignId: String(item?.campaignId || item?.id || ""),
      campaignTitle: String(item?.campaignTitle || item?.title || item?.campaignId || "حملة إعلانية"),
      status,
      rewardAmountUsd,
      rewardPercentage,
      budgetUsd,
      spentUsd
    };
  });

  if (payload?.summary && typeof payload.summary === "object") {
    if (payload.summary.pendingAmountUsd !== undefined) {
      pendingAmountUsd = roundMoney(payload.summary.pendingAmountUsd);
    }
    if (payload.summary.claimableAmountUsd !== undefined) {
      claimableAmountUsd = roundMoney(payload.summary.claimableAmountUsd);
    }
    if (payload.summary.claimedAmountUsd !== undefined) {
      claimedAmountUsd = roundMoney(payload.summary.claimedAmountUsd);
    }
    if (payload.summary.pendingCount !== undefined) {
      pendingCount = toSafeNumber(payload.summary.pendingCount, pendingCount);
    }
    if (payload.summary.claimableCount !== undefined) {
      claimableCount = toSafeNumber(payload.summary.claimableCount, claimableCount);
    }
    if (payload.summary.claimedCount !== undefined) {
      claimedCount = toSafeNumber(payload.summary.claimedCount, claimedCount);
    }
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
    { key: "all", label: `الكل (${normalized.length})` },
    { key: "pending", label: `معلقة (${pendingCount})` },
    { key: "claimable", label: `جاهزة للمطالبة (${claimableCount})` },
    { key: "claimed", label: `مضافة سابقاً (${claimedCount})` }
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

  const rowsHtml =
    filtered.length === 0
      ? `<p class="muted-note">لا توجد مكافآت ميزانية في هذا القسم حالياً.</p>`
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
                      الميزانية: ${escapeHtml(formatUsd(item.budgetUsd))} • المستهلك: ${escapeHtml(
                        formatUsd(item.spentUsd)
                      )}
                    </div>
                  </div>
                  <span class="badge ${escapeHtml(statusUi.badgeClass)}">${escapeHtml(statusUi.label)}</span>
                </div>
                <div class="card-header-row" style="margin-top:8px;align-items:center;">
                  <div>
                    <span>المكافأة: <strong>${escapeHtml(formatUsd(item.rewardAmountUsd))}</strong></span>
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
                          ${escapeHtml(
                            isClaiming ? "جاري الإضافة..." : "إضافة المكافأة إلى الرصيد"
                          )}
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

  const emptyHtml = `<div class="item-card"><p class="hint-text">${escapeHtml(safeT("noData"))}</p></div>`;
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
      : `<span class="badge-soon">${escapeHtml(safeT("soon") || "Soon")}</span>`;

    btn.innerHTML = `<span>${safeFlag} &nbsp; ${safeLabel}</span>${rightBadge}`;

    btn.addEventListener("click", () => {
      const targetLang = lang.active ? lang.code : "en";
      if (typeof setLanguage === "function") {
        setLanguage(targetLang);
      }
      closeModal();
      requestAnimationFrame(() => updateActiveNavPill());
      if (!lang.active) {
        showToast(safeT("lang_not_ready"));
      }
      if (typeof onLanguageChanged === "function") {
        onLanguageChanged(targetLang);
      }
    });

    wrapper.appendChild(btn);
  });

  openModal(safeT("modal_select_lang"), wrapper);
}

export function openFaqModal() {
  const container = document.createElement("div");
  container.className = "cards-stack";
  container.style.gap = "10px";

  if (!TG_ADS_ESSENTIAL_FAQ.length) {
    const emptyBox = document.createElement("div");
    emptyBox.style.padding = "24px 12px";
    emptyBox.style.textAlign = "center";
    emptyBox.style.color = "var(--text-muted)";
    emptyBox.textContent = safeT("modal_faq_empty");
    container.appendChild(emptyBox);
  } else {
    TG_ADS_ESSENTIAL_FAQ.forEach((item) => {
      const card = document.createElement("div");
      card.className = "item-card";

      const questionEl = document.createElement("strong");
      questionEl.textContent = item.q;

      const answerEl = document.createElement("p");
      answerEl.className = "hint-text";
      answerEl.style.marginTop = "6px";
      answerEl.style.marginBottom = "0";
      answerEl.textContent = item.a;

      card.append(questionEl, answerEl);
      container.appendChild(card);
    });
  }

  const titleKey = safeT("modal_faq_title");
  const modalTitle =
    titleKey && titleKey !== "modal_faq_title" ? titleKey : "الأسئلة الشائعة - TG Ads";
  openModal(modalTitle, container);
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
    return `<div class="item-card"><p class="hint-text">لا توجد رسائل دعم سابقة.</p></div>`;
  }

  return tickets
    .map((ticket) => {
      const msgText = escapeHtml(ticket?.message || ticket?.text || ticket?.content || "");
      const statusText = escapeHtml(
        ticket?.status || (ticket?.reply || ticket?.adminReply ? "answered" : "open")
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
                  <strong style="font-size:0.82rem;color:var(--accent-secondary);">رد إدارة TG Ads:</strong>
                  <p class="hint-text mt-8" style="margin-bottom:0;white-space:pre-wrap;">${escapeHtml(replyText)}</p>
                </div>`
              : `<p class="hint-text mt-8" style="margin-bottom:0;">بانتظار رد الإدارة...</p>`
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
  desc.textContent = safeT("modal_support_desc");

  const textarea = document.createElement("textarea");
  textarea.className = "modern-input";
  textarea.rows = 4;
  textarea.placeholder = safeT("placeholder_support_msg");

  const sendBtn = document.createElement("button");
  sendBtn.type = "button";
  sendBtn.className = "primary-btn full-width";
  sendBtn.textContent = safeT("btn_send_support");

  const historyHeading = document.createElement("h4");
  historyHeading.style.margin = "4px 0 0";
  historyHeading.style.fontSize = "0.92rem";
  historyHeading.textContent = "سجل رسائل الدعم والردود";

  const ticketsBox = document.createElement("div");
  ticketsBox.className = "cards-stack";
  ticketsBox.style.maxHeight = "260px";
  ticketsBox.style.overflowY = "auto";
  ticketsBox.innerHTML = `<div class="item-card"><p class="hint-text">جاري تحميل رسائل الدعم...</p></div>`;

  let isSubmitting = false;

  async function refreshTicketsHistory() {
    if (!apiService || typeof apiService.getSupportTickets !== "function") {
      ticketsBox.innerHTML = `<div class="item-card"><p class="hint-text">لا توجد رسائل دعم سابقة.</p></div>`;
      return;
    }

    try {
      const res = await apiService.getSupportTickets();
      const tickets = normalizeSupportTicketsList(res);
      ticketsBox.innerHTML = renderSupportTicketsHtml(tickets);
    } catch (err) {
      ticketsBox.innerHTML = `<div class="item-card"><p class="hint-text">${escapeHtml(
        err?.message || "تعذر تحميل سجل رسائل الدعم."
      )}</p></div>`;
    }
  }

  sendBtn.addEventListener("click", async () => {
    if (isSubmitting) return;
    const msg = textarea.value.trim();
    if (!msg) return;
    isSubmitting = true;
    sendBtn.disabled = true;
    try {
      if (apiService && typeof apiService.sendSupportTicket === "function") {
        await apiService.sendSupportTicket(msg);
      }
      textarea.value = "";
      showToast(safeT("support_sent"));
      await refreshTicketsHistory();
    } catch (err) {
      showToast(err?.message || safeT("support_sent"));
    } finally {
      isSubmitting = false;
      sendBtn.disabled = false;
    }
  });

  container.append(desc, textarea, sendBtn, historyHeading, ticketsBox);
  openModal(safeT("modal_support_title"), container);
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
