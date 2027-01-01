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
  VIEWS_SYNC_CONFIG,
  TG_RATE_LIMIT_CONFIG,
  config
} from "../config/envConfig.js";
import { query, withTransaction, Tables } from "../config/neonConfig.js";
import { telegramApi } from "../bot/telegramBot.js";
import { sendSystemNotification } from "../bot/botNotifications.js";
import { fetchTelegramChannelSnapshot } from "../services/channelService.js";
import {
  dispatchCampaign,
  syncViewsAndSettle,
  settleViewsForScope
} from "../services/campaignService.js";
import { releaseMatureEarningsForUser } from "../services/walletService.js";
import { runChannelsSyncJob } from "./syncChannelsJob.js";

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

const HARD_MIN_INTERVAL_MS = Math.max(
  5000,
  Number(VIEWS_SYNC_CONFIG?.minIntervalMs || config.liveStatsSyncIntervalMs || 15000)
);
const CRON_MIN_COOLDOWN_MS = Math.max(
  5000,
  Math.min(
    HARD_MIN_INTERVAL_MS,
    Number(TG_RATE_LIMIT_CONFIG?.cronMinCooldownMs || 10000)
  )
);
const PASSIVE_LOCK_STALE_MS = 45 * 1000;
const CHANNELS_QUERY_LIMIT = 25;
const SCHEDULED_CAMPAIGNS_QUERY_LIMIT = 25;
const PENDING_REWARDS_QUERY_LIMIT = 25;
const CHANNEL_BATCH_SIZE = 10;
const CHANNEL_BATCH_DELAY_MS = Math.min(
  200,
  Math.max(80, Number(TG_RATE_LIMIT_CONFIG.batchDelayMs || 120))
);
const CHANNEL_RECHECK_MIN_INTERVAL_MS = 12 * 60 * 60 * 1000;
const CHANNEL_PERMISSIONS_JOB_INTERVAL_MS = 6 * 60 * 60 * 1000;
const CYCLE_TIME_BUDGET_MS = Math.min(
  24000,
  Math.max(
    10000,
    Number(VIEWS_SYNC_CONFIG?.syncBudgetMs || TG_RATE_LIMIT_CONFIG.syncBudgetMs || 20000)
  )
);
const PASSIVE_CAMPAIGN_SYNC_BUDGET_MS = Math.min(
  15000,
  Math.max(6000, Math.floor(CYCLE_TIME_BUDGET_MS * 0.72))
);
const FULL_CYCLE_DEADLINE_MS = Math.min(
  28000,
  Math.max(16000, CYCLE_TIME_BUDGET_MS + 4000)
);

let inMemoryLastSyncAt = 0;
let inMemoryCycleStartedAt = 0;
let inMemoryLockWarnAt = 0;
let inMemoryLastChannelSyncAt = 0;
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

async function readMonitoringLockState(nowMs = Date.now()) {
  try {
    const lockRes = await query(
      `SELECT payload, updated_at FROM ${Tables.SYSTEM_STATE} WHERE id = 'monitoring_lock' LIMIT 1`
    );
    if (!lockRes.rows.length) {
      return {
        ok: true,
        payload: {},
        lastRunAt: 0,
        lastChannelSyncAt: 0,
        startedAt: 0,
        completedAt: 0,
        isRemoteActive: false
      };
    }

    const row = lockRes.rows[0];
    const payload = parseJsonSafe(row?.payload, {});
    const updatedAtMs = row?.updated_at ? Date.parse(String(row.updated_at)) : 0;
    const lastRunAt = Math.max(
      Number(payload?.lastRunAt || 0),
      Number(payload?.completedAt || 0)
    );
    const lastChannelSyncAt = Number(payload?.lastChannelSyncAt || 0);
    const startedAt = Number(payload?.startedAt || 0);
    const completedAt = Number(payload?.completedAt || 0);
    const effectiveStart = startedAt || (Number.isFinite(updatedAtMs) ? updatedAtMs : 0);
    const isRemoteActive =
      startedAt > 0 &&
      completedAt < startedAt &&
      !isLockStale(effectiveStart, nowMs);

    return {
      ok: true,
      payload,
      lastRunAt,
      lastChannelSyncAt,
      startedAt,
      completedAt,
      isRemoteActive
    };
  } catch (lockReadErr) {
    if (nowMs - inMemoryLockWarnAt >= LOCK_WARN_COOLDOWN_MS) {
      inMemoryLockWarnAt = nowMs;
      console.warn(
        "[TG Ads Monitoring lock read warning]:",
        lockReadErr?.message || lockReadErr
      );
    }
    return {
      ok: false,
      payload: {},
      lastRunAt: 0,
      lastChannelSyncAt: 0,
      startedAt: 0,
      completedAt: 0,
      isRemoteActive: false
    };
  }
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

async function runWithBudget(promise, budgetMs, label) {
  let timerId = null;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve) => {
        timerId = setTimeout(() => {
          resolve({ timedOut: true, label });
        }, Math.max(1000, Number(budgetMs) || 5000));
      })
    ]);
  } finally {
    if (timerId) clearTimeout(timerId);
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
      try {
        await dispatchCampaign(activatedCampaign);
      } catch (dispatchErr) {
        console.error(
          `[TG Ads dispatchCampaign Error] (${activatedCampaign.id}):`,
          dispatchErr?.message || dispatchErr
        );
      }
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

  if (dueRes.rows.length === 0) return { releasedUsersCount: 0, releasedHoldsCount: 0 };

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

  const userEntries = Array.from(usersToRelease.entries()).filter(
    ([, breakdown]) => breakdown.netAmountUsd > 0
  );

  const releaseResults = await Promise.allSettled(
    userEntries.map(async ([uid]) => ({
      uid,
      res: await releaseMatureEarningsForUser(uid)
    }))
  );

  for (let i = 0; i < releaseResults.length; i += 1) {
    const outcome = releaseResults[i];
    const uid = userEntries[i][0];
    if (outcome.status === "fulfilled") {
      const count = Number(outcome.value?.res?.releasedHoldsCount || 0);
      if (count > 0) {
        releasedUsersCount += 1;
        releasedHoldsCount += count;
      }
    } else {
      console.error(
        `[TG Ads releaseAllDueMatureEarnings Error] (${uid}):`,
        outcome.reason?.message || outcome.reason
      );
    }
  }

  return { releasedUsersCount, releasedHoldsCount };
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
          `تهانينا! تم استهلاك ميزانية حملتك "${notificationPayload.campaignTitle}" ($${notificationPayload.budgetUsd.toFixed(2)}) في TG Ads بالكامل. أصبحت مكافأتك بنسبة ${notificationPayload.rewardPercentage}% وقيمتها $${notificationPayload.rewardAmountUsd.toFixed(2)} جاهزة للمطالبة وإضافتها إلى رصيدك الإعلاني.`,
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

async function hasDuePassiveWork(nowIso) {
  try {
    const [holdsRes, campaignsRes] = await Promise.all([
      query(
        `SELECT 1 FROM ${Tables.EARNING_HOLDS}
         WHERE released = FALSE AND release_at <= $1::timestamptz
         LIMIT 1`,
        [nowIso]
      ),
      query(
        `SELECT 1 FROM ${Tables.CAMPAIGNS}
         WHERE LOWER(COALESCE(status, '')) IN ('active', 'scheduled')
         LIMIT 1`
      )
    ]);
    return holdsRes.rows.length > 0 || campaignsRes.rows.length > 0;
  } catch {
    return true;
  }
}

export async function runFullMonitoringCycle(options = {}) {
  const scopedCampaignId = options?.campaignId ? String(options.campaignId).trim() : null;
  const scopedChannelId = options?.channelId ? String(options.channelId).trim() : null;
  const isScoped = Boolean(scopedCampaignId || scopedChannelId);

  if (!isScoped && activeFullCyclePromise) {
    return activeFullCyclePromise;
  }

  const lightViewsOnly = Boolean(options?.lightViewsOnly);
  const forceSettlement = Boolean(options?.force);
  const cycleStartedAt = Date.now();
  const prevLockState = await readMonitoringLockState(cycleStartedAt);
  const prevChannelSyncAt = Math.max(
    inMemoryLastChannelSyncAt,
    prevLockState.ok ? prevLockState.lastChannelSyncAt : 0
  );

  if (!isScoped) {
    await upsertMonitoringLockSafely(
      {
        lastRunAt: inMemoryLastSyncAt || cycleStartedAt,
        lastChannelSyncAt: prevChannelSyncAt,
        startedAt: cycleStartedAt,
        mode: lightViewsOnly ? "minute_views_sync" : "full_cycle"
      },
      cycleStartedAt,
      true
    );
  }

  const cyclePromise = (async () => {
    const deadlineAt = cycleStartedAt + FULL_CYCLE_DEADLINE_MS;
    const isBudgetExhausted = () => Date.now() >= deadlineAt;

    let channelsSyncResult = null;
    const shouldRunChannelsSync =
      !isScoped &&
      !lightViewsOnly &&
      (Boolean(options?.forceChannelsSync) ||
        prevChannelSyncAt <= 0 ||
        cycleStartedAt - prevChannelSyncAt >= CHANNEL_PERMISSIONS_JOB_INTERVAL_MS);

    if (shouldRunChannelsSync) {
      try {
        channelsSyncResult = await runWithBudget(
          runChannelsSyncJob({ forceAll: false }),
          Math.min(6000, Math.floor(FULL_CYCLE_DEADLINE_MS * 0.25)),
          "channels_sync"
        );
        if (channelsSyncResult && !channelsSyncResult.timedOut) {
          inMemoryLastChannelSyncAt = Math.max(inMemoryLastChannelSyncAt, Date.now());
        }
      } catch (syncErr) {
        console.warn(
          "[TG Ads runFullMonitoringCycle syncChannelsJob warning]:",
          syncErr?.message || syncErr
        );
      }
    }

    let settleResult = {
      syncedLogs: 0,
      failedLogs: 0,
      unavailableViewLogs: 0,
      status: "skipped_budget"
    };
    if (!isBudgetExhausted()) {
      try {
        const remainingMs = Math.max(5000, deadlineAt - Date.now() - 2000);
        const budgetForSettle = Math.min(CYCLE_TIME_BUDGET_MS, remainingMs);
        const settlePromise = isScoped
          ? settleViewsForScope({
              campaignId: scopedCampaignId,
              channelId: scopedChannelId,
              budgetMs: budgetForSettle,
              force: forceSettlement
            })
          : syncViewsAndSettle();

        const outcome = await runWithBudget(
          settlePromise,
          budgetForSettle,
          isScoped ? "settle_views_scoped" : "sync_views_and_settle"
        );
        if (outcome && !outcome.timedOut) {
          settleResult = outcome;
        } else {
          settleResult = {
            syncedLogs: 0,
            failedLogs: 0,
            unavailableViewLogs: 0,
            status: "budget_capped"
          };
        }
      } catch (settleErr) {
        console.warn(
          "[TG Ads runFullMonitoringCycle syncViewsAndSettle warning]:",
          settleErr?.message || settleErr
        );
      }
    }

    let schedResult = { activatedCount: 0 };
    if (!isScoped && !isBudgetExhausted()) {
      try {
        schedResult = await activateDueScheduledCampaigns();
      } catch (schedErr) {
        console.warn(
          "[TG Ads runFullMonitoringCycle activateDueScheduledCampaigns warning]:",
          schedErr?.message || schedErr
        );
      }
    }

    let releaseResult = { releasedUsersCount: 0, releasedHoldsCount: 0 };
    if (!isScoped && !isBudgetExhausted()) {
      try {
        releaseResult = await releaseAllDueMatureEarnings();
      } catch (relErr) {
        console.warn(
          "[TG Ads runFullMonitoringCycle releaseAllDueMatureEarnings warning]:",
          relErr?.message || relErr
        );
      }
    }

    let rewardResult = { unlockedCount: 0 };
    if (!isScoped && !isBudgetExhausted()) {
      try {
        rewardResult = await unlockExhaustedCampaignBudgetRewards();
      } catch (rewErr) {
        console.warn(
          "[TG Ads runFullMonitoringCycle unlockExhaustedCampaignBudgetRewards warning]:",
          rewErr?.message || rewErr
        );
      }
    }

    const completedAt = Date.now();
    inMemoryLastSyncAt = Math.max(inMemoryLastSyncAt, completedAt);

    if (!isScoped) {
      await upsertMonitoringLockSafely(
        {
          lastRunAt: completedAt,
          lastChannelSyncAt: Math.max(inMemoryLastChannelSyncAt, prevChannelSyncAt),
          startedAt: cycleStartedAt,
          completedAt,
          mode: lightViewsOnly ? "minute_views_sync" : "full_cycle"
        },
        completedAt,
        false
      );
    }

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
      unlockedRewardsCount: rewardResult?.unlockedCount || 0
    };
  })().finally(async () => {
    if (!isScoped && activeFullCyclePromise === cyclePromise) {
      activeFullCyclePromise = null;
    }
  });

  if (!isScoped) {
    activeFullCyclePromise = cyclePromise;
  }
  return cyclePromise;
}

async function executePassiveCycleBody(
  now,
  includeChannelPermissions,
  force,
  campaignId = null,
  channelId = null
) {
  const isScoped = Boolean(campaignId || channelId);
  if (!isScoped) {
    inMemoryCycleStartedAt = now;
    await upsertMonitoringLockSafely(
      {
        lastRunAt: inMemoryLastSyncAt || now,
        lastChannelSyncAt: inMemoryLastChannelSyncAt,
        startedAt: now,
        forced: Boolean(force),
        mode: "passive"
      },
      now,
      true
    );
  }

  try {
    let syncedLogs = 0;
    let unavailableViewLogs = 0;
    try {
      const settlePromise = isScoped
        ? settleViewsForScope({
            campaignId,
            channelId,
            budgetMs: PASSIVE_CAMPAIGN_SYNC_BUDGET_MS,
            force: Boolean(force)
          })
        : syncViewsAndSettle();

      const syncOutcome = await runWithBudget(
        settlePromise,
        PASSIVE_CAMPAIGN_SYNC_BUDGET_MS,
        "passive_campaign_sync"
      );
      if (syncOutcome && !syncOutcome.timedOut) {
        syncedLogs = Number(syncOutcome.syncedLogs || 0);
        unavailableViewLogs = Number(syncOutcome.unavailableViewLogs || 0);
      }
    } catch (syncErr) {
      console.warn(
        "[TG Ads Passive Monitoring light campaign sync warning]:",
        syncErr?.message || syncErr
      );
    }

    const [releaseOutcome, schedOutcome] = isScoped
      ? [
          { status: "fulfilled", value: { releasedUsersCount: 0 } },
          { status: "fulfilled", value: { activatedCount: 0 } }
        ]
      : await Promise.allSettled([
          releaseAllDueMatureEarnings(),
          activateDueScheduledCampaigns()
        ]);

    const releaseResult =
      releaseOutcome.status === "fulfilled"
        ? releaseOutcome.value
        : { releasedUsersCount: 0, releasedHoldsCount: 0 };
    const schedResult =
      schedOutcome.status === "fulfilled"
        ? schedOutcome.value
        : { activatedCount: 0 };

    let checkedChannels = 0;
    if (!isScoped && includeChannelPermissions) {
      try {
        const permOutcome = await runWithBudget(
          monitorAllChannelsPermissions(),
          Math.min(7000, Math.floor(CYCLE_TIME_BUDGET_MS * 0.35)),
          "passive_channel_permissions"
        );
        if (permOutcome && !permOutcome.timedOut) {
          checkedChannels = permOutcome?.checkedChannels || 0;
          inMemoryLastChannelSyncAt = Math.max(inMemoryLastChannelSyncAt, Date.now());
        }
      } catch (permErr) {
        console.warn(
          "[TG Ads Passive Monitoring channel permissions warning]:",
          permErr?.message || permErr
        );
      }
    }

    const finishedAt = Date.now();
    inMemoryLastSyncAt = Math.max(inMemoryLastSyncAt, finishedAt);

    if (!isScoped) {
      await upsertMonitoringLockSafely(
        {
          lastRunAt: finishedAt,
          lastChannelSyncAt: inMemoryLastChannelSyncAt,
          startedAt: now,
          completedAt: finishedAt,
          forced: Boolean(force),
          mode: "passive"
        },
        finishedAt,
        false
      );
    }

    return {
      ok: true,
      status: "executed",
      forced: Boolean(force),
      checkedChannels,
      activatedCampaignsCount: schedResult?.activatedCount || 0,
      syncedLogs,
      unavailableViewLogs,
      releasedUsersCount: releaseResult?.releasedUsersCount || 0,
      unlockedRewardsCount: 0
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
    if (!isScoped) {
      inMemoryCycleStartedAt = 0;
    }
  }
}

export async function triggerPassiveMonitoringIfDue({
  includeChannelPermissions = false,
  minIntervalMs = HARD_MIN_INTERVAL_MS,
  force = false,
  campaignId = null,
  channelId = null
} = {}) {
  const cleanCampaignId = campaignId ? String(campaignId).trim() : null;
  const cleanChannelId = channelId ? String(channelId).trim() : null;
  const isScoped = Boolean(cleanCampaignId || cleanChannelId);
  const now = Date.now();

  if (isScoped) {
    return executePassiveCycleBody(
      now,
      false,
      Boolean(force),
      cleanCampaignId,
      cleanChannelId
    );
  }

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

  const effectiveIntervalMs = Math.max(
    5000,
    Number(minIntervalMs) || HARD_MIN_INTERVAL_MS
  );

  if (!force) {
    if (inMemoryCycleStartedAt > 0 && !isLockStale(inMemoryCycleStartedAt, now)) {
      return { ok: true, status: "skipped", reason: "in_memory_cycle_active" };
    }
    if (inMemoryCycleStartedAt > 0 && isLockStale(inMemoryCycleStartedAt, now)) {
      inMemoryCycleStartedAt = 0;
    }

    const lockState = await readMonitoringLockState(now);
    if (lockState.ok && lockState.isRemoteActive) {
      return { ok: true, status: "skipped", reason: "remote_cycle_active" };
    }

    const remoteLastRunAt = lockState.ok ? lockState.lastRunAt : 0;
    if (remoteLastRunAt > 0) {
      inMemoryLastSyncAt = Math.max(inMemoryLastSyncAt, remoteLastRunAt);
    }

    const referenceLastSync = Math.max(inMemoryLastSyncAt, remoteLastRunAt);
    if (referenceLastSync > 0 && now - referenceLastSync < effectiveIntervalMs) {
      return {
        ok: true,
        status: "skipped",
        reason: remoteLastRunAt > 0 ? "db_interval_not_elapsed" : "interval_not_elapsed"
      };
    }

    const hasWork = await hasDuePassiveWork(new Date(now).toISOString());
    if (!hasWork) {
      inMemoryLastSyncAt = now;
      return { ok: true, status: "skipped", reason: "no_due_work" };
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
  const now = Date.now();
  const lockState = await readMonitoringLockState(now);

  if (!forced && lockState.ok && lockState.isRemoteActive) {
    return res.json({
      ok: true,
      platform: "TG Ads",
      skipped: true,
      reason: "remote_cycle_active",
      timestamp: now
    });
  }

  if (!forced && lockState.ok && lockState.lastRunAt > 0 && now - lockState.lastRunAt < CRON_MIN_COOLDOWN_MS) {
    return res.json({
      ok: true,
      platform: "TG Ads",
      skipped: true,
      reason: "cron_cooldown_active",
      timestamp: now
    });
  }

  if (forced && inMemoryCycleStartedAt > 0 && isLockStale(inMemoryCycleStartedAt, now)) {
    inMemoryCycleStartedAt = 0;
  }

  const viewSync = await runFullMonitoringCycle({
    lightViewsOnly: !forced,
    forceChannelsSync: forced
  });
  const finishedAt = Date.now();
  inMemoryLastSyncAt = Math.max(inMemoryLastSyncAt, finishedAt);

  res.json({
    ok: true,
    platform: "TG Ads",
    forced,
    syncedLogs: viewSync.syncedLogs,
    unavailableViewLogs: viewSync.unavailableViewLogs,
    releasedUsersCount: viewSync.releasedUsersCount,
    unlockedRewardsCount: viewSync.unlockedRewardsCount,
    timestamp: finishedAt
  });
});

export function startReleaseEarningsJob() {
  if (cronJobStarted || process.env.VERCEL) return;
  cronJobStarted = true;

  cron.schedule("*/10 * * * *", async () => {
    try {
      await triggerPassiveMonitoringIfDue({
        includeChannelPermissions: false,
        minIntervalMs: Math.max(AUTO_SYNC_INTERVAL_MS, 10 * 60 * 1000)
      });
      await runFullMonitoringCycle({ lightViewsOnly: false });
    } catch (err) {
      console.error("[TG Ads releaseEarningsJob cron error]:", err?.message || err);
    }
  });
}

export { config };
