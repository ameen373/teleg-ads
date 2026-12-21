import { en } from "./en.js";
import { ar } from "./ar.js";
import { zh } from "./zh.js";
import { hi } from "./hi.js";
import { es } from "./es.js";
import { fr } from "./fr.js";
import { bn } from "./bn.js";
import { pt } from "./pt.js";
import { id } from "./id.js";
import { ur } from "./ur.js";
import { ru } from "./ru.js";
import { de } from "./de.js";
import { ja } from "./ja.js";
import { pcm } from "./pcm.js";
import { mr } from "./mr.js";
import { vi } from "./vi.js";
import { te } from "./te.js";
import { sw } from "./sw.js";
import { tr } from "./tr.js";

const STORAGE_KEY = "tg_ads_lang";

export const RTL_LANGS = new Set(["ar", "ur"]);

export const SUPPORTED_LANGUAGES = [
  { code: "ar", label: "العربية", flag: "🇸🇦", active: true },
  { code: "en", label: "English", flag: "🇺🇸", active: true },
  { code: "zh", label: "中文", flag: "🇨🇳", active: true },
  { code: "hi", label: "हिन्दी", flag: "🇮🇳", active: true },
  { code: "es", label: "Español", flag: "🇪🇸", active: true },
  { code: "fr", label: "Français", flag: "🇫🇷", active: true },
  { code: "bn", label: "বাংলা", flag: "🇧🇩", active: true },
  { code: "pt", label: "Português", flag: "🇵🇹", active: true },
  { code: "id", label: "Bahasa Indonesia", flag: "🇮🇩", active: true },
  { code: "ur", label: "اردو", flag: "🇵🇰", active: true },
  { code: "ru", label: "Русский", flag: "🇷🇺", active: true },
  { code: "de", label: "Deutsch", flag: "🇩🇪", active: true },
  { code: "ja", label: "日本語", flag: "🇯🇵", active: true },
  { code: "pcm", label: "Naijá", flag: "🇳🇬", active: true },
  { code: "mr", label: "मराठी", flag: "🇮🇳", active: true },
  { code: "vi", label: "Tiếng Việt", flag: "🇻🇳", active: true },
  { code: "te", label: "తెలుగు", flag: "🇮🇳", active: true },
  { code: "sw", label: "Kiswahili", flag: "🇰🇪", active: true },
  { code: "tr", label: "Türkçe", flag: "🇹🇷", active: true }
];

const LANGUAGE_META_MAP = new Map(
  SUPPORTED_LANGUAGES.map((item) => [item.code, item])
);

const DICTS = {
  ar,
  en,
  zh,
  hi,
  es,
  fr,
  bn,
  pt,
  id,
  ur,
  ru,
  de,
  ja,
  pcm,
  mr,
  vi,
  te,
  sw,
  tr
};

const LOADING_PROMISES = new Map();

export const ALL_19_LANGUAGES = [
  { code: "ar", label: "العربية", en: "Arabic", ar: "العربية" },
  { code: "en", label: "English", en: "English", ar: "الإنجليزية" },
  { code: "zh", label: "中文", en: "Chinese", ar: "الصينية" },
  { code: "hi", label: "हिन्दी", en: "Hindi", ar: "الهندية" },
  { code: "es", label: "Español", en: "Spanish", ar: "الإسبانية" },
  { code: "fr", label: "Français", en: "French", ar: "الفرنسية" },
  { code: "bn", label: "বাংলা", en: "Bengali", ar: "البنغالية" },
  { code: "pt", label: "Português", en: "Portuguese", ar: "البرتغالية" },
  { code: "id", label: "Bahasa Indonesia", en: "Indonesian", ar: "الإندونيسية" },
  { code: "ur", label: "اردو", en: "Urdu", ar: "الأردية" },
  { code: "ru", label: "Русский", en: "Russian", ar: "الروسية" },
  { code: "de", label: "Deutsch", en: "German", ar: "الألمانية" },
  { code: "ja", label: "日本語", en: "Japanese", ar: "اليابانية" },
  { code: "pcm", label: "Naijá", en: "Nigerian Pidgin", ar: "البدجنية النيجيرية" },
  { code: "mr", label: "मराठी", en: "Marathi", ar: "الماراثية" },
  { code: "vi", label: "Tiếng Việt", en: "Vietnamese", ar: "الفيتنامية" },
  { code: "te", label: "తెలుగు", en: "Telugu", ar: "التيلوغوية" },
  { code: "sw", label: "Kiswahili", en: "Swahili", ar: "السواحيلية" },
  { code: "tr", label: "Türkçe", en: "Turkish", ar: "التركية" }
];

export function normalizeLatinDigits(value = "") {
  return String(value ?? "")
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
}

export function formatNumberEn(value, options = {}) {
  const normalized = typeof value === "number" ? value : Number(normalizeLatinDigits(value));
  const safeValue = Number.isFinite(normalized) ? normalized : 0;
  return new Intl.NumberFormat("en-US", {
    numberingSystem: "latn",
    ...options
  }).format(safeValue);
}

function normalizeLangCode(langCode) {
  const normalized = String(langCode || "").trim().toLowerCase().split("-")[0];
  if (!normalized) return "";
  return LANGUAGE_META_MAP.has(normalized) ? normalized : normalized;
}

function isKnownLanguage(langCode) {
  return LANGUAGE_META_MAP.has(langCode) || Boolean(DICTS[langCode]);
}

function markLanguageActive(langCode) {
  const meta = LANGUAGE_META_MAP.get(langCode);
  if (meta) {
    meta.active = true;
  }
}

export async function loadLanguageDictionary(langCode) {
  const normalized = normalizeLangCode(langCode);
  if (!normalized) return DICTS.en || DICTS.ar;

  if (DICTS[normalized]) {
    markLanguageActive(normalized);
    return DICTS[normalized];
  }

  if (LOADING_PROMISES.has(normalized)) {
    return LOADING_PROMISES.get(normalized);
  }

  const promise = (async () => {
    try {
      const mod = await import(`./${normalized}.js`);
      const dict = mod?.[normalized] || mod?.default || null;
      if (dict && typeof dict === "object") {
        DICTS[normalized] = dict;
        markLanguageActive(normalized);
        return dict;
      }
    } catch {
      // fallback تدريجي إلى en ثم ar
    } finally {
      LOADING_PROMISES.delete(normalized);
    }

    return DICTS.en || DICTS.ar;
  })();

  LOADING_PROMISES.set(normalized, promise);
  return promise;
}

export function detectSmartLanguage(tgLangCode = "") {
  try {
    const saved = normalizeLangCode(localStorage.getItem(STORAGE_KEY));
    if (saved && isKnownLanguage(saved)) return saved;
  } catch {
    // تجاهل أخطاء التخزين المحلي
  }

  const fromTg =
    tgLangCode ||
    (typeof window !== "undefined"
      ? window.Telegram?.WebApp?.initDataUnsafe?.user?.language_code
      : "");
  const normalizedTg = normalizeLangCode(fromTg);
  if (normalizedTg && isKnownLanguage(normalizedTg)) return normalizedTg;

  const navLang =
    typeof navigator !== "undefined"
      ? normalizeLangCode(navigator.language)
      : "";
  if (navLang && isKnownLanguage(navLang)) return navLang;

  return "en";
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

function getFallbackChain() {
  return [
    DICTS[currentLang],
    DICTS.en
  ].filter(Boolean);
}

export function hasTranslationKey(key) {
  if (!key) return false;
  return getFallbackChain().some((dict) =>
    Object.prototype.hasOwnProperty.call(dict, key)
  );
}

export function t(key, params = {}, fallback = "") {
  const dicts = getFallbackChain();
  let raw = "";

  for (const dict of dicts) {
    if (Object.prototype.hasOwnProperty.call(dict, key) && dict[key] !== undefined && dict[key] !== null && dict[key] !== "") {
      raw = dict[key];
      break;
    }
  }

  if (!raw) {
    raw = fallback || key;
  }

  if (raw === key && !fallback) return key;

  return params && typeof params === "object" && Object.keys(params).length > 0
    ? formatMessage(raw, params)
    : raw;
}

export function tWithVars(key, fallback = "", vars = {}) {
  return t(key, vars, fallback);
}

export function getLanguageFlag(langCode = currentLang) {
  const normalized = normalizeLangCode(langCode);
  return LANGUAGE_META_MAP.get(normalized)?.flag || "🇺🇸";
}

export function applyTranslations(root = typeof document !== "undefined" ? document : null) {
  if (!root || typeof document === "undefined") return;

  const dir = RTL_LANGS.has(currentLang) ? "rtl" : "ltr";
  if (document.documentElement) {
    document.documentElement.lang = currentLang;
    document.documentElement.dir = dir;
  }
  if (document.body) {
    document.body.dir = dir;
  }

  const pageTitle =
    DICTS[currentLang]?.pageTitle ||
    DICTS.en?.pageTitle ||
    DICTS.ar?.pageTitle;
  if (pageTitle && typeof document.title === "string") {
    document.title = pageTitle;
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
    flagEl.textContent = getLanguageFlag(currentLang);
  }

  const selectEl = document.getElementById("lang-switcher");
  if (selectEl && selectEl.value !== currentLang) {
    selectEl.value = currentLang;
  }
}

export function setLanguage(langCode) {
  const normalized = normalizeLangCode(langCode) || "en";
  const targetLang = isKnownLanguage(normalized) ? normalized : "en";
  currentLang = targetLang;

  try {
    localStorage.setItem(STORAGE_KEY, currentLang);
  } catch {
    // تجاهل أخطاء التخزين المحلي
  }

  applyTranslations(typeof document !== "undefined" ? document : null);

  if (!DICTS[currentLang] && LANGUAGE_META_MAP.has(currentLang)) {
    void loadLanguageDictionary(currentLang).then(() => {
      if (currentLang === targetLang) {
        applyTranslations(typeof document !== "undefined" ? document : null);
        if (typeof window !== "undefined") {
          window.dispatchEvent(
            new CustomEvent("languagechange", { detail: { lang: currentLang } })
          );
        }
      }
    });
  }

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
  const normalized = normalizeLangCode(lang);
  if (normalized && isKnownLanguage(normalized)) {
    currentLang = normalized;
    try {
      localStorage.setItem(STORAGE_KEY, currentLang);
    } catch {
      // تجاهل أخطاء التخزين المحلي
    }
  }

  applyTranslations(typeof document !== "undefined" ? document : null);

  if (!DICTS[currentLang] && LANGUAGE_META_MAP.has(currentLang)) {
    void loadLanguageDictionary(currentLang).then(() => {
      applyTranslations(typeof document !== "undefined" ? document : null);
      if (typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent("languagechange", { detail: { lang: currentLang } })
        );
      }
    });
  }

  return currentLang;
}

export default {
  t,
  tWithVars,
  hasTranslationKey,
  formatMessage,
  formatNumberEn,
  normalizeLatinDigits,
  getLang,
  getCurrentLanguage,
  setLang,
  setLanguage,
  toggleLanguage,
  detectSmartLanguage,
  loadLanguageDictionary,
  getLanguageFlag,
  applyTranslations,
  initI18n,
  RTL_LANGS,
  SUPPORTED_LANGUAGES,
  ALL_19_LANGUAGES
};
