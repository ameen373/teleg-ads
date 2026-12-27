// public/js/modules/wallet.js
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
  fetchLiveStats,
  fetchWalletOverview,
  getDepositHistory,
  getWithdrawalHistory,
  updateTrc20Address,
  createDepositRequest,
  createWithdrawalRequest
} from "/js/modules/api.js";

const STEP_ORDER = [
  { key: "submitted", labelKey: "withdrawStepSubmitted", fallback: "Request Received" },
  { key: "under_review", labelKey: "withdrawStepUnderReview", fallback: "Security Review" },
  { key: "trc20_broadcast", labelKey: "withdrawStepTrc20Broadcast", fallback: "TRC20 Broadcast" },
  { key: "completed", labelKey: "withdrawStepCompleted", fallback: "Completed" }
];

const TERMINAL_NEGATIVE_STATUSES = new Set([
  "rejected",
  "failed",
  "cancelled",
  "canceled"
]);

const POSITIVE_TX_TYPES = new Set([
  "deposit",
  "earning",
  "referral_commission",
  "campaign_refund",
  "budget_reward"
]);

const LIVE_STATS_POLL_INTERVAL_MS = 60 * 1000;
const DEFAULT_WITHDRAWAL_FEE_USD = 3;
const DEFAULT_MIN_WITHDRAWAL_USD = 30;
const DEFAULT_BOT_USERNAME = "TGAds_bot";
const FORCE_SYNC_OPTIONS = Object.freeze({ forceSync: true });
const LIGHT_SYNC_OPTIONS = Object.freeze({ forceSync: false });

let activeUserId = null;
let activeBotUsername = DEFAULT_BOT_USERNAME;
let latestInvitePayload = null;
let latestAdvertiserBalance = 0;
let latestWalletSnapshot = null;
let activeWalletRules = {
  withdrawalFeeUsd: DEFAULT_WITHDRAWAL_FEE_USD,
  minWithdrawalUsd: DEFAULT_MIN_WITHDRAWAL_USD
};
let liveStatsIntervalId = null;
let liveStatsVisibilityBound = false;
let externalWalletEventBound = false;
let pendingReleaseModalBound = false;
let budgetRewardCardBound = false;
let liveStatsInFlightPromise = null;
let liveStatsInFlightUserId = "";
let walletRefreshInFlightPromise = null;
let walletRefreshInFlightKey = "";
let walletModuleInitialized = false;
let walletAndReferralInitializedForUser = "";

// حالة السجلات عند الطلب فقط — لا يتم عرض أي شيء تلقائياً دون ضغط الزر
let activeHistoryTab = null; // null | "deposits" | "withdrawals"
let cachedDeposits = [];
let cachedWithdrawals = [];
let hasLoadedDeposits = false;
let hasLoadedWithdrawals = false;

// حالة مكافآت استهلاك الميزانية للمعلن
let activeBudgetRewardFilter = "all"; // "all" | "pending" | "claimable" | "claimed"
let latestBudgetRewardsPayload = null;
let claimingCampaignIds = new Set();

export function getAdvertiserAvailableBalance() {
  if (latestWalletSnapshot && typeof latestWalletSnapshot === "object") {
    const breakdown = computeWalletBreakdown(latestWalletSnapshot);
    const num = Number(breakdown.unifiedBalance);
    return Number.isFinite(num) ? Math.max(0, num) : 0;
  }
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

function resolveWithdrawalFeeUsd(rules = activeWalletRules) {
  const rawFee = Number(rules?.withdrawalFeeUsd);
  return Number.isFinite(rawFee) && rawFee >= 0 ? rawFee : DEFAULT_WITHDRAWAL_FEE_USD;
}

function resolveMinWithdrawalUsd(rules = activeWalletRules) {
  const rawMin = Number(rules?.minWithdrawalUsd);
  return Number.isFinite(rawMin) && rawMin > 0 ? rawMin : DEFAULT_MIN_WITHDRAWAL_USD;
}

function updateWalletRulesCache(rules) {
  if (!rules || typeof rules !== "object") return;
  activeWalletRules = {
    ...activeWalletRules,
    ...rules,
    withdrawalFeeUsd: resolveWithdrawalFeeUsd(rules),
    minWithdrawalUsd: resolveMinWithdrawalUsd(rules)
  };
}

function updateWithdrawNetPreview(amountValue, rules = activeWalletRules) {
  const netPreview = document.getElementById("withdrawNetPreview");
  if (!netPreview) return;
  const val = Number(amountValue);
  const feeUsd = resolveWithdrawalFeeUsd(rules);
  const net = Number.isFinite(val) && val > feeUsd ? Number((val - feeUsd).toFixed(2)) : 0;
  netPreview.textContent = formatMoney(net);
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeTranslate(key, fallback = "", params = null) {
  try {
    if (typeof t === "function") {
      const result = params ? t(key, params) : t(key);
      if (typeof result === "string" && result.trim() !== "" && result !== key) {
        return result;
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
  if (type === "budget_reward") return "🎁";
  return "•";
}

function getTxLabel(type) {
  if (type === "budget_reward") {
    return safeTranslate("budgetRewardTxLabel", "Budget Consumption Reward");
  }
  if (typeof getTransactionTypeLabel === "function") {
    return getTransactionTypeLabel(type);
  }
  return String(type || "Transaction");
}

function getStatusLabel(status) {
  const normalized = String(status || "").trim().toLowerCase();
  if (!normalized) return "";
  const statusKeyMap = {
    pending: { key: "statusPending", fallback: "Pending" },
    processing: { key: "statusProcessing", fallback: "Processing" },
    approved: { key: "statusApproved", fallback: "Approved" },
    completed: { key: "statusCompleted", fallback: "Completed" },
    rejected: { key: "statusRejected", fallback: "Rejected" },
    failed: { key: "statusFailed", fallback: "Failed" },
    cancelled: { key: "statusCancelled", fallback: "Cancelled" },
    canceled: { key: "statusCancelled", fallback: "Cancelled" },
    claimed: { key: "rewardStatusClaimed", fallback: "Claimed" },
    claimable: { key: "rewardStatusClaimable", fallback: "Claimable" }
  };
  const entry = statusKeyMap[normalized];
  if (entry) {
    return safeTranslate(entry.key, entry.fallback);
  }
  return String(status);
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
    window.__TGADS_META__?.botUsername ||
    window.TGADS_BOT_USERNAME ||
    DEFAULT_BOT_USERNAME;
  const cleaned = String(raw).replace(/^@/, "").trim() || DEFAULT_BOT_USERNAME;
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

export function renderReferralLinkInput(userId = "", getBotUsername = "") {
  const input = document.getElementById("referralLinkInput");
  if (!input) return;
  const uid = userId || activeUserId || "";
  input.value = buildUnifiedReferralLink(uid, getBotUsername);
}

function buildReferralShareMessage(referralLink) {
  const cleanLink = String(referralLink || "").trim();
  return { plainText: "", htmlText: cleanLink };
}

export function setInvitePayloadCache(invitePayload) {
  if (!invitePayload || typeof invitePayload !== "object") return;
  latestInvitePayload = invitePayload;
  if (invitePayload.botUsername) {
    activeBotUsername =
      String(invitePayload.botUsername).replace(/^@/, "").trim() || activeBotUsername;
  }
  renderReferralLinkInput(activeUserId || "", activeBotUsername);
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
    buildReferralShareMessage(referralLink);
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

    const fallbackShareUrl = `https://t.me/share/url?url=${encodeURIComponent(referralLink)}`;

    if (tgWebApp && typeof tgWebApp.openTelegramLink === "function") {
      tgWebApp.openTelegramLink(fallbackShareUrl);
      return;
    }

    window.open(fallbackShareUrl, "_blank", "noopener,noreferrer");
  } catch (err) {
    notify(err?.message || safeTranslate("shareReferralFailed", "Unable to share referral link"), "error");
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

function setToggleButtonState(btn, expanded) {
  if (!btn) return;
  btn.classList.toggle("active", expanded);
  btn.setAttribute("aria-expanded", String(expanded));
}

function setAccordionState(accordionId, isOpen) {
  const accordion = document.getElementById(accordionId);
  if (!accordion) return;
  accordion.classList.toggle("is-open", Boolean(isOpen));
}

function normalizeBindingKey(bindingKey = "bound") {
  const clean = String(bindingKey || "bound")
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, "-")
    .replace(/^-+|-+$/g, "");
  return clean || "bound";
}

function hasDatasetBinding(el, bindingKey) {
  if (!el || !el.dataset) return false;
  const normalized = normalizeBindingKey(bindingKey);
  const camelKey = normalized.replace(/-([a-zA-Z0-9])/g, (_, ch) => ch.toUpperCase());
  return Boolean(el.dataset[camelKey] || el.getAttribute(`data-${normalized}`));
}

function setDatasetBinding(el, bindingKey) {
  if (!el || !el.dataset) return;
  const normalized = normalizeBindingKey(bindingKey);
  const camelKey = normalized.replace(/-([a-zA-Z0-9])/g, (_, ch) => ch.toUpperCase());
  el.dataset[camelKey] = "true";
}

function bindOnceClick(el, onClick, options = {}) {
  if (!el || typeof onClick !== "function") return;
  const {
    bindingKey = "bound-click-trigger",
    preventDefault = false,
    stopPropagation = false
  } = typeof options === "string" ? { bindingKey: options } : options || {};

  if (hasDatasetBinding(el, bindingKey)) return;
  setDatasetBinding(el, bindingKey);

  el.addEventListener("click", (event) => {
    if (preventDefault) {
      event.preventDefault();
    }
    if (stopPropagation) {
      event.stopPropagation();
    }
    onClick(event, el);
  });
}

function bindDelegatedToggleButtons(selector, getTargetValue, onTrigger, options = {}) {
  const {
    bindingKey = "bound-toggle-trigger",
    preventDefault = false,
    stopPropagation = false
  } = typeof options === "string" ? { bindingKey: options } : options || {};

  document.querySelectorAll(selector).forEach((btn) => {
    bindOnceClick(
      btn,
      (event, currentBtn) => {
        const target = getTargetValue ? getTargetValue(currentBtn) : null;
        onTrigger(target, event, currentBtn);
      },
      { bindingKey, preventDefault, stopPropagation }
    );
  });
}

function toFiniteNumber(val, fallback = 0) {
  const num = Number(val);
  return Number.isFinite(num) ? num : fallback;
}

function computeWalletBreakdown(wallet = {}) {
  const w = wallet && typeof wallet === "object" ? wallet : {};
  const breakdownObj =
    w.pendingReleaseBreakdown && typeof w.pendingReleaseBreakdown === "object"
      ? w.pendingReleaseBreakdown
      : null;

  const adBalance = toFiniteNumber(
    w.advertiserBalance ?? w.balanceUsd ?? w.adBalanceUsd ?? 0,
    0
  );
  const availableEarnings = toFiniteNumber(
    w.availableEarningsUsd ?? w.publisherBalance ?? 0,
    0
  );

  const rawUnified = Number(w.unifiedBalance);
  const unifiedBalance = Number.isFinite(rawUnified)
    ? rawUnified
    : Number((adBalance + availableEarnings).toFixed(2));

  const pendingReferralEarnings = toFiniteNumber(
    breakdownObj?.referralEarnings ??
      w.pendingReferralEarningsUsd ??
      w.pendingReferralUsd ??
      w.referralPendingUsd ??
      0,
    0
  );
  const pendingChannelEarnings = toFiniteNumber(
    breakdownObj?.channelsEarnings ??
      w.pendingChannelEarningsUsd ??
      w.pendingEarningsUsd ??
      w.channelPendingEarningsUsd ??
      0,
    0
  );

  const rawPendingTotal = Number(
    breakdownObj?.total ??
      w.pendingReleaseTotalUsd ??
      w.pendingReleaseUsd ??
      w.totalPendingUsd
  );
  const pendingReleaseTotal = Number.isFinite(rawPendingTotal)
    ? rawPendingTotal
    : Number((pendingReferralEarnings + pendingChannelEarnings).toFixed(2));

  return {
    adBalance,
    availableEarnings,
    unifiedBalance,
    pendingReferralEarnings,
    pendingChannelEarnings,
    pendingReleaseTotal
  };
}

function syncPendingReleaseModalValues(wallet = latestWalletSnapshot) {
  const breakdown = computeWalletBreakdown(wallet);
  const refEl =
    document.getElementById("pendingReferralEarningsUsd") ||
    document.getElementById("pendingReleaseReferralAmount");
  const chEl =
    document.getElementById("pendingChannelsEarningsUsd") ||
    document.getElementById("pendingReleaseChannelAmount");
  const totalEl =
    document.getElementById("pendingReleaseTotalUsd") ||
    document.getElementById("pendingReleaseTotalAmount");

  if (refEl) refEl.textContent = formatMoney(breakdown.pendingReferralEarnings);
  if (chEl) chEl.textContent = formatMoney(breakdown.pendingChannelEarnings);
  if (totalEl) totalEl.textContent = formatMoney(breakdown.pendingReleaseTotal);
}

export function openPendingReleaseModal() {
  const modal = document.getElementById("pending-release-modal");
  if (!modal) return;
  syncPendingReleaseModalValues(latestWalletSnapshot);
  modal.classList.remove("hidden");
  modal.setAttribute("aria-hidden", "false");
}

export function closePendingReleaseModal() {
  const modal = document.getElementById("pending-release-modal");
  if (!modal) return;
  modal.classList.add("hidden");
  modal.setAttribute("aria-hidden", "true");
}

function bindPendingReleaseModalEvents() {
  if (pendingReleaseModalBound || typeof document === "undefined") return;
  pendingReleaseModalBound = true;

  const openBtn = document.getElementById("btn-open-pending-release-modal");
  const modal = document.getElementById("pending-release-modal");
  const closeBtn = document.getElementById("btn-close-pending-release-modal");

  if (openBtn) {
    openBtn.addEventListener("click", (e) => {
      e.preventDefault();
      openPendingReleaseModal();
    });
  }

  if (closeBtn) {
    closeBtn.addEventListener("click", (e) => {
      e.preventDefault();
      closePendingReleaseModal();
    });
  }

  if (modal) {
    modal.addEventListener("click", (e) => {
      if (e.target === modal) {
        closePendingReleaseModal();
      }
    });
  }
}

export function toggleBudgetRewardCard(forceState = null) {
  const card = document.getElementById("wallet-budget-rewards-card");
  const toggleBtn = document.getElementById("btn-toggle-budget-rewards-card");
  const body = document.getElementById("wallet-budget-rewards-body");
  if (!card || !body) return false;

  const isCurrentlyOpen = !body.classList.contains("hidden") && card.classList.contains("is-open");
  const nextOpen = typeof forceState === "boolean" ? forceState : !isCurrentlyOpen;

  body.classList.toggle("hidden", !nextOpen);
  card.classList.toggle("is-open", nextOpen);

  if (toggleBtn) {
    toggleBtn.setAttribute("aria-expanded", String(nextOpen));
  }

  return nextOpen;
}

function bindBudgetRewardCardToggle(triggerRefresh) {
  if (budgetRewardCardBound || typeof document === "undefined") return;
  budgetRewardCardBound = true;

  const toggleBtn = document.getElementById("btn-toggle-budget-rewards-card");
  const refreshBtn = document.getElementById("refreshBudgetRewardsBtn");

  toggleBudgetRewardCard(false);

  const handleBudgetRewardToggle = () => {
    const isNowOpen = toggleBudgetRewardCard();
    if (isNowOpen) {
      openWalletActionPanel(null);
      const card = document.getElementById("wallet-budget-rewards-card");
      card?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  };

  if (toggleBtn) {
    toggleBtn.addEventListener("click", (event) => {
      if (refreshBtn && (event.target === refreshBtn || refreshBtn.contains(event.target))) {
        return;
      }
      handleBudgetRewardToggle();
    });

    toggleBtn.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      if (refreshBtn && (event.target === refreshBtn || refreshBtn.contains(event.target))) {
        return;
      }
      event.preventDefault();
      handleBudgetRewardToggle();
    });
  }

  if (refreshBtn) {
    refreshBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      toggleBudgetRewardCard(true);
      openWalletActionPanel(null);
      const card = document.getElementById("wallet-budget-rewards-card");
      card?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      if (typeof triggerRefresh === "function") {
        triggerRefresh(FORCE_SYNC_OPTIONS).catch((err) => {
          console.error("[wallet] Failed to refresh budget rewards:", err);
        });
      }
    });
  }
}

function getRewardStatusMeta(status) {
  const normalized = String(status || "pending").toLowerCase();
  if (normalized === "claimed") {
    return {
      key: "claimed",
      label: safeTranslate("rewardStatusClaimed", "Already Claimed"),
      badgeClass: "completed"
    };
  }
  if (normalized === "claimable") {
    return {
      key: "claimable",
      label: safeTranslate("rewardStatusClaimable", "Ready to Claim"),
      badgeClass: "approved"
    };
  }
  return {
    key: "pending",
    label: safeTranslate("rewardStatusPending", "Pending"),
    badgeClass: "pending"
  };
}

function computeBudgetRewardFallback(budgetUsd, spentUsd) {
  const safeBudget = Number(budgetUsd) || 0;
  const safeSpent = Number(spentUsd) || 0;
  let rewardPercentage = 5;
  let rewardRate = 0.05;
  if (safeBudget >= 1000) {
    rewardPercentage = 20;
    rewardRate = 0.2;
  } else if (safeBudget >= 100) {
    rewardPercentage = 10;
    rewardRate = 0.1;
  }
  const rewardAmountUsd = Number((safeBudget * rewardRate).toFixed(2));
  const status = safeBudget > 0 && safeSpent >= safeBudget ? "claimable" : "pending";
  return {
    rewardPercentage,
    rewardAmountUsd,
    status
  };
}

function renderBudgetRewardsSection(payload, wallet = null) {
  const container = document.getElementById("budgetRewardsContainer");
  if (!container) return;

  const rawRewards = Array.isArray(payload?.rewards) ? payload.rewards : [];
  const rawClaims = Array.isArray(payload?.claimsHistory) ? payload.claimsHistory : [];

  let pendingAmountUsd = 0;
  let claimableAmountUsd = 0;
  let claimedAmountUsd = 0;
  let pendingCount = 0;
  let claimableCount = 0;
  let claimedCount = 0;

  const defaultCampaignTitle = safeTranslate("defaultCampaignTitle", "Ad Campaign");

  const normalizedRewards = rawRewards.map((item) => {
    const budgetUsd = Number(item?.budgetUsd ?? item?.budget ?? 0);
    const spentUsd = Number(item?.spentUsd ?? item?.spentBudget ?? 0);
    const fallback = computeBudgetRewardFallback(budgetUsd, spentUsd);

    const status = String(item?.status || fallback.status).toLowerCase();
    const rewardPercentage = Number(item?.rewardPercentage ?? fallback.rewardPercentage);
    const rewardAmountUsd = Number(item?.rewardAmountUsd ?? fallback.rewardAmountUsd);
    const progressPercent = Number.isFinite(Number(item?.progressPercent))
      ? Math.min(100, Math.max(0, Number(item.progressPercent)))
      : budgetUsd > 0
        ? Math.min(100, Math.max(0, Number(((spentUsd / budgetUsd) * 100).toFixed(1))))
        : 0;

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
      campaignTitle: String(item?.campaignTitle || item?.title || item?.campaignId || defaultCampaignTitle),
      budgetUsd,
      spentUsd,
      progressPercent,
      rewardPercentage,
      rewardAmountUsd,
      status
    };
  });

  if (payload?.summary && typeof payload.summary === "object") {
    pendingAmountUsd = Number(payload.summary.pendingAmountUsd ?? pendingAmountUsd);
    claimableAmountUsd = Number(payload.summary.claimableAmountUsd ?? claimableAmountUsd);
    claimedAmountUsd = Number(
      payload.summary.claimedAmountUsd ??
        wallet?.claimedBudgetRewardsUsd ??
        claimedAmountUsd
    );
    pendingCount = Number(payload.summary.pendingCount ?? pendingCount);
    claimableCount = Number(payload.summary.claimableCount ?? claimableCount);
    claimedCount = Number(payload.summary.claimedCount ?? claimedCount);
  }

  const summaryPendingEl = document.getElementById("budgetRewardsPendingAmount");
  const summaryClaimableEl = document.getElementById("budgetRewardsClaimableAmount");
  const summaryClaimedEl = document.getElementById("budgetRewardsClaimedAmount");
  if (summaryPendingEl) summaryPendingEl.textContent = formatMoney(pendingAmountUsd);
  if (summaryClaimableEl) summaryClaimableEl.textContent = formatMoney(claimableAmountUsd);
  if (summaryClaimedEl) summaryClaimedEl.textContent = formatMoney(claimedAmountUsd);

  const visibleRewards =
    activeBudgetRewardFilter === "all"
      ? normalizedRewards
      : normalizedRewards.filter((r) => r.status === activeBudgetRewardFilter);

  const filterButtonsHtml = [
    {
      key: "all",
      label: safeTranslate("filterAllWithCount", `All (${normalizedRewards.length})`, {
        count: normalizedRewards.length
      })
    },
    {
      key: "pending",
      label: safeTranslate("filterPendingWithCount", `Pending (${pendingCount})`, {
        count: pendingCount
      })
    },
    {
      key: "claimable",
      label: safeTranslate("filterClaimableWithCount", `Claimable (${claimableCount})`, {
        count: claimableCount
      })
    },
    {
      key: "claimed",
      label: safeTranslate("filterClaimedWithCount", `Claimed (${claimedCount})`, {
        count: claimedCount
      })
    }
  ]
    .map(
      (tab) => `
      <button
        type="button"
        class="btn btn-sm ${activeBudgetRewardFilter === tab.key ? "btn-primary active" : "btn-secondary"}"
        data-budget-reward-filter="${escapeHtml(tab.key)}"
      >
        ${escapeHtml(tab.label)}
      </button>
    `
    )
    .join("");

  const budgetLabel = escapeHtml(safeTranslate("budgetLabel", "Budget"));
  const spentLabel = escapeHtml(safeTranslate("spentLabel", "Spent"));
  const rewardLabel = escapeHtml(safeTranslate("rewardLabel", "Reward"));
  const claimBtnText = safeTranslate("claimRewardToBalance", "Add Reward to Balance");
  const claimingBtnText = safeTranslate("claimingReward", "Adding...");
  const claimedAtLabel = escapeHtml(safeTranslate("claimedAtLabel", "Claimed at:"));

  const cardsHtml =
    visibleRewards.length === 0
      ? `<p class="muted-note">${escapeHtml(
          safeTranslate("noBudgetRewardsInFilter", "No budget rewards in this section right now.")
        )}</p>`
      : visibleRewards
          .map((item) => {
            const meta = getRewardStatusMeta(item.status);
            const isClaimable = item.status === "claimable";
            const isClaiming = claimingCampaignIds.has(item.campaignId);
            const buttonLabel = isClaiming ? claimingBtnText : claimBtnText;

            return `
              <div class="list-item budget-reward-item" data-campaign-id="${escapeHtml(item.campaignId)}">
                <div class="item-top">
                  <div>
                    <strong>${escapeHtml(item.campaignTitle)}</strong>
                    <div class="muted-label" style="font-size:0.8rem;margin-top:2px;">
                      ${budgetLabel}: ${escapeHtml(formatMoney(item.budgetUsd))} • ${spentLabel}: ${escapeHtml(
                        formatMoney(item.spentUsd)
                      )} (${escapeHtml(String(item.progressPercent))}%)
                    </div>
                  </div>
                  <span class="badge ${escapeHtml(meta.badgeClass)}">${escapeHtml(meta.label)}</span>
                </div>
                <div class="card-header-row" style="margin-top:8px;align-items:center;">
                  <div>
                    <span>${rewardLabel}: <strong>${escapeHtml(
                      formatMoney(item.rewardAmountUsd)
                    )}</strong></span>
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
                          ${escapeHtml(buttonLabel)}
                        </button>`
                      : ""
                  }
                </div>
                ${
                  item.status === "claimed" && item.claimedAt
                    ? `<div class="muted-label" style="font-size:0.78rem;margin-top:6px;">
                        ${claimedAtLabel} ${escapeHtml(formatTimestamp(item.claimedAt))}
                      </div>`
                    : ""
                }
              </div>
            `;
          })
          .join("");

  const claimsHistoryHeading = escapeHtml(
    safeTranslate("budgetRewardClaimsHistoryTitle", "Claimed Rewards History")
  );

  const claimsHistoryHtml =
    rawClaims.length > 0
      ? `
        <div class="budget-reward-claims-log" style="margin-top:12px;">
          <div class="muted-label" style="font-size:0.82rem;margin-bottom:6px;">
            <strong>${claimsHistoryHeading}</strong>
          </div>
          ${rawClaims
            .slice(0, 10)
            .map((cl) => {
              const titleStr = escapeHtml(
                cl?.campaignTitle || cl?.campaignId || defaultCampaignTitle
              );
              const amtStr = escapeHtml(
                formatMoney(cl?.rewardAmountUsd ?? cl?.amountUsd ?? 0)
              );
              const pctStr = escapeHtml(String(cl?.rewardPercentage ?? ""));
              const dateStr = escapeHtml(formatTimestamp(cl?.claimedAt || cl?.createdAt));
              const claimedBadgeText = escapeHtml(getStatusLabel("claimed"));
              return `
                <div class="tx-item">
                  <div class="tx-left">
                    <div class="tx-icon" aria-hidden="true">🎁</div>
                    <div>
                      <div class="tx-title">${titleStr} ${pctStr ? `(${pctStr}%)` : ""}</div>
                      <div class="tx-sub">${dateStr}</div>
                    </div>
                  </div>
                  <div class="tx-right">
                    <div><strong>+${amtStr}</strong></div>
                    <span class="badge completed">${claimedBadgeText}</span>
                  </div>
                </div>
              `;
            })
            .join("")}
        </div>
      `
      : "";

  const pendingPillLabel = escapeHtml(safeTranslate("rewardStatusPending", "Pending"));
  const claimablePillLabel = escapeHtml(safeTranslate("rewardStatusClaimable", "Claimable"));
  const claimedPillLabel = escapeHtml(safeTranslate("rewardStatusClaimed", "Claimed"));

  container.innerHTML = `
    <div class="budget-rewards-summary-bar" style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px;">
      <span class="pill">${pendingPillLabel}: ${escapeHtml(formatMoney(pendingAmountUsd))}</span>
      <span class="pill">${claimablePillLabel}: ${escapeHtml(formatMoney(claimableAmountUsd))}</span>
      <span class="pill">${claimedPillLabel}: ${escapeHtml(formatMoney(claimedAmountUsd))}</span>
    </div>
    <div class="budget-rewards-filters" style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px;">
      ${filterButtonsHtml}
    </div>
    <div class="budget-rewards-list">
      ${cardsHtml}
    </div>
    ${claimsHistoryHtml}
  `;
}

export async function claimBudgetRewardForCampaign(campaignId, onRefresh = null) {
  const safeCampaignId = String(campaignId || "").trim();
  if (!safeCampaignId) {
    notify(safeTranslate("invalidCampaignId", "Invalid campaign ID"), "error");
    return null;
  }

  if (claimingCampaignIds.has(safeCampaignId)) {
    return null;
  }

  claimingCampaignIds.add(safeCampaignId);
  if (latestBudgetRewardsPayload) {
    renderBudgetRewardsSection(latestBudgetRewardsPayload);
  }

  try {
    const uid = activeUserId || "";
    const response = await requestApi("/wallet/budget-rewards/claim", {
      method: "POST",
      headers: uid ? { "x-user-id": String(uid) } : {},
      body: JSON.stringify({ campaignId: safeCampaignId })
    });

    if (response?.wallet) {
      renderBalances(response.wallet);
    } else if (typeof response?.newBalanceUsd === "number") {
      renderBalances({
        balanceUsd: response.newBalanceUsd,
        advertiserBalance: response.newBalanceUsd
      });
    }

    if (latestBudgetRewardsPayload && Array.isArray(latestBudgetRewardsPayload.rewards)) {
      const nowIso = response?.claimedAt || new Date().toISOString();
      const updatedRewards = latestBudgetRewardsPayload.rewards.map((item) => {
        const itemId = String(item?.campaignId || item?.id || "");
        if (itemId !== safeCampaignId) return item;
        return {
          ...item,
          status: "claimed",
          claimed: true,
          claimedAt: nowIso,
          claimId: response?.claimId || item?.claimId || null
        };
      });

      const updatedClaims = Array.isArray(latestBudgetRewardsPayload.claimsHistory)
        ? [
            {
              id: response?.claimId || `rwclaim_${Date.now()}`,
              campaignId: safeCampaignId,
              campaignTitle:
                response?.campaignTitle ||
                updatedRewards.find((r) => String(r?.campaignId || "") === safeCampaignId)
                  ?.campaignTitle ||
                safeCampaignId,
              rewardAmountUsd: Number(response?.rewardAmountUsd ?? 0),
              rewardPercentage: Number(response?.rewardPercentage ?? 0),
              claimedAt: nowIso,
              createdAt: nowIso
            },
            ...latestBudgetRewardsPayload.claimsHistory
          ]
        : latestBudgetRewardsPayload.claimsHistory;

      latestBudgetRewardsPayload = {
        ...latestBudgetRewardsPayload,
        summary: null,
        rewards: updatedRewards,
        claimsHistory: updatedClaims
      };
      renderBudgetRewardsSection(latestBudgetRewardsPayload, response?.wallet || null);
    }

    if (response?.transaction) {
      const txListEl = document.getElementById("transactions-list");
      const recentEl = document.getElementById("recentTransactionsList");
      if (txListEl || recentEl) {
        await refreshWallet(uid, "", FORCE_SYNC_OPTIONS).catch((err) => {
          console.error("[wallet] Failed to refresh wallet after reward claim:", err);
        });
      }
    }

    if (typeof onRefresh === "function") {
      await onRefresh(FORCE_SYNC_OPTIONS).catch((err) => {
        console.error("[wallet] onRefresh callback failed after reward claim:", err);
      });
    }

    const claimedAmtStr = formatMoney(response?.rewardAmountUsd ?? 0);
    notify(
      safeTranslate(
        "budgetRewardClaimedSuccess",
        `Budget consumption reward (${claimedAmtStr}) has been added to your balance`,
        { amount: claimedAmtStr }
      ),
      "success"
    );

    return response;
  } catch (err) {
    notify(
      err?.message || safeTranslate("budgetRewardClaimFailed", "Unable to add reward to balance"),
      "error"
    );
    return null;
  } finally {
    claimingCampaignIds.delete(safeCampaignId);
    if (latestBudgetRewardsPayload) {
      renderBudgetRewardsSection(latestBudgetRewardsPayload);
    }
  }
}

function bindBudgetRewardsEvents(triggerRefresh) {
  bindBudgetRewardCardToggle(triggerRefresh);

  const container = document.getElementById("budgetRewardsContainer");
  if (!container || hasDatasetBinding(container, "bound-budget-rewards")) return;
  setDatasetBinding(container, "bound-budget-rewards");

  container.addEventListener("click", (event) => {
    const filterBtn = event.target.closest("[data-budget-reward-filter]");
    if (filterBtn) {
      const nextFilter = String(filterBtn.getAttribute("data-budget-reward-filter") || "all");
      activeBudgetRewardFilter = nextFilter;
      if (latestBudgetRewardsPayload) {
        renderBudgetRewardsSection(latestBudgetRewardsPayload);
      }
      return;
    }

    const claimBtn = event.target.closest("[data-claim-budget-reward]");
    if (claimBtn) {
      const campaignId = claimBtn.getAttribute("data-claim-budget-reward");
      claimBudgetRewardForCampaign(campaignId, triggerRefresh).catch((err) => {
        console.error("[wallet] Failed to claim budget reward:", err);
      });
    }
  });
}

/**
 * التحكم المنظم في فتح/إغلاق لوحتي الشحن والسحب دون تداخل بصري
 * وتحديث حالة is-open لبطاقتي الأكورديون وإغلاق السجل الداخلي عند إغلاق البطاقة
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
  if (
    (targetPanel === "deposit" && isDepositCurrentlyOpen) ||
    (targetPanel === "withdraw" && isWithdrawCurrentlyOpen)
  ) {
    nextState = null;
  }

  const showDeposit = nextState === "deposit";
  const showWithdraw = nextState === "withdraw";

  if (showDeposit || showWithdraw) {
    toggleBudgetRewardCard(false);
  }

  depositPanel.classList.toggle("hidden", !showDeposit);
  withdrawPanel.classList.toggle("hidden", !showWithdraw);

  setAccordionState("wallet-deposit-accordion", showDeposit);
  setAccordionState("wallet-withdraw-accordion", showWithdraw);

  setToggleButtonState(depositBtn, showDeposit);
  setToggleButtonState(withdrawBtn, showWithdraw);

  if (!showDeposit) {
    const depHistory = getHistoryElements("deposits");
    if (depHistory.panel) depHistory.panel.classList.add("hidden");
    setToggleButtonState(depHistory.btn, false);
    if (activeHistoryTab === "deposits") {
      activeHistoryTab = null;
    }
  }

  if (!showWithdraw) {
    const wdHistory = getHistoryElements("withdrawals");
    if (wdHistory.panel) wdHistory.panel.classList.add("hidden");
    setToggleButtonState(wdHistory.btn, false);
    if (activeHistoryTab === "withdrawals") {
      activeHistoryTab = null;
    }
  }

  if (showDeposit) {
    depositPanel.scrollIntoView({ behavior: "smooth", block: "nearest" });
  } else if (showWithdraw) {
    withdrawPanel.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
}

function getHistoryElements(type) {
  if (type === "deposits") {
    return {
      panel: document.getElementById("wallet-deposits-history-panel"),
      btn: document.getElementById("btn-show-deposits-history"),
      body: document.getElementById("depositsHistoryBody"),
      emptyText: safeTranslate("noDepositsHistory", "No deposit records found")
    };
  }
  return {
    panel: document.getElementById("wallet-withdrawals-history-panel"),
    btn: document.getElementById("btn-show-withdrawals-history"),
    body: document.getElementById("withdrawalsHistoryBody"),
    emptyText: safeTranslate("noWithdrawalsHistory", "No withdrawal records found")
  };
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

  const dep = getHistoryElements("deposits");
  const wd = getHistoryElements("withdrawals");

  if (dep.panel) dep.panel.classList.add("hidden");
  if (wd.panel) wd.panel.classList.add("hidden");

  setToggleButtonState(dep.btn, false);
  setToggleButtonState(wd.btn, false);

  clearHistoryDomBodies();
}

function renderSingleTableRowMessage(tbody, message) {
  if (!tbody) return;
  tbody.innerHTML = `<tr><td colspan="4">${escapeHtml(message)}</td></tr>`;
}

function renderDepositsTableRows(deposits) {
  const { body: depBody, emptyText } = getHistoryElements("deposits");
  if (!depBody) return;

  if (!Array.isArray(deposits) || deposits.length === 0) {
    renderSingleTableRowMessage(depBody, emptyText);
    return;
  }

  depBody.innerHTML = deposits
    .map((d) => {
      const amountStr = escapeHtml(formatMoney(d?.amountUsd ?? d?.amount ?? 0));
      const txidStr = escapeHtml(d?.txid || d?.txHash || "");
      const rawStatus = d?.status || "";
      const statusClass = escapeHtml(rawStatus);
      const statusText = escapeHtml(getStatusLabel(rawStatus));
      const dateStr = escapeHtml(formatTimestamp(d?.createdAt));
      return `
        <tr>
          <td>${amountStr}</td>
          <td><code>${txidStr}</code></td>
          <td><span class="badge ${statusClass}">${statusText}</span></td>
          <td>${dateStr}</td>
        </tr>
      `;
    })
    .join("");
}

function renderWithdrawalsTableRows(withdrawals) {
  const { body: wdBody, emptyText } = getHistoryElements("withdrawals");
  if (!wdBody) return;

  if (!Array.isArray(withdrawals) || withdrawals.length === 0) {
    renderSingleTableRowMessage(wdBody, emptyText);
    return;
  }

  wdBody.innerHTML = withdrawals
    .map((w) => {
      const amountStr = escapeHtml(formatMoney(w?.amountUsd ?? w?.amount ?? 0));
      const netAmountStr = escapeHtml(formatMoney(w?.netAmountUsd ?? 0));
      const addressStr = escapeHtml(w?.trc20Address || w?.trc20WalletAddress || "");
      const rawStatus = w?.status || "";
      const statusClass = escapeHtml(rawStatus);
      const statusText = escapeHtml(getStatusLabel(rawStatus));
      return `
        <tr>
          <td>${amountStr}</td>
          <td>${netAmountStr}</td>
          <td><code>${addressStr}</code></td>
          <td><span class="badge ${statusClass}">${statusText}</span></td>
        </tr>
      `;
    })
    .join("");
}

function renderHistoryLoading(type) {
  const loadingText = safeTranslate("loading", "Loading...");
  const { body } = getHistoryElements(type);
  renderSingleTableRowMessage(body, loadingText);
}

async function fetchHistoryOnDemand(type, userId, force = false) {
  const isDeposits = type === "deposits";
  const loaded = isDeposits ? hasLoadedDeposits : hasLoadedWithdrawals;
  const cache = isDeposits ? cachedDeposits : cachedWithdrawals;

  if (!force && loaded) {
    return cache;
  }

  const res = isDeposits ? await getDepositHistory(userId) : await getWithdrawalHistory(userId);
  const list = Array.isArray(res) ? res : res?.[type] || [];

  if (isDeposits) {
    cachedDeposits = list;
    hasLoadedDeposits = true;
  } else {
    cachedWithdrawals = list;
    hasLoadedWithdrawals = true;
  }
  return list;
}

/**
 * فتح أو تبديل أو إغلاق سجل الإيداعات أو سجل السحوبات عند الضغط على الزر فقط
 * مع فتح البطاقة الأب تلقائياً إذا كانت مغلقة
 * @param {"deposits" | "withdrawals" | null} targetType
 * @param {{ forceRefresh?: boolean }} options
 */
export async function toggleWalletHistory(targetType, options = {}) {
  const { forceRefresh = false } = options;

  if (!targetType || (!forceRefresh && activeHistoryTab === targetType)) {
    hideWalletHistoryPanels();
    return;
  }

  const showDeposits = targetType === "deposits";
  const showWithdrawals = targetType === "withdrawals";

  const depositPanel = document.getElementById("wallet-deposit-panel");
  const withdrawPanel = document.getElementById("wallet-withdraw-panel");

  if (showDeposits && depositPanel?.classList.contains("hidden")) {
    openWalletActionPanel("deposit");
  } else if (showWithdrawals && withdrawPanel?.classList.contains("hidden")) {
    openWalletActionPanel("withdraw");
  }

  activeHistoryTab = targetType;

  const dep = getHistoryElements("deposits");
  const wd = getHistoryElements("withdrawals");

  if (dep.panel) dep.panel.classList.toggle("hidden", !showDeposits);
  if (wd.panel) wd.panel.classList.toggle("hidden", !showWithdrawals);

  setToggleButtonState(dep.btn, showDeposits);
  setToggleButtonState(wd.btn, showWithdrawals);

  const activeEl = showDeposits ? dep : wd;
  const renderRows = showDeposits ? renderDepositsTableRows : renderWithdrawalsTableRows;

  const uid = activeUserId || "";
  if (!uid) {
    renderRows([]);
    return;
  }

  renderHistoryLoading(targetType);

  try {
    const items = await fetchHistoryOnDemand(targetType, uid, forceRefresh);
    if (activeHistoryTab === targetType) {
      renderRows(items);
      activeEl.panel?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  } catch (err) {
    console.error(`[wallet] Failed to load ${targetType} history:`, err);
    renderRows([]);
    notify(err?.message || safeTranslate("historyLoadFailed", "Failed to load records"), "error");
  }
}

function bindWalletHistoryButtons() {
  bindDelegatedToggleButtons(
    "[data-wallet-history-trigger]",
    (btn) => btn.getAttribute("data-wallet-history-trigger"),
    (target) => {
      toggleWalletHistory(target).catch((err) => {
        console.error("[wallet] Error toggling history:", err);
        notify(
          err?.message || safeTranslate("historyLoadFailed", "Failed to load records"),
          "error"
        );
      });
    },
    {
      bindingKey: "data-bound-history-trigger",
      preventDefault: true,
      stopPropagation: true
    }
  );

  bindDelegatedToggleButtons(
    "[data-wallet-history-close]",
    null,
    () => hideWalletHistoryPanels(),
    {
      bindingKey: "data-bound-history-close",
      preventDefault: true,
      stopPropagation: true
    }
  );
}

function bindWalletActionPanels() {
  bindDelegatedToggleButtons(
    "[data-wallet-panel-trigger]",
    (btn) => btn.getAttribute("data-wallet-panel-trigger"),
    (target) => openWalletActionPanel(target),
    {
      bindingKey: "data-bound-panel-trigger",
      preventDefault: true,
      stopPropagation: true
    }
  );

  bindDelegatedToggleButtons(
    "[data-wallet-panel-close]",
    null,
    () => openWalletActionPanel(null),
    {
      bindingKey: "data-bound-panel-close",
      preventDefault: true,
      stopPropagation: true
    }
  );
}

function bindFormSubmit(formId, handler) {
  const form = document.getElementById(formId);
  if (!form || hasDatasetBinding(form, "bound-form-submit")) return;
  setDatasetBinding(form, "bound-form-submit");
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;
    try {
      await handler(form);
    } catch (err) {
      notify(err?.message || safeTranslate("operationFailed", "An error occurred while executing the operation"), "error");
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });
}

function renderBalances(wallet, { emitEvent = true } = {}) {
  if (!wallet || typeof wallet !== "object") return;

  latestWalletSnapshot = {
    ...(latestWalletSnapshot && typeof latestWalletSnapshot === "object"
      ? latestWalletSnapshot
      : {}),
    ...wallet
  };

  const breakdown = computeWalletBreakdown(latestWalletSnapshot);
  const balanceChanged = Math.abs(breakdown.unifiedBalance - latestAdvertiserBalance) > 1e-9;
  latestAdvertiserBalance = breakdown.unifiedBalance;

  const unifiedBalanceEl =
    document.getElementById("statBalanceUsd") ||
    document.getElementById("walletUnifiedBalanceAmount");
  if (unifiedBalanceEl) {
    unifiedBalanceEl.textContent = formatMoney(breakdown.unifiedBalance);
  }

  const pendingReleaseEl =
    document.getElementById("statPendingEarningsUsd") ||
    document.getElementById("walletPendingReleaseAmount");
  if (pendingReleaseEl) {
    pendingReleaseEl.textContent = formatMoney(breakdown.pendingReleaseTotal);
  }

  syncPendingReleaseModalValues(latestWalletSnapshot);

  const wizardAdvBalanceEl = document.getElementById("wizard-advertiser-balance");
  if (wizardAdvBalanceEl) {
    wizardAdvBalanceEl.textContent = formatMoney(breakdown.unifiedBalance);
  }

  const campaignWalletDisplay = document.getElementById("campaign-wallet-balance-display");
  if (campaignWalletDisplay) {
    campaignWalletDisplay.textContent = `${formatMoney(breakdown.unifiedBalance)} USDT`;
  }

  const trcInput = document.getElementById("trc20AddressInput");
  if (trcInput && document.activeElement !== trcInput && wallet.trc20WalletAddress) {
    trcInput.value = wallet.trc20WalletAddress;
  }

  if (emitEvent && balanceChanged) {
    try {
      window.dispatchEvent(
        new CustomEvent("tgads:wallet-updated", {
          detail: {
            advertiserBalance: breakdown.unifiedBalance,
            unifiedBalance: breakdown.unifiedBalance,
            wallet: latestWalletSnapshot,
            source: "wallet"
          }
        })
      );
    } catch {
      // تجاهل أخطاء الحدث
    }
  }
}

function bindExternalWalletUpdateListener() {
  if (externalWalletEventBound || typeof window === "undefined") return;
  externalWalletEventBound = true;

  window.addEventListener("tgads:wallet-updated", (event) => {
    const detail = event?.detail;
    if (!detail || detail.source === "wallet") return;

    if (detail.rules) {
      updateWalletRulesCache(detail.rules);
      const withdrawAmountInput = document.getElementById("withdrawAmountInput");
      if (withdrawAmountInput) {
        updateWithdrawNetPreview(withdrawAmountInput.value, activeWalletRules);
      }
    }

    if (detail.wallet && typeof detail.wallet === "object") {
      renderBalances(detail.wallet, { emitEvent: false });
      return;
    }

    const preservedSnapshot =
      latestWalletSnapshot && typeof latestWalletSnapshot === "object"
        ? latestWalletSnapshot
        : {};
    const preservedEarnings =
      preservedSnapshot.availableEarningsUsd ?? preservedSnapshot.publisherBalance;

    if (typeof detail.advertiserBalance === "number" && Number.isFinite(detail.advertiserBalance)) {
      const nextPatch = { advertiserBalance: detail.advertiserBalance };
      if (preservedEarnings !== undefined) {
        nextPatch.availableEarningsUsd = preservedEarnings;
      }
      renderBalances(nextPatch, { emitEvent: false });
      return;
    }

    if (typeof detail.balanceUsd === "number" && Number.isFinite(detail.balanceUsd)) {
      const nextPatch = { balanceUsd: detail.balanceUsd };
      if (preservedEarnings !== undefined) {
        nextPatch.availableEarningsUsd = preservedEarnings;
      }
      renderBalances(nextPatch, { emitEvent: false });
    }
  });
}

export async function syncLiveWalletStats(userId = "", options = LIGHT_SYNC_OPTIONS) {
  const targetUserId = String(userId || activeUserId || "").trim();
  if (!targetUserId) return null;
  activeUserId = targetUserId;

  const forceSync = Boolean(options?.forceSync);
  const requestOptions = forceSync ? FORCE_SYNC_OPTIONS : LIGHT_SYNC_OPTIONS;

  // منع تشغيل طلب متداخل لنفس المستخدم إذا كان هناك طلب قيد التنفيذ
  if (liveStatsInFlightPromise && liveStatsInFlightUserId === targetUserId) {
    if (!forceSync) {
      return liveStatsInFlightPromise;
    }
    try {
      await liveStatsInFlightPromise;
    } catch {
      // المتابعة لتنفيذ المزامنة الصريحة المطلوبة
    }
  }

  const runPromise = (async () => {
    try {
      const stats = await fetchLiveStats(targetUserId, requestOptions);
      if (!stats) return null;

      if (stats.rules) {
        updateWalletRulesCache(stats.rules);
      }

      if (stats.wallet) {
        renderBalances(stats.wallet);
      }

      try {
        window.dispatchEvent(
          new CustomEvent("tgads:live-stats-updated", {
            detail: stats
          })
        );
      } catch {
        // تجاهل أخطاء الحدث
      }

      return stats;
    } catch {
      return null;
    } finally {
      if (liveStatsInFlightPromise === runPromise) {
        liveStatsInFlightPromise = null;
        liveStatsInFlightUserId = "";
      }
    }
  })();

  liveStatsInFlightPromise = runPromise;
  liveStatsInFlightUserId = targetUserId;
  return runPromise;
}

function startLiveStatsPolling(userId = "") {
  const targetUserId = userId || activeUserId || "";
  if (targetUserId) {
    activeUserId = targetUserId;
  }

  if (!liveStatsVisibilityBound && typeof document !== "undefined") {
    liveStatsVisibilityBound = true;
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && activeUserId) {
        if (liveStatsInFlightPromise && liveStatsInFlightUserId === String(activeUserId)) {
          return;
        }
        syncLiveWalletStats(activeUserId, LIGHT_SYNC_OPTIONS).catch(() => {});
      }
    });
  }

  if (liveStatsIntervalId) {
    clearInterval(liveStatsIntervalId);
    liveStatsIntervalId = null;
  }

  liveStatsIntervalId = setInterval(() => {
    if (typeof document !== "undefined" && document.visibilityState !== "visible") {
      return;
    }
    const uid = activeUserId || targetUserId;
    if (!uid) return;
    if (liveStatsInFlightPromise && liveStatsInFlightUserId === String(uid)) {
      return;
    }
    syncLiveWalletStats(uid, LIGHT_SYNC_OPTIONS).catch(() => {});
  }, LIVE_STATS_POLL_INTERVAL_MS);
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
          <strong>${escapeHtml(getTxLabel(tx?.type))} (${escapeHtml(tx.walletType || "")})</strong>
          <span class="pill">${escapeHtml(formatMoney(tx.amount ?? tx.amountUsd ?? 0))}</span>
        </div>
        <div class="muted-label" style="font-size:0.8rem;margin-top:4px;">
          ${escapeHtml(tx.network || "")} — ${escapeHtml(getStatusLabel(tx.status || ""))}
        </div>
      </div>
    `
    )
    .join("");
}

function renderRecentTransactions(transactions) {
  const container = document.getElementById("recentTransactionsList");
  if (!container) return;

  const noDataLabel = escapeHtml(safeTranslate("noData", "No data available"));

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
      const rawStatus = tx?.status || "";
      const statusClass = escapeHtml(rawStatus);
      const statusText = escapeHtml(getStatusLabel(rawStatus));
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
            <span class="badge ${statusClass}">${statusText}</span>
          </div>
        </div>
      `;
    })
    .join("");
}

function renderWithdrawalTracker(withdrawals) {
  const container = document.getElementById("withdrawalTrackerContainer");
  if (!container) return;

  const noDataLabel = escapeHtml(safeTranslate("noData", "No data available"));

  if (!Array.isArray(withdrawals) || withdrawals.length === 0) {
    container.innerHTML = `<p class="muted-note">${noDataLabel}</p>`;
    return;
  }

  const netLabel = escapeHtml(safeTranslate("netReceiveLabel", "Net:"));

  container.innerHTML = withdrawals
    .slice(0, 5)
    .map((wd) => {
      const normalizedStatus = String(wd?.status || "").trim().toLowerCase();
      const isNegativeTerminal = TERMINAL_NEGATIVE_STATUSES.has(normalizedStatus);
      const currentIdx = STEP_ORDER.findIndex((s) => s.key === wd?.step);
      const stepsHtml = STEP_ORDER.map((stepObj, idx) => {
        let cls = "step-pill";
        if (
          !isNegativeTerminal &&
          (normalizedStatus === "completed" || (currentIdx !== -1 && idx < currentIdx))
        ) {
          cls += " done";
        } else if (idx === currentIdx) {
          cls += " current";
        }
        const stepLabel = safeTranslate(stepObj.labelKey, stepObj.fallback);
        return `<div class="${cls}">${escapeHtml(stepLabel)}</div>`;
      }).join("");

      const rawStatus = wd?.status || "";
      const statusClass = escapeHtml(rawStatus);
      const statusText = escapeHtml(getStatusLabel(rawStatus));
      const amountStr = escapeHtml(formatMoney(wd?.amountUsd ?? wd?.amount ?? 0));
      const netAmountStr = escapeHtml(formatMoney(wd?.netAmountUsd ?? 0));
      const addressStr = escapeHtml(wd?.trc20Address || wd?.trc20WalletAddress || "");
      const dateStr = escapeHtml(formatTimestamp(wd?.createdAt));

      return `
        <div class="tracker-item">
          <div class="card-header-row">
            <strong>${amountStr} (${netLabel} ${netAmountStr})</strong>
            <span class="badge ${statusClass}">${statusText}</span>
          </div>
          <div class="tx-sub">TRC20: ${addressStr} • ${dateStr}</div>
          <div class="tracker-steps">${stepsHtml}</div>
        </div>
      `;
    })
    .join("");
}

export async function refreshWallet(userId, referredBy = "", options = LIGHT_SYNC_OPTIONS) {
  try {
    if (!userId) return null;
    activeUserId = userId;

    const forceSync = Boolean(options?.forceSync);
    const requestOptions = forceSync ? FORCE_SYNC_OPTIONS : LIGHT_SYNC_OPTIONS;
    const requestKey = `${String(userId)}::${String(referredBy || "")}::${forceSync ? "1" : "0"}`;

    if (walletRefreshInFlightPromise && walletRefreshInFlightKey === requestKey) {
      return walletRefreshInFlightPromise;
    }

    const runPromise = (async () => {
      try {
        const data = await fetchWalletOverview(userId, referredBy, requestOptions);
        if (!data) return null;

        if (data.botUsername) {
          activeBotUsername =
            String(data.botUsername).replace(/^@/, "") || activeBotUsername;
        }
        if (data.referral) {
          setInvitePayloadCache(data.referral);
          renderReferralLinkInput(userId, activeBotUsername);
        }

        if (data.rules) {
          updateWalletRulesCache(data.rules);
          if (data.rules.depositAddress) {
            const depAddrInput = document.getElementById("depositAddressInput");
            if (depAddrInput) {
              depAddrInput.value = data.rules.depositAddress;
            }
          }
          const withdrawAmountInput = document.getElementById("withdrawAmountInput");
          if (withdrawAmountInput) {
            updateWithdrawNetPreview(withdrawAmountInput.value, activeWalletRules);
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

        if (data.budgetRewards) {
          latestBudgetRewardsPayload = data.budgetRewards;
        }

        renderBalances(data.wallet);
        renderBudgetRewardsSection(latestBudgetRewardsPayload, data.wallet || null);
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

        try {
          window.dispatchEvent(
            new CustomEvent("tgads:live-stats-updated", {
              detail: data
            })
          );
        } catch {
          // تجاهل أخطاء الحدث
        }

        startLiveStatsPolling(userId);

        return data;
      } finally {
        if (walletRefreshInFlightPromise === runPromise) {
          walletRefreshInFlightPromise = null;
          walletRefreshInFlightKey = "";
        }
      }
    })();

    walletRefreshInFlightPromise = runPromise;
    walletRefreshInFlightKey = requestKey;
    return await runPromise;
  } catch (err) {
    notify(err?.message || safeTranslate("walletRefreshFailed", "Failed to refresh wallet data"), "error");
    return null;
  }
}

export async function loadAndRenderWallet(userId) {
  return refreshWallet(userId, "", LIGHT_SYNC_OPTIONS);
}

export function bindReferralEvents(getUserId, getBotUsername) {
  const uid =
    (typeof getUserId === "function" ? getUserId() : getUserId) || activeUserId || "";
  if (getBotUsername) {
    resolveBotUsername(getBotUsername);
  }
  renderReferralLinkInput(uid, getBotUsername);

  const copyButtons = [
    document.getElementById("copyReferralLinkBtn"),
    ...document.querySelectorAll('[data-action="copy-referral"]')
  ].filter(Boolean);

  copyButtons.forEach((btn) => {
    bindOnceClick(
      btn,
      async () => {
        try {
          const input = document.getElementById("referralLinkInput");
          const currentUid =
            (typeof getUserId === "function" ? getUserId() : getUserId) || activeUserId || "";
          const link = (input?.value || "").trim() || buildUnifiedReferralLink(currentUid, getBotUsername);
          if (!link) return;
          if (typeof copyToClipboard === "function") {
            await copyToClipboard(link);
          } else if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
            await navigator.clipboard.writeText(link);
          }
          notify(safeTranslate("copied", "Copied"), "success");
        } catch (err) {
          notify(err?.message || safeTranslate("copyLinkFailed", "Failed to copy link"), "error");
        }
      },
      { bindingKey: "data-bound-referral-copy" }
    );
  });

  const shareButtons = [
    document.getElementById("shareReferralLinkBtn"),
    ...document.querySelectorAll('[data-action="share-referral"]')
  ].filter(Boolean);

  shareButtons.forEach((btn) => {
    bindOnceClick(
      btn,
      async () => {
        const currentUid =
          (typeof getUserId === "function" ? getUserId() : getUserId) || activeUserId;
        await triggerReferralShare(currentUid, getBotUsername);
      },
      { bindingKey: "data-bound-referral-share" }
    );
  });
}

export function bindWalletEvents(getUserId, onRefresh, getBotUsername = "") {
  const resolveUserId = () =>
    (typeof getUserId === "function" ? getUserId() : getUserId) || activeUserId;
  const triggerRefresh = async (syncOptions = FORCE_SYNC_OPTIONS) => {
    if (typeof onRefresh === "function") {
      await onRefresh(syncOptions);
    } else if (resolveUserId()) {
      await refreshWallet(resolveUserId(), "", syncOptions);
    }
  };

  bindExternalWalletUpdateListener();
  bindPendingReleaseModalEvents();
  bindWalletActionPanels();
  bindWalletHistoryButtons();
  bindBudgetRewardsEvents(triggerRefresh);
  bindReferralEvents(resolveUserId, getBotUsername);

  bindOnceClick(
    document.getElementById("refreshWalletBtn"),
    () => {
      triggerRefresh(FORCE_SYNC_OPTIONS).catch((err) => {
        console.error("[wallet] Failed to refresh wallet:", err);
      });
    },
    { bindingKey: "data-bound-refresh-wallet" }
  );

  bindOnceClick(
    document.getElementById("copyDepositAddressBtn"),
    async () => {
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
        notify(err?.message || safeTranslate("copyAddressFailed", "Failed to copy address"), "error");
      }
    },
    { bindingKey: "data-bound-copy-deposit-address" }
  );

  const modal = document.getElementById("depositInstructionsModal");
  const openBtn = document.getElementById("openDepositInstructionsBtn");
  const closeBtn = document.getElementById("closeDepositInstructionsBtn");

  if (modal) {
    bindOnceClick(openBtn, () => modal.classList.remove("hidden"), {
      bindingKey: "data-bound-open-deposit-instructions"
    });
    bindOnceClick(closeBtn, () => modal.classList.add("hidden"), {
      bindingKey: "data-bound-close-deposit-instructions"
    });
  }

  const withdrawAmountInput = document.getElementById("withdrawAmountInput");
  const netPreview = document.getElementById("withdrawNetPreview");
  if (withdrawAmountInput && netPreview && !hasDatasetBinding(withdrawAmountInput, "bound-withdraw-preview")) {
    setDatasetBinding(withdrawAmountInput, "bound-withdraw-preview");
    updateWithdrawNetPreview(withdrawAmountInput.value, activeWalletRules);
    withdrawAmountInput.addEventListener("input", () => {
      updateWithdrawNetPreview(withdrawAmountInput.value, activeWalletRules);
    });
  }

  bindFormSubmit("saveTrc20Form", async () => {
    const uid = resolveUserId();
    const address = document.getElementById("trc20AddressInput")?.value.trim() || "";
    if (!address) {
      throw new Error(safeTranslate("enterValidTrc20Address", "Please enter a valid USDT - TRC20 wallet address"));
    }
    await updateTrc20Address(uid, address);
    notify(safeTranslate("trc20SavedSuccess", "USDT - TRC20 wallet address saved successfully"), "success");
    await triggerRefresh(FORCE_SYNC_OPTIONS);
  });

  bindFormSubmit("depositForm", async (form) => {
    const uid = resolveUserId();
    const amountUsd = Number(document.getElementById("depositAmountInput")?.value);
    const txid = document.getElementById("depositTxidInput")?.value.trim() || "";
    if (!Number.isFinite(amountUsd) || amountUsd < 10) {
      throw new Error(safeTranslate("minDepositError", "Minimum deposit is $10.00 via USDT - BEP20"));
    }
    if (!txid) {
      throw new Error(safeTranslate("missingTxidError", "Please enter the transaction ID (TXID)"));
    }
    await createDepositRequest(uid, amountUsd, txid);
    hasLoadedDeposits = false;
    form.reset();
    openWalletActionPanel(null);
    notify(safeTranslate("depositSubmittedSuccess", "Deposit request submitted for admin review"), "success");
    await triggerRefresh(FORCE_SYNC_OPTIONS);
  });

  bindFormSubmit("withdrawForm", async (form) => {
    const uid = resolveUserId();
    const amountUsd = Number(document.getElementById("withdrawAmountInput")?.value);
    const trc20Address = document.getElementById("trc20AddressInput")?.value.trim() || "";
    const minWithdrawalUsd = resolveMinWithdrawalUsd(activeWalletRules);
    if (!trc20Address) {
      throw new Error(safeTranslate("missingTrc20AddressError", "Please save your USDT - TRC20 wallet address first"));
    }
    if (!Number.isFinite(amountUsd) || amountUsd < minWithdrawalUsd) {
      const minFormatted = formatMoney(minWithdrawalUsd);
      throw new Error(
        safeTranslate(
          "minWithdrawError",
          `Minimum withdrawal is ${minFormatted} via USDT - TRC20`,
          { min: minFormatted }
        )
      );
    }
    await createWithdrawalRequest(uid, amountUsd, trc20Address);
    hasLoadedWithdrawals = false;
    form.reset();
    updateWithdrawNetPreview(0, activeWalletRules);
    openWalletActionPanel(null);
    notify(safeTranslate("withdrawSubmittedSuccess", "Withdrawal request submitted via USDT - TRC20"), "success");
    await triggerRefresh(FORCE_SYNC_OPTIONS);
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
  if (ctx && typeof ctx === "object" && ctx.rules) {
    updateWalletRulesCache(ctx.rules);
  }
  if (ctx && typeof ctx === "object" && ctx.user) {
    renderBalances(ctx.user);
  }

  const targetUid = activeUserId || uid;
  const alreadyInitialized = walletModuleInitialized;

  if (!alreadyInitialized) {
    walletModuleInitialized = true;
    hideWalletHistoryPanels();
    toggleBudgetRewardCard(false);
    bindWalletEvents(
      () => activeUserId || uid,
      (syncOpts = LIGHT_SYNC_OPTIONS) =>
        activeUserId || uid
          ? refreshWallet(activeUserId || uid, "", syncOpts)
          : Promise.resolve(null),
      () => activeBotUsername
    );

    const walletNavBtn = document.querySelector('[data-target="section-wallet"]');
    if (walletNavBtn && !hasDatasetBinding(walletNavBtn, "wallet-refresh-bound")) {
      setDatasetBinding(walletNavBtn, "wallet-refresh-bound");
      walletNavBtn.addEventListener("click", () => {
        hideWalletHistoryPanels();
        if (latestWalletSnapshot) {
          renderBalances(latestWalletSnapshot, { emitEvent: false });
        }
        const currentUid = activeUserId || uid;
        if (currentUid) {
          refreshWallet(currentUid, "", LIGHT_SYNC_OPTIONS).catch((err) => {
            console.error("[wallet] Failed to refresh wallet on nav click:", err);
          });
        }
      });
    }
  }

  if (targetUid && (!alreadyInitialized || walletAndReferralInitializedForUser !== String(targetUid))) {
    startLiveStatsPolling(targetUid);
    if (!walletRefreshInFlightPromise) {
      syncLiveWalletStats(targetUid, LIGHT_SYNC_OPTIONS).catch(() => {});
    }
  }

  return {
    openPanel: openWalletActionPanel,
    openHistory: toggleWalletHistory,
    hideHistory: hideWalletHistoryPanels,
    toggleBudgetRewardCard,
    openPendingReleaseModal,
    closePendingReleaseModal,
    claimBudgetReward: claimBudgetRewardForCampaign,
    syncLiveStats: (opts = FORCE_SYNC_OPTIONS) =>
      activeUserId || uid
        ? syncLiveWalletStats(activeUserId || uid, opts)
        : Promise.resolve(null),
    renderWallet: (opts = LIGHT_SYNC_OPTIONS) =>
      activeUserId || uid
        ? refreshWallet(activeUserId || uid, "", opts)
        : Promise.resolve(null)
  };
}

export async function initWalletAndReferralModule(userInternalId, botUsername, referredBy = "") {
  const uid = String(userInternalId || "").trim();
  if (uid) {
    activeUserId = uid;
  }
  if (botUsername) {
    resolveBotUsername(botUsername);
  }
  const getUid = () => activeUserId || uid;
  const doRefresh = (syncOpts = LIGHT_SYNC_OPTIONS) =>
    refreshWallet(getUid(), referredBy, syncOpts);

  if (!walletModuleInitialized) {
    walletModuleInitialized = true;
    hideWalletHistoryPanels();
    toggleBudgetRewardCard(false);
    bindWalletEvents(getUid, doRefresh, () => activeBotUsername);
  } else {
    renderReferralLinkInput(getUid(), () => activeBotUsername);
  }

  if (!uid) {
    return null;
  }

  const alreadyBootstrappedForUser = walletAndReferralInitializedForUser === uid;
  walletAndReferralInitializedForUser = uid;

  try {
    startLiveStatsPolling(uid);
    if (!alreadyBootstrappedForUser && !latestInvitePayload) {
      await fetchLatestInviteFromServer(uid);
    }
    if (alreadyBootstrappedForUser && walletRefreshInFlightPromise) {
      return await walletRefreshInFlightPromise;
    }
    return await doRefresh(LIGHT_SYNC_OPTIONS);
  } catch {
    return null;
  }
}
