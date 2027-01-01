// services/campaignViewsSettlementService.js
import {
  CONFIG,
  TRANSACTION_TYPES,
  TRANSACTION_STATUS,
  BUDGET_REWARD_STATUS,
  roundMoney,
  roundExact,
  calculatePublisherCommission,
  calculateBudgetReward,
  createEarningHoldRecord,
  createTransactionRecord,
  mapCampaignRow,
  mapChannelRow,
  mapPostLogRow,
  mapUserRow
} from "../models.js";
import {
  config,
  BOT_TOKEN,
  VIEWS_CHECK_CHAT_ID,
  VIEWS_SYNC_BATCH_SIZE,
  VIEWS_SYNC_CONFIG,
  TG_RATE_LIMIT_CONFIG,
  sanitizeEnvId
} from "../config/envConfig.js";
import { query, withTransaction, Tables } from "../config/neonConfig.js";
import { sendSystemNotification } from "../bot/botNotifications.js";
import { generateId, toTimeMs } from "./walletService.js";
import {
  removeCampaignPostsFromChannels,
  syncCampaignPublishedStats
} from "./campaignPostCleanupService.js";
import {
  fetchForwardedMessageViews,
  parseNonNegativeIntSafe
} from "./campaignTelegramViewsFetcher.js";

const BATCH_INTER_ITEM_DELAY_MS = Math.max(
  50,
  Number(TG_RATE_LIMIT_CONFIG.batchDelayMs || 150)
);
const SYNC_TIME_BUDGET_MS = Math.max(
  8000,
  Number(VIEWS_SYNC_CONFIG?.syncBudgetMs || TG_RATE_LIMIT_CONFIG.syncBudgetMs || 20000)
);
const SYNC_BUDGET_SAFETY_MARGIN_MS = 2000;
const ENDED_CAMPAIGN_STATUSES = new Set([
  "completed",
  "ended",
  "expired",
  "cancelled",
  "canceled"
]);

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

function computeActualPostDeltaViews({
  log,
  prevExtra,
  rawForwardedViews,
  sourceKind = "unknown",
  checkTimestamp = Date.now()
}) {
  const currentMessageId = String(log.messageId || "").trim();
  const lastObservedMessageId = String(prevExtra.lastObservedMessageId || "").trim();
  const lastPublishedMessageId = String(prevExtra.lastPublishedMessageId || "").trim();
  const lastRemovedMessageId = String(prevExtra.lastRemovedMessageId || "").trim();
  const isDifferentMessageRun =
    Boolean(currentMessageId) &&
    ((lastObservedMessageId && lastObservedMessageId !== currentMessageId) ||
      (lastRemovedMessageId && lastRemovedMessageId === currentMessageId) ||
      (lastPublishedMessageId &&
        lastPublishedMessageId === currentMessageId &&
        !lastObservedMessageId &&
        Number(prevExtra.republishedAt || prevExtra.publishedAt || 0) >
          Number(prevExtra.lastViewSyncAt || 0)));

  const previousRecordedViews = Math.max(
    0,
    Number(log.countedViews ?? log.trackedViews ?? log.views ?? 0)
  );
  const prevObservedRawViews = parseNonNegativeIntSafe(prevExtra.lastObservedRawViews);

  let deltaViews = 0;
  let nextRecordedViews = previousRecordedViews;
  let deltaMode = "steady";

  if (isDifferentMessageRun) {
    const baselineBeforeRepublish = Math.max(
      0,
      Number(prevExtra.lastObservedRawViews ?? 0)
    );
    deltaViews =
      lastObservedMessageId && lastObservedMessageId !== currentMessageId
        ? rawForwardedViews
        : Math.max(0, rawForwardedViews - Math.min(rawForwardedViews, baselineBeforeRepublish));
    nextRecordedViews = Math.max(previousRecordedViews, deltaViews);
    deltaMode = "republish_actual_reads";
  } else if (prevObservedRawViews !== null) {
    if (rawForwardedViews >= prevObservedRawViews) {
      deltaViews = rawForwardedViews - prevObservedRawViews;
      nextRecordedViews = Math.max(previousRecordedViews, previousRecordedViews + deltaViews);
      deltaMode = "observed_diff";
    } else {
      deltaViews = 0;
      nextRecordedViews = previousRecordedViews;
      deltaMode = "counter_reset_guarded";
    }
  } else {
    const baselineViews = Math.max(0, Number(prevExtra.previousRunViews ?? 0));
    deltaViews = Math.max(0, rawForwardedViews - Math.min(rawForwardedViews, baselineViews));
    nextRecordedViews = Math.max(previousRecordedViews, rawForwardedViews);
    deltaMode = "initial_actual_reads";
  }

  const nextExtraPatch = {
    lastObservedMessageId: currentMessageId,
    lastObservedRawViews: rawForwardedViews,
    lastObservedSourceKind: sourceKind,
    lastObservedAt: checkTimestamp,
    lastDeltaViews: deltaViews,
    lastDeltaMode: deltaMode,
    countedViews: nextRecordedViews,
    trackedViews: nextRecordedViews,
    previousRunViews: nextRecordedViews
  };

  return {
    deltaViews,
    nextRecordedViews,
    deltaMode,
    nextExtraPatch
  };
}

function invalidateSettlementCaches(caches, { campaignId, channelId, logId }) {
  if (campaignId && caches?.campaignCache) {
    caches.campaignCache.delete(campaignId);
  }
  if (channelId && caches?.channelCache) {
    caches.channelCache.delete(channelId);
  }
  if (logId && caches?.postLogCache) {
    caches.postLogCache.delete(logId);
  }
}

async function markPostLogDeletedInsideTx(client, { logId, messageId, timestamp }) {
  await query(
    `UPDATE ${Tables.POST_LOGS}
     SET status = 'deleted_by_publisher',
         extra = COALESCE(extra, '{}'::jsonb) || $2::jsonb,
         updated_at = NOW()
     WHERE id = $1
       AND status = 'published'
       AND message_id = $3`,
    [
      logId,
      JSON.stringify({
        deletedFromChannel: true,
        lastCheckedAt: timestamp,
        lastViewSyncAt: timestamp,
        lastViewSyncReason: "message_missing",
        updatedAt: timestamp
      }),
      String(messageId || "")
    ],
    client
  );
}

async function updatePostLogSyncMetadataInsideTx(
  client,
  { logId, extraPatch, viewsValue = null, reason = null, timestamp, isUnavailable = false }
) {
  const res = await query(
    `SELECT id, views, status, extra FROM ${Tables.POST_LOGS} WHERE id = $1 FOR UPDATE`,
    [logId],
    client
  );
  if (res.rows.length === 0) return;

  const row = res.rows[0];
  if (String(row.status || "").toLowerCase() !== "published") return;

  const prevExtra = parseJsonSafe(row.extra, {});
  const prevUnavailableCount = parseNonNegativeIntSafe(prevExtra.viewsUnavailableCount) ?? 0;
  const nextUnavailableCount = isUnavailable
    ? prevUnavailableCount + 1
    : reason
      ? prevUnavailableCount
      : 0;

  const nextExtra = {
    ...prevExtra,
    ...(extraPatch || {}),
    lastCheckedAt: timestamp,
    lastViewSyncAt: timestamp,
    viewsUnavailableCount: nextUnavailableCount,
    updatedAt: timestamp
  };

  if (reason) {
    nextExtra.lastViewSyncReason = reason;
    if (isUnavailable) {
      nextExtra.lastViewsUnavailableAt = timestamp;
    }
  } else {
    nextExtra.lastViewSyncReason = null;
    nextExtra.viewsUnavailableCount = 0;
  }

  const parsedCurrentViews = parseNonNegativeIntSafe(viewsValue);
  const parsedExistingViews = parseNonNegativeIntSafe(row.views) ?? 0;
  const nextViews =
    parsedCurrentViews !== null
      ? Math.max(parsedExistingViews, parsedCurrentViews)
      : parsedExistingViews;

  await query(
    `UPDATE ${Tables.POST_LOGS}
     SET views = $2,
         extra = $3::jsonb,
         updated_at = NOW()
     WHERE id = $1 AND status = 'published'`,
    [logId, nextViews, JSON.stringify(nextExtra)],
    client
  );
}

async function settleFetchedPostViewsInTransaction({
  logId,
  campaignId,
  channelId,
  expectedMessageId,
  parsedForwardedViews,
  sourceKind,
  attemptTimestamp
}) {
  const now = new Date(attemptTimestamp);
  const nowIso = now.toISOString();
  const releaseAtIso = new Date(
    attemptTimestamp + config.earningsHoldHours * 60 * 60 * 1000
  ).toISOString();

  return withTransaction(async (client) => {
    const logTxRes = await query(
      `SELECT * FROM ${Tables.POST_LOGS} WHERE id = $1 FOR UPDATE`,
      [logId],
      client
    );
    const campTxRes = await query(
      `SELECT * FROM ${Tables.CAMPAIGNS} WHERE id = $1 FOR UPDATE`,
      [campaignId],
      client
    );
    const chTxRes = await query(
      `SELECT * FROM ${Tables.CHANNELS} WHERE id = $1 FOR UPDATE`,
      [channelId],
      client
    );

    if (logTxRes.rows.length === 0 || campTxRes.rows.length === 0 || chTxRes.rows.length === 0) {
      return { settled: false, reason: "missing_entities", budgetExhausted: false, rewardInfo: null };
    }

    const freshLogRaw = logTxRes.rows[0];
    const freshLogData = mapPostLogRow(freshLogRaw);
    const freshStatusLower = String(freshLogData.status || "").toLowerCase();

    if (freshLogData.deletedFromChannel === true) {
      await markPostLogDeletedInsideTx(client, {
        logId,
        messageId: freshLogData.messageId || expectedMessageId,
        timestamp: attemptTimestamp
      });
      return {
        settled: false,
        reason: "deleted_from_channel",
        needsCleanupSync: true,
        budgetExhausted: false,
        rewardInfo: null
      };
    }

    if (
      freshStatusLower !== "published" ||
      !freshLogData.messageId ||
      (expectedMessageId && String(freshLogData.messageId) !== String(expectedMessageId))
    ) {
      return { settled: false, reason: "stale_or_unpublished", budgetExhausted: false, rewardInfo: null };
    }

    const txPrevLogExtra = parseJsonSafe(freshLogRaw.extra, {});
    const computedDelta = computeActualPostDeltaViews({
      log: freshLogData,
      prevExtra: txPrevLogExtra,
      rawForwardedViews: parsedForwardedViews,
      sourceKind: sourceKind || "unknown",
      checkTimestamp: attemptTimestamp
    });

    const deltaViews = computedDelta.deltaViews;
    const effectiveCurrentViews = computedDelta.nextRecordedViews;

    if (deltaViews <= 0) {
      await query(
        `UPDATE ${Tables.POST_LOGS}
         SET views = $2,
             extra = $3::jsonb,
             updated_at = NOW()
         WHERE id = $1`,
        [
          logId,
          effectiveCurrentViews,
          JSON.stringify({
            ...txPrevLogExtra,
            ...computedDelta.nextExtraPatch,
            lastCheckedAt: attemptTimestamp,
            lastViewSyncAt: attemptTimestamp,
            lastViewSyncReason: null,
            viewsUnavailableCount: 0,
            updatedAt: attemptTimestamp
          })
        ],
        client
      );
      return { settled: false, reason: "no_delta", budgetExhausted: false, rewardInfo: null };
    }

    const campData = mapCampaignRow(campTxRes.rows[0]);
    const chData = mapChannelRow(chTxRes.rows[0]);

    const freshCampStatus = String(campData.status || "").toLowerCase();
    const totalCampaignBudget = roundMoney(campData.budgetUsd ?? 0);
    const prevSpent = roundMoney(campData.spentUsd ?? 0);
    const latestRemaining = roundMoney(
      campData.remainingBudgetUsd ?? Math.max(0, totalCampaignBudget - prevSpent)
    );

    const channelStatusLower = String(chData.status || "").toLowerCase();
    const hasAdmin = Boolean(chData.botHasAdmin ?? chData.botIsAdmin);
    const isChannelValid = channelStatusLower === "approved" && hasAdmin && Boolean(chData.chatId);
    const isCampaignValid =
      freshCampStatus === "active" &&
      !ENDED_CAMPAIGN_STATUSES.has(freshCampStatus) &&
      latestRemaining > 0;

    if (!isCampaignValid || !isChannelValid) {
      await query(
        `UPDATE ${Tables.POST_LOGS}
         SET views = $2,
             extra = $3::jsonb,
             updated_at = NOW()
         WHERE id = $1`,
        [
          logId,
          effectiveCurrentViews,
          JSON.stringify({
            ...txPrevLogExtra,
            ...computedDelta.nextExtraPatch,
            lastCheckedAt: attemptTimestamp,
            lastViewSyncAt: attemptTimestamp,
            lastViewSyncReason: !isCampaignValid ? "campaign_inactive_or_exhausted" : "channel_invalid",
            viewsUnavailableCount: 0,
            updatedAt: attemptTimestamp
          })
        ],
        client
      );
      return {
        settled: false,
        reason: !isCampaignValid ? "campaign_inactive_or_exhausted" : "channel_invalid",
        budgetExhausted: latestRemaining <= 0,
        rewardInfo: null
      };
    }

    const rewardCalc = calculateBudgetReward(
      totalCampaignBudget,
      prevSpent,
      latestRemaining <= 0
    );
    const rewardRate = roundExact(campData.budgetRewardRate ?? rewardCalc.rewardRate, 4);
    const rewardPercentage = Number(
      campData.budgetRewardPercentage ?? rewardCalc.rewardPercentage
    );
    const rewardAmountUsd = roundMoney(
      campData.budgetRewardAmountUsd ?? roundMoney(totalCampaignBudget * rewardRate)
    );
    const currentRewardStatus = Object.values(BUDGET_REWARD_STATUS).includes(
      campData.budgetRewardStatus
    )
      ? campData.budgetRewardStatus
      : campData.budgetRewardClaimed === true
        ? BUDGET_REWARD_STATUS.CLAIMED
        : BUDGET_REWARD_STATUS.PENDING;

    const advertiserId = String(campData.advertiserId || "").trim();
    const cpm = Math.max(0, Number(chData.cpmPrice ?? CONFIG.MIN_CPM_PRICE));
    const prevUnbilled = Math.max(0, Number(txPrevLogExtra.unbilledCostUsd ?? freshLogData.unbilledCostUsd ?? 0));
    const rawCharge = (deltaViews / 1000) * cpm + prevUnbilled;
    const desiredChargeableCost = roundMoney(rawCharge);
    const chargeableCost = roundMoney(Math.min(latestRemaining, desiredChargeableCost));
    const nextUnbilledCostUsd =
      chargeableCost > 0
        ? Math.max(0, Number((rawCharge - chargeableCost).toFixed(8)))
        : Math.max(0, Number(rawCharge.toFixed(8)));

    const txPublisherId = String(chData.ownerId || "").trim();
    let publisherData = null;
    if (txPublisherId) {
      const pubRes = await query(
        `SELECT * FROM ${Tables.USERS} WHERE telegram_user_id = $1 FOR UPDATE`,
        [txPublisherId],
        client
      );
      if (pubRes.rows.length > 0) {
        publisherData = mapUserRow(pubRes.rows[0]);
      }
    }

    let referralCommission = 0;
    let referrerId = null;
    let referrerData = null;

    if (chargeableCost > 0 && publisherData) {
      const refCandidate = publisherData.referredBy || publisherData.referredByPublisherId;
      if (refCandidate && String(refCandidate) !== txPublisherId) {
        const refRes = await query(
          `SELECT * FROM ${Tables.USERS} WHERE telegram_user_id = $1 FOR UPDATE`,
          [String(refCandidate)],
          client
        );
        if (refRes.rows.length > 0) {
          referrerId = String(refCandidate);
          referrerData = mapUserRow(refRes.rows[0]);
          referralCommission = roundMoney(chargeableCost * config.referralCommissionRate);
        }
      }
    }

    const publisherCommission =
      chargeableCost > 0
        ? calculatePublisherCommission(chargeableCost, config.platformFeeRate)
        : {
            grossAmountUsd: 0,
            platformFeeUsd: 0,
            netAmountUsd: 0
          };

    const netPublisherEarnings =
      chargeableCost > 0
        ? roundMoney(Math.max(0, publisherCommission.netAmountUsd - referralCommission))
        : 0;
    const nextSpent =
      chargeableCost > 0 ? roundMoney(prevSpent + chargeableCost) : prevSpent;
    const newRemainingBudget =
      totalCampaignBudget > 0
        ? roundMoney(Math.max(0, totalCampaignBudget - nextSpent))
        : chargeableCost > 0
          ? roundMoney(Math.max(0, latestRemaining - chargeableCost))
          : latestRemaining;

    const isNowExhausted =
      newRemainingBudget <= 0 ||
      (totalCampaignBudget > 0 && nextSpent >= totalCampaignBudget);

    const shouldUnlockReward =
      isNowExhausted &&
      totalCampaignBudget > 0 &&
      rewardAmountUsd > 0 &&
      currentRewardStatus === BUDGET_REWARD_STATUS.PENDING;

    const nextRewardStatus = shouldUnlockReward
      ? BUDGET_REWARD_STATUS.CLAIMABLE
      : currentRewardStatus;

    const prevSettledAmount = roundMoney(
      Number(freshLogData.settledAmount ?? freshLogRaw.earned_usd ?? 0)
    );
    const nextSettledAmount = roundMoney(prevSettledAmount + chargeableCost);

    await query(
      `UPDATE ${Tables.POST_LOGS}
       SET views = $2,
           earned_usd = $3,
           extra = $4::jsonb,
           updated_at = NOW()
       WHERE id = $1`,
      [
        logId,
        effectiveCurrentViews,
        nextSettledAmount,
        JSON.stringify({
          ...txPrevLogExtra,
          ...computedDelta.nextExtraPatch,
          unbilledCostUsd: nextUnbilledCostUsd,
          settledAmount: nextSettledAmount,
          lastCheckedAt: attemptTimestamp,
          lastViewSyncAt: attemptTimestamp,
          lastViewSyncReason: null,
          viewsUnavailableCount: 0,
          updatedAt: attemptTimestamp
        })
      ],
      client
    );

    const nextCampTotalViews = Number(campData.totalViews || 0) + deltaViews;
    const nextCampStats = {
      ...(campData.stats || {}),
      totalViews: nextCampTotalViews,
      lastSyncAt: attemptTimestamp
    };

    await query(
      `UPDATE ${Tables.CAMPAIGNS}
       SET budget_usd = $2,
           spent_budget_usd = $3,
           remaining_budget_usd = $4,
           total_views = $5,
           stats = $6::jsonb,
           status = $7,
           budget_reward_tier_id = $8,
           budget_reward_rate = $9,
           budget_reward_percentage = $10,
           budget_reward_amount_usd = $11,
           budget_reward_status = $12,
           updated_at = $13
       WHERE id = $1`,
      [
        campaignId,
        totalCampaignBudget,
        nextSpent,
        newRemainingBudget,
        nextCampTotalViews,
        JSON.stringify(nextCampStats),
        isNowExhausted ? "paused" : campData.status,
        campData.budgetRewardTierId || rewardCalc.tierId,
        rewardRate,
        rewardPercentage,
        rewardAmountUsd,
        nextRewardStatus,
        attemptTimestamp
      ],
      client
    );

    await query(
      `UPDATE ${Tables.CHANNELS}
       SET total_views_delivered = $2,
           total_earned = $3,
           updated_at = $4
       WHERE id = $1`,
      [
        channelId,
        Number(chData.totalViewsDelivered || 0) + deltaViews,
        roundMoney(Number(chData.totalEarned || 0) + netPublisherEarnings),
        attemptTimestamp
      ],
      client
    );

    if (publisherData) {
      const nextPending = roundMoney(
        (publisherData.pendingEarningsUsd || 0) + netPublisherEarnings
      );
      const nextTotalEarned = roundMoney(
        (publisherData.totalEarnedUsd || 0) + netPublisherEarnings
      );

      await query(
        `UPDATE ${Tables.USERS}
         SET pending_earnings_usd = $2,
             total_earned_usd = $3,
             updated_at = $4::timestamptz
         WHERE telegram_user_id = $1`,
        [txPublisherId, nextPending, nextTotalEarned, nowIso],
        client
      );

      if (chargeableCost > 0 && netPublisherEarnings > 0) {
        const holdId = generateId("hold");
        const holdRec = createEarningHoldRecord({
          id: holdId,
          userId: txPublisherId,
          sourceType: "ad_payout",
          sourceId: logId,
          grossAmountUsd: publisherCommission.grossAmountUsd,
          platformFeeUsd: publisherCommission.platformFeeUsd,
          commissionPaidUsd: publisherCommission.platformFeeUsd,
          netAmountUsd: netPublisherEarnings,
          released: false,
          earnedAt: nowIso,
          releaseAt: releaseAtIso
        });

        await query(
          `INSERT INTO ${Tables.EARNING_HOLDS} (
            id, user_id, source_type, source_id, gross_amount_usd, platform_fee_usd,
            commission_paid_usd, net_amount_usd, released, earned_at, release_at, released_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, FALSE, $9::timestamptz, $10::timestamptz, NULL)`,
          [
            holdRec.id,
            holdRec.userId,
            holdRec.sourceType,
            holdRec.sourceId,
            holdRec.grossAmountUsd,
            holdRec.platformFeeUsd,
            holdRec.commissionPaidUsd,
            holdRec.netAmountUsd,
            holdRec.earnedAt,
            holdRec.releaseAt
          ],
          client
        );

        const pubTxId = generateId("tx");
        const pubTxRec = createTransactionRecord({
          id: pubTxId,
          userId: txPublisherId,
          userTelegramId: txPublisherId,
          walletType: "publisher",
          type: TRANSACTION_TYPES.EARNING,
          status: TRANSACTION_STATUS.COMPLETED,
          amountUsd: netPublisherEarnings,
          feeUsd: 0,
          netAmountUsd: netPublisherEarnings,
          campaignId,
          notes: `أرباح مشاهدات (${deltaViews} مشاهدة) - تُتاح للسحب بعد ${config.earningsHoldHours} ساعة`,
          createdAt: nowIso,
          updatedAt: nowIso
        });

        await query(
          `INSERT INTO ${Tables.TRANSACTIONS} (
            id, user_id, wallet_type, type, status, amount_usd, fee_usd, net_amount_usd,
            network, address, txid, campaign_id, reward_claim_id, from_user_id, notes,
            created_at, updated_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::timestamptz, $17::timestamptz)`,
          [
            pubTxRec.id,
            pubTxRec.userId,
            pubTxRec.walletType,
            pubTxRec.type,
            pubTxRec.status,
            pubTxRec.amountUsd,
            pubTxRec.feeUsd,
            pubTxRec.netAmountUsd,
            pubTxRec.network,
            pubTxRec.address,
            pubTxRec.txid,
            pubTxRec.campaignId,
            pubTxRec.rewardClaimId,
            pubTxRec.fromUserId,
            pubTxRec.notes,
            nowIso,
            nowIso
          ],
          client
        );
      }
    }

    if (chargeableCost > 0 && referrerData && referrerId && referralCommission > 0) {
      const nextRefTotal = roundMoney(
        (referrerData.referralEarningsUsd || 0) + referralCommission
      );
      const nextRefEarned = roundMoney(
        (referrerData.totalEarnedUsd || 0) + referralCommission
      );

      await query(
        `UPDATE ${Tables.USERS}
         SET referral_earnings_usd = $2,
             total_earned_usd = $3,
             updated_at = $4::timestamptz
         WHERE telegram_user_id = $1`,
        [referrerId, nextRefTotal, nextRefEarned, nowIso],
        client
      );

      const refHoldId = generateId("hold");
      const refHoldRec = createEarningHoldRecord({
        id: refHoldId,
        userId: referrerId,
        sourceType: "referral_commission",
        sourceId: logId,
        grossAmountUsd: referralCommission,
        commissionPaidUsd: 0,
        netAmountUsd: referralCommission,
        released: false,
        earnedAt: nowIso,
        releaseAt: releaseAtIso
      });

      await query(
        `INSERT INTO ${Tables.EARNING_HOLDS} (
          id, user_id, source_type, source_id, gross_amount_usd, commission_paid_usd,
          net_amount_usd, released, earned_at, release_at, released_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, FALSE, $8::timestamptz, $9::timestamptz, NULL)`,
        [
          refHoldRec.id,
          refHoldRec.userId,
          refHoldRec.sourceType,
          refHoldRec.sourceId,
          refHoldRec.grossAmountUsd,
          refHoldRec.commissionPaidUsd,
          refHoldRec.netAmountUsd,
          refHoldRec.earnedAt,
          refHoldRec.releaseAt
        ],
        client
      );

      const refTxId = generateId("tx");
      const refTxRec = createTransactionRecord({
        id: refTxId,
        userId: referrerId,
        userTelegramId: referrerId,
        walletType: "publisher",
        type: TRANSACTION_TYPES.REFERRAL_COMMISSION,
        status: TRANSACTION_STATUS.COMPLETED,
        amountUsd: referralCommission,
        feeUsd: 0,
        netAmountUsd: referralCommission,
        campaignId,
        fromUserId: txPublisherId || null,
        notes: `عمولة إحالة من مشاهدات (${deltaViews} مشاهدة) - تُتاح للسحب بعد ${config.earningsHoldHours} ساعة`,
        createdAt: nowIso,
        updatedAt: nowIso
      });

      await query(
        `INSERT INTO ${Tables.TRANSACTIONS} (
          id, user_id, wallet_type, type, status, amount_usd, fee_usd, net_amount_usd,
          network, address, txid, campaign_id, reward_claim_id, from_user_id, notes,
          created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::timestamptz, $17::timestamptz)`,
        [
          refTxRec.id,
          refTxRec.userId,
          refTxRec.walletType,
          refTxRec.type,
          refTxRec.status,
          refTxRec.amountUsd,
          refTxRec.feeUsd,
          refTxRec.netAmountUsd,
          refTxRec.network,
          refTxRec.address,
          refTxRec.txid,
          refTxRec.campaignId,
          refTxRec.rewardClaimId,
          refTxRec.fromUserId,
          refTxRec.notes,
          nowIso,
          nowIso
        ],
        client
      );
    }

    let rewardInfo = null;
    if (shouldUnlockReward && advertiserId) {
      const rewardLockRes = await query(
        `SELECT telegram_user_id, claimable_budget_rewards_usd
         FROM ${Tables.USERS}
         WHERE telegram_user_id = $1
         FOR UPDATE`,
        [advertiserId],
        client
      );
      if (rewardLockRes.rows.length > 0) {
        const currentClaimable = roundMoney(
          rewardLockRes.rows[0].claimable_budget_rewards_usd || 0
        );
        await query(
          `UPDATE ${Tables.USERS}
           SET claimable_budget_rewards_usd = $2,
               updated_at = $3::timestamptz
           WHERE telegram_user_id = $1`,
          [advertiserId, roundMoney(currentClaimable + rewardAmountUsd), nowIso],
          client
        );
      }

      const rewardTxId = generateId("tx");
      const rewardTxRec = createTransactionRecord({
        id: rewardTxId,
        userId: advertiserId,
        userTelegramId: advertiserId,
        walletType: "advertiser",
        type: TRANSACTION_TYPES.BUDGET_REWARD,
        status: TRANSACTION_STATUS.COMPLETED,
        amountUsd: rewardAmountUsd,
        feeUsd: 0,
        netAmountUsd: rewardAmountUsd,
        campaignId,
        notes: `مكافأة استهلاك ميزانية الحملة (${rewardPercentage}%) جاهزة للمطالبة`,
        createdAt: nowIso,
        updatedAt: nowIso
      });

      await query(
        `INSERT INTO ${Tables.TRANSACTIONS} (
          id, user_id, wallet_type, type, status, amount_usd, fee_usd, net_amount_usd,
          network, address, txid, campaign_id, reward_claim_id, from_user_id, notes,
          created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::timestamptz, $17::timestamptz)`,
        [
          rewardTxRec.id,
          rewardTxRec.userId,
          rewardTxRec.walletType,
          rewardTxRec.type,
          rewardTxRec.status,
          rewardTxRec.amountUsd,
          rewardTxRec.feeUsd,
          rewardTxRec.netAmountUsd,
          rewardTxRec.network,
          rewardTxRec.address,
          rewardTxRec.txid,
          rewardTxRec.campaignId,
          rewardTxRec.rewardClaimId,
          rewardTxRec.fromUserId,
          rewardTxRec.notes,
          nowIso,
          nowIso
        ],
        client
      );

      rewardInfo = {
        campaignId,
        advertiserId,
        campaignTitle: String(campData.title || "").trim(),
        budgetUsd: totalCampaignBudget,
        rewardPercentage,
        rewardAmountUsd
      };
    }

    return {
      settled: true,
      deltaViews,
      chargeableCost,
      nextUnbilledCostUsd,
      budgetExhausted: isNowExhausted,
      rewardInfo
    };
  });
}

export async function syncViewsAndSettle() {
  const checkChatId = sanitizeEnvId(VIEWS_CHECK_CHAT_ID);
  const syncStartedAt = Date.now();
  const effectiveTimeBudgetMs = Math.max(
    5000,
    SYNC_TIME_BUDGET_MS - SYNC_BUDGET_SAFETY_MARGIN_MS
  );

  if (!BOT_TOKEN) {
    return { syncedLogs: 0, status: "skipped", reason: "missing_bot_token" };
  }

  if (!checkChatId) {
    return { syncedLogs: 0, status: "skipped", reason: "missing_views_check_chat_id" };
  }

  const configuredBatch = Math.max(1, Math.floor(Number(VIEWS_SYNC_BATCH_SIZE) || 10));
  const maxBatchLimit = Math.max(
    configuredBatch,
    Math.floor(Number(VIEWS_SYNC_CONFIG?.maxBatchSize) || configuredBatch)
  );
  const batchLimit = Math.min(maxBatchLimit, configuredBatch);
  const minResyncIntervalMs = Math.max(
    15000,
    Number(VIEWS_SYNC_CONFIG?.minIntervalMs || config.liveStatsSyncIntervalMs || 60000)
  );
  const candidatePoolLimit = Math.min(Math.max(batchLimit * 3, batchLimit + 8), 60);

  let logsRes;
  try {
    logsRes = await query(
      `SELECT pl.id, pl.campaign_id, pl.channel_id, pl.chat_id, pl.message_id, pl.views, pl.earned_usd,
              pl.status, pl.extra, pl.updated_at, pl.created_at
       FROM ${Tables.POST_LOGS} pl
       INNER JOIN ${Tables.CAMPAIGNS} c ON c.id = pl.campaign_id
       WHERE pl.status = 'published'
         AND pl.message_id IS NOT NULL
         AND BTRIM(pl.message_id::text) <> ''
         AND LOWER(COALESCE(c.status, '')) = 'active'
         AND COALESCE(c.remaining_budget_usd, 0) > 0
       ORDER BY pl.updated_at DESC NULLS LAST
       LIMIT $1`,
      [candidatePoolLimit]
    );
  } catch (dbErr) {
    console.error(
      "[TG Ads syncViewsAndSettle error]: Failed to query published post logs ->",
      dbErr?.message || dbErr
    );
    throw dbErr;
  }

  if (logsRes.rows.length === 0) {
    return { syncedLogs: 0, status: "ok", reason: "no_published_logs" };
  }

  let syncedLogs = 0;
  let failedLogs = 0;
  let skippedRecentOrCooldownLogs = 0;
  let unavailableViewLogs = 0;
  let stoppedByBudget = false;

  const exhaustedCampaignIds = new Set();
  const cleanupCampaignIds = new Set();
  const rewardUnlockedNotifications = new Map();
  const caches = {
    campaignCache: new Map(),
    channelCache: new Map(),
    postLogCache: new Map()
  };

  const nowCheckMs = Date.now();
  const eligibleLogs = logsRes.rows
    .map((row) => ({ rawRow: row, data: mapPostLogRow(row) }))
    .filter(({ data }) => {
      if (!data.messageId || !data.campaignId || !data.channelId) return false;
      if (data.deletedFromChannel === true) return false;
      return true;
    })
    .sort((a, b) => {
      const aChecked = toTimeMs(a.data.lastCheckedAt ?? a.data.lastViewSyncAt ?? 0);
      const bChecked = toTimeMs(b.data.lastCheckedAt ?? b.data.lastViewSyncAt ?? 0);
      const aNeverChecked = aChecked <= 0 ? 1 : 0;
      const bNeverChecked = bChecked <= 0 ? 1 : 0;
      if (aNeverChecked !== bNeverChecked) return bNeverChecked - aNeverChecked;

      const aLagMs = aChecked > 0 ? Math.max(0, nowCheckMs - aChecked) : Number.MAX_SAFE_INTEGER;
      const bLagMs = bChecked > 0 ? Math.max(0, nowCheckMs - bChecked) : Number.MAX_SAFE_INTEGER;
      const aRecencyMs = toTimeMs(a.rawRow?.updated_at ?? a.rawRow?.created_at ?? 0);
      const bRecencyMs = toTimeMs(b.rawRow?.updated_at ?? b.rawRow?.created_at ?? 0);

      const aPriority = aLagMs * 0.7 + (aRecencyMs / 1000) * 0.3;
      const bPriority = bLagMs * 0.7 + (bRecencyMs / 1000) * 0.3;
      if (bPriority !== aPriority) return bPriority - aPriority;
      return String(a.data.id || "").localeCompare(String(b.data.id || ""));
    })
    .slice(0, batchLimit);

  for (const { data: log } of eligibleLogs) {
    if (Date.now() - syncStartedAt >= effectiveTimeBudgetMs) {
      stoppedByBudget = true;
      break;
    }

    const campaignId = String(log.campaignId || "").trim();
    const channelId = String(log.channelId || "").trim();
    const logId = String(log.id || "").trim();
    if (!campaignId || !channelId || !logId) continue;

    const lastCheckedMs = toTimeMs(log.lastCheckedAt ?? log.lastViewSyncAt ?? 0);
    const prevExtraForCheck = parseJsonSafe(log.extra, {});
    const unavailableStreak = parseNonNegativeIntSafe(prevExtraForCheck.viewsUnavailableCount) ?? 0;
    const effectiveMinIntervalMs =
      unavailableStreak > 0
        ? Math.min(
            minResyncIntervalMs * 4,
            Math.round(minResyncIntervalMs * Math.pow(1.5, Math.min(unavailableStreak, 4)))
          )
        : minResyncIntervalMs;

    if (lastCheckedMs > 0 && nowCheckMs - lastCheckedMs < effectiveMinIntervalMs) {
      skippedRecentOrCooldownLogs += 1;
      continue;
    }

    try {
      let campaign = caches.campaignCache.get(campaignId);
      let channel = caches.channelCache.get(channelId);
      const needCampaign = !campaign;
      const needChannel = !channel;

      if (needCampaign || needChannel) {
        const [cRes, chRes] = await Promise.all([
          needCampaign
            ? query(
                `SELECT id, title, status, advertiser_id, budget_usd, spent_budget_usd, remaining_budget_usd,
                        budget_reward_tier_id, budget_reward_rate, budget_reward_percentage,
                        budget_reward_amount_usd, budget_reward_status, budget_reward_claimed, total_views, stats
                 FROM ${Tables.CAMPAIGNS}
                 WHERE id = $1
                 LIMIT 1`,
                [campaignId]
              )
            : Promise.resolve(null),
          needChannel
            ? query(
                `SELECT id, chat_id, username, status, bot_has_admin, bot_is_admin, cpm_price,
                        owner_id, owner_telegram_id, total_views_delivered, total_earned
                 FROM ${Tables.CHANNELS}
                 WHERE id = $1
                 LIMIT 1`,
                [channelId]
              )
            : Promise.resolve(null)
        ]);

        if (needCampaign) {
          campaign = cRes?.rows?.[0] ? mapCampaignRow(cRes.rows[0]) : null;
          caches.campaignCache.set(campaignId, campaign);
        }
        if (needChannel) {
          channel = chRes?.rows?.[0] ? mapChannelRow(chRes.rows[0]) : null;
          caches.channelCache.set(channelId, channel);
        }
      }

      if (!campaign || !channel) continue;

      const campaignStatusLower = String(campaign.status || "").toLowerCase();
      const campaignRemaining = Number(campaign.remainingBudgetUsd ?? 0);
      const isCampaignActive =
        campaignStatusLower === "active" &&
        !ENDED_CAMPAIGN_STATUSES.has(campaignStatusLower) &&
        campaignRemaining > 0;

      const channelStatusLower = String(channel.status || "").toLowerCase();
      const hasAdmin = Boolean(channel.botHasAdmin ?? channel.botIsAdmin);
      const isChannelValid = channelStatusLower === "approved" && hasAdmin && Boolean(channel.chatId);

      if (!isCampaignActive || !isChannelValid) {
        if (campaignRemaining <= 0) exhaustedCampaignIds.add(campaignId);
        await withTransaction(async (client) => {
          await updatePostLogSyncMetadataInsideTx(client, {
            logId,
            viewsValue: log.countedViews ?? log.trackedViews ?? log.views ?? 0,
            reason: !isCampaignActive ? "campaign_inactive_or_exhausted" : "channel_invalid",
            timestamp: Date.now(),
            isUnavailable: false
          });
        });
        invalidateSettlementCaches(caches, { campaignId, channelId, logId });
        continue;
      }

      const previousRecordedViews = Math.max(
        0,
        Number(log.countedViews ?? log.trackedViews ?? log.views ?? 0)
      );

      const {
        views: forwardedViews,
        deletedFromChannel,
        sourceKind,
        skipped: fetchSkipped,
        reason: fetchReason
      } = await fetchForwardedMessageViews(
        channel.chatId,
        log.messageId,
        log.id,
        channel.username
      );

      const attemptTimestamp = Date.now();

      if (fetchSkipped) {
        skippedRecentOrCooldownLogs += 1;
        continue;
      }

      if (deletedFromChannel) {
        await withTransaction(async (client) => {
          await markPostLogDeletedInsideTx(client, {
            logId,
            messageId: log.messageId,
            timestamp: attemptTimestamp
          });
        });
        cleanupCampaignIds.add(campaignId);
        invalidateSettlementCaches(caches, { campaignId, channelId, logId });
        continue;
      }

      const parsedForwardedViews = parseNonNegativeIntSafe(forwardedViews);
      const effectiveReason =
        parsedForwardedViews === null ? fetchReason || "views_unavailable" : null;

      if (parsedForwardedViews === null) {
        unavailableViewLogs += 1;
        await withTransaction(async (client) => {
          await updatePostLogSyncMetadataInsideTx(client, {
            logId,
            viewsValue: previousRecordedViews,
            reason: effectiveReason,
            timestamp: attemptTimestamp,
            isUnavailable: true
          });
        });
        invalidateSettlementCaches(caches, { campaignId, channelId, logId });
        continue;
      }

      const settlementResult = await settleFetchedPostViewsInTransaction({
        logId,
        campaignId,
        channelId,
        expectedMessageId: log.messageId,
        parsedForwardedViews,
        sourceKind: sourceKind || "unknown",
        attemptTimestamp
      });

      invalidateSettlementCaches(caches, { campaignId, channelId, logId });

      if (settlementResult.needsCleanupSync) {
        cleanupCampaignIds.add(campaignId);
      }

      if (settlementResult.settled) {
        syncedLogs += 1;
      }

      if (settlementResult.rewardInfo && settlementResult.rewardInfo.campaignId) {
        rewardUnlockedNotifications.set(
          settlementResult.rewardInfo.campaignId,
          settlementResult.rewardInfo
        );
      }

      if (settlementResult.budgetExhausted && campaignId) {
        exhaustedCampaignIds.add(campaignId);
      }

      if (BATCH_INTER_ITEM_DELAY_MS > 0) {
        await sleepMs(BATCH_INTER_ITEM_DELAY_MS);
      }
    } catch (logErr) {
      failedLogs += 1;
      console.error(
        `[TG Ads syncViewsAndSettle error] (log=${logId}, campaign=${campaignId}, channel=${channelId}): Failed settling views/budget -> ${logErr?.message || logErr}`
      );
      invalidateSettlementCaches(caches, { campaignId, channelId, logId });
    }
  }

  for (const cleanupCampaignId of cleanupCampaignIds) {
    try {
      await syncCampaignPublishedStats(cleanupCampaignId);
    } catch (statsErr) {
      console.error(
        `[TG Ads syncViewsAndSettle error] (campaign=${cleanupCampaignId}): Failed syncing published stats after deletion -> ${statsErr?.message || statsErr}`
      );
    }
  }

  for (const exhaustedCampaignId of exhaustedCampaignIds) {
    try {
      await removeCampaignPostsFromChannels(exhaustedCampaignId, "paused");
    } catch (removeErr) {
      console.error(
        `[TG Ads syncViewsAndSettle error] (campaign=${exhaustedCampaignId}): Failed pausing/removing posts after budget exhaustion -> ${removeErr?.message || removeErr}`
      );
    }
  }

  for (const rewardInfo of rewardUnlockedNotifications.values()) {
    try {
      await sendSystemNotification(
        rewardInfo.advertiserId,
        "مكافأة استهلاك الميزانية جاهزة للمطالبة! 🎉",
        `تهانينا! تم استهلاك ميزانية حملتك "${rewardInfo.campaignTitle}" ($${rewardInfo.budgetUsd.toFixed(2)}) في TG Ads بالكامل. أصبحت مكافأتك بنسبة ${rewardInfo.rewardPercentage}% وقيمتها $${rewardInfo.rewardAmountUsd.toFixed(2)} جاهزة للمطالبة وإضافتها إلى رصيدك الإعلاني.`,
        "reward"
      );
    } catch (notifyErr) {
      console.error(
        `[TG Ads syncViewsAndSettle reward notification Error] (${rewardInfo.campaignId}):`,
        notifyErr?.message || notifyErr
      );
    }
  }

  return {
    syncedLogs,
    failedLogs,
    skippedRecentOrCooldownLogs,
    unavailableViewLogs,
    stoppedByBudget,
    status: failedLogs > 0 ? "partial_error" : "ok"
  };
}
