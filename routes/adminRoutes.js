// routes/adminRoutes.js
import crypto from "crypto";
import express from "express";
import {
  TRANSACTION_TYPES,
  TRANSACTION_STATUS,
  SUPPORT_TICKET_STATUS,
  WITHDRAWAL_STEPS,
  createSupportTicketSchema,
  mapSupportTicketRow,
  mapCampaignRow,
  mapChannelRow,
  mapDepositRow,
  mapWithdrawalRow,
  mapUserRow,
  mapTransactionRow,
  logSecurityEvent
} from "../models.js";
import { BOT_TOKEN, BOT_USERNAME, config } from "../config/envConfig.js";
import { query, withTransaction, Tables } from "../config/neonConfig.js";
import {
  telegramAuthMiddleware,
  ownerOnlyMiddleware,
  roundMoney
} from "../middlewares/authMiddleware.js";
import { telegramApi } from "../bot/telegramBot.js";
import { sendSystemNotification } from "../bot/botNotifications.js";
import { approveChannel, publishPlatformFreePromo } from "../services/channelService.js";
import {
  generateId,
  sortByCreatedAtDesc
} from "../services/walletService.js";
import {
  getMaintenanceState,
  setManualMaintenance,
  clearAutoMaintenance
} from "../services/maintenanceService.js";
import {
  setLastSyncTimestamp,
  runFullMonitoringCycle,
  triggerPassiveMonitoringIfDue
} from "../jobs/releaseEarningsJob.js";

const router = express.Router();

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

function timingSafeEqualString(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (!a || !b) return false;
  const key = crypto.createHash("sha256").update("tg-ads-admin-key-compare").digest();
  const digestA = crypto.createHmac("sha256", key).update(a).digest();
  const digestB = crypto.createHmac("sha256", key).update(b).digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

const adminKeyOrTelegramAuth = asyncHandler(async (req, res, next) => {
  const configuredKey = config?.adminApiKey;
  const providedKey = String(req.header("x-admin-key") || "").trim();

  if (
    configuredKey &&
    typeof configuredKey === "string" &&
    providedKey &&
    timingSafeEqualString(providedKey, configuredKey.trim())
  ) {
    req.isAdmin = true;
    req.isOwner = true;
    req.userRole = "admin";
    req.authViaAdminKey = true;
    if (!req.uid) {
      req.uid = "admin_api_key";
    }
    return next();
  }

  return telegramAuthMiddleware(req, res, (err) => {
    if (err) return next(err);
    return ownerOnlyMiddleware(req, res, next);
  });
});

async function notifyUserSafe(userId, title, message, type) {
  if (!userId) return;
  try {
    await sendSystemNotification(userId, title, message, type);
  } catch (err) {
    console.warn(
      `[TG Ads admin notification warning] (user=${userId}, type=${type}):`,
      err?.message || err
    );
  }
}

async function queryPlatformEarningsSummary() {
  const holdsRes = await query(
    `SELECT
       COALESCE(SUM(gross_amount_usd), 0)::numeric AS total_gross,
       COALESCE(SUM(COALESCE(platform_fee_usd, commission_paid_usd, 0)), 0)::numeric AS total_fee,
       COALESCE(SUM(net_amount_usd), 0)::numeric AS total_net
     FROM ${Tables.EARNING_HOLDS}`
  );
  const row = holdsRes.rows?.[0] || {};
  return {
    totalGrossEarnings: roundMoney(Number(row.total_gross || 0)),
    totalPlatformFee: roundMoney(Number(row.total_fee || 0)),
    totalNetEarnings: roundMoney(Number(row.total_net || 0))
  };
}

router.get(
  "/admin/maintenance",
  adminKeyOrTelegramAuth,
  asyncHandler(async (_req, res) => {
    const maintenance = await getMaintenanceState();
    return res.json({
      success: true,
      maintenance
    });
  })
);

router.post(
  "/admin/maintenance",
  adminKeyOrTelegramAuth,
  asyncHandler(async (req, res) => {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const action = String(body.action || "").trim().toLowerCase();
    const clearAuto = Boolean(body.clearAuto) || action === "clear_auto";
    const hasManualFlag = typeof body.enabled === "boolean" || typeof body.manualEnabled === "boolean";
    const manualEnabled =
      typeof body.enabled === "boolean"
        ? body.enabled
        : typeof body.manualEnabled === "boolean"
          ? body.manualEnabled
          : undefined;
    const reason =
      typeof body.reason === "string"
        ? body.reason.trim().slice(0, 300)
        : undefined;

    if (!clearAuto && !hasManualFlag) {
      return res.status(400).json({
        error: "يجب تحديد enabled (boolean) أو clearAuto (true)"
      });
    }

    const actorId = req.uid || (req.authViaAdminKey ? "admin_api_key" : null);

    let maintenance;
    if (clearAuto && !hasManualFlag) {
      maintenance = await clearAutoMaintenance({
        actorId,
        reason
      });
    } else if (clearAuto && hasManualFlag) {
      await clearAutoMaintenance({
        actorId,
        reason
      });
      maintenance = await setManualMaintenance(manualEnabled, {
        actorId,
        reason
      });
    } else {
      maintenance = await setManualMaintenance(manualEnabled, {
        actorId,
        reason
      });
    }

    await logSecurityEvent("ADMIN_MAINTENANCE_UPDATED", {
      adminId: actorId,
      authViaAdminKey: Boolean(req.authViaAdminKey),
      action: clearAuto && !hasManualFlag ? "clear_auto" : "set_manual",
      manualEnabled: hasManualFlag ? manualEnabled : undefined,
      clearAuto,
      ip: req.ip,
      path: req.path
    });

    return res.json({
      success: true,
      maintenance
    });
  })
);

router.get(
  "/admin/support",
  adminKeyOrTelegramAuth,
  asyncHandler(async (_req, res) => {
    const tRes = await query(`SELECT * FROM ${Tables.TICKETS}`);
    const tickets = sortByCreatedAtDesc(
      tRes.rows.map((r) => mapSupportTicketRow(r))
    );
    return res.json({ tickets });
  })
);

router.post(
  "/admin/support/:ticketId/reply",
  adminKeyOrTelegramAuth,
  asyncHandler(async (req, res) => {
    const ticketId = String(req.params.ticketId || "").trim();
    const replyText = String(req.body?.reply ?? req.body?.message ?? "")
      .trim()
      .slice(0, 2000);

    if (!ticketId) {
      return res.status(400).json({ error: "ticketId is required" });
    }
    if (!replyText) {
      return res.status(400).json({ error: "Reply message is required" });
    }

    const tRes = await query(
      `SELECT * FROM ${Tables.TICKETS} WHERE id = $1 LIMIT 1`,
      [ticketId]
    );
    if (tRes.rows.length === 0) {
      return res.status(404).json({ error: "Support ticket not found" });
    }

    const existing = mapSupportTicketRow(tRes.rows[0]);
    const nowIso = new Date().toISOString();
    const actorId = req.uid || "admin_api_key";
    const adminName =
      [req.tgUser?.first_name, req.tgUser?.last_name].filter(Boolean).join(" ").trim() ||
      req.tgUser?.username ||
      "إدارة TG Ads";

    const newReply = {
      id: generateId("rep"),
      sender: "admin",
      senderId: actorId,
      senderName: adminName,
      message: replyText,
      createdAt: nowIso
    };

    const updatedTicket = createSupportTicketSchema({
      ...existing,
      id: ticketId,
      status: SUPPORT_TICKET_STATUS.REPLIED,
      adminReply: replyText,
      replies: [...existing.replies, newReply],
      createdAt: existing.createdAt,
      updatedAt: nowIso
    });

    await query(
      `UPDATE ${Tables.TICKETS}
       SET status = $2,
           admin_reply = $3,
           replies = $4::jsonb,
           updated_at = $5::timestamptz
       WHERE id = $1`,
      [
        ticketId,
        updatedTicket.status,
        updatedTicket.adminReply,
        JSON.stringify(updatedTicket.replies || []),
        nowIso
      ]
    );

    await logSecurityEvent("ADMIN_SUPPORT_TICKET_REPLIED", {
      adminId: actorId,
      ticketId,
      targetUserId: updatedTicket.userId,
      ip: req.ip,
      path: req.path
    });

    await notifyUserSafe(
      updatedTicket.userId,
      "رد فريق دعم TG Ads",
      `تم الرد على رسالتك:\n"${replyText}"`,
      "support_reply"
    );

    return res.json({
      success: true,
      ticket: updatedTicket
    });
  })
);

router.get(
  "/admin/stats",
  adminKeyOrTelegramAuth,
  asyncHandler(async (_req, res) => {
    await triggerPassiveMonitoringIfDue({ includeChannelPermissions: true });
    const [usersCountRes, channelsCountRes, allCampRes, platformEarnings] = await Promise.all([
      query(`SELECT COUNT(*)::bigint AS count FROM ${Tables.USERS}`),
      query(`SELECT COUNT(*)::bigint AS count FROM ${Tables.CHANNELS}`),
      query(`SELECT * FROM ${Tables.CAMPAIGNS}`),
      queryPlatformEarningsSummary().catch(() => ({
        totalGrossEarnings: 0,
        totalPlatformFee: 0,
        totalNetEarnings: 0
      }))
    ]);

    let activeCampaigns = 0;
    let totalVolume = 0;

    for (const row of allCampRes.rows) {
      const c = mapCampaignRow(row);
      const statusLower = String(c.status || "").toLowerCase();
      if (statusLower === "active") {
        activeCampaigns += 1;
      }
      if (statusLower === "draft") continue;

      const spentValue = Number(c.spentUsd ?? 0);
      if (Number.isFinite(spentValue) && spentValue > 0) {
        totalVolume += spentValue;
      }
    }

    totalVolume = roundMoney(totalVolume);

    res.json({
      totalUsers: Number(usersCountRes.rows[0]?.count || 0),
      totalChannels: Number(channelsCountRes.rows[0]?.count || 0),
      activeCampaigns,
      totalVolume,
      totalGrossEarnings: platformEarnings.totalGrossEarnings,
      totalPlatformFee: platformEarnings.totalPlatformFee,
      totalNetEarnings: platformEarnings.totalNetEarnings,
      platformRevenue: {
        grossAmount: platformEarnings.totalGrossEarnings,
        platformFee: platformEarnings.totalPlatformFee,
        netAmount: platformEarnings.totalNetEarnings
      }
    });
  })
);

router.post(
  "/admin/sync",
  adminKeyOrTelegramAuth,
  asyncHandler(async (req, res) => {
    const syncTs = Date.now();
    setLastSyncTimestamp(syncTs);
    await query(
      `INSERT INTO ${Tables.SYSTEM_STATE} (id, payload, updated_at)
       VALUES ('monitoring_lock', $1::jsonb, NOW())
       ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()`,
      [JSON.stringify({ lastRunAt: syncTs })]
    );
    const result = await runFullMonitoringCycle();
    const actorId = req.uid || "admin_api_key";

    await logSecurityEvent("ADMIN_MANUAL_SYNC", {
      adminId: actorId,
      syncedLogs: result.syncedLogs,
      ip: req.ip,
      path: req.path
    });

    res.json({
      success: true,
      syncedLogs: result.syncedLogs,
      timestamp: Date.now()
    });
  })
);

router.get(
  "/admin/channels/pending",
  adminKeyOrTelegramAuth,
  asyncHandler(async (_req, res) => {
    const pendRes = await query(
      `SELECT * FROM ${Tables.CHANNELS} WHERE status IN ('pending_admin', 'pending_review')`
    );
    const channels = pendRes.rows.map((r) => mapChannelRow(r));
    res.json({ channels });
  })
);

router.post(
  "/admin/channels/:id/decision",
  adminKeyOrTelegramAuth,
  asyncHandler(async (req, res) => {
    const channelId = String(req.params.id || "").trim();
    if (!channelId) {
      return res.status(400).json({ error: "معرف القناة مطلوب" });
    }

    const decision = req.body?.decision === "approve" ? "approved" : "rejected";
    const chRes = await query(
      `SELECT * FROM ${Tables.CHANNELS} WHERE id = $1 LIMIT 1`,
      [channelId]
    );
    if (chRes.rows.length === 0) {
      return res.status(404).json({ error: "القناة غير موجودة" });
    }

    const data = mapChannelRow(chRes.rows[0]);
    const ownerId = data.ownerId || data.ownerTelegramId;
    const actorId = req.uid || "admin_api_key";

    await logSecurityEvent("ADMIN_CHANNEL_DECISION", {
      adminId: actorId,
      channelId: data.id,
      ownerId,
      decision,
      ip: req.ip,
      path: req.path
    });

    if (decision === "approved") {
      await approveChannel(data.id, {
        ...data,
        language: data.language || data.lang || "en",
        status: "approved"
      });
    } else {
      await query(
        `UPDATE ${Tables.CHANNELS} SET status = $2, updated_at = $3 WHERE id = $1`,
        [data.id, decision, Date.now()]
      );
      await notifyUserSafe(
        ownerId,
        "تم رفض القناة في TG Ads",
        `نعتذر، تم رفض طلب قناة "${data.title}" من قِبل إدارة TG Ads.`,
        "channel_rejected"
      );
    }

    res.json({ ok: true, status: decision });
  })
);

router.get(
  "/admin/health",
  adminKeyOrTelegramAuth,
  asyncHandler(async (_req, res) => {
    let botOnline = false;
    let botUsername = BOT_USERNAME;
    if (BOT_TOKEN) {
      try {
        const me = await telegramApi("getMe");
        botOnline = Boolean(me?.id);
        botUsername = me?.username || botUsername;
      } catch {
        botOnline = false;
      }
    }

    return res.status(200).json({
      ok: true,
      serverOnline: true,
      botOnline,
      botUsername,
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: Date.now()
    });
  })
);

router.post(
  "/admin/backup",
  adminKeyOrTelegramAuth,
  asyncHandler(async (req, res) => {
    const [chCount, campCount, usersCount] = await Promise.all([
      query(`SELECT COUNT(*)::bigint AS count FROM ${Tables.CHANNELS}`),
      query(`SELECT COUNT(*)::bigint AS count FROM ${Tables.CAMPAIGNS}`),
      query(`SELECT COUNT(*)::bigint AS count FROM ${Tables.USERS}`)
    ]);

    const actorId = req.uid || "admin_api_key";
    const backupId = generateId("bkp");
    const record = {
      id: backupId,
      platform: "TG Ads",
      createdBy: actorId,
      counts: {
        channels: Number(chCount.rows[0]?.count || 0),
        campaigns: Number(campCount.rows[0]?.count || 0),
        users: Number(usersCount.rows[0]?.count || 0)
      },
      createdAt: Date.now()
    };

    await query(
      `INSERT INTO ${Tables.BACKUPS} (id, created_by, payload, created_at)
       VALUES ($1, $2, $3::jsonb, NOW())`,
      [backupId, actorId, JSON.stringify(record)]
    );

    await logSecurityEvent("ADMIN_BACKUP_CREATED", {
      adminId: actorId,
      backupId,
      ip: req.ip,
      path: req.path
    });

    res.json({ backup: record });
  })
);

router.post(
  "/admin/broadcast",
  adminKeyOrTelegramAuth,
  asyncHandler(async (req, res) => {
    const rawMessage = String(req.body?.message ?? "").trim();
    if (!rawMessage) {
      return res.status(400).json({ error: "Broadcast message required" });
    }
    if (!BOT_TOKEN) {
      return res.status(503).json({ error: "BOT_TOKEN غير مضبوط على الخادم" });
    }

    const usersRes = await query(
      `SELECT telegram_user_id FROM ${Tables.USERS} WHERE telegram_user_id IS NOT NULL`
    );

    const recipientIds = [
      ...new Set(
        usersRes.rows
          .map((r) => String(r.telegram_user_id || "").trim())
          .filter(Boolean)
      )
    ];

    let sentCount = 0;
    let failedCount = 0;

    for (const chatId of recipientIds) {
      try {
        await telegramApi("sendMessage", {
          chat_id: chatId,
          text: rawMessage,
          disable_web_page_preview: true
        });
        sentCount += 1;
      } catch (err) {
        failedCount += 1;
        console.warn(
          `[TG Ads broadcast sendMessage failed] (user=${chatId}):`,
          err?.message || err
        );
      }
    }

    const actorId = req.uid || "admin_api_key";

    await logSecurityEvent("ADMIN_BROADCAST_SENT", {
      adminId: actorId,
      ip: req.ip,
      path: req.path,
      preview: rawMessage.slice(0, 80),
      totalRecipients: recipientIds.length,
      sentCount,
      failedCount
    });

    res.json({
      success: true,
      totalRecipients: recipientIds.length,
      sentCount,
      failedCount
    });
  })
);

router.get(
  "/admin/overview",
  adminKeyOrTelegramAuth,
  asyncHandler(async (_req, res) => {
    const [depRes, wdRes, platformEarnings] = await Promise.all([
      query(`SELECT * FROM ${Tables.DEPOSITS} ORDER BY created_at DESC LIMIT 50`),
      query(`SELECT * FROM ${Tables.WITHDRAWALS} ORDER BY created_at DESC LIMIT 50`),
      queryPlatformEarningsSummary().catch(() => ({
        totalGrossEarnings: 0,
        totalPlatformFee: 0,
        totalNetEarnings: 0
      }))
    ]);

    const deposits = sortByCreatedAtDesc(depRes.rows.map((r) => mapDepositRow(r))).slice(0, 50);
    const withdrawals = sortByCreatedAtDesc(
      wdRes.rows.map((r) => mapWithdrawalRow(r))
    ).slice(0, 50);

    return res.json({
      deposits,
      withdrawals,
      platformRevenue: {
        grossAmount: platformEarnings.totalGrossEarnings,
        platformFee: platformEarnings.totalPlatformFee,
        netAmount: platformEarnings.totalNetEarnings
      }
    });
  })
);

router.post(
  "/admin/deposits/:depositId/review",
  adminKeyOrTelegramAuth,
  asyncHandler(async (req, res) => {
    const depositId = (req.params.depositId || "").toString().trim();
    const decision = (req.body?.decision || "").toString().trim();
    const adminNote = (req.body?.adminNote || "").toString().trim();

    if (!depositId) {
      return res.status(400).json({ error: "معرف طلب الإيداع مطلوب" });
    }
    if (!["approve", "reject"].includes(decision)) {
      return res.status(400).json({ error: "القرار يجب أن يكون approve أو reject" });
    }

    const nowIso = new Date().toISOString();

    try {
      const updated = await withTransaction(async (client) => {
        const depRes = await query(
          `SELECT * FROM ${Tables.DEPOSITS} WHERE id = $1 FOR UPDATE`,
          [depositId],
          client
        );
        if (depRes.rows.length === 0) {
          throw new Error("طلب الإيداع غير موجود");
        }
        const depData = mapDepositRow(depRes.rows[0]);
        if (depData.status !== TRANSACTION_STATUS.PENDING) {
          throw new Error("تمت مراجعة طلب الإيداع مسبقاً");
        }

        const nextStatus =
          decision === "approve" ? TRANSACTION_STATUS.APPROVED : TRANSACTION_STATUS.REJECTED;
        const uRes = await query(
          `SELECT * FROM ${Tables.USERS} WHERE telegram_user_id = $1 FOR UPDATE`,
          [depData.userId],
          client
        );
        if (uRes.rows.length === 0) {
          throw new Error("حساب المستخدم غير موجود");
        }

        if (decision === "approve") {
          const userData = mapUserRow(uRes.rows[0]);
          const currentBal = roundMoney(userData.balanceUsd ?? 0);
          const nextBalance = roundMoney(currentBal + Number(depData.amountUsd || 0));
          await query(
            `UPDATE ${Tables.USERS}
             SET balance_usd = $2,
                 updated_at = $3::timestamptz
             WHERE telegram_user_id = $1`,
            [depData.userId, nextBalance, nowIso],
            client
          );
        }

        await query(
          `UPDATE ${Tables.DEPOSITS}
           SET status = $2,
               admin_note = $3,
               updated_at = $4::timestamptz
           WHERE id = $1`,
          [depositId, nextStatus, adminNote, nowIso],
          client
        );

        if (depData.transactionId) {
          const noteText =
            decision === "approve"
              ? `تمت الموافقة على الإيداع وإضافة $${Number(depData.amountUsd).toFixed(2)} للرصيد`
              : `تم رفض طلب الإيداع${adminNote ? `: ${adminNote}` : ""}`;
          await query(
            `UPDATE ${Tables.TRANSACTIONS}
             SET status = $2,
                 notes = $3,
                 updated_at = $4::timestamptz
             WHERE id = $1`,
            [depData.transactionId, nextStatus, noteText, nowIso],
            client
          );
        }

        return {
          ...depData,
          status: nextStatus,
          adminNote,
          updatedAt: nowIso
        };
      });

      const actorId = req.uid || "admin_api_key";

      await logSecurityEvent("ADMIN_DEPOSIT_REVIEWED", {
        adminId: actorId,
        depositId,
        targetUserId: updated.userId,
        amountUsd: updated.amountUsd,
        decision,
        ip: req.ip,
        path: req.path
      });

      await notifyUserSafe(
        updated.userId,
        decision === "approve"
          ? "تمت الموافقة على الإيداع في TG Ads"
          : "تم رفض طلب الإيداع في TG Ads",
        decision === "approve"
          ? `تمت إضافة $${Number(updated.amountUsd).toFixed(2)} إلى رصيدك بنجاح.`
          : `تم رفض طلب الإيداع الخاص بك${adminNote ? `: ${adminNote}` : ""}.`,
        "wallet"
      );

      return res.json({ success: true, deposit: updated });
    } catch (err) {
      return res.status(400).json({ error: err.message || "تعذر مراجعة طلب الإيداع" });
    }
  })
);

router.post(
  "/admin/withdrawals/:withdrawalId/step",
  adminKeyOrTelegramAuth,
  asyncHandler(async (req, res) => {
    const withdrawalId = (req.params.withdrawalId || "").toString().trim();
    const nextStep = (req.body?.step || "").toString().trim();
    const txHash = (req.body?.txHash || "").toString().trim();
    const adminNote = (req.body?.adminNote || "").toString().trim();
    const reject = Boolean(req.body?.reject);

    if (!withdrawalId) {
      return res.status(400).json({ error: "معرف طلب السحب مطلوب" });
    }

    const stepLabels = {
      submitted: "تم استلام طلب السحب",
      under_review: "قيد المراجعة الأمنية والتحقق",
      trc20_broadcast: "جاري الإرسال عبر شبكة USDT - TRC20",
      completed: "مكتمل ومؤكد على شبكة TRC20",
      rejected: "مرفوض وتمت إعادة المبلغ إلى الأرباح المتاحة"
    };

    const nowIso = new Date().toISOString();

    try {
      const updated = await withTransaction(async (client) => {
        const wdRes = await query(
          `SELECT * FROM ${Tables.WITHDRAWALS} WHERE id = $1 FOR UPDATE`,
          [withdrawalId],
          client
        );
        if (wdRes.rows.length === 0) {
          throw new Error("طلب السحب غير موجود");
        }
        const wdData = mapWithdrawalRow(wdRes.rows[0]);

        if (wdData.status === "completed" || wdData.status === "rejected") {
          throw new Error("طلب السحب مغلق بالفعل");
        }

        const uRes = await query(
          `SELECT * FROM ${Tables.USERS} WHERE telegram_user_id = $1 FOR UPDATE`,
          [wdData.userId],
          client
        );
        if (uRes.rows.length === 0) {
          throw new Error("المستخدم غير موجود");
        }
        const userData = mapUserRow(uRes.rows[0]);

        const txRes = await query(
          `SELECT * FROM ${Tables.TRANSACTIONS}
           WHERE user_id = $1 AND type = $2 AND amount_usd = $3 AND address = $4
           ORDER BY created_at DESC`,
          [wdData.userId, TRANSACTION_TYPES.WITHDRAWAL, roundMoney(wdData.amountUsd), wdData.trc20Address],
          client
        );
        const matchingTxs = txRes.rows.map((r) => mapTransactionRow(r));

        if (reject || nextStep === "rejected") {
          const refundTotal = roundMoney(wdData.amountUsd || 0);
          const currentAvailable = roundMoney(userData.availableEarningsUsd ?? 0);
          const nextAvailable = roundMoney(currentAvailable + refundTotal);

          await query(
            `UPDATE ${Tables.USERS}
             SET available_earnings_usd = $2,
                 updated_at = $3::timestamptz
             WHERE telegram_user_id = $1`,
            [wdData.userId, nextAvailable, nowIso],
            client
          );

          const history = Array.isArray(wdData.stepHistory) ? [...wdData.stepHistory] : [];
          history.push({
            step: "rejected",
            label: stepLabels.rejected,
            timestamp: nowIso
          });

          const nextAdminNote = adminNote || wdData.adminNote || "";
          await query(
            `UPDATE ${Tables.WITHDRAWALS}
             SET status = 'rejected',
                 step = 'rejected',
                 step_history = $2::jsonb,
                 admin_note = $3,
                 updated_at = $4::timestamptz
             WHERE id = $1`,
            [withdrawalId, JSON.stringify(history), nextAdminNote, nowIso],
            client
          );

          const pendingTx = matchingTxs.find((t) => t.status === TRANSACTION_STATUS.PENDING);
          if (pendingTx) {
            await query(
              `UPDATE ${Tables.TRANSACTIONS}
               SET status = $2,
                   notes = $3,
                   updated_at = $4::timestamptz
               WHERE id = $1`,
              [
                pendingTx.id,
                TRANSACTION_STATUS.REJECTED,
                `تم رفض طلب السحب وإعادة $${refundTotal.toFixed(2)} إلى الأرباح المتاحة`,
                nowIso
              ],
              client
            );
          }

          return {
            ...wdData,
            status: "rejected",
            step: "rejected",
            stepHistory: history,
            adminNote: nextAdminNote,
            updatedAt: nowIso
          };
        }

        if (!WITHDRAWAL_STEPS.includes(nextStep)) {
          throw new Error("مرحلة السحب غير صالحة");
        }

        const statusMap = {
          submitted: "pending",
          under_review: "processing",
          trc20_broadcast: "processing",
          completed: "completed"
        };

        const txStatusMap = {
          submitted: TRANSACTION_STATUS.PENDING,
          under_review: TRANSACTION_STATUS.PROCESSING,
          trc20_broadcast: TRANSACTION_STATUS.PROCESSING,
          completed: TRANSACTION_STATUS.COMPLETED
        };

        const history = Array.isArray(wdData.stepHistory) ? [...wdData.stepHistory] : [];
        if (!history.some((item) => item && item.step === nextStep)) {
          history.push({
            step: nextStep,
            label: stepLabels[nextStep],
            timestamp: nowIso
          });
        }

        const nextTxHash = txHash || wdData.txHash || null;
        const nextAdminNote = adminNote || wdData.adminNote || "";

        await query(
          `UPDATE ${Tables.WITHDRAWALS}
           SET step = $2,
               status = $3,
               step_history = $4::jsonb,
               tx_hash = $5,
               admin_note = $6,
               updated_at = $7::timestamptz
           WHERE id = $1`,
          [
            withdrawalId,
            nextStep,
            statusMap[nextStep],
            JSON.stringify(history),
            nextTxHash,
            nextAdminNote,
            nowIso
          ],
          client
        );

        const activeTx = matchingTxs.find((t) => t.status !== TRANSACTION_STATUS.REJECTED);
        if (activeTx) {
          await query(
            `UPDATE ${Tables.TRANSACTIONS}
             SET status = $2,
                 txid = $3,
                 notes = $4,
                 updated_at = $5::timestamptz
             WHERE id = $1`,
            [
              activeTx.id,
              txStatusMap[nextStep],
              nextTxHash || activeTx.txid || null,
              `${stepLabels[nextStep]} - صافي $${Number(wdData.netAmountUsd || 0).toFixed(2)}`,
              nowIso
            ],
            client
          );
        }

        return {
          ...wdData,
          step: nextStep,
          status: statusMap[nextStep],
          stepHistory: history,
          txHash: nextTxHash,
          adminNote: nextAdminNote,
          updatedAt: nowIso
        };
      });

      const actorId = req.uid || "admin_api_key";

      await logSecurityEvent("ADMIN_WITHDRAWAL_STEP_UPDATED", {
        adminId: actorId,
        withdrawalId,
        targetUserId: updated.userId,
        step: updated.step,
        status: updated.status,
        rejected: Boolean(reject || nextStep === "rejected"),
        ip: req.ip,
        path: req.path
      });

      await notifyUserSafe(
        updated.userId,
        "تحديث حالة طلب السحب في TG Ads",
        `تم تحديث حالة طلب السحب (${withdrawalId}) إلى: ${stepLabels[updated.step] || updated.step}.`,
        "wallet"
      );

      return res.json({ success: true, withdrawal: updated });
    } catch (err) {
      return res.status(400).json({ error: err.message || "تعذر تحديث مرحلة السحب" });
    }
  })
);

export default router;
