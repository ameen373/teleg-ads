import crypto from "crypto";
import express from "express";
import {
  SUPPORT_TICKET_STATUS,
  createSupportTicketSchema,
  mapPostLogRow,
  mapSupportTicketRow
} from "../models.js";
import { query, Tables } from "../config/neonConfig.js";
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

router.get(
  "/logs/publications",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    await triggerPassiveMonitoringIfDue();
    const logsRes = await query(
      `SELECT * FROM ${Tables.POST_LOGS} ORDER BY created_at DESC LIMIT 100`
    );
    const logs = logsRes.rows
      .map((r) => mapPostLogRow(r))
      .filter((l) => l.advertiserId === req.uid || l.publisherId === req.uid)
      .slice(0, 50);
    res.json({ logs });
  })
);

router.get(
  "/notifications",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const userRes = await query(
      `SELECT * FROM ${Tables.NOTIFICATIONS} WHERE user_id = $1`,
      [req.uid]
    );
    let notifications = userRes.rows.map((r) => {
      const p = parseJsonSafe(r.payload, {});
      return {
        id: r.id,
        userId: r.user_id,
        targetTelegramId: r.target_telegram_id,
        title: r.title,
        message: r.message,
        type: r.type,
        read: Boolean(r.read),
        createdAt: p.createdAt || (r.created_at instanceof Date ? r.created_at.getTime() : Date.now())
      };
    });

    if (req.isAdmin) {
      const adminRes = await query(
        `SELECT * FROM ${Tables.NOTIFICATIONS} WHERE target_telegram_id = 'ADMIN'`
      );
      notifications = [
        ...notifications,
        ...adminRes.rows.map((r) => {
          const p = parseJsonSafe(r.payload, {});
          return {
            id: r.id,
            userId: r.user_id,
            targetTelegramId: r.target_telegram_id,
            title: r.title,
            message: r.message,
            type: r.type,
            read: Boolean(r.read),
            createdAt:
              p.createdAt || (r.created_at instanceof Date ? r.created_at.getTime() : Date.now())
          };
        })
      ];
    }

    notifications.sort((a, b) => toTimeMs(b.createdAt) - toTimeMs(a.createdAt));
    res.json({ notifications });
  })
);

router.post(
  "/notifications/read",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    await query(
      `UPDATE ${Tables.NOTIFICATIONS}
       SET read = TRUE,
           payload = jsonb_set(COALESCE(payload, '{}'::jsonb), '{read}', 'true'::jsonb, true)
       WHERE user_id = $1`,
      [req.uid]
    );
    return res.json({ success: true });
  })
);

router.post(
  "/notifications/:id/read",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const id = String(req.params.id ?? "").trim();
    if (!id) {
      return res.status(404).json({ error: "Notification not found" });
    }

    const updateRes = req.isAdmin
      ? await query(
          `UPDATE ${Tables.NOTIFICATIONS}
           SET read = TRUE,
               payload = jsonb_set(COALESCE(payload, '{}'::jsonb), '{read}', 'true'::jsonb, true)
           WHERE id = $1 AND (user_id = $2 OR target_telegram_id = 'ADMIN')
           RETURNING id`,
          [id, req.uid]
        )
      : await query(
          `UPDATE ${Tables.NOTIFICATIONS}
           SET read = TRUE,
               payload = jsonb_set(COALESCE(payload, '{}'::jsonb), '{read}', 'true'::jsonb, true)
           WHERE id = $1 AND user_id = $2
           RETURNING id`,
          [id, req.uid]
        );

    if (!updateRes.rowCount) {
      return res.status(404).json({ error: "Notification not found" });
    }

    return res.json({ success: true, id });
  })
);

router.delete(
  "/notifications/:id",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const id = String(req.params.id ?? "").trim();
    if (!id) {
      return res.status(404).json({ error: "Notification not found" });
    }

    const delRes = req.isAdmin
      ? await query(
          `DELETE FROM ${Tables.NOTIFICATIONS}
           WHERE id = $1 AND (user_id = $2 OR target_telegram_id = 'ADMIN')
           RETURNING id`,
          [id, req.uid]
        )
      : await query(
          `DELETE FROM ${Tables.NOTIFICATIONS}
           WHERE id = $1 AND user_id = $2
           RETURNING id`,
          [id, req.uid]
        );

    if (!delRes.rowCount) {
      return res.status(404).json({ error: "Notification not found" });
    }

    return res.json({ success: true, id });
  })
);

router.delete(
  "/notifications",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const delRes = req.isAdmin
      ? await query(
          `DELETE FROM ${Tables.NOTIFICATIONS}
           WHERE user_id = $1 OR target_telegram_id = 'ADMIN'`,
          [req.uid]
        )
      : await query(
          `DELETE FROM ${Tables.NOTIFICATIONS}
           WHERE user_id = $1`,
          [req.uid]
        );

    return res.json({ success: true, deletedCount: delRes.rowCount || 0 });
  })
);

router.get(
  "/support",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const tRes = await query(
      `SELECT * FROM ${Tables.TICKETS} WHERE user_id = $1`,
      [req.uid]
    );
    const tickets = sortByCreatedAtDesc(
      tRes.rows.map((r) => mapSupportTicketRow(r))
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
    const ticketId = `tkt_${crypto.randomBytes(6).toString("hex")}`;
    const fullName =
      [req.tgUser?.first_name, req.tgUser?.last_name].filter(Boolean).join(" ").trim() ||
      req.userRecord?.name ||
      req.tgUser?.username ||
      req.uid;

    const ticket = createSupportTicketSchema({
      id: ticketId,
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

    await query(
      `INSERT INTO ${Tables.TICKETS} (
        id, user_id, username, name, message, status, admin_reply, replies, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::timestamptz, $10::timestamptz)`,
      [
        ticket.id,
        ticket.userId,
        ticket.username,
        ticket.name,
        ticket.message,
        ticket.status,
        ticket.adminReply,
        JSON.stringify(ticket.replies || []),
        nowIso,
        nowIso
      ]
    );

    const displayUser = ticket.username ? `@${ticket.username} (${req.uid})` : req.uid;
    await notifyAdmins(
      "رسالة دعم جديدة في TG-Ads",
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
