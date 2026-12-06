import { en } from "/js/language/en.js";
import { ar } from "/js/language/ar.js";

export const SUPPORTED_LANGUAGES = [
  { code: "en", label: "English", flag: "🇬🇧", active: true },
  { code: "ar", label: "العربية", flag: "🇸🇦", active: true },
  { code: "zh", label: "Chinese", flag: "🇨🇳", active: false },
  { code: "hi", label: "Hindi", flag: "🇮🇳", active: false },
  { code: "es", label: "Spanish", flag: "🇪🇸", active: false },
  { code: "fr", label: "French", flag: "🇫🇷", active: false },
  { code: "bn", label: "Bengali", flag: "🇧🇩", active: false },
  { code: "pt", label: "Portuguese", flag: "🇵🇹", active: false },
  { code: "id", label: "Indonesian", flag: "🇮🇩", active: false },
  { code: "ur", label: "Urdu", flag: "🇵🇰", active: false },
  { code: "ru", label: "Russian", flag: "🇷🇺", active: false },
  { code: "de", label: "German", flag: "🇩🇪", active: false },
  { code: "ja", label: "Japanese", flag: "🇯🇵", active: false },
  { code: "pcm", label: "Nigerian Pidgin", flag: "🇳🇬", active: false },
  { code: "mr", label: "Marathi", flag: "🇮🇳", active: false },
  { code: "vi", label: "Vietnamese", flag: "🇻🇳", active: false },
  { code: "te", label: "Telugu", flag: "🇮🇳", active: false },
  { code: "sw", label: "Swahili", flag: "🇰🇪", active: false },
  { code: "tr", label: "Turkish", flag: "🇹🇷", active: false }
];

export const ALL_19_LANGUAGES = SUPPORTED_LANGUAGES.map((item) => ({
  code: item.code,
  label: `${item.flag} ${item.label}`
}));

const STORAGE_KEY = "tg_ads_lang";
const LEGACY_STORAGE_KEYS = ["telega_ads_lang"];
const FALLBACK_LANG = "ar";
const dictionaries = { ar, en };

let currentLang = FALLBACK_LANG;

function safeLocalStorageGet(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeLocalStorageSet(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // تجاهل أخطاء التخزين في حال عدم توفر localStorage
  }
}

function normalizeSupportedLang(code) {
  try {
    if (!code) return null;
    const normalized = String(code).trim().toLowerCase().split(/[-_]/)[0];
    return Object.prototype.hasOwnProperty.call(dictionaries, normalized) ? normalized : null;
  } catch {
    return null;
  }
}

function getTelegramWebAppLang() {
  try {
    const tgLang =
      window?.Telegram?.WebApp?.initDataUnsafe?.user?.language_code ||
      window?.Telegram?.WebApp?.initDataUnsafe?.user?.languageCode ||
      "";
    return normalizeSupportedLang(tgLang);
  } catch {
    return null;
  }
}

function getBrowserLang() {
  try {
    const candidates = Array.isArray(navigator?.languages) && navigator.languages.length
      ? navigator.languages
      : [navigator?.language || ""];

    for (const lang of candidates) {
      const matched = normalizeSupportedLang(lang);
      if (matched) return matched;
    }
    return null;
  } catch {
    return null;
  }
}

function readSavedLang() {
  const primary = normalizeSupportedLang(safeLocalStorageGet(STORAGE_KEY));
  if (primary) return primary;

  for (const legacyKey of LEGACY_STORAGE_KEYS) {
    const legacy = normalizeSupportedLang(safeLocalStorageGet(legacyKey));
    if (legacy) {
      safeLocalStorageSet(STORAGE_KEY, legacy);
      return legacy;
    }
  }

  return null;
}

function writeSavedLang(langCode) {
  safeLocalStorageSet(STORAGE_KEY, langCode);
}

function resolveDir(langCode, dict) {
  if (dict && (dict.dir === "rtl" || dict.dir === "ltr")) {
    return dict.dir;
  }
  return langCode === "ar" ? "rtl" : "ltr";
}

function lookupKey(dict, key) {
  if (!dict || !key) return undefined;
  if (Object.prototype.hasOwnProperty.call(dict, key)) {
    return dict[key];
  }
  return String(key)
    .split(".")
    .reduce((acc, part) => (acc && acc[part] !== undefined ? acc[part] : undefined), dict);
}

export function detectSmartLanguage(tgUserLangCode) {
  const saved = readSavedLang();
  if (saved) {
    currentLang = saved;
    return saved;
  }

  try {
    const explicitTg = normalizeSupportedLang(tgUserLangCode);
    if (explicitTg) {
      currentLang = explicitTg;
      return explicitTg;
    }

    const webAppTg = getTelegramWebAppLang();
    if (webAppTg) {
      currentLang = webAppTg;
      return webAppTg;
    }

    const browserLang = getBrowserLang();
    if (browserLang) {
      currentLang = browserLang;
      return browserLang;
    }
  } catch {
    // تجاهل أخطاء الوصول إلى البيئة
  }

  currentLang = FALLBACK_LANG;
  return FALLBACK_LANG;
}

export function detectInitialLanguage(tgLangCode) {
  return detectSmartLanguage(tgLangCode);
}

export function setLanguage(langCode) {
  const target = normalizeSupportedLang(langCode) || FALLBACK_LANG;
  currentLang = target;
  writeSavedLang(target);
  applyTranslations();
  return target;
}

export function setLang(langCode) {
  return setLanguage(langCode);
}

export function getCurrentLanguage() {
  return currentLang;
}

export function getLang() {
  return getCurrentLanguage();
}

export function t(key) {
  try {
    const activeDict = dictionaries[currentLang] || dictionaries[FALLBACK_LANG];
    const fallbackDict = dictionaries[FALLBACK_LANG];
    const value = lookupKey(activeDict, key) ?? lookupKey(fallbackDict, key);
    return value !== undefined ? value : key;
  } catch {
    return key;
  }
}

export function getFaqItems() {
  const items = t("faqItems");
  return Array.isArray(items) ? items : [];
}

function applyAttributeTranslations(selector, applyFn) {
  const nodes = document.querySelectorAll(selector);
  if (!nodes.length) return;

  for (let i = 0; i < nodes.length; i += 1) {
    const el = nodes[i];
    try {
      const text = applyFn(el);
      if (typeof text === "string" && el.textContent !== text) {
        el.textContent = text;
      }
    } catch {
      // تجاهل خطأ عنصر فردي دون تعطيل بقية العناصر
    }
  }
}

export function applyTranslations() {
  try {
    if (typeof document === "undefined") return;

    const dict = dictionaries[currentLang] || dictionaries[FALLBACK_LANG];
    const nextLang = currentLang;
    const nextDir = resolveDir(nextLang, dict);

    if (document.documentElement.lang !== nextLang) {
      document.documentElement.lang = nextLang;
    }
    if (document.documentElement.dir !== nextDir) {
      document.documentElement.dir = nextDir;
    }

    const flagEl = document.getElementById("current-flag");
    if (flagEl && dict.flag && flagEl.textContent !== dict.flag) {
      flagEl.textContent = dict.flag;
    }

    applyAttributeTranslations("[data-i18n]", (el) => {
      const key = el.getAttribute("data-i18n");
      if (!key) return null;
      const val = t(key);
      return typeof val === "string" ? val : null;
    });

    const placeholderNodes = document.querySelectorAll("[data-i18n-placeholder]");
    for (let i = 0; i < placeholderNodes.length; i += 1) {
      const el = placeholderNodes[i];
      try {
        const key = el.getAttribute("data-i18n-placeholder");
        if (!key) continue;
        const val = t(key);
        if (typeof val === "string" && el.getAttribute("placeholder") !== val) {
          el.setAttribute("placeholder", val);
        }
      } catch {
        // تجاهل خطأ عنصر فردي
      }
    }

    const ariaNodes = document.querySelectorAll("[data-i18n-aria-label]");
    for (let i = 0; i < ariaNodes.length; i += 1) {
      const el = ariaNodes[i];
      try {
        const key = el.getAttribute("data-i18n-aria-label");
        if (!key) continue;
        const val = t(key);
        if (typeof val === "string" && el.getAttribute("aria-label") !== val) {
          el.setAttribute("aria-label", val);
        }
      } catch {
        // تجاهل خطأ عنصر فردي
      }
    }

    const toggleLabel = nextLang === "ar" ? "EN" : "AR";
    ["langToggleBtn", "btn-toggle-lang"].forEach((id) => {
      try {
        const btn = document.getElementById(id);
        if (btn && btn.textContent !== toggleLabel) {
          btn.textContent = toggleLabel;
        }
      } catch {
        // تجاهل خطأ زر التبديل
      }
    });
  } catch {
    // تجاهل أي خطأ عام أثناء تطبيق الترجمة
  }
}

currentLang = detectSmartLanguage();
