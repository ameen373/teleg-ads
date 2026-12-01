import { t, getCurrentLanguage } from "/js/language/i18n.js";
import {
  showToast,
  showAlert,
  formatUsd,
  formatDate,
  getTransactionIcon,
  getTransactionTypeLabel,
  copyToClipboard
} from "/js/modules/ui.js";
import {
  requestApi,
  fetchWalletOverview,
  getDepositHistory,
  getWithdrawalHistory,
  updateTrc20Address,
  createDepositRequest,
  createWithdrawalRequest
} from "/js/modules/api.js";

const STEP_ORDER = [
  { key: "submitted", label: "استلام الطلب" },
  { key: "under_review", label: "المراجعة الأمنية" },
  { key: "trc20_broadcast", label: "الإرسال TRC20" },
  { key: "completed", label: "مكتمل" }
];

const POSITIVE_TX_TYPES = new Set([
  "deposit",
  "earning",
  "referral_commission",
  "campaign_refund"
]);

let activeUserId = null;
let activeBotUsername = "adTelega_bot";
let latestInvitePayload = null;
let latestAdvertiserBalance = 0;

// حالة السجلات عند الطلب فقط — لا يتم عرض أي شيء تلقائياً دون ضغط الزر
let activeHistoryTab = null; // null | "deposits" | "withdrawals"
let cachedDeposits = [];
let cachedWithdrawals = [];
let hasLoadedDeposits = false;
let hasLoadedWithdrawals = false;

export function getAdvertiserAvailableBalance() {
  const num = Number(latestAdvertiserBalance);
  return Number.isFinite(num) ? Math.max(0, num) : 0;
}

export function checkCampaignBudgetAvailability(budgetUsd) {
  const budget = Number(budgetUsd);
  const available = getAdvertiserAvailableBalance();
  if (!Number.isFinite(budget) || budget <= 0) {
    return { ok: false, available, required: 0, shortfall: 0 };
  }
  if (available + 1e-9 < budget) {
    return {
      ok: false,
      available,
      required: budget,
      shortfall: Number((budget - available).toFixed(2))
    };
  }
  return { ok: true, available, required: budget, shortfall: 0 };
}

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
    // تجاهل خطأ الترجمة واستخدام القيمة الاحتياطية
  }
  return fallback;
}

function formatMoney(amount) {
  if (typeof formatUsd === "function") {
    return formatUsd(amount);
  }
  const num = Number(amount ?? 0);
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

function getTxIcon(type) {
  if (typeof getTransactionIcon === "function") {
    return getTransactionIcon(type);
  }
  if (type === "deposit") return "⬇️";
  if (type === "withdrawal") return "⬆️";
  if (type === "earning" || type === "referral_commission") return "💰";
  if (type === "campaign_refund") return "↩️";
  return "•";
}

function getTxLabel(type) {
  if (typeof getTransactionTypeLabel === "function") {
    return getTransactionTypeLabel(type);
  }
  return String(type || "Transaction");
}

function normalizeRefCode(rawId) {
  return String(rawId || "guest")
    .trim()
    .replace(/^ref_/i, "");
}

function resolveBotUsername(getBotUsername) {
  const raw =
    (typeof getBotUsername === "function" ? getBotUsername() : getBotUsername) ||
    latestInvitePayload?.botUsername ||
    activeBotUsername ||
    window.__TELEGA_META__?.botUsername ||
    window.TELEGA_BOT_USERNAME ||
    "adTelega_bot";
  const cleaned = String(raw).replace(/^@/, "").trim() || "adTelega_bot";
  activeBotUsername = cleaned;
  return cleaned;
}

export function buildUnifiedReferralLink(userId, getBotUsername) {
  if (
    latestInvitePayload?.referralLink &&
    (!userId || String(userId) === String(activeUserId))
  ) {
    return latestInvitePayload.referralLink;
  }
  const refCode = normalizeRefCode(userId || activeUserId || "guest");
  const cleanBot = resolveBotUsername(getBotUsername);
  return `https://t.me/${cleanBot}?start=ref_${encodeURIComponent(refCode)}`;
}

function buildReferralShareMessage(referralLink) {
  const headline = safeTranslate(
    "referralShareHeadline",
    "🌟 انضم إلى شبكة Telega.ads وحقق نجاحك الإعلاني!"
  );
  const subline = safeTranslate(
    "referralShareSubline",
    "🚀 استثمر قنواتك أو أطلق حملاتك الإعلانية المستهدفة بكل سهولة."
  );

  const brandWord = "Telega.ads";
  const formattedHeadline = headline.includes(brandWord)
    ? headline.replace(brandWord, `<a href="${escapeHtml(referralLink)}">${brandWord}</a>`)
    : `${escapeHtml(headline)} <a href="${escapeHtml(referralLink)}">${brandWord}</a>`;

  const htmlText =
    latestInvitePayload?.inviteHtml || `${formattedHeadline}\n${escapeHtml(subline)}`;
  const plainText =
    latestInvitePayload?.invitePlainText || `${headline}\n${subline}`;

  return { plainText, htmlText };
}

export function setInvitePayloadCache(invitePayload) {
  if (!invitePayload || typeof invitePayload !== "object") return;
  latestInvitePayload = invitePayload;
  if (invitePayload.botUsername) {
    activeBotUsername =
      String(invitePayload.botUsername).replace(/^@/, "").trim() || activeBotUsername;
  }
}

async function fetchLatestInviteFromServer(userId) {
  try {
    const lang =
      (typeof getCurrentLanguage === "function" ? getCurrentLanguage() : "") ||
      document.documentElement.lang ||
      "ar";
    const targetUserId = userId || activeUserId || "";
    const query = new URLSearchParams({ lang });
    if (targetUserId) {
      query.set("userId", String(targetUserId));
    }
    const data = await requestApi(`/referrals/invite?${query.toString()}`, {
      method: "GET",
      headers: targetUserId ? { "x-user-id": String(targetUserId) } : {}
    });
    if (data?.referralLink) {
      setInvitePayloadCache(data);
      return data;
    }
  } catch {
    // الاعتماد على البناء المحلي الموحّد عند تعذر الاتصال
  }
  return latestInvitePayload;
}

export async function triggerReferralShare(userId, getBotUsername) {
  try {
    const uid = userId || activeUserId || "guest";
    const refCode = normalizeRefCode(uid);
    const cleanBot = resolveBotUsername(getBotUsername);

    if (!latestInvitePayload) {
      await fetchLatestInviteFromServer(uid);
    }

    const referralLink = buildUnifiedReferralLink(uid, cleanBot);
    const { plainText } = buildReferralShareMessage(referralLink);
    const tgWebApp = window.Telegram && window.Telegram.WebApp;
    const chatTypes = ["users", "groups", "supergroups", "channels"];

    if (tgWebApp && typeof tgWebApp.switchInlineQuery === "function") {
      const inlinePayload = `ref_${refCode}`;
      try {
        tgWebApp.switchInlineQuery(inlinePayload, chatTypes);
        return;
      } catch {
        try {
          tgWebApp.switchInlineQuery(inlinePayload);
          return;
        } catch {
          // المتابعة إلى الخيار الاحتياطي
        }
      }
    }

    const fallbackShareUrl = `https://t.me/share/url?url=${encodeURIComponent(
      referralLink
    )}&text=${encodeURIComponent(plainText)}`;

    if (tgWebApp && typeof tgWebApp.openTelegramLink === "function") {
      tgWebApp.openTelegramLink(fallbackShareUrl);
      return;
    }

    window.open(fallbackShareUrl, "_blank", "noopener,noreferrer");
  } catch (err) {
    notify(err?.message || "تعذر مشاركة رابط الإحالة", "error");
  }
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

/**
 * التحكم المنظم في فتح/إغلاق لوحتي الشحن والسحب دون تداخل بصري
 * @param {"deposit" | "withdraw" | null} targetPanel
 */
export function openWalletActionPanel(targetPanel = null) {
  const depositPanel = document.getElementById("wallet-deposit-panel");
  const withdrawPanel = document.getElementById("wallet-withdraw-panel");
  const depositBtn = document.getElementById("btn-toggle-deposit-panel");
  const withdrawBtn = document.getElementById("btn-toggle-withdraw-panel");

  if (!depositPanel || !withdrawPanel) return;

  const isDepositCurrentlyOpen = !depositPanel.classList.contains("hidden");
  const isWithdrawCurrentlyOpen = !withdrawPanel.classList.contains("hidden");

  let nextState = targetPanel;
  if (targetPanel === "deposit" && isDepositCurrentlyOpen) {
    nextState = null;
  } else if (targetPanel === "withdraw" && isWithdrawCurrentlyOpen) {
    nextState = null;
  }

  const showDeposit = nextState === "deposit";
  const showWithdraw = nextState === "withdraw";

  depositPanel.classList.toggle("hidden", !showDeposit);
  withdrawPanel.classList.toggle("hidden", !showWithdraw);

  if (depositBtn) {
    depositBtn.classList.toggle("active", showDeposit);
    depositBtn.setAttribute("aria-expanded", String(showDeposit));
  }
  if (withdrawBtn) {
    withdrawBtn.classList.toggle("active", showWithdraw);
    withdrawBtn.setAttribute("aria-expanded", String(showWithdraw));
  }

  if (showDeposit) {
    depositPanel.scrollIntoView({ behavior: "smooth", block: "nearest" });
  } else if (showWithdraw) {
    withdrawPanel.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
}

function clearHistoryDomBodies() {
  const depBody = document.getElementById("depositsHistoryBody");
  const wdBody = document.getElementById("withdrawalsHistoryBody");
  if (depBody) depBody.innerHTML = "";
  if (wdBody) wdBody.innerHTML = "";
}

/**
 * إخفاء السجلات تماماً وإعادة ضبط الحالة حتى يضغط المستخدم على الزر المطلوب
 * @param {{ clearCache?: boolean }} options
 */
export function hideWalletHistoryPanels(options = {}) {
  const { clearCache = false } = options;
  activeHistoryTab = null;

  if (clearCache) {
    cachedDeposits = [];
    cachedWithdrawals = [];
    hasLoadedDeposits = false;
    hasLoadedWithdrawals = false;
  }

  const depPanel = document.getElementById("wallet-deposits-history-panel");
  const wdPanel = document.getElementById("wallet-withdrawals-history-panel");
  const depBtn = document.getElementById("btn-show-deposits-history");
  const wdBtn = document.getElementById("btn-show-withdrawals-history");

  if (depPanel) depPanel.classList.add("hidden");
  if (wdPanel) wdPanel.classList.add("hidden");

  if (depBtn) {
    depBtn.classList.remove("active");
    depBtn.setAttribute("aria-expanded", "false");
  }
  if (wdBtn) {
    wdBtn.classList.remove("active");
    wdBtn.setAttribute("aria-expanded", "false");
  }

  clearHistoryDomBodies();
}

function renderDepositsTableRows(deposits) {
  const depBody = document.getElementById("depositsHistoryBody");
  if (!depBody) return;

  const noDataLabel = escapeHtml(safeTranslate("noData", "لا توجد سجلات إيداع"));
  if (!Array.isArray(deposits) || deposits.length === 0) {
    depBody.innerHTML = `<tr><td colspan="4">${noDataLabel}</td></tr>`;
    return;
  }

  depBody.innerHTML = deposits
    .map((d) => {
      const amountStr = escapeHtml(formatMoney(d?.amountUsd ?? d?.amount ?? 0));
      const txidStr = escapeHtml(d?.txid || d?.txHash || "");
      const statusStr = escapeHtml(d?.status || "");
      const dateStr = escapeHtml(formatTimestamp(d?.createdAt));
      return `
        <tr>
          <td>${amountStr}</td>
          <td><code>${txidStr}</code></td>
          <td><span class="badge ${statusStr}">${statusStr}</span></td>
          <td>${dateStr}</td>
        </tr>
      `;
    })
    .join("");
}

function renderWithdrawalsTableRows(withdrawals) {
  const wdBody = document.getElementById("withdrawalsHistoryBody");
  if (!wdBody) return;

  const noDataLabel = escapeHtml(safeTranslate("noData", "لا توجد سجلات سحب"));
  if (!Array.isArray(withdrawals) || withdrawals.length === 0) {
    wdBody.innerHTML = `<tr><td colspan="4">${noDataLabel}</td></tr>`;
    return;
  }

  wdBody.innerHTML = withdrawals
    .map((w) => {
      const amountStr = escapeHtml(formatMoney(w?.amountUsd ?? w?.amount ?? 0));
      const netAmountStr = escapeHtml(formatMoney(w?.netAmountUsd ?? 0));
      const addressStr = escapeHtml(w?.trc20Address || w?.trc20WalletAddress || "");
      const statusStr = escapeHtml(w?.status || "");
      return `
        <tr>
          <td>${amountStr}</td>
          <td>${netAmountStr}</td>
          <td><code>${addressStr}</code></td>
          <td><span class="badge ${statusStr}">${statusStr}</span></td>
        </tr>
      `;
    })
    .join("");
}

function renderHistoryLoading(type) {
  const loadingText = escapeHtml(safeTranslate("loading", "جاري التحميل..."));
  if (type === "deposits") {
    const depBody = document.getElementById("depositsHistoryBody");
    if (depBody) {
      depBody.innerHTML = `<tr><td colspan="4">${loadingText}</td></tr>`;
    }
  } else if (type === "withdrawals") {
    const wdBody = document.getElementById("withdrawalsHistoryBody");
    if (wdBody) {
      wdBody.innerHTML = `<tr><td colspan="4">${loadingText}</td></tr>`;
    }
  }
}

async function fetchUserDepositsOnDemand(userId, force = false) {
  if (!force && hasLoadedDeposits) {
    return cachedDeposits;
  }

  const res = await getDepositHistory(userId);
  const list = Array.isArray(res) ? res : res?.deposits || [];
  cachedDeposits = list;
  hasLoadedDeposits = true;
  return list;
}

async function fetchUserWithdrawalsOnDemand(userId, force = false) {
  if (!force && hasLoadedWithdrawals) {
    return cachedWithdrawals;
  }

  const res = await getWithdrawalHistory(userId);
  const list = Array.isArray(res) ? res : res?.withdrawals || [];
  cachedWithdrawals = list;
  hasLoadedWithdrawals = true;
  return list;
}

/**
 * فتح أو تبديل أو إغلاق سجل الإيداعات أو سجل السحوبات عند الضغط على الزر فقط
 * @param {"deposits" | "withdrawals" | null} targetType
 * @param {{ forceRefresh?: boolean }} options
 */
export async function toggleWalletHistory(targetType, options = {}) {
  const { forceRefresh = false } = options;
  const depPanel = document.getElementById("wallet-deposits-history-panel");
  const wdPanel = document.getElementById("wallet-withdrawals-history-panel");
  const depBtn = document.getElementById("btn-show-deposits-history");
  const wdBtn = document.getElementById("btn-show-withdrawals-history");

  if (!targetType) {
    hideWalletHistoryPanels();
    return;
  }

  if (!forceRefresh && activeHistoryTab === targetType) {
    hideWalletHistoryPanels();
    return;
  }

  activeHistoryTab = targetType;
  const showDeposits = targetType === "deposits";
  const showWithdrawals = targetType === "withdrawals";

  if (depPanel) depPanel.classList.toggle("hidden", !showDeposits);
  if (wdPanel) wdPanel.classList.toggle("hidden", !showWithdrawals);

  if (depBtn) {
    depBtn.classList.toggle("active", showDeposits);
    depBtn.setAttribute("aria-expanded", String(showDeposits));
  }
  if (wdBtn) {
    wdBtn.classList.toggle("active", showWithdrawals);
    wdBtn.setAttribute("aria-expanded", String(showWithdrawals));
  }

  const uid = activeUserId || "";
  if (!uid) {
    if (showDeposits) renderDepositsTableRows([]);
    if (showWithdrawals) renderWithdrawalsTableRows([]);
    return;
  }

  renderHistoryLoading(targetType);

  try {
    if (showDeposits) {
      const deposits = await fetchUserDepositsOnDemand(uid, forceRefresh);
      if (activeHistoryTab === "deposits") {
        renderDepositsTableRows(deposits);
        depPanel?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    } else if (showWithdrawals) {
      const withdrawals = await fetchUserWithdrawalsOnDemand(uid, forceRefresh);
      if (activeHistoryTab === "withdrawals") {
        renderWithdrawalsTableRows(withdrawals);
        wdPanel?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    }
  } catch (err) {
    if (showDeposits) renderDepositsTableRows([]);
    if (showWithdrawals) renderWithdrawalsTableRows([]);
    notify(err?.message || "تعذر تحميل السجلات", "error");
  }
}

function bindWalletHistoryButtons() {
  const triggers = document.querySelectorAll("[data-wallet-history-trigger]");
  triggers.forEach((btn) => {
    if (btn.dataset.bound) return;
    btn.dataset.bound = "true";
    btn.addEventListener("click", () => {
      const target = btn.getAttribute("data-wallet-history-trigger");
      toggleWalletHistory(target).catch(() => {});
    });
  });

  const closers = document.querySelectorAll("[data-wallet-history-close]");
  closers.forEach((btn) => {
    if (btn.dataset.bound) return;
    btn.dataset.bound = "true";
    btn.addEventListener("click", () => {
      hideWalletHistoryPanels();
    });
  });
}

function bindWalletActionPanels() {
  const triggers = document.querySelectorAll("[data-wallet-panel-trigger]");
  triggers.forEach((btn) => {
    if (btn.dataset.bound) return;
    btn.dataset.bound = "true";
    btn.addEventListener("click", () => {
      const target = btn.getAttribute("data-wallet-panel-trigger");
      openWalletActionPanel(target);
    });
  });

  const closers = document.querySelectorAll("[data-wallet-panel-close]");
  closers.forEach((btn) => {
    if (btn.dataset.bound) return;
    btn.dataset.bound = "true";
    btn.addEventListener("click", () => {
      openWalletActionPanel(null);
    });
  });
}

function bindFormSubmit(formId, handler) {
  const form = document.getElementById(formId);
  if (!form || form.dataset.bound) return;
  form.dataset.bound = "true";
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;
    try {
      await handler(form);
    } catch (err) {
      notify(err?.message || "حدث خطأ أثناء تنفيذ العملية", "error");
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });
}

function renderBalances(wallet) {
  if (!wallet) return;

  const advBalance = wallet.advertiserBalance ?? wallet.balanceUsd ?? 0;
  const pubBalance = wallet.publisherBalance ?? wallet.availableEarningsUsd ?? 0;
  latestAdvertiserBalance = Number.isFinite(Number(advBalance)) ? Number(advBalance) : 0;

  const advEl = document.getElementById("advertiser-balance");
  const pubEl = document.getElementById("publisher-balance");
  if (advEl) advEl.textContent = formatMoney(advBalance);
  if (pubEl) pubEl.textContent = formatMoney(pubBalance);

  const wizardAdvBalanceEl = document.getElementById("wizard-advertiser-balance");
  if (wizardAdvBalanceEl) {
    wizardAdvBalanceEl.textContent = formatMoney(advBalance);
  }

  const campaignWalletDisplay = document.getElementById("campaign-wallet-balance-display");
  if (campaignWalletDisplay) {
    campaignWalletDisplay.textContent = `${formatMoney(advBalance)} USDT`;
  }

  const balanceMap = {
    statBalanceUsd: wallet.balanceUsd ?? advBalance,
    statAvailableEarningsUsd: wallet.availableEarningsUsd ?? pubBalance,
    statPendingEarningsUsd: wallet.pendingEarningsUsd ?? 0,
    statTotalEarnedUsd: wallet.totalEarnedUsd ?? 0,
    statTotalSpentUsd: wallet.totalSpentUsd ?? 0,
    statReferralEarningsUsd: wallet.referralEarningsUsd ?? wallet.totalReferralEarnings ?? 0
  };

  Object.entries(balanceMap).forEach(([elementId, amount]) => {
    const el = document.getElementById(elementId);
    if (el) {
      el.textContent = formatMoney(amount ?? 0);
    }
  });

  const trcInput = document.getElementById("trc20AddressInput");
  if (trcInput && document.activeElement !== trcInput && wallet.trc20WalletAddress) {
    trcInput.value = wallet.trc20WalletAddress;
  }

  try {
    window.dispatchEvent(
      new CustomEvent("telega:wallet-updated", {
        detail: { advertiserBalance: latestAdvertiserBalance, wallet }
      })
    );
  } catch {
    // تجاهل أخطاء الحدث
  }
}

function renderTransactionsList(transactions) {
  const txListEl = document.getElementById("transactions-list");
  if (!txListEl) return;

  const txs = Array.isArray(transactions) ? transactions : [];
  if (!txs.length) {
    txListEl.innerHTML = `<div class="muted-label">—</div>`;
    return;
  }

  txListEl.innerHTML = txs
    .map(
      (tx) => `
      <div class="list-item">
        <div class="item-top">
          <strong>${escapeHtml(tx.type || "")} (${escapeHtml(tx.walletType || "")})</strong>
          <span class="pill">${escapeHtml(formatMoney(tx.amount ?? tx.amountUsd ?? 0))}</span>
        </div>
        <div class="muted-label" style="font-size:0.8rem;margin-top:4px;">
          ${escapeHtml(tx.network || "")} — ${escapeHtml(tx.status || "")}
        </div>
      </div>
    `
    )
    .join("");
}

function renderRecentTransactions(transactions) {
  const container = document.getElementById("recentTransactionsList");
  if (!container) return;

  const noDataLabel = escapeHtml(safeTranslate("noData", "لا توجد بيانات"));

  if (!Array.isArray(transactions) || transactions.length === 0) {
    container.innerHTML = `<p class="muted-note">${noDataLabel}</p>`;
    return;
  }

  container.innerHTML = transactions
    .slice(0, 10)
    .map((tx) => {
      const icon = escapeHtml(getTxIcon(tx?.type));
      const label = escapeHtml(getTxLabel(tx?.type));
      const sign = POSITIVE_TX_TYPES.has(tx?.type) ? "+" : "-";
      const status = escapeHtml(tx?.status || "");
      const notesPart = tx?.notes ? `${escapeHtml(tx.notes)} • ` : "";
      const dateStr = escapeHtml(formatTimestamp(tx?.createdAt));
      const amountStr = escapeHtml(formatMoney(tx?.amountUsd ?? tx?.amount ?? 0));

      return `
        <div class="tx-item">
          <div class="tx-left">
            <div class="tx-icon" aria-hidden="true">${icon}</div>
            <div>
              <div class="tx-title">${label}</div>
              <div class="tx-sub">${notesPart}${dateStr}</div>
            </div>
          </div>
          <div class="tx-right">
            <div><strong>${sign}${amountStr}</strong></div>
            <span class="badge ${status}">${status}</span>
          </div>
        </div>
      `;
    })
    .join("");
}

function renderWithdrawalTracker(withdrawals) {
  const container = document.getElementById("withdrawalTrackerContainer");
  if (!container) return;

  const noDataLabel = escapeHtml(safeTranslate("noData", "لا توجد بيانات"));

  if (!Array.isArray(withdrawals) || withdrawals.length === 0) {
    container.innerHTML = `<p class="muted-note">${noDataLabel}</p>`;
    return;
  }

  const netLabel = escapeHtml(safeTranslate("netReceiveLabel", "الصافي:"));

  container.innerHTML = withdrawals
    .slice(0, 5)
    .map((wd) => {
      const currentIdx = STEP_ORDER.findIndex((s) => s.key === wd?.step);
      const stepsHtml = STEP_ORDER.map((stepObj, idx) => {
        let cls = "step-pill";
        if (wd?.status === "completed" || (currentIdx !== -1 && idx < currentIdx)) {
          cls += " done";
        } else if (idx === currentIdx) {
          cls += " current";
        }
        return `<div class="${cls}">${escapeHtml(stepObj.label)}</div>`;
      }).join("");

      const status = escapeHtml(wd?.status || "");
      const amountStr = escapeHtml(formatMoney(wd?.amountUsd ?? wd?.amount ?? 0));
      const netAmountStr = escapeHtml(formatMoney(wd?.netAmountUsd ?? 0));
      const addressStr = escapeHtml(wd?.trc20Address || wd?.trc20WalletAddress || "");
      const dateStr = escapeHtml(formatTimestamp(wd?.createdAt));

      return `
        <div class="tracker-item">
          <div class="card-header-row">
            <strong>${amountStr} (${netLabel} ${netAmountStr})</strong>
            <span class="badge ${status}">${status}</span>
          </div>
          <div class="tx-sub">TRC20: ${addressStr} • ${dateStr}</div>
          <div class="tracker-steps">${stepsHtml}</div>
        </div>
      `;
    })
    .join("");
}

export async function refreshWallet(userId, referredBy = "") {
  try {
    if (!userId) return null;
    activeUserId = userId;

    const data = await fetchWalletOverview(userId, referredBy);
    if (!data) return null;

    if (data.botUsername) {
      activeBotUsername =
        String(data.botUsername).replace(/^@/, "") || activeBotUsername;
    }
    if (data.referral) {
      setInvitePayloadCache(data.referral);
    }

    if (data.rules && data.rules.depositAddress) {
      const depAddrInput = document.getElementById("depositAddressInput");
      if (depAddrInput) {
        depAddrInput.value = data.rules.depositAddress;
      }
    }

    if (Array.isArray(data.deposits)) {
      cachedDeposits = data.deposits;
      hasLoadedDeposits = true;
    }
    if (Array.isArray(data.withdrawals)) {
      cachedWithdrawals = data.withdrawals;
      hasLoadedWithdrawals = true;
    }

    renderBalances(data.wallet);
    renderTransactionsList(data.recentTransactions || data.transactions || []);
    renderRecentTransactions(data.recentTransactions || []);
    renderWithdrawalTracker(data.withdrawals || []);

    if (activeHistoryTab === "deposits") {
      renderDepositsTableRows(cachedDeposits);
    } else if (activeHistoryTab === "withdrawals") {
      renderWithdrawalsTableRows(cachedWithdrawals);
    } else {
      hideWalletHistoryPanels();
    }

    return data;
  } catch (err) {
    notify(err?.message || "تعذر تحديث بيانات المحفظة", "error");
    return null;
  }
}

export async function loadAndRenderWallet(userId) {
  return refreshWallet(userId);
}

export function bindReferralEvents(getUserId, getBotUsername) {
  if (getBotUsername) {
    resolveBotUsername(getBotUsername);
  }

  const shareButtons = [
    document.getElementById("shareReferralLinkBtn"),
    ...document.querySelectorAll('[data-action="share-referral"]')
  ].filter(Boolean);

  shareButtons.forEach((btn) => {
    if (btn.dataset.bound) return;
    btn.dataset.bound = "true";
    btn.addEventListener("click", async () => {
      const uid =
        (typeof getUserId === "function" ? getUserId() : getUserId) || activeUserId;
      await triggerReferralShare(uid, getBotUsername);
    });
  });
}

export function bindWalletEvents(getUserId, onRefresh, getBotUsername = "") {
  const resolveUserId = () =>
    (typeof getUserId === "function" ? getUserId() : getUserId) || activeUserId;
  const triggerRefresh = async () => {
    if (typeof onRefresh === "function") {
      await onRefresh();
    } else if (resolveUserId()) {
      await refreshWallet(resolveUserId());
    }
  };

  bindWalletActionPanels();
  bindWalletHistoryButtons();
  bindReferralEvents(resolveUserId, getBotUsername);

  const refreshBtn = document.getElementById("refreshWalletBtn");
  if (refreshBtn && !refreshBtn.dataset.bound) {
    refreshBtn.dataset.bound = "true";
    refreshBtn.addEventListener("click", () => {
      triggerRefresh().catch(() => {});
    });
  }

  const copyBtn = document.getElementById("copyDepositAddressBtn");
  if (copyBtn && !copyBtn.dataset.bound) {
    copyBtn.dataset.bound = "true";
    copyBtn.addEventListener("click", async () => {
      try {
        const addr = document.getElementById("depositAddressInput")?.value || "";
        if (!addr) return;
        if (typeof copyToClipboard === "function") {
          await copyToClipboard(addr);
        } else if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
          await navigator.clipboard.writeText(addr);
        }
        notify(safeTranslate("copied", "Copied"), "success");
      } catch (err) {
        notify(err?.message || "تعذر نسخ العنوان", "error");
      }
    });
  }

  const modal = document.getElementById("depositInstructionsModal");
  const openBtn = document.getElementById("openDepositInstructionsBtn");
  const closeBtn = document.getElementById("closeDepositInstructionsBtn");

  if (openBtn && modal && !openBtn.dataset.bound) {
    openBtn.dataset.bound = "true";
    openBtn.addEventListener("click", () => modal.classList.remove("hidden"));
  }

  if (closeBtn && modal && !closeBtn.dataset.bound) {
    closeBtn.dataset.bound = "true";
    closeBtn.addEventListener("click", () => modal.classList.add("hidden"));
  }

  const withdrawAmountInput = document.getElementById("withdrawAmountInput");
  const netPreview = document.getElementById("withdrawNetPreview");
  if (withdrawAmountInput && netPreview && !withdrawAmountInput.dataset.bound) {
    withdrawAmountInput.dataset.bound = "true";
    withdrawAmountInput.addEventListener("input", () => {
      const val = Number(withdrawAmountInput.value);
      const net = Number.isFinite(val) && val > 3 ? val - 3 : 0;
      netPreview.textContent = formatMoney(net);
    });
  }

  bindFormSubmit("saveTrc20Form", async () => {
    const uid = resolveUserId();
    const address = document.getElementById("trc20AddressInput")?.value.trim() || "";
    if (!address) {
      throw new Error("يرجى إدخال عنوان محفظة USDT - TRC20 صحيح");
    }
    await updateTrc20Address(uid, address);
    notify("تم حفظ عنوان محفظة USDT - TRC20 بنجاح", "success");
    await triggerRefresh();
  });

  bindFormSubmit("depositForm", async (form) => {
    const uid = resolveUserId();
    const amountUsd = Number(document.getElementById("depositAmountInput")?.value);
    const txid = document.getElementById("depositTxidInput")?.value.trim() || "";
    if (!Number.isFinite(amountUsd) || amountUsd < 10) {
      throw new Error("الحد الأدنى للشحن هو $10.00 عبر USDT - BEP20");
    }
    if (!txid) {
      throw new Error("يرجى إدخال رقم المعاملة (TXID)");
    }
    await createDepositRequest(uid, amountUsd, txid);
    hasLoadedDeposits = false;
    form.reset();
    openWalletActionPanel(null);
    notify("تم إرسال طلب الإيداع للمراجعة الإدارية بنجاح", "success");
    await triggerRefresh();
  });

  bindFormSubmit("withdrawForm", async (form) => {
    const uid = resolveUserId();
    const amountUsd = Number(document.getElementById("withdrawAmountInput")?.value);
    const trc20Address = document.getElementById("trc20AddressInput")?.value.trim() || "";
    if (!trc20Address) {
      throw new Error("يرجى حفظ عنوان محفظة USDT - TRC20 أولاً");
    }
    if (!Number.isFinite(amountUsd) || amountUsd < 30) {
      throw new Error("الحد الأدنى للسحب هو $30.00 عبر USDT - TRC20");
    }
    await createWithdrawalRequest(uid, amountUsd, trc20Address);
    hasLoadedWithdrawals = false;
    form.reset();
    if (netPreview) netPreview.textContent = "$0.00";
    openWalletActionPanel(null);
    notify("تم تسجيل طلب السحب عبر USDT - TRC20 بنجاح", "success");
    await triggerRefresh();
  });
}

export function initWalletModule(ctx) {
  const uid = ctx && typeof ctx === "object" && ctx.userId ? String(ctx.userId) : "";
  if (uid) {
    activeUserId = uid;
  }
  if (ctx && typeof ctx === "object" && ctx.botUsername) {
    resolveBotUsername(ctx.botUsername);
  }
  if (ctx && typeof ctx === "object" && ctx.user) {
    renderBalances(ctx.user);
  }

  hideWalletHistoryPanels();
  bindWalletEvents(
    () => activeUserId || uid,
    () => (activeUserId || uid ? refreshWallet(activeUserId || uid) : Promise.resolve(null)),
    () => activeBotUsername
  );

  const walletNavBtn = document.querySelector('[data-target="section-wallet"]');
  if (walletNavBtn && !walletNavBtn.dataset.walletRefreshBound) {
    walletNavBtn.dataset.walletRefreshBound = "true";
    walletNavBtn.addEventListener("click", () => {
      hideWalletHistoryPanels();
      if (ctx && typeof ctx === "object" && ctx.user) {
        renderBalances(ctx.user);
      }
      const targetUid = activeUserId || uid;
      if (targetUid) {
        refreshWallet(targetUid).catch(() => {});
      }
    });
  }

  return {
    openPanel: openWalletActionPanel,
    openHistory: toggleWalletHistory,
    hideHistory: hideWalletHistoryPanels,
    renderWallet: () =>
      activeUserId || uid ? refreshWallet(activeUserId || uid) : Promise.resolve(null)
  };
}

export async function initWalletAndReferralModule(userInternalId, botUsername, referredBy = "") {
  activeUserId = userInternalId;
  if (botUsername) {
    resolveBotUsername(botUsername);
  }
  const getUid = () => activeUserId || userInternalId;
  const doRefresh = () => refreshWallet(getUid(), referredBy);

  hideWalletHistoryPanels();
  bindWalletEvents(getUid, doRefresh, () => activeBotUsername);

  if (!userInternalId) {
    return null;
  }

  try {
    await fetchLatestInviteFromServer(userInternalId);
    return await doRefresh();
  } catch {
    return null;
  }
}
