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
const LEGACY_STORAGE_KEY = "telega_ads_lang";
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
  const currentSaved = normalizeSupportedLang(safeLocalStorageGet(STORAGE_KEY));
  if (currentSaved) return currentSaved;

  const legacySaved = normalizeSupportedLang(safeLocalStorageGet(LEGACY_STORAGE_KEY));
  if (legacySaved) {
    safeLocalStorageSet(STORAGE_KEY, legacySaved);
    return legacySaved;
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

  try {
    if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
      window.dispatchEvent(new CustomEvent("tg:language-changed", { detail: { lang: target } }));
    }
  } catch {
    // تجاهل أخطاء الحدث في البيئات غير الداعمة
  }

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

function applyAttributeTranslations(attrName, applyFn) {
  document.querySelectorAll(`[${attrName}]`).forEach((el) => {
    try {
      const key = el.getAttribute(attrName);
      if (key) {
        applyFn(el, t(key));
      }
    } catch {
      // تجاهل خطأ عنصر فردي دون تعطيل بقية العناصر
    }
  });
}

export function applyTranslations() {
  try {
    if (typeof document === "undefined") return;

    const dict = dictionaries[currentLang] || dictionaries[FALLBACK_LANG];

    document.documentElement.lang = currentLang;
    document.documentElement.dir = resolveDir(currentLang, dict);

    const flagEl = document.getElementById("current-flag");
    if (flagEl && dict.flag) {
      flagEl.textContent = dict.flag;
    }

    applyAttributeTranslations("data-i18n", (el, text) => {
      el.textContent = text;
    });

    applyAttributeTranslations("data-i18n-placeholder", (el, text) => {
      el.setAttribute("placeholder", text);
    });

    applyAttributeTranslations("data-i18n-aria", (el, text) => {
      el.setAttribute("aria-label", text);
    });

    applyAttributeTranslations("data-i18n-title", (el, text) => {
      el.setAttribute("title", text);
    });

    const toggleLabel = currentLang === "ar" ? "EN" : "AR";
    ["langToggleBtn", "btn-toggle-lang"].forEach((id) => {
      try {
        const btn = document.getElementById(id);
        if (btn) {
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
