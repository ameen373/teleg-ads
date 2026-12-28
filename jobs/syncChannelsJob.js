// jobs/syncChannelsJob.js
import {
  BOT_TOKEN,
  VIEWS_SYNC_BATCH_SIZE,
  TG_RATE_LIMIT_CONFIG
} from "../config/envConfig.js";
import { query, withTransaction, Tables } from "../config/neonConfig.js";
import {
  CHANNEL_STATUS,
  CHANNEL_SYNC_STATUS,
  CAMPAIGN_STATUS,
  mapChannelRow,
  logSecurityEvent
} from "../models.js";
import { resolveTelegramChatPhotoUrl } from "../services/channelService.js";

const SYNC_INTERVAL_HOURS = 24;
const DEFAULT_BATCH_SIZE = Math.min(10, Math.max(1, Number(VIEWS_SYNC_BATCH_SIZE) || 10));
const ANOMALY_DROP_RATIO = 0.35;
const ANOMALY_SPIKE_RATIO = 2.5;
const ANOMALY_MIN_SUBSCRIBERS = 100;

let isSyncJobRunning = false;

function sleep(ms) {
  const safeMs = Math.max(0, Number(ms) || 0);
  if (safeMs === 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, safeMs));
}

function buildTelegramApiUrl(method) {
  return `https://api.telegram.org/bot${BOT_TOKEN}/${method}`;
}

async function callTelegramApi(method, params = {}, attempt = 0) {
  if (!BOT_TOKEN) {
    return {
      ok: false,
      code: "BOT_TOKEN_MISSING",
      error: "BOT_TOKEN is not configured"
    };
  }

  const timeoutMs = Number(TG_RATE_LIMIT_CONFIG?.requestTimeoutMs) || 7000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const url = new URL(buildTelegramApiUrl(method));
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && String(v).trim() !== "") {
        url.searchParams.set(k, String(v));
      }
    }

    const res = await fetch(url.toString(), {
      method: "GET",
      signal: controller.signal
    });

    const data = await res.json().catch(() => null);

    if (res.status === 429) {
      const retryAfterSec = Math.min(
        Number(TG_RATE_LIMIT_CONFIG?.maxRetryAfterSeconds) || 60,
        Math.max(
          1,
          Number(data?.parameters?.retry_after) ||
            Number(TG_RATE_LIMIT_CONFIG?.defaultRetryAfterSeconds) ||
            2
        )
      );
      if (attempt < 1) {
        await sleep(Math.min(retryAfterSec * 1000, 2500));
        return callTelegramApi(method, params, attempt + 1);
      }
      return {
        ok: false,
        code: "RATE_LIMITED",
        status: 429,
        retryAfter: retryAfterSec,
        error: String(data?.description || `Too Many Requests: retry after ${retryAfterSec}`)
      };
    }

    if (!res.ok || !data?.ok) {
      const description = String(data?.description || `HTTP ${res.status}`);
      const lower = description.toLowerCase();
      let code = res.status >= 500 || res.status === 429 ? "TRANSIENT_HTTP" : "TELEGRAM_ERROR";
      if (
        res.status === 400 &&
        (lower.includes("chat not found") ||
          lower.includes("channel_invalid") ||
          lower.includes("user not found"))
      ) {
        code = "NOT_FOUND";
      } else if (
        res.status === 403 ||
        lower.includes("bot was kicked") ||
        lower.includes("forbidden") ||
        lower.includes("member list is inaccessible")
      ) {
        code = "BOT_REMOVED";
      }
      return {
        ok: false,
        code,
        status: res.status,
        error: description
      };
    }

    return { ok: true, result: data.result };
  } catch (err) {
    const isAbort = err?.name === "AbortError";
    if (!isAbort && attempt < 1) {
      await sleep(200);
      return callTelegramApi(method, params, attempt + 1);
    }
    return {
      ok: false,
      code: isAbort ? "TIMEOUT" : "NETWORK_ERROR",
      error: isAbort ? "Telegram API request timed out" : err?.message || "Network error"
    };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchBotInfo() {
  const res = await callTelegramApi("getMe");
  if (!res.ok) return null;
  return res.result || null;
}

function isAdminMemberStatus(member) {
  const status = member?.status;
  if (status === "creator") return true;
  if (status === "administrator") {
    return member?.can_post_messages !== false;
  }
  return false;
}

function isTransientTelegramError(code) {
  if (code === "NOT_FOUND" || code === "BOT_REMOVED") return false;
  return (
    code === "TIMEOUT" ||
    code === "NETWORK_ERROR" ||
    code === "RATE_LIMITED" ||
    code === "429" ||
    code === "TRANSIENT_HTTP" ||
    code === "TELEGRAM_ERROR" ||
    code === "BOT_TOKEN_MISSING"
  );
}

function getChatPhotoSignature(chat) {
  const photo = chat?.photo;
  if (!photo || typeof photo !== "object") return "";
  return [
    photo.small_file_unique_id || photo.small_file_id || "",
    photo.big_file_unique_id || photo.big_file_id || ""
  ].join(":");
}

function getPrimaryPhotoUniqueId(chat) {
  const photo = chat?.photo;
  if (!photo || typeof photo !== "object") return null;
  const uniqueId = String(
    photo.big_file_unique_id || photo.small_file_unique_id || ""
  ).trim();
  return uniqueId || null;
}

async function resolvePreservedPhoto(chat, row) {
  const currentPhotoUrl = String(row?.photo_url || "").trim();
  const prevUniqueId = String(row?.photo_unique_id || "").trim();
  const chatPhoto = chat?.photo;

  if (!chatPhoto || typeof chatPhoto !== "object") {
    return {
      photoUrl: currentPhotoUrl,
      photoUniqueId: prevUniqueId || null
    };
  }

  const prevSignature = String(row?.photo_unique_id || row?.chat_photo_signature || "").trim();
  const nextSignature = getChatPhotoSignature(chat);
  const nextUniqueId = getPrimaryPhotoUniqueId(chat) || prevUniqueId || null;

  if (currentPhotoUrl && prevSignature && nextSignature && prevSignature === nextSignature) {
    return {
      photoUrl: currentPhotoUrl,
      photoUniqueId: nextUniqueId
    };
  }

  try {
    const resolved = await resolveTelegramChatPhotoUrl(chat, currentPhotoUrl);
    const cleanResolved = String(resolved || "").trim();
    return {
      photoUrl: cleanResolved || currentPhotoUrl,
      photoUniqueId: nextUniqueId
    };
  } catch {
    return {
      photoUrl: currentPhotoUrl,
      photoUniqueId: nextUniqueId
    };
  }
}

function detectSubscriberAnomaly(prevCount, nextCount) {
  const prev = Math.max(0, Number(prevCount) || 0);
  const next = Math.max(0, Number(nextCount) || 0);
  const delta = next - prev;

  if (prev < ANOMALY_MIN_SUBSCRIBERS) {
    return { flagged: false, type: null, delta, ratio: 1 };
  }

  const ratio = next / prev;
  if (ratio <= 1 - ANOMALY_DROP_RATIO) {
    return {
      flagged: true,
      type: "sharp_drop",
      delta,
      ratio: Number(ratio.toFixed(4))
    };
  }

  if (ratio >= ANOMALY_SPIKE_RATIO) {
    return {
      flagged: true,
      type: "abnormal_spike",
      delta,
      ratio: Number(ratio.toFixed(4))
    };
  }

  return { flagged: false, type: null, delta, ratio: Number(ratio.toFixed(4)) };
}

function resolveBaseline24hSubscribers(currentSubscribers, fallbackPrev24h) {
  if (fallbackPrev24h !== undefined && fallbackPrev24h !== null && Number(fallbackPrev24h) > 0) {
    return Math.max(0, Number(fallbackPrev24h));
  }
  return Math.max(0, Number(currentSubscribers) || 0);
}

async function insertChannelSnapshot(client, snapshot) {
  try {
    await client.query(
      `INSERT INTO ${Tables.CHANNEL_SNAPSHOTS} (
         channel_id,
         title,
         username,
         subscribers_count,
         subscribers_delta,
         is_bot_admin,
         sync_status,
         error_message,
         captured_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())`,
      [
        snapshot.channelId,
        snapshot.title,
        snapshot.username,
        snapshot.subscribersCount,
        snapshot.subscribersDelta,
        snapshot.isBotAdmin,
        snapshot.syncStatus,
        snapshot.errorMessage || null
      ]
    );
  } catch (err) {
    console.warn(
      `[TG Ads Channel Sync] Failed to insert snapshot for channel ${snapshot.channelId}:`,
      err?.message || err
    );
  }
}

export async function pauseActiveCampaignsForChannel(client, channel) {
  const channelId = String(channel.id);
  const chatId = String(channel.chat_id || channel.id);

  try {
    const res = await client.query(
      `UPDATE ${Tables.CAMPAIGNS}
       SET status = $1,
           updated_at = $2
       WHERE status = $3
         AND (
           targeting::text LIKE $4
           OR targeting::text LIKE $5
         )
       RETURNING id`,
      [
        CAMPAIGN_STATUS.PAUSED,
        Date.now(),
        CAMPAIGN_STATUS.ACTIVE,
        `%"${channelId}"%`,
        `%"${chatId}"%`
      ]
    );
    return res.rowCount || 0;
  } catch {
    return 0;
  }
}

async function syncSingleChannel(row, botInfo) {
  const channel = mapChannelRow(row);
  const channelId = String(row.id);
  const chatIdentifier = String(row.chat_id || row.username || row.id).trim();
  const isApprovedChannel = String(row.status || "") === CHANNEL_STATUS.APPROVED;

  const existingIsBotAdmin = Boolean(
    row.is_bot_admin ?? row.bot_has_admin ?? row.permissions_verified ?? false
  );

  const chatRes = await callTelegramApi("getChat", { chat_id: chatIdentifier });

  if (!chatRes.ok) {
    const isNotFound = chatRes.code === "NOT_FOUND";
    const isBotRemoved = chatRes.code === "BOT_REMOVED";
    const isTransientError = isTransientTelegramError(chatRes.code);
    const syncStatus = isNotFound
      ? CHANNEL_SYNC_STATUS.NOT_FOUND
      : isBotRemoved
        ? CHANNEL_SYNC_STATUS.BOT_REMOVED
        : CHANNEL_SYNC_STATUS.ERROR;

    const prevCount = Math.max(0, Number(row.subscribers || 0));
    const delta24h = 0;
    const shouldSuspend = !isTransientError && (isBotRemoved || isNotFound);
    const errorText = String(chatRes.error || chatRes.code || "Sync failed").slice(0, 500);

    const updated = await withTransaction(async (client) => {
      const nextStatus = shouldSuspend
        ? isBotRemoved
          ? CHANNEL_STATUS.BOT_REMOVED
          : CHANNEL_STATUS.PERMISSION_LOST
        : row.status;

      const updRes = isTransientError
        ? await client.query(
            `UPDATE ${Tables.CHANNELS}
             SET last_synced_at = NOW(),
                 sync_status = $1,
                 last_sync_error = $2,
                 updated_at = $3
             WHERE id = $4
             RETURNING *`,
            [syncStatus, errorText, Date.now(), row.id]
          )
        : await client.query(
            `UPDATE ${Tables.CHANNELS}
             SET last_synced_at = NOW(),
                 subscribers_prev_24h = $1,
                 subscribers_delta_24h = $2,
                 is_bot_admin = FALSE,
                 bot_has_admin = FALSE,
                 permissions_verified = FALSE,
                 sync_status = $3,
                 last_sync_error = $4,
                 status = $5,
                 updated_at = $6
             WHERE id = $7
             RETURNING *`,
            [prevCount, delta24h, syncStatus, errorText, nextStatus, Date.now(), row.id]
          );

      let pausedCampaigns = 0;
      if (shouldSuspend && nextStatus !== CHANNEL_STATUS.APPROVED) {
        pausedCampaigns = await pauseActiveCampaignsForChannel(client, row);
      }

      await insertChannelSnapshot(client, {
        channelId: row.id,
        title: row.title || "",
        username: row.username || "",
        subscribersCount: prevCount,
        subscribersDelta: delta24h,
        isBotAdmin: isTransientError ? existingIsBotAdmin : false,
        syncStatus,
        errorMessage: errorText
      });

      return { row: updRes.rows?.[0] || row, pausedCampaigns };
    });

    if (shouldSuspend) {
      await logSecurityEvent("CHANNEL_ADMIN_ACCESS_LOST", {
        channelId,
        chatId: row.chat_id,
        ownerId: row.owner_id,
        syncStatus,
        pausedCampaigns: updated.pausedCampaigns
      });
    }

    return {
      channelId,
      status: syncStatus,
      isBotAdmin: isTransientError ? existingIsBotAdmin : false,
      subscribers: prevCount,
      subscribersDelta24h: delta24h,
      anomaly: null,
      pausedCampaigns: updated.pausedCampaigns,
      error: errorText
    };
  }

  const chat = chatRes.result || {};
  const nextTitle = String(chat.title || row.title || "").trim();
  const nextUsername = String(chat.username || row.username || "")
    .replace(/^@/, "")
    .trim();
  const { photoUrl: nextPhotoUrl, photoUniqueId: nextPhotoUniqueId } =
    await resolvePreservedPhoto(chat, row);

  let nextSubscribers = Math.max(0, Number(row.subscribers || 0));
  let countError = null;
  const countRes = await callTelegramApi("getChatMemberCount", {
    chat_id: chat.id ?? chatIdentifier
  });
  if (countRes.ok && typeof countRes.result === "number") {
    nextSubscribers = Math.max(0, countRes.result);
  } else if (!countRes.ok) {
    countError = `getChatMemberCount: ${countRes.error || countRes.code}`;
  }

  let isBotAdmin = existingIsBotAdmin;
  let adminCheckConfirmed = false;
  let adminCheckTransient = false;
  let adminCheckError = null;

  if (botInfo?.id) {
    const memberRes = await callTelegramApi("getChatMember", {
      chat_id: chat.id ?? chatIdentifier,
      user_id: botInfo.id
    });
    if (memberRes.ok) {
      isBotAdmin = isAdminMemberStatus(memberRes.result);
      adminCheckConfirmed = true;
    } else if (memberRes.code === "BOT_REMOVED" || memberRes.code === "NOT_FOUND") {
      isBotAdmin = false;
      adminCheckConfirmed = true;
    } else {
      adminCheckTransient = isTransientTelegramError(memberRes.code);
      adminCheckError = `getChatMember: ${memberRes.error || memberRes.code}`;
    }
  }

  const baseline24h = resolveBaseline24hSubscribers(
    nextSubscribers,
    row.subscribers_prev_24h
  );
  const delta24h = nextSubscribers - baseline24h;
  const anomaly = detectSubscriberAnomaly(
    Number(row.subscribers || 0),
    nextSubscribers
  );

  const accessConfirmedLost = adminCheckConfirmed && !isBotAdmin;
  const preserveAdminOnTransientError =
    adminCheckTransient && (existingIsBotAdmin || isApprovedChannel);
  const effectiveIsBotAdmin = preserveAdminOnTransientError ? true : isBotAdmin;

  const syncStatus = accessConfirmedLost
    ? CHANNEL_SYNC_STATUS.BOT_REMOVED
    : adminCheckTransient
      ? CHANNEL_SYNC_STATUS.ERROR
      : CHANNEL_SYNC_STATUS.OK;

  const combinedError = [adminCheckError, countError].filter(Boolean).join(" | ") || null;
  const nextSyncError = combinedError ? String(combinedError).slice(0, 500) : null;

  const updated = await withTransaction(async (client) => {
    let nextStatus = row.status;
    if (accessConfirmedLost) {
      nextStatus = CHANNEL_STATUS.BOT_REMOVED;
    } else if (
      adminCheckConfirmed &&
      isBotAdmin &&
      (row.status === CHANNEL_STATUS.BOT_REMOVED ||
        row.status === CHANNEL_STATUS.PERMISSION_LOST)
    ) {
      // لا ننزل القناة المعتمدة إلى pending_review إذا لم يكن هناك سبب رفض صريح
      nextStatus = row.rejection_reason
        ? CHANNEL_STATUS.PENDING_REVIEW
        : CHANNEL_STATUS.APPROVED;
    }

    const updRes = await client.query(
      `UPDATE ${Tables.CHANNELS}
       SET title = $1,
           username = $2,
           photo_url = $3,
           photo_unique_id = COALESCE($4, photo_unique_id),
           subscribers = $5,
           subscribers_prev_24h = $6,
           subscribers_delta_24h = $7,
           last_synced_at = NOW(),
           is_bot_admin = $8,
           bot_has_admin = $8,
           permissions_verified = $8,
           sync_status = $9,
           last_sync_error = $10,
           status = $11,
           updated_at = $12
       WHERE id = $13
       RETURNING *`,
      [
        nextTitle,
        nextUsername,
        nextPhotoUrl,
        nextPhotoUniqueId,
        nextSubscribers,
        baseline24h,
        delta24h,
        effectiveIsBotAdmin,
        syncStatus,
        nextSyncError,
        nextStatus,
        Date.now(),
        row.id
      ]
    );

    let pausedCampaigns = 0;
    if (accessConfirmedLost && nextStatus !== CHANNEL_STATUS.APPROVED) {
      pausedCampaigns = await pauseActiveCampaignsForChannel(client, row);
    }

    await insertChannelSnapshot(client, {
      channelId: row.id,
      title: nextTitle,
      username: nextUsername,
      subscribersCount: nextSubscribers,
      subscribersDelta: nextSubscribers - Number(row.subscribers || 0),
      isBotAdmin: effectiveIsBotAdmin,
      syncStatus,
      errorMessage: nextSyncError
    });

    return { row: updRes.rows?.[0] || row, pausedCampaigns };
  });

  if (anomaly.flagged) {
    await logSecurityEvent("CHANNEL_SUBSCRIBER_ANOMALY", {
      channelId,
      chatId: row.chat_id,
      ownerId: row.owner_id,
      anomalyType: anomaly.type,
      previousSubscribers: Number(row.subscribers || 0),
      currentSubscribers: nextSubscribers,
      ratio: anomaly.ratio
    });
  }

  if (accessConfirmedLost) {
    await logSecurityEvent("CHANNEL_ADMIN_ACCESS_LOST", {
      channelId,
      chatId: row.chat_id,
      ownerId: row.owner_id,
      pausedCampaigns: updated.pausedCampaigns
    });
  }

  return {
    channelId,
    title: nextTitle,
    username: nextUsername,
    photoUrl: nextPhotoUrl,
    photoUniqueId: nextPhotoUniqueId,
    status: syncStatus,
    channelStatus: updated.row?.status || channel.status,
    isBotAdmin: effectiveIsBotAdmin,
    subscribers: nextSubscribers,
    subscribersPrev24h: baseline24h,
    subscribersDelta24h: delta24h,
    anomaly: anomaly.flagged ? anomaly : null,
    pausedCampaigns: updated.pausedCampaigns,
    ...(nextSyncError ? { error: nextSyncError } : {})
  };
}

export async function runChannelsSyncJob(options = {}) {
  if (isSyncJobRunning) {
    return {
      ok: true,
      skipped: true,
      reason: "sync_already_in_progress",
      processed: 0,
      results: []
    };
  }

  isSyncJobRunning = true;
  const startedAt = Date.now();
  const batchSize = Math.max(
    1,
    Math.min(50, Number(options.batchSize) || DEFAULT_BATCH_SIZE)
  );
  const forceAll = Boolean(options.forceAll);
  const maxDurationMs = Math.max(
    3000,
    Math.min(
      25000,
      Number(options.maxDurationMs) ||
        Number(TG_RATE_LIMIT_CONFIG?.syncBudgetMs) ||
        12000
    )
  );
  const batchDelayMs = Math.max(
    0,
    Math.min(120, Number(TG_RATE_LIMIT_CONFIG?.batchDelayMs) || 35)
  );

  try {
    const sql = forceAll
      ? `SELECT *
         FROM ${Tables.CHANNELS}
         WHERE deleted_at IS NULL
           AND status <> $1
         ORDER BY CASE WHEN status = 'approved' THEN 0 ELSE 1 END,
                  last_synced_at ASC NULLS FIRST,
                  updated_at ASC
         LIMIT $2`
      : `SELECT *
         FROM ${Tables.CHANNELS}
         WHERE deleted_at IS NULL
           AND status <> $1
           AND (
             last_synced_at IS NULL
             OR last_synced_at <= NOW() - ($3 * INTERVAL '1 hour')
           )
         ORDER BY CASE WHEN status = 'approved' THEN 0 ELSE 1 END,
                  last_synced_at ASC NULLS FIRST,
                  updated_at ASC
         LIMIT $2`;

    const params = forceAll
      ? [CHANNEL_STATUS.ARCHIVED, batchSize]
      : [CHANNEL_STATUS.ARCHIVED, batchSize, SYNC_INTERVAL_HOURS];

    const res = await query(sql, params);
    const channels = res.rows || [];

    if (channels.length === 0) {
      return {
        ok: true,
        skipped: false,
        processed: 0,
        succeeded: 0,
        failed: 0,
        anomalies: 0,
        suspended: 0,
        durationMs: Date.now() - startedAt,
        results: []
      };
    }

    const botInfo = await fetchBotInfo();
    const results = [];
    let succeeded = 0;
    let failed = 0;
    let anomalies = 0;
    let suspended = 0;

    for (const row of channels) {
      if (Date.now() - startedAt >= maxDurationMs) {
        break;
      }

      const fallbackIsBotAdmin = Boolean(
        row.is_bot_admin ?? row.bot_has_admin ?? row.permissions_verified ?? false
      );

      try {
        const itemResult = await syncSingleChannel(row, botInfo);
        results.push(itemResult);
        if (itemResult.status === CHANNEL_SYNC_STATUS.OK) {
          succeeded += 1;
        } else {
          failed += 1;
        }
        if (itemResult.anomaly?.flagged) {
          anomalies += 1;
        }
        if (itemResult.status === CHANNEL_SYNC_STATUS.BOT_REMOVED && !itemResult.isBotAdmin) {
          suspended += 1;
        }
      } catch (err) {
        failed += 1;
        const errMsg = String(err?.message || "Unexpected sync error").slice(0, 500);
        try {
          await query(
            `UPDATE ${Tables.CHANNELS}
             SET sync_status = $2,
                 last_sync_error = $3,
                 updated_at = $4
             WHERE id = $1`,
            [row.id, CHANNEL_SYNC_STATUS.ERROR, errMsg, Date.now()]
          );
        } catch {
          // تجاهل خطأ التحديث الاحتياطي
        }
        results.push({
          channelId: String(row.id),
          status: CHANNEL_SYNC_STATUS.ERROR,
          isBotAdmin: fallbackIsBotAdmin,
          error: errMsg
        });
      }

      if (batchDelayMs > 0 && Date.now() - startedAt < maxDurationMs) {
        await sleep(batchDelayMs);
      }
    }

    return {
      ok: true,
      skipped: false,
      processed: results.length,
      succeeded,
      failed,
      anomalies,
      suspended,
      durationMs: Date.now() - startedAt,
      results
    };
  } finally {
    isSyncJobRunning = false;
  }
}

export async function syncSingleChannelById(channelId) {
  const cleanId = String(channelId || "").trim();
  if (!cleanId) return null;

  const res = await query(
    `SELECT *
     FROM ${Tables.CHANNELS}
     WHERE (CAST(id AS TEXT) = $1 OR CAST(chat_id AS TEXT) = $1)
       AND deleted_at IS NULL
     LIMIT 1`,
    [cleanId]
  );
  const row = res.rows?.[0];
  if (!row) return null;

  const botInfo = await fetchBotInfo();
  return syncSingleChannel(row, botInfo);
}

export default runChannelsSyncJob;
