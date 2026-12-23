// jobs/releaseEarningsJob.js
import cron from "node-cron";
import {
  CONFIG,
  BUDGET_REWARD_STATUS,
  roundMoney,
  roundExact,
  calculatePublisherCommission,
  calculateBudgetReward,
  mapChannelRow,
  mapCampaignRow,
  mapEarningHoldRow,
  mapUserRow
} from "../models.js";
import {
  AUTO_SYNC_INTERVAL_MS,
  BOT_TOKEN,
  BOT_USERNAME,
  CRON_SECRET,
  TG_RATE_LIMIT_CONFIG,
  config
} from "../config/envConfig.js";
import { query, withTransaction, Tables } from "../config/neonConfig.js";
import { telegramApi } from "../bot/telegramBot.js";
import { sendSystemNotification } from "../bot/botNotifications.js";
import { fetchTelegramChannelSnapshot } from "../services/channelService.js";
import {
  dispatchCampaign,
  syncViewsAndSettle
} from "../services/campaignService.js";
import {
  releaseMatureEarningsForUser,
  getUnifiedWalletBalance
} from "../services/walletService.js";
import { runChannelsSyncJob } from "./syncChannelsJob.js";

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

const HARD_MIN_INTERVAL_MS = 120 * 1000;
const PASSIVE_LOCK_STALE_MS = 90 * 1000;
const CHANNELS_QUERY_LIMIT = 50;
const SCHEDULED_CAMPAIGNS_QUERY_LIMIT = 25;
const PENDING_REWARDS_QUERY_LIMIT = 25;
const CHANNEL_BATCH_SIZE = 10;
const CHANNEL_BATCH_DELAY_MS = Math.max(
  100,
  Number(TG_RATE_LIMIT_CONFIG.batchDelayMs || 150)
);
const CHANNEL_RECHECK_MIN_INTERVAL_MS = 10 * 60 * 1000;
const CYCLE_TIME_BUDGET_MS = Math.max(
  10000,
  Number(TG_RATE_LIMIT_CONFIG.syncBudgetMs || 25000)
);

let inMemoryLastSyncAt = 0;
let inMemoryCycleStartedAt = 0;
let inMemoryLockWarnAt = 0;
let activePassiveRunPromise = null;
let activeFullCyclePromise = null;
let cronJobStarted = false;

const LOCK_WARN_COOLDOWN_MS = 5 * 60 * 1000;

function sleepMs(ms) {
  const delay = Math.max(0, Number(ms) || 0);
  return new Promise((resolve) => setTimeout(resolve, delay));
}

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

function isTransientChannelCheckError(err) {
  const code = String(err?.code || "").toUpperCase();
  if (code === "NOT_FOUND" || code === "BOT_REMOVED") return false;
  if (
    code === "ETIMEDOUT" ||
    code === "ECONNRESET" ||
    code === "ECONNREFUSED" ||
    code === "EAI_AGAIN" ||
    code === "ENOTFOUND" ||
    code === "ABORT_ERR" ||
    code === "TIMEOUT" ||
    code === "NETWORK_ERROR" ||
    code === "TELEGRAM_ERROR" ||
    code === "BOT_TOKEN_MISSING"
  ) {
    return true;
  }

  const msg = String(err?.message || "").toLowerCase();
  const isExplicitRemoval =
    err?.status === 403 ||
    msg.includes("bot was kicked") ||
    msg.includes("forbidden") ||
    msg.includes("chat not found") ||
    msg.includes("channel_invalid") ||
    msg.includes("user not found");

  if (isExplicitRemoval) return false;

  return (
    err?.name === "AbortError" ||
    /timeout|timed out|network|fetch failed|socket|econn|enotfound|eai_again|502|503|504|gateway|temporarily|unavailable/i.test(
      msg
    )
  );
}

function isExplicitChannelRemovalError(err) {
  if (isTransientChannelCheckError(err)) return false;
  const code = String(err?.code || "").toUpperCase();
  if (code === "NOT_FOUND" || code === "BOT_REMOVED") return true;
  const msg = String(err?.message || "").toLowerCase();
  return (
    err?.status === 403 ||
    err?.status === 404 ||
    msg.includes("bot was kicked") ||
    msg.includes("forbidden") ||
    msg.includes("chat not found") ||
    msg.includes("channel_invalid") ||
    msg.includes("user not found") ||
    msg.includes("member list is inaccessible")
  );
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

function isLockStale(startedAt, nowMs = Date.now()) {
  const startMs = Number(startedAt || 0);
  if (!Number.isFinite(startMs) || startMs <= 0) return true;
  return nowMs - startMs >= PASSIVE_LOCK_STALE_MS;
}

async function upsertMonitoringLockSafely(payload, nowMs = Date.now(), logWarning = false) {
  try {
    await query(
      `INSERT INTO ${Tables.SYSTEM_STATE} (id, payload, updated_at)
       VALUES ('monitoring_lock', $1::jsonb, NOW())
       ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()`,
      [JSON.stringify(payload)]
    );
    return true;
  } catch (lockErr) {
    if (logWarning && nowMs - inMemoryLockWarnAt >= LOCK_WARN_COOLDOWN_MS) {
      inMemoryLockWarnAt = nowMs;
      console.warn(
        "[TG Ads Passive Monitoring lock update warning]:",
        lockErr?.message || lockErr
      );
    }
    return false;
  }
}

export async function monitorAllChannelsPermissions() {
  if (!BOT_TOKEN) return { checkedChannels: 0, skippedChannels: 0 };
  const cycleStart = Date.now();
  const res = await query(
    `SELECT id, chat_id, title, username, photo_url, subscribers, bot_has_admin, bot_is_admin,
            is_bot_admin, permissions_verified, status, owner_id, owner_telegram_id, updated_at
     FROM ${Tables.CHANNELS}
     WHERE status IN ('approved', 'pending_admin', 'permission_lost', 'awaiting_setup')
     ORDER BY COALESCE(updated_at, 0) ASC
     LIMIT $1`,
    [CHANNELS_QUERY_LIMIT]
  );
  if (res.rows.length === 0) return { checkedChannels: 0, skippedChannels: 0 };

  let botInfo = null;
  try {
    botInfo = await telegramApi("getMe");
  } catch (botErr) {
    console.warn(
      "[TG Ads monitorAllChannelsPermissions getMe warning]:",
      botErr?.message || botErr
    );
    return { checkedChannels: 0, skippedChannels: res.rows.length };
  }

  const nowTs = Date.now();
  let checkedChannels = 0;
  let skippedChannels = 0;

  for (let i = 0; i < res.rows.length; i += CHANNEL_BATCH_SIZE) {
    if (Date.now() - cycleStart >= CYCLE_TIME_BUDGET_MS) {
      skippedChannels += res.rows.length - i;
      break;
    }

    const batch = res.rows.slice(i, i + CHANNEL_BATCH_SIZE);
    await Promise.allSettled(
      batch.map(async (row) => {
        const ch = mapChannelRow(row);
        if (!ch.chatId) return;

        const updatedAtMs = Number(ch.updatedAt || 0);
        if (
          updatedAtMs > 0 &&
          nowTs - updatedAtMs < CHANNEL_RECHECK_MIN_INTERVAL_MS &&
          ch.status === "approved"
        ) {
          skippedChannels += 1;
          return;
        }

        checkedChannels += 1;
        try {
          const snapshot = await fetchTelegramChannelSnapshot(
            ch.chatId,
            botInfo?.id,
            ch.photoUrl || ""
          );

          if (!snapshot || snapshot.ok === false || snapshot.transientError) {
            skippedChannels += 1;
            return;
          }

          const {
            chatInfo,
            subscribers: subsCount,
            botHasAdmin: hasAdmin,
            photoUrl
          } = snapshot;

          const nextStatus = !hasAdmin
            ? "permission_lost"
            : ch.status === "permission_lost"
              ? subsCount > CONFIG.AUTO_APPROVE_SUBSCRIBERS
                ? "approved"
                : "pending_admin"
              : ch.status;

          const nextTitle = chatInfo?.title || ch.title || "";
          const nextUsername = String(chatInfo?.username || ch.username || "")
            .replace(/^@/, "")
            .trim();
          const nextPhotoUrl = photoUrl || ch.photoUrl || "";
          const nextSubscribers = Number(subsCount ?? ch.subscribers ?? 0);
          const prevTitle = ch.title || "";
          const prevUsername = String(ch.username || "")
            .replace(/^@/, "")
            .trim();
          const prevPhotoUrl = ch.photoUrl || "";
          const prevSubscribers = Number(ch.subscribers ?? 0);
          const prevHasAdmin = Boolean(ch.botHasAdmin);
          const prevIsAdmin = Boolean(
            row.is_bot_admin ?? ch.botIsAdmin ?? ch.botHasAdmin
          );

          const hasChanged =
            nextTitle !== prevTitle ||
            nextUsername !== prevUsername ||
            nextPhotoUrl !== prevPhotoUrl ||
            nextSubscribers !== prevSubscribers ||
            prevHasAdmin !== hasAdmin ||
            prevIsAdmin !== hasAdmin ||
            ch.status !== nextStatus;

          if (hasChanged) {
            await query(
              `UPDATE ${Tables.CHANNELS}
               SET title = $2,
                   username = $3,
                   photo_url = $4,
                   subscribers = $5,
                   bot_has_admin = $6,
                   is_bot_admin = $6,
                   permissions_verified = $6,
                   status = $7,
                   last_synced_at = NOW(),
                   updated_at = $8
               WHERE id = $1`,
              [
                ch.id,
                nextTitle,
                nextUsername,
                nextPhotoUrl,
                nextSubscribers,
                hasAdmin,
                nextStatus,
                nowTs
              ]
            );
          }

          const ownerId = ch.ownerId || ch.ownerTelegramId;
          if (!hasAdmin && ch.status !== "permission_lost" && ownerId) {
            await sendSystemNotification(
              ownerId,
              "انقطاع صلاحيات البوت في TG Ads",
              `تم رصد فقدان صلاحية النشر للبوت @${BOT_USERNAME} في القناة "${ch.title}".`,
              "permission_lost"
            );
          }
        } catch (err) {
          const isRateLimit =
            err?.code === 429 || /429|too many requests|cooldown/i.test(String(err?.message || ""));
          if (isRateLimit) {
            skippedChannels += 1;
            return;
          }

          console.warn(
            `[TG Ads monitorAllChannelsPermissions warning] (channel=${ch.id}): ${err?.message || err}`
          );

          if (!isExplicitChannelRemovalError(err)) {
            skippedChannels += 1;
            return;
          }

          const alreadyLost =
            ch.status === "permission_lost" &&
            ch.botHasAdmin === false &&
            ch.botIsAdmin === false;

          if (!alreadyLost) {
            await query(
              `UPDATE ${Tables.CHANNELS}
               SET bot_has_admin = FALSE,
                   is_bot_admin = FALSE,
                   permissions_verified = FALSE,
                   status = 'permission_lost',
                   last_synced_at = NOW(),
                   updated_at = $2
               WHERE id = $1`,
              [ch.id, nowTs]
            );
          }
        }
      })
    );

    if (i + CHANNEL_BATCH_SIZE < res.rows.length && CHANNEL_BATCH_DELAY_MS > 0) {
      await sleepMs(CHANNEL_BATCH_DELAY_MS);
    }
  }

  return { checkedChannels, skippedChannels };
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

  if (schedRes.rows.length === 0) return { activatedCount: 0 };

  let activatedCount = 0;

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
    } catch (err) {
      if (err?.message !== "CAMPAIGN_NOT_YET_DUE") {
        console.error(
          `[TG Ads activateDueScheduledCampaigns Error] (${camp.id}):`,
          err?.message || err
        );
      }
      activatedCampaign = null;
    }

    if (activatedCampaign) {
      activatedCount += 1;
      await dispatchCampaign(activatedCampaign);
    }
  }

  return { activatedCount };
}

export async function releaseAllDueMatureEarnings() {
  const nowIso = new Date().toISOString();
  const dueRes = await query(
    `SELECT id, user_id, gross_amount_usd, net_amount_usd, release_at, released
     FROM ${Tables.EARNING_HOLDS}
     WHERE released = FALSE AND release_at <= $1::timestamptz
     LIMIT 50`,
    [nowIso]
  );

  if (dueRes.rows.length === 0) {
    return { releasedUsersCount: 0, releasedHoldsCount: 0, releasedAmountUsd: 0 };
  }

  const usersToRelease = new Map();

  for (const row of dueRes.rows) {
    const hold = mapEarningHoldRow(row);
    const uid = String(hold?.userId || "").trim();
    if (!uid) continue;

    const grossSource =
      Number(hold.grossAmountUsd || 0) > 0
        ? hold.grossAmountUsd
        : hold.netAmountUsd;
    const { grossAmountUsd, platformFeeUsd, netAmountUsd } =
      calculatePublisherCommission(grossSource, config.platformFeeRate);
    const effectiveNet =
      Number(hold.netAmountUsd || 0) > 0 && Number(hold.grossAmountUsd || 0) <= 0
        ? roundMoney(hold.netAmountUsd)
        : netAmountUsd;

    if (!usersToRelease.has(uid)) {
      usersToRelease.set(uid, {
        userId: uid,
        grossAmountUsd: 0,
        platformFeeUsd: 0,
        netAmountUsd: 0
      });
    }

    const acc = usersToRelease.get(uid);
    acc.grossAmountUsd = roundMoney(acc.grossAmountUsd + grossAmountUsd);
    acc.platformFeeUsd = roundMoney(acc.platformFeeUsd + platformFeeUsd);
    acc.netAmountUsd = roundMoney(acc.netAmountUsd + effectiveNet);
  }

  let releasedUsersCount = 0;
  let releasedHoldsCount = 0;
  let releasedAmountUsd = 0;

  for (let i = 0; i < Array.from(usersToRelease.entries()).length; i += CHANNEL_BATCH_SIZE) {
    const batch = Array.from(usersToRelease.entries()).slice(i, i + CHANNEL_BATCH_SIZE);

    for (const [uid, breakdown] of batch) {
      if (breakdown.netAmountUsd <= 0) continue;
      try {
        const res = await releaseMatureEarningsForUser(uid);
        const count = Number(res?.releasedHoldsCount || 0);
        if (count > 0) {
          releasedUsersCount += 1;
          releasedHoldsCount += count;
          releasedAmountUsd = roundMoney(
            releasedAmountUsd + Number(res?.releasedAmountUsd || 0)
          );
          const unifiedBalance = await getUnifiedWalletBalance(uid);
          console.info(
            `[TG Ads releaseAllDueMatureEarnings] Released $${roundMoney(res?.releasedAmountUsd || 0).toFixed(2)} into unified wallet for user ${uid} (balance=$${unifiedBalance.toFixed(2)})`
          );
        }
      } catch (err) {
        console.error(
          `[TG Ads releaseAllDueMatureEarnings Error] (${uid}):`,
          err?.message || err
        );
      }
    }

    if (i + CHANNEL_BATCH_SIZE < usersToRelease.size && CHANNEL_BATCH_DELAY_MS > 0) {
      await sleepMs(CHANNEL_BATCH_DELAY_MS);
    }
  }

  return { releasedUsersCount, releasedHoldsCount, releasedAmountUsd };
}

export async function unlockExhaustedCampaignBudgetRewards() {
  const campRes = await query(
    `SELECT * FROM ${Tables.CAMPAIGNS}
     WHERE budget_reward_status = $1
       AND COALESCE(budget_usd, 0)::numeric > 0
       AND (
         COALESCE(remaining_budget_usd, COALESCE(budget_usd, 0)::numeric - COALESCE(spent_budget_usd, 0)::numeric)::numeric <= 0
         OR COALESCE(spent_budget_usd, 0)::numeric >= COALESCE(budget_usd, 0)::numeric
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
          `تهانينا! تم استهلاك ميزانية حملتك "${notificationPayload.campaignTitle}" ($${notificationPayload.budgetUsd.toFixed(2)}) في TG Ads بالكامل. أصبحت مكافأتك بنسبة ${notificationPayload.rewardPercentage}% وقيمتها $${notificationPayload.rewardAmountUsd.toFixed(2)} جاهزة للمطالبة وإضافتها إلى رصيدك الموحّد.`,
          "reward"
        );
      }
    } catch (err) {
      console.error(
        `[TG Ads unlockExhaustedCampaignBudgetRewards Error] (${initialData.id}):`,
        err?.message || err
      );
    }
  }

  return { unlockedCount };
}

async function hasDuePassiveWork(nowIso, includeChannelPermissions) {
  const checks = await Promise.allSettled([
    query(
      `SELECT 1 FROM ${Tables.CAMPAIGNS}
       WHERE (
         LOWER(COALESCE(status, '')) = 'scheduled'
         AND (
           (scheduled_at IS NOT NULL AND scheduled_at::text <> '' AND scheduled_at::timestamptz <= $1::timestamptz)
           OR (schedule_at IS NOT NULL AND schedule_at::text <> '' AND schedule_at::timestamptz <= $1::timestamptz)
         )
       )
       OR (
         LOWER(COALESCE(status, '')) = 'active'
         AND (
           COALESCE(budget_usd, 0)::numeric <= 0
           OR COALESCE(
             remaining_budget_usd,
             COALESCE(budget_usd, 0)::numeric - COALESCE(spent_budget_usd, 0)::numeric
           )::numeric > 0
         )
       )
       OR (
         budget_reward_status = $2
         AND COALESCE(budget_usd, 0)::numeric > 0
         AND (
           COALESCE(remaining_budget_usd, COALESCE(budget_usd, 0)::numeric - COALESCE(spent_budget_usd, 0)::numeric)::numeric <= 0
           OR COALESCE(spent_budget_usd, 0)::numeric >= COALESCE(budget_usd, 0)::numeric
         )
       )
       LIMIT 1`,
      [nowIso, BUDGET_REWARD_STATUS.PENDING]
    ),
    query(
      `SELECT 1 FROM ${Tables.POST_LOGS}
       WHERE LOWER(COALESCE(status, '')) = 'published'
         AND message_id IS NOT NULL
         AND BTRIM(message_id::text) <> ''
       LIMIT 1`
    ),
    query(
      `SELECT 1 FROM ${Tables.EARNING_HOLDS}
       WHERE released = FALSE AND release_at <= $1::timestamptz
       LIMIT 1`,
      [nowIso]
    ),
    includeChannelPermissions && BOT_TOKEN
      ? query(
          `SELECT 1 FROM ${Tables.CHANNELS}
           WHERE status IN ('approved', 'pending_admin', 'permission_lost', 'awaiting_setup')
           LIMIT 1`
        )
      : Promise.resolve({ rows: [] })
  ]);

  let anyCheckSucceeded = false;
  for (const res of checks) {
    if (res.status === "fulfilled") {
      anyCheckSucceeded = true;
      if ((res.value?.rows?.length || 0) > 0) {
        return true;
      }
    }
  }

  return !anyCheckSucceeded;
}

export async function runFullMonitoringCycle() {
  if (activeFullCyclePromise) {
    return activeFullCyclePromise;
  }

  const cyclePromise = (async () => {
    let channelsSyncResult = null;
    try {
      channelsSyncResult = await runChannelsSyncJob({ forceAll: false });
    } catch (syncErr) {
      console.warn(
        "[TG Ads runFullMonitoringCycle syncChannelsJob warning]:",
        syncErr?.message || syncErr
      );
    }

    const schedResult = await activateDueScheduledCampaigns();
    const settleResult = await syncViewsAndSettle();
    const releaseResult = await releaseAllDueMatureEarnings();
    const rewardResult = await unlockExhaustedCampaignBudgetRewards();

    return {
      checkedChannels: channelsSyncResult?.processed || 0,
      skippedChannels: 0,
      syncedChannelsCount: channelsSyncResult?.processed || 0,
      activatedCampaignsCount: schedResult?.activatedCount || 0,
      syncedLogs: settleResult?.syncedLogs || 0,
      failedLogs: settleResult?.failedLogs || 0,
      unavailableViewLogs: settleResult?.unavailableViewLogs || 0,
      syncStatus: settleResult?.status || "ok",
      releasedUsersCount: releaseResult?.releasedUsersCount || 0,
      releasedHoldsCount: releaseResult?.releasedHoldsCount || 0,
      releasedAmountUsd: releaseResult?.releasedAmountUsd || 0,
      unlockedRewardsCount: rewardResult?.unlockedCount || 0
    };
  })().finally(() => {
    if (activeFullCyclePromise === cyclePromise) {
      activeFullCyclePromise = null;
    }
  });

  activeFullCyclePromise = cyclePromise;
  return cyclePromise;
}

async function executePassiveCycleBody(now, includeChannelPermissions, force) {
  inMemoryCycleStartedAt = now;

  await upsertMonitoringLockSafely(
    {
      lastRunAt: inMemoryLastSyncAt || now,
      startedAt: now,
      forced: Boolean(force)
    },
    now,
    true
  );

  try {
    const schedResult = await activateDueScheduledCampaigns();
    const settleResult = await syncViewsAndSettle();
    const releaseResult = await releaseAllDueMatureEarnings();
    const rewardResult = await unlockExhaustedCampaignBudgetRewards();
    let checkedChannels = 0;
    if (includeChannelPermissions) {
      const permResult = await monitorAllChannelsPermissions();
      checkedChannels = permResult?.checkedChannels || 0;
    }

    const finishedAt = Date.now();
    inMemoryLastSyncAt = Math.max(inMemoryLastSyncAt, finishedAt);

    await upsertMonitoringLockSafely(
      {
        lastRunAt: finishedAt,
        startedAt: now,
        completedAt: finishedAt,
        forced: Boolean(force)
      },
      finishedAt,
      false
    );

    return {
      ok: true,
      status: settleResult?.status === "partial_error" ? "partial_error" : "executed",
      forced: Boolean(force),
      checkedChannels,
      activatedCampaignsCount: schedResult?.activatedCount || 0,
      syncedLogs: settleResult?.syncedLogs || 0,
      unavailableViewLogs: settleResult?.unavailableViewLogs || 0,
      releasedUsersCount: releaseResult?.releasedUsersCount || 0,
      releasedAmountUsd: releaseResult?.releasedAmountUsd || 0,
      unlockedRewardsCount: rewardResult?.unlockedCount || 0
    };
  } catch (err) {
    console.error("[TG Ads Passive Monitoring Error]:", err?.message || err);
    return {
      ok: false,
      status: "error",
      reason: "passive_cycle_error",
      error: err?.message || String(err)
    };
  } finally {
    inMemoryCycleStartedAt = 0;
  }
}

export async function triggerPassiveMonitoringIfDue({
  includeChannelPermissions = false,
  minIntervalMs = AUTO_SYNC_INTERVAL_MS,
  force = false
} = {}) {
  if (activePassiveRunPromise) {
    if (!force) {
      return { ok: true, status: "coalesced_in_flight", reason: "cycle_already_running" };
    }
    try {
      await activePassiveRunPromise;
    } catch {
      // المتابعة لتنفيذ دورة قسرية جديدة بعد انتهاء الدورة الحالية
    }
  }

  const now = Date.now();
  const effectiveIntervalMs = Math.max(
    HARD_MIN_INTERVAL_MS,
    Number(minIntervalMs) || AUTO_SYNC_INTERVAL_MS
  );

  if (!force) {
    if (inMemoryCycleStartedAt > 0 && !isLockStale(inMemoryCycleStartedAt, now)) {
      return { ok: true, status: "skipped", reason: "in_memory_cycle_active" };
    }
    if (inMemoryCycleStartedAt > 0 && isLockStale(inMemoryCycleStartedAt, now)) {
      console.warn(
        `[TG Ads Passive Monitoring warning]: Clearing stale in-memory lock started at ${inMemoryCycleStartedAt} (age=${now - inMemoryCycleStartedAt}ms).`
      );
      inMemoryCycleStartedAt = 0;
    }

    if (now - inMemoryLastSyncAt < effectiveIntervalMs) {
      return { ok: true, status: "skipped", reason: "interval_not_elapsed" };
    }

    try {
      const lockRes = await query(
        `SELECT payload FROM ${Tables.SYSTEM_STATE} WHERE id = 'monitoring_lock' LIMIT 1`
      );
      const lockPayload = parseJsonSafe(lockRes.rows[0]?.payload, {});
      const lastRunAt = Number(lockPayload?.lastRunAt || 0);
      const remoteStartedAt = Number(lockPayload?.startedAt || 0);
      const remoteCompletedAt = Number(lockPayload?.completedAt || 0);

      if (
        remoteStartedAt > 0 &&
        remoteCompletedAt < remoteStartedAt &&
        !isLockStale(remoteStartedAt, now)
      ) {
        return { ok: true, status: "skipped", reason: "remote_cycle_active" };
      }

      if (lastRunAt > 0 && now - lastRunAt < effectiveIntervalMs) {
        inMemoryLastSyncAt = Math.max(inMemoryLastSyncAt, lastRunAt);
        return { ok: true, status: "skipped", reason: "db_interval_not_elapsed" };
      }
    } catch (lockReadErr) {
      console.warn(
        "[TG Ads Passive Monitoring lock read warning]: Proceeding without lock read ->",
        lockReadErr?.message || lockReadErr
      );
    }

    try {
      const hasWork = await hasDuePassiveWork(
        new Date(now).toISOString(),
        includeChannelPermissions
      );
      if (!hasWork) {
        inMemoryLastSyncAt = now;
        return { ok: true, status: "skipped", reason: "no_due_work" };
      }
    } catch (dueErr) {
      console.warn(
        "[TG Ads Passive Monitoring due-work check warning]: Proceeding directly ->",
        dueErr?.message || dueErr
      );
    }
  } else if (inMemoryCycleStartedAt > 0 && isLockStale(inMemoryCycleStartedAt, now)) {
    inMemoryCycleStartedAt = 0;
  }

  const runPromise = executePassiveCycleBody(now, includeChannelPermissions, force);
  activePassiveRunPromise = runPromise;

  try {
    return await runPromise;
  } finally {
    if (activePassiveRunPromise === runPromise) {
      activePassiveRunPromise = null;
    }
  }
}

export const cronSyncHandler = asyncHandler(async (req, res) => {
  const expectedSecret = CRON_SECRET || process.env.CRON_SECRET || "";
  const bearerSecret = req.headers.authorization?.replace(/^Bearer\s+/i, "");
  const secret = req.headers["x-cron-secret"] || req.query.secret || bearerSecret;
  if (expectedSecret && secret !== expectedSecret) {
    return res.status(401).json({ error: "Unauthorized cron" });
  }

  const forced = isForceSyncRequested(req);
  if (forced && inMemoryCycleStartedAt > 0 && isLockStale(inMemoryCycleStartedAt, Date.now())) {
    inMemoryCycleStartedAt = 0;
  }

  const viewSync = await runFullMonitoringCycle();
  inMemoryLastSyncAt = Math.max(inMemoryLastSyncAt, Date.now());
  res.json({
    ok: true,
    platform: "TG Ads",
    forced,
    syncedLogs: viewSync.syncedLogs,
    unavailableViewLogs: viewSync.unavailableViewLogs,
    releasedUsersCount: viewSync.releasedUsersCount,
    releasedAmountUsd: viewSync.releasedAmountUsd,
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
      console.error("[TG Ads releaseEarningsJob cron error]:", err?.message || err);
    }
  });
}

export { config };
