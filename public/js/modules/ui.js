import { SUPPORTED_LANGUAGES, getCurrentLanguage, setLanguage, t } from "/js/language/i18n.js";

let alertTimer = null;
let toastTimer = null;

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
    withdrawal_fee: "🧾"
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
    withdrawal_fee: "tx_withdrawal_fee"
  };
  const fallbackMap = {
    deposit: "إيداع USDT - BEP20",
    withdrawal: "سحب USDT - TRC20",
    earning: "ربح مكتسب",
    referral_commission: "عمولة إحالة (10%)",
    campaign_spend: "صرف حملة إعلانية",
    campaign_refund: "استرداد ميزانية حملة",
    withdrawal_fee: "رسوم سحب"
  };
  const i18nKey = keyMap[type];
  if (i18nKey) {
    const translated = safeT(i18nKey);
    if (translated && translated !== i18nKey) return translated;
  }
  return fallbackMap[type] || String(type || "");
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
  const emptyBox = document.createElement("div");
  emptyBox.style.padding = "28px 12px";
  emptyBox.style.textAlign = "center";
  emptyBox.style.color = "var(--text-muted)";
  emptyBox.textContent = safeT("modal_faq_empty");
  openModal(safeT("modal_faq_title"), emptyBox);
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
                  <strong style="font-size:0.82rem;color:var(--accent-secondary);">رد الإدارة:</strong>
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
    const msg = textarea.value.trim();
    if (!msg) return;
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
