import cron from "node-cron";
import { CONFIG } from "../models.js";
import {
  AUTO_SYNC_INTERVAL_MS,
  BOT_TOKEN,
  BOT_USERNAME,
  config
} from "../config/envConfig.js";
import { collections, db } from "../config/firebaseConfig.js";
import { telegramApi } from "../bot/telegramBot.js";
import { sendSystemNotification } from "../bot/botNotifications.js";
import { fetchTelegramChannelSnapshot } from "../services/channelService.js";
import {
  dispatchCampaign,
  syncViewsAndSettle
} from "../services/campaignService.js";

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

let inMemoryLastSyncAt = 0;
let cronJobStarted = false;

export function getLastSyncTimestamp() {
  return inMemoryLastSyncAt;
}

export function setLastSyncTimestamp(ts) {
  inMemoryLastSyncAt = Number(ts) || 0;
}

export function isForceSyncRequested(req) {
  const raw = String(req?.query?.forceSync ?? req?.query?.sync ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

export async function monitorAllChannelsPermissions() {
  if (!BOT_TOKEN) return;
  const snap = await collections.channels.get();
  const botInfo = await telegramApi("getMe");

  for (const doc of snap.docs) {
    const ch = doc.data();
    if (!ch.chatId) continue;
    try {
      const { chatInfo, subscribers: subsCount, botHasAdmin: hasAdmin, photoUrl } =
        await fetchTelegramChannelSnapshot(ch.chatId, botInfo.id, ch.photoUrl || "");

      const nextStatus = !hasAdmin
        ? "permission_lost"
        : ch.status === "permission_lost"
          ? subsCount > CONFIG.AUTO_APPROVE_SUBSCRIBERS
            ? "approved"
            : "pending_admin"
          : ch.status;

      await doc.ref.update({
        title: chatInfo.title || ch.title,
        photoUrl: photoUrl || ch.photoUrl || "",
        subscribers: subsCount,
        botHasAdmin: hasAdmin,
        botIsAdmin: hasAdmin,
        status: nextStatus,
        updatedAt: Date.now()
      });

      const ownerId = ch.ownerId || ch.ownerTelegramId;
      if (!hasAdmin && ch.status !== "permission_lost" && ownerId) {
        await sendSystemNotification(
          ownerId,
          "انقطاع صلاحيات البوت في TG Ads",
          `تم رصد فقدان صلاحية النشر للبوت @${BOT_USERNAME} في القناة "${ch.title}".`,
          "permission_lost"
        );
      }
    } catch {
      await doc.ref.update({
        botHasAdmin: false,
        botIsAdmin: false,
        status: "permission_lost",
        updatedAt: Date.now()
      });
    }
  }
}

export async function activateDueScheduledCampaigns() {
  const now = new Date();
  const schedSnap = await collections.campaigns
    .where("status", "==", "scheduled")
    .get();

  for (const campDoc of schedSnap.docs) {
    const camp = campDoc.data();
    const dueTime = camp.scheduledAt || camp.scheduleAt;
    if (dueTime && new Date(dueTime) <= now) {
      await campDoc.ref.update({
        status: "active",
        updatedAt: Date.now()
      });
      const freshDoc = await campDoc.ref.get();
      await dispatchCampaign(freshDoc);
    }
  }
}

export async function runFullMonitoringCycle() {
  await monitorAllChannelsPermissions();
  await activateDueScheduledCampaigns();
  return syncViewsAndSettle();
}

export async function triggerPassiveMonitoringIfDue({
  includeChannelPermissions = false,
  minIntervalMs = AUTO_SYNC_INTERVAL_MS,
  force = false
} = {}) {
  const now = Date.now();
  const effectiveIntervalMs = Math.max(1000, Number(minIntervalMs) || AUTO_SYNC_INTERVAL_MS);

  if (!force && now - inMemoryLastSyncAt < effectiveIntervalMs) {
    return;
  }

  const stateRef = collections.systemState.doc("monitoring_lock");
  let shouldRun = false;

  if (force) {
    shouldRun = true;
    await stateRef.set({ lastRunAt: now }, { merge: true }).catch(() => {});
  } else {
    try {
      shouldRun = await db.runTransaction(async (tx) => {
        const snap = await tx.get(stateRef);
        const data = snap.exists ? snap.data() || {} : {};
        const lastRunAt = Number(data.lastRunAt || 0);
        if (now - lastRunAt < effectiveIntervalMs) {
          return false;
        }
        tx.set(stateRef, { lastRunAt: now }, { merge: true });
        return true;
      });
    } catch {
      shouldRun = true;
    }
  }

  inMemoryLastSyncAt = now;
  if (!shouldRun) return;

  try {
    await activateDueScheduledCampaigns();
    await syncViewsAndSettle();
    if (includeChannelPermissions) {
      await monitorAllChannelsPermissions();
    }
  } catch (err) {
    console.error("[Passive Monitoring Error]:", err.message);
  }
}

export const cronSyncHandler = asyncHandler(async (req, res) => {
  const bearerSecret = req.headers.authorization?.replace(/^Bearer\s+/i, "");
  const secret = req.headers["x-cron-secret"] || req.query.secret || bearerSecret;
  if (process.env.CRON_SECRET && secret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: "Unauthorized cron" });
  }

  inMemoryLastSyncAt = Date.now();
  const viewSync = await runFullMonitoringCycle();
  res.json({
    ok: true,
    syncedLogs: viewSync.syncedLogs,
    timestamp: Date.now()
  });
});

export function startReleaseEarningsJob() {
  if (cronJobStarted || process.env.VERCEL) return;
  cronJobStarted = true;

  // تشغيل فحص دوري كل دقيقتين لمزامنة المشاهدات وتحرير الأرباح المستحقة وتفعيل الحملات المجدولة
  cron.schedule("*/2 * * * *", async () => {
    try {
      await triggerPassiveMonitoringIfDue({
        includeChannelPermissions: true,
        minIntervalMs: AUTO_SYNC_INTERVAL_MS
      });
    } catch (err) {
      console.error("[releaseEarningsJob cron error]:", err.message);
    }
  });
}

export { config };

// روابط الملف:
// يستورد من: node-cron و../models.js و../config/envConfig.js و../config/firebaseConfig.js و../bot/telegramBot.js و../bot/botNotifications.js و../services/channelService.js و../services/campaignService.js.
// يصدّر: getLastSyncTimestamp, setLastSyncTimestamp, isForceSyncRequested, monitorAllChannelsPermissions, activateDueScheduledCampaigns, runFullMonitoringCycle, triggerPassiveMonitoringIfDue, cronSyncHandler, startReleaseEarningsJob, config.
// يرتبط بـ: bot/botCommands.js وroutes/appRoutes.js وroutes/walletRoutes.js وroutes/channelRoutes.js وroutes/campaignRoutes.js وroutes/supportRoutes.js وroutes/adminRoutes.js وserver.js.
