import { en } from "./en.js";
import { ar } from "./ar.js";

const STORAGE_KEY = "tg_ads_lang";
const DICTS = { en, ar };

export const SUPPORTED_LANGUAGES = [
  { code: "ar", label: "العربية", flag: "🇸🇦", active: true },
  { code: "en", label: "English", flag: "🇺🇸", active: true }
];

export const ALL_19_LANGUAGES = [
  { code: "ar", label: "العربية", en: "Arabic", ar: "العربية" },
  { code: "en", label: "English", en: "English", ar: "الإنجليزية" },
  { code: "ru", label: "Русский", en: "Russian", ar: "الروسية" },
  { code: "fa", label: "فارسی", en: "Persian", ar: "الفارسية" },
  { code: "tr", label: "Türkçe", en: "Turkish", ar: "التركية" },
  { code: "es", label: "Español", en: "Spanish", ar: "الإسبانية" },
  { code: "fr", label: "Français", en: "French", ar: "الفرنسية" },
  { code: "de", label: "Deutsch", en: "German", ar: "الألمانية" },
  { code: "it", label: "Italiano", en: "Italian", ar: "الإيطالية" },
  { code: "pt", label: "Português", en: "Portuguese", ar: "البرتغالية" },
  { code: "nl", label: "Nederlands", en: "Dutch", ar: "الهولندية" },
  { code: "uk", label: "Українська", en: "Ukrainian", ar: "الأوكرانية" },
  { code: "hi", label: "हिन्दी", en: "Hindi", ar: "الهندية" },
  { code: "ur", label: "اردو", en: "Urdu", ar: "الأردية" },
  { code: "id", label: "Bahasa Indonesia", en: "Indonesian", ar: "الإندونيسية" },
  { code: "ms", label: "Bahasa Melayu", en: "Malay", ar: "الملايوية" },
  { code: "zh", label: "中文", en: "Chinese", ar: "الصينية" },
  { code: "ja", label: "日本語", en: "Japanese", ar: "اليابانية" },
  { code: "ko", label: "한국어", en: "Korean", ar: "الكورية" }
];

export function detectSmartLanguage(tgLangCode = "") {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved && DICTS[saved]) return saved;
  } catch {
    // تجاهل أخطاء التخزين المحلي
  }

  const fromTg =
    tgLangCode ||
    (typeof window !== "undefined"
      ? window.Telegram?.WebApp?.initDataUnsafe?.user?.language_code
      : "");
  const normalizedTg = String(fromTg || "").toLowerCase().split("-")[0];
  if (normalizedTg && DICTS[normalizedTg]) return normalizedTg;

  const navLang =
    typeof navigator !== "undefined"
      ? String(navigator.language || "").toLowerCase().split("-")[0]
      : "";
  if (navLang && DICTS[navLang]) return navLang;

  return "ar";
}

let currentLang = detectSmartLanguage();

export function getLang() {
  return currentLang;
}

export function getCurrentLanguage() {
  return currentLang;
}

export function formatMessage(template, params = {}) {
  if (typeof template !== "string") return "";
  return Object.entries(params || {}).reduce((acc, [key, value]) => {
    const replacement = value !== undefined && value !== null ? String(value) : "";
    return acc
      .replaceAll(`{{${key}}}`, replacement)
      .replaceAll(`{${key}}`, replacement);
  }, template);
}

export function hasTranslationKey(key) {
  if (!key) return false;
  const activeDict = DICTS[currentLang] || DICTS.ar;
  const fallbackDict = DICTS.en;
  return Object.prototype.hasOwnProperty.call(activeDict || {}, key) ||
    Object.prototype.hasOwnProperty.call(fallbackDict || {}, key);
}

export function t(key, params = {}, fallback = "") {
  const activeDict = DICTS[currentLang] || DICTS.ar;
  const fallbackDict = DICTS.en;
  const raw = activeDict?.[key] ?? fallbackDict?.[key] ?? fallback;

  if (!raw) return key;
  return params && typeof params === "object" && Object.keys(params).length > 0
    ? formatMessage(raw, params)
    : raw;
}

export function tWithVars(key, fallback = "", vars = {}) {
  return t(key, vars, fallback);
}

export function applyTranslations(root = typeof document !== "undefined" ? document : null) {
  if (!root || typeof document === "undefined") return;

  const dir = currentLang === "ar" ? "rtl" : "ltr";
  if (document.documentElement) {
    document.documentElement.lang = currentLang;
    document.documentElement.dir = dir;
  }
  if (document.body) {
    document.body.dir = dir;
  }
  if (DICTS[currentLang]?.pageTitle && typeof document.title === "string") {
    document.title = DICTS[currentLang].pageTitle;
  }

  root.querySelectorAll("[data-i18n]").forEach((el) => {
    const key = el.getAttribute("data-i18n");
    if (!key) return;
    const value = t(key);
    if (value === key) return;

    if (/<[a-z][\s\S]*>/i.test(value)) {
      el.innerHTML = value;
    } else {
      el.textContent = value;
    }
  });

  root.querySelectorAll("[data-i18n-placeholder]").forEach((el) => {
    const key = el.getAttribute("data-i18n-placeholder");
    if (!key) return;
    const value = t(key);
    if (value !== key) {
      el.setAttribute("placeholder", value);
    }
  });

  const flagEl = document.getElementById("current-flag");
  if (flagEl) {
    flagEl.textContent = currentLang === "ar" ? "🇸🇦" : "🇺🇸";
  }

  const selectEl = document.getElementById("lang-switcher");
  if (selectEl && selectEl.value !== currentLang) {
    selectEl.value = currentLang;
  }
}

export function setLanguage(langCode) {
  const normalized = String(langCode || "ar").toLowerCase().split("-")[0];
  currentLang = DICTS[normalized] ? normalized : "ar";

  try {
    localStorage.setItem(STORAGE_KEY, currentLang);
  } catch {
    // تجاهل أخطاء التخزين المحلي
  }

  applyTranslations(typeof document !== "undefined" ? document : null);

  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("languagechange", { detail: { lang: currentLang } }));
  }
  return currentLang;
}

export function setLang(langCode) {
  return setLanguage(langCode);
}

export function toggleLanguage() {
  return setLanguage(currentLang === "ar" ? "en" : "ar");
}

export function initI18n(lang) {
  if (lang && DICTS[lang]) {
    currentLang = lang;
    try {
      localStorage.setItem(STORAGE_KEY, lang);
    } catch {
      // تجاهل أخطاء التخزين المحلي
    }
  }
  applyTranslations(typeof document !== "undefined" ? document : null);
  return currentLang;
}

export default {
  t,
  tWithVars,
  hasTranslationKey,
  formatMessage,
  getLang,
  getCurrentLanguage,
  setLang,
  setLanguage,
  toggleLanguage,
  detectSmartLanguage,
  applyTranslations,
  initI18n,
  SUPPORTED_LANGUAGES,
  ALL_19_LANGUAGES
};
