import cron from "node-cron";
import {
  CONFIG,
  BUDGET_REWARD_STATUS,
  roundMoney,
  roundExact,
  calculateBudgetReward
} from "../models.js";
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
import { releaseMatureEarningsForUser } from "../services/walletService.js";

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
  if (snap.empty) return;

  const botInfo = await telegramApi("getMe");
  const BATCH_SIZE = 15;

  for (let i = 0; i < snap.docs.length; i += BATCH_SIZE) {
    const batch = snap.docs.slice(i, i + BATCH_SIZE);
    await Promise.allSettled(
      batch.map(async (doc) => {
        const ch = doc.data();
        if (!ch.chatId) return;
        try {
          const {
            chatInfo,
            subscribers: subsCount,
            botHasAdmin: hasAdmin,
            photoUrl
          } = await fetchTelegramChannelSnapshot(
            ch.chatId,
            botInfo.id,
            ch.photoUrl || ""
          );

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
      })
    );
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
    if (!dueTime || new Date(dueTime) > now) continue;

    // قفل ذري لمنع تفعيل ونشر نفس الحملة المجدولة مرتين في حال تزامن العمليات
    let claimedActivation = false;
    try {
      claimedActivation = await db.runTransaction(async (tx) => {
        const freshSnap = await tx.get(campDoc.ref);
        if (!freshSnap.exists) return false;
        const freshData = freshSnap.data() || {};
        if (String(freshData.status || "").toLowerCase() !== "scheduled") {
          return false;
        }
        const freshDue = freshData.scheduledAt || freshData.scheduleAt;
        if (!freshDue || new Date(freshDue) > new Date()) {
          return false;
        }
        tx.update(campDoc.ref, {
          status: "active",
          updatedAt: Date.now()
        });
        return true;
      });
    } catch {
      claimedActivation = false;
    }

    if (claimedActivation) {
      const freshDoc = await campDoc.ref.get();
      await dispatchCampaign(freshDoc);
    }
  }
}

function parseReleaseAtMs(releaseAt) {
  if (!releaseAt) return NaN;
  if (typeof releaseAt === "number") return releaseAt;
  if (typeof releaseAt?.toMillis === "function") return releaseAt.toMillis();
  if (releaseAt instanceof Date) return releaseAt.getTime();
  return new Date(releaseAt).getTime();
}

export async function releaseAllDueMatureEarnings() {
  const nowMs = Date.now();
  const unreleasedSnap = await collections.earningHolds
    .where("released", "==", false)
    .get();

  if (unreleasedSnap.empty) return { releasedUsersCount: 0 };

  const uniqueUserIds = new Set();
  for (const docSnap of unreleasedSnap.docs) {
    const data = docSnap.data() || {};
    const releaseAtMs = parseReleaseAtMs(data.releaseAt);
    if (!Number.isFinite(releaseAtMs) || releaseAtMs > nowMs) continue;

    const uid = String(data.userId || "").trim();
    if (uid) uniqueUserIds.add(uid);
  }

  let releasedUsersCount = 0;
  for (const uid of uniqueUserIds) {
    try {
      await releaseMatureEarningsForUser(uid);
      releasedUsersCount += 1;
    } catch (err) {
      console.error(
        `[releaseAllDueMatureEarnings Error] (${uid}):`,
        err?.message || err
      );
    }
  }

  return { releasedUsersCount };
}

export async function unlockExhaustedCampaignBudgetRewards() {
  const campaignsSnap = await collections.campaigns
    .where("budgetRewardStatus", "==", BUDGET_REWARD_STATUS.PENDING)
    .get();
  let unlockedCount = 0;

  for (const campDoc of campaignsSnap.docs) {
    const campRef = campDoc.ref;
    const initialData = campDoc.data() || {};
    const initBudget = roundMoney(
      initialData.budgetUsd ?? initialData.totalBudget ?? initialData.budget ?? 0
    );
    const initSpent = roundMoney(
      initialData.spentUsd ?? initialData.spentBudget ?? initialData.spentAmount ?? 0
    );
    const initRemaining = roundMoney(
      initialData.remainingBudgetUsd ??
        initialData.remainingBudget ??
        Math.max(0, initBudget - initSpent)
    );

    const initExhausted =
      initBudget > 0 && (initRemaining <= 0 || initSpent >= initBudget);
    const initStatus = Object.values(BUDGET_REWARD_STATUS).includes(
      initialData.budgetRewardStatus
    )
      ? initialData.budgetRewardStatus
      : initialData.budgetRewardClaimed === true
        ? BUDGET_REWARD_STATUS.CLAIMED
        : BUDGET_REWARD_STATUS.PENDING;

    if (!initExhausted || initStatus !== BUDGET_REWARD_STATUS.PENDING) {
      continue;
    }

    let notificationPayload = null;

    try {
      await db.runTransaction(async (tx) => {
        const freshSnap = await tx.get(campRef);
        if (!freshSnap.exists) return;

        const freshData = freshSnap.data() || {};
        const budgetUsd = roundMoney(
          freshData.budgetUsd ?? freshData.totalBudget ?? freshData.budget ?? 0
        );
        const spentUsd = roundMoney(
          freshData.spentUsd ?? freshData.spentBudget ?? freshData.spentAmount ?? 0
        );
        const remainingBudgetUsd = roundMoney(
          freshData.remainingBudgetUsd ??
            freshData.remainingBudget ??
            Math.max(0, budgetUsd - spentUsd)
        );

        const isBudgetExhausted =
          budgetUsd > 0 && (remainingBudgetUsd <= 0 || spentUsd >= budgetUsd);

        const currentStatus = Object.values(BUDGET_REWARD_STATUS).includes(
          freshData.budgetRewardStatus
        )
          ? freshData.budgetRewardStatus
          : freshData.budgetRewardClaimed === true || freshData.budgetRewardClaimedAt
            ? BUDGET_REWARD_STATUS.CLAIMED
            : BUDGET_REWARD_STATUS.PENDING;

        if (!isBudgetExhausted || currentStatus !== BUDGET_REWARD_STATUS.PENDING) {
          return;
        }

        const rewardCalc = calculateBudgetReward(budgetUsd, spentUsd, true);
        const rewardRate = roundExact(
          freshData.budgetRewardRate ?? rewardCalc.rewardRate,
          4
        );
        const rewardPercentage = Number(
          freshData.budgetRewardPercentage ?? rewardCalc.rewardPercentage
        );
        const rewardAmountUsd = roundMoney(
          freshData.budgetRewardAmountUsd ?? roundMoney(budgetUsd * rewardRate)
        );

        if (rewardAmountUsd <= 0) return;

        const advertiserId = String(
          freshData.advertiserId ?? freshData.advertiserTelegramId ?? ""
        ).trim();
        const nowIso = new Date().toISOString();

        let advertiserRef = null;
        let advertiserSnap = null;
        if (advertiserId) {
          advertiserRef = collections.users.doc(advertiserId);
          advertiserSnap = await tx.get(advertiserRef);
        }

        tx.update(campRef, {
          budgetRewardTierId: String(freshData.budgetRewardTierId || rewardCalc.tierId),
          budgetRewardRate: rewardRate,
          budgetRewardPercentage: rewardPercentage,
          budgetRewardAmountUsd: rewardAmountUsd,
          budgetRewardStatus: BUDGET_REWARD_STATUS.CLAIMABLE,
          updatedAt: Date.now()
        });

        if (advertiserRef && advertiserSnap?.exists) {
          const advData = advertiserSnap.data() || {};
          tx.update(advertiserRef, {
            claimableBudgetRewardsUsd: roundMoney(
              Number(advData.claimableBudgetRewardsUsd || 0) + rewardAmountUsd
            ),
            updatedAt: nowIso
          });
        }

        if (advertiserId) {
          notificationPayload = {
            advertiserId,
            campaignTitle: String(freshData.title || campDoc.id).trim(),
            budgetUsd,
            rewardPercentage,
            rewardAmountUsd
          };
        }
      });

      if (notificationPayload) {
        unlockedCount += 1;
        await sendSystemNotification(
          notificationPayload.advertiserId,
          "مكافأة استهلاك الميزانية جاهزة للمطالبة! 🎉",
          `تهانينا! تم استهلاك ميزانية حملتك "${notificationPayload.campaignTitle}" ($${notificationPayload.budgetUsd.toFixed(2)}) بالكامل. أصبحت مكافأتك بنسبة ${notificationPayload.rewardPercentage}% وقيمتها $${notificationPayload.rewardAmountUsd.toFixed(2)} جاهزة للمطالبة وإضافتها إلى رصيدك الإعلاني.`,
          "reward"
        );
      }
    } catch (err) {
      console.error(
        `[unlockExhaustedCampaignBudgetRewards Error] (${campDoc.id}):`,
        err?.message || err
      );
    }
  }

  return { unlockedCount };
}

export async function runFullMonitoringCycle() {
  await monitorAllChannelsPermissions();
  await activateDueScheduledCampaigns();
  const settleResult = await syncViewsAndSettle();
  const releaseResult = await releaseAllDueMatureEarnings();
  const rewardResult = await unlockExhaustedCampaignBudgetRewards();
  return {
    ...settleResult,
    releasedUsersCount: releaseResult?.releasedUsersCount || 0,
    unlockedRewardsCount: rewardResult?.unlockedCount || 0
  };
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
    await releaseAllDueMatureEarnings();
    await unlockExhaustedCampaignBudgetRewards();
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
    releasedUsersCount: viewSync.releasedUsersCount,
    unlockedRewardsCount: viewSync.unlockedRewardsCount,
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
// يستورد من: node-cron و../models.js و../config/envConfig.js و../config/firebaseConfig.js و../bot/telegramBot.js و../bot/botNotifications.js و../services/channelService.js و../services/campaignService.js و../services/walletService.js.
// يصدّر: getLastSyncTimestamp, setLastSyncTimestamp, isForceSyncRequested, monitorAllChannelsPermissions, activateDueScheduledCampaigns, releaseAllDueMatureEarnings, unlockExhaustedCampaignBudgetRewards, runFullMonitoringCycle, triggerPassiveMonitoringIfDue, cronSyncHandler, startReleaseEarningsJob, config.
// يرتبط بـ: bot/botCommands.js وroutes/appRoutes.js وroutes/walletRoutes.js وroutes/channelRoutes.js وroutes/campaignRoutes.js وroutes/supportRoutes.js وroutes/adminRoutes.js وserver.js.
