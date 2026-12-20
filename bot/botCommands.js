// bot/botCommands.js - TG Ads Telegram bot webhook, commands, and channel lifecycle handlers
import { CONFIG, createChannelSchema, mapChannelRow } from "../models.js";
import {
  BOT_TOKEN,
  BOT_USERNAME,
  VIEWS_CHECK_CHAT_ID,
  MEDIA_STORAGE_CHAT_ID,
  TG_RATE_LIMIT_CONFIG,
  sanitizeEnvId
} from "../config/envConfig.js";
import { query, Tables } from "../config/neonConfig.js";
import { telegramApi } from "./telegramBot.js";
import {
  sendSystemNotification,
  notifyChannelTitleChanged,
  notifyChannelSubscriberDrop,
  notifyChannelAdminAccessLost,
  notifyChannelArchiveBlocked,
  NOTIFICATION_TYPES
} from "./botNotifications.js";
import {
  buildOpenButtonMarkup,
  buildPlatformPromoText,
  normalizeReferralCode
} from "../services/referralService.js";
import { ensureUserDoc } from "../services/walletService.js";
import {
  publishPlatformFreePromo,
  resolveTelegramChatPhotoUrl
} from "../services/channelService.js";
import { triggerPassiveMonitoringIfDue } from "../jobs/releaseEarningsJob.js";

const VERIFIED_OR_REGISTERED_STATUSES = new Set([
  "approved",
  "pending_admin",
  "pending_review"
]);

const SUBSCRIBER_DROP_ALERT_RATIO = 0.65; // Alert when subscribers drop by more than 35%

const CHAT_META_CACHE_TTL_MS = Math.max(
  15000,
  Number(TG_RATE_LIMIT_CONFIG.cacheTtlMs || 30000)
);
const CHAT_META_CACHE_MAX = 1500;
const chatMetaCache = new Map();
const inFlightChatMemberUpdates = new Map();

function resolveCommandLanguage(userId, fallbackLang = "en") {
  const clean = String(fallbackLang || "").trim().toLowerCase();
  if (clean.startsWith("ar")) return "ar";
  if (clean.startsWith("en")) return "en";
  return userId ? "en" : "en";
}

function getCachedChatMeta(channelId) {
  const now = Date.now();
  const entry = chatMetaCache.get(channelId);
  if (!entry || entry.expiresAt <= now) {
    if (entry) chatMetaCache.delete(channelId);
    return null;
  }
  return entry.value;
}

function setCachedChatMeta(channelId, value) {
  const now = Date.now();
  for (const [k, v] of chatMetaCache.entries()) {
    if (v.expiresAt <= now) chatMetaCache.delete(k);
  }
  chatMetaCache.set(channelId, {
    value,
    expiresAt: now + CHAT_META_CACHE_TTL_MS
  });
  while (chatMetaCache.size > CHAT_META_CACHE_MAX) {
    const oldestKey = chatMetaCache.keys().next().value;
    if (!oldestKey) break;
    chatMetaCache.delete(oldestKey);
  }
}

async function sendChannelsSummaryCommand(chatId, userId, lang = "en") {
  const userRes = await query(
    `SELECT language_code FROM ${Tables.USERS} WHERE telegram_user_id = $1 LIMIT 1`,
    [String(userId)]
  );
  const resolvedLang = resolveCommandLanguage(
    userId,
    userRes.rows?.[0]?.language_code || lang
  );
  const isAr = resolvedLang === "ar";

  const res = await query(
    `SELECT id, title, username, subscribers, subscribers_delta_24h, status, is_bot_admin, bot_has_admin
     FROM ${Tables.CHANNELS}
     WHERE owner_id = $1 AND deleted_at IS NULL
     ORDER BY COALESCE(updated_at, 0) DESC
     LIMIT 10`,
    [String(userId)]
  );

  if (!res.rows || res.rows.length === 0) {
    await telegramApi("sendMessage", {
      chat_id: chatId,
      text: isAr
        ? "لا توجد قنوات نشطة مسجلة لحسابك في TG Ads حالياً."
        : "No active channels are registered under your TG Ads account yet.",
      parse_mode: "HTML"
    });
    return;
  }

  const lines = res.rows.map((r, idx) => {
    const isAdmin = Boolean(r.is_bot_admin ?? r.bot_has_admin);
    const delta = Number(r.subscribers_delta_24h || 0);
    const deltaText = delta > 0 ? `+${delta}` : String(delta);
    const adminBadge = isAr
      ? (isAdmin ? "أدمن ✅" : "بدون صلاحية ⚠️")
      : (isAdmin ? "Admin ✅" : "No Admin ⚠️");
    const unitLabel = isAr ? "مشترك" : "subscribers";
    return `${idx + 1}. <b>${r.title || r.username || r.id}</b> — ${Number(r.subscribers || 0)} ${unitLabel} (${deltaText}/24h) | ${adminBadge}`;
  });

  await telegramApi("sendMessage", {
    chat_id: chatId,
    text: isAr
      ? `📺 <b>قنواتك في TG Ads</b>\n\n${lines.join("\n")}`
      : `📺 <b>Your TG Ads Channels</b>\n\n${lines.join("\n")}`,
    parse_mode: "HTML"
  });
}

async function processBotMyChatMemberUpdate(update) {
  try {
    if (!BOT_TOKEN || !update || !update.chat) return;

    const chat = update.chat;
    const actor = update.from;
    const newStatus = update.new_chat_member?.status;

    if (chat.type !== "channel") return;

    const cleanChatId = sanitizeEnvId(chat.id);
    const systemChannelIds = new Set(
      [MEDIA_STORAGE_CHAT_ID, VIEWS_CHECK_CHAT_ID]
        .map((id) => sanitizeEnvId(id))
        .filter(Boolean)
    );
    const isSystemChannel = Boolean(cleanChatId && systemChannelIds.has(cleanChatId));

    const channelDocId = String(chat.id);
    const existingRes = await query(
      `SELECT * FROM ${Tables.CHANNELS} WHERE id = $1 OR chat_id = $1 LIMIT 1`,
      [channelDocId]
    );
    const prev = existingRes.rows[0] ? mapChannelRow(existingRes.rows[0]) : null;

    const isAdminNow = newStatus === "administrator" || newStatus === "creator";
    const canPostMessages =
      newStatus === "creator" || Boolean(update.new_chat_member?.can_post_messages);
    const hasAdmin = isAdminNow && canPostMessages;

    if (!chat.username) {
      if (isSystemChannel) return;
      if (isAdminNow && actor?.id) {
        const isAr = resolveCommandLanguage(actor.id, actor.language_code) === "ar";
        await sendSystemNotification(
          String(actor.id),
          isAr ? "تم رفض القناة الخاصة في TG Ads" : "Private Channel Rejected in TG Ads",
          isAr
            ? `يتم قبول القنوات العامة فقط التي تمتلك معرفاً عاماً (@username) في منصة TG Ads (@${BOT_USERNAME}). يرجى جعل القناة عامة ثم إعادة المحاولة.`
            : `Only public channels with a public @username are accepted in TG Ads (@${BOT_USERNAME}). Please make the channel public and try again.`,
          NOTIFICATION_TYPES.WARNING
        );
        await telegramApi("leaveChat", { chat_id: chat.id }).catch(() => {});
      }
      return;
    }

    if (prev) {
      const existingOwnerId = String(prev.ownerId || prev.ownerTelegramId || "").trim();
      const actorOwnerId = actor?.id ? String(actor.id).trim() : "";
      const prevStatus = String(prev.status || "").trim();
      const prevStillHasAdmin = Boolean(prev.isBotAdmin ?? prev.botHasAdmin ?? prev.botIsAdmin);
      const isAlreadyVerified = VERIFIED_OR_REGISTERED_STATUSES.has(prevStatus);

      if (isAlreadyVerified && prevStillHasAdmin && hasAdmin) {
        const notifyTargetId = actorOwnerId || existingOwnerId;
        if (notifyTargetId) {
          const isAr = resolveCommandLanguage(notifyTargetId, actor?.language_code) === "ar";
          await sendSystemNotification(
            notifyTargetId,
            isAr
              ? "القناة مسجلة ومُتحقق منها مسبقاً في TG Ads"
              : "Channel Already Verified in TG Ads",
            isAr
              ? `القناة "${prev.title || chat.title}" مسجلة ومُتحقق منها مسبقاً والبوت ما زال مسؤولاً فيها. لا يمكن إعادة تسجيلها أو تفعيلها مرة أخرى إلا بعد إزالة البوت من القناة أولاً.`
              : `Channel "${prev.title || chat.title}" is already registered and verified in TG Ads, and the bot is still an admin. Re-registration requires removing the bot first.`,
            NOTIFICATION_TYPES.WARNING
          );
        }
        return;
      }
    }

    let chatInfo = chat;
    let subscribersCount = prev ? Number(prev.subscribers || 0) : 0;
    const cachedMeta = getCachedChatMeta(channelDocId);

    if (cachedMeta) {
      chatInfo = cachedMeta.chatInfo || chat;
      subscribersCount = Number.isFinite(cachedMeta.subscribersCount)
        ? cachedMeta.subscribersCount
        : subscribersCount;
    } else {
      try {
        const [fetchedChat, fetchedCount] = await Promise.all([
          telegramApi("getChat", { chat_id: chat.id }),
          telegramApi("getChatMemberCount", { chat_id: chat.id })
        ]);
        chatInfo = fetchedChat || chat;
        const numericCount = Number(fetchedCount);
        if (Number.isFinite(numericCount)) {
          subscribersCount = numericCount;
        }
        setCachedChatMeta(channelDocId, {
          chatInfo,
          subscribersCount
        });
      } catch {}
    }

    const photoUrl = prev?.photoUrl
      ? prev.photoUrl
      : await resolveTelegramChatPhotoUrl(chatInfo, "");

    if (!prev) {
      if (!isAdminNow) return;

      const ownerId = actor?.id ? String(actor.id).trim() : "";
      if (ownerId) {
        await ensureUserDoc(ownerId, {
          telegram_user_id: ownerId,
          telegramId: ownerId,
          username: actor.username || "",
          firstName: actor.first_name || "",
          lastName: actor.last_name || "",
          languageCode: actor.language_code || "en"
        });
      }

      const newChannel = createChannelSchema({
        id: channelDocId,
        chatId: channelDocId,
        username: chat.username,
        title: chatInfo.title || chat.title,
        photoUrl,
        subscribers: subscribersCount,
        ownerId,
        ownerTelegramId: ownerId,
        cpmPrice: CONFIG.MIN_CPM_PRICE,
        language: "en",
        category: "other",
        botHasAdmin: hasAdmin,
        status: "awaiting_setup"
      });

      await query(
        `INSERT INTO ${Tables.CHANNELS} (
          id, chat_id, username, title, photo_url, subscribers,
          subscribers_prev_24h, subscribers_delta_24h, is_bot_admin, sync_status,
          owner_id, cpm_price, language, category, status, onboarding_step,
          bot_has_admin, permissions_verified, discovered_via_event,
          promo_post_sent, promo_message_id, total_views_delivered, total_earned,
          created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6,
          $7, $8, $9, $10,
          $11, $12, $13, $14, $15, $16,
          $17, $18, TRUE,
          FALSE, NULL, 0, 0,
          $19, $20
        )
        ON CONFLICT (id) DO UPDATE SET
          username = EXCLUDED.username,
          title = EXCLUDED.title,
          photo_url = EXCLUDED.photo_url,
          subscribers = EXCLUDED.subscribers,
          owner_id = COALESCE(NULLIF(${Tables.CHANNELS}.owner_id, ''), EXCLUDED.owner_id),
          bot_has_admin = EXCLUDED.bot_has_admin,
          is_bot_admin = EXCLUDED.is_bot_admin,
          permissions_verified = EXCLUDED.permissions_verified,
          updated_at = EXCLUDED.updated_at`,
        [
          channelDocId,
          channelDocId,
          newChannel.username,
          newChannel.title,
          newChannel.photoUrl,
          newChannel.subscribers,
          newChannel.subscribersPrev24h,
          newChannel.subscribersDelta24h,
          newChannel.isBotAdmin,
          newChannel.syncStatus,
          newChannel.ownerId,
          newChannel.cpmPrice,
          newChannel.language,
          newChannel.category,
          newChannel.status,
          newChannel.onboardingStep,
          newChannel.botHasAdmin,
          newChannel.permissionsVerified,
          newChannel.createdAt,
          newChannel.updatedAt
        ]
      );

      if (ownerId) {
        const isAr = resolveCommandLanguage(ownerId, actor?.language_code) === "ar";
        await sendSystemNotification(
          ownerId,
          isAr ? "تم التعرف على إضافتك لبوت TG Ads" : "TG Ads Bot Addition Detected",
          isAr
            ? `تم رصد إضافتك للبوت @${BOT_USERNAME} كمسؤول في القناة "${newChannel.title}". افتح قسم "قنواتي" في TG Ads لإكمال تحديد السعر (1$ - 3$) واللغة والتصنيف.`
            : `Detected @${BOT_USERNAME} as an admin in "${newChannel.title}". Open "My Channels" in TG Ads to set the CPM ($1-$3), language, and category.`,
          "channel_detected"
        );
      }
      return;
    }

    const existingOwnerId = String(prev.ownerId || prev.ownerTelegramId || "").trim();
    const actorOwnerId = actor?.id ? String(actor.id).trim() : "";
    const ownerId = existingOwnerId || actorOwnerId;
    const nowTs = Date.now();

    let nextStatus = prev.status;
    if (!hasAdmin) {
      if (prev.status !== "awaiting_setup" && prev.status !== "discovered" && prev.status !== "archived") {
        nextStatus = "permission_lost";
      }
    } else if (prev.status === "permission_lost" || prev.status === "bot_removed") {
      nextStatus =
        subscribersCount > CONFIG.AUTO_APPROVE_SUBSCRIBERS ? "approved" : "pending_admin";
    }

    const nextTitle = chatInfo.title || prev.title;
    const nextPhotoUrl = photoUrl || prev.photoUrl || "";
    const prevSubscribers = Number(prev.subscribers || 0);
    const delta24h = subscribersCount - Number(prev.subscribersPrev24h ?? prevSubscribers);

    await query(
      `UPDATE ${Tables.CHANNELS}
       SET owner_id = $2,
           title = $3,
           username = $4,
           photo_url = $5,
           subscribers = $6,
           subscribers_delta_24h = $7,
           bot_has_admin = $8,
           is_bot_admin = $8,
           permissions_verified = $8,
           sync_status = $9,
           status = $10,
           updated_at = $11
       WHERE id = $1`,
      [
        prev.id,
        ownerId,
        nextTitle,
        chat.username,
        nextPhotoUrl,
        subscribersCount,
        delta24h,
        hasAdmin,
        hasAdmin ? "ok" : "bot_removed",
        nextStatus,
        nowTs
      ]
    );

    if (
      ownerId &&
      prev.title &&
      nextTitle &&
      prev.title.trim() !== nextTitle.trim()
    ) {
      await notifyChannelTitleChanged(ownerId, {
        oldTitle: prev.title,
        newTitle: nextTitle,
        username: chat.username
      });
    }

    if (
      ownerId &&
      prevSubscribers >= 100 &&
      subscribersCount <= prevSubscribers * SUBSCRIBER_DROP_ALERT_RATIO
    ) {
      await notifyChannelSubscriberDrop(ownerId, {
        title: nextTitle,
        username: chat.username,
        previousSubscribers: prevSubscribers,
        currentSubscribers: subscribersCount,
        delta: subscribersCount - prevSubscribers
      });
    }

    if (!hasAdmin) {
      const wasAlreadyLost =
        prev.status === "permission_lost" || prev.status === "bot_removed";
      if (
        ownerId &&
        !wasAlreadyLost &&
        prev.status !== "awaiting_setup" &&
        prev.status !== "discovered" &&
        prev.status !== "archived"
      ) {
        await notifyChannelAdminAccessLost(ownerId, {
          title: nextTitle,
          username: chat.username
        });
      }
    } else if (
      (prev.status === "permission_lost" || prev.status === "bot_removed") &&
      nextStatus === "approved" &&
      !prev.promoPostSent
    ) {
      await publishPlatformFreePromo(prev.id, {
        ...prev,
        ownerId,
        title: nextTitle,
        username: chat.username,
        photoUrl: nextPhotoUrl,
        subscribers: subscribersCount,
        botHasAdmin: true,
        status: "approved"
      });
    }
  } catch (err) {
    console.error("[TG Ads handleBotMyChatMemberUpdate Error]:", err?.message || err);
  }
}

export async function handleBotMyChatMemberUpdate(update) {
  const channelKey = update?.chat?.id ? String(update.chat.id) : "";
  if (!channelKey) {
    return processBotMyChatMemberUpdate(update);
  }
  const existing = inFlightChatMemberUpdates.get(channelKey);
  if (existing) {
    return existing;
  }
  const task = processBotMyChatMemberUpdate(update).finally(() => {
    if (inFlightChatMemberUpdates.get(channelKey) === task) {
      inFlightChatMemberUpdates.delete(channelKey);
    }
  });
  inFlightChatMemberUpdates.set(channelKey, task);
  return task;
}

export async function setupWebhookHandler(req, res, next) {
  try {
    const forwardedProto = String(req.headers["x-forwarded-proto"] || "")
      .split(",")[0]
      .trim();
    const protocol = forwardedProto || req.protocol || "https";
    const host = String(req.headers["x-forwarded-host"] || req.get("host") || "").trim();

    if (!host) {
      return res.status(400).json({ error: "Unable to determine host for webhook URL" });
    }

    const webhookUrl = `${protocol}://${host}/api/bot/webhook`;
    const allowedUpdates = [
      "my_chat_member",
      "chat_member",
      "message",
      "inline_query",
      "callback_query"
    ];

    const setResult = await telegramApi("setWebhook", {
      url: webhookUrl,
      allowed_updates: allowedUpdates
    });
    const webhookInfo = await telegramApi("getWebhookInfo");

    return res.status(200).json({
      success: true,
      platform: "TG Ads",
      webhookUrl,
      allowedUpdates,
      setWebhook: setResult,
      webhookInfo
    });
  } catch (err) {
    return next(err);
  }
}

export async function telegramWebhookHandler(req, res, next) {
  try {
    const update = req.body || {};

    if (update.my_chat_member) {
      await handleBotMyChatMemberUpdate(update.my_chat_member);
    }

    if (update.inline_query && BOT_TOKEN && update.inline_query.from?.id) {
      const iq = update.inline_query;
      const rawQuery = String(iq.query || "").trim();
      const refCode = rawQuery.startsWith("ref_")
        ? normalizeReferralCode(rawQuery)
        : String(iq.from.id);
      const userLang = iq.from.language_code || "en";
      const isEnQuery = String(userLang).toLowerCase().startsWith("en");

      await telegramApi("answerInlineQuery", {
        inline_query_id: iq.id,
        cache_time: 15,
        is_personal: true,
        results: [
          {
            type: "article",
            id: `invite_${refCode}`,
            title: isEnQuery ? "Share TG Ads Invite" : "مشاركة دعوة TG Ads",
            description: isEnQuery
              ? "Send formatted invite with Open button"
              : "إرسال دعوة منسّقة مع زر Open",
            input_message_content: {
              message_text: buildPlatformPromoText(refCode, userLang),
              parse_mode: "HTML",
              disable_web_page_preview: false
            },
            reply_markup: buildOpenButtonMarkup(refCode)
          }
        ]
      }).catch(() => {});
    }

    if (update.message?.text && BOT_TOKEN && update.message.from?.id) {
      const msg = update.message;
      const text = msg.text.trim();
      const userId = String(msg.from.id);

      if (text.startsWith("/channels")) {
        await sendChannelsSummaryCommand(msg.chat.id, userId, msg.from.language_code);
      } else if (text.startsWith("/start") || text.startsWith("/help")) {
        const parts = text.split(/\s+/);
        let referrerId = null;
        if (parts[1] && parts[1].startsWith("ref_")) {
          const normalized = normalizeReferralCode(parts[1]);
          if (normalized && normalized !== userId) {
            referrerId = normalized;
          }
        }

        const existingUserRes = await query(
          `SELECT telegram_user_id, language_code FROM ${Tables.USERS} WHERE telegram_user_id = $1 LIMIT 1`,
          [userId]
        );
        const isNewUser = existingUserRes.rows.length === 0;

        await ensureUserDoc(userId, {
          telegram_user_id: userId,
          telegramId: userId,
          username: msg.from.username || "",
          firstName: msg.from.first_name || "User",
          lastName: msg.from.last_name || "",
          languageCode: msg.from.language_code || "en",
          ...(isNewUser && referrerId ? { referredBy: referrerId } : {})
        });

        if (isNewUser && referrerId) {
          const refRes = await query(
            `SELECT language_code FROM ${Tables.USERS} WHERE telegram_user_id = $1 LIMIT 1`,
            [referrerId]
          );
          if (refRes.rows.length > 0) {
            const refLang = resolveCommandLanguage(referrerId, refRes.rows[0]?.language_code);
            const isAr = refLang === "ar";
            await sendSystemNotification(
              referrerId,
              isAr ? "إحالة جديدة عبر رابطك في TG Ads" : "New Referral via Your TG Ads Link",
              isAr
                ? "انضم مستخدم جديد إلى منصة TG Ads عبر رابط الإحالة الخاص بك وستصلك عمولة 10% من أرباحه كناشر عند تحقيق المشاهدات."
                : "A new user joined TG Ads through your referral link. You will earn a 10% publisher commission as views are delivered.",
              NOTIFICATION_TYPES.REFERRAL
            );
          }
        }
      }
    }

    triggerPassiveMonitoringIfDue().catch(() => {});
    return res.status(200).json({ ok: true });
  } catch (err) {
    return next(err);
  }
}

export { notifyChannelArchiveBlocked };
