import express from "express";
import {
  SUPPORT_TICKET_STATUS,
  createSupportTicketSchema
} from "../models.js";
import { collections } from "../config/firebaseConfig.js";
import { telegramAuthMiddleware } from "../middlewares/authMiddleware.js";
import {
  toTimeMs,
  sortByCreatedAtDesc
} from "../services/walletService.js";
import { notifyAdmins } from "../bot/botNotifications.js";
import { triggerPassiveMonitoringIfDue } from "../jobs/releaseEarningsJob.js";

const router = express.Router();

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

router.get(
  "/logs/publications",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    await triggerPassiveMonitoringIfDue();
    const snap = await collections.postLogs.orderBy("publishedAt", "desc").limit(50).get();
    const logs = snap.docs
      .map((d) => d.data())
      .filter((l) => l.advertiserId === req.uid || l.publisherId === req.uid);
    res.json({ logs });
  })
);

router.get(
  "/notifications",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const snap = await collections.notifications.where("userId", "==", req.uid).get();
    let notifications = snap.docs.map((d) => d.data());

    if (req.isAdmin) {
      const adminSnap = await collections.notifications
        .where("targetTelegramId", "==", "ADMIN")
        .get();
      notifications = [...notifications, ...adminSnap.docs.map((d) => d.data())];
    }

    notifications.sort((a, b) => toTimeMs(b.createdAt) - toTimeMs(a.createdAt));
    res.json({ notifications });
  })
);

router.get(
  "/support",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const snap = await collections.tickets.where("userId", "==", req.uid).get();
    const tickets = sortByCreatedAtDesc(
      snap.docs.map((d) => createSupportTicketSchema({ id: d.id, ...d.data() }))
    );
    return res.json({ tickets });
  })
);

router.post(
  "/support",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const rawMessage = req.body?.message;
    if (!rawMessage || !String(rawMessage).trim()) {
      return res.status(400).json({ error: "Message is required" });
    }

    const nowIso = new Date().toISOString();
    const ticketRef = collections.tickets.doc();
    const fullName =
      [req.tgUser?.first_name, req.tgUser?.last_name].filter(Boolean).join(" ").trim() ||
      req.userRecord?.name ||
      req.tgUser?.username ||
      req.uid;

    const ticket = createSupportTicketSchema({
      id: ticketRef.id,
      userId: req.uid,
      username: req.tgUser?.username || req.userRecord?.username || "",
      name: fullName,
      message: String(rawMessage).trim().slice(0, 2000),
      status: SUPPORT_TICKET_STATUS.OPEN,
      adminReply: "",
      replies: [],
      createdAt: nowIso,
      updatedAt: nowIso
    });

    await ticketRef.set(ticket);

    const displayUser = ticket.username ? `@${ticket.username} (${req.uid})` : req.uid;
    await notifyAdmins(
      "رسالة دعم جديدة في TG Ads",
      `المستخدم ${displayUser} (${ticket.name}) أرسل رسالة دعم:\n"${ticket.message}"`
    );

    return res.status(201).json({
      success: true,
      id: ticket.id,
      ticket
    });
  })
);

export default router;

// روابط الملف:
// يستورد من: express و../models.js و../config/firebaseConfig.js و../middlewares/authMiddleware.js و../services/walletService.js و../bot/botNotifications.js و../jobs/releaseEarningsJob.js.
// يصدّر: router الافتراضي لمسارات سجلات النشر والإشعارات والدعم الفني.
// يرتبط بـ: server.js تحت البادئة /api.
