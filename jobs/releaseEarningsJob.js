import cron from "node-cron";
import {
  CONFIG,
  BUDGET_REWARD_STATUS,
  roundMoney,
  roundExact,
  calculateBudgetReward,
  mapChannelRow,
  mapCampaignRow,
  mapPostLogRow,
  mapUserRow
} from "../models.js";
import {
  AUTO_SYNC_INTERVAL_MS,
  BOT_TOKEN,
  BOT_USERNAME,
  config
} from "../config/envConfig.js";
import { query, withTransaction, Tables } from "../config/neonConfig.js";
import { telegramApi } from "../bot/telegramBot.js";
import { sendSystemNotification } from "../bot/botNotifications.js";
import { fetchTelegramChannelSnapshot } from "../services/channelService.js";
import {
  dispatchCampaign,
  syncViewsAndSettle,
  isBotSentCampaignPost
} from "../services/campaignService.js";
import { releaseMatureEarningsForUser } from "../services/walletService.js";

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

const HARD_MIN_INTERVAL_MS = 120 * 1000;
const CHANNELS_QUERY_LIMIT = 50;
const SCHEDULED_CAMPAIGNS_QUERY_LIMIT = 25;
const PENDING_REWARDS_QUERY_LIMIT = 25;

let inMemoryLastSyncAt = 0;
let passiveCycleInFlight = false;
let cronJobStarted = false;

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

function hasEditViolationOrDisqualification(record = {}) {
  const statusLower = String(record?.status || "").trim().toLowerCase();
  const extra = record?.extra && typeof record.extra === "object" ? record.extra : {};
  const violationCount = Number(record?.violationCount ?? extra?.violationCount ?? 0);
  const violationsArr = Array.isArray(record?.editViolations)
    ? record.editViolations
    : Array.isArray(extra?.editViolations)
      ? extra.editViolations
      : [];

  return (
    statusLower === "violated" ||
    statusLower === "rejected" ||
    statusLower === "edited_violation" ||
    Boolean(record?.earningsBlocked ?? extra?.earningsBlocked) ||
    Boolean(record?.editViolationDetected ?? extra?.editViolationDetected) ||
    Boolean(record?.violationStatus ?? extra?.violationStatus) ||
    violationCount > 0 ||
    violationsArr.length > 0
  );
}

export async function canReleaseCampaignPostEarnings(holdRowOrSourceId, client = null) {
  const rawSourceId =
    typeof holdRowOrSourceId === "string"
      ? holdRowOrSourceId
      : String(
          holdRowOrSourceId?.source_id ??
            holdRowOrSourceId?.sourceId ??
            holdRowOrSourceId?.post_log_id ??
            holdRowOrSourceId?.postLogId ??
            holdRowOrSourceId?.campaign_id ??
            holdRowOrSourceId?.campaignId ??
            ""
        );

  const sourceId = String(rawSourceId || "").trim();
  if (!sourceId) {
    return { allowed: true, reason: "no_source_id", postLog: null };
  }

  let postLogRow = null;
  const byIdRes = await query(
    `SELECT * FROM ${Tables.POST_LOGS} WHERE id = $1 LIMIT 1`,
    [sourceId],
    client
  );

  if (byIdRes.rows && byIdRes.rows.length > 0) {
    postLogRow = byIdRes.rows[0];
  } else {
    const byCampaignRes = await query(
      `SELECT * FROM ${Tables.POST_LOGS}
       WHERE campaign_id = $1
       ORDER BY updated_at DESC NULLS LAST, created_at DESC NULLS LAST
       LIMIT 20`,
      [sourceId],
      client
    );
    if (byCampaignRes.rows && byCampaignRes.rows.length > 0) {
      for (const row of byCampaignRes.rows) {
        const mapped = mapPostLogRow(row);
        const extra = parseJsonSafe(row.extra, {});
        if (hasEditViolationOrDisqualification({ ...mapped, extra })) {
          postLogRow = row;
          break;
        }
      }
      if (!postLogRow) {
        postLogRow = byCampaignRes.rows[0];
      }
    }
  }

  if (!postLogRow) {
    return { allowed: true, reason: "no_post_log_found", postLog: null };
  }

  const mappedLog = mapPostLogRow(postLogRow);
  const extra = parseJsonSafe(postLogRow.extra, {});
  const mergedLog = { ...mappedLog, extra };

  let botSent =
    extra?.sentByBot === true ||
    mappedLog?.sentByBot === true ||
    Boolean(extra?.originalPostSnapshot) ||
    Boolean(mappedLog?.originalPostSnapshot);

  if (!botSent && mergedLog.chatId && mergedLog.messageId) {
    const matchRes = await isBotSentCampaignPost(mergedLog.chatId, mergedLog.messageId);
    botSent = Boolean(matchRes?.matched);
  }

  if (!botSent) {
    return { allowed: true, reason: "not_bot_sent_post", postLog: mergedLog };
  }

  if (hasEditViolationOrDisqualification(mergedLog)) {
    return {
      allowed: false,
      reason: "bot_campaign_post_edit_violation",
      postLog: mergedLog
    };
  }

  return {
    allowed: true,
    reason: "clean_bot_campaign_post",
    postLog: mergedLog
  };
}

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

function parseDueTimestamp(value) {
  if (value === null || value === undefined || value === "") return NaN;
  if (typeof value === "number") return Number.isFinite(value) ? value : NaN;
  const num = Number(value);
  if (Number.isFinite(num) && String(value).trim() !== "") return num;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : NaN;
}

function isCampaignDueNow(camp, nowMs = Date.now()) {
  const dueRaw = camp?.scheduledAt ?? camp?.scheduleAt ?? camp?.scheduled_at ?? camp?.schedule_at;
  const dueMs = parseDueTimestamp(dueRaw);
  return Number.isFinite(dueMs) && dueMs <= nowMs;
}

function isCampaignBudgetExhausted(camp) {
  const budgetUsd = roundMoney(camp?.budgetUsd ?? camp?.budget_usd ?? camp?.budget ?? 0);
  const spentUsd = roundMoney(camp?.spentUsd ?? camp?.spent_usd ?? camp?.spent ?? 0);
  const remainingBudgetUsd = roundMoney(
    camp?.remainingBudgetUsd ??
      camp?.remaining_budget_usd ??
      camp?.remaining_budget ??
      Math.max(0, budgetUsd - spentUsd)
  );
  return budgetUsd > 0 && (remainingBudgetUsd <= 0 || spentUsd >= budgetUsd);
}

export async function monitorAllChannelsPermissions() {
  if (!BOT_TOKEN) return;
  const res = await query(
    `SELECT id, chat_id, title, photo_url, subscribers, bot_has_admin, bot_is_admin,
            permissions_verified, status, owner_id, owner_telegram_id, updated_at
     FROM ${Tables.CHANNELS}
     LIMIT $1`,
    [CHANNELS_QUERY_LIMIT]
  );
  if (res.rows.length === 0) return;

  const botInfo = await telegramApi("getMe");
  const BATCH_SIZE = 15;
  const nowTs = Date.now();

  for (let i = 0; i < res.rows.length; i += BATCH_SIZE) {
    const batch = res.rows.slice(i, i + BATCH_SIZE);
    await Promise.allSettled(
      batch.map(async (row) => {
        const ch = mapChannelRow(row);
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

          const nextTitle = chatInfo.title || ch.title || "";
          const nextPhotoUrl = photoUrl || ch.photoUrl || "";
          const nextSubscribers = Number(subsCount ?? 0);
          const prevTitle = ch.title || "";
          const prevPhotoUrl = ch.photoUrl || "";
          const prevSubscribers = Number(ch.subscribers ?? 0);
          const prevHasAdmin = Boolean(ch.botHasAdmin);
          const prevIsAdmin = Boolean(ch.botIsAdmin);

          const hasChanged =
            nextTitle !== prevTitle ||
            nextPhotoUrl !== prevPhotoUrl ||
            nextSubscribers !== prevSubscribers ||
            prevHasAdmin !== hasAdmin ||
            prevIsAdmin !== hasAdmin ||
            ch.status !== nextStatus;

          if (hasChanged) {
            await query(
              `UPDATE ${Tables.CHANNELS}
               SET title = $2,
                   photo_url = $3,
                   subscribers = $4,
                   bot_has_admin = $5,
                   permissions_verified = $5,
                   status = $6,
                   updated_at = $7
               WHERE id = $1`,
              [ch.id, nextTitle, nextPhotoUrl, nextSubscribers, hasAdmin, nextStatus, nowTs]
            );
          }

          const ownerId = ch.ownerId || ch.ownerTelegramId;
          if (!hasAdmin && ch.status !== "permission_lost" && ownerId) {
            await sendSystemNotification(
              ownerId,
              "انقطاع صلاحيات البوت في TG-Ads",
              `تم رصد فقدان صلاحية النشر للبوت @${BOT_USERNAME} في القناة "${ch.title}".`,
              "permission_lost"
            );
          }
        } catch {
          const alreadyLost =
            ch.status === "permission_lost" &&
            ch.botHasAdmin === false &&
            ch.botIsAdmin === false;

          if (!alreadyLost) {
            await query(
              `UPDATE ${Tables.CHANNELS}
               SET bot_has_admin = FALSE,
                   permissions_verified = FALSE,
                   status = 'permission_lost',
                   updated_at = $2
               WHERE id = $1`,
              [ch.id, nowTs]
            );
          }
        }
      })
    );
  }
}

export async function activateDueScheduledCampaigns() {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const schedRes = await query(
    `SELECT * FROM ${Tables.CAMPAIGNS}
     WHERE LOWER(COALESCE(status, '')) = 'scheduled'
       AND (
         (scheduled_at IS NOT NULL AND scheduled_at::text <> '' AND scheduled_at::timestamptz <= $1::timestamptz)
         OR (schedule_at IS NOT NULL AND schedule_at::text <> '' AND schedule_at::timestamptz <= $1::timestamptz)
       )
     LIMIT $2`,
    [nowIso, SCHEDULED_CAMPAIGNS_QUERY_LIMIT]
  );

  if (schedRes.rows.length === 0) return;

  for (const row of schedRes.rows) {
    const camp = mapCampaignRow(row);
    if (!isCampaignDueNow(camp, Date.now())) continue;

    let activatedCampaign = null;
    try {
      activatedCampaign = await withTransaction(async (client) => {
        const updatedRes = await query(
          `UPDATE ${Tables.CAMPAIGNS}
           SET status = 'active', updated_at = $2
           WHERE id = $1 AND LOWER(COALESCE(status, '')) = 'scheduled'
           RETURNING *`,
          [camp.id, Date.now()],
          client
        );
        if (updatedRes.rows.length === 0) return null;

        const freshData = mapCampaignRow(updatedRes.rows[0]);
        if (!isCampaignDueNow(freshData, Date.now())) {
          throw new Error("CAMPAIGN_NOT_YET_DUE");
        }
        return freshData;
      });
    } catch {
      activatedCampaign = null;
    }

    if (activatedCampaign) {
      await dispatchCampaign(activatedCampaign);
    }
  }
}

export async function releaseAllDueMatureEarnings() {
  const nowIso = new Date().toISOString();
  const dueRes = await query(
    `SELECT DISTINCT user_id FROM ${Tables.EARNING_HOLDS}
     WHERE released = FALSE AND release_at <= $1::timestamptz
     LIMIT 50`,
    [nowIso]
  );

  if (dueRes.rows.length === 0) return { releasedUsersCount: 0, skippedViolatedHoldsCount: 0 };

  let releasedUsersCount = 0;
  let skippedViolatedHoldsCount = 0;

  for (const row of dueRes.rows) {
    const uid = String(row.user_id || "").trim();
    if (!uid) continue;
    try {
      const holdsRes = await query(
        `SELECT * FROM ${Tables.EARNING_HOLDS}
         WHERE user_id = $1 AND released = FALSE AND release_at <= $2::timestamptz`,
        [uid, nowIso]
      );

      let hasEligibleHold = false;
      for (const hRow of holdsRes.rows) {
        const check = await canReleaseCampaignPostEarnings(hRow);
        if (check.allowed) {
          hasEligibleHold = true;
        } else {
          skippedViolatedHoldsCount += 1;
        }
      }

      if (!hasEligibleHold) {
        continue;
      }

      const res = await releaseMatureEarningsForUser(uid);
      if (res?.releasedHoldsCount > 0) {
        releasedUsersCount += 1;
      }
    } catch (err) {
      console.error(
        `[TG-Ads releaseAllDueMatureEarnings Error] (${uid}):`,
        err?.message || err
      );
    }
  }

  return { releasedUsersCount, skippedViolatedHoldsCount };
}

export async function unlockExhaustedCampaignBudgetRewards() {
  const campRes = await query(
    `SELECT * FROM ${Tables.CAMPAIGNS}
     WHERE budget_reward_status = $1
       AND COALESCE(budget_usd, budget, 0)::numeric > 0
       AND (
         COALESCE(remaining_budget_usd, remaining_budget, COALESCE(budget_usd, budget, 0)::numeric - COALESCE(spent_usd, spent, 0)::numeric)::numeric <= 0
         OR COALESCE(spent_usd, spent, 0)::numeric >= COALESCE(budget_usd, budget, 0)::numeric
       )
     LIMIT $2`,
    [BUDGET_REWARD_STATUS.PENDING, PENDING_REWARDS_QUERY_LIMIT]
  );

  if (campRes.rows.length === 0) return { unlockedCount: 0 };

  let unlockedCount = 0;

  for (const row of campRes.rows) {
    const initialData = mapCampaignRow(row);
    const initBudget = roundMoney(initialData.budgetUsd ?? 0);
    const initSpent = roundMoney(initialData.spentUsd ?? 0);

    const initExhausted = isCampaignBudgetExhausted(initialData);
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

    const releaseCheck = await canReleaseCampaignPostEarnings(initialData.id);
    if (!releaseCheck.allowed) {
      continue;
    }

    const initRewardCalc = calculateBudgetReward(initBudget, initSpent, true);
    const initRewardRate = roundExact(
      initialData.budgetRewardRate ?? initRewardCalc.rewardRate,
      4
    );
    const initRewardAmountUsd = roundMoney(
      initialData.budgetRewardAmountUsd ?? roundMoney(initBudget * initRewardRate)
    );
    if (initRewardAmountUsd <= 0) continue;

    let notificationPayload = null;

    try {
      await withTransaction(async (client) => {
        const freshRes = await query(
          `SELECT * FROM ${Tables.CAMPAIGNS} WHERE id = $1 FOR UPDATE`,
          [initialData.id],
          client
        );
        if (freshRes.rows.length === 0) return;

        const freshData = mapCampaignRow(freshRes.rows[0]);
        const budgetUsd = roundMoney(freshData.budgetUsd ?? 0);
        const spentUsd = roundMoney(freshData.spentUsd ?? 0);

        const isBudgetExhausted = isCampaignBudgetExhausted(freshData);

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

        const freshReleaseCheck = await canReleaseCampaignPostEarnings(freshData.id, client);
        if (!freshReleaseCheck.allowed) {
          return;
        }

        const rewardCalc = calculateBudgetReward(budgetUsd, spentUsd, true);
        const rewardRate = roundExact(freshData.budgetRewardRate ?? rewardCalc.rewardRate, 4);
        const rewardPercentage = Number(
          freshData.budgetRewardPercentage ?? rewardCalc.rewardPercentage
        );
        const rewardAmountUsd = roundMoney(
          freshData.budgetRewardAmountUsd ?? roundMoney(budgetUsd * rewardRate)
        );
        if (rewardAmountUsd <= 0) return;

        const advertiserId = String(freshData.advertiserId || "").trim();
        const nowIso = new Date().toISOString();
        const tierId = String(freshData.budgetRewardTierId || rewardCalc.tierId);

        const updatedCampRes = await query(
          `UPDATE ${Tables.CAMPAIGNS}
           SET budget_reward_tier_id = $2,
               budget_reward_rate = $3,
               budget_reward_percentage = $4,
               budget_reward_amount_usd = $5,
               budget_reward_status = $6,
               updated_at = $7
           WHERE id = $1 AND budget_reward_status = $8
           RETURNING id`,
          [
            initialData.id,
            tierId,
            rewardRate,
            rewardPercentage,
            rewardAmountUsd,
            BUDGET_REWARD_STATUS.CLAIMABLE,
            Date.now(),
            BUDGET_REWARD_STATUS.PENDING
          ],
          client
        );
        if (updatedCampRes.rows.length === 0) return;

        if (advertiserId) {
          const advRes = await query(
            `SELECT * FROM ${Tables.USERS} WHERE telegram_user_id = $1 FOR UPDATE`,
            [advertiserId],
            client
          );
          if (advRes.rows.length > 0) {
            const advData = mapUserRow(advRes.rows[0]);
            await query(
              `UPDATE ${Tables.USERS}
               SET claimable_budget_rewards_usd = $2,
                   updated_at = $3::timestamptz
               WHERE telegram_user_id = $1`,
              [
                advertiserId,
                roundMoney(Number(advData.claimableBudgetRewardsUsd || 0) + rewardAmountUsd),
                nowIso
              ],
              client
            );
          }

          notificationPayload = {
            advertiserId,
            campaignTitle: String(freshData.title || initialData.id).trim(),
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
        `[TG-Ads unlockExhaustedCampaignBudgetRewards Error] (${initialData.id}):`,
        err?.message || err
      );
    }
  }

  return { unlockedCount };
}

async function hasDuePassiveWork(nowIso, includeChannelPermissions) {
  const dueCheckRes = await query(
    `SELECT
       EXISTS(
         SELECT 1 FROM ${Tables.CAMPAIGNS}
         WHERE (
           LOWER(COALESCE(status, '')) = 'scheduled'
           AND (
             (scheduled_at IS NOT NULL AND scheduled_at::text <> '' AND scheduled_at::timestamptz <= $1::timestamptz)
             OR (schedule_at IS NOT NULL AND schedule_at::text <> '' AND schedule_at::timestamptz <= $1::timestamptz)
           )
         )
         OR LOWER(COALESCE(status, '')) = 'active'
         OR (
           budget_reward_status = $2
           AND COALESCE(budget_usd, budget, 0)::numeric > 0
           AND (
             COALESCE(remaining_budget_usd, remaining_budget, COALESCE(budget_usd, budget, 0)::numeric - COALESCE(spent_usd, spent, 0)::numeric)::numeric <= 0
             OR COALESCE(spent_usd, spent, 0)::numeric >= COALESCE(budget_usd, budget, 0)::numeric
           )
         )
       ) AS has_campaign_work,
       EXISTS(
         SELECT 1 FROM ${Tables.EARNING_HOLDS}
         WHERE released = FALSE AND release_at <= $1::timestamptz
       ) AS has_due_holds,
       ${
         includeChannelPermissions && BOT_TOKEN
           ? `EXISTS(SELECT 1 FROM ${Tables.CHANNELS}) AS has_channels`
           : `FALSE AS has_channels`
       }`,
    [nowIso, BUDGET_REWARD_STATUS.PENDING]
  );

  const row = dueCheckRes.rows[0] || {};
  return Boolean(row.has_campaign_work || row.has_due_holds || row.has_channels);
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
  const hardMinInterval = HARD_MIN_INTERVAL_MS;
  const effectiveIntervalMs = Math.max(
    hardMinInterval,
    Number(minIntervalMs) || AUTO_SYNC_INTERVAL_MS
  );

  if (!force && passiveCycleInFlight) return;
  if (!force && now - inMemoryLastSyncAt < hardMinInterval) return;
  if (!force && now - inMemoryLastSyncAt < effectiveIntervalMs) return;

  if (!force) {
    try {
      const lockRes = await query(
        `SELECT payload FROM ${Tables.SYSTEM_STATE} WHERE id = 'monitoring_lock' LIMIT 1`
      );
      const lockPayload = parseJsonSafe(lockRes.rows[0]?.payload, {});
      const lastRunAt = Number(lockPayload?.lastRunAt || 0);
      if (now - lastRunAt < effectiveIntervalMs) {
        inMemoryLastSyncAt = Math.max(inMemoryLastSyncAt, lastRunAt);
        return;
      }
    } catch {
      // تجاهل خطأ قراءة القفل والمتابعة مع الفحص الخفيف
    }

    try {
      const hasWork = await hasDuePassiveWork(
        new Date(now).toISOString(),
        includeChannelPermissions
      );
      if (!hasWork) {
        inMemoryLastSyncAt = now;
        return;
      }
    } catch {
      // في حال تعذر الفحص الخفيف لأي سبب، نسمح بالمتابعة الطبيعية دون تعطيل
    }
  }

  inMemoryLastSyncAt = now;
  await query(
    `INSERT INTO ${Tables.SYSTEM_STATE} (id, payload, updated_at)
     VALUES ('monitoring_lock', $1::jsonb, NOW())
     ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()`,
    [JSON.stringify({ lastRunAt: now })]
  ).catch(() => {});

  passiveCycleInFlight = true;
  try {
    await activateDueScheduledCampaigns();
    await syncViewsAndSettle();
    await releaseAllDueMatureEarnings();
    await unlockExhaustedCampaignBudgetRewards();
    if (includeChannelPermissions) {
      await monitorAllChannelsPermissions();
    }
  } catch (err) {
    console.error("[TG-Ads Passive Monitoring Error]:", err.message);
  } finally {
    passiveCycleInFlight = false;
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

  cron.schedule("*/2 * * * *", async () => {
    try {
      await triggerPassiveMonitoringIfDue({
        includeChannelPermissions: true,
        minIntervalMs: AUTO_SYNC_INTERVAL_MS
      });
    } catch (err) {
      console.error("[TG-Ads releaseEarningsJob cron error]:", err.message);
    }
  });
}

export { config };
