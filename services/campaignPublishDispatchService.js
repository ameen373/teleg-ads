import {
  CONFIG,
  roundMoney,
  mapCampaignRow,
  mapChannelRow,
  mapPostLogRow
} from "../models.js";
import { BOT_TOKEN } from "../config/envConfig.js";
import { query, withTransaction, Tables } from "../config/neonConfig.js";
import {
  telegramApi,
  safeDeleteTelegramMessage
} from "../bot/telegramBot.js";
import { sendSystemNotification } from "../bot/botNotifications.js";
import {
  buildReferralLink,
  formatAdvertiserPost
} from "./referralService.js";
import {
  buildQuickAdInlineButtons,
  buildQuickAdPayload,
  formatQuickAdCaption,
  normalizeQuickAdPreviewPayload,
  sanitizeCustomCtaLabel
} from "./quickAdFormatterService.js";
import { buildTelegramMediaInput } from "./campaignMediaStorageService.js";
import { initializeCampaignBudgetReward } from "./campaignBudgetRewardService.js";
import { syncCampaignPublishedStats } from "./campaignPostCleanupService.js";

const DEFAULT_QUERY_LIMIT = 50;

function parseJsonSafe(rawValue, fallback = {}) {
  if (!rawValue) return fallback;
  if (typeof rawValue === "object") return rawValue;
  if (typeof rawValue !== "string") return fallback;
  try {
    return JSON.parse(rawValue);
  } catch {
    return fallback;
  }
}

function toPlainCampaign(campaignInput) {
  if (!campaignInput) return null;
  if (campaignInput.row && !campaignInput.id) {
    return mapCampaignRow(campaignInput.row);
  }
  if (typeof campaignInput.data === "function") {
    return { id: campaignInput.id, ...(campaignInput.data() || {}) };
  }
  return campaignInput;
}

function toPlainChannel(channelInput) {
  if (!channelInput) return null;
  if (channelInput.row && !channelInput.id) {
    return mapChannelRow(channelInput.row);
  }
  if (typeof channelInput.data === "function") {
    return { id: channelInput.id, ...(channelInput.data() || {}) };
  }
  return channelInput;
}

function isQuickAdCampaign(campaign) {
  const fmt = String(
    campaign?.adFormat ?? campaign?.ad_format ?? campaign?.campaignType ?? ""
  )
    .trim()
    .toLowerCase();
  return fmt === "quick_ad" || fmt === "quick";
}

function resolveQuickAdContext(campaign = {}) {
  const lang = campaign?.targetLanguage === "en" ? "en" : "ar";
  const targetUrl = String(
    campaign?.targetUrl ||
      campaign?.buttonUrl ||
      campaign?.previewPayload?.targetUrl ||
      campaign?.preview?.targetUrl ||
      ""
  ).trim();
  const ctaKey = String(campaign?.ctaKey || campaign?.cta_key || "open_app").trim();
  const customCtaLabel = sanitizeCustomCtaLabel(
    campaign?.customCtaLabel ??
      campaign?.custom_cta_label ??
      campaign?.ctaLabel ??
      campaign?.cta_label ??
      campaign?.buttonText ??
      campaign?.previewPayload?.customCtaLabel ??
      campaign?.previewPayload?.custom_cta_label ??
      campaign?.preview?.customCtaLabel ??
      campaign?.preview?.custom_cta_label ??
      ""
  );
  const rawPreview =
    campaign?.previewPayload && typeof campaign.previewPayload === "object"
      ? campaign.previewPayload
      : campaign?.preview && typeof campaign.preview === "object"
        ? campaign.preview
        : {};

  const mediaUrl =
    rawPreview?.mediaUrl ??
    rawPreview?.photoUrl ??
    rawPreview?.imageUrl ??
    campaign?.mediaUrl ??
    campaign?.media_url ??
    null;

  const preview = normalizeQuickAdPreviewPayload(
    {
      ...rawPreview,
      title: rawPreview?.title ?? campaign?.title ?? "",
      description: rawPreview?.description ?? campaign?.adText ?? campaign?.ad_text ?? "",
      mediaUrl,
      photoUrl: mediaUrl,
      targetUrl
    },
    targetUrl
  );

  const built = targetUrl
    ? buildQuickAdPayload({
        targetUrl,
        ctaKey,
        customCtaLabel,
        preview,
        lang
      })
    : null;

  const formattedText =
    built?.ok && built.payload?.telegram?.text
      ? built.payload.telegram.text
      : formatQuickAdCaption(
          {
            targetUrl,
            ctaKey,
            customCtaLabel,
            preview
          },
          lang
        );

  const quickButtons =
    built?.ok && Array.isArray(built.payload?.telegram?.replyMarkup?.inline_keyboard)
      ? built.payload.telegram.replyMarkup.inline_keyboard
      : buildQuickAdInlineButtons(
          {
            targetUrl,
            ctaKey,
            customCtaLabel,
            preview
          },
          lang
        );

  const linkPreviewOptions =
    built?.ok && built.payload?.telegram?.linkPreviewOptions
      ? built.payload.telegram.linkPreviewOptions
      : {
          is_disabled: Boolean(preview.mediaUrl),
          ...(targetUrl ? { url: targetUrl } : {}),
          prefer_small_media: false,
          show_above_text: true
        };

  return {
    lang,
    targetUrl,
    ctaKey,
    customCtaLabel,
    preview,
    mediaUrl: preview.mediaUrl,
    formattedText,
    quickButtons,
    linkPreviewOptions
  };
}

export async function publishCampaignToChannel(campaignInput, channelInput, options = {}) {
  const skipStatsSync = Boolean(options?.skipStatsSync);
  if (!BOT_TOKEN) return { ok: false, reason: "bot_not_configured" };

  const campaign = toPlainCampaign(campaignInput);
  const channel = toPlainChannel(channelInput);
  if (!campaign?.id || !channel?.id) {
    return { ok: false, reason: "invalid_entities" };
  }

  const statusLower = String(campaign.status || "").toLowerCase();
  if (statusLower !== "active") {
    return { ok: false, reason: "campaign_not_active" };
  }

  const hasAdmin = Boolean(channel.botHasAdmin ?? channel.botIsAdmin);
  if (!hasAdmin || channel.status !== "approved") {
    return { ok: false, reason: "channel_not_eligible" };
  }

  const remaining = Number(
    campaign.remainingBudgetUsd ??
      campaign.remainingBudget ??
      Number(campaign.budget || 0) - Number(campaign.spentAmount || 0)
  );
  if (remaining < Number(channel.cpmPrice || CONFIG.MIN_CPM_PRICE)) {
    return { ok: false, reason: "insufficient_budget" };
  }

  const logId = `${campaign.id}_${channel.id}`;
  const publisherId = String(channel.ownerId || channel.ownerTelegramId || "");
  const advertiserId = String(campaign.advertiserId || campaign.advertiserTelegramId || "");

  const lockOutcome = await withTransaction(async (client) => {
    const campRes = await query(
      `SELECT * FROM ${Tables.CAMPAIGNS} WHERE id = $1 FOR UPDATE`,
      [campaign.id],
      client
    );
    const logRes = await query(
      `SELECT * FROM ${Tables.POST_LOGS} WHERE id = $1 FOR UPDATE`,
      [logId],
      client
    );

    if (campRes.rows.length === 0) {
      return { acquired: false, reason: "campaign_not_found" };
    }

    const freshCamp = mapCampaignRow(campRes.rows[0]);
    if (String(freshCamp.status || "").toLowerCase() !== "active") {
      return { acquired: false, reason: "campaign_not_active" };
    }

    const freshRemaining = Number(
      freshCamp.remainingBudgetUsd ??
        freshCamp.remainingBudget ??
        Number(freshCamp.budget || 0) - Number(freshCamp.spentAmount || 0)
    );
    if (freshRemaining < Number(channel.cpmPrice || CONFIG.MIN_CPM_PRICE)) {
      return { acquired: false, reason: "insufficient_budget" };
    }

    const nowTs = Date.now();
    let prevViews = 0;
    let prevSettled = 0;
    let prevUnbilled = 0;
    let republish = false;
    let prevStatus = "paused";
    let prevMessageId = null;
    let prevExtra = {
      advertiserId,
      publisherId,
      cpmPrice: Number(channel.cpmPrice || CONFIG.MIN_CPM_PRICE),
      publishedAt: nowTs
    };

    if (logRes.rows.length > 0) {
      const rawLog = logRes.rows[0];
      const existingData = mapPostLogRow(rawLog);
      const existingStatus = String(existingData.status || "").toLowerCase();

      if (existingStatus === "published" && existingData.messageId) {
        return { acquired: false, reason: "already_published" };
      }

      if (
        existingStatus === "publishing" &&
        nowTs - Number(existingData.publishingStartedAt || 0) < 60000
      ) {
        return { acquired: false, reason: "publish_in_progress" };
      }

      prevExtra = parseJsonSafe(rawLog.extra, {});
      republish = true;
      prevStatus = existingData.status || "paused";
      prevMessageId = existingData.messageId || prevExtra.lastRemovedMessageId || null;
      prevViews = Math.max(
        0,
        Number(
          existingData.countedViews ??
            existingData.trackedViews ??
            rawLog.views ??
            existingData.previousRunViews ??
            0
        )
      );
      prevSettled = roundMoney(Number(existingData.settledAmount || rawLog.earned_usd || 0));
      prevUnbilled = Number(existingData.unbilledCostUsd || 0);
    }

    const lockExtra = {
      ...prevExtra,
      advertiserId,
      publisherId,
      cpmPrice: Number(channel.cpmPrice || CONFIG.MIN_CPM_PRICE),
      previousRunViews: prevViews,
      countedViews: prevViews,
      trackedViews: prevViews,
      lastPublishedMessageId: null,
      lastRemovedMessageId: prevMessageId,
      settledAmount: prevSettled,
      unbilledCostUsd: prevUnbilled,
      publishingStartedAt: nowTs,
      updatedAt: nowTs
    };

    await query(
      `INSERT INTO ${Tables.POST_LOGS} (
        id, campaign_id, channel_id, chat_id, message_id, views, earned_usd, status, extra, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, NULL, $5, $6, 'publishing', $7::jsonb, NOW(), NOW())
      ON CONFLICT (id) DO UPDATE SET
        status = 'publishing',
        extra = EXCLUDED.extra,
        updated_at = NOW()`,
      [logId, campaign.id, channel.id, String(channel.chatId), prevViews, prevSettled, JSON.stringify(lockExtra)],
      client
    );

    return {
      acquired: true,
      isRepublish: republish,
      prevStatus,
      preservedPreviousViews: prevViews,
      preservedSettledAmount: prevSettled,
      preservedUnbilledCostUsd: prevUnbilled,
      baseExtra: lockExtra
    };
  });

  if (!lockOutcome.acquired) {
    return { ok: false, reason: lockOutcome.reason };
  }

  const {
    isRepublish,
    prevStatus,
    preservedPreviousViews,
    preservedSettledAmount,
    preservedUnbilledCostUsd,
    baseExtra
  } = lockOutcome;

  const isQuick = isQuickAdCampaign(campaign);
  const quickCtx = isQuick ? resolveQuickAdContext(campaign) : null;

  const formattedText = isQuick
    ? quickCtx.formattedText
    : formatAdvertiserPost(campaign, publisherId);

  const quickButtons = isQuick ? quickCtx.quickButtons : null;

  const replyMarkup = isQuick
    ? quickButtons?.length
      ? { inline_keyboard: quickButtons }
      : undefined
    : campaign.buttonText
      ? {
          inline_keyboard: [
            [
              {
                text: campaign.buttonText,
                url: campaign.buttonUrl || buildReferralLink(publisherId)
              }
            ]
          ]
        }
      : undefined;

  const effectiveMediaUrl = isQuick ? quickCtx.mediaUrl : campaign.mediaUrl;
  const effectiveMediaType = isQuick
    ? campaign.mediaType === "video" && campaign.mediaUrl
      ? "video"
      : quickCtx.mediaUrl
        ? "photo"
        : null
    : campaign.mediaType;

  let sentMessage;
  try {
    if (effectiveMediaType === "photo" && effectiveMediaUrl) {
      const mediaInput = await buildTelegramMediaInput(effectiveMediaUrl, "photo");
      if (mediaInput.isBlob) {
        const formData = new FormData();
        formData.append("chat_id", String(channel.chatId));
        formData.append("photo", mediaInput.blob, mediaInput.fileName);
        formData.append("caption", formattedText);
        formData.append("parse_mode", "HTML");
        if (replyMarkup) {
          formData.append("reply_markup", JSON.stringify(replyMarkup));
        }
        sentMessage = await telegramApi("sendPhoto", formData);
      } else {
        sentMessage = await telegramApi("sendPhoto", {
          chat_id: channel.chatId,
          photo: mediaInput.value,
          caption: formattedText,
          parse_mode: "HTML",
          protect_content: false,
          ...(replyMarkup ? { reply_markup: replyMarkup } : {})
        });
      }
    } else if (effectiveMediaType === "video" && effectiveMediaUrl) {
      const mediaInput = await buildTelegramMediaInput(effectiveMediaUrl, "video");
      if (mediaInput.isBlob) {
        const formData = new FormData();
        formData.append("chat_id", String(channel.chatId));
        formData.append("video", mediaInput.blob, mediaInput.fileName);
        formData.append("caption", formattedText);
        formData.append("parse_mode", "HTML");
        if (replyMarkup) {
          formData.append("reply_markup", JSON.stringify(replyMarkup));
        }
        sentMessage = await telegramApi("sendVideo", formData);
      } else {
        sentMessage = await telegramApi("sendVideo", {
          chat_id: channel.chatId,
          video: mediaInput.value,
          caption: formattedText,
          parse_mode: "HTML",
          protect_content: false,
          ...(replyMarkup ? { reply_markup: replyMarkup } : {})
        });
      }
    } else {
      const linkPreviewOptions = isQuick
        ? quickCtx.linkPreviewOptions
        : {
            is_disabled: false,
            show_above_text: true
          };

      sentMessage = await telegramApi("sendMessage", {
        chat_id: channel.chatId,
        text: formattedText,
        parse_mode: "HTML",
        link_preview_options: linkPreviewOptions,
        protect_content: false,
        ...(replyMarkup ? { reply_markup: replyMarkup } : {})
      });
    }
  } catch (sendErr) {
    const revertExtra = {
      ...baseExtra,
      publishingStartedAt: null,
      updatedAt: Date.now()
    };
    await query(
      `UPDATE ${Tables.POST_LOGS} SET status = $2, extra = $3::jsonb, updated_at = NOW() WHERE id = $1`,
      [logId, prevStatus, JSON.stringify(revertExtra)]
    ).catch((err) => {
      console.warn(
        `[TG Ads publishCampaignToChannel revert warning] (${logId}):`,
        err?.message || err
      );
    });
    throw sendErr;
  }

  const nowTs = Date.now();
  const newMessageIdStr = String(sentMessage.message_id);
  const publishedExtra = {
    ...baseExtra,
    advertiserId,
    publisherId,
    cpmPrice: Number(channel.cpmPrice || CONFIG.MIN_CPM_PRICE),
    previousRunViews: preservedPreviousViews,
    countedViews: preservedPreviousViews,
    trackedViews: preservedPreviousViews,
    lastPublishedMessageId: newMessageIdStr,
    lastObservedMessageId: null,
    lastObservedRawViews: null,
    settledAmount: preservedSettledAmount,
    unbilledCostUsd: preservedUnbilledCostUsd,
    deletedFromChannel: false,
    publishingStartedAt: null,
    publishedAt: isRepublish ? nowTs : baseExtra.publishedAt || nowTs,
    republishedAt: isRepublish ? nowTs : baseExtra.republishedAt || null,
    lastCheckedAt: nowTs,
    lastViewSyncAt: nowTs,
    updatedAt: nowTs
  };

  let cancelledDuringPublish = false;
  let finalCampStatus = prevStatus || "paused";

  await withTransaction(async (client) => {
    const campCheckRes = await query(
      `SELECT status FROM ${Tables.CAMPAIGNS} WHERE id = $1 FOR UPDATE`,
      [campaign.id],
      client
    );
    const currentCampStatus = String(campCheckRes.rows[0]?.status || "").toLowerCase();

    if (currentCampStatus !== "active") {
      cancelledDuringPublish = true;
      finalCampStatus = currentCampStatus || prevStatus || "paused";
      await query(
        `UPDATE ${Tables.POST_LOGS}
         SET message_id = NULL,
             status = $2,
             extra = $3::jsonb,
             updated_at = NOW()
         WHERE id = $1`,
        [
          logId,
          finalCampStatus,
          JSON.stringify({
            ...publishedExtra,
            lastRemovedMessageId: newMessageIdStr,
            removedAt: nowTs,
            cancelledDuringPublish: true
          })
        ],
        client
      );
      return;
    }

    await query(
      `UPDATE ${Tables.POST_LOGS}
       SET message_id = $2,
           views = $3,
           earned_usd = $4,
           status = 'published',
           extra = $5::jsonb,
           updated_at = NOW()
       WHERE id = $1`,
      [
        logId,
        newMessageIdStr,
        preservedPreviousViews,
        preservedSettledAmount,
        JSON.stringify(publishedExtra)
      ],
      client
    );
  });

  if (cancelledDuringPublish && BOT_TOKEN && channel.chatId && sentMessage?.message_id) {
    await safeDeleteTelegramMessage(channel.chatId, sentMessage.message_id).catch(() => {});
  }

  if (!skipStatsSync) {
    await syncCampaignPublishedStats(campaign.id);
    await query(
      `UPDATE ${Tables.CAMPAIGNS} SET updated_at = $2 WHERE id = $1`,
      [campaign.id, nowTs]
    );
  }

  if (publisherId) {
    const notifyOptions = {
      skipTelegramChat: true,
      ...(isQuick
        ? {
            extraPayload: {
              adFormat: "quick_ad",
              campaignId: campaign.id,
              channelId: channel.id
            }
          }
        : {})
    };

    await sendSystemNotification(
      publisherId,
      isRepublish ? "إعادة نشر إعلان في قناتك عبر TG Ads" : "نشر إعلان جديد في قناتك عبر TG Ads",
      `تم نشر الحملة "${campaign.title}" في قناة ${channel.title} مع تفعيل تتبع المشاهدات.`,
      "campaign",
      notifyOptions
    ).catch((notifyErr) => {
      console.warn(
        `[TG Ads publishCampaignToChannel notification warning] (publisher=${publisherId}, campaign=${campaign.id}):`,
        notifyErr?.message || notifyErr
      );
    });
  }

  return { ok: true, messageId: sentMessage.message_id };
}

function normalizeChannelIdentifier(rawVal) {
  return String(rawVal || "")
    .trim()
    .replace(/^@/, "")
    .toLowerCase();
}

function matchesSpecificChannel(specificIds, ch) {
  if (!Array.isArray(specificIds) || specificIds.length === 0) return false;
  const candidateIdentifiers = new Set(
    [ch?.id, ch?.chatId, ch?.username]
      .map(normalizeChannelIdentifier)
      .filter(Boolean)
  );
  return specificIds.some((id) => candidateIdentifiers.has(normalizeChannelIdentifier(id)));
}

export async function dispatchCampaign(campaignInput) {
  let campaign = toPlainCampaign(campaignInput);
  if (campaign?.id && (!campaign.status || campaign.budgetUsd === undefined)) {
    const freshRes = await query(
      `SELECT * FROM ${Tables.CAMPAIGNS} WHERE id = $1 LIMIT 1`,
      [campaign.id]
    );
    if (freshRes.rows.length > 0) {
      campaign = mapCampaignRow(freshRes.rows[0]);
    }
  }

  if (!campaign?.id) {
    return { eligibleChannelsCount: 0, publishedChannelsCount: 0 };
  }

  const statusLower = String(campaign.status || "").toLowerCase();
  const budgetUsd = roundMoney(campaign.budgetUsd ?? 0);
  const spentUsd = roundMoney(campaign.spentUsd ?? 0);
  const remainingBudget = Number(
    campaign.remainingBudgetUsd ?? Math.max(0, budgetUsd - spentUsd)
  );

  if (statusLower !== "active" || (budgetUsd > 0 && remainingBudget <= 0)) {
    return { eligibleChannelsCount: 0, publishedChannelsCount: 0 };
  }

  const t = campaign.targeting || {};

  if (
    budgetUsd > 0 &&
    (!campaign.budgetRewardStatus || campaign.budgetRewardAmountUsd === undefined)
  ) {
    await initializeCampaignBudgetReward(campaign.id, budgetUsd).catch((err) => {
      console.error(
        `[TG Ads dispatchCampaign initializeCampaignBudgetReward Error] (${campaign.id}):`,
        err?.message || err
      );
    });
  }

  const specificIds = Array.isArray(t.specificChannelIds)
    ? t.specificChannelIds
    : Array.isArray(campaign.selectedChannelIds)
      ? campaign.selectedChannelIds
      : [];
  const hasOpenTargeting =
    Boolean(t.openTargeting || campaign.openTargeting) &&
    budgetUsd > CONFIG.OPEN_TARGETING_MIN_BUDGET;

  const minPrice = Number(t.minPrice ?? campaign.targetPriceMin ?? CONFIG.MIN_CPM_PRICE);
  const maxPrice = Number(t.maxPrice ?? campaign.targetPriceMax ?? CONFIG.MAX_CPM_PRICE);
  const langs = Array.isArray(t.languages)
    ? t.languages
    : campaign.targetLanguage && campaign.targetLanguage !== "ALL" && campaign.targetLanguage !== "all"
      ? [campaign.targetLanguage]
      : [];
  const cats = Array.isArray(t.categories)
    ? t.categories
    : campaign.targetCategory && campaign.targetCategory !== "ALL" && campaign.targetCategory !== "all"
      ? [campaign.targetCategory]
      : [];

  if (specificIds.length === 0 && !hasOpenTargeting && minPrice > maxPrice) {
    return { eligibleChannelsCount: 0, publishedChannelsCount: 0 };
  }

  const approvedRes = await query(
    `SELECT id, chat_id, username, title, status, bot_has_admin, bot_is_admin,
            cpm_price, language, category, owner_id, owner_telegram_id
     FROM ${Tables.CHANNELS}
     WHERE status = 'approved'
     LIMIT $1`,
    [DEFAULT_QUERY_LIMIT]
  );

  if (approvedRes.rows.length === 0) {
    return { eligibleChannelsCount: 0, publishedChannelsCount: 0 };
  }

  let eligibleChannelsCount = 0;
  let publishedChannelsCount = 0;

  for (const row of approvedRes.rows) {
    const ch = mapChannelRow(row);
    const hasAdmin = Boolean(ch.botHasAdmin ?? ch.botIsAdmin);
    if (!hasAdmin || ch.status !== "approved") continue;

    const chCpm = Number(ch.cpmPrice || CONFIG.MIN_CPM_PRICE);
    if (remainingBudget < chCpm) continue;

    const matchesSpecific = matchesSpecificChannel(specificIds, ch);
    const matchesOpen = hasOpenTargeting;

    const matchesCriteria =
      specificIds.length === 0 &&
      chCpm >= minPrice &&
      chCpm <= maxPrice &&
      (!langs.length || langs.includes(ch.language)) &&
      (!cats.length || cats.includes(ch.category));

    if (matchesSpecific || matchesOpen || matchesCriteria) {
      eligibleChannelsCount += 1;
      try {
        const publishResult = await publishCampaignToChannel(campaign, ch, {
          skipStatsSync: true
        });
        if (publishResult?.ok) {
          publishedChannelsCount += 1;
        }
      } catch (err) {
        console.error(
          `[TG Ads dispatchCampaign publish error] (campaign=${campaign.id}, channel=${ch.id}):`,
          err?.message || err
        );
      }
    }
  }

  if (publishedChannelsCount > 0) {
    await syncCampaignPublishedStats(campaign.id);
    await query(
      `UPDATE ${Tables.CAMPAIGNS} SET updated_at = $2 WHERE id = $1`,
      [campaign.id, Date.now()]
    );
  }

  return { eligibleChannelsCount, publishedChannelsCount };
}
