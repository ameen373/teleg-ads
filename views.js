import {
  db,
  CONFIG,
  TRANSACTION_TYPES,
  TRANSACTION_STATUS,
  roundExact,
  roundMoney,
  createUserRecord,
  createEarningHoldRecord,
  createTransactionRecord
} from "./models.js";

export const VIEWS_SYNC_BATCH_SIZE = 20;
export const AUTO_SYNC_INTERVAL_MS = 2 * 60 * 1000;
export const LIVE_STATS_SYNC_INTERVAL_MS = 60 * 1000;

export function sanitizeEnvId(rawValue) {
  return String(rawValue || "")
    .replace(/['"\s]/g, "")
    .trim();
}

export function normalizeValidMessageId(rawMessageId) {
  if (rawMessageId === null || rawMessageId === undefined || rawMessageId === "") {
    return null;
  }
  if (typeof rawMessageId === "boolean" || typeof rawMessageId === "object") {
    return null;
  }
  const strVal = String(rawMessageId).trim();
  if (!/^\d+$/.test(strVal)) {
    return null;
  }
  const parsed = Number(strVal);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    return null;
  }
  return parsed;
}

export function normalizeChatIdValue(rawChatId) {
  if (rawChatId === null || rawChatId === undefined) return "";
  if (typeof rawChatId === "number") {
    return Number.isSafeInteger(rawChatId) && rawChatId !== 0 ? String(rawChatId) : "";
  }
  const strVal = String(rawChatId).trim();
  if (!strVal || strVal === "0" || strVal === "null" || strVal === "undefined") {
    return "";
  }
  return strVal;
}

export function isTelegramMessageMissingError(errorMessage) {
  const msg = String(errorMessage || "").toLowerCase();
  return (
    msg.includes("message to forward not found") ||
    msg.includes("message_id_invalid") ||
    msg.includes("message not found") ||
    msg.includes("message identifier is not specified")
  );
}

export function isForceSyncRequested(req) {
  const raw = String(req?.query?.forceSync ?? req?.query?.sync ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function toTimeMsInternal(val) {
  if (!val) return 0;
  if (typeof val === "object" && typeof val.toMillis === "function") {
    return val.toMillis();
  }
  if (typeof val === "object" && typeof val._seconds === "number") {
    return val._seconds * 1000;
  }
  if (typeof val === "number") return val;
  const parsed = new Date(val).getTime();
  return Number.isNaN(parsed) ? 0 : parsed;
}

export function createViewsManager({
  botToken,
  botUsername,
  viewsCheckChatId,
  config,
  collections,
  telegramApi,
  ensureUserDoc,
  generateId,
  sendSystemNotification,
  fetchTelegramChannelSnapshot,
  dispatchCampaign,
  syncCampaignPublishedStats,
  removeCampaignPostsFromChannels
}) {
  let inMemoryLastSyncAt = 0;

  async function fetchForwardedMessageViews(channelChatId, messageId, logId = "") {
    const checkChatId = sanitizeEnvId(viewsCheckChatId);
    const fromChatId = normalizeChatIdValue(channelChatId);
    const validMessageId = normalizeValidMessageId(messageId);

    if (!checkChatId) {
      console.warn(
        `[syncViewsAndSettle views skipped] (log=${logId}, from=${fromChatId || "missing"}, msg=${String(messageId ?? "")}): VIEWS_CHECK_CHAT_ID is not configured.`
      );
      return { views: null, deletedFromChannel: false, invalidMessage: false };
    }

    if (!fromChatId || !validMessageId || Number(validMessageId) <= 0) {
      console.warn(
        `[syncViewsAndSettle forwardMessage skipped invalid reference] (log=${logId}, checkChat=${checkChatId}, from=${fromChatId || "missing"}, rawMsg=${String(messageId ?? "")})`
      );
      return { views: null, deletedFromChannel: false, invalidMessage: true };
    }

    let forwarded = null;
    try {
      forwarded = await telegramApi("forwardMessage", {
        chat_id: checkChatId,
        from_chat_id: fromChatId,
        message_id: validMessageId,
        disable_notification: true
      });

      if (typeof forwarded?.views === "number" && Number.isFinite(forwarded.views)) {
        return {
          views: Math.max(0, Number(forwarded.views)),
          deletedFromChannel: false,
          invalidMessage: false
        };
      }
      return { views: null, deletedFromChannel: false, invalidMessage: false };
    } catch (err) {
      const errMsg = err?.message || String(err);
      console.warn(
        `[syncViewsAndSettle forwardMessage error] (log=${logId}, checkChat=${checkChatId}, from=${fromChatId}, msg=${validMessageId}):`,
        errMsg
      );
      if (isTelegramMessageMissingError(errMsg)) {
        return { views: null, deletedFromChannel: true, invalidMessage: false };
      }
      return { views: null, deletedFromChannel: false, invalidMessage: false };
    } finally {
      const forwardedMsgId = normalizeValidMessageId(forwarded?.message_id);
      if (forwardedMsgId && Number(forwardedMsgId) > 0) {
        await telegramApi("deleteMessage", {
          chat_id: checkChatId,
          message_id: forwardedMsgId
        }).catch(() => {});
      }
    }
  }

  async function syncViewsAndSettle() {
    if (!botToken || !sanitizeEnvId(viewsCheckChatId)) return { syncedLogs: 0 };

    const logsSnap = await collections.postLogs.get();
    let syncedLogs = 0;
    const exhaustedCampaignIds = new Set();

    const eligibleLogs = logsSnap.docs
      .map((docSnap) => ({ docSnap, data: docSnap.data() || {} }))
      .filter(({ data }) => {
        const statusLower = String(data.status || "").toLowerCase();
        const validMessageId = normalizeValidMessageId(data.messageId);
        if (!validMessageId || Number(validMessageId) <= 0) return false;
        if (data.deletedFromChannel === true) return false;
        if (
          statusLower === "completed" ||
          statusLower === "ended" ||
          statusLower === "paused" ||
          statusLower === "deleted" ||
          statusLower === "deleted_by_publisher"
        ) {
          return false;
        }
        return true;
      })
      .sort((a, b) => {
        const aChecked = toTimeMsInternal(a.data.lastCheckedAt ?? a.data.lastViewSyncAt ?? 0);
        const bChecked = toTimeMsInternal(b.data.lastCheckedAt ?? b.data.lastViewSyncAt ?? 0);
        return aChecked - bChecked;
      })
      .slice(0, VIEWS_SYNC_BATCH_SIZE);

    for (const { docSnap: logDoc, data: log } of eligibleLogs) {
      const checkTimestamp = Date.now();
      const validMessageId = normalizeValidMessageId(log.messageId);
      if (!validMessageId || Number(validMessageId) <= 0) {
        await logDoc.ref
          .update({
            messageId: null,
            lastCheckedAt: checkTimestamp,
            updatedAt: new Date().toISOString()
          })
          .catch(() => {});
        continue;
      }

      const campaignRef = collections.campaigns.doc(log.campaignId);
      const channelRef = collections.channels.doc(log.channelId);

      const [campaignSnap, channelSnap] = await Promise.all([campaignRef.get(), channelRef.get()]);
      if (!campaignSnap.exists || !channelSnap.exists) {
        await logDoc.ref
          .update({
            lastCheckedAt: checkTimestamp,
            updatedAt: new Date().toISOString()
          })
          .catch(() => {});
        continue;
      }

      const campaign = campaignSnap.data();
      const channel = channelSnap.data();

      const isCampaignActive = String(campaign.status || "").toLowerCase() === "active";
      const campaignRemaining = roundExact(
        campaign.remainingBudgetUsd ?? campaign.remainingBudget ?? 0,
        6
      );
      if (!isCampaignActive || campaignRemaining <= 0) {
        await logDoc.ref
          .update({
            lastCheckedAt: checkTimestamp,
            updatedAt: new Date().toISOString()
          })
          .catch(() => {});
        continue;
      }

      const sourceChatId = normalizeChatIdValue(channel.chatId || log.chatId || log.channelId);
      const previousRunViews = Number(log.previousRunViews || 0);
      const previousRecordedViews = Number(
        log.countedViews ?? log.trackedViews ?? previousRunViews
      );
      let currentViews = previousRecordedViews;

      const {
        views: forwardedViews,
        deletedFromChannel,
        invalidMessage
      } = await fetchForwardedMessageViews(sourceChatId, validMessageId, logDoc.id);

      if (invalidMessage) {
        await logDoc.ref
          .update({
            messageId: null,
            lastCheckedAt: checkTimestamp,
            updatedAt: new Date().toISOString()
          })
          .catch(() => {});
        continue;
      }

      if (deletedFromChannel) {
        await logDoc.ref
          .update({
            messageId: null,
            deletedFromChannel: true,
            status: "deleted_by_publisher",
            lastCheckedAt: checkTimestamp,
            updatedAt: new Date().toISOString()
          })
          .catch(() => {});
        if (log.campaignId && typeof syncCampaignPublishedStats === "function") {
          await syncCampaignPublishedStats(log.campaignId).catch(() => {});
        }
        continue;
      }

      if (typeof forwardedViews === "number") {
        const cumulativeViews = previousRunViews + forwardedViews;
        currentViews = Math.max(previousRecordedViews, cumulativeViews, currentViews);
      }

      const newViews = Math.max(0, currentViews - previousRecordedViews);
      const carriedUnbilled = roundExact(log.unbilledCostUsd || 0, 6);
      if (newViews <= 0 && carriedUnbilled <= 0) {
        await logDoc.ref
          .update({
            messageId: validMessageId,
            lastCheckedAt: checkTimestamp,
            lastViewSyncAt: checkTimestamp,
            updatedAt: new Date().toISOString()
          })
          .catch(() => {});
        continue;
      }

      const publisherId = String(
        channel.ownerId || channel.ownerTelegramId || ""
      ).trim();
      if (publisherId) {
        await ensureUserDoc(publisherId, {
          telegram_user_id: publisherId,
          telegramId: publisherId
        });
      }

      const now = new Date();
      const nowIso = now.toISOString();
      const releaseAtIso = new Date(
        now.getTime() + config.earningsHoldHours * 60 * 60 * 1000
      ).toISOString();

      let budgetExhausted = false;

      await db.runTransaction(async (tx) => {
        const freshLog = await tx.get(logDoc.ref);
        const freshCampaign = await tx.get(campaignRef);
        const freshChannel = await tx.get(channelRef);

        if (!freshLog.exists || !freshCampaign.exists || !freshChannel.exists) return;

        const freshLogData = freshLog.data() || {};
        const freshValidMsgId = normalizeValidMessageId(freshLogData.messageId) || validMessageId;
        const latestCountedViews = Number(
          freshLogData.countedViews ?? freshLogData.trackedViews ?? previousRunViews
        );
        const effectiveCurrentViews = Math.max(latestCountedViews, currentViews);
        const deltaViews = Math.max(0, effectiveCurrentViews - latestCountedViews);

        const campData = freshCampaign.data() || {};
        const latestRemainingExact = roundExact(
          campData.remainingBudgetUsd ?? campData.remainingBudget ?? 0,
          6
        );
        const prevUnbilledExact = roundExact(freshLogData.unbilledCostUsd || 0, 6);

        if (deltaViews <= 0 && prevUnbilledExact <= 0) {
          tx.update(logDoc.ref, {
            messageId: freshValidMsgId,
            lastCheckedAt: checkTimestamp,
            lastViewSyncAt: checkTimestamp,
            updatedAt: nowIso
          });
          return;
        }

        if (latestRemainingExact <= 0) {
          tx.update(logDoc.ref, {
            messageId: freshValidMsgId,
            countedViews: effectiveCurrentViews,
            trackedViews: effectiveCurrentViews,
            lastCheckedAt: checkTimestamp,
            lastViewSyncAt: checkTimestamp,
            updatedAt: nowIso
          });
          tx.update(campaignRef, { status: "paused", updatedAt: nowIso });
          budgetExhausted = true;
          return;
        }

        const cpm = roundExact(freshChannel.data()?.cpmPrice ?? CONFIG.MIN_CPM_PRICE, 6);
        const incrementalCostExact = roundExact((deltaViews / 1000) * cpm, 6);
        const totalAccruedExact = roundExact(prevUnbilledExact + incrementalCostExact, 6);

        // خصم وتحصيل كل ما يمكن تسويته بدقة (حتى 1 أو 4 مشاهدات عبر roundExact بـ 6 خانات عشرية)
        // وترحيل أي كسر متبقٍ يتجاوز الميزانية المتاحة إلى unbilledCostUsd دون ضياع
        const settledChargeExact = roundExact(
          Math.min(latestRemainingExact, totalAccruedExact),
          6
        );
        const nextUnbilledCostUsd = roundExact(
          Math.max(0, totalAccruedExact - settledChargeExact),
          6
        );

        const txPublisherId = String(
          freshChannel.data()?.ownerId || freshChannel.data()?.ownerTelegramId || ""
        ).trim();
        const publisherRef = txPublisherId ? collections.users.doc(txPublisherId) : null;
        const publisherSnap = publisherRef ? await tx.get(publisherRef) : { exists: false };

        let referralCommissionExact = 0;
        let referrerId = null;
        let referrerRef = null;
        let referrerSnap = null;

        if (settledChargeExact > 0 && publisherSnap.exists) {
          const pubData = publisherSnap.data() || {};
          const refCandidate = pubData.referredBy || pubData.referredByPublisherId;
          if (refCandidate && String(refCandidate) !== txPublisherId) {
            referrerId = String(refCandidate);
            referrerRef = collections.users.doc(referrerId);
            referrerSnap = await tx.get(referrerRef);
            if (referrerSnap.exists) {
              referralCommissionExact = roundExact(
                settledChargeExact * roundExact(config.referralCommissionRate, 6),
                6
              );
            } else {
              referrerId = null;
              referrerRef = null;
            }
          }
        }

        const netPublisherEarningsExact =
          settledChargeExact > 0
            ? roundExact(Math.max(0, settledChargeExact - referralCommissionExact), 6)
            : 0;

        const newRemainingBudgetExact =
          settledChargeExact > 0
            ? roundExact(Math.max(0, latestRemainingExact - settledChargeExact), 6)
            : latestRemainingExact;

        const prevSpentExact = roundExact(
          campData.spentUsd ?? campData.spentBudget ?? campData.spentAmount ?? 0,
          6
        );
        const nextSpentExact =
          settledChargeExact > 0
            ? roundExact(prevSpentExact + settledChargeExact, 6)
            : prevSpentExact;

        if (newRemainingBudgetExact <= 0) {
          budgetExhausted = true;
        }

        const prevLogSettledExact = roundExact(freshLogData.settledAmount || 0, 6);
        const nextLogSettledExact = roundExact(prevLogSettledExact + settledChargeExact, 6);

        tx.update(logDoc.ref, {
          messageId: freshValidMsgId,
          countedViews: effectiveCurrentViews,
          trackedViews: effectiveCurrentViews,
          unbilledCostUsd: nextUnbilledCostUsd,
          settledAmount: nextLogSettledExact,
          lastCheckedAt: checkTimestamp,
          lastViewSyncAt: checkTimestamp,
          updatedAt: nowIso
        });

        tx.update(campaignRef, {
          remainingBudgetUsd: newRemainingBudgetExact,
          remainingBudget: newRemainingBudgetExact,
          spentUsd: nextSpentExact,
          spentBudget: nextSpentExact,
          spentAmount: nextSpentExact,
          totalViews: Number(campData.totalViews || 0) + deltaViews,
          "stats.totalViews": Number(campData.stats?.totalViews || 0) + deltaViews,
          status: newRemainingBudgetExact <= 0 ? "paused" : campData.status,
          updatedAt: nowIso
        });

        const chData = freshChannel.data() || {};
        tx.update(channelRef, {
          totalViewsDelivered: Number(chData.totalViewsDelivered || 0) + deltaViews,
          totalEarned: roundExact(
            roundExact(chData.totalEarned || 0, 6) + netPublisherEarningsExact,
            6
          ),
          updatedAt: nowIso
        });

        if (
          settledChargeExact > 0 &&
          publisherRef &&
          publisherSnap.exists &&
          netPublisherEarningsExact > 0
        ) {
          const pubData = publisherSnap.data() || {};
          const nextPendingExact = roundExact(
            roundExact(pubData.pendingEarningsUsd || 0, 6) + netPublisherEarningsExact,
            6
          );
          const nextTotalEarnedExact = roundExact(
            roundExact(pubData.totalEarnedUsd || 0, 6) + netPublisherEarningsExact,
            6
          );

          tx.update(publisherRef, {
            pendingEarningsUsd: nextPendingExact,
            totalEarnedUsd: nextTotalEarnedExact,
            updatedAt: nowIso
          });

          const holdId = generateId("hold");
          tx.set(
            collections.earningHolds.doc(holdId),
            createEarningHoldRecord({
              id: holdId,
              userId: txPublisherId,
              sourceType: "ad_payout",
              sourceId: logDoc.id,
              grossAmountUsd: roundExact(settledChargeExact, 6),
              commissionPaidUsd: roundExact(referralCommissionExact, 6),
              netAmountUsd: roundExact(netPublisherEarningsExact, 6),
              released: false,
              earnedAt: nowIso,
              releaseAt: releaseAtIso
            })
          );

          const pubTxId = generateId("tx");
          tx.set(
            collections.transactions.doc(pubTxId),
            createTransactionRecord({
              id: pubTxId,
              userId: txPublisherId,
              userTelegramId: txPublisherId,
              walletType: "publisher",
              type: TRANSACTION_TYPES.EARNING,
              status: TRANSACTION_STATUS.COMPLETED,
              amountUsd: netPublisherEarningsExact,
              feeUsd: referralCommissionExact,
              netAmountUsd: netPublisherEarningsExact,
              campaignId: log.campaignId,
              notes: `أرباح مشاهدات (${deltaViews} مشاهدة) - تُتاح للسحب بعد ${config.earningsHoldHours} ساعة`,
              createdAt: nowIso,
              updatedAt: nowIso
            })
          );
        }

        if (
          settledChargeExact > 0 &&
          referrerRef &&
          referrerId &&
          referralCommissionExact > 0
        ) {
          const refData = referrerSnap.data() || {};
          const nextRefPendingExact = roundExact(
            roundExact(refData.pendingEarningsUsd || 0, 6) + referralCommissionExact,
            6
          );
          const nextRefTotalExact = roundExact(
            roundExact(refData.referralEarningsUsd || 0, 6) + referralCommissionExact,
            6
          );
          const nextRefAllEarnedExact = roundExact(
            roundExact(refData.totalEarnedUsd || 0, 6) + referralCommissionExact,
            6
          );

          tx.update(referrerRef, {
            pendingEarningsUsd: nextRefPendingExact,
            referralEarningsUsd: nextRefTotalExact,
            totalEarnedUsd: nextRefAllEarnedExact,
            updatedAt: nowIso
          });

          const refHoldId = generateId("hold");
          tx.set(
            collections.earningHolds.doc(refHoldId),
            createEarningHoldRecord({
              id: refHoldId,
              userId: referrerId,
              sourceType: "referral_commission",
              sourceId: logDoc.id,
              grossAmountUsd: roundExact(referralCommissionExact, 6),
              commissionPaidUsd: roundExact(0, 6),
              netAmountUsd: roundExact(referralCommissionExact, 6),
              released: false,
              earnedAt: nowIso,
              releaseAt: releaseAtIso
            })
          );

          const refTxId = generateId("tx");
          tx.set(
            collections.transactions.doc(refTxId),
            createTransactionRecord({
              id: refTxId,
              userId: referrerId,
              userTelegramId: referrerId,
              walletType: "publisher",
              type: TRANSACTION_TYPES.REFERRAL_COMMISSION,
              status: TRANSACTION_STATUS.COMPLETED,
              amountUsd: referralCommissionExact,
              feeUsd: 0,
              netAmountUsd: referralCommissionExact,
              fromUserId: txPublisherId,
              campaignId: log.campaignId,
              notes: `عمولة إحالة 10% من أرباح الناشر ${txPublisherId}`,
              createdAt: nowIso,
              updatedAt: nowIso
            })
          );
        }

        syncedLogs += 1;
      });

      if (budgetExhausted && log.campaignId) {
        exhaustedCampaignIds.add(String(log.campaignId).trim());
      }
    }

    for (const exhaustedCampaignId of exhaustedCampaignIds) {
      if (exhaustedCampaignId && typeof removeCampaignPostsFromChannels === "function") {
        await removeCampaignPostsFromChannels(exhaustedCampaignId, "paused");
      }
    }

    return { syncedLogs };
  }

  async function monitorAllChannelsPermissions() {
    if (!botToken) return;
    const snap = await collections.channels.get();
    const botInfo = await telegramApi("getMe");

    for (const doc of snap.docs) {
      const ch = doc.data();
      const targetChatId = normalizeChatIdValue(ch.chatId || doc.id);
      if (!targetChatId) continue;
      try {
        const { chatInfo, subscribers: subsCount, botHasAdmin: hasAdmin, photoUrl } =
          await fetchTelegramChannelSnapshot(targetChatId, botInfo.id, ch.photoUrl || "");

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
          updatedAt: new Date().toISOString()
        });

        const ownerId = ch.ownerId || ch.ownerTelegramId;
        if (!hasAdmin && ch.status !== "permission_lost" && ownerId) {
          await sendSystemNotification(
            ownerId,
            "انقطاع صلاحيات البوت في TG Ads",
            `تم رصد فقدان صلاحية النشر للبوت @${botUsername} في القناة "${ch.title}".`,
            "permission_lost"
          );
        }
      } catch {
        await doc.ref.update({
          botHasAdmin: false,
          botIsAdmin: false,
          status: "permission_lost",
          updatedAt: new Date().toISOString()
        });
      }
    }
  }

  async function activateDueScheduledCampaigns() {
    const now = new Date();
    const nowIso = now.toISOString();
    const schedSnap = await collections.campaigns
      .where("status", "==", "scheduled")
      .get();

    for (const campDoc of schedSnap.docs) {
      const camp = campDoc.data();
      const dueTime = camp.scheduledAt || camp.scheduleAt;
      if (!dueTime || new Date(dueTime) > now) continue;

      const advertiserId = String(
        camp.advertiserId || camp.advertiserTelegramId || ""
      ).trim();
      const campaignBudgetExact = roundExact(
        camp.budgetUsd ?? camp.totalBudget ?? camp.budget ?? 0,
        6
      );

      if (advertiserId && typeof ensureUserDoc === "function") {
        await ensureUserDoc(advertiserId, {
          telegram_user_id: advertiserId,
          telegramId: advertiserId
        }).catch(() => {});
      }

      let activated = false;

      await db.runTransaction(async (tx) => {
        const freshCampSnap = await tx.get(campDoc.ref);
        if (!freshCampSnap.exists) return;

        const freshCamp = freshCampSnap.data() || {};
        if (String(freshCamp.status || "").toLowerCase() !== "scheduled") return;

        const freshDueTime = freshCamp.scheduledAt || freshCamp.scheduleAt;
        if (!freshDueTime || new Date(freshDueTime) > now) return;

        const txAdvertiserId = String(
          freshCamp.advertiserId || freshCamp.advertiserTelegramId || advertiserId || ""
        ).trim();
        const budgetToChargeExact = roundExact(
          freshCamp.budgetUsd ??
            freshCamp.totalBudget ??
            freshCamp.budget ??
            campaignBudgetExact,
          6
        );

        if (!txAdvertiserId || budgetToChargeExact <= 0) {
          tx.update(campDoc.ref, {
            status: "paused",
            updatedAt: nowIso
          });
          return;
        }

        const userRef = collections.users.doc(txAdvertiserId);
        const userSnap = await tx.get(userRef);
        if (!userSnap.exists) {
          tx.update(campDoc.ref, {
            status: "paused",
            updatedAt: nowIso
          });
          return;
        }

        const userData = userSnap.data() || {};
        const currentBalanceExact = roundExact(
          userData.balanceUsd ?? userData.advertiserBalance ?? 0,
          6
        );

        if (currentBalanceExact < budgetToChargeExact) {
          tx.update(campDoc.ref, {
            status: "paused",
            updatedAt: nowIso
          });
          return;
        }

        const nextBalanceExact = roundExact(currentBalanceExact - budgetToChargeExact, 6);
        const nextTotalSpentExact = roundExact(
          roundExact(userData.totalSpentUsd ?? 0, 6) + budgetToChargeExact,
          6
        );
        const remainingBudgetExact = roundExact(
          freshCamp.remainingBudgetUsd ??
            freshCamp.remainingBudget ??
            budgetToChargeExact,
          6
        );

        tx.update(userRef, {
          balanceUsd: nextBalanceExact,
          advertiserBalance: nextBalanceExact,
          totalSpentUsd: nextTotalSpentExact,
          updatedAt: nowIso
        });

        tx.update(campDoc.ref, {
          status: "active",
          budget: budgetToChargeExact,
          budgetUsd: budgetToChargeExact,
          totalBudget: budgetToChargeExact,
          remainingBudget: remainingBudgetExact,
          remainingBudgetUsd: remainingBudgetExact,
          updatedAt: nowIso
        });

        const spendTxId =
          typeof generateId === "function"
            ? generateId("tx")
            : `tx_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

        tx.set(
          collections.transactions.doc(spendTxId),
          createTransactionRecord({
            id: spendTxId,
            userId: txAdvertiserId,
            userTelegramId: txAdvertiserId,
            walletType: "advertiser",
            type: TRANSACTION_TYPES.CAMPAIGN_SPEND,
            status: TRANSACTION_STATUS.COMPLETED,
            amountUsd: budgetToChargeExact,
            feeUsd: 0,
            netAmountUsd: budgetToChargeExact,
            campaignId: campDoc.id,
            notes: `خصم ميزانية الحملة المجدولة (${freshCamp.title || campDoc.id}) عند التفعيل`,
            createdAt: nowIso,
            updatedAt: nowIso
          })
        );

        activated = true;
      });

      if (activated) {
        const freshDoc = await campDoc.ref.get();
        if (typeof dispatchCampaign === "function") {
          await dispatchCampaign(freshDoc);
        }
      }
    }
  }

  async function runFullMonitoringCycle() {
    await monitorAllChannelsPermissions();
    await activateDueScheduledCampaigns();
    return syncViewsAndSettle();
  }

  async function triggerPassiveMonitoringIfDue({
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

  function markManualSyncTimestamp(timestamp = Date.now()) {
    inMemoryLastSyncAt = timestamp;
  }

  async function computeLiveStatsForUser(uid, { forceSync = false } = {}) {
    await triggerPassiveMonitoringIfDue({
      minIntervalMs: LIVE_STATS_SYNC_INTERVAL_MS,
      force: forceSync
    });
    await ensureUserDoc(uid);

    const [userSnap, campaignsSnap, channelsSnap, pubLogsSnap, advLogsSnap] = await Promise.all([
      collections.users.doc(uid).get(),
      collections.campaigns.where("advertiserId", "==", uid).get(),
      collections.channels.where("ownerId", "==", uid).get(),
      collections.postLogs.where("publisherId", "==", uid).get(),
      collections.postLogs.where("advertiserId", "==", uid).get()
    ]);

    const user = userSnap.data() || createUserRecord(uid);

    const campaigns = campaignsSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
    const activeCampaignsCount = campaigns.filter(
      (c) => String(c.status || "").toLowerCase() === "active"
    ).length;
    const totalAdvertiserViews = campaigns.reduce(
      (sum, c) => sum + Number(c.totalViews ?? c.stats?.totalViews ?? 0),
      0
    );
    const totalCampaignBudgetUsd = roundMoney(
      campaigns.reduce(
        (sum, c) => sum + Number(c.budgetUsd ?? c.totalBudget ?? c.budget ?? 0),
        0
      )
    );
    const totalCampaignSpentUsd = roundMoney(
      campaigns.reduce(
        (sum, c) => sum + Number(c.spentUsd ?? c.spentBudget ?? c.spentAmount ?? 0),
        0
      )
    );
    const remainingCampaignBudgetUsd = roundMoney(
      campaigns.reduce(
        (sum, c) => sum + Number(c.remainingBudgetUsd ?? c.remainingBudget ?? 0),
        0
      )
    );

    const channels = channelsSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
    const approvedChannelsCount = channels.filter((c) => c.status === "approved").length;
    const totalSubscribers = channels.reduce(
      (sum, c) => sum + Number(c.subscribers || 0),
      0
    );
    const totalPublisherViews = channels.reduce(
      (sum, c) => sum + Number(c.totalViewsDelivered || 0),
      0
    );
    const totalChannelEarningsUsd = roundMoney(
      channels.reduce((sum, c) => sum + Number(c.totalEarned || 0), 0)
    );
    const activePublishedPostsCount = pubLogsSnap.docs.filter(
      (d) => String(d.data()?.status || "").toLowerCase() === "published"
    ).length;

    return {
      success: true,
      timestamp: Date.now(),
      wallet: {
        balanceUsd: roundMoney(user.balanceUsd ?? user.advertiserBalance ?? 0),
        pendingEarningsUsd: roundMoney(user.pendingEarningsUsd ?? 0),
        availableEarningsUsd: roundMoney(
          user.availableEarningsUsd ?? user.publisherBalance ?? 0
        ),
        totalSpentUsd: roundMoney(user.totalSpentUsd ?? 0),
        totalEarnedUsd: roundMoney(user.totalEarnedUsd ?? 0),
        referralEarningsUsd: roundMoney(user.referralEarningsUsd ?? 0),
        trc20WalletAddress: user.trc20WalletAddress || ""
      },
      advertiserStats: {
        totalCampaigns: campaigns.length,
        activeCampaigns: activeCampaignsCount,
        totalViews: totalAdvertiserViews,
        totalBudgetUsd: totalCampaignBudgetUsd,
        totalSpentUsd: totalCampaignSpentUsd,
        remainingBudgetUsd: remainingCampaignBudgetUsd,
        publishedPostsCount: advLogsSnap.size
      },
      publisherStats: {
        totalChannels: channels.length,
        approvedChannels: approvedChannelsCount,
        totalSubscribers,
        totalViewsDelivered: totalPublisherViews,
        totalEarnedUsd: totalChannelEarningsUsd,
        pendingEarningsUsd: roundMoney(user.pendingEarningsUsd ?? 0),
        availableEarningsUsd: roundMoney(
          user.availableEarningsUsd ?? user.publisherBalance ?? 0
        ),
        referralEarningsUsd: roundMoney(user.referralEarningsUsd ?? 0),
        activePublishedPosts: activePublishedPostsCount
      }
    };
  }

  return {
    fetchForwardedMessageViews,
    syncViewsAndSettle,
    monitorAllChannelsPermissions,
    activateDueScheduledCampaigns,
    runFullMonitoringCycle,
    triggerPassiveMonitoringIfDue,
    markManualSyncTimestamp,
    computeLiveStatsForUser
  };
}
