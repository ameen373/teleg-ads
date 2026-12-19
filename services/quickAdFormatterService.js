// ============================================================================
// TG Ads Service: Quick Ad Formatter & Telegram Sponsored Card Builder
// Produces unified preview and publish payloads without referral parameters
// ============================================================================

import { buildFallbackPreview, normalizeTargetUrl } from './quickAdPreviewService.js';

export const QUICK_AD_CTA_OPTIONS = Object.freeze([
  { key: 'play', ar: 'تشغيل', en: 'Play' },
  { key: 'open_app', ar: 'افتح التطبيق', en: 'Open App' },
  { key: 'website', ar: 'الموقع', en: 'Website' },
  { key: 'channel', ar: 'القناة', en: 'Channel' },
  { key: 'bot', ar: 'البوت', en: 'Bot' },
  { key: 'view_channel', ar: 'عرض القناة', en: 'View Channel' },
]);

const CTA_MAP = new Map(QUICK_AD_CTA_OPTIONS.map((item) => [item.key, item]));

export function getQuickAdBotDirectUrl() {
  const rawUsername = String(process.env.BOT_USERNAME || process.env.TELEGRAM_BOT_USERNAME || 'TGAdsBot')
    .trim()
    .replace(/^@/, '')
    .split(/[?#]/)[0];

  const safeUsername = /^[a-zA-Z0-9_]{3,64}$/.test(rawUsername) ? rawUsername : 'TGAdsBot';
  return `https://t.me/${safeUsername}`;
}

export function resolveQuickAdCta(ctaKey = 'open_app', lang = 'ar') {
  const normalizedLang = lang === 'en' ? 'en' : 'ar';
  const entry = CTA_MAP.get(String(ctaKey || '').trim()) || CTA_MAP.get('open_app');
  return {
    key: entry.key,
    label: entry[normalizedLang],
    labels: { ar: entry.ar, en: entry.en },
  };
}

export function escapeHtml(text = '') {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function normalizeQuickAdPreviewPayload(rawPayload = {}, targetUrl = '') {
  const fallback = buildFallbackPreview(targetUrl || 'https://t.me');
  const mediaUrl =
    typeof rawPayload.mediaUrl === 'string' && /^https?:\/\//i.test(rawPayload.mediaUrl.trim())
      ? rawPayload.mediaUrl.trim()
      : null;

  return {
    sourceType: String(rawPayload.sourceType || fallback.sourceType),
    isPrivateFallback: Boolean(rawPayload.isPrivateFallback ?? !mediaUrl),
    title: String(rawPayload.title || fallback.title).slice(0, 140),
    description: String(rawPayload.description || '').slice(0, 260),
    mediaUrl,
    mediaType: mediaUrl ? 'image' : 'none',
    siteName: String(rawPayload.siteName || fallback.siteName).slice(0, 100),
    targetUrl: targetUrl || String(rawPayload.targetUrl || fallback.targetUrl),
    fetchedAt: rawPayload.fetchedAt || new Date().toISOString(),
  };
}

export function buildQuickAdInlineButtons(input = {}, lang = 'ar') {
  const normalizedLang = lang === 'en' ? 'en' : 'ar';
  const sourcePayload = input?.telegram?.replyMarkup?.inline_keyboard
    ? input
    : input?.payload && typeof input.payload === 'object'
      ? input.payload
      : input || {};

  const existingKeyboard = sourcePayload?.telegram?.replyMarkup?.inline_keyboard;
  if (Array.isArray(existingKeyboard) && existingKeyboard.length > 0) {
    return existingKeyboard;
  }

  const botDirectUrl =
    typeof sourcePayload.brandUrl === 'string' && /^https?:\/\//i.test(sourcePayload.brandUrl.trim())
      ? sourcePayload.brandUrl.trim()
      : getQuickAdBotDirectUrl();

  const cta = resolveQuickAdCta(sourcePayload.ctaKey, normalizedLang);
  const ctaLabel =
    sourcePayload?.ctaLabels?.[normalizedLang] ||
    sourcePayload?.ctaLabel ||
    cta.label;

  const badgeText = 'TG Ads';
  const whatIsThisLabel = normalizedLang === 'en' ? 'What is this?' : 'ما هذا؟';

  const normalizedUrl = normalizeTargetUrl(
    sourcePayload.targetUrl || sourcePayload?.preview?.targetUrl || ''
  );

  const rows = [];
  if (normalizedUrl.ok) {
    rows.push([
      {
        text: ctaLabel,
        url: normalizedUrl.url,
      },
    ]);
  }

  rows.push([
    {
      text: `${badgeText} · ${whatIsThisLabel}`,
      url: botDirectUrl,
    },
  ]);

  return rows;
}

export function formatQuickAdCaption(input = {}, lang = 'ar') {
  const normalizedLang = lang === 'en' ? 'en' : 'ar';
  const sourcePayload = input?.telegram?.text
    ? input
    : input?.payload && typeof input.payload === 'object'
      ? input.payload
      : input || {};

  if (typeof sourcePayload?.telegram?.text === 'string' && sourcePayload.telegram.text.trim()) {
    return sourcePayload.telegram.text;
  }

  const built = buildQuickAdPayload({
    targetUrl: sourcePayload.targetUrl || sourcePayload?.preview?.targetUrl || 'https://t.me',
    ctaKey: sourcePayload.ctaKey,
    preview: sourcePayload.preview || sourcePayload,
    lang: normalizedLang,
  });

  if (built.ok && built.payload?.telegram?.text) {
    return built.payload.telegram.text;
  }

  const botDirectUrl = getQuickAdBotDirectUrl();
  const whatIsThisLabel = normalizedLang === 'en' ? 'What is this?' : 'ما هذا؟';
  return `<a href="${escapeHtml(botDirectUrl)}"><b>TG Ads</b></a> · ${escapeHtml(whatIsThisLabel)}`;
}

export function buildQuickAdPayload({ targetUrl, ctaKey, preview = {}, lang = 'ar' }) {
  const normalizedUrl = normalizeTargetUrl(targetUrl);
  if (!normalizedUrl.ok) {
    return {
      ok: false,
      errorCode: normalizedUrl.errorCode,
      payload: null,
    };
  }

  const cta = resolveQuickAdCta(ctaKey, lang);
  const botDirectUrl = getQuickAdBotDirectUrl();
  const normalizedPreview = normalizeQuickAdPreviewPayload(preview, normalizedUrl.url);

  const badgeText = lang === 'en' ? 'TG Ads' : 'TG Ads';
  const whatIsThisLabel = lang === 'en' ? 'What is this?' : 'ما هذا؟';
  const fallbackNote =
    lang === 'en'
      ? 'Direct destination link card.'
      : 'بطاقة رابط مباشر بدون نص إضافي.';

  const cardTextLines = [
    `<a href="${escapeHtml(botDirectUrl)}"><b>${escapeHtml(badgeText)}</b></a> · ${escapeHtml(whatIsThisLabel)}`,
  ];

  if (normalizedPreview.title && !normalizedPreview.isPrivateFallback) {
    cardTextLines.push(`<b>${escapeHtml(normalizedPreview.title)}</b>`);
  }

  if (normalizedPreview.description) {
    cardTextLines.push(escapeHtml(normalizedPreview.description));
  } else if (normalizedPreview.isPrivateFallback) {
    cardTextLines.push(escapeHtml(fallbackNote));
  }

  const inlineKeyboard = buildQuickAdInlineButtons(
    {
      targetUrl: normalizedUrl.url,
      ctaKey: cta.key,
      ctaLabels: cta.labels,
      brandUrl: botDirectUrl,
      preview: normalizedPreview,
    },
    lang
  );

  return {
    ok: true,
    errorCode: null,
    payload: {
      adFormat: 'quick_ad',
      targetUrl: normalizedUrl.url,
      ctaKey: cta.key,
      ctaLabels: cta.labels,
      brandUrl: botDirectUrl,
      preview: normalizedPreview,
      telegram: {
        parseMode: 'HTML',
        text: cardTextLines.join('\n'),
        photoUrl: normalizedPreview.mediaUrl,
        replyMarkup: {
          inline_keyboard: inlineKeyboard,
        },
      },
    },
  };
}

export default {
  QUICK_AD_CTA_OPTIONS,
  getQuickAdBotDirectUrl,
  resolveQuickAdCta,
  escapeHtml,
  normalizeQuickAdPreviewPayload,
  buildQuickAdInlineButtons,
  formatQuickAdCaption,
  buildQuickAdPayload,
};
