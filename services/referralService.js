// services/referralService.js
import { BOT_USERNAME } from "../config/envConfig.js";
import { creditUnifiedWallet } from "./walletService.js";
import { TRANSACTION_TYPES, TRANSACTION_STATUS, roundMoney } from "../models.js";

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
  if (String(lang || "").toLowerCase().startsWith("en")) {
    return (
      `🌟 Join the ${brandLabel} network and maximize your Telegram growth!\n` +
      `🚀 Monetize your channels or launch targeted ad campaigns with ease.`
    );
  }
  return (
    `🌟 انضم إلى شبكة ${brandLabel} وحقق نجاحك الإعلاني!\n` +
    `🚀 استثمر قنواتك أو أطلق حملاتك الإعلانية المستهدفة بكل سهولة.`
  );
}

export function buildPlatformPromoText(publisherId = "", lang = "ar") {
  const refLink = escapeHtmlAttr(buildReferralLink(publisherId));
  return buildPromoBody(`<a href="${refLink}">${PLATFORM_BRAND_NAME}</a>`, lang);
}

export function buildPlainInviteText(lang = "ar") {
  return buildPromoBody(PLATFORM_BRAND_NAME, lang);
}

export function buildOpenButtonMarkup(publisherId = "") {
  const refLink = buildReferralLink(publisherId);
  return {
    inline_keyboard: [[{ text: "Open", url: refLink }]]
  };
}

export function buildReferralInvitePayload(publisherId, lang = "ar") {
  const refCode = normalizeReferralCode(publisherId);
  const refLink = buildReferralLink(refCode);
  const inviteHtml = buildPlatformPromoText(refCode, lang);
  const invitePlainText = buildPlainInviteText(lang);
  const shareUrl = `https://t.me/share/url?url=${encodeURIComponent(refLink)}&text=${encodeURIComponent(invitePlainText)}`;

  return {
    referralCode: refCode,
    referralLink: refLink,
    botUsername: BOT_USERNAME,
    parseMode: "HTML",
    inviteHtml,
    shareText: inviteHtml,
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

export async function creditReferralRewardToUnifiedWallet(
  referrerId,
  amountUsd,
  { fromUserId = null, referenceId = null, notes = "مكافأة إحالة موحّدة", client = null } = {}
) {
  const safeReferrerId = normalizeReferralCode(referrerId);
  const safeAmount = roundMoney(Number(amountUsd) || 0);
  if (!safeReferrerId || safeAmount <= 0) {
    return { ok: false, reason: "invalid_referral_reward" };
  }
  return creditUnifiedWallet(safeReferrerId, safeAmount, {
    sourceType: TRANSACTION_TYPES.REFERRAL_COMMISSION,
    status: TRANSACTION_STATUS.COMPLETED,
    fromUserId: fromUserId ? normalizeReferralCode(fromUserId) : null,
    referenceId,
    notes,
    incrementTotalEarned: true,
    client
  });
}
