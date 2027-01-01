import {
  BUDGET_REWARD_STATUS,
  roundMoney,
  roundExact,
  calculateBudgetReward,
  mapCampaignRow
} from "../models.js";
import { query, withTransaction, Tables } from "../config/neonConfig.js";
import { sortByCreatedAtDesc } from "./walletService.js";

const DEFAULT_QUERY_LIMIT = 50;

export async function initializeCampaignBudgetReward(campaignId, budgetUsdInput = null) {
  const safeCampaignId = String(campaignId || "").trim();
  if (!safeCampaignId) {
    throw new Error("معرف الحملة مطلوب لتهيئة مكافأة الميزانية");
  }

  return withTransaction(async (client) => {
    const campRes = await query(
      `SELECT * FROM ${Tables.CAMPAIGNS} WHERE id = $1 FOR UPDATE`,
      [safeCampaignId],
      client
    );
    if (campRes.rows.length === 0) {
      throw new Error("الحملة غير موجودة");
    }

    const campData = mapCampaignRow(campRes.rows[0]);
    const totalBudget = roundMoney(
      budgetUsdInput !== null && budgetUsdInput !== undefined
        ? budgetUsdInput
        : campData.budgetUsd ?? 0
    );
    const spentBudget = roundMoney(campData.spentUsd ?? 0);
    const remainingBudget = roundMoney(
      campData.remainingBudgetUsd ?? Math.max(0, totalBudget - spentBudget)
    );

    const isExhausted = totalBudget > 0 && (remainingBudget <= 0 || spentBudget >= totalBudget);
    const rewardCalc = calculateBudgetReward(totalBudget, spentBudget, isExhausted);

    const existingStatus = campData.budgetRewardStatus;
    let nextStatus = BUDGET_REWARD_STATUS.PENDING;
    if (
      existingStatus === BUDGET_REWARD_STATUS.CLAIMED ||
      campData.budgetRewardClaimed === true
    ) {
      nextStatus = BUDGET_REWARD_STATUS.CLAIMED;
    } else if (rewardCalc.budgetExhausted) {
      nextStatus = BUDGET_REWARD_STATUS.CLAIMABLE;
    }

    const rewardRate = roundExact(rewardCalc.rewardRate, 4);
    const rewardPercentage = rewardCalc.rewardPercentage;
    const rewardAmountUsd = rewardCalc.rewardAmountUsd;
    const claimedAt =
      nextStatus === BUDGET_REWARD_STATUS.CLAIMED
        ? campData.budgetRewardClaimedAt || new Date().toISOString()
        : null;
    const claimId = campData.budgetRewardClaimId || null;
    const nowTs = Date.now();

    const hasRewardChanges =
      campData.budgetRewardTierId !== rewardCalc.tierId ||
      Number(campData.budgetRewardRate ?? NaN) !== rewardRate ||
      Number(campData.budgetRewardPercentage ?? NaN) !== rewardPercentage ||
      Number(campData.budgetRewardAmountUsd ?? NaN) !== rewardAmountUsd ||
      campData.budgetRewardStatus !== nextStatus ||
      Boolean(campData.budgetRewardClaimed) !== (nextStatus === BUDGET_REWARD_STATUS.CLAIMED) ||
      (campData.budgetRewardClaimedAt || null) !== claimedAt ||
      (campData.budgetRewardClaimId || null) !== claimId;

    if (hasRewardChanges) {
      await query(
        `UPDATE ${Tables.CAMPAIGNS}
         SET budget_reward_tier_id = $2,
             budget_reward_rate = $3,
             budget_reward_percentage = $4,
             budget_reward_amount_usd = $5,
             budget_reward_status = $6,
             budget_reward_claimed = $7,
             budget_reward_claimed_at = $8,
             budget_reward_claim_id = $9,
             updated_at = $10
         WHERE id = $1`,
        [
          safeCampaignId,
          rewardCalc.tierId,
          rewardRate,
          rewardPercentage,
          rewardAmountUsd,
          nextStatus,
          nextStatus === BUDGET_REWARD_STATUS.CLAIMED,
          claimedAt,
          claimId,
          nowTs
        ],
        client
      );
    }

    return {
      campaignId: safeCampaignId,
      advertiserId: String(campData.advertiserId || "").trim(),
      campaignTitle: String(campData.title || "").trim(),
      budgetUsd: totalBudget,
      spentUsd: spentBudget,
      remainingBudgetUsd: remainingBudget,
      budgetRewardTierId: rewardCalc.tierId,
      budgetRewardRate: rewardRate,
      budgetRewardPercentage: rewardPercentage,
      budgetRewardAmountUsd: rewardAmountUsd,
      budgetRewardStatus: nextStatus,
      budgetRewardClaimed: nextStatus === BUDGET_REWARD_STATUS.CLAIMED,
      budgetRewardClaimedAt: claimedAt,
      budgetRewardClaimId: claimId,
      updatedAt: nowTs
    };
  });
}

export async function getAdvertiserBudgetRewards(advertiserId) {
  const safeAdvertiserId = String(advertiserId || "").trim();
  if (!safeAdvertiserId) {
    return {
      advertiserId: "",
      summary: {
        totalCampaignsWithRewards: 0,
        pendingAmountUsd: 0,
        claimableAmountUsd: 0,
        claimedAmountUsd: 0,
        pendingCount: 0,
        claimableCount: 0,
        claimedCount: 0
      },
      rewards: [],
      claimsHistory: []
    };
  }

  try {
    const [campRes, claimsRes] = await Promise.all([
      query(
        `SELECT id, title, status, budget_usd, spent_budget_usd, remaining_budget_usd,
                budget_reward_tier_id, budget_reward_rate, budget_reward_percentage,
                budget_reward_amount_usd, budget_reward_status, budget_reward_claimed,
                budget_reward_claimed_at, budget_reward_claim_id, created_at, updated_at
         FROM ${Tables.CAMPAIGNS}
         WHERE advertiser_id = $1
         LIMIT $2`,
        [safeAdvertiserId, DEFAULT_QUERY_LIMIT]
      ),
      query(
        `SELECT id, user_id, campaign_id, campaign_title, campaign_budget_usd,
                spent_budget_usd, tier_id, reward_rate, reward_percentage,
                reward_amount_usd, status, transaction_id, notes, created_at, claimed_at
         FROM ${Tables.BUDGET_REWARD_CLAIMS}
         WHERE user_id = $1
         ORDER BY created_at DESC
         LIMIT $2`,
        [safeAdvertiserId, DEFAULT_QUERY_LIMIT]
      )
    ]);

    let pendingAmountUsd = 0;
    let claimableAmountUsd = 0;
    let claimedAmountUsd = 0;
    let pendingCount = 0;
    let claimableCount = 0;
    let claimedCount = 0;

    const rewardsList = [];

    for (const row of campRes.rows) {
      const c = mapCampaignRow(row);
      const campId = c.id;
      const budgetUsd = roundMoney(c.budgetUsd ?? 0);
      const spentUsd = roundMoney(c.spentUsd ?? 0);
      const remainingBudgetUsd = roundMoney(
        c.remainingBudgetUsd ?? Math.max(0, budgetUsd - spentUsd)
      );

      const isExhausted =
        budgetUsd > 0 && (remainingBudgetUsd <= 0 || spentUsd >= budgetUsd);
      const rewardCalc = calculateBudgetReward(budgetUsd, spentUsd, isExhausted);

      const rewardRate = roundExact(c.budgetRewardRate ?? rewardCalc.rewardRate, 4);
      const rewardPercentage = Number(c.budgetRewardPercentage ?? rewardCalc.rewardPercentage);
      const rewardAmountUsd = roundMoney(
        c.budgetRewardAmountUsd ?? roundMoney(budgetUsd * rewardRate)
      );

      let status = c.budgetRewardStatus;
      if (!Object.values(BUDGET_REWARD_STATUS).includes(status)) {
        if (c.budgetRewardClaimed === true || c.budgetRewardClaimedAt) {
          status = BUDGET_REWARD_STATUS.CLAIMED;
        } else if (rewardCalc.budgetExhausted) {
          status = BUDGET_REWARD_STATUS.CLAIMABLE;
        } else {
          status = BUDGET_REWARD_STATUS.PENDING;
        }
      }

      if (status === BUDGET_REWARD_STATUS.CLAIMED) {
        claimedAmountUsd = roundMoney(claimedAmountUsd + rewardAmountUsd);
        claimedCount += 1;
      } else if (status === BUDGET_REWARD_STATUS.CLAIMABLE) {
        claimableAmountUsd = roundMoney(claimableAmountUsd + rewardAmountUsd);
        claimableCount += 1;
      } else {
        pendingAmountUsd = roundMoney(pendingAmountUsd + rewardAmountUsd);
        pendingCount += 1;
      }

      const progressPercent =
        budgetUsd > 0 ? Math.min(100, roundMoney((spentUsd / budgetUsd) * 100)) : 0;

      rewardsList.push({
        campaignId: campId,
        campaignTitle: String(c.title || "").trim(),
        campaignStatus: String(c.status || "").trim(),
        budgetUsd,
        spentUsd,
        remainingBudgetUsd,
        progressPercent,
        tierId: String(c.budgetRewardTierId || rewardCalc.tierId),
        rewardRate,
        rewardPercentage,
        rewardAmountUsd,
        status,
        claimed: status === BUDGET_REWARD_STATUS.CLAIMED,
        claimedAt: c.budgetRewardClaimedAt || null,
        claimId: c.budgetRewardClaimId || null,
        createdAt: c.createdAt || null,
        updatedAt: c.updatedAt || null
      });
    }

    const claimsHistory = sortByCreatedAtDesc(
      claimsRes.rows.map((r) => ({
        id: r.id,
        userId: r.user_id,
        advertiserId: r.user_id,
        campaignId: r.campaign_id,
        campaignTitle: r.campaign_title || "",
        campaignBudgetUsd: roundMoney(r.campaign_budget_usd ?? 0),
        spentBudgetUsd: roundMoney(r.spent_budget_usd ?? 0),
        tierId: r.tier_id || "tier_starter",
        rewardRate: roundExact(r.reward_rate ?? 0.05, 4),
        rewardPercentage: Number(r.reward_percentage ?? 5),
        rewardAmountUsd: roundMoney(r.reward_amount_usd ?? 0),
        status: r.status || BUDGET_REWARD_STATUS.CLAIMED,
        transactionId: r.transaction_id || null,
        notes: r.notes || "",
        createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at,
        claimedAt: r.claimed_at instanceof Date ? r.claimed_at.toISOString() : r.claimed_at
      }))
    );

    return {
      advertiserId: safeAdvertiserId,
      summary: {
        totalCampaignsWithRewards: rewardsList.length,
        pendingAmountUsd,
        claimableAmountUsd,
        claimedAmountUsd,
        pendingCount,
        claimableCount,
        claimedCount
      },
      rewards: sortByCreatedAtDesc(rewardsList),
      claimsHistory
    };
  } catch (error) {
    console.error("[TG Ads getAdvertiserBudgetRewards Error]:", error.message);
    throw error;
  }
}
