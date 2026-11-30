import { detectSmartLanguage, setLanguage, ALL_19_LANGUAGES, getLang } from "./language/i18n.js";
import { ApiService } from "./modules/api.js";
import {
  initNavigation,
  openFaqModal,
  openLanguageModal,
  openSupportModal,
  updateActiveNavPill
} from "./modules/ui.js";
import { initChannelsModule } from "./modules/channels.js";
import { initCampaignsModule } from "./modules/campaigns.js";
import {
  initWalletAndReferralModule,
  buildUnifiedReferralLink,
  setInvitePayloadCache
} from "./modules/wallet.js";
import { initAdminModule } from "./modules/admin.js";

async function safeImport(path) {
  try {
    return await import(path);
  } catch {
    return {};
  }
}

function concealAdminUiBeforeAuth() {
  const adminSection = document.getElementById("section-admin");
  const adminNavBtn = document.getElementById("nav-admin-btn");
  const navTriggers = document.querySelectorAll('[data-target="section-admin"], [data-section="section-admin"]');

  if (adminSection) {
    adminSection.classList.remove("owner-unlocked", "active");
    adminSection.classList.add("hidden");
    adminSection.setAttribute("hidden", "");
    adminSection.setAttribute("aria-hidden", "true");
  }
  if (adminNavBtn) {
    adminNavBtn.classList.remove("owner-unlocked", "active");
    adminNavBtn.classList.add("hidden");
    adminNavBtn.setAttribute("hidden", "");
    adminNavBtn.setAttribute("aria-hidden", "true");
    adminNavBtn.disabled = true;
  }
  navTriggers.forEach((el) => {
    el.classList.remove("owner-unlocked", "active");
    el.classList.add("hidden");
    el.setAttribute("hidden", "");
    el.setAttribute("aria-hidden", "true");
    if ("disabled" in el) {
      el.disabled = true;
    }
  });
}

function generateFallbackAvatar(name) {
  const initial = encodeURIComponent((name || "U").charAt(0).toUpperCase());
  return `data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120"><rect width="120" height="120" fill="%232aabee"/><text x="50%" y="54%" dominant-baseline="middle" text-anchor="middle" fill="white" font-size="52" font-family="sans-serif" font-weight="bold">${initial}</text></svg>`;
}

function getReferralCodeFromUrl(tg) {
  try {
    const startParam = tg?.initDataUnsafe?.start_param;
    if (startParam) return String(startParam).trim().replace(/^ref_/i, "");
    const params = new URLSearchParams(window.location.search);
    return (params.get("ref") || params.get("start") || "").trim().replace(/^ref_/i, "");
  } catch {
    return "";
  }
}

function resolveUserId(tgUser) {
  const tgId = tgUser?.id ? String(tgUser.id).trim() : "";
  if (tgId) {
    return tgId;
  }

  try {
    const params = new URLSearchParams(window.location.search);
    const fromQuery = params.get("uid")?.trim() || params.get("tg_id")?.trim();
    if (fromQuery) {
      localStorage.setItem("telega_ads_uid", fromQuery);
      return fromQuery;
    }
  } catch {
    // تجاهل أخطاء الوصول إلى URL أو localStorage
  }

  const tgUsername = tgUser?.username ? String(tgUser.username).trim() : "";
  if (tgUsername) {
    return tgUsername;
  }

  try {
    const saved = localStorage.getItem("telega_ads_uid")?.trim();
    if (saved) return saved;
  } catch {
    // تجاهل أخطاء localStorage
  }

  return "";
}

function populateSelectOptions() {
  const meta = window.__TELEGA_META__;
  const langSwitcher = document.getElementById("lang-switcher");
  const chLang = document.getElementById("channel-language");
  const targetLang = document.getElementById("target-language");
  const chCat = document.getElementById("channel-category");
  const targetCat = document.getElementById("target-category");

  const activeLang = typeof getLang === "function" ? getLang() : "en";

  if (langSwitcher && Array.isArray(ALL_19_LANGUAGES)) {
    langSwitcher.innerHTML = ALL_19_LANGUAGES.map(
      (l) => `<option value="${l.code}" ${l.code === activeLang ? "selected" : ""}>${l.label}</option>`
    ).join("");
  }

  if (chLang && Array.isArray(ALL_19_LANGUAGES)) {
    chLang.innerHTML = ALL_19_LANGUAGES.map(
      (l) => `<option value="${l.code}">${l.label}</option>`
    ).join("");
  }

  if (targetLang && Array.isArray(ALL_19_LANGUAGES)) {
    targetLang.innerHTML =
      `<option value="all">الكل / All</option>` +
      ALL_19_LANGUAGES.map((l) => `<option value="${l.code}">${l.label}</option>`).join("");
  }

  if (meta?.categories) {
    const catOptions = (meta.categories || []).map(
      (c) => `<option value="${c.id}">${activeLang === "ar" ? c.ar : c.en}</option>`
    );
    if (chCat) chCat.innerHTML = catOptions.join("");
    if (targetCat) targetCat.innerHTML = `<option value="all">الكل / All</option>` + catOptions.join("");
  }

  if (Array.isArray(meta?.languages) && Array.isArray(meta?.categories)) {
    if (chLang && meta.languages.length) {
      chLang.innerHTML = meta.languages.map((l) => `<option value="${l}">${l}</option>`).join("");
    }
    if (targetLang && meta.languages.length) {
      targetLang.innerHTML =
        `<option value="all">الكل / All</option>` +
        meta.languages.map((l) => `<option value="${l}">${l}</option>`).join("");
    }
  }
}

async function renderReferralSection(userId, optionalHelpers, botUsername = "adTelega_bot") {
  if (!userId) return;

  const { fetchReferrals } = optionalHelpers.apiMod || {};
  const { formatUsd, formatDate } = optionalHelpers.uiMod || {};
  const { t } = optionalHelpers.i18nMod || {};

  let data = null;
  if (typeof fetchReferrals === "function") {
    data = await fetchReferrals(userId);
  }
  if (!data) return;

  if (data.referralLink) {
    setInvitePayloadCache(data);
  }

  const refCode = String(data.referralCode || userId).replace(/^ref_/i, "");
  const unifiedLink =
    data.referralLink || buildUnifiedReferralLink(refCode, botUsername);

  const linkInput = document.getElementById("referralLinkInput");
  if (linkInput) {
    linkInput.value = unifiedLink;
  }

  const inlineBrandLink = document.getElementById("referralInlineBrandLink");
  if (inlineBrandLink) {
    inlineBrandLink.href = unifiedLink;
  }

  const previewBox = document.getElementById("referralInvitePreviewBox");
  if (previewBox && data.inviteHtml) {
    previewBox.innerHTML = data.inviteHtml.replace(/\n/g, "<br />");
  }

  const countEl = document.getElementById("statReferredCount");
  if (countEl) countEl.textContent = String(data.referredCount || 0);

  const earnedEl = document.getElementById("statReferralTotalEarned");
  if (earnedEl && typeof formatUsd === "function") {
    earnedEl.textContent = formatUsd(data.referralEarningsUsd || 0);
  }

  const tbody = document.getElementById("referredUsersBody");
  if (tbody) {
    const list = Array.isArray(data.referredUsers) ? data.referredUsers : [];
    if (!list.length) {
      const noDataText = typeof t === "function" ? t("noData") : "No data";
      tbody.innerHTML = `<tr><td colspan="3">${noDataText}</td></tr>`;
    } else {
      tbody.innerHTML = list
        .map((u) => {
          const earnedFormatted =
            typeof formatUsd === "function"
              ? formatUsd(u.totalEarnedUsd)
              : String(u.totalEarnedUsd ?? 0);
          const dateFormatted =
            typeof formatDate === "function"
              ? formatDate(u.createdAt)
              : String(u.createdAt ?? "");
          return `
            <tr>
              <td><code>${u.uid ?? ""}</code></td>
              <td>${earnedFormatted}</td>
              <td>${dateFormatted}</td>
            </tr>
          `;
        })
        .join("");
    }
  }
}

async function refreshNotificationsSafe(userId, apiMod, uiMod) {
  if (!userId) return;
  try {
    let items = [];
    if (typeof apiMod?.fetchNotifications === "function") {
      const data = await apiMod.fetchNotifications(userId);
      items = Array.isArray(data?.notifications) ? data.notifications : [];
    } else if (typeof apiMod?.api?.getNotifications === "function") {
      const data = await apiMod.api.getNotifications(userId);
      items = Array.isArray(data?.notifications) ? data.notifications : [];
    }
    if (typeof uiMod?.renderNotifications === "function") {
      uiMod.renderNotifications(items);
    }
    if (typeof uiMod?.renderNotificationsModal === "function") {
      uiMod.renderNotificationsModal(items);
    }
  } catch {
    // الإبقاء على استجابة الواجهة في حال فشل جلب الإشعارات
  }
}

export async function bootstrapApp() {
  // إخفاء قسم الإدارة وأزراره فوراً قبل أي تحقق أو عرض
  concealAdminUiBeforeAuth();

  const tg = window.Telegram?.WebApp;
  if (tg) {
    tg.ready();
    tg.expand();
    tg.setHeaderColor("#0b0f19");
    tg.setBackgroundColor("#0b0f19");
  }

  const [i18nMod, apiMod, uiMod, walletMod] = await Promise.all([
    safeImport("./language/i18n.js"),
    safeImport("./modules/api.js"),
    safeImport("./modules/ui.js"),
    safeImport("./modules/wallet.js")
  ]);

  const optionalHelpers = { i18nMod, apiMod, uiMod, walletMod };
  const showAlert = typeof uiMod.showAlert === "function" ? uiMod.showAlert : null;
  const showToast = typeof uiMod.showToast === "function" ? uiMod.showToast : null;

  // 1. Smart User & Referral Detection
  const tgUser = tg?.initDataUnsafe?.user || {};
  const fullName =
    [tgUser.first_name, tgUser.last_name].filter(Boolean).join(" ") || "Telegram User";
  const secretTelegramId = tgUser.id ? String(tgUser.id) : "";
  const secretUsername = tgUser.username ? String(tgUser.username) : "";
  const photoUrl = tgUser.photo_url || generateFallbackAvatar(fullName);

  const resolvedId = resolveUserId(tgUser);
  let currentUserId = resolvedId || secretTelegramId || secretUsername || "user_demo_01";
  const incomingRef = getReferralCodeFromUrl(tg);
  const getUserId = () => currentUserId;

  // 2. Smart Language Detection & Translations
  const detectedLang = detectSmartLanguage(tgUser.language_code);
  setLanguage(detectedLang);
  if (typeof i18nMod.applyTranslations === "function") {
    try {
      i18nMod.applyTranslations();
    } catch {
      // تجاهل أخطاء الترجمة الأولية
    }
  }

  // 3. Render Public Profile Info, User Badge & Bottom Nav Avatar
  const nameEl = document.getElementById("user-display-name");
  const avatarEl = document.getElementById("user-avatar");
  const navAvatarEl = document.getElementById("nav-user-avatar");
  const badgeEl = document.getElementById("user-badge");

  if (nameEl) nameEl.textContent = fullName;
  if (badgeEl) {
    badgeEl.textContent = tgUser.is_premium ? "PRO" : "MEMBER";
  }
  if (avatarEl) {
    avatarEl.src = photoUrl;
    avatarEl.onerror = () => {
      avatarEl.src = generateFallbackAvatar(fullName);
    };
  }
  if (navAvatarEl) {
    navAvatarEl.src = photoUrl;
    navAvatarEl.onerror = () => {
      navAvatarEl.src = generateFallbackAvatar(fullName);
    };
  }

  const uidInput = document.getElementById("activeUserIdInput");
  if (uidInput) uidInput.value = currentUserId;

  // 4. Sync with Backend & Strictly Verify Admin Privilege
  const initData = String(tg?.initData || "").trim();
  const apiClient = new ApiService(initData);
  if (typeof apiClient.setUserId === "function") {
    apiClient.setUserId(currentUserId);
  }

  let isAdminVerified = false;
  let officialChannelUrl = "https://t.me/TelegaAdsOfficial";
  let botUsername = "adTelega_bot";

  if (typeof apiMod.fetchMeta === "function") {
    try {
      window.__TELEGA_META__ = await apiMod.fetchMeta();
      if (window.__TELEGA_META__?.botUsername) {
        botUsername = String(window.__TELEGA_META__.botUsername).replace(/^@/, "");
      }
      populateSelectOptions();
    } catch {
      // عدم إيقاف التطبيق عند فشل جلب الميتا
    }
  } else if (typeof apiMod.api?.getMeta === "function") {
    try {
      window.__TELEGA_META__ = await apiMod.api.getMeta();
      if (window.__TELEGA_META__?.botUsername) {
        botUsername = String(window.__TELEGA_META__.botUsername).replace(/^@/, "");
      }
      populateSelectOptions();
    } catch {
      // عدم إيقاف التطبيق إذا لم يكن getMeta متاحاً
    }
  }

  if (initData) {
    try {
      const syncResponse = await apiClient.syncUser({
        firstName: tgUser.first_name || "",
        lastName: tgUser.last_name || "",
        languageCode: detectedLang,
        referredBy: incomingRef || undefined
      });

      if (syncResponse?.uid) {
        currentUserId = String(syncResponse.uid).trim();
        if (typeof apiClient.setUserId === "function") {
          apiClient.setUserId(currentUserId);
        }
        if (uidInput) uidInput.value = currentUserId;
      }

      isAdminVerified =
        syncResponse?.success === true &&
        syncResponse?.isAdmin === true &&
        syncResponse?.isOwner === true;

      if (syncResponse?.officialChannel) officialChannelUrl = syncResponse.officialChannel;
      if (syncResponse?.botUsername) {
        botUsername = String(syncResponse.botUsername).replace(/^@/, "");
      }
      if (syncResponse?.referral) {
        setInvitePayloadCache(syncResponse.referral);
      }
    } catch {
      isAdminVerified = false;
    }
  } else {
    isAdminVerified = false;
  }

  if (typeof apiMod.initUser === "function" && initData) {
    try {
      const initRes = await apiMod.initUser(currentUserId, { referredBy: incomingRef });
      if (initRes?.referral) {
        setInvitePayloadCache(initRes.referral);
      }
      if (initRes?.isAdmin !== true || initRes?.isOwner !== true) {
        isAdminVerified = false;
      }
    } catch {
      // عدم إيقاف تشغيل التطبيق إذا لم يكن endpoint التهيئة متاحاً
    }
  }

  // تهيئة رابط الإحالة الموحّد في الواجهة فوراً
  const initialRefLink = buildUnifiedReferralLink(currentUserId, botUsername);
  const inlineBrandLink = document.getElementById("referralInlineBrandLink");
  if (inlineBrandLink) {
    inlineBrandLink.href = initialRefLink;
  }

  const refreshWalletAndReferrals = async () => {
    if (typeof walletMod.refreshWallet === "function") {
      await walletMod.refreshWallet(currentUserId, incomingRef);
    }
    await renderReferralSection(currentUserId, optionalHelpers, botUsername);
  };

  // 5. Initialize Modules with Strict Admin Isolation
  const modCtx = {
    api: apiClient,
    userId: currentUserId,
    isOwner: isAdminVerified,
    isAdmin: isAdminVerified,
    botUsername,
    user: { favoriteChannels: [] }
  };

  initAdminModule(modCtx, isAdminVerified, {
    onWalletRefresh: () => {
      if (typeof walletMod.refreshWallet === "function") {
        return walletMod.refreshWallet(currentUserId, incomingRef);
      }
      return Promise.resolve();
    }
  });

  const channelsCtrl = initChannelsModule(modCtx);
  const campaignsCtrl = initCampaignsModule(modCtx);
  initWalletAndReferralModule(
    secretTelegramId || currentUserId,
    botUsername,
    incomingRef
  );

  if (typeof walletMod.bindWalletEvents === "function") {
    try {
      walletMod.bindWalletEvents(getUserId, refreshWalletAndReferrals, () => botUsername);
    } catch {
      // تجاهل أخطاء الربط الاختيارية
    }
  }

  initNavigation((sectionId) => {
    if (sectionId === "section-admin" && !isAdminVerified) {
      concealAdminUiBeforeAuth();
      return;
    }
    if (sectionId === "section-channels") channelsCtrl?.loadChannels?.();
    if (sectionId === "section-campaigns") campaignsCtrl?.loadCampaigns?.();
    if (sectionId === "section-wallet" || sectionId === "section-referral" || sectionId === "section-referrals") {
      renderReferralSection(currentUserId, optionalHelpers, botUsername).catch(() => {});
    }
  });

  if (typeof uiMod.activateSection === "function") {
    document.querySelectorAll(".nav-btn").forEach((btn) => {
      if (btn.dataset.sectionBound) return;
      btn.dataset.sectionBound = "true";
      btn.addEventListener("click", () => {
        const target = btn.getAttribute("data-section") || btn.getAttribute("data-target");
        if (target === "section-admin" && !isAdminVerified) {
          concealAdminUiBeforeAuth();
          return;
        }
        if (target) {
          uiMod.activateSection(target);
        }
      });
    });
  }

  // 6. Account, Notifications & Referral Interactive Controls
  const triggerLanguageModal = () =>
    openLanguageModal(() => {
      populateSelectOptions();
      channelsCtrl?.loadChannels?.();
      campaignsCtrl?.loadCampaigns?.();
      renderReferralSection(currentUserId, optionalHelpers, botUsername).catch(() => {});
    });

  document.getElementById("btn-header-lang")?.addEventListener("click", triggerLanguageModal);
  document
    .querySelector('[data-action="open-language"]')
    ?.addEventListener("click", triggerLanguageModal);

  document.getElementById("lang-switcher")?.addEventListener("change", (e) => {
    setLanguage(e.target.value);
    populateSelectOptions();
  });

  const langToggleBtn = document.getElementById("langToggleBtn");
  if (
    langToggleBtn &&
    typeof i18nMod.setLang === "function" &&
    typeof i18nMod.getLang === "function"
  ) {
    langToggleBtn.addEventListener("click", () => {
      const nextLang = i18nMod.getLang() === "ar" ? "en" : "ar";
      i18nMod.setLang(nextLang);
      if (typeof i18nMod.applyTranslations === "function") {
        i18nMod.applyTranslations();
      }
      populateSelectOptions();
      refreshWalletAndReferrals().catch((err) => {
        if (showAlert) showAlert(err.message, "error");
      });
    });
  }

  const switchBtn = document.getElementById("switchUserBtn");
  if (switchBtn && uidInput) {
    switchBtn.addEventListener("click", async () => {
      const nextUid = uidInput.value.trim();
      if (!nextUid) return;
      currentUserId = nextUid;
      modCtx.userId = currentUserId;
      if (typeof apiClient.setUserId === "function") {
        apiClient.setUserId(currentUserId);
      }
      try {
        localStorage.setItem("telega_ads_uid", currentUserId);
      } catch {
        // تجاهل أخطاء localStorage
      }
      try {
        if (typeof apiMod.initUser === "function") {
          await apiMod.initUser(currentUserId, { referredBy: incomingRef });
        }
        await refreshWalletAndReferrals();
        await refreshNotificationsSafe(currentUserId, apiMod, uiMod);
        if (showAlert) {
          showAlert("تم تحديث بيانات الحساب", "success");
        }
      } catch (err) {
        if (showAlert) showAlert(err.message, "error");
      }
    });
  }

  const refreshBtn = document.getElementById("refreshWalletBtn");
  if (refreshBtn) {
    refreshBtn.addEventListener("click", async () => {
      try {
        await refreshWalletAndReferrals();
        if (showAlert) {
          showAlert("تم تحديث البيانات لحظياً", "success");
        }
      } catch (err) {
        if (showAlert) showAlert(err.message, "error");
      }
    });
  }

  const copyRefBtn = document.getElementById("copyReferralLinkBtn");
  if (copyRefBtn && typeof uiMod.copyToClipboard === "function") {
    copyRefBtn.addEventListener("click", async () => {
      const val =
        document.getElementById("referralLinkInput")?.value ||
        buildUnifiedReferralLink(currentUserId, botUsername);
      await uiMod.copyToClipboard(val);
      if (showAlert) {
        const copiedMsg = typeof i18nMod.t === "function" ? i18nMod.t("copied") : "Copied";
        showAlert(copiedMsg, "success");
      }
    });
  }

  document.querySelector('[data-action="open-faq"]')?.addEventListener("click", openFaqModal);
  document.querySelector('[data-action="open-support"]')?.addEventListener("click", () =>
    openSupportModal(apiClient, tg, botUsername)
  );

  document.querySelector('[data-action="open-channel"]')?.addEventListener("click", () => {
    if (tg?.openTelegramLink) {
      tg.openTelegramLink(officialChannelUrl);
    } else {
      window.open(officialChannelUrl, "_blank");
    }
  });

  await refreshNotificationsSafe(currentUserId, apiMod, uiMod);

  document.getElementById("btn-toggle-notifications")?.addEventListener("click", async () => {
    if (typeof uiMod.togglePanelVisibility === "function") {
      uiMod.togglePanelVisibility("notifications-drawer");
    }
    await refreshNotificationsSafe(currentUserId, apiMod, uiMod);
  });

  document.getElementById("btn-close-notifications-drawer")?.addEventListener("click", () => {
    if (typeof uiMod.togglePanelVisibility === "function") {
      uiMod.togglePanelVisibility("notifications-drawer", false);
    }
  });

  document.getElementById("btn-notifications")?.addEventListener("click", async () => {
    await refreshNotificationsSafe(currentUserId, apiMod, uiMod);
    document.getElementById("notifications-modal")?.classList.remove("hidden");
  });

  document.getElementById("btn-close-notifications-modal")?.addEventListener("click", () => {
    document.getElementById("notifications-modal")?.classList.add("hidden");
  });

  document.getElementById("btn-close-notifications")?.addEventListener("click", () => {
    document.getElementById("notifications-modal")?.classList.add("hidden");
    if (typeof uiMod.togglePanelVisibility === "function") {
      uiMod.togglePanelVisibility("notifications-drawer", false);
    }
  });

  // تحميل بيانات الإحالة الأولية بأمان دون تعطيل الواجهة
  renderReferralSection(currentUserId, optionalHelpers, botUsername).catch(() => {});

  // 7. Reveal App Smoothly & Position Active Pill
  document.getElementById("app-loader")?.classList.add("hidden");
  document.getElementById("app-container")?.classList.remove("hidden");
  requestAnimationFrame(() => updateActiveNavPill());

  if (showToast) {
    showToast("Telega.ads جاهز");
  }
}

document.addEventListener("DOMContentLoaded", () => {
  concealAdminUiBeforeAuth();
  bootstrapApp().catch((err) => {
    console.error("Boot error:", err);
    concealAdminUiBeforeAuth();
    document.getElementById("app-loader")?.classList.add("hidden");
    document.getElementById("app-container")?.classList.remove("hidden");
  });
});
