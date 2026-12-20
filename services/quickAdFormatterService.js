// ============================================================================
// TG Ads Service: Quick Ad Formatter & Telegram Sponsored Card Builder
// Produces unified preview and publish payloads without referral parameters
// ============================================================================

import { buildFallbackPreview, normalizeTargetUrl } from './quickAdPreviewService.js';
import { BOT_USERNAME, WEBAPP_URL } from '../config/envConfig.js';

export const QUICK_AD_CTA_OPTIONS = Object.freeze([
  { key: 'play', ar: 'تشغيل', en: 'Play' },
  { key: 'open_app', ar: 'افتح التطبيق', en: 'Open App' },
  { key: 'website', ar: 'الموقع', en: 'Website' },
  { key: 'channel', ar: 'القناة', en: 'Channel' },
  { key: 'bot', ar: 'البوت', en: 'Bot' },
  { key: 'view_bot', ar: 'عرض البوت', en: 'View Bot' },
  { key: 'view_channel', ar: 'عرض القناة', en: 'View Channel' },
  { key: 'custom', ar: 'زر مخصص', en: 'Custom Button' },
]);

const CTA_MAP = new Map(QUICK_AD_CTA_OPTIONS.map((item) => [item.key, item]));

function toWesternDigits(text = '') {
  return String(text).replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 1632));
}

export function sanitizeCustomCtaLabel(rawLabel = '', maxLength = 40) {
  if (typeof rawLabel !== 'string' && typeof rawLabel !== 'number') return '';
  const cleaned = toWesternDigits(String(rawLabel))
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/<[^>]*>/g, '')
    .trim()
    .replace(/\s+/g, ' ');
  if (!cleaned) return '';
  return cleaned.slice(0, maxLength);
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
  const normalizedLang = lang === 'en' ? 'en' : 'ar';
  const normalizedKey = String(ctaKey || '').trim();
  const entry = CTA_MAP.get(normalizedKey) || CTA_MAP.get('open_app');
  const sanitizedCustom = sanitizeCustomCtaLabel(customLabel);

  const label =
    entry.key === 'custom'
      ? sanitizedCustom || entry[normalizedLang]
      : entry[normalizedLang];

  return {
    key: entry.key,
    label,
    labels: {
      ar: entry.key === 'custom' ? sanitizedCustom || entry.ar : entry.ar,
      en: entry.key === 'custom' ? sanitizedCustom || entry.en : entry.en,
    },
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
  const normalizedLang = lang === 'en' ? 'en' : 'ar';
  const resolvedUrl = normalizeHttpUrl(brandUrl) || getQuickAdBotDirectUrl();
  const safeHref = escapeHtml(resolvedUrl);
  const label = normalizedLang === 'ar' ? 'منصة TG Ads' : 'TG Ads Platform';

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
  const normalizedLang = lang === 'en' ? 'en' : 'ar';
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
  const normalizedLang = lang === 'en' ? 'en' : 'ar';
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

  const normalizedLang = lang === 'en' ? 'en' : 'ar';
  const sanitizedCustomLabel = sanitizeCustomCtaLabel(customCtaLabel || ctaLabel);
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
