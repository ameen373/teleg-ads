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

  const tgId = tgUser?.id ? String(tgUser.id).trim() : "";
  const tgUsername = tgUser?.username ? String(tgUser.username).trim() : "";
  if (tgId || tgUsername) {
    return tgId || tgUsername;
  }

  try {
    const saved = localStorage.getItem("telega_ads_uid")?.trim();
    if (saved) return saved;
  } catch {
    // تجاهل أخطاء localStorage
  }

  return "";
}

function normalizeSectionKey(raw) {
  const val = String(raw || "").trim().replace(/^#/, "");
  if (!val) return "";
  return val.startsWith("section-") ? val : `section-${val}`;
}

function getAdminDomElements() {
  const section = document.getElementById("section-admin");
  const navBtn = document.getElementById("nav-admin-btn");
  const triggers = Array.from(
    document.querySelectorAll(
      '[data-target="section-admin"], [data-section="section-admin"], [data-target="admin"], [data-section="admin"], a[href="#section-admin"], a[href="#admin"]'
    )
  );
  const subPanels = [
    document.getElementById("admin-dynamic-workspace"),
    document.getElementById("admin-container"),
    document.getElementById("admin-finance-panel")
  ].filter(Boolean);

  return { section, navBtn, triggers, subPanels };
}

function hideAdminUiStrictly() {
  const { section, navBtn, triggers, subPanels } = getAdminDomElements();

  [section, navBtn, ...triggers, ...subPanels].forEach((el) => {
    if (!el) return;
    el.classList.remove("owner-unlocked");
    el.classList.add("hidden");
    el.setAttribute("hidden", "true");
    el.setAttribute("aria-hidden", "true");
    el.style.display = "none";
  });

  subPanels.forEach((panel) => {
    if (panel.id === "admin-dynamic-workspace" || panel.id === "admin-container") {
      panel.innerHTML = "";
    }
  });
}

function revealAdminUiForVerifiedOwner() {
  const { section, navBtn, triggers } = getAdminDomElements();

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

function resolveMainSectionId(uiMod) {
  const candidates = [
    "section-channels",
    "section-campaigns",
    "section-wallet",
    "section-referral",
    "section-referrals"
  ];

  for (const id of candidates) {
    const el = document.getElementById(id);
    if (el) return id;
  }

  const anySection = Array.from(document.querySelectorAll('[id^="section-"]')).find(
    (el) => el.id !== "section-admin"
  );
  if (anySection) return anySection.id;

  if (typeof uiMod?.activateSection === "function") {
    return "section-channels";
  }
  return "section-channels";
}

function redirectAwayFromAdmin(uiMod, channelsCtrl) {
  hideAdminUiStrictly();

  const mainSectionId = resolveMainSectionId(uiMod);
  try {
    if (window.location.hash && /^#?section-admin$/i.test(window.location.hash.replace(/^#/, ""))) {
      window.history.replaceState(
        null,
        "",
        `${window.location.pathname}${window.location.search}#${mainSectionId}`
      );
    }
  } catch {
    // تجاهل أخطاء تعديل الهاش
  }

  document.querySelectorAll('[id^="section-"]').forEach((sec) => {
    if (sec.id === "section-admin") {
      sec.classList.add("hidden");
      sec.style.display = "none";
    } else if (sec.id === mainSectionId) {
      sec.classList.remove("hidden");
      sec.style.display = "";
    }
  });

  if (typeof uiMod?.activateSection === "function") {
    try {
      uiMod.activateSection(mainSectionId);
    } catch {
      // تجاهل أخطاء التفعيل
    }
  }

  if (mainSectionId === "section-channels") {
    channelsCtrl?.loadChannels?.();
  }

  requestAnimationFrame(() => updateActiveNavPill());
}

function isServerConfirmedOwner(payload) {
  if (!payload || typeof payload !== "object") return false;
  if (payload.isOwner === true) return true;
  if (payload.user && typeof payload.user === "object" && payload.user.isOwner === true) return true;
  if (payload.user && typeof payload.user === "object" && payload.user.role === "admin") return true;
  if (payload.data && typeof payload.data === "object") {
    if (payload.data.isOwner === true) return true;
    if (payload.data.user?.isOwner === true || payload.data.user?.role === "admin") return true;
  }
  return false;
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
  // إخفاء قسم الإدارة وأدواته فوراً قبل التحقق من جلسة تيليجرام وصلاحية المالك
  hideAdminUiStrictly();

  const tg = window.Telegram?.WebApp;
  if (tg) {
    tg.ready();
    tg.expand();
    tg.setHeaderColor("#0b0f19");
    tg.setBackgroundColor("#0b0f19");
  }

  const [i18nMod, apiMod, uiMod, walletMod, adminMod] = await Promise.all([
    safeImport("./language/i18n.js"),
    safeImport("./modules/api.js"),
    safeImport("./modules/ui.js"),
    safeImport("./modules/wallet.js"),
    safeImport("./modules/admin.js")
  ]);

  hideAdminUiStrictly();

  const optionalHelpers = { i18nMod, apiMod, uiMod, walletMod, adminMod };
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
    badgeEl.textContent = secretUsername ? `@${secretUsername}` : `#${currentUserId}`;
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

  // 4. Sync with Backend & Verify Owner Privilege Strictly from Server Response
  const apiClient = new ApiService(tg?.initData || "");
  if (typeof apiClient.setUserId === "function") {
    apiClient.setUserId(currentUserId);
  }
  let isOwner = false;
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

  try {
    const syncResponse = await apiClient.syncUser({
      firstName: tgUser.first_name || "",
      lastName: tgUser.last_name || "",
      languageCode: detectedLang,
      referredBy: incomingRef || undefined
    });
    if (isServerConfirmedOwner(syncResponse)) {
      isOwner = true;
    }
    if (syncResponse?.officialChannel) officialChannelUrl = syncResponse.officialChannel;
    if (syncResponse?.botUsername) {
      botUsername = String(syncResponse.botUsername).replace(/^@/, "");
    }
    if (syncResponse?.referral) {
      setInvitePayloadCache(syncResponse.referral);
    }
  } catch {
    isOwner = false;
  }

  if (!isOwner && typeof apiMod.syncUser === "function") {
    try {
      const userSyncRes = await apiMod.syncUser({
        telegramId: currentUserId,
        username: secretUsername,
        firstName: tgUser.first_name || fullName
      });
      if (isServerConfirmedOwner(userSyncRes)) {
        isOwner = true;
      }
    } catch {
      // تجاهل أخطاء المزامنة الإضافية
    }
  }

  if (typeof apiMod.initUser === "function") {
    try {
      const initRes = await apiMod.initUser(currentUserId, { referredBy: incomingRef });
      if (isServerConfirmedOwner(initRes)) {
        isOwner = true;
      }
      if (initRes?.referral) {
        setInvitePayloadCache(initRes.referral);
      }
    } catch {
      // عدم إيقاف تشغيل التطبيق إذا لم يكن endpoint التهيئة متاحاً
    }
  }

  isOwner = Boolean(isOwner);

  if (isOwner) {
    revealAdminUiForVerifiedOwner();
  } else {
    hideAdminUiStrictly();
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

  // 5. Initialize Modules
  const modCtx = {
    api: apiClient,
    userId: currentUserId,
    isOwner,
    botUsername,
    user: { favoriteChannels: [] }
  };

  initAdminModule(modCtx, isOwner);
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
    const normalized = normalizeSectionKey(sectionId);
    if (normalized === "section-admin") {
      if (!modCtx.isOwner) {
        redirectAwayFromAdmin(uiMod, channelsCtrl);
        return;
      }
    } else if (sectionId === "section-channels") {
      channelsCtrl?.loadChannels?.();
    } else if (sectionId === "section-campaigns") {
      campaignsCtrl?.loadCampaigns?.();
    } else if (
      sectionId === "section-wallet" ||
      sectionId === "section-referral" ||
      sectionId === "section-referrals"
    ) {
      renderReferralSection(currentUserId, optionalHelpers, botUsername).catch(() => {});
    }
  });

  if (typeof uiMod.activateSection === "function") {
    document.querySelectorAll(".nav-btn").forEach((btn) => {
      if (btn.dataset.sectionBound) return;
      btn.dataset.sectionBound = "true";
      btn.addEventListener("click", (e) => {
        const target = btn.getAttribute("data-section") || btn.getAttribute("data-target");
        const normalized = normalizeSectionKey(target);
        if (normalized === "section-admin" && !modCtx.isOwner) {
          e.preventDefault();
          e.stopImmediatePropagation?.();
          redirectAwayFromAdmin(uiMod, channelsCtrl);
          return;
        }
        if (target) {
          uiMod.activateSection(target);
        }
      });
    });
  }

  // حراسة مسارات التبويب والهاش لمنع وصول غير المالك إلى الإدارة بأي وسيلة
  document.addEventListener(
    "click",
    (e) => {
      const targetEl = e.target instanceof Element ? e.target : null;
      const adminTrigger = targetEl?.closest(
        '#nav-admin-btn, [data-target="section-admin"], [data-section="section-admin"], [data-target="admin"], [data-section="admin"], a[href="#section-admin"], a[href="#admin"]'
      );
      if (adminTrigger && !modCtx.isOwner) {
        e.preventDefault();
        e.stopImmediatePropagation?.();
        redirectAwayFromAdmin(uiMod, channelsCtrl);
      }
    },
    true
  );

  const guardAdminRoute = () => {
    const hashTarget = normalizeSectionKey(window.location.hash || "");
    const params = new URLSearchParams(window.location.search);
    const queryTarget = normalizeSectionKey(params.get("section") || params.get("tab") || "");
    const adminSec = document.getElementById("section-admin");
    const isAdminVisible =
      adminSec &&
      !adminSec.classList.contains("hidden") &&
      adminSec.style.display !== "none" &&
      getComputedStyle(adminSec).display !== "none";

    if (!modCtx.isOwner && (hashTarget === "section-admin" || queryTarget === "section-admin" || isAdminVisible)) {
      redirectAwayFromAdmin(uiMod, channelsCtrl);
    }
  };

  window.addEventListener("hashchange", guardAdminRoute);
  window.addEventListener("popstate", guardAdminRoute);

  if (!modCtx.isOwner) {
    redirectAwayFromAdmin(uiMod, channelsCtrl);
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
        let switchedIsOwner = false;
        if (typeof apiClient.syncUser === "function") {
          const res = await apiClient.syncUser({
            userId: currentUserId,
            telegramId: currentUserId,
            firstName: tgUser.first_name || "",
            lastName: tgUser.last_name || "",
            languageCode: detectedLang
          });
          if (isServerConfirmedOwner(res)) switchedIsOwner = true;
        }
        if (!switchedIsOwner && typeof apiMod.syncUser === "function") {
          const res = await apiMod.syncUser({
            telegramId: currentUserId,
            username: secretUsername,
            firstName: tgUser.first_name || fullName
          });
          if (isServerConfirmedOwner(res)) switchedIsOwner = true;
        }
        if (typeof apiMod.initUser === "function") {
          const initRes = await apiMod.initUser(currentUserId, { referredBy: incomingRef });
          if (isServerConfirmedOwner(initRes)) switchedIsOwner = true;
          if (initRes?.referral) {
            setInvitePayloadCache(initRes.referral);
          }
        }
        isOwner = Boolean(switchedIsOwner);
        modCtx.isOwner = isOwner;
        initAdminModule(modCtx, isOwner);
        if (isOwner) {
          revealAdminUiForVerifiedOwner();
        } else {
          redirectAwayFromAdmin(uiMod, channelsCtrl);
        }

        await refreshWalletAndReferrals();
        await refreshNotificationsSafe(currentUserId, apiMod, uiMod);
        if (showAlert) {
          showAlert(`تم التبديل إلى الحساب: ${currentUserId}`, "success");
        }
      } catch (err) {
        isOwner = false;
        modCtx.isOwner = false;
        initAdminModule(modCtx, false);
        redirectAwayFromAdmin(uiMod, channelsCtrl);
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
  if (!modCtx.isOwner) {
    redirectAwayFromAdmin(uiMod, channelsCtrl);
  }
  document.getElementById("app-loader")?.classList.add("hidden");
  document.getElementById("app-container")?.classList.remove("hidden");
  requestAnimationFrame(() => updateActiveNavPill());

  if (showToast) {
    showToast("Telega.ads جاهز");
  }
}

hideAdminUiStrictly();

document.addEventListener("DOMContentLoaded", () => {
  hideAdminUiStrictly();
  bootstrapApp().catch((err) => {
    hideAdminUiStrictly();
    console.error("Boot error:", err);
    document.getElementById("app-loader")?.classList.add("hidden");
    document.getElementById("app-container")?.classList.remove("hidden");
  });
});
