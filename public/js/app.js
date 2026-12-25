import {
  detectSmartLanguage,
  setLanguage,
  initI18n,
  ALL_19_LANGUAGES,
  getLang,
  applyTranslations,
  t
} from "/js/language/i18n.js";
import {
  ApiService,
  api as defaultApiClient,
  fetchMeta,
  initUser,
  fetchReferrals,
  fetchNotifications
} from "/js/modules/api.js";
import {
  initNavigation,
  activateSection,
  openFaqModal,
  openLanguageModal,
  openSupportModal,
  updateActiveNavPill,
  showAlert,
  showToast,
  formatUsd,
  formatDate,
  copyToClipboard,
  togglePanelVisibility,
  renderNotifications,
  renderNotificationsModal
} from "/js/modules/ui.js";
import { initChannelsModule } from "/js/modules/channels.js";
import { initCampaignsModule } from "/js/modules/campaigns.js";
import * as quickAdModule from "/js/modules/quickAd.js";
import {
  initWalletAndReferralModule,
  bindWalletEvents,
  refreshWallet,
  buildUnifiedReferralLink,
  setInvitePayloadCache
} from "/js/modules/wallet.js";
import {
  initAdminModule,
  bindAdminEvents,
  renderAdminPanel,
  loadAndRenderAdminPending
} from "/js/modules/admin.js";

function tr(key, params = {}, fallback = "") {
  if (typeof t === "function") {
    return t(key, params, fallback);
  }
  return fallback || key;
}

function createInitialQuickAdState() {
  return {
    mode: "standard",
    targetUrl: "",
    ctaKey: "open_app",
    preview: null,
    loadingPreview: false,
    lastError: ""
  };
}

function initQuickAdModuleSafe(modCtx, botUsername, lang) {
  const quickAdState = createInitialQuickAdState();
  if (typeof window !== "undefined") {
    window.__TG_ADS_QUICK_AD_STATE__ = quickAdState;
  }

  const initFn =
    typeof quickAdModule.initQuickAdModule === "function"
      ? quickAdModule.initQuickAdModule
      : typeof quickAdModule.initQuickAd === "function"
        ? quickAdModule.initQuickAd
        : null;

  if (!initFn) {
    return { state: quickAdState };
  }

  try {
    const ctrl = initFn({
      ...modCtx,
      botUsername,
      lang,
      state: quickAdState
    });
    return ctrl && typeof ctrl === "object" ? ctrl : { state: quickAdState };
  } catch {
    return { state: quickAdState };
  }
}

function generateFallbackAvatar(name) {
  const initial = encodeURIComponent((name || "U").charAt(0).toUpperCase());
  return `data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120"><rect width="120" height="120" fill="%232aabee"/><text x="50%" y="54%" dominant-baseline="middle" text-anchor="middle" fill="white" font-size="52" font-family="sans-serif" font-weight="bold">${initial}</text></svg>`;
}

function bindFallbackAvatar(imgEl, photoUrl, fallbackSrc) {
  if (!imgEl) return;
  imgEl.src = photoUrl;
  imgEl.onerror = () => {
    imgEl.src = fallbackSrc;
  };
}

function getUnifiedReferralLink(codeOrUserId, botUsername, explicitLink = "") {
  if (explicitLink) return explicitLink;
  if (typeof buildUnifiedReferralLink === "function") {
    return buildUnifiedReferralLink(codeOrUserId, botUsername);
  }
  return `https://t.me/${botUsername}?start=ref_${encodeURIComponent(String(codeOrUserId ?? ""))}`;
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

function extractInitData(tg) {
  try {
    sessionStorage.removeItem("telega_ads_init_data");
    localStorage.removeItem("telega_ads_init_data");
  } catch {
    // تجاهل أخطاء مسح المفاتيح القديمة من التخزين
  }

  try {
    if (typeof tg?.initData === "string" && tg.initData.trim() !== "") {
      return tg.initData.trim();
    }
    if (typeof window.TELEGA_INIT_DATA === "string" && window.TELEGA_INIT_DATA.trim() !== "") {
      return window.TELEGA_INIT_DATA.trim();
    }
    if (typeof window.__TELEGA_INIT_DATA__ === "string" && window.__TELEGA_INIT_DATA__.trim() !== "") {
      return window.__TELEGA_INIT_DATA__.trim();
    }
  } catch {
    // تجاهل أخطاء الوصول إلى initData
  }
  return "";
}

function persistUserId(userId) {
  const clean = String(userId ?? "").trim();
  if (!clean) return;
  try {
    localStorage.setItem("tg_ads_uid", clean);
    localStorage.setItem("telega_ads_uid", clean);
  } catch {
    // تجاهل أخطاء التخزين المحلي
  }
}

function resolveUserId(tgUser) {
  const tgId = tgUser?.id ? String(tgUser.id).trim() : "";
  const tgUsername = tgUser?.username ? String(tgUser.username).trim() : "";

  try {
    const params = new URLSearchParams(window.location.search);
    const fromQuery = params.get("uid")?.trim() || params.get("tg_id")?.trim();
    if (fromQuery) {
      persistUserId(fromQuery);
      return fromQuery;
    }
  } catch {
    // تجاهل أخطاء قراءة بارامترات الرابط
  }

  if (tgId) {
    persistUserId(tgId);
    return tgId;
  }

  try {
    const saved =
      localStorage.getItem("tg_ads_uid")?.trim() ||
      localStorage.getItem("telega_ads_uid")?.trim() ||
      "";
    if (saved) return saved;
  } catch {
    // تجاهل أخطاء التخزين المحلي
  }

  if (tgUsername) {
    return tgUsername;
  }

  return "";
}

function enforceAdminVisibility(isOwner) {
  const verifiedOwner = isOwner === true;
  const adminSection = document.getElementById("section-admin");
  const adminNavBtn = document.getElementById("nav-admin-btn");
  const adminWorkspace = document.getElementById("admin-dynamic-workspace");
  const adminContainer = document.getElementById("admin-container");
  const adminFinancePanel = document.getElementById("admin-finance-panel");

  if (!verifiedOwner) {
    if (adminSection) {
      adminSection.classList.remove("owner-unlocked");
      adminSection.classList.add("hidden");
      adminSection.remove();
    }
    if (adminNavBtn) {
      adminNavBtn.classList.remove("owner-unlocked");
      adminNavBtn.classList.add("hidden");
      adminNavBtn.remove();
    }
    if (adminWorkspace) {
      adminWorkspace.classList.add("hidden");
      adminWorkspace.innerHTML = "";
      adminWorkspace.remove();
    }
    if (adminContainer) {
      adminContainer.classList.add("hidden");
      adminContainer.innerHTML = "";
      adminContainer.remove();
    }
    if (adminFinancePanel) {
      adminFinancePanel.classList.add("hidden");
      adminFinancePanel.remove();
    }
  } else {
    if (adminSection) {
      adminSection.classList.remove("hidden");
      adminSection.classList.add("owner-unlocked");
    }
    if (adminNavBtn) {
      adminNavBtn.classList.remove("hidden");
      adminNavBtn.classList.add("owner-unlocked");
    }
  }
}

function escapeSelectHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function normalizeLanguageOption(item, activeLang = "en") {
  if (typeof item === "string" || typeof item === "number") {
    const code = String(item).trim();
    if (!code) return null;
    return { code, label: code };
  }
  if (!item || typeof item !== "object") return null;

  const code = String(item.code ?? item.id ?? item.value ?? "").trim();
  const rawLabel =
    activeLang === "ar"
      ? item.ar ?? item.label ?? item.name ?? item.en ?? code
      : item.label ?? item.name ?? item.en ?? item.ar ?? code;

  const label =
    typeof rawLabel === "string" || typeof rawLabel === "number"
      ? String(rawLabel).trim()
      : String(code || "");

  if (!code && !label) return null;
  return { code: code || label, label: label || code };
}

function normalizeCategoryOption(item, activeLang = "en") {
  if (typeof item === "string" || typeof item === "number") {
    const id = String(item).trim();
    if (!id) return null;
    return { id, label: id };
  }
  if (!item || typeof item !== "object") return null;

  const id = String(item.id ?? item.code ?? item.value ?? "").trim();
  const rawLabel =
    activeLang === "ar"
      ? item.ar ?? item.label ?? item.name ?? item.en ?? id
      : item.en ?? item.label ?? item.name ?? item.ar ?? id;

  const label =
    typeof rawLabel === "string" || typeof rawLabel === "number"
      ? String(rawLabel).trim()
      : String(id || "");

  if (!id && !label) return null;
  return { id: id || label, label: label || id };
}

function setSelectOptionsPreservingValue(
  selectEl,
  optionsList,
  { includeAll = false, allLabel = "", preferredValue = "" } = {}
) {
  if (!selectEl) return;
  const prevValue = preferredValue !== "" ? String(preferredValue) : String(selectEl.value ?? "");

  const normalized = [];
  const seen = new Set();

  if (includeAll) {
    const resolvedAllLabel = allLabel || tr("allOption", {}, "All");
    normalized.push(`<option value="all">${escapeSelectHtml(resolvedAllLabel)}</option>`);
    seen.add("all");
  }

  for (const opt of optionsList) {
    if (!opt || !opt.code || seen.has(opt.code)) continue;
    seen.add(opt.code);
    normalized.push(
      `<option value="${escapeSelectHtml(opt.code)}">${escapeSelectHtml(opt.label)}</option>`
    );
  }

  selectEl.innerHTML = normalized.join("");

  if (prevValue && Array.from(selectEl.options).some((o) => o.value === prevValue)) {
    selectEl.value = prevValue;
  } else if (includeAll) {
    selectEl.value = "all";
  }
}

function populateSelectOptions() {
  const meta = window.__TG_ADS_META__;
  const langSwitcher = document.getElementById("lang-switcher");
  const chLang = document.getElementById("channel-language");
  const targetLang = document.getElementById("target-language");
  const chCat = document.getElementById("channel-category");
  const targetCat = document.getElementById("target-category");

  const activeLang = typeof getLang === "function" ? getLang() : "en";

  const baseLangOptions = Array.isArray(ALL_19_LANGUAGES)
    ? ALL_19_LANGUAGES.map((l) => normalizeLanguageOption(l, activeLang)).filter(Boolean)
    : [];

  const metaLangOptions = Array.isArray(meta?.languages)
    ? meta.languages.map((l) => normalizeLanguageOption(l, activeLang)).filter(Boolean)
    : [];

  const effectiveLangOptions = metaLangOptions.length ? metaLangOptions : baseLangOptions;

  if (langSwitcher && baseLangOptions.length) {
    setSelectOptionsPreservingValue(langSwitcher, baseLangOptions, {
      includeAll: false,
      preferredValue: activeLang
    });
  }

  if (chLang && effectiveLangOptions.length) {
    setSelectOptionsPreservingValue(chLang, effectiveLangOptions, {
      includeAll: false
    });
  }

  if (targetLang && effectiveLangOptions.length) {
    setSelectOptionsPreservingValue(targetLang, effectiveLangOptions, {
      includeAll: true,
      allLabel: tr("allLanguages", {}, tr("allOption", {}, "All"))
    });
  }

  if (Array.isArray(meta?.categories) && meta.categories.length) {
    const catOptions = meta.categories
      .map((c) => {
        const norm = normalizeCategoryOption(c, activeLang);
        return norm ? { code: norm.id, label: norm.label } : null;
      })
      .filter(Boolean);

    if (chCat && catOptions.length) {
      setSelectOptionsPreservingValue(chCat, catOptions, {
        includeAll: false
      });
    }

    if (targetCat && catOptions.length) {
      setSelectOptionsPreservingValue(targetCat, catOptions, {
        includeAll: true,
        allLabel: tr("allCategories", {}, tr("allOption", {}, "All"))
      });
    }
  }
}

function applyMetaToSelects(meta, currentBotUsername) {
  window.__TG_ADS_META__ = meta;
  const resolvedBot = meta?.botUsername
    ? String(meta.botUsername).replace(/^@/, "")
    : currentBotUsername;
  populateSelectOptions();
  return resolvedBot;
}

async function renderReferralSection(userId, botUsername = "adTelega_bot") {
  if (!userId) return;
  try {
    const activeLang = typeof getLang === "function" ? getLang() : "ar";
    const data =
      typeof fetchReferrals === "function"
        ? await fetchReferrals(userId, activeLang)
        : null;
    if (!data) return;

    if (data.referralLink && typeof setInvitePayloadCache === "function") {
      setInvitePayloadCache(data);
    }

    const refCode = String(data.referralCode || userId).replace(/^ref_/i, "");
    const unifiedLink = getUnifiedReferralLink(refCode, botUsername, data.referralLink || "");

    const linkInput = document.getElementById("referralLinkInput");
    if (linkInput) {
      linkInput.value = unifiedLink;
    }

    const countEl = document.getElementById("statReferredCount");
    if (countEl) countEl.textContent = String(data.referredCount || 0);

    const earnedEl = document.getElementById("statReferralTotalEarned");
    if (earnedEl) {
      earnedEl.textContent =
        typeof formatUsd === "function"
          ? formatUsd(data.referralEarningsUsd || 0)
          : `$${Number(data.referralEarningsUsd || 0).toFixed(2)}`;
    }

    const tbody = document.getElementById("referredUsersBody");
    if (tbody) {
      const list = Array.isArray(data.referredUsers) ? data.referredUsers : [];
      if (!list.length) {
        const noDataText = tr("noData", {}, "No data");
        tbody.innerHTML = `<tr><td colspan="3">${escapeSelectHtml(noDataText)}</td></tr>`;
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
                <td><code>${escapeSelectHtml(u.uid ?? "")}</code></td>
                <td>${escapeSelectHtml(earnedFormatted)}</td>
                <td>${escapeSelectHtml(dateFormatted)}</td>
              </tr>
            `;
          })
          .join("");
      }
    }
  } catch {
    // الإبقاء على استجابة الواجهة في حال تعذر تحميل الإحالات
  }
}

let cachedNotifications = [];

function renderNotificationsWithHandlers(items, handlers) {
  cachedNotifications = Array.isArray(items) ? items : [];
  if (typeof renderNotifications === "function") {
    renderNotifications(cachedNotifications, handlers);
  }
  if (typeof renderNotificationsModal === "function") {
    renderNotificationsModal(cachedNotifications, handlers);
  }
}

function buildNotificationHandlers(apiClient, getUserId) {
  const client = apiClient || defaultApiClient;

  const handlers = {
    onMarkRead: async (notificationId) => {
      const id = String(notificationId ?? "").trim();
      if (!id) return;
      const uid = typeof getUserId === "function" ? getUserId() : "";

      const updated = cachedNotifications.map((item) => {
        const itemId = String(item?.id ?? item?.notificationId ?? "").trim();
        return itemId === id ? { ...item, read: true } : item;
      });
      renderNotificationsWithHandlers(updated, handlers);

      try {
        if (typeof client?.markNotificationRead === "function") {
          await client.markNotificationRead(id, uid);
        } else if (typeof defaultApiClient?.markNotificationRead === "function") {
          await defaultApiClient.markNotificationRead(id, uid);
        }
      } catch {
        await refreshNotificationsSafe(uid, client, handlers);
      }
    },

    onDelete: async (notificationId) => {
      const id = String(notificationId ?? "").trim();
      if (!id) return;
      const uid = typeof getUserId === "function" ? getUserId() : "";

      const remaining = cachedNotifications.filter((item) => {
        const itemId = String(item?.id ?? item?.notificationId ?? "").trim();
        return itemId !== id;
      });
      renderNotificationsWithHandlers(remaining, handlers);

      try {
        if (typeof client?.deleteNotification === "function") {
          await client.deleteNotification(id, uid);
        } else if (typeof defaultApiClient?.deleteNotification === "function") {
          await defaultApiClient.deleteNotification(id, uid);
        }
      } catch {
        await refreshNotificationsSafe(uid, client, handlers);
      }
    },

    onMarkAllRead: async () => {
      const uid = typeof getUserId === "function" ? getUserId() : "";

      const updated = cachedNotifications.map((item) => ({ ...item, read: true }));
      renderNotificationsWithHandlers(updated, handlers);

      try {
        if (typeof client?.markNotificationsRead === "function") {
          await client.markNotificationsRead(uid);
        } else if (typeof defaultApiClient?.markNotificationsRead === "function") {
          await defaultApiClient.markNotificationsRead(uid);
        }
      } catch {
        await refreshNotificationsSafe(uid, client, handlers);
      }
    },

    onClearAll: async () => {
      const uid = typeof getUserId === "function" ? getUserId() : "";

      renderNotificationsWithHandlers([], handlers);

      try {
        if (typeof client?.clearNotifications === "function") {
          await client.clearNotifications(uid);
        } else if (typeof defaultApiClient?.clearNotifications === "function") {
          await defaultApiClient.clearNotifications(uid);
        }
      } catch {
        await refreshNotificationsSafe(uid, client, handlers);
      }
    }
  };

  return handlers;
}

async function refreshNotificationsSafe(userId, apiClient = null, handlers = null) {
  if (!userId) return;
  try {
    let items = [];
    if (typeof fetchNotifications === "function") {
      const data = await fetchNotifications(userId);
      items = Array.isArray(data?.notifications) ? data.notifications : [];
    } else if (typeof apiClient?.getNotifications === "function") {
      const data = await apiClient.getNotifications(userId);
      items = Array.isArray(data?.notifications) ? data.notifications : [];
    } else if (typeof defaultApiClient?.getNotifications === "function") {
      const data = await defaultApiClient.getNotifications(userId);
      items = Array.isArray(data?.notifications) ? data.notifications : [];
    }

    const activeHandlers = handlers || buildNotificationHandlers(apiClient, () => userId);
    renderNotificationsWithHandlers(items, activeHandlers);
  } catch {
    // الإبقاء على استجابة الواجهة في حال فشل جلب الإشعارات
  }
}

function closeNotificationsSurfaces({ includeModal = false, includeDrawer = false } = {}) {
  if (includeModal) {
    document.getElementById("notifications-modal")?.classList.add("hidden");
  }
  if (includeDrawer && typeof togglePanelVisibility === "function") {
    togglePanelVisibility("notifications-drawer", false);
  }
}

function isSectionCurrentlyActive(sectionId) {
  const sectionEl = document.getElementById(sectionId);
  if (!sectionEl) return false;
  if (sectionEl.classList.contains("hidden")) return false;
  if (sectionEl.classList.contains("active-view")) return true;

  const style =
    typeof window.getComputedStyle === "function"
      ? window.getComputedStyle(sectionEl)
      : null;
  if (style && style.display !== "none" && style.visibility !== "hidden") {
    return true;
  }
  return false;
}

export async function bootstrapApp() {
  const tg = window.Telegram?.WebApp;
  if (tg) {
    try {
      tg.ready();
    } catch {
      // تجاهل أخطاء تهيئة Telegram WebApp خارج بيئة العميل المدعومة
    }
    try {
      tg.expand();
      tg.setHeaderColor("#0b0f19");
      tg.setBackgroundColor("#0b0f19");
    } catch {
      // تجاهل أخطاء تنسيق نافذة Telegram WebApp
    }
  }

  const initDataRaw = extractInitData(tg);

  const tgUser = tg?.initDataUnsafe?.user || {};
  const defaultTgUserName = tr("defaultTelegramUser", {}, "Telegram User");
  const fullName =
    [tgUser.first_name, tgUser.last_name].filter(Boolean).join(" ") || defaultTgUserName;
  const secretTelegramId = tgUser.id ? String(tgUser.id).trim() : "";
  const secretUsername = tgUser.username ? String(tgUser.username).trim() : "";
  const photoUrl = tgUser.photo_url || generateFallbackAvatar(fullName);

  const resolvedId = resolveUserId(tgUser);
  let currentUserId = resolvedId || secretTelegramId || secretUsername || "user_demo_01";
  const incomingRef = getReferralCodeFromUrl(tg);
  const getUserId = () => currentUserId;

  const detectedLang = detectSmartLanguage(tgUser.language_code);
  setLanguage(detectedLang);
  if (typeof initI18n === "function") {
    try {
      initI18n(detectedLang);
    } catch {
      // تجاهل أخطاء تهيئة الترجمة
    }
  } else if (typeof applyTranslations === "function") {
    try {
      applyTranslations();
    } catch {
      // تجاهل أخطاء الترجمة الأولية
    }
  }

  const nameEl = document.getElementById("user-display-name");
  const avatarEl = document.getElementById("user-avatar");
  const navAvatarEl = document.getElementById("nav-user-avatar");
  const badgeEl = document.getElementById("user-badge");
  const fallbackAvatarSrc = generateFallbackAvatar(fullName);

  if (nameEl) nameEl.textContent = fullName;
  if (badgeEl) {
    badgeEl.textContent = secretUsername ? `@${secretUsername}` : `#${currentUserId}`;
  }
  bindFallbackAvatar(avatarEl, photoUrl, fallbackAvatarSrc);
  bindFallbackAvatar(navAvatarEl, photoUrl, fallbackAvatarSrc);

  const uidInput = document.getElementById("activeUserIdInput");
  if (uidInput) uidInput.value = currentUserId;

  const apiClient = new ApiService(initDataRaw);
  if (typeof apiClient.setUserId === "function") {
    apiClient.setUserId(currentUserId);
  }
  if (typeof apiClient.setInitData === "function" && initDataRaw) {
    apiClient.setInitData(initDataRaw);
  }
  if (typeof defaultApiClient?.setUserId === "function") {
    defaultApiClient.setUserId(currentUserId);
  }
  if (typeof defaultApiClient?.setInitData === "function" && initDataRaw) {
    defaultApiClient.setInitData(initDataRaw);
  }

  const notificationHandlers = buildNotificationHandlers(apiClient, getUserId);

  let isOwner = false;
  let officialChannelUrl = "https://t.me/TGAdsOfficial";
  let botUsername = "adTelega_bot";

  if (typeof fetchMeta === "function") {
    try {
      const meta = await fetchMeta();
      botUsername = applyMetaToSelects(meta, botUsername);
    } catch {
      // عدم إيقاف التطبيق عند فشل جلب بيانات الميتا
    }
  } else if (typeof defaultApiClient?.getMeta === "function") {
    try {
      const meta = await defaultApiClient.getMeta();
      botUsername = applyMetaToSelects(meta, botUsername);
    } catch {
      // تجاهل أخطاء جلب الميتا
    }
  }

  let isAuthenticated = false;
  let authExpired = false;

  if (!initDataRaw) {
    enforceAdminVisibility(false);
    if (typeof initNavigation === "function") {
      initNavigation(() => {});
    }
    if (typeof activateSection === "function") {
      document.querySelectorAll(".nav-btn").forEach((btn) => {
        if (btn.dataset.sectionBound) return;
        btn.dataset.sectionBound = "true";
        btn.addEventListener("click", () => {
          const target = btn.getAttribute("data-section") || btn.getAttribute("data-target");
          if (target === "section-admin") {
            enforceAdminVisibility(false);
            return;
          }
          if (target) {
            activateSection(target);
          }
        });
      });
    }
    const triggerLanguageModal = () => {
      if (typeof openLanguageModal === "function") {
        openLanguageModal(() => {
          populateSelectOptions();
        });
      }
    };
    document.getElementById("btn-header-lang")?.addEventListener("click", triggerLanguageModal);
    document
      .querySelector('[data-action="open-language"]')
      ?.addEventListener("click", triggerLanguageModal);
    document.getElementById("lang-switcher")?.addEventListener("change", (e) => {
      setLanguage(e.target.value);
      populateSelectOptions();
    });
    const langToggleBtn = document.getElementById("langToggleBtn");
    if (langToggleBtn && typeof getLang === "function") {
      langToggleBtn.addEventListener("click", () => {
        const nextLang = getLang() === "ar" ? "en" : "ar";
        setLanguage(nextLang);
        if (typeof applyTranslations === "function") {
          applyTranslations();
        }
        populateSelectOptions();
      });
    }
    document.querySelector('[data-action="open-faq"]')?.addEventListener("click", () => {
      if (typeof openFaqModal === "function") openFaqModal();
    });
    document.querySelector('[data-action="open-support"]')?.addEventListener("click", () => {
      if (typeof openSupportModal === "function") {
        openSupportModal(apiClient, tg, botUsername);
      }
    });
    document.querySelector('[data-action="open-channel"]')?.addEventListener("click", () => {
      if (tg?.openTelegramLink) {
        tg.openTelegramLink(officialChannelUrl);
      } else {
        window.open(officialChannelUrl, "_blank", "noopener,noreferrer");
      }
    });

    document.getElementById("app-loader")?.classList.add("hidden");
    document.getElementById("app-container")?.classList.remove("hidden");
    requestAnimationFrame(() => {
      if (typeof updateActiveNavPill === "function") {
        updateActiveNavPill();
      }
    });

    const openFromBotMsg = tr(
      "openFromTelegramBot",
      {},
      "Please open TG Ads from inside the Telegram bot to access your account and protected features."
    );
    if (typeof showAlert === "function") {
      showAlert(openFromBotMsg, "warning");
    } else if (typeof showToast === "function") {
      showToast(openFromBotMsg);
    }
    return;
  }

  try {
    const syncResponse = await apiClient.syncUser({
      initData: initDataRaw,
      userId: currentUserId,
      telegramId: secretTelegramId || undefined,
      firstName: tgUser.first_name || "",
      lastName: tgUser.last_name || "",
      languageCode: detectedLang,
      referredBy: incomingRef || undefined,
      lang: detectedLang
    });
    isAuthenticated = true;
    if (syncResponse?.userId || syncResponse?.uid || syncResponse?.id) {
      const syncedId = String(syncResponse.userId || syncResponse.uid || syncResponse.id).trim();
      if (!secretTelegramId && syncedId && !resolveUserId(tgUser)) {
        currentUserId = syncedId;
        persistUserId(currentUserId);
        if (uidInput) uidInput.value = currentUserId;
        if (typeof apiClient.setUserId === "function") {
          apiClient.setUserId(currentUserId);
        }
      }
    }
    isOwner =
      syncResponse?.isOwner === true && syncResponse?.verified === true
        ? true
        : syncResponse?.isOwner === true && Boolean(initDataRaw);
    if (syncResponse?.officialChannel) officialChannelUrl = syncResponse.officialChannel;
    if (syncResponse?.botUsername) {
      botUsername = String(syncResponse.botUsername).replace(/^@/, "");
    }
    if (syncResponse?.referral && typeof setInvitePayloadCache === "function") {
      setInvitePayloadCache(syncResponse.referral);
    }
  } catch (err) {
    isOwner = false;
    if (err?.status === 401) {
      authExpired = true;
    }
  }

  if (authExpired || !isAuthenticated) {
    enforceAdminVisibility(false);
    if (typeof initNavigation === "function") {
      initNavigation(() => {});
    }
    if (typeof activateSection === "function") {
      document.querySelectorAll(".nav-btn").forEach((btn) => {
        if (btn.dataset.sectionBound) return;
        btn.dataset.sectionBound = "true";
        btn.addEventListener("click", () => {
          const target = btn.getAttribute("data-section") || btn.getAttribute("data-target");
          if (target === "section-admin") {
            enforceAdminVisibility(false);
            return;
          }
          if (target) {
            activateSection(target);
          }
        });
      });
    }
    const triggerLanguageModal = () => {
      if (typeof openLanguageModal === "function") {
        openLanguageModal(() => {
          populateSelectOptions();
        });
      }
    };
    document.getElementById("btn-header-lang")?.addEventListener("click", triggerLanguageModal);
    document
      .querySelector('[data-action="open-language"]')
      ?.addEventListener("click", triggerLanguageModal);
    document.getElementById("lang-switcher")?.addEventListener("change", (e) => {
      setLanguage(e.target.value);
      populateSelectOptions();
    });
    const langToggleBtn = document.getElementById("langToggleBtn");
    if (langToggleBtn && typeof getLang === "function") {
      langToggleBtn.addEventListener("click", () => {
        const nextLang = getLang() === "ar" ? "en" : "ar";
        setLanguage(nextLang);
        if (typeof applyTranslations === "function") {
          applyTranslations();
        }
        populateSelectOptions();
      });
    }
    document.querySelector('[data-action="open-faq"]')?.addEventListener("click", () => {
      if (typeof openFaqModal === "function") openFaqModal();
    });
    document.querySelector('[data-action="open-support"]')?.addEventListener("click", () => {
      if (typeof openSupportModal === "function") {
        openSupportModal(apiClient, tg, botUsername);
      }
    });
    document.querySelector('[data-action="open-channel"]')?.addEventListener("click", () => {
      if (tg?.openTelegramLink) {
        tg.openTelegramLink(officialChannelUrl);
      } else {
        window.open(officialChannelUrl, "_blank", "noopener,noreferrer");
      }
    });

    document.getElementById("app-loader")?.classList.add("hidden");
    document.getElementById("app-container")?.classList.remove("hidden");
    requestAnimationFrame(() => {
      if (typeof updateActiveNavPill === "function") {
        updateActiveNavPill();
      }
    });

    const sessionExpiredMsg = tr(
      "sessionExpiredReopenTelegram",
      {},
      "Your Telegram session has expired. Please reopen the app from inside Telegram."
    );
    if (typeof showAlert === "function") {
      showAlert(sessionExpiredMsg, "warning");
    } else if (typeof showToast === "function") {
      showToast(sessionExpiredMsg);
    }
    return;
  }

  if (typeof initUser === "function" && initDataRaw) {
    try {
      const initRes = await initUser(currentUserId, {
        initData: initDataRaw,
        telegramId: secretTelegramId || undefined,
        referredBy: incomingRef,
        lang: detectedLang
      });
      if (initRes?.isOwner === true || initRes?.user?.role === "owner") {
        isOwner = true;
      }
      if (initRes?.referral && typeof setInvitePayloadCache === "function") {
        setInvitePayloadCache(initRes.referral);
      }
    } catch {
      // عدم إيقاف تشغيل التطبيق إذا لم يكن مسار التهيئة متاحاً
    }
  }

  enforceAdminVisibility(isOwner);

  const refreshWalletAndReferrals = async () => {
    if (typeof refreshWallet === "function") {
      await refreshWallet(currentUserId, incomingRef);
    }
    await renderReferralSection(currentUserId, botUsername);
  };

  const modCtx = {
    api: apiClient,
    userId: currentUserId,
    telegramId: secretTelegramId || currentUserId,
    isOwner,
    initData: initDataRaw,
    botUsername,
    user: { favoriteChannels: [] }
  };

  if (typeof initAdminModule === "function") {
    await initAdminModule(modCtx, isOwner, { onWalletRefresh: refreshWalletAndReferrals });
  }
  enforceAdminVisibility(isOwner);

  const channelsCtrl =
    typeof initChannelsModule === "function" ? initChannelsModule(modCtx) : null;
  const campaignsCtrl =
    typeof initCampaignsModule === "function" ? initCampaignsModule(modCtx) : null;
  const quickAdCtrl = initQuickAdModuleSafe(modCtx, botUsername, detectedLang);

  modCtx.channelsCtrl = channelsCtrl;
  modCtx.campaignsCtrl = campaignsCtrl;
  modCtx.quickAdCtrl = quickAdCtrl;

  const refreshChannelsSection = async () => {
    if (typeof channelsCtrl?.loadChannels === "function") {
      await channelsCtrl.loadChannels();
    }
    if (typeof channelsCtrl?.syncLiveChannelStats === "function") {
      await channelsCtrl.syncLiveChannelStats(currentUserId);
    }
  };

  if (typeof window !== "undefined" && !window.__TGADS_APP_LIVE_STATS_BOUND__) {
    window.__TGADS_APP_LIVE_STATS_BOUND__ = true;
    window.addEventListener("tg-ads:live-stats-updated", () => {
      if (isSectionCurrentlyActive("section-campaigns")) {
        campaignsCtrl?.loadCampaigns?.();
      }
      if (isSectionCurrentlyActive("section-channels")) {
        refreshChannelsSection().catch(() => {});
      } else if (typeof channelsCtrl?.syncLiveChannelStats === "function") {
        channelsCtrl.syncLiveChannelStats(currentUserId).catch(() => {});
      }
      if (isSectionCurrentlyActive("section-wallet") && typeof refreshWallet === "function") {
        refreshWallet(currentUserId, incomingRef).catch(() => {});
      }
    });
  }

  if (typeof window !== "undefined" && !window.__TGADS_APP_LANG_CHANGE_BOUND__) {
    window.__TGADS_APP_LANG_CHANGE_BOUND__ = true;
    window.addEventListener("languagechange", () => {
      const nextLang = typeof getLang === "function" ? getLang() : detectedLang;
      if (typeof applyTranslations === "function") {
        applyTranslations();
      }
      populateSelectOptions();
      quickAdCtrl?.setLanguage?.(nextLang);
      if (isSectionCurrentlyActive("section-channels")) {
        refreshChannelsSection().catch(() => {});
      }
      if (isSectionCurrentlyActive("section-campaigns")) {
        campaignsCtrl?.loadCampaigns?.();
      }
      if (isSectionCurrentlyActive("section-wallet") && typeof refreshWallet === "function") {
        refreshWallet(currentUserId, incomingRef).catch(() => {});
      }
      if (
        isSectionCurrentlyActive("section-referral") ||
        isSectionCurrentlyActive("section-referrals")
      ) {
        renderReferralSection(currentUserId, botUsername).catch(() => {});
      }
      requestAnimationFrame(() => {
        if (typeof updateActiveNavPill === "function") {
          updateActiveNavPill();
        }
      });
    });
  }

  if (typeof initWalletAndReferralModule === "function") {
    initWalletAndReferralModule(currentUserId, botUsername, incomingRef);
  }

  if (typeof bindWalletEvents === "function") {
    try {
      bindWalletEvents(getUserId, refreshWalletAndReferrals, () => botUsername);
    } catch {
      // تجاهل أخطاء ربط أحداث المحفظة
    }
  }

  if (isOwner && typeof bindAdminEvents === "function") {
    try {
      bindAdminEvents(() => {
        if (typeof refreshWallet === "function") {
          return refreshWallet(currentUserId, incomingRef);
        }
        return Promise.resolve();
      });
    } catch {
      // تجاهل أخطاء ربط أحداث الإدارة
    }
  }

  if (typeof initNavigation === "function") {
    initNavigation((sectionId) => {
      if (sectionId === "section-admin" && !isOwner) {
        enforceAdminVisibility(false);
        return;
      }
      if (sectionId === "section-channels") {
        refreshChannelsSection().catch(() => {});
      }
      if (sectionId === "section-campaigns") campaignsCtrl?.loadCampaigns?.();
      if (
        sectionId === "section-wallet" ||
        sectionId === "section-referral" ||
        sectionId === "section-referrals"
      ) {
        if (sectionId === "section-wallet" && typeof refreshWallet === "function") {
          refreshWallet(currentUserId, incomingRef).catch(() => {});
        }
        renderReferralSection(currentUserId, botUsername).catch(() => {});
      }
    });
  }

  if (typeof window !== "undefined" && !window.TGADS_APP_SELECT_CHANNEL_BOUND) {
    window.TGADS_APP_SELECT_CHANNEL_BOUND = true;
    const handleSelectCampaignChannel = () => {
      if (typeof activateSection === "function") {
        activateSection("campaigns");
      }
      requestAnimationFrame(() => {
        if (typeof updateActiveNavPill === "function") {
          updateActiveNavPill();
        }
      });
    };
    window.addEventListener("telega:select-campaign-channel", handleSelectCampaignChannel);
    window.addEventListener("tg-ads:select-campaign-channel", handleSelectCampaignChannel);
  }

  if (typeof activateSection === "function") {
    document.querySelectorAll(".nav-btn").forEach((btn) => {
      if (btn.dataset.sectionBound) return;
      btn.dataset.sectionBound = "true";
      btn.addEventListener("click", () => {
        const target = btn.getAttribute("data-section") || btn.getAttribute("data-target");
        if (target === "section-admin" && !isOwner) {
          enforceAdminVisibility(false);
          return;
        }
        if (target) {
          activateSection(target);
          if (target === "section-channels") {
            refreshChannelsSection().catch(() => {});
          }
        }
      });
    });
  }

  const triggerLanguageModal = () => {
    if (typeof openLanguageModal === "function") {
      openLanguageModal(() => {
        populateSelectOptions();
        quickAdCtrl?.setLanguage?.(typeof getLang === "function" ? getLang() : detectedLang);
        refreshChannelsSection().catch(() => {});
        campaignsCtrl?.loadCampaigns?.();
        renderReferralSection(currentUserId, botUsername).catch(() => {});
      });
    }
  };

  document.getElementById("btn-header-lang")?.addEventListener("click", triggerLanguageModal);
  document
    .querySelector('[data-action="open-language"]')
    ?.addEventListener("click", triggerLanguageModal);

  document.getElementById("lang-switcher")?.addEventListener("change", (e) => {
    setLanguage(e.target.value);
    populateSelectOptions();
    quickAdCtrl?.setLanguage?.(e.target.value);
  });

  const langToggleBtn = document.getElementById("langToggleBtn");
  if (langToggleBtn && typeof getLang === "function") {
    langToggleBtn.addEventListener("click", () => {
      const nextLang = getLang() === "ar" ? "en" : "ar";
      setLanguage(nextLang);
      if (typeof applyTranslations === "function") {
        applyTranslations();
      }
      populateSelectOptions();
      quickAdCtrl?.setLanguage?.(nextLang);
      refreshWalletAndReferrals().catch((err) => {
        if (typeof showAlert === "function") showAlert(err.message, "error");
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
      if (!secretTelegramId) {
        modCtx.telegramId = currentUserId;
      }
      if (typeof apiClient.setUserId === "function") {
        apiClient.setUserId(currentUserId);
      }
      persistUserId(currentUserId);
      try {
        if (typeof initUser === "function" && initDataRaw) {
          await initUser(currentUserId, {
            initData: initDataRaw,
            telegramId: secretTelegramId || undefined,
            referredBy: incomingRef
          });
        }
        quickAdCtrl?.setContext?.({ ...modCtx, botUsername });
        await refreshChannelsSection();
        await refreshWalletAndReferrals();
        await refreshNotificationsSafe(currentUserId, apiClient, notificationHandlers);
        if (typeof showAlert === "function") {
          showAlert(tr("switchedAccount", { uid: currentUserId }, `Switched to account: ${currentUserId}`), "success");
        }
      } catch (err) {
        if (typeof showAlert === "function") showAlert(err.message, "error");
      }
    });
  }

  const refreshBtn = document.getElementById("refreshWalletBtn");
  if (refreshBtn) {
    refreshBtn.addEventListener("click", async () => {
      try {
        await refreshWalletAndReferrals();
        if (typeof showAlert === "function") {
          showAlert(tr("dataRefreshedLive", {}, "Data refreshed live"), "success");
        }
      } catch (err) {
        if (typeof showAlert === "function") showAlert(err.message, "error");
      }
    });
  }

  const copyRefBtn = document.getElementById("copyReferralLinkBtn");
  if (copyRefBtn && typeof copyToClipboard === "function") {
    copyRefBtn.addEventListener("click", async () => {
      const val =
        document.getElementById("referralLinkInput")?.value ||
        getUnifiedReferralLink(currentUserId, botUsername);
      await copyToClipboard(val);
      if (typeof showAlert === "function") {
        showAlert(tr("copied", {}, "Copied"), "success");
      }
    });
  }

  document.querySelector('[data-action="open-faq"]')?.addEventListener("click", () => {
    if (typeof openFaqModal === "function") openFaqModal();
  });

  document.querySelector('[data-action="open-support"]')?.addEventListener("click", () => {
    if (typeof openSupportModal === "function") {
      openSupportModal(apiClient, tg, botUsername);
    }
  });

  document.querySelector('[data-action="open-channel"]')?.addEventListener("click", () => {
    if (tg?.openTelegramLink) {
      tg.openTelegramLink(officialChannelUrl);
    } else {
      window.open(officialChannelUrl, "_blank", "noopener,noreferrer");
    }
  });

  await refreshNotificationsSafe(currentUserId, apiClient, notificationHandlers);

  document.getElementById("btn-toggle-notifications")?.addEventListener("click", async () => {
    if (typeof togglePanelVisibility === "function") {
      togglePanelVisibility("notifications-drawer");
    }
    await refreshNotificationsSafe(currentUserId, apiClient, notificationHandlers);
  });

  document.getElementById("btn-close-notifications-drawer")?.addEventListener("click", () => {
    closeNotificationsSurfaces({ includeDrawer: true });
  });

  document.getElementById("btn-notifications")?.addEventListener("click", async () => {
    await refreshNotificationsSafe(currentUserId, apiClient, notificationHandlers);
    document.getElementById("notifications-modal")?.classList.remove("hidden");
  });

  document.getElementById("btn-close-notifications-modal")?.addEventListener("click", () => {
    closeNotificationsSurfaces({ includeModal: true });
  });

  document.getElementById("btn-close-notifications")?.addEventListener("click", () => {
    closeNotificationsSurfaces({ includeModal: true, includeDrawer: true });
  });

  if (typeof refreshWallet === "function") {
    refreshWallet(currentUserId, incomingRef).catch(() => {});
  }
  renderReferralSection(currentUserId, botUsername).catch(() => {});

  document.getElementById("app-loader")?.classList.add("hidden");
  document.getElementById("app-container")?.classList.remove("hidden");
  requestAnimationFrame(() => {
    if (typeof updateActiveNavPill === "function") {
      updateActiveNavPill();
    }
  });

  if (typeof showToast === "function") {
    showToast(tr("appReady", {}, "TG Ads is ready"));
  }
}

export { renderAdminPanel, loadAndRenderAdminPending };

document.addEventListener("DOMContentLoaded", () => {
  bootstrapApp().catch((err) => {
    console.error("Boot error:", err);
    enforceAdminVisibility(false);
    document.getElementById("app-loader")?.classList.add("hidden");
    document.getElementById("app-container")?.classList.remove("hidden");
  });
});
