import express from "express";
import {
  TRANSACTION_TYPES,
  TRANSACTION_STATUS,
  SUPPORT_TICKET_STATUS,
  WITHDRAWAL_STEPS,
  createSupportTicketSchema,
  logSecurityEvent
} from "../models.js";
import { BOT_TOKEN, BOT_USERNAME } from "../config/envConfig.js";
import { collections, db, bucket } from "../config/firebaseConfig.js";
import {
  telegramAuthMiddleware,
  ownerOnlyMiddleware,
  roundMoney
} from "../middlewares/authMiddleware.js";
import { telegramApi } from "../bot/telegramBot.js";
import { sendSystemNotification } from "../bot/botNotifications.js";
import { publishPlatformFreePromo } from "../services/channelService.js";
import {
  generateId,
  sortByCreatedAtDesc
} from "../services/walletService.js";
import {
  setLastSyncTimestamp,
  runFullMonitoringCycle,
  triggerPassiveMonitoringIfDue
} from "../jobs/releaseEarningsJob.js";

const router = express.Router();

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

router.get(
  "/admin/support",
  telegramAuthMiddleware,
  ownerOnlyMiddleware,
  asyncHandler(async (_req, res) => {
    const snap = await collections.tickets.get();
    const tickets = sortByCreatedAtDesc(
      snap.docs.map((d) => createSupportTicketSchema({ id: d.id, ...d.data() }))
    );
    return res.json({ tickets });
  })
);

router.post(
  "/admin/support/:ticketId/reply",
  telegramAuthMiddleware,
  ownerOnlyMiddleware,
  asyncHandler(async (req, res) => {
    const ticketId = String(req.params.ticketId || "").trim();
    const replyText = String(req.body?.reply ?? req.body?.message ?? "").trim().slice(0, 2000);

    if (!ticketId) {
      return res.status(400).json({ error: "ticketId is required" });
    }
    if (!replyText) {
      return res.status(400).json({ error: "Reply message is required" });
    }

    const ticketRef = collections.tickets.doc(ticketId);
    const snap = await ticketRef.get();
    if (!snap.exists) {
      return res.status(404).json({ error: "Support ticket not found" });
    }

    const existing = createSupportTicketSchema({ id: snap.id, ...snap.data() });
    const nowIso = new Date().toISOString();
    const adminName =
      [req.tgUser?.first_name, req.tgUser?.last_name].filter(Boolean).join(" ").trim() ||
      req.tgUser?.username ||
      "إدارة TG Ads";

    const newReply = {
      id: generateId("rep"),
      sender: "admin",
      senderId: req.uid,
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

    await ticketRef.update({
      status: updatedTicket.status,
      adminReply: updatedTicket.adminReply,
      replies: updatedTicket.replies,
      updatedAt: updatedTicket.updatedAt
    });

    await logSecurityEvent("ADMIN_SUPPORT_TICKET_REPLIED", {
      adminId: req.uid,
      ticketId,
      targetUserId: updatedTicket.userId,
      ip: req.ip,
      path: req.path
    });

    if (updatedTicket.userId) {
      await sendSystemNotification(
        updatedTicket.userId,
        "رد فريق دعم TG Ads",
        `تم الرد على رسالتك:\n"${replyText}"`,
        "support_reply"
      );
    }

    return res.json({
      success: true,
      ticket: updatedTicket
    });
  })
);

router.get(
  "/admin/stats",
  telegramAuthMiddleware,
  ownerOnlyMiddleware,
  asyncHandler(async (_req, res) => {
    await triggerPassiveMonitoringIfDue({ includeChannelPermissions: true });
    const [usersSnap, channelsSnap, campaignsCountSnap, allCampaignsSnap] = await Promise.all([
      collections.users.count().get(),
      collections.channels.count().get(),
      collections.campaigns.count().get(),
      collections.campaigns.get()
    ]);

    const totalVolume = roundMoney(
      allCampaignsSnap.docs.reduce((sum, docSnap) => {
        const c = docSnap.data() || {};
        const statusLower = String(c.status || "").toLowerCase();
        if (statusLower === "draft") return sum;
        const campaignValue = Number(
          c.spentUsd ??
            c.spentBudget ??
            c.spentAmount ??
            c.budgetUsd ??
            c.totalBudget ??
            c.budget ??
            0
        );
        return sum + (Number.isFinite(campaignValue) && campaignValue > 0 ? campaignValue : 0);
      }, 0)
    );

    res.json({
      totalUsers: usersSnap.data().count,
      totalChannels: channelsSnap.data().count,
      activeCampaigns: campaignsCountSnap.data().count,
      totalVolume
    });
  })
);

router.post(
  "/admin/sync",
  telegramAuthMiddleware,
  ownerOnlyMiddleware,
  asyncHandler(async (req, res) => {
    const syncTs = Date.now();
    setLastSyncTimestamp(syncTs);
    await collections.systemState
      .doc("monitoring_lock")
      .set({ lastRunAt: syncTs }, { merge: true });
    const result = await runFullMonitoringCycle();

    await logSecurityEvent("ADMIN_MANUAL_SYNC", {
      adminId: req.uid,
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
  telegramAuthMiddleware,
  ownerOnlyMiddleware,
  asyncHandler(async (_req, res) => {
    const [pendingAdminSnap, pendingReviewSnap] = await Promise.all([
      collections.channels.where("status", "==", "pending_admin").get(),
      collections.channels.where("status", "==", "pending_review").get()
    ]);

    const seen = new Set();
    const channels = [];
    for (const d of [...pendingAdminSnap.docs, ...pendingReviewSnap.docs]) {
      if (!seen.has(d.id)) {
        seen.add(d.id);
        channels.push({ id: d.id, ...d.data() });
      }
    }

    res.json({ channels });
  })
);

router.post(
  "/admin/channels/:id/decision",
  telegramAuthMiddleware,
  ownerOnlyMiddleware,
  asyncHandler(async (req, res) => {
    const decision = req.body?.decision === "approve" ? "approved" : "rejected";
    const channelRef = collections.channels.doc(req.params.id);
    const snap = await channelRef.get();
    if (!snap.exists) return res.status(404).json({ error: "القناة غير موجودة" });

    await channelRef.update({ status: decision, updatedAt: Date.now() });
    const data = snap.data();
    const ownerId = data.ownerId || data.ownerTelegramId;

    await logSecurityEvent("ADMIN_CHANNEL_DECISION", {
      adminId: req.uid,
      channelId: req.params.id,
      ownerId,
      decision,
      ip: req.ip,
      path: req.path
    });

    if (decision === "approved") {
      await publishPlatformFreePromo(channelRef, {
        ...data,
        status: "approved"
      });
      await sendSystemNotification(
        ownerId,
        "تمت الموافقة على قناتك في TG Ads",
        `وافقت إدارة TG Ads على قناة "${data.title}" وتم نشر منشور المنصة المجاني.`,
        "channel_approved"
      );
    } else {
      await sendSystemNotification(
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
  telegramAuthMiddleware,
  ownerOnlyMiddleware,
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
  telegramAuthMiddleware,
  ownerOnlyMiddleware,
  asyncHandler(async (req, res) => {
    const [channelsSnap, campaignsSnap, usersSnap] = await Promise.all([
      collections.channels.get(),
      collections.campaigns.get(),
      collections.users.get()
    ]);

    const backupRef = collections.backups.doc();
    const record = {
      id: backupRef.id,
      platform: "TG Ads",
      createdBy: req.uid,
      counts: {
        channels: channelsSnap.size,
        campaigns: campaignsSnap.size,
        users: usersSnap.size
      },
      createdAt: Date.now()
    };

    if (bucket) {
      try {
        const filePath = `backups/backup_${Date.now()}.json`;
        await bucket.file(filePath).save(JSON.stringify(record, null, 2), {
          metadata: { contentType: "application/json" }
        });
        record.filePath = filePath;
      } catch {}
    }

    await backupRef.set(record);
    await logSecurityEvent("ADMIN_BACKUP_CREATED", {
      adminId: req.uid,
      backupId: backupRef.id,
      ip: req.ip,
      path: req.path
    });

    res.json({ backup: record });
  })
);

router.post(
  "/admin/broadcast",
  telegramAuthMiddleware,
  ownerOnlyMiddleware,
  asyncHandler(async (req, res) => {
    const { message } = req.body || {};
    if (!message) return res.status(400).json({ error: "Broadcast message required" });

    await logSecurityEvent("ADMIN_BROADCAST_SENT", {
      adminId: req.uid,
      ip: req.ip,
      path: req.path,
      preview: String(message).slice(0, 80)
    });

    res.json({ success: true });
  })
);

router.get(
  "/admin/overview",
  telegramAuthMiddleware,
  ownerOnlyMiddleware,
  asyncHandler(async (_req, res) => {
    const [depositsSnap, withdrawalsSnap] = await Promise.all([
      collections.deposits.get(),
      collections.withdrawals.get()
    ]);

    const deposits = sortByCreatedAtDesc(depositsSnap.docs.map((d) => d.data())).slice(0, 50);
    const withdrawals = sortByCreatedAtDesc(withdrawalsSnap.docs.map((d) => d.data())).slice(
      0,
      50
    );

    return res.json({
      deposits,
      withdrawals
    });
  })
);

router.post(
  "/admin/deposits/:depositId/review",
  telegramAuthMiddleware,
  ownerOnlyMiddleware,
  asyncHandler(async (req, res) => {
    const depositId = (req.params.depositId || "").toString().trim();
    const decision = (req.body?.decision || "").toString().trim();
    const adminNote = (req.body?.adminNote || "").toString().trim();

    if (!["approve", "reject"].includes(decision)) {
      return res.status(400).json({ error: "القرار يجب أن يكون approve أو reject" });
    }

    const nowIso = new Date().toISOString();
    const depositRef = collections.deposits.doc(depositId);

    try {
      const updated = await db.runTransaction(async (tx) => {
        const depSnap = await tx.get(depositRef);
        if (!depSnap.exists) {
          throw new Error("طلب الإيداع غير موجود");
        }
        const depData = depSnap.data() || {};
        if (depData.status !== TRANSACTION_STATUS.PENDING) {
          throw new Error("تمت مراجعة طلب الإيداع مسبقاً");
        }

        const nextStatus =
          decision === "approve" ? TRANSACTION_STATUS.APPROVED : TRANSACTION_STATUS.REJECTED;
        const userRef = collections.users.doc(depData.userId);
        const userSnap = await tx.get(userRef);

        if (!userSnap.exists) {
          throw new Error("حساب المستخدم غير موجود");
        }

        if (decision === "approve") {
          const userData = userSnap.data() || {};
          const currentBal = roundMoney(
            userData.balanceUsd ?? userData.advertiserBalance ?? 0
          );
          const nextBalance = roundMoney(currentBal + Number(depData.amountUsd || 0));
          tx.update(userRef, {
            balanceUsd: nextBalance,
            advertiserBalance: nextBalance,
            updatedAt: nowIso
          });
        }

        tx.update(depositRef, {
          status: nextStatus,
          adminNote,
          updatedAt: nowIso
        });

        if (depData.transactionId) {
          tx.update(collections.transactions.doc(depData.transactionId), {
            status: nextStatus,
            notes:
              decision === "approve"
                ? `تمت الموافقة على الإيداع وإضافة $${Number(depData.amountUsd).toFixed(2)} للرصيد`
                : `تم رفض طلب الإيداع${adminNote ? `: ${adminNote}` : ""}`,
            updatedAt: nowIso
          });
        }

        return {
          ...depData,
          status: nextStatus,
          adminNote,
          updatedAt: nowIso
        };
      });

      await logSecurityEvent("ADMIN_DEPOSIT_REVIEWED", {
        adminId: req.uid,
        depositId,
        targetUserId: updated.userId,
        amountUsd: updated.amountUsd,
        decision,
        ip: req.ip,
        path: req.path
      });

      await sendSystemNotification(
        updated.userId,
        decision === "approve" ? "تمت الموافقة على الإيداع في TG Ads" : "تم رفض طلب الإيداع في TG Ads",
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
  telegramAuthMiddleware,
  ownerOnlyMiddleware,
  asyncHandler(async (req, res) => {
    const withdrawalId = (req.params.withdrawalId || "").toString().trim();
    const nextStep = (req.body?.step || "").toString().trim();
    const txHash = (req.body?.txHash || "").toString().trim();
    const adminNote = (req.body?.adminNote || "").toString().trim();
    const reject = Boolean(req.body?.reject);

    const stepLabels = {
      submitted: "تم استلام طلب السحب",
      under_review: "قيد المراجعة الأمنية والتحقق",
      trc20_broadcast: "جاري الإرسال عبر شبكة USDT - TRC20",
      completed: "مكتمل ومؤكد على شبكة TRC20",
      rejected: "مرفوض وتمت إعادة المبلغ إلى الأرباح المتاحة"
    };

    const nowIso = new Date().toISOString();
    const wdRef = collections.withdrawals.doc(withdrawalId);

    try {
      const wdPeekSnap = await wdRef.get();
      if (!wdPeekSnap.exists) {
        return res.status(400).json({ error: "طلب السحب غير موجود" });
      }
      const wdPeekData = wdPeekSnap.data() || {};

      const matchingTxSnap = wdPeekData.userId
        ? await collections.transactions.where("userId", "==", wdPeekData.userId).get()
        : null;

      const updated = await db.runTransaction(async (tx) => {
        const wdSnap = await tx.get(wdRef);
        if (!wdSnap.exists) {
          throw new Error("طلب السحب غير موجود");
        }
        const wdData = wdSnap.data() || {};

        if (wdData.status === "completed" || wdData.status === "rejected") {
          throw new Error("طلب السحب مغلق بالفعل");
        }

        const userRef = collections.users.doc(wdData.userId);
        const userSnap = await tx.get(userRef);
        if (!userSnap.exists) {
          throw new Error("المستخدم غير موجود");
        }
        const userData = userSnap.data() || {};

        const matchingDocs = matchingTxSnap
          ? matchingTxSnap.docs.filter((docSnap) => {
              const d = docSnap.data() || {};
              return (
                d.type === TRANSACTION_TYPES.WITHDRAWAL &&
                roundMoney(d.amountUsd) === roundMoney(wdData.amountUsd) &&
                d.address === wdData.trc20Address
              );
            })
          : [];

        if (reject || nextStep === "rejected") {
          const refundTotal = roundMoney(wdData.amountUsd || 0);
          const currentAvailable = roundMoney(
            userData.availableEarningsUsd ?? userData.publisherBalance ?? 0
          );
          const nextAvailable = roundMoney(currentAvailable + refundTotal);
          tx.update(userRef, {
            availableEarningsUsd: nextAvailable,
            publisherBalance: nextAvailable,
            updatedAt: nowIso
          });

          const history = Array.isArray(wdData.stepHistory) ? [...wdData.stepHistory] : [];
          history.push({
            step: "rejected",
            label: stepLabels.rejected,
            timestamp: nowIso
          });

          const rejectedRecord = {
            ...wdData,
            status: "rejected",
            step: "rejected",
            stepHistory: history,
            adminNote: adminNote || wdData.adminNote || "",
            updatedAt: nowIso
          };

          tx.update(wdRef, rejectedRecord);

          for (const docSnap of matchingDocs) {
            const d = docSnap.data() || {};
            if (d.status === TRANSACTION_STATUS.PENDING) {
              tx.update(docSnap.ref, {
                status: TRANSACTION_STATUS.REJECTED,
                notes: `تم رفض طلب السحب وإعادة $${refundTotal.toFixed(2)} إلى الأرباح المتاحة`,
                updatedAt: nowIso
              });
              break;
            }
          }

          return rejectedRecord;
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

        const nextRecord = {
          ...wdData,
          step: nextStep,
          status: statusMap[nextStep],
          stepHistory: history,
          txHash: txHash || wdData.txHash || null,
          adminNote: adminNote || wdData.adminNote || "",
          updatedAt: nowIso
        };

        tx.update(wdRef, nextRecord);

        for (const docSnap of matchingDocs) {
          const d = docSnap.data() || {};
          if (d.status !== TRANSACTION_STATUS.REJECTED) {
            tx.update(docSnap.ref, {
              status: txStatusMap[nextStep],
              txid: txHash || d.txid || null,
              notes: `${stepLabels[nextStep]} - صافي $${Number(wdData.netAmountUsd || 0).toFixed(2)}`,
              updatedAt: nowIso
            });
            break;
          }
        }

        return nextRecord;
      });

      await logSecurityEvent("ADMIN_WITHDRAWAL_STEP_UPDATED", {
        adminId: req.uid,
        withdrawalId,
        targetUserId: updated.userId,
        step: updated.step,
        status: updated.status,
        ip: req.ip,
        path: req.path
      });

      await sendSystemNotification(
        updated.userId,
        "تحديث حالة طلب السحب في TG Ads",
        `حالة طلب السحب بمبلغ $${Number(updated.amountUsd).toFixed(2)}: ${stepLabels[updated.step] || updated.step}`,
        "wallet"
      );

      return res.json({ success: true, withdrawal: updated });
    } catch (err) {
      return res.status(400).json({ error: err.message || "تعذر تحديث خطوة السحب" });
    }
  })
);

export default router;

// روابط الملف:
// يستورد من: express و../models.js و../config/envConfig.js و../config/firebaseConfig.js و../middlewares/authMiddleware.js و../bot/telegramBot.js و../bot/botNotifications.js و../services/channelService.js و../services/walletService.js و../jobs/releaseEarningsJob.js.
// يصدّر: router الافتراضي لمسارات لوحة الإدارة الحصرية للمالك.
// يرتبط بـ: server.js تحت البادئة /api.
