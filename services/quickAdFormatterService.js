// ============================================================================
// TG Ads Service: Quick Ad Formatter & Telegram Sponsored Card Builder
// Produces unified preview and publish payloads without referral parameters
// ============================================================================

import { buildFallbackPreview, normalizeTargetUrl } from './quickAdPreviewService.js';
import { BOT_USERNAME, WEBAPP_URL } from '../config/envConfig.js';

const SUPPORTED_QUICK_AD_LANGS = Object.freeze([
  'ar', 'en', 'zh', 'hi', 'es', 'fr', 'bn', 'pt', 'id', 'ur',
  'ru', 'de', 'ja', 'pcm', 'mr', 'vi', 'te', 'sw', 'tr',
]);

const SUPPORTED_LANG_SET = new Set(SUPPORTED_QUICK_AD_LANGS);

const SPONSORED_LABELS = Object.freeze({
  ar: 'TG Ads Platform',
  en: 'TG Ads Platform',
  zh: 'TG Ads 平台',
  hi: 'TG Ads प्लेटफ़ॉर्म',
  es: 'Plataforma TG Ads',
  fr: 'Plateforme TG Ads',
  bn: 'TG Ads প্ল্যাটফর্ম',
  pt: 'Plataforma TG Ads',
  id: 'Platform TG Ads',
  ur: 'TG Ads پلیٹ فارم',
  ru: 'Платформа TG Ads',
  de: 'TG Ads Plattform',
  ja: 'TG Ads プラットフォーム',
  pcm: 'TG Ads Platform',
  mr: 'TG Ads प्लॅटफॉर्म',
  vi: 'Nền tảng TG Ads',
  te: 'TG Ads ప్లాట్‌ఫారమ్',
  sw: 'Jukwaa la TG Ads',
  tr: 'TG Ads Platformu',
});

export const QUICK_AD_CTA_OPTIONS = Object.freeze([
  {
    key: 'play',
    ar: 'تشغيل',
    en: 'Play',
    zh: '游玩',
    hi: 'चलाएं',
    es: 'Jugar',
    fr: 'Jouer',
    bn: 'খেলুন',
    pt: 'Jogar',
    id: 'Mainkan',
    ur: 'چلائیں',
    ru: 'Играть',
    de: 'Spielen',
    ja: 'プレイ',
    pcm: 'Play',
    mr: 'खेळा',
    vi: 'Chơi',
    te: 'ఆడండి',
    sw: 'Cheza',
    tr: 'Oyna',
  },
  {
    key: 'open_app',
    ar: 'افتح التطبيق',
    en: 'Open App',
    zh: '打开应用',
    hi: 'ऐप खोलें',
    es: 'Abrir app',
    fr: 'Ouvrir l’app',
    bn: 'অ্যাপ খুলুন',
    pt: 'Abrir app',
    id: 'Buka Aplikasi',
    ur: 'ایپ کھولیں',
    ru: 'Открыть приложение',
    de: 'App öffnen',
    ja: 'アプリを開く',
    pcm: 'Open App',
    mr: 'अॅप उघडा',
    vi: 'Mở ứng dụng',
    te: 'యాప్ తెరవండి',
    sw: 'Fungua App',
    tr: 'Uygulamayı Aç',
  },
  {
    key: 'website',
    ar: 'الموقع',
    en: 'Website',
    zh: '网站',
    hi: 'वेबसाइट',
    es: 'Sitio web',
    fr: 'Site web',
    bn: 'ওয়েবসাইট',
    pt: 'Site',
    id: 'Situs Web',
    ur: 'ویب سائٹ',
    ru: 'Сайт',
    de: 'Webseite',
    ja: 'ウェブサイト',
    pcm: 'Website',
    mr: 'वेबसाइट',
    vi: 'Trang web',
    te: 'వెబ్‌సైట్',
    sw: 'Tovuti',
    tr: 'Web Sitesi',
  },
  {
    key: 'channel',
    ar: 'القناة',
    en: 'Channel',
    zh: '频道',
    hi: 'चैनल',
    es: 'Canal',
    fr: 'Chaîne',
    bn: 'চ্যানেল',
    pt: 'Canal',
    id: 'Kanal',
    ur: 'چینل',
    ru: 'Канал',
    de: 'Kanal',
    ja: 'チャンネル',
    pcm: 'Channel',
    mr: 'चॅनेल',
    vi: 'Kênh',
    te: 'ఛానెల్',
    sw: 'Idhaa',
    tr: 'Kanal',
  },
  {
    key: 'bot',
    ar: 'البوت',
    en: 'Bot',
    zh: '机器人',
    hi: 'बॉट',
    es: 'Bot',
    fr: 'Bot',
    bn: 'বট',
    pt: 'Bot',
    id: 'Bot',
    ur: 'بوٹ',
    ru: 'Бот',
    de: 'Bot',
    ja: 'ボット',
    pcm: 'Bot',
    mr: 'बॉट',
    vi: 'Bot',
    te: 'బాట్',
    sw: 'Boti',
    tr: 'Bot',
  },
  {
    key: 'view_bot',
    ar: 'عرض البوت',
    en: 'View Bot',
    zh: '查看机器人',
    hi: 'बॉट देखें',
    es: 'Ver bot',
    fr: 'Voir le bot',
    bn: 'বট দেখুন',
    pt: 'Ver bot',
    id: 'Lihat Bot',
    ur: 'بوٹ دیکھیں',
    ru: 'Открыть бота',
    de: 'Bot ansehen',
    ja: 'ボットを見る',
    pcm: 'Check Bot',
    mr: 'बॉट पहा',
    vi: 'Xem bot',
    te: 'బాట్ చూడండి',
    sw: 'Tazama Boti',
    tr: 'Botu Gör',
  },
  {
    key: 'view_channel',
    ar: 'عرض القناة',
    en: 'View Channel',
    zh: '查看频道',
    hi: 'चैनल देखें',
    es: 'Ver canal',
    fr: 'Voir la chaîne',
    bn: 'চ্যানেল দেখুন',
    pt: 'Ver canal',
    id: 'Lihat Kanal',
    ur: 'چینل دیکھیں',
    ru: 'Открыть канал',
    de: 'Kanal ansehen',
    ja: 'チャンネルを見る',
    pcm: 'Check Channel',
    mr: 'चॅनेल पहा',
    vi: 'Xem kênh',
    te: 'ఛానెల్ చూడండి',
    sw: 'Tazama Idhaa',
    tr: 'Kanalı Gör',
  },
  {
    key: 'custom',
    ar: 'زر مخصص',
    en: 'Custom Button',
    zh: '自定义按钮',
    hi: 'कस्टम बटन',
    es: 'Botón personalizado',
    fr: 'Bouton personnalisé',
    bn: 'কাস্টম বাটন',
    pt: 'Botão personalizado',
    id: 'Tombol Kustom',
    ur: 'حسب ضرورت بٹن',
    ru: 'Своя кнопка',
    de: 'Benutzerdefinierter Button',
    ja: 'カスタムボタン',
    pcm: 'Custom Button',
    mr: 'सानुकूल बटण',
    vi: 'Nút tùy chỉnh',
    te: 'కస్టమ్ బటన్',
    sw: 'Kitufe Maalum',
    tr: 'Özel Buton',
  },
]);

const CTA_MAP = new Map(QUICK_AD_CTA_OPTIONS.map((item) => [item.key, item]));

function normalizeQuickAdLang(lang = 'en') {
  const normalized = String(lang || '').trim().toLowerCase().split('-')[0];
  return SUPPORTED_LANG_SET.has(normalized) ? normalized : 'en';
}

function toWesternDigits(text = '') {
  return String(text)
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 1632))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 1776));
}

function decodeBasicHtmlEntities(text = '') {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

export function sanitizeCustomCtaLabel(rawLabel = '', maxLength = 40) {
  if (typeof rawLabel !== 'string' && typeof rawLabel !== 'number') return '';
  const limit = Number.isFinite(Number(maxLength)) && Number(maxLength) > 0
    ? Math.floor(Number(maxLength))
    : 40;

  const withoutTags = String(rawLabel)
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]*>/g, ' ');

  const cleaned = toWesternDigits(decodeBasicHtmlEntities(withoutTags))
    .replace(/[\u0000-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) return '';
  return Array.from(cleaned).slice(0, limit).join('').trim();
}

export function getQuickAdBotDirectUrl() {
  const rawUsername = String(
    process.env.BOT_USERNAME || process.env.TELEGRAM_BOT_USERNAME || BOT_USERNAME || 'TGAdsBot'
  )
    .trim()
    .replace(/^@/, '')
    .split(/[?#]/)[0];

  const safeUsername = /^[a-zA-Z0-9_]{3,64}$/.test(rawUsername) ? rawUsername : 'TGAdsBot';
  return `https://t.me/${safeUsername}`;
}

export function resolveQuickAdCta(ctaKey = 'open_app', lang = 'ar', customLabel = '') {
  const normalizedLang = normalizeQuickAdLang(lang);
  const normalizedKey = String(ctaKey || '').trim();
  const entry = CTA_MAP.get(normalizedKey) || CTA_MAP.get('open_app');
  const sanitizedCustom = sanitizeCustomCtaLabel(customLabel);

  const labels = {};
  for (let i = 0; i < SUPPORTED_QUICK_AD_LANGS.length; i += 1) {
    const code = SUPPORTED_QUICK_AD_LANGS[i];
    const baseLabel = entry[code] ?? entry.en;
    labels[code] = entry.key === 'custom' ? sanitizedCustom || baseLabel : baseLabel;
  }

  const label = labels[normalizedLang] ?? labels.en;

  return {
    key: entry.key,
    label,
    labels,
  };
}

export function escapeHtml(text = '') {
  return toWesternDigits(String(text))
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function normalizeHttpUrl(rawUrl = '') {
  const str = String(rawUrl ?? '').trim();
  if (!str) return null;
  try {
    const parsed = new URL(str);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function buildQuickAdSponsoredLine(brandUrl = '', lang = 'en') {
  const normalizedLang = normalizeQuickAdLang(lang);
  const resolvedUrl = normalizeHttpUrl(brandUrl) || getQuickAdBotDirectUrl();
  const safeHref = escapeHtml(resolvedUrl);
  const label = SPONSORED_LABELS[normalizedLang] || SPONSORED_LABELS.en;

  return `<b><a href="${safeHref}">${label}</a></b>`;
}

export function normalizeQuickAdPreviewPayload(rawPayload = {}, targetUrl = '') {
  const fallback = buildFallbackPreview(targetUrl || WEBAPP_URL || 'https://t.me');
  const mediaUrl =
    normalizeHttpUrl(rawPayload?.mediaUrl) ||
    normalizeHttpUrl(rawPayload?.photoUrl) ||
    normalizeHttpUrl(rawPayload?.imageUrl) ||
    null;

  const resolvedTargetUrl =
    normalizeTargetUrl(targetUrl || rawPayload?.targetUrl || fallback.targetUrl).url ||
    String(targetUrl || rawPayload?.targetUrl || fallback.targetUrl);

  const title = toWesternDigits(String(rawPayload?.title || fallback.title)).slice(0, 140);
  const description = toWesternDigits(String(rawPayload?.description || '')).slice(0, 260);
  const siteName = toWesternDigits(String(rawPayload?.siteName || fallback.siteName)).slice(0, 100);
  const hasRealContent = Boolean(mediaUrl || description || (title && title !== siteName));

  return {
    sourceType: String(rawPayload?.sourceType || fallback.sourceType),
    isPrivateFallback: hasRealContent ? false : Boolean(rawPayload?.isPrivateFallback ?? true),
    title,
    description,
    mediaUrl,
    photoUrl: mediaUrl,
    mediaType: mediaUrl ? 'image' : 'none',
    siteName,
    targetUrl: resolvedTargetUrl,
    fetchedAt: toWesternDigits(rawPayload?.fetchedAt || new Date().toISOString()),
  };
}

export function buildQuickAdInlineButtons(input = {}, lang = 'ar') {
  const normalizedLang = normalizeQuickAdLang(lang);
  const sourcePayload = input?.telegram?.replyMarkup?.inline_keyboard
    ? input
    : input?.payload && typeof input.payload === 'object'
      ? input.payload
      : input || {};

  const existingKeyboard = sourcePayload?.telegram?.replyMarkup?.inline_keyboard;
  if (Array.isArray(existingKeyboard) && existingKeyboard.length > 0) {
    return existingKeyboard.slice(0, 1);
  }

  const customLabel = sanitizeCustomCtaLabel(
    sourcePayload?.customCtaLabel ?? sourcePayload?.custom_cta_label ?? ''
  );
  const cta = resolveQuickAdCta(sourcePayload.ctaKey, normalizedLang, customLabel);
  const ctaLabel =
    customLabel ||
    sanitizeCustomCtaLabel(sourcePayload?.ctaLabel) ||
    sourcePayload?.ctaLabels?.[normalizedLang] ||
    sourcePayload?.ctaLabels?.en ||
    cta.label;

  const normalizedUrl = normalizeTargetUrl(
    sourcePayload.targetUrl || sourcePayload?.preview?.targetUrl || ''
  );

  const rows = [];
  if (normalizedUrl.ok) {
    rows.push([
      {
        text: toWesternDigits(ctaLabel),
        url: normalizedUrl.url,
      },
    ]);
  }

  return rows;
}

export function formatQuickAdCaption(input = {}, lang = 'ar') {
  const normalizedLang = normalizeQuickAdLang(lang);
  const sourcePayload = input?.telegram?.text
    ? input
    : input?.payload && typeof input.payload === 'object'
      ? input.payload
      : input || {};

  if (typeof sourcePayload?.telegram?.text === 'string' && sourcePayload.telegram.text.trim()) {
    return toWesternDigits(sourcePayload.telegram.text.trim());
  }

  const built = buildQuickAdPayload({
    targetUrl: sourcePayload.targetUrl || sourcePayload?.preview?.targetUrl || WEBAPP_URL || 'https://t.me',
    ctaKey: sourcePayload.ctaKey,
    customCtaLabel: sourcePayload?.customCtaLabel ?? sourcePayload?.custom_cta_label ?? '',
    preview: sourcePayload.preview || sourcePayload,
    lang: normalizedLang,
  });

  if (built.ok && built.payload?.telegram?.text) {
    return toWesternDigits(built.payload.telegram.text);
  }

  const brandUrl = sourcePayload?.brandUrl || getQuickAdBotDirectUrl();
  return buildQuickAdSponsoredLine(brandUrl, normalizedLang);
}

export function buildQuickAdPayload({
  targetUrl,
  ctaKey,
  customCtaLabel = '',
  custom_cta_label = '',
  ctaLabel = '',
  preview = {},
  lang = 'ar',
}) {
  const normalizedUrl = normalizeTargetUrl(targetUrl);
  if (!normalizedUrl.ok) {
    return {
      ok: false,
      errorCode: normalizedUrl.errorCode,
      payload: null,
    };
  }

  const normalizedLang = normalizeQuickAdLang(lang);
  const sanitizedCustomLabel = sanitizeCustomCtaLabel(
    customCtaLabel || custom_cta_label || ctaLabel
  );
  const cta = resolveQuickAdCta(ctaKey, normalizedLang, sanitizedCustomLabel);
  const botDirectUrl = getQuickAdBotDirectUrl();
  const normalizedPreview = normalizeQuickAdPreviewPayload(preview, normalizedUrl.url);
  const sponsoredText = buildQuickAdSponsoredLine(botDirectUrl, normalizedLang);

  const inlineKeyboard = buildQuickAdInlineButtons(
    {
      targetUrl: normalizedUrl.url,
      ctaKey: cta.key,
      ctaLabels: cta.labels,
      customCtaLabel: sanitizedCustomLabel,
      brandUrl: botDirectUrl,
      preview: normalizedPreview,
    },
    normalizedLang
  );

  const primaryButton = Array.isArray(inlineKeyboard?.[0]) ? inlineKeyboard[0][0] : null;
  const resolvedButtonText = sanitizeCustomCtaLabel(
    primaryButton?.text || sanitizedCustomLabel || cta.label || 'Open',
    64
  ) || 'Open';
  const resolvedButtonUrl =
    normalizeHttpUrl(primaryButton?.url) || normalizedUrl.url;

  const isMediaPresent = Boolean(normalizedPreview.mediaUrl);
  const linkPreviewOptions = {
    is_disabled: isMediaPresent,
    url: normalizedUrl.url,
    prefer_small_media: false,
    show_above_text: true,
  };

  return {
    ok: true,
    errorCode: null,
    payload: {
      adFormat: 'quick_ad',
      targetUrl: normalizedUrl.url,
      ctaKey: cta.key,
      ctaLabels: cta.labels,
      customCtaLabel: sanitizedCustomLabel || null,
      buttonText: resolvedButtonText,
      buttonUrl: resolvedButtonUrl,
      brandUrl: botDirectUrl,
      preview: normalizedPreview,
      telegram: {
        parseMode: 'HTML',
        text: sponsoredText,
        photoUrl: normalizedPreview.mediaUrl,
        linkPreviewOptions,
        replyMarkup: {
          inline_keyboard: inlineKeyboard,
        },
      },
    },
  };
}

export default {
  QUICK_AD_CTA_OPTIONS,
  sanitizeCustomCtaLabel,
  getQuickAdBotDirectUrl,
  resolveQuickAdCta,
  escapeHtml,
  buildQuickAdSponsoredLine,
  normalizeQuickAdPreviewPayload,
  buildQuickAdInlineButtons,
  formatQuickAdCaption,
  buildQuickAdPayload,
};
