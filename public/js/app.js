import { initI18n, applyTranslations, t, getLang } from "/js/language/i18n.js";
import {
  showToast,
  showAlert,
  initNavigation,
  activateSection,
  setNavBadge,
  renderNotificationsModal,
  openLanguageModal,
  openFaqModal,
  openSupportModal,
  copyToClipboard
} from "/js/modules/ui.js";
import { ApiService } from "/js/modules/api.js";
import { initChannelsModule, populateChannelSelects } from "/js/modules/channels.js";
import { initCampaignsModule, populateCampaignTargetSelects } from "/js/modules/campaigns.js";
import {
  initWalletModule,
  initWalletAndReferralModule,
  setInvitePayloadCache,
  buildUnifiedReferralLink,
  triggerReferralShare
} from "/js/modules/wallet.js";
import { initAdminModule } from "/js/modules/admin.js";

const tg = window.Telegram?.WebApp;
if (tg) {
  tg.ready();
  tg.expand();
}

const DEFAULT_BOT_USERNAME = "adTelega_bot";
const DEFAULT_OFFICIAL_CHANNEL = "https://t.me/ttelega_ads";
const LIVE_SYNC_INTERVAL_MS = 15 * 1000;
const FORCE_SYNC_OPTIONS = Object.freeze({ forceSync: true });

let botUsername = DEFAULT_BOT_USERNAME;
let officialChannelUrl = DEFAULT_OFFICIAL_CHANNEL;
let currentUser = null;
let currentUserId = null;
let api = null;
let channelsCtrl = null;
let campaignsCtrl = null;
let walletCtrl = null;
let adminCtrl = null;
let liveSyncIntervalId = null;
let liveSyncVisibilityBound = false;
let isAppSyncing = false;

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeT(key, fallback = "") {
  try {
    const val = typeof t === "function" ? t(key) : "";
    return val && val !== key ? val : fallback || key;
  } catch {
    return fallback || key;
  }
}

function getCleanBotUsername() {
  return String(botUsername || DEFAULT_BOT_USERNAME).replace(/^@/, "").trim() || DEFAULT_BOT_USERNAME;
}

function getOfficialChannelLink() {
  const raw = String(officialChannelUrl || DEFAULT_OFFICIAL_CHANNEL).trim();
  if (!raw) return DEFAULT_OFFICIAL_CHANNEL;
  if (/^https?:\/\//i.test(raw)) return raw;
  return `https://t.me/${raw.replace(/^@/, "")}`;
}

function getTelegramUserData() {
  const tgUser = tg?.initDataUnsafe?.user;
  if (tgUser && tgUser.id) {
    return {
      id: String(tgUser.id),
      first_name: tgUser.first_name || "",
      last_name: tgUser.last_name || "",
      username: tgUser.username || "",
      language_code: tgUser.language_code || "ar",
      photo_url: tgUser.photo_url || ""
    };
  }

  const params = new URLSearchParams(window.location.search);
  const paramUserId = params.get("userId") || params.get("tgId");
  if (paramUserId) {
    return {
      id: String(paramUserId),
      first_name: params.get("firstName") || "TG Ads User",
      last_name: "",
      username: params.get("username") || "",
      language_code: params.get("lang") || "ar",
      photo_url: ""
    };
  }

  try {
    const savedId = localStorage.getItem("tg_ads_uid") || localStorage.getItem("telega_ads_uid");
    if (savedId) {
      return {
        id: String(savedId),
        first_name: "TG Ads User",
        last_name: "",
        username: "",
        language_code: "ar",
        photo_url: ""
      };
    }
  } catch {
    // تجاهل أخطاء الوصول إلى التخزين المحلي
  }

  return null;
}

function getStartParam() {
  const tgStart = tg?.initDataUnsafe?.start_param;
  if (tgStart) return String(tgStart);
  const params = new URLSearchParams(window.location.search);
  return params.get("startapp") || params.get("start") || "";
}

function applyAdminVisibility(isAdmin, resolvedAdminId = null, adminKey = "") {
  const adminNavBtn = document.getElementById("nav-admin-btn");
  const adminSection = document.getElementById("section-admin");

  if (!isAdmin) {
    if (adminNavBtn) {
      adminNavBtn.classList.add("hidden-admin");
      adminNavBtn.classList.remove("active");
      adminNavBtn.setAttribute("aria-hidden", "true");
      adminNavBtn.style.display = "none";
    }
    if (adminSection) {
      adminSection.classList.add("hidden-admin");
      adminSection.classList.remove("owner-unlocked", "active-view", "active");
    }
    if (typeof adminCtrl?.setAdminContext === "function") {
      void adminCtrl.setAdminContext(null, { adminKey: "" });
    }
    return;
  }

  if (adminNavBtn) {
    adminNavBtn.classList.remove("hidden-admin");
    adminNavBtn.removeAttribute("aria-hidden");
    adminNavBtn.style.display = "";
  }
  if (adminSection) {
    adminSection.classList.remove("hidden-admin");
    adminSection.classList.add("owner-unlocked");
  }
  if (typeof adminCtrl?.setAdminContext === "function") {
    void adminCtrl.setAdminContext(resolvedAdminId || currentUserId, { adminKey });
  }
}

function formatCompactCount(num) {
  const value = Number(num) || 0;
  return value.toLocaleString("en-US");
}

function renderProfileAndStats(user, stats = {}) {
  if (!user) return;

  const fullName =
    [user.firstName, user.lastName].filter(Boolean).join(" ").trim() ||
    user.name ||
    user.username ||
    `User #${user.id}`;
  const usernameHandle = user.username ? `@${String(user.username).replace(/^@/, "")}` : `ID: ${user.id}`;
  const initials = Array.from(fullName.trim())[0]?.toUpperCase() || "T";

  const nameEl = document.getElementById("profile-name");
  const handleEl = document.getElementById("profile-username");
  const idEl = document.getElementById("profile-id");
  const avatarEl = document.getElementById("profile-avatar");

  if (nameEl) nameEl.textContent = fullName;
  if (handleEl) handleEl.textContent = usernameHandle;
  if (idEl) idEl.textContent = `ID: ${user.id}`;

  if (avatarEl) {
    const rawPhoto = String(user.photoUrl || user.photo_url || "").trim();
    const safePhoto = /^(https?:\/\/|data:image\/)/i.test(rawPhoto) ? rawPhoto : "";
    if (safePhoto) {
      avatarEl.innerHTML = `<img src="${escapeHtml(safePhoto)}" alt="${escapeHtml(fullName)}" style="width:100%;height:100%;object-fit:cover;border-radius:50%;" />`;
    } else {
      avatarEl.textContent = initials;
    }
  }

  const advBal = Number(user.advertiserBalance ?? user.balanceUsd ?? 0);
  const pubBal = Number(user.publisherBalance ?? user.availableEarningsUsd ?? 0);
  const pendingEarn = Number(user.pendingEarningsUsd ?? 0);
  const totalEarned = Number(user.totalEarnedUsd ?? 0);
  const totalSpent = Number(user.totalSpentUsd ?? 0);
  const refEarnings = Number(user.referralEarningsUsd ?? user.totalReferralEarnings ?? 0);

  const advBalEl = document.getElementById("advertiser-balance");
  const pubBalEl = document.getElementById("publisher-balance");
  if (advBalEl) advBalEl.textContent = `$${advBal.toFixed(2)}`;
  if (pubBalEl) pubBalEl.textContent = `$${pubBal.toFixed(2)}`;

  const statAdvEl = document.getElementById("stat-advertiser-balance");
  const statPubEl = document.getElementById("stat-publisher-balance");
  const statPendingEl = document.getElementById("stat-pending-earnings");
  const statEarnedEl = document.getElementById("stat-total-earned");
  const statSpentEl = document.getElementById("stat-total-spent");
  const statRefEl = document.getElementById("stat-referral-earnings");
  const statChannelsEl = document.getElementById("stat-channels-count");
  const statCampaignsEl = document.getElementById("stat-campaigns-count");

  if (statAdvEl) statAdvEl.textContent = `$${advBal.toFixed(2)}`;
  if (statPubEl) statPubEl.textContent = `$${pubBal.toFixed(2)}`;
  if (statPendingEl) statPendingEl.textContent = `$${pendingEarn.toFixed(2)}`;
  if (statEarnedEl) statEarnedEl.textContent = `$${totalEarned.toFixed(2)}`;
  if (statSpentEl) statSpentEl.textContent = `$${totalSpent.toFixed(2)}`;
  if (statRefEl) statRefEl.textContent = `$${refEarnings.toFixed(2)}`;

  const channelsCount = Number(stats.channelsCount ?? stats.approvedChannelsCount ?? 0);
  const campaignsCount = Number(stats.campaignsCount ?? stats.activeCampaignsCount ?? 0);
  if (statChannelsEl) statChannelsEl.textContent = formatCompactCount(channelsCount);
  if (statCampaignsEl) statCampaignsEl.textContent = formatCompactCount(campaignsCount);

  setNavBadge("channels", channelsCount);
  setNavBadge("campaigns", campaignsCount);
}

function renderReferralUI(referralData = {}) {
  if (referralData && typeof referralData === "object") {
    setInvitePayloadCache(referralData);
  }

  const uid = currentUserId || referralData.userId || "guest";
  const refLink =
    referralData.referralLink || buildUnifiedReferralLink(uid, () => getCleanBotUsername());

  const linkInput = document.getElementById("referral-link-input");
  const linkDisplay = document.getElementById("referral-link-display");
  if (linkInput) linkInput.value = refLink;
  if (linkDisplay) linkDisplay.textContent = refLink;

  const countEl = document.getElementById("referral-count");
  const earnedEl = document.getElementById("referral-earnings");
  const listEl = document.getElementById("referrals-list");

  const invitedCount = Number(
    referralData.referralsCount ??
      referralData.invitedCount ??
      (Array.isArray(referralData.referrals) ? referralData.referrals.length : 0)
  );
  const totalCommission = Number(
    referralData.referralEarningsUsd ?? referralData.totalCommissionUsd ?? 0
  );

  if (countEl) countEl.textContent = formatCompactCount(invitedCount);
  if (earnedEl) earnedEl.textContent = `$${totalCommission.toFixed(2)}`;

  if (listEl) {
    const referrals = Array.isArray(referralData.referrals) ? referralData.referrals : [];
    if (!referrals.length) {
      listEl.innerHTML = `<div class="item-card"><p class="hint-text">${escapeHtml(
        safeT("noReferralsYet", "لا توجد إحالات مسجلة بعد في TG Ads.")
      )}</p></div>`;
    } else {
      listEl.innerHTML = referrals
        .map((r) => {
          const rName = escapeHtml(r.name || r.username || `User #${r.id}`);
          const rEarned = Number(r.commissionEarnedUsd ?? r.earnedUsd ?? 0).toFixed(2);
          return `
            <div class="item-card">
              <div class="item-top">
                <strong>${rName}</strong>
                <span class="pill">+$${rEarned}</span>
              </div>
            </div>
          `;
        })
        .join("");
    }
  }
}

async function refreshAllUserData({ force = true } = {}) {
  if (!currentUserId || !api || isAppSyncing) return;
  isAppSyncing = true;

  try {
    const syncOpts = force ? FORCE_SYNC_OPTIONS : undefined;
    const [liveStats, walletOverview, referralsData, notificationsData] = await Promise.all([
      api.fetchLiveStats(currentUserId, syncOpts).catch(() => null),
      api.fetchWalletOverview(currentUserId, "", syncOpts).catch(() => null),
      api.fetchReferrals(currentUserId, typeof getLang === "function" ? getLang() : "ar").catch(() => null),
      api.getNotifications(currentUserId).catch(() => null)
    ]);

    if (walletOverview?.user) {
      currentUser = {
        ...currentUser,
        ...walletOverview.user,
        ...(walletOverview.wallet || {})
      };
    } else if (walletOverview?.wallet) {
      currentUser = {
        ...currentUser,
        ...walletOverview.wallet
      };
    }

    if (liveStats?.user) {
      currentUser = { ...currentUser, ...liveStats.user };
    }

    renderProfileAndStats(currentUser, liveStats || {});

    if (referralsData) {
      renderReferralUI(referralsData);
    } else if (walletOverview?.referral) {
      renderReferralUI(walletOverview.referral);
    }

    if (notificationsData) {
      renderNotificationsModal(notificationsData.notifications || []);
    }

    await Promise.all([
      typeof channelsCtrl?.syncLiveChannelStats === "function"
        ? channelsCtrl.syncLiveChannelStats(currentUserId).catch(() => null)
        : typeof channelsCtrl?.loadChannels === "function"
          ? channelsCtrl.loadChannels().catch(() => null)
          : Promise.resolve(null),
      typeof campaignsCtrl?.syncLiveCampaignStats === "function"
        ? campaignsCtrl.syncLiveCampaignStats().catch(() => null)
        : typeof campaignsCtrl?.loadCampaigns === "function"
          ? campaignsCtrl.loadCampaigns().catch(() => null)
          : Promise.resolve(null)
    ]);

    try {
      window.dispatchEvent(
        new CustomEvent("tgads:live-stats-updated", {
          detail: {
            userId: currentUserId,
            liveStats,
            walletOverview
          }
        })
      );
    } catch {
      // تجاهل أخطاء الحدث
    }
  } finally {
    isAppSyncing = false;
  }
}

function startAppLiveSyncLoop() {
  if (!liveSyncVisibilityBound && typeof document !== "undefined") {
    liveSyncVisibilityBound = true;
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && currentUserId) {
        refreshAllUserData({ force: true }).catch(() => {});
      }
    });
  }

  if (liveSyncIntervalId) {
    clearInterval(liveSyncIntervalId);
    liveSyncIntervalId = null;
  }

  liveSyncIntervalId = setInterval(() => {
    if (typeof document !== "undefined" && document.visibilityState !== "visible") {
      return;
    }
    if (currentUserId) {
      refreshAllUserData({ force: true }).catch(() => {});
    }
  }, LIVE_SYNC_INTERVAL_MS);
}

function bindGlobalUiActions() {
  const langBtn = document.getElementById("btn-open-language");
  if (langBtn && !langBtn.dataset.bound) {
    langBtn.dataset.bound = "true";
    langBtn.addEventListener("click", () => {
      openLanguageModal(() => {
        applyTranslations();
        if (window.__TELEGA_META__) {
          populateChannelSelects(
            window.__TELEGA_META__.languages || [],
            window.__TELEGA_META__.categories || []
          );
          populateCampaignTargetSelects(
            window.__TELEGA_META__.languages || [],
            window.__TELEGA_META__.categories || []
          );
        }
        renderProfileAndStats(currentUser);
      });
    });
  }

  const faqBtn = document.getElementById("btn-open-faq");
  if (faqBtn && !faqBtn.dataset.bound) {
    faqBtn.dataset.bound = "true";
    faqBtn.addEventListener("click", openFaqModal);
  }

  const supportBtn = document.getElementById("btn-open-support");
  if (supportBtn && !supportBtn.dataset.bound) {
    supportBtn.dataset.bound = "true";
    supportBtn.addEventListener("click", () => {
      openSupportModal(api, tg, getCleanBotUsername());
    });
  }

  const officialChannelBtn = document.getElementById("btn-official-channel");
  if (officialChannelBtn && !officialChannelBtn.dataset.bound) {
    officialChannelBtn.dataset.bound = "true";
    officialChannelBtn.addEventListener("click", () => {
      const targetUrl = getOfficialChannelLink();
      if (tg && typeof tg.openTelegramLink === "function") {
        tg.openTelegramLink(targetUrl);
      } else {
        window.open(targetUrl, "_blank", "noopener,noreferrer");
      }
    });
  }

  const copyRefBtn = document.getElementById("btn-copy-referral");
  if (copyRefBtn && !copyRefBtn.dataset.bound) {
    copyRefBtn.dataset.bound = "true";
    copyRefBtn.addEventListener("click", async () => {
      const linkVal =
        document.getElementById("referral-link-input")?.value ||
        buildUnifiedReferralLink(currentUserId, () => getCleanBotUsername());
      const ok = await copyToClipboard(linkVal);
      showToast(ok ? safeT("copied", "تم النسخ") : "تعذر النسخ");
    });
  }

  const shareRefBtn = document.getElementById("btn-share-referral");
  if (shareRefBtn && !shareRefBtn.dataset.bound) {
    shareRefBtn.dataset.bound = "true";
    shareRefBtn.addEventListener("click", async () => {
      await triggerReferralShare(currentUserId, () => getCleanBotUsername());
    });
  }

  const notifBtn = document.getElementById("btn-open-notifications");
  const notifDrawer = document.getElementById("notifications-drawer");
  const closeNotifBtn = document.getElementById("btn-close-notifications");
  if (notifBtn && !notifBtn.dataset.bound) {
    notifBtn.dataset.bound = "true";
    notifBtn.addEventListener("click", async () => {
      if (notifDrawer) {
        notifDrawer.classList.toggle("hidden");
      }
      if (currentUserId && api) {
        const data = await api.getNotifications(currentUserId).catch(() => null);
        if (data) {
          renderNotificationsModal(data.notifications || []);
          await api.markNotificationsRead(currentUserId).catch(() => {});
        }
      }
    });
  }
  if (closeNotifBtn && !closeNotifBtn.dataset.bound) {
    closeNotifBtn.dataset.bound = "true";
    closeNotifBtn.addEventListener("click", () => {
      notifDrawer?.classList.add("hidden");
    });
  }
}

async function bootstrapApp() {
  try {
    initI18n();
    applyTranslations();
  } catch {
    // المتابعة حتى لو تعذرت التهيئة الأولية للترجمة
  }

  const tgUser = getTelegramUserData();
  const startParam = getStartParam();
  const initData = tg?.initData || "";

  api = new ApiService(initData, {
    userId: tgUser?.id || ""
  });

  let meta = null;
  try {
    meta = await api.getMeta();
    window.__TELEGA_META__ = meta;
    if (meta?.botUsername) {
      botUsername = String(meta.botUsername).replace(/^@/, "").trim() || DEFAULT_BOT_USERNAME;
    }
    if (meta?.officialChannel) {
      officialChannelUrl = String(meta.officialChannel).trim() || DEFAULT_OFFICIAL_CHANNEL;
    }
    populateChannelSelects(meta?.languages || [], meta?.categories || []);
    populateCampaignTargetSelects(meta?.languages || [], meta?.categories || []);
  } catch {
    // استخدام القيم الافتراضية لمنصة TG Ads عند تعذر جلب meta
  }

  initNavigation((targetSectionId) => {
    const cleanName = String(targetSectionId || "").replace(/^section-/, "");
    activateSection(cleanName);
    if (currentUserId) {
      refreshAllUserData({ force: true }).catch(() => {});
    }
  });

  bindGlobalUiActions();

  if (!tgUser?.id) {
    applyAdminVisibility(false);
    showAlert("يرجى فتح TG Ads من داخل بوت تيليجرام لتفعيل الحساب والمحفظة.", "warning");
    return;
  }

  currentUserId = String(tgUser.id);
  api.setUserId(currentUserId);

  let initResponse = null;
  try {
    initResponse = await api.initUser(tgUser, {
      referredBy: startParam,
      lang: typeof getLang === "function" ? getLang() : "ar"
    });
    currentUser = initResponse?.user || {
      id: currentUserId,
      firstName: tgUser.first_name,
      lastName: tgUser.last_name,
      username: tgUser.username,
      photoUrl: tgUser.photo_url
    };
  } catch (err) {
    currentUser = {
      id: currentUserId,
      firstName: tgUser.first_name,
      lastName: tgUser.last_name,
      username: tgUser.username,
      photoUrl: tgUser.photo_url
    };
    showAlert(err?.message || "تعذر مزامنة بيانات المستخدم مع TG Ads", "warning");
  }

  const isAdmin = Boolean(
    initResponse?.isAdmin ||
      initResponse?.user?.isAdmin ||
      (meta?.adminIds && Array.isArray(meta.adminIds) && meta.adminIds.includes(String(currentUserId)))
  );

  const moduleCtx = {
    api,
    userId: currentUserId,
    user: currentUser,
    botUsername: getCleanBotUsername(),
    rules: meta?.rules || null,
    isAdmin
  };

  channelsCtrl = initChannelsModule(moduleCtx);
  campaignsCtrl = initCampaignsModule(moduleCtx);
  walletCtrl = initWalletModule(moduleCtx);
  adminCtrl = initAdminModule(moduleCtx);

  applyAdminVisibility(isAdmin, currentUserId);

  renderProfileAndStats(currentUser, initResponse?.stats || {});
  renderReferralUI(initResponse?.referral || { userId: currentUserId });

  await initWalletAndReferralModule(currentUserId, getCleanBotUsername(), startParam).catch(() => {});
  await refreshAllUserData({ force: true }).catch(() => {});
  startAppLiveSyncLoop();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", bootstrapApp);
} else {
  void bootstrapApp();
}
