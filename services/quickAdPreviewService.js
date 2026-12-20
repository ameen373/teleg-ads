// ============================================================================
// TG Ads Service: Quick Ad Preview Extractor
// Lightweight, SSRF-safe preview fetcher tailored for Vercel Serverless Hobby
// ============================================================================

const DEFAULT_TIMEOUT_MS = 4500;
const MAX_HTML_BYTES = 262144; // 256 KB cap to keep parsing fast and memory-safe

const PRIVATE_HOST_PATTERNS = [
  /^localhost$/i,
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^0\.0\.0\.0$/,
  /^\[::1\]$/,
  /^\[fc/i,
  /^\[fd/i,
  /^\[fe80:/i,
  /\.local$/i,
  /\.internal$/i,
];

function toWesternDigits(text = '') {
  return String(text).replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 1632));
}

function normalizeLang(lang = 'en') {
  const clean = String(lang || '').trim().toLowerCase();
  return clean.startsWith('ar') ? 'ar' : 'en';
}

function isPrivateOrUnsafeHost(hostname = '') {
  const clean = String(hostname).trim().toLowerCase();
  if (!clean) return true;
  return PRIVATE_HOST_PATTERNS.some((pattern) => pattern.test(clean));
}

function decodeHtmlEntities(text = '') {
  return toWesternDigits(String(text))
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (_, code) => {
      const num = Number(code);
      return Number.isFinite(num) ? String.fromCharCode(num) : '';
    })
    .replace(/\s+/g, ' ')
    .trim();
}

function stripTags(html = '') {
  return decodeHtmlEntities(String(html).replace(/<[^>]+>/g, ' '));
}

function extractMetaContent(html = '', keys = []) {
  for (const key of keys) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const patterns = [
      new RegExp(`<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']*)["'][^>]*>`, 'i'),
      new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']${escaped}["'][^>]*>`, 'i'),
    ];
    for (const regex of patterns) {
      const match = html.match(regex);
      if (match && match[1]) {
        return decodeHtmlEntities(match[1]);
      }
    }
  }
  return '';
}

function resolveUrlSafe(candidate, baseUrl) {
  if (!candidate) return null;
  try {
    const resolved = new URL(candidate, baseUrl);
    if (!['http:', 'https:'].includes(resolved.protocol)) return null;
    if (isPrivateOrUnsafeHost(resolved.hostname)) return null;
    return resolved.toString();
  } catch {
    return null;
  }
}

export function normalizeTargetUrl(rawUrl = '') {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    return { ok: false, errorCode: 'INVALID_URL' };
  }

  const withScheme = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;

  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    return { ok: false, errorCode: 'INVALID_URL' };
  }

  if (!['http:', 'https:'].includes(parsed.protocol)) {
    return { ok: false, errorCode: 'UNSUPPORTED_PROTOCOL' };
  }

  const hostname = parsed.hostname.toLowerCase();
  if (isPrivateOrUnsafeHost(hostname)) {
    return { ok: false, errorCode: 'BLOCKED_HOST' };
  }

  const isLocalHost =
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '0.0.0.0' ||
    hostname.endsWith('.local');

  if (parsed.protocol === 'http:' && !isLocalHost) {
    parsed.protocol = 'https:';
  }

  parsed.hash = '';
  return {
    ok: true,
    url: parsed.toString(),
    hostname,
    pathname: parsed.pathname,
  };
}

function parseTelegramTarget(parsedUrl) {
  const host = parsedUrl.hostname.toLowerCase();
  const isTelegramHost =
    host === 't.me' ||
    host === 'www.t.me' ||
    host === 'telegram.me' ||
    host === 'telegram.dog';

  if (!isTelegramHost) return null;

  const segments = parsedUrl.pathname.split('/').filter(Boolean);
  if (segments.length === 0) {
    return { kind: 'telegram_root', username: null, messageId: null, appName: null };
  }

  if (segments[0].startsWith('+') || segments[0].toLowerCase() === 'joinchat') {
    return { kind: 'telegram_private', username: null, messageId: null, appName: null };
  }

  if (segments.length >= 2 && !/^\d+$/.test(segments[1]) && segments[0] !== 's') {
    const username = segments[0].replace(/^@/, '');
    const appName = segments[1];
    return {
      kind: 'telegram_app',
      username,
      messageId: null,
      appName,
    };
  }

  if (segments[0] === 's' && segments.length >= 2) {
    const username = segments[1].replace(/^@/, '');
    const messageId = segments[2] && /^\d+$/.test(segments[2]) ? segments[2] : null;
    return {
      kind: messageId ? 'telegram_post' : 'telegram_entity',
      username,
      messageId,
      appName: null,
    };
  }

  const username = segments[0].replace(/^@/, '');
  const messageId = segments[1] && /^\d+$/.test(segments[1]) ? segments[1] : null;

  return {
    kind: messageId ? 'telegram_post' : 'telegram_entity',
    username,
    messageId,
    appName: null,
  };
}

function isTelegramPreviewUrl(url = '') {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return (
      host === 't.me' ||
      host === 'www.t.me' ||
      host === 'telegram.me' ||
      host === 'telegram.dog'
    );
  } catch {
    return false;
  }
}

async function fetchSingleAttempt(url, timeoutMs = DEFAULT_TIMEOUT_MS, lang = 'en') {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const acceptLang = normalizeLang(lang) === 'ar' ? 'ar,en;q=0.8' : 'en,ar;q=0.8';

  try {
    const response = await fetch(url, {
      method: 'GET',
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': 'TelegramBot (like TwitterBot)',
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        'Accept-Language': acceptLang,
      },
    });

    if (!response.ok) {
      return { ok: false, status: response.status, html: '' };
    }

    const contentType = String(response.headers.get('content-type') || '').toLowerCase();
    if (!contentType.includes('text/html') && !contentType.includes('application/xhtml+xml')) {
      return { ok: false, status: response.status, html: '' };
    }

    const reader = response.body?.getReader();
    if (!reader) {
      const text = await response.text();
      return { ok: true, status: response.status, html: text.slice(0, MAX_HTML_BYTES) };
    }

    const chunks = [];
    let totalBytes = 0;

    while (totalBytes < MAX_HTML_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      totalBytes += value.byteLength;
    }

    try {
      await reader.cancel();
    } catch {
      // Ignore stream cancel errors
    }

    const decoder = new TextDecoder('utf-8', { fatal: false });
    const html = decoder.decode(Buffer.concat(chunks)).slice(0, MAX_HTML_BYTES);
    return { ok: true, status: response.status, html };
  } catch {
    return { ok: false, status: 0, html: '' };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchTextWithTimeout(url, timeoutMs = DEFAULT_TIMEOUT_MS, lang = 'en') {
  const firstAttempt = await fetchSingleAttempt(url, timeoutMs, lang);
  if (firstAttempt.ok && firstAttempt.html) {
    return firstAttempt;
  }

  const isTransient = firstAttempt.status === 0 || firstAttempt.status === 429 || firstAttempt.status >= 500;
  if (isTelegramPreviewUrl(url) && isTransient) {
    const retryTimeout = Math.max(900, Math.min(2200, Math.floor(timeoutMs * 0.55)));
    const secondAttempt = await fetchSingleAttempt(url, retryTimeout, lang);
    if (secondAttempt.ok && secondAttempt.html) {
      return secondAttempt;
    }
    return secondAttempt;
  }

  return firstAttempt;
}

function finalizePreviewFallbackFlag(preview) {
  const hasRealTitle = Boolean(
    preview.title &&
      preview.title !== preview.siteName &&
      !/^@[^/\s]+$/.test(preview.title)
  );
  const hasRealContent = Boolean(
    preview.mediaUrl ||
      (preview.description && preview.description.trim().length > 0) ||
      hasRealTitle
  );
  return {
    ...preview,
    title: toWesternDigits(preview.title || ''),
    description: toWesternDigits(preview.description || ''),
    siteName: toWesternDigits(preview.siteName || ''),
    isPrivateFallback: hasRealContent ? false : Boolean(preview.isPrivateFallback),
  };
}

function parseTelegramEmbedHtml(html, targetUrl, username, messageId, lang = 'en') {
  const isAr = normalizeLang(lang) === 'ar';
  const authorMatch = html.match(/class="tgme_widget_message_owner_name[^"]*"[^>]*>([\s\S]*?)<\/a>/i);
  const textMatch = html.match(/class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
  const photoMatch =
    html.match(/class="tgme_widget_message_photo_wrap[^"]*"[^>]*style="[^"]*background-image:\s*url\(['"]?([^'")]+)['"]?\)/i) ||
    html.match(/<img[^>]+class="[^"]*tgme_widget_message_photo[^"]*"[^>]+src="([^"]+)"/i);

  const author = authorMatch ? stripTags(authorMatch[1]) : `@${username}`;
  const text = textMatch ? stripTags(textMatch[1]).slice(0, 220) : '';
  const mediaUrl = photoMatch ? resolveUrlSafe(photoMatch[1], targetUrl) : null;

  const hasContent = Boolean(text || mediaUrl);
  return finalizePreviewFallbackFlag({
    sourceType: hasContent ? 'telegram_embed' : 'fallback_private',
    isPrivateFallback: !hasContent,
    title: author || `@${username}`,
    description: text || (isAr ? 'معاينة منشور تيليجرام عبر TG Ads' : 'Telegram post preview via TG Ads'),
    mediaUrl,
    mediaType: mediaUrl ? 'image' : 'none',
    siteName: 'Telegram',
    targetUrl,
    meta: {
      username,
      messageId,
      lang: normalizeLang(lang),
    },
  });
}

function parseTelegramEntityHtml(html, targetUrl, username, appName = null, lang = 'en') {
  const isAr = normalizeLang(lang) === 'ar';
  const ogTitle = extractMetaContent(html, ['og:title', 'twitter:title']);
  const ogDescription = extractMetaContent(html, ['og:description', 'twitter:description', 'description']);
  const ogImage = resolveUrlSafe(
    extractMetaContent(html, ['og:image', 'twitter:image']),
    targetUrl
  );

  const titleMatch = html.match(/<div[^>]+class="[^"]*tgme_page_title[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
  const descMatch = html.match(/<div[^>]+class="[^"]*tgme_page_description[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
  const photoMatch = html.match(/<img[^>]+class="[^"]*tgme_page_photo_image[^"]*"[^>]+src="([^"]+)"/i);

  const embedAuthorMatch = html.match(/class="tgme_widget_message_owner_name[^"]*"[^>]*>([\s\S]*?)<\/a>/i);
  const embedTextMatch = html.match(/class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
  const embedPhotoMatch =
    html.match(/class="tgme_widget_message_photo_wrap[^"]*"[^>]*style="[^"]*background-image:\s*url\(['"]?([^'")]+)['"]?\)/i) ||
    html.match(/<img[^>]+class="[^"]*tgme_widget_message_photo[^"]*"[^>]+src="([^"]+)"/i);

  const baseTitle =
    ogTitle ||
    (titleMatch ? stripTags(titleMatch[1]) : '') ||
    (embedAuthorMatch ? stripTags(embedAuthorMatch[1]) : '') ||
    `@${username}`;
  const title = appName ? `${baseTitle} · ${appName}` : baseTitle;
  const description = (
    ogDescription ||
    (descMatch ? stripTags(descMatch[1]) : '') ||
    (embedTextMatch ? stripTags(embedTextMatch[1]) : '') ||
    (isAr ? 'معاينة قناة أو تطبيق عبر TG Ads' : 'Telegram channel or app preview via TG Ads')
  ).slice(0, 220);
  const mediaUrl =
    ogImage ||
    (photoMatch ? resolveUrlSafe(photoMatch[1], targetUrl) : null) ||
    (embedPhotoMatch ? resolveUrlSafe(embedPhotoMatch[1], targetUrl) : null);

  const hasContent = Boolean(ogTitle || titleMatch || embedAuthorMatch || ogDescription || descMatch || embedTextMatch || mediaUrl);
  return finalizePreviewFallbackFlag({
    sourceType: hasContent ? (appName ? 'telegram_app' : 'telegram_entity') : 'fallback_private',
    isPrivateFallback: !hasContent,
    title,
    description,
    mediaUrl,
    mediaType: mediaUrl ? 'image' : 'none',
    siteName: 'Telegram',
    targetUrl,
    meta: { username, appName, lang: normalizeLang(lang) },
  });
}

function parseOpenGraphHtml(html, targetUrl, hostname, lang = 'en') {
  const isAr = normalizeLang(lang) === 'ar';
  const ogTitle = extractMetaContent(html, ['og:title', 'twitter:title']);
  const titleTagMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = (ogTitle || (titleTagMatch ? stripTags(titleTagMatch[1]) : '') || hostname).slice(0, 120);

  const description = (
    extractMetaContent(html, ['og:description', 'twitter:description', 'description']) ||
    (isAr ? 'معاينة رابط عبر TG Ads' : 'Link preview via TG Ads')
  ).slice(0, 220);

  const mediaUrl = resolveUrlSafe(
    extractMetaContent(html, ['og:image', 'twitter:image']),
    targetUrl
  );

  const siteName = extractMetaContent(html, ['og:site_name']) || hostname;
  const hasContent = Boolean(ogTitle || titleTagMatch || description || mediaUrl);

  return finalizePreviewFallbackFlag({
    sourceType: hasContent ? 'open_graph' : 'fallback_private',
    isPrivateFallback: !hasContent,
    title: hasContent ? title : hostname,
    description,
    mediaUrl,
    mediaType: mediaUrl ? 'image' : 'none',
    siteName,
    targetUrl,
    meta: { hostname, lang: normalizeLang(lang) },
  });
}

export function buildFallbackPreview(targetUrl, hostname = '', meta = {}) {
  const cleanHost = toWesternDigits(
    hostname || (() => {
      try {
        return new URL(targetUrl).hostname;
      } catch {
        return 'TG Ads';
      }
    })()
  );

  const title = toWesternDigits(
    meta?.username
      ? meta.appName
        ? `@${meta.username} · ${meta.appName}`
        : `@${meta.username}`
      : cleanHost
  );

  return {
    sourceType: 'fallback_private',
    isPrivateFallback: true,
    title,
    description: '',
    mediaUrl: null,
    mediaType: 'none',
    siteName: cleanHost,
    targetUrl,
    fetchedAt: toWesternDigits(new Date().toISOString()),
    meta: { hostname: cleanHost, ...meta },
  };
}

export async function fetchQuickAdPreview(rawUrl, options = {}) {
  const normalized = normalizeTargetUrl(rawUrl);
  if (!normalized.ok) {
    return {
      ok: false,
      errorCode: normalized.errorCode,
      preview: null,
    };
  }

  const lang = normalizeLang(options.lang || options.language || 'en');
  const timeoutMs = Number.isFinite(options.timeoutMs)
    ? Math.max(800, Math.min(options.timeoutMs, 5500))
    : DEFAULT_TIMEOUT_MS;

  const parsedUrl = new URL(normalized.url);
  const tgTarget = parseTelegramTarget(parsedUrl);
  const fetchedAt = toWesternDigits(new Date().toISOString());

  if (tgTarget?.kind === 'telegram_private' || tgTarget?.kind === 'telegram_root') {
    return {
      ok: true,
      errorCode: null,
      preview: {
        ...buildFallbackPreview(normalized.url, 'Telegram', { lang }),
        fetchedAt,
      },
    };
  }

  if (tgTarget?.kind === 'telegram_app' && tgTarget.username) {
    const entityUrl = `https://t.me/s/${encodeURIComponent(tgTarget.username)}`;
    const res = await fetchTextWithTimeout(entityUrl, Math.min(timeoutMs, 2400), lang);
    if (res.ok && res.html) {
      const parsed = parseTelegramEntityHtml(res.html, normalized.url, tgTarget.username, tgTarget.appName, lang);
      return {
        ok: true,
        errorCode: null,
        preview: { ...parsed, fetchedAt },
      };
    }
    return {
      ok: true,
      errorCode: null,
      preview: {
        ...buildFallbackPreview(normalized.url, 'Telegram', {
          username: tgTarget.username,
          appName: tgTarget.appName,
          lang,
        }),
        fetchedAt,
      },
    };
  }

  if (tgTarget?.kind === 'telegram_post' && tgTarget.username && tgTarget.messageId) {
    const embedUrl = `https://t.me/${encodeURIComponent(tgTarget.username)}/${encodeURIComponent(tgTarget.messageId)}?embed=1`;
    const res = await fetchTextWithTimeout(embedUrl, timeoutMs, lang);
    if (res.ok && res.html) {
      const parsed = parseTelegramEmbedHtml(res.html, normalized.url, tgTarget.username, tgTarget.messageId, lang);
      return {
        ok: true,
        errorCode: null,
        preview: { ...parsed, fetchedAt },
      };
    }
    return {
      ok: true,
      errorCode: null,
      preview: {
        ...buildFallbackPreview(normalized.url, 'Telegram', {
          username: tgTarget.username,
          messageId: tgTarget.messageId,
          lang,
        }),
        fetchedAt,
      },
    };
  }

  if (tgTarget?.kind === 'telegram_entity' && tgTarget.username) {
    const entityUrl = `https://t.me/s/${encodeURIComponent(tgTarget.username)}`;
    const res = await fetchTextWithTimeout(entityUrl, timeoutMs, lang);
    let parsed = null;

    if (res.ok && res.html) {
      parsed = parseTelegramEntityHtml(res.html, normalized.url, tgTarget.username, null, lang);
    }

    const needsEmbedFallback = !parsed || (!parsed.mediaUrl && !parsed.description);
    if (needsEmbedFallback) {
      const embedUrl = `https://t.me/${encodeURIComponent(tgTarget.username)}?embed=1`;
      const embedRes = await fetchTextWithTimeout(embedUrl, Math.min(timeoutMs, 2600), lang);
      if (embedRes.ok && embedRes.html) {
        const embedParsed = parseTelegramEntityHtml(embedRes.html, normalized.url, tgTarget.username, null, lang);
        parsed = parsed
          ? finalizePreviewFallbackFlag({
              ...parsed,
              sourceType:
                embedParsed.mediaUrl || embedParsed.description
                  ? 'telegram_embed'
                  : parsed.sourceType,
              title:
                parsed.title && parsed.title !== `@${tgTarget.username}`
                  ? parsed.title
                  : embedParsed.title,
              description: parsed.description || embedParsed.description,
              mediaUrl: parsed.mediaUrl || embedParsed.mediaUrl,
              mediaType: (parsed.mediaUrl || embedParsed.mediaUrl) ? 'image' : 'none',
            })
          : embedParsed;
      }
    }

    if (parsed) {
      return {
        ok: true,
        errorCode: null,
        preview: { ...parsed, fetchedAt },
      };
    }

    return {
      ok: true,
      errorCode: null,
      preview: {
        ...buildFallbackPreview(normalized.url, 'Telegram', {
          username: tgTarget.username,
          lang,
        }),
        fetchedAt,
      },
    };
  }

  const res = await fetchTextWithTimeout(normalized.url, timeoutMs, lang);
  if (res.ok && res.html) {
    const parsed = parseOpenGraphHtml(res.html, normalized.url, normalized.hostname, lang);
    return {
      ok: true,
      errorCode: null,
      preview: { ...parsed, fetchedAt },
    };
  }

  return {
    ok: true,
    errorCode: null,
    preview: {
      ...buildFallbackPreview(normalized.url, normalized.hostname, { lang }),
      fetchedAt,
    },
  };
}
