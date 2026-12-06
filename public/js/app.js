import {
  initLanguage,
  setLanguage,
  getCurrentLanguage,
  t
} from "/js/language/i18n.js";
import {
  showToast,
  showAlert,
  formatUsd,
  formatDate,
  copyToClipboard,
  openModal,
  closeModal,
  openLanguageModal,
  openFaqModal,
  openSupportModal,
  renderNotificationsModal,
  setNavBadge,
  activateSection,
  initNavigation
} from "/js/modules/ui.js";
import { ApiService } from "/js/modules/api.js";
import {
  initChannelsModule,
  populateChannelSelects,
  syncLiveChannelStats
} from "/js/modules/channels.js";
import {
  initCampaignsModule,
  populateCampaignTargetSelects,
  syncLiveCampaignStats
} from "/js/modules/campaigns.js";
import {
  initWalletModule,
  refreshWallet,
  triggerReferralShare,
  buildUnifiedReferralLink,
  setInvitePayloadCache,
  syncLiveWalletStats
} from "/js/modules/wallet.js";
import {
  initAdminModule,
  refreshAdminDashboard,
  setCurrentAdminContext
} from "/js/modules/admin.js";

const OWNER_TELEGRAM_ID = "8510035364";
const FALLBACK_BOT_USERNAME = "adTelega_bot";

let currentUserId = null;
let currentUserData = null;
let currentBotUsername = FALLBACK_BOT_USERNAME;
let currentRules = {
  minDepositUsd: 10,
  minWithdrawalUsd: 30,
  withdrawalFeeUsd: 3,
  depositAddress: ""
};
let apiService = null;
let walletController = null;
let channelsController = null;
let campaignsController = null;
let adminController = null;
let isAppBootstrapping = false;
let notificationsSyncInFlight = null;

function getTelegramWebApp() {
  try {
    return window.Telegram?.WebApp || null;
  } catch {
    return null;
  }
}

function getTelegramUser() {
  const tg = getTelegramWebApp();
  const tgUser = tg?.initDataUnsafe?.user;
  if (tgUser && tgUser.id) {
    return tgUser;
  }
  return null;
}

function getInitData() {
  const tg = getTelegramWebApp();
  return tg?.initData || "";
}

function getStartParam() {
  const tg = getTelegramWebApp();
  const fromTg = tg?.initDataUnsafe?.start_param;
  if (fromTg) return String(fromTg).trim();

  try {
    const params = new URLSearchParams(window.location.search);
    return (
      params.get("tgWebAppStartParam") ||
      params.get("startapp") ||
      params.get("start") ||
      ""
    ).trim();
  } catch {
    return "";
  }
}

function resolveUserId() {
  if (currentUserId) return String(currentUserId);
  const tgUser = getTelegramUser();
  if (tgUser?.id) return String(tgUser.id);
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

function saveUserId(uid) {
  if (!uid) return;
  currentUserId = String(uid).trim();
  try {
    localStorage.setItem("telega_ads_uid", currentUserId);
    const uidInput = document.getElementById("activeUserIdInput");
    if (uidInput) {
      uidInput.value = currentUserId;
    }
  } catch {
    // تجاهل أخطاء التخزين
  }
}

function syncAdminAccess(userId, adminKey = "") {
  const uid = String(userId || resolveUserId() || "").trim();
  const adminSection = document.getElementById("section-admin");
  const adminNavBtn = document.getElementById("nav-admin-btn");
  const isOwnerCandidate = uid === OWNER_TELEGRAM_ID;

  if (adminKey) {
    setCurrentAdminContext(uid, adminKey);
  } else if (uid) {
    setCurrentAdminContext(uid);
  }

  if (!isOwnerCandidate) {
    if (adminSection) {
      adminSection.classList.add("hidden-admin");
      adminSection.classList.remove("owner-unlocked", "active");
    }
    if (adminNavBtn) {
      adminNavBtn.classList.add("hidden", "hidden-admin");
      adminNavBtn.disabled = true;
    }
    return false;
  }

  if (adminNavBtn) {
    adminNavBtn.classList.remove("hidden", "hidden-admin");
    adminNavBtn.disabled = false;
  }
  return true;
}

function renderAccountProfile(user = {}, stats = {}) {
  const tgUser = getTelegramUser();
  const displayName =
    user?.name ||
    [tgUser?.first_name, tgUser?.last_name].filter(Boolean).join(" ").trim() ||
    tgUser?.username ||
    "مستخدم TG Ads";
  const username = user?.username || tgUser?.username || "";
  const uid = String(user?.id || user?.telegramId || resolveUserId() || "");

  const nameEl = document.getElementById("account-name");
  const userEl = document.getElementById("account-username");
  const idEl = document.getElementById("account-id");
  const avatarEl = document.getElementById("account-avatar");

  if (nameEl) nameEl.textContent = displayName;
  if (userEl) userEl.textContent = username ? `@${String(username).replace(/^@/, "")}` : "TG Ads";
  if (idEl) idEl.textContent = uid ? `ID: ${uid}` : "";
  if (avatarEl) {
    const firstChar = Array.from(String(displayName).replace(/^@/, ""))[0] || "T";
    avatarEl.textContent = firstChar.toUpperCase();
  }

  const refLink = buildUnifiedReferralLink(uid, () => currentBotUsername);
  const refInput = document.getElementById("referralLinkInput");
  if (refInput) {
    refInput.value = refLink;
  }

  const refCountEl = document.getElementById("statReferralsCount");
  if (refCountEl) {
    const count =
      stats?.referralsCount ??
      user?.referralsCount ??
      (Array.isArray(user?.referrals) ? user.referrals.length : 0);
    refCountEl.textContent = String(Number(count) || 0);
  }
}

async function syncNotificationsAndBadges() {
  const uid = resolveUserId();
  if (!uid || !apiService || typeof apiService.getNotifications !== "function") return;

  if (notificationsSyncInFlight) {
    return notificationsSyncInFlight;
  }

  notificationsSyncInFlight = (async () => {
    try {
      const res = await apiService.getNotifications(uid);
      const list = Array.isArray(res?.notifications)
        ? res.notifications
        : Array.isArray(res)
          ? res
          : [];
      renderNotificationsModal(list);
      const unreadCount = list.filter((n) => !n?.read).length;
      setNavBadge("notifications", unreadCount);
    } catch {
      // تجاهل أخطاء جلب الإشعارات الصامتة
    } finally {
      notificationsSyncInFlight = null;
    }
  })();

  return notificationsSyncInFlight;
}

async function refreshAllModules() {
  const uid = resolveUserId();
  if (!uid) return;

  await Promise.allSettled([
    refreshWallet(uid),
    channelsController?.loadChannels ? channelsController.loadChannels() : Promise.resolve(),
    campaignsController?.loadCampaigns ? campaignsController.loadCampaigns() : Promise.resolve(),
    syncNotificationsAndBadges()
  ]);

  if (uid === OWNER_TELEGRAM_ID) {
    await refreshAdminDashboard(uid).catch(() => {});
  }
}

function bindTopAndAccountEvents() {
  const langBtn = document.getElementById("btn-open-language");
  if (langBtn && !langBtn.dataset.bound) {
    langBtn.dataset.bound = "true";
    langBtn.addEventListener("click", () => {
      openLanguageModal(async (nextLang) => {
        if (nextLang && currentUserId && apiService?.initUser) {
          try {
            await apiService.initUser(currentUserId, { lang: nextLang });
          } catch {
            // تجاهل
          }
        }
        const meta = window.__TELEGA_META__ || {};
        populateChannelSelects(meta.languages || [], meta.categories || []);
        populateCampaignTargetSelects(meta.languages || [], meta.categories || []);
        renderAccountProfile(currentUserData || {});
      });
    });
  }

  const faqBtn = document.getElementById("btn-open-faq");
  if (faqBtn && !faqBtn.dataset.bound) {
    faqBtn.dataset.bound = "true";
    faqBtn.addEventListener("click", () => openFaqModal());
  }

  const supportBtn = document.getElementById("btn-open-support");
  if (supportBtn && !supportBtn.dataset.bound) {
    supportBtn.dataset.bound = "true";
    supportBtn.addEventListener("click", () =>
      openSupportModal(apiService, getTelegramWebApp(), currentBotUsername)
    );
  }

  const notifBtn = document.getElementById("btn-open-notifications");
  if (notifBtn && !notifBtn.dataset.bound) {
    notifBtn.dataset.bound = "true";
    notifBtn.addEventListener("click", async () => {
      await syncNotificationsAndBadges();
      const drawer = document.getElementById("notifications-drawer");
      if (drawer) {
        drawer.classList.toggle("hidden");
      }
      if (apiService?.markNotificationsRead) {
        await apiService.markNotificationsRead().catch(() => {});
        setNavBadge("notifications", 0);
      }
    });
  }

  const closeNotifDrawerBtn = document.getElementById("btn-close-notifications-drawer");
  if (closeNotifDrawerBtn && !closeNotifDrawerBtn.dataset.bound) {
    closeNotifDrawerBtn.dataset.bound = "true";
    closeNotifDrawerBtn.addEventListener("click", () => {
      document.getElementById("notifications-drawer")?.classList.add("hidden");
    });
  }

  const copyRefBtn = document.getElementById("copyReferralLinkBtn");
  if (copyRefBtn && !copyRefBtn.dataset.bound) {
    copyRefBtn.dataset.bound = "true";
    copyRefBtn.addEventListener("click", async () => {
      const uid = resolveUserId();
      const link =
        document.getElementById("referralLinkInput")?.value ||
        buildUnifiedReferralLink(uid, () => currentBotUsername);
      const ok = await copyToClipboard(link);
      showToast(ok ? "تم نسخ رابط الإحالة الخاص بـ TG Ads" : "تعذر نسخ الرابط");
    });
  }

  const shareRefBtn = document.getElementById("shareReferralLinkBtn");
  if (shareRefBtn && !shareRefBtn.dataset.bound) {
    shareRefBtn.dataset.bound = "true";
    shareRefBtn.addEventListener("click", async () => {
      const uid = resolveUserId();
      await triggerReferralShare(uid, () => currentBotUsername);
    });
  }

  window.addEventListener("tgads:live-stats-updated", (event) => {
    const detail = event?.detail;
    if (detail && typeof detail === "object") {
      renderAccountProfile(detail.user || currentUserData || {}, detail);
    }
  });
}

async function bootstrapTgAdsApp() {
  if (isAppBootstrapping) return;
  isAppBootstrapping = true;

  try {
    const tg = getTelegramWebApp();
    if (tg) {
      try {
        tg.ready();
        tg.expand();
      } catch {
        // تجاهل في حال عدم توفر بعض دوال WebApp
      }
    }

    initLanguage();

    const initialUid = resolveUserId();
    const initialAdminKey = "";
    apiService = new ApiService(getInitData(), {
      userId: initialUid,
      adminKey: initialAdminKey
    });

    syncAdminAccess(initialUid, initialAdminKey);

    let meta = null;
    try {
      meta = await apiService.getMeta();
      if (meta && typeof meta === "object") {
        window.__TELEGA_META__ = meta;
        if (meta.botUsername) {
          currentBotUsername = String(meta.botUsername).replace(/^@/, "") || FALLBACK_BOT_USERNAME;
        }
        if (meta.rules && typeof meta.rules === "object") {
          currentRules = { ...currentRules, ...meta.rules };
        }
      }
    } catch {
      meta = window.__TELEGA_META__ || null;
    }

    populateChannelSelects(meta?.languages || [], meta?.categories || []);
    populateCampaignTargetSelects(meta?.languages || [], meta?.categories || []);

    const tgUser = getTelegramUser();
    const startParam = getStartParam();
    const referredBy = startParam.startsWith("ref_") ? startParam.replace(/^ref_/i, "") : "";
    const activeLang = getCurrentLanguage();

    let initResponse = null;
    if (tgUser?.id) {
      saveUserId(tgUser.id);
      apiService.setUserId(tgUser.id);
      initResponse = await apiService.initUser(tgUser, {
        referredBy,
        lang: activeLang
      }).catch(() => null);
    } else if (initialUid) {
      saveUserId(initialUid);
      apiService.setUserId(initialUid);
      initResponse = await apiService.initUser(initialUid, {
        referredBy,
        lang: activeLang
      }).catch(() => null);
    }

    if (initResponse?.user) {
      currentUserData = initResponse.user;
      const resolvedId = String(initResponse.user.id || initResponse.user.telegramId || resolveUserId() || "");
      if (resolvedId) {
        saveUserId(resolvedId);
        apiService.setUserId(resolvedId);
      }
    }
    if (initResponse?.botUsername) {
      currentBotUsername = String(initResponse.botUsername).replace(/^@/, "") || currentBotUsername;
    }
    if (initResponse?.referral) {
      setInvitePayloadCache(initResponse.referral);
    }
    if (initResponse?.rules && typeof initResponse.rules === "object") {
      currentRules = { ...currentRules, ...initResponse.rules };
    }

    const finalUid = resolveUserId();
    syncAdminAccess(finalUid);

    const moduleContext = {
      api: apiService,
      userId: finalUid,
      user: currentUserData,
      botUsername: currentBotUsername,
      rules: currentRules
    };

    walletController = initWalletModule(moduleContext);
    channelsController = initChannelsModule(moduleContext);
    campaignsController = initCampaignsModule(moduleContext);
    adminController = initAdminModule({
      userId: finalUid,
      adminKey: initialAdminKey
    });

    initNavigation((targetSectionId) => {
      const cleanSection = String(targetSectionId || "").replace(/^section-/, "");
      if (cleanSection === "wallet" && finalUid) {
        refreshWallet(finalUid).catch(() => {});
      } else if (cleanSection === "channels" && finalUid) {
        channelsController?.loadChannels?.().catch(() => {});
      } else if (cleanSection === "campaigns" && finalUid) {
        campaignsController?.loadCampaigns?.().catch(() => {});
      } else if (cleanSection === "admin" && finalUid === OWNER_TELEGRAM_ID) {
        refreshAdminDashboard(finalUid).catch(() => {});
      }
    });

    bindTopAndAccountEvents();
    renderAccountProfile(currentUserData || {});

    if (finalUid) {
      await refreshAllModules();
      await Promise.allSettled([
        syncLiveWalletStats(finalUid),
        syncLiveChannelStats(finalUid),
        syncLiveCampaignStats()
      ]);
      renderAccountProfile(currentUserData || {});
    }

    activateSection("account");
  } finally {
    isAppBootstrapping = false;
  }
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", () => {
    bootstrapTgAdsApp().catch(() => {});
  });
} else {
  bootstrapTgAdsApp().catch(() => {});
}
