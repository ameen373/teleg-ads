import { CONFIG, createChannelSchema, mapChannelRow } from "../models.js";
import {
  BOT_TOKEN,
  BOT_USERNAME,
  VIEWS_CHECK_CHAT_ID,
  MEDIA_STORAGE_CHAT_ID,
  sanitizeEnvId
} from "../config/envConfig.js";
import { query, Tables } from "../config/neonConfig.js";
import { telegramApi } from "./telegramBot.js";
import { sendSystemNotification, notifyAdminIncident } from "./botNotifications.js";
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

function buildMiniAppMaintenanceMessage(languageCode = "ar") {
  const isEn = String(languageCode || "").toLowerCase().startsWith("en");
  if (isEn) {
    return (
      "🛠 <b>TG-Ads Mini App Under Maintenance</b>\n\n" +
      "The TG-Ads Mini App is currently undergoing maintenance and will be back online as soon as possible.\n" +
      "Thank you for your patience."
    );
  }
  return (
    "🛠 <b>التطبيق المصغر TG-Ads قيد الصيانة</b>\n\n" +
    "التطبيق المصغر قيد الصيانة حالياً وسيعود للعمل في أقرب وقت ممكن.\n" +
    "نشكركم على تفهمكم وصبركم."
  );
}

async function checkMiniAppMaintenanceState() {
  const envFlag = String(
    process.env.MAINTENANCE_MODE ??
      process.env.APP_MAINTENANCE_MODE ??
      process.env.TG_ADS_MAINTENANCE ??
      ""
  )
    .trim()
    .toLowerCase();

  if (envFlag === "1" || envFlag === "true" || envFlag === "on" || envFlag === "enabled") {
    return { maintenance: true, source: "env" };
  }

  try {
    const res = await query(
      `SELECT value, payload FROM ${Tables.SYSTEM_SETTINGS}
       WHERE key IN ('maintenance_mode', 'maintenance', 'app_maintenance')
       LIMIT 1`
    );
    const row = res?.rows?.[0];
    if (row) {
      const rawVal = String(row.value ?? "").trim().toLowerCase();
      const payloadEnabled =
        row.payload && typeof row.payload === "object"
          ? Boolean(row.payload.enabled ?? row.payload.maintenance)
          : false;
      if (rawVal === "1" || rawVal === "true" || rawVal === "on" || payloadEnabled) {
        return {
          maintenance: true,
          source: "db",
          message:
            row.payload && typeof row.payload === "object" && row.payload.message
              ? String(row.payload.message).trim()
              : ""
        };
      }
    }
  } catch {
    // تجاهل في حال عدم وجود جدول الإعدادات أو عدم الحاجة إليه
  }

  return { maintenance: false };
}

async function sendMaintenanceReply(chatId, languageCode = "ar", customMessage = "") {
  if (!BOT_TOKEN || !chatId) return;
  const text = customMessage
    ? `🛠 <b>TG-Ads</b>\n\n${customMessage}`
    : buildMiniAppMaintenanceMessage(languageCode);

  await telegramApi("sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true
  }).catch(() => {});
}

export async function handleBotMyChatMemberUpdate(update) {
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
        await sendSystemNotification(
          String(actor.id),
          "تم رفض القناة الخاصة في TG-Ads",
          `يتم قبول القنوات العامة فقط التي تمتلك معرفاً عاماً (@username) في منصة TG-Ads (@${BOT_USERNAME}). يرجى جعل القناة عامة ثم إعادة المحاولة.`,
          "warning"
        );
        await telegramApi("leaveChat", { chat_id: chat.id }).catch(() => {});
      }
      return;
    }

    if (prev) {
      const existingOwnerId = String(prev.ownerId || prev.ownerTelegramId || "").trim();
      const actorOwnerId = actor?.id ? String(actor.id).trim() : "";
      const prevStatus = String(prev.status || "").trim();
      const prevStillHasAdmin = Boolean(prev.botHasAdmin ?? prev.botIsAdmin);
      const isAlreadyVerified = VERIFIED_OR_REGISTERED_STATUSES.has(prevStatus);

      if (isAlreadyVerified && prevStillHasAdmin && hasAdmin) {
        const notifyTargetId = actorOwnerId || existingOwnerId;
        if (notifyTargetId) {
          await sendSystemNotification(
            notifyTargetId,
            "القناة مسجلة ومُتحقق منها مسبقاً في TG-Ads",
            `القناة "${prev.title || chat.title}" مسجلة ومُتحقق منها مسبقاً وال بوت ما زال مسؤولاً فيها. لا يمكن إعادة تسجيلها أو تفعيلها مرة أخرى إلا بعد إزالة البوت من القناة أولاً.`,
            "warning"
          );
        }
        return;
      }
    }

    let chatInfo = chat;
    let subscribersCount = prev ? Number(prev.subscribers || 0) : 0;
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
    } catch {}

    const photoUrl = await resolveTelegramChatPhotoUrl(
      chatInfo,
      prev ? prev.photoUrl || "" : ""
    );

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
        language: "ar",
        category: "other",
        botHasAdmin: hasAdmin,
        status: "awaiting_setup"
      });

      await query(
        `INSERT INTO ${Tables.CHANNELS} (
          id, chat_id, username, title, photo_url, subscribers, owner_id,
          cpm_price, language, category, status, onboarding_step,
          bot_has_admin, permissions_verified, discovered_via_event,
          promo_post_sent, promo_message_id, total_views_delivered, total_earned,
          created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7,
          $8, $9, $10, $11, $12,
          $13, $14, TRUE,
          FALSE, NULL, 0, 0,
          $15, $16
        )
        ON CONFLICT (id) DO UPDATE SET
          username = EXCLUDED.username,
          title = EXCLUDED.title,
          photo_url = EXCLUDED.photo_url,
          subscribers = EXCLUDED.subscribers,
          owner_id = COALESCE(NULLIF(${Tables.CHANNELS}.owner_id, ''), EXCLUDED.owner_id),
          bot_has_admin = EXCLUDED.bot_has_admin,
          permissions_verified = EXCLUDED.permissions_verified,
          updated_at = EXCLUDED.updated_at`,
        [
          channelDocId,
          channelDocId,
          newChannel.username,
          newChannel.title,
          newChannel.photoUrl,
          newChannel.subscribers,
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
        await sendSystemNotification(
          ownerId,
          "تم التعرف على إضافتك لبوت TG-Ads",
          `تم رصد إضافتك للبوت @${BOT_USERNAME} كمسؤول في القناة "${newChannel.title}". افتح قسم "قنواتي" في TG-Ads لإكمال تحديد السعر (1$ - 3$) واللغة والتصنيف.`,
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
      if (prev.status !== "awaiting_setup" && prev.status !== "discovered") {
        nextStatus = "permission_lost";
      }
    } else if (prev.status === "permission_lost") {
      nextStatus =
        subscribersCount > CONFIG.AUTO_APPROVE_SUBSCRIBERS ? "approved" : "pending_admin";
    }

    const nextTitle = chatInfo.title || prev.title;
    const nextPhotoUrl = photoUrl || prev.photoUrl || "";

    await query(
      `UPDATE ${Tables.CHANNELS}
       SET owner_id = $2,
           title = $3,
           username = $4,
           photo_url = $5,
           subscribers = $6,
           bot_has_admin = $7,
           permissions_verified = $7,
           status = $8,
           updated_at = $9
       WHERE id = $1`,
      [
        prev.id,
        ownerId,
        nextTitle,
        chat.username,
        nextPhotoUrl,
        subscribersCount,
        hasAdmin,
        nextStatus,
        nowTs
      ]
    );

    if (!hasAdmin) {
      const wasAlreadyLost = prev.status === "permission_lost";
      if (
        ownerId &&
        !wasAlreadyLost &&
        prev.status !== "awaiting_setup" &&
        prev.status !== "discovered"
      ) {
        await sendSystemNotification(
          ownerId,
          "تنبيه صلاحيات البوت في TG-Ads",
          `فقد البوت صلاحية النشر أو الإشراف في القناة "${nextTitle}". يرجى إعادة منح الصلاحيات لاستمرار استقبال الإعلانات.`,
          "permission_warning"
        );
      }
    } else if (
      prev.status === "permission_lost" &&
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
    console.error("[handleBotMyChatMemberUpdate Error]:", err?.message || err);
  }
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
      platform: "TG-Ads",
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
    const maintenanceState = await checkMiniAppMaintenanceState();

    if (maintenanceState?.maintenance) {
      await notifyAdminIncident({
        incidentKey: "mini_app_maintenance_mode",
        source: "bot/botCommands.js",
        enabled: true,
        message:
          "التطبيق المصغر TG-Ads في وضع الصيانة حالياً وتم إشعار المستخدمين برسالة العودة القريبة."
      });

      if (update.inline_query && BOT_TOKEN && update.inline_query.id) {
        const iq = update.inline_query;
        const isEnQuery = String(iq.from?.language_code || "").toLowerCase().startsWith("en");
        await telegramApi("answerInlineQuery", {
          inline_query_id: iq.id,
          cache_time: 5,
          is_personal: true,
          results: [
            {
              type: "article",
              id: "maintenance_notice",
              title: isEnQuery ? "Mini App Under Maintenance" : "التطبيق المصغر قيد الصيانة",
              description: isEnQuery
                ? "Under maintenance; will return as soon as possible"
                : "قيد الصيانة وسيعود للعمل في أقرب وقت ممكن",
              input_message_content: {
                message_text: buildMiniAppMaintenanceMessage(iq.from?.language_code),
                parse_mode: "HTML",
                disable_web_page_preview: true
              }
            }
          ]
        }).catch(() => {});
      }

      if (update.message?.chat?.id) {
        await sendMaintenanceReply(
          update.message.chat.id,
          update.message.from?.language_code,
          maintenanceState.message
        );
      } else if (update.callback_query?.message?.chat?.id) {
        await sendMaintenanceReply(
          update.callback_query.message.chat.id,
          update.callback_query.from?.language_code,
          maintenanceState.message
        );
        if (update.callback_query.id) {
          const isEnCb = String(update.callback_query.from?.language_code || "")
            .toLowerCase()
            .startsWith("en");
          await telegramApi("answerCallbackQuery", {
            callback_query_id: update.callback_query.id,
            text: isEnCb
              ? "The Mini App is under maintenance and will return as soon as possible."
              : "التطبيق المصغر قيد الصيانة وسيعود للعمل في أقرب وقت ممكن.",
            show_alert: true
          }).catch(() => {});
        }
      }

      return res.status(200).json({ ok: true, maintenance: true });
    }

    if (update.my_chat_member) {
      await handleBotMyChatMemberUpdate(update.my_chat_member);
    }

    if (update.inline_query && BOT_TOKEN && update.inline_query.from?.id) {
      const iq = update.inline_query;
      const rawQuery = String(iq.query || "").trim();
      const refCode = rawQuery.startsWith("ref_")
        ? normalizeReferralCode(rawQuery)
        : String(iq.from.id);
      const userLang = iq.from.language_code || "ar";
      const isEnQuery = String(userLang).toLowerCase().startsWith("en");

      await telegramApi("answerInlineQuery", {
        inline_query_id: iq.id,
        cache_time: 5,
        is_personal: true,
        results: [
          {
            type: "article",
            id: `invite_${refCode}`,
            title: isEnQuery ? "Share TG-Ads Invite" : "مشاركة دعوة TG-Ads",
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

      if (text.startsWith("/start") || text.startsWith("/help")) {
        const parts = text.split(/\s+/);
        let referrerId = null;
        if (parts[1] && parts[1].startsWith("ref_")) {
          const normalized = normalizeReferralCode(parts[1]);
          if (normalized && normalized !== userId) {
            referrerId = normalized;
          }
        }

        const existingUserRes = await query(
          `SELECT telegram_user_id FROM ${Tables.USERS} WHERE telegram_user_id = $1 LIMIT 1`,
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
          const refExistsRes = await query(
            `SELECT 1 FROM ${Tables.USERS} WHERE telegram_user_id = $1 LIMIT 1`,
            [referrerId]
          );
          if (refExistsRes.rows.length > 0) {
            await sendSystemNotification(
              referrerId,
              "إحالة جديدة عبر رابطك في TG-Ads",
              "انضم مستخدم جديد إلى منصة TG-Ads عبر رابط الإحالة الخاص بك وستصلك عمولة 10% من أرباحه كناشر عند تحقيق المشاهدات.",
              "referral"
            );
          }
        }
      }
    }

    await triggerPassiveMonitoringIfDue();
    return res.status(200).json({ ok: true });
  } catch (err) {
    await notifyAdminIncident({
      incidentKey: `webhook_error:${err?.code || err?.name || "runtime"}`,
      source: "bot/botCommands.js:telegramWebhookHandler",
      message: `تم رصد عطل أثناء معالجة تحديث البوت: ${err?.message || String(err)}`
    });
    return next(err);
  }
}
