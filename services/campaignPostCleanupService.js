import { mapPostLogRow } from "../models.js";
import { BOT_TOKEN } from "../config/envConfig.js";
import { query, withTransaction, Tables } from "../config/neonConfig.js";
import { safeDeleteTelegramMessage } from "../bot/telegramBot.js";

const DEFAULT_QUERY_LIMIT = 50;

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

export async function syncCampaignPublishedStats(campaignId) {
  const safeCampaignId = String(campaignId || "").trim();
  if (!safeCampaignId) return 0;

  const [countRes, campRes] = await Promise.all([
    query(
      `SELECT COUNT(*) FILTER (WHERE LOWER(COALESCE(status, '')) = 'published')::int AS published_count
       FROM ${Tables.POST_LOGS}
       WHERE campaign_id = $1`,
      [safeCampaignId]
    ),
    query(
      `SELECT stats FROM ${Tables.CAMPAIGNS} WHERE id = $1 LIMIT 1`,
      [safeCampaignId]
    )
  ]);

  const publishedCount = Number(countRes.rows[0]?.published_count ?? 0);

  if (campRes.rows.length > 0) {
    const prevStats = parseJsonSafe(campRes.rows[0].stats, {});
    if (Number(prevStats.channelsPublished ?? NaN) !== publishedCount) {
      const nextStats = {
        ...prevStats,
        channelsPublished: publishedCount,
        lastSyncAt: Date.now()
      };
      await query(
        `UPDATE ${Tables.CAMPAIGNS} SET stats = $2::jsonb WHERE id = $1`,
        [safeCampaignId, JSON.stringify(nextStats)]
      );
    }
  }

  return publishedCount;
}

export async function removeCampaignPostsFromChannels(campaignId, mode = "paused", deleteLogs = false) {
  const safeCampaignId = String(campaignId || "").trim();
  if (!safeCampaignId) return { removedCount: 0, deletedLogsCount: 0 };

  const logsRes = await query(
    `SELECT * FROM ${Tables.POST_LOGS} WHERE campaign_id = $1 LIMIT $2`,
    [safeCampaignId, DEFAULT_QUERY_LIMIT]
  );

  let removedCount = 0;
  let deletedLogsCount = 0;

  for (const row of logsRes.rows) {
    const log = mapPostLogRow(row);
    const chatId = log.chatId;
    const messageId = log.messageId;

    if (BOT_TOKEN && chatId && messageId) {
      try {
        await safeDeleteTelegramMessage(chatId, messageId);
      } catch (err) {
        console.error(
          `[TG Ads removeCampaignPostsFromChannels deleteMessage Error] (${safeCampaignId} / ${chatId}):`,
          err.message
        );
      }
    }

    if (messageId) {
      removedCount += 1;
    }

    try {
      await withTransaction(async (client) => {
        const lockRes = await query(
          `SELECT id, views, earned_usd, status, extra FROM ${Tables.POST_LOGS} WHERE id = $1 FOR UPDATE`,
          [log.id],
          client
        );
        if (lockRes.rows.length === 0) return;

        if (deleteLogs) {
          await query(`DELETE FROM ${Tables.POST_LOGS} WHERE id = $1`, [log.id], client);
          deletedLogsCount += 1;
          return;
        }

        const lockedRow = lockRes.rows[0];
        const lockedLog = mapPostLogRow(lockedRow);
        const prevExtra = parseJsonSafe(lockedRow.extra, {});
        const currentStatus = String(lockedLog.status || "").toLowerCase();

        if (currentStatus === "publishing" && !lockedLog.messageId) {
          return;
        }

        const accumulatedViews = Math.max(
          0,
          Number(
            lockedLog.countedViews ??
              lockedLog.trackedViews ??
              lockedRow.views ??
              lockedLog.previousRunViews ??
              0
          )
        );
        const nowTs = Date.now();
        const nextExtra = {
          ...prevExtra,
          previousRunViews: accumulatedViews,
          countedViews: accumulatedViews,
          trackedViews: accumulatedViews,
          lastRemovedMessageId: lockedLog.messageId || prevExtra.lastRemovedMessageId || null,
          removedAt: nowTs,
          removedMode: mode,
          updatedAt: nowTs
        };

        await query(
          `UPDATE ${Tables.POST_LOGS}
           SET message_id = NULL,
               views = $2,
               status = $3,
               extra = $4::jsonb,
               updated_at = NOW()
           WHERE id = $1`,
          [log.id, accumulatedViews, mode, JSON.stringify(nextExtra)],
          client
        );
      });
    } catch (dbErr) {
      console.error(
        `[TG Ads removeCampaignPostsFromChannels db Error] (${safeCampaignId} / ${log.id}):`,
        dbErr?.message || dbErr
      );
    }
  }

  return { removedCount, deletedLogsCount };
}
