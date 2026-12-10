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
  isBotSentAdMessage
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

function hasEditViolationFlag(extra = {}, status = "") {
  const safeExtra = parseJsonSafe(extra, {});
  const statusLower = String(status || "").trim().toLowerCase();
  const violationCount = Number(safeExtra.editViolationCount || 0);
  const violationsArrLen = Array.isArray(safeExtra.editViolations)
    ? safeExtra.editViolations.length
    : 0;

  return Boolean(
    safeExtra.earningsBlocked === true ||
      safeExtra.earningsBlockedReason === "edited_channel_post_violation" ||
      safeExtra.violationStatus === "rejected_violation" ||
      statusLower === "rejected_violation" ||
      statusLower === "violated" ||
      violationCount > 0 ||
      violationsArrLen > 0
  );
}

export async function checkBotAdEditViolationForSource(sourceId, userId = "") {
  const safeSourceId = String(sourceId || "").trim();
  const safeUserId = String(userId || "").trim();

  if (!safeSourceId) {
    return { blocked: false, reason: null, details: null };
  }

  const logRes = await query(
    `SELECT id, campaign_id, channel_id, chat_id, message_id, status, extra
     FROM ${Tables.POST_LOGS}
     WHERE id = $1
     LIMIT 1`,
    [safeSourceId]
  );

  if (logRes.rows.length > 0) {
    const rawRow = logRes.rows[0];
    const logData = mapPostLogRow(rawRow);
    const extra = parseJsonSafe(rawRow.extra, {});

    if (hasEditViolationFlag(extra, logData.status)) {
      return {
        blocked: true,
        reason: "edited_channel_post_violation",
        details: {
          logId: logData.id,
          campaignId: logData.campaignId,
          channelId: logData.channelId,
          chatId: logData.chatId,
          messageId: logData.messageId,
          status: logData.status,
          violationCount:
            Number(extra.editViolationCount || 0) ||
            (Array.isArray(extra.editViolations) ? extra.editViolations.length : 1)
        }
      };
    }

    if (logData.chatId && logData.messageId && typeof isBotSentAdMessage === "function") {
      const botAdCheck = await isBotSentAdMessage(logData.chatId, logData.messageId);
      const checkExtra = botAdCheck?.extra || {};
      if (
        botAdCheck?.isBotAd &&
        hasEditViolationFlag(checkExtra, botAdCheck?.status || botAdCheck?.log?.status)
      ) {
        return {
          blocked: true,
          reason: "edited_channel_post_violation",
          details: {
            logId: logData.id,
            campaignId: logData.campaignId,
            channelId: logData.channelId,
            chatId: logData.chatId,
            messageId: logData.messageId,
            status: botAdCheck?.status || botAdCheck?.log?.status || "rejected_violation"
          }
        };
      }
    }
  }

  const campaignCandidateId =
    logRes.rows[0]?.campaign_id ||
    (safeSourceId.includes("_") ? safeSourceId.split("_")[0] : safeSourceId);

  if (campaignCandidateId) {
    const campLogsRes = await query(
      `SELECT id, campaign_id, channel_id, chat_id, message_id, status, extra
       FROM ${Tables.POST_LOGS}
       WHERE campaign_id = $1
       LIMIT 200`,
      [String(campaignCandidateId).trim()]
    );

    for (const row of campLogsRes.rows) {
      const logData = mapPostLogRow(row);
      const extra = parseJsonSafe(row.extra, {});
      const publisherId = String(
        extra.publisherId || extra.ownerId || extra.ownerTelegramId || ""
      ).trim();

      if (hasEditViolationFlag(extra, logData.status)) {
        if (!safeUserId || !publisherId || publisherId === safeUserId) {
          return {
            blocked: true,
            reason: "campaign_ad_edit_violation",
            details: {
              logId: logData.id,
              campaignId: logData.campaignId,
              channelId: logData.channelId,
              chatId: logData.chatId,
              messageId: logData.messageId,
              status: logData.status
            }
          };
        }
      }
    }
  }

  return { blocked: false, reason: null, details: null };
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
  const dueRaw =
    camp?.scheduledAt ??
    camp?.scheduleAt ??
    camp?.scheduled_at ??
    camp?.schedule_at ??
    camp?.stats?.scheduledAt;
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
        } catch (chErr) {
          console.warn(
            `[TG-Ads monitorAllChannelsPermissions error] (channel=${ch.id}, chat=${ch.chatId}):`,
            chErr?.message || chErr
          );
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
         scheduled_at IS NULL
         OR scheduled_at::text = ''
         OR scheduled_at::timestamptz <= $1::timestamptz
         OR schedule_at::timestamptz <= $1::timestamptz
       )
     LIMIT $2`,
    [nowIso, SCHEDULED_CAMPAIGNS_QUERY_LIMIT]
  );

  if (schedRes.rows.length === 0) {
    return { activatedCount: 0, dispatchedCount: 0, results: [] };
  }

  let activatedCount = 0;
  let dispatchedCount = 0;
  const results = [];

  for (const row of schedRes.rows) {
    const camp = mapCampaignRow(row);
    const dueRaw =
      camp?.scheduledAt ??
      camp?.scheduleAt ??
      camp?.scheduled_at ??
      camp?.schedule_at ??
      camp?.stats?.scheduledAt;
    const hasExplicitDueDate =
      dueRaw !== null && dueRaw !== undefined && String(dueRaw).trim() !== "";
    if (hasExplicitDueDate && !isCampaignDueNow(camp, Date.now())) {
      continue;
    }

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
        const freshDueRaw =
          freshData?.scheduledAt ??
          freshData?.scheduleAt ??
          freshData?.scheduled_at ??
          freshData?.schedule_at ??
          freshData?.stats?.scheduledAt;
        const freshHasDueDate =
          freshDueRaw !== null &&
          freshDueRaw !== undefined &&
          String(freshDueRaw).trim() !== "";
        if (freshHasDueDate && !isCampaignDueNow(freshData, Date.now())) {
          throw new Error("CAMPAIGN_NOT_YET_DUE");
        }
        return freshData;
      });
    } catch (actErr) {
      if (actErr?.message === "CAMPAIGN_NOT_YET_DUE") {
        continue;
      }
      const errMsg = actErr?.message || String(actErr);
      console.error(
        `[TG-Ads activateDueScheduledCampaigns activation error] (campaign=${camp.id}):`,
        errMsg
      );
      results.push({
        campaignId: camp.id,
        activated: false,
        reason: "activation_failed",
        error: errMsg
      });
      continue;
    }

    if (activatedCampaign) {
      activatedCount += 1;
      try {
        const dispatchSummary = await dispatchCampaign(activatedCampaign);
        const publishedCount = Number(dispatchSummary?.publishedChannelsCount ?? 0);
        if (publishedCount > 0) {
          dispatchedCount += 1;
        } else if (dispatchSummary?.error) {
          console.warn(
            `[TG-Ads activateDueScheduledCampaigns dispatch notice] (campaign=${activatedCampaign.id}, reason=${dispatchSummary.reason}):`,
            dispatchSummary.error
          );
        }
        results.push({
          campaignId: activatedCampaign.id,
          activated: true,
          dispatchSummary
        });
      } catch (dispErr) {
        const errMsg = dispErr?.message || String(dispErr);
        console.error(
          `[TG-Ads activateDueScheduledCampaigns dispatchCampaign error] (campaign=${activatedCampaign.id}):`,
          errMsg
        );
        results.push({
          campaignId: activatedCampaign.id,
          activated: true,
          reason: "dispatch_error",
          error: errMsg
        });
      }
    }
  }

  return { activatedCount, dispatchedCount, results };
}

export async function releaseAllDueMatureEarnings() {
  const nowIso = new Date().toISOString();
  const dueRes = await query(
    `SELECT DISTINCT user_id FROM ${Tables.EARNING_HOLDS}
     WHERE released = FALSE AND release_at <= $1::timestamptz
     LIMIT 50`,
    [nowIso]
  );

  if (dueRes.rows.length === 0) {
    return { releasedUsersCount: 0, skippedViolatedHoldsCount: 0 };
  }

  let releasedUsersCount = 0;
  let skippedViolatedHoldsCount = 0;

  for (const row of dueRes.rows) {
    const uid = String(row.user_id || "").trim();
    if (!uid) continue;

    const dueHoldsRes = await query(
      `SELECT id, source_id, source_type
       FROM ${Tables.EARNING_HOLDS}
       WHERE user_id = $1 AND released = FALSE AND release_at <= $2::timestamptz
       LIMIT 200`,
      [uid, nowIso]
    );

    let hasEligibleHoldForUser = false;
    for (const holdRow of dueHoldsRes.rows) {
      const violationCheck = await checkBotAdEditViolationForSource(
        holdRow.source_id,
        uid
      );
      if (violationCheck.blocked) {
        skippedViolatedHoldsCount += 1;
        console.warn(
          `[TG-Ads releaseAllDueMatureEarnings skipped violated hold] (user=${uid}, hold=${holdRow.id}, source=${holdRow.source_id}, reason=${violationCheck.reason})`
        );
      } else {
        hasEligibleHoldForUser = true;
      }
    }

    if (!hasEligibleHoldForUser) {
      continue;
    }

    try {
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

export async function hasDuePassiveWork(nowIso, includeChannelPermissions = false) {
  const effectiveNowIso = nowIso || new Date().toISOString();
  const dueCheckRes = await query(
    `SELECT
       EXISTS(
         SELECT 1 FROM ${Tables.CAMPAIGNS}
         WHERE (
           LOWER(COALESCE(status, '')) = 'scheduled'
           AND (
             scheduled_at IS NULL
             OR scheduled_at::text = ''
             OR scheduled_at::timestamptz <= $1::timestamptz
             OR schedule_at::timestamptz <= $1::timestamptz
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
         SELECT 1 FROM ${Tables.POST_LOGS}
         WHERE LOWER(COALESCE(status, '')) = 'published'
       ) AS has_published_posts,
       EXISTS(
         SELECT 1 FROM ${Tables.EARNING_HOLDS}
         WHERE released = FALSE AND release_at <= $1::timestamptz
       ) AS has_due_holds,
       ${
         includeChannelPermissions && BOT_TOKEN
           ? `EXISTS(SELECT 1 FROM ${Tables.CHANNELS}) AS has_channels`
           : `FALSE AS has_channels`
       }`,
    [effectiveNowIso, BUDGET_REWARD_STATUS.PENDING]
  );

  const row = dueCheckRes.rows[0] || {};
  return Boolean(
    row.has_campaign_work ||
      row.has_published_posts ||
      row.has_due_holds ||
      row.has_channels
  );
}

export async function runFullMonitoringCycle() {
  await monitorAllChannelsPermissions();
  const schedResult = await activateDueScheduledCampaigns();
  const settleResult = await syncViewsAndSettle();
  const releaseResult = await releaseAllDueMatureEarnings();
  const rewardResult = await unlockExhaustedCampaignBudgetRewards();
  return {
    ...settleResult,
    activatedCampaignsCount: schedResult?.activatedCount || 0,
    dispatchedCampaignsCount: schedResult?.dispatchedCount || 0,
    releasedUsersCount: releaseResult?.releasedUsersCount || 0,
    skippedViolatedHoldsCount: releaseResult?.skippedViolatedHoldsCount || 0,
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

  if (passiveCycleInFlight) {
    return { skipped: true, reason: "cycle_in_flight" };
  }
  if (!force && now - inMemoryLastSyncAt < hardMinInterval) {
    return { skipped: true, reason: "hard_min_interval" };
  }
  if (!force && now - inMemoryLastSyncAt < effectiveIntervalMs) {
    return { skipped: true, reason: "interval_not_elapsed" };
  }

  let sharedLockLastRunAt = 0;
  if (!force) {
    try {
      const lockRes = await query(
        `SELECT payload FROM ${Tables.SYSTEM_STATE} WHERE id = 'monitoring_lock' LIMIT 1`
      );
      const lockPayload = parseJsonSafe(lockRes.rows[0]?.payload, {});
      sharedLockLastRunAt = Number(lockPayload?.lastRunAt || 0);
      if (now - sharedLockLastRunAt < effectiveIntervalMs) {
        inMemoryLastSyncAt = Math.max(inMemoryLastSyncAt, sharedLockLastRunAt);
        return { skipped: true, reason: "shared_lock_active" };
      }
    } catch (lockErr) {
      console.warn(
        "[TG-Ads triggerPassiveMonitoringIfDue lock check warning]:",
        lockErr?.message || lockErr
      );
    }

    try {
      const hasWork = await hasDuePassiveWork(
        new Date(now).toISOString(),
        includeChannelPermissions
      );
      if (!hasWork) {
        inMemoryLastSyncAt = now;
        await query(
          `INSERT INTO ${Tables.SYSTEM_STATE} (id, payload, updated_at)
           VALUES ('monitoring_lock', $1::jsonb, NOW())
           ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()`,
          [JSON.stringify({ lastRunAt: now })]
        ).catch(() => {});
        return { skipped: true, reason: "no_due_work" };
      }
    } catch (workErr) {
      console.warn(
        "[TG-Ads triggerPassiveMonitoringIfDue hasDuePassiveWork warning]:",
        workErr?.message || workErr
      );
    }
  }

  passiveCycleInFlight = true;
  try {
    const schedResult = await activateDueScheduledCampaigns();
    const settleResult = await syncViewsAndSettle();
    const releaseResult = await releaseAllDueMatureEarnings();
    const rewardResult = await unlockExhaustedCampaignBudgetRewards();
    if (includeChannelPermissions) {
      await monitorAllChannelsPermissions();
    }

    const completedAt = Date.now();
    inMemoryLastSyncAt = completedAt;
    await query(
      `INSERT INTO ${Tables.SYSTEM_STATE} (id, payload, updated_at)
       VALUES ('monitoring_lock', $1::jsonb, NOW())
       ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()`,
      [JSON.stringify({ lastRunAt: completedAt })]
    ).catch((lockWriteErr) => {
      console.warn(
        "[TG-Ads triggerPassiveMonitoringIfDue lock update warning]:",
        lockWriteErr?.message || lockWriteErr
      );
    });

    return {
      skipped: false,
      activatedCampaignsCount: schedResult?.activatedCount || 0,
      dispatchedCampaignsCount: schedResult?.dispatchedCount || 0,
      syncedLogs: settleResult?.syncedLogs || 0,
      releasedUsersCount: releaseResult?.releasedUsersCount || 0,
      skippedViolatedHoldsCount: releaseResult?.skippedViolatedHoldsCount || 0,
      unlockedRewardsCount: rewardResult?.unlockedCount || 0
    };
  } catch (err) {
    console.error("[TG-Ads Passive Monitoring Error]:", err?.message || err);
    return {
      skipped: false,
      error: err?.message || String(err)
    };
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

  const viewSync = await runFullMonitoringCycle();
  inMemoryLastSyncAt = Date.now();
  res.json({
    ok: true,
    syncedLogs: viewSync.syncedLogs,
    activatedCampaignsCount: viewSync.activatedCampaignsCount,
    dispatchedCampaignsCount: viewSync.dispatchedCampaignsCount,
    releasedUsersCount: viewSync.releasedUsersCount,
    skippedViolatedHoldsCount: viewSync.skippedViolatedHoldsCount,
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
