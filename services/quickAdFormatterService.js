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
  { key: 'view_channel', ar: 'عرض القناة', en: 'View Channel' },
]);

const CTA_MAP = new Map(QUICK_AD_CTA_OPTIONS.map((item) => [item.key, item]));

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

  return {
    sourceType: String(rawPayload?.sourceType || fallback.sourceType),
    isPrivateFallback: Boolean(rawPayload?.isPrivateFallback ?? !mediaUrl),
    title: String(rawPayload?.title || fallback.title).slice(0, 140),
    description: String(rawPayload?.description || '').slice(0, 260),
    mediaUrl,
    photoUrl: mediaUrl,
    mediaType: mediaUrl ? 'image' : 'none',
    siteName: String(rawPayload?.siteName || fallback.siteName).slice(0, 100),
    targetUrl: resolvedTargetUrl,
    fetchedAt: rawPayload?.fetchedAt || new Date().toISOString(),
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

  const cta = resolveQuickAdCta(sourcePayload.ctaKey, normalizedLang);
  const ctaLabel =
    sourcePayload?.ctaLabels?.[normalizedLang] ||
    sourcePayload?.ctaLabel ||
    cta.label;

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
    return sourcePayload.telegram.text.trim();
  }

  const built = buildQuickAdPayload({
    targetUrl: sourcePayload.targetUrl || sourcePayload?.preview?.targetUrl || WEBAPP_URL || 'https://t.me',
    ctaKey: sourcePayload.ctaKey,
    preview: sourcePayload.preview || sourcePayload,
    lang: normalizedLang,
  });

  if (built.ok && built.payload?.telegram?.text) {
    return built.payload.telegram.text;
  }

  const fallbackTitle = String(sourcePayload?.title || '').trim();
  const fallbackDesc = String(sourcePayload?.description || '').trim();
  const fallbackUrl = normalizeHttpUrl(sourcePayload?.targetUrl || WEBAPP_URL || '');
  const lines = [];
  if (fallbackTitle) lines.push(`<b>${escapeHtml(fallbackTitle)}</b>`);
  if (fallbackDesc) lines.push(escapeHtml(fallbackDesc));
  if (fallbackUrl) lines.push(`<a href="${escapeHtml(fallbackUrl)}">${escapeHtml(fallbackUrl)}</a>`);
  return lines.join('\n');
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

  const normalizedLang = lang === 'en' ? 'en' : 'ar';
  const cta = resolveQuickAdCta(ctaKey, normalizedLang);
  const botDirectUrl = getQuickAdBotDirectUrl();
  const normalizedPreview = normalizeQuickAdPreviewPayload(preview, normalizedUrl.url);

  const cardTextLines = [];

  if (normalizedPreview.title) {
    cardTextLines.push(`<b>${escapeHtml(normalizedPreview.title)}</b>`);
  }

  if (normalizedPreview.description) {
    cardTextLines.push(escapeHtml(normalizedPreview.description));
  }

  cardTextLines.push(
    `<a href="${escapeHtml(normalizedUrl.url)}">${escapeHtml(normalizedUrl.url)}</a>`
  );

  const inlineKeyboard = buildQuickAdInlineButtons(
    {
      targetUrl: normalizedUrl.url,
      ctaKey: cta.key,
      ctaLabels: cta.labels,
      brandUrl: botDirectUrl,
      preview: normalizedPreview,
    },
    normalizedLang
  );

  const linkPreviewOptions = {
    is_disabled: Boolean(normalizedPreview.mediaUrl),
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
      brandUrl: botDirectUrl,
      preview: normalizedPreview,
      telegram: {
        parseMode: 'HTML',
        text: cardTextLines.join('\n\n'),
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
  getQuickAdBotDirectUrl,
  resolveQuickAdCta,
  escapeHtml,
  normalizeQuickAdPreviewPayload,
  buildQuickAdInlineButtons,
  formatQuickAdCaption,
  buildQuickAdPayload,
};
