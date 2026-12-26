import { BOT_USERNAME } from "../config/envConfig.js";

const PLATFORM_BRAND_NAME = "TG-Ads";

export function escapeHtmlAttr(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function escapeHtmlText(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function normalizeReferralCode(publisherId) {
  return String(publisherId || "")
    .trim()
    .replace(/^ref_/i, "");
}

export function buildReferralLink(publisherId) {
  const refCode = normalizeReferralCode(publisherId);
  if (!refCode) {
    return `https://t.me/${BOT_USERNAME}`;
  }
  return `https://t.me/${BOT_USERNAME}?start=ref_${encodeURIComponent(refCode)}`;
}

export function buildPromoBody(brandLabel, lang = "ar") {
  void brandLabel;
  void lang;
  return "";
}

export function buildPlatformPromoText(publisherId = "", lang = "ar") {
  void lang;
  return buildReferralLink(publisherId);
}

export function buildPlainInviteText(lang = "ar") {
  void lang;
  return "";
}

export function buildOpenButtonMarkup(publisherId = "") {
  const refLink = buildReferralLink(publisherId);
  return {
    inline_keyboard: [[{ text: "Open", url: refLink }]]
  };
}

export function buildReferralInvitePayload(publisherId, lang = "ar") {
  void lang;
  const refCode = normalizeReferralCode(publisherId);
  const refLink = buildReferralLink(refCode);
  const inviteHtml = refLink;
  const invitePlainText = "";
  const shareUrl = `https://t.me/share/url?url=${encodeURIComponent(refLink)}`;

  return {
    referralCode: refCode,
    referralLink: refLink,
    botUsername: BOT_USERNAME,
    parseMode: "HTML",
    inviteHtml,
    shareText: refLink,
    invitePlainText,
    shareUrl,
    button: {
      text: "Open",
      url: refLink
    },
    replyMarkup: buildOpenButtonMarkup(refCode)
  };
}

export function formatAdvertiserPost(campaign, publisherId) {
  const refLink = escapeHtmlAttr(buildReferralLink(publisherId));
  const rawTitle = String(campaign.title || "").trim();
  const rawBody = String(campaign.adText || campaign.postText || campaign.content || "").trim();

  let postContent = "";
  if (rawTitle) {
    const startsWithTitle =
      rawBody === rawTitle ||
      rawBody.startsWith(`${rawTitle}\n`) ||
      rawBody.startsWith(`${rawTitle} `);
    if (startsWithTitle) {
      postContent = escapeHtmlText(rawBody);
    } else if (rawBody) {
      postContent = `<b>${escapeHtmlText(rawTitle)}</b>\n\n${escapeHtmlText(rawBody)}`;
    } else {
      postContent = `<b>${escapeHtmlText(rawTitle)}</b>`;
    }
  } else {
    postContent = escapeHtmlText(rawBody);
  }

  return `${postContent}\n\n—\nPowered by <a href="${refLink}">${PLATFORM_BRAND_NAME}</a>`;
}
