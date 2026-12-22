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
const DEFAULT_BATCH_SIZE = Math.max(1, Number(VIEWS_SYNC_BATCH_SIZE) || 20);
const ANOMALY_DROP_RATIO = 0.35; // هبوط حاد يتجاوز 35% من عدد المشتركين السابق
const ANOMALY_SPIKE_RATIO = 2.5; // قفزة غير طبيعية تتجاوز 2.5x من عدد المشتركين السابق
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

  const timeoutMs = Number(TG_RATE_LIMIT_CONFIG?.requestTimeoutMs) || 8000;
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

    if (res.status === 429 && attempt < 2) {
      const retryAfterSec = Math.min(
        Number(TG_RATE_LIMIT_CONFIG?.maxRetryAfterSeconds) || 60,
        Math.max(
          1,
          Number(data?.parameters?.retry_after) ||
            Number(TG_RATE_LIMIT_CONFIG?.defaultRetryAfterSeconds) ||
            2
        )
      );
      await sleep(retryAfterSec * 1000);
      return callTelegramApi(method, params, attempt + 1);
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
      await sleep(300);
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

async function resolvePreservedPhotoUrl(chat, row) {
  const currentPhotoUrl = String(row?.photo_url || "").trim();
  const chatPhoto = chat?.photo;

  if (!chatPhoto || typeof chatPhoto !== "object") {
    return currentPhotoUrl;
  }

  const prevSignature = String(row?.photo_unique_id || row?.chat_photo_signature || "").trim();
  const nextSignature = getChatPhotoSignature(chat);

  if (currentPhotoUrl && prevSignature && nextSignature && prevSignature === nextSignature) {
    return currentPhotoUrl;
  }

  try {
    const resolved = await resolveTelegramChatPhotoUrl(chat, currentPhotoUrl);
    const cleanResolved = String(resolved || "").trim();
    return cleanResolved || currentPhotoUrl;
  } catch {
    return currentPhotoUrl;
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

async function resolveBaseline24hSubscribers(channelId, currentSubscribers, fallbackPrev24h) {
  try {
    const snapRes = await query(
      `SELECT subscribers_count
       FROM ${Tables.CHANNEL_SNAPSHOTS}
       WHERE channel_id::text = $1
         AND captured_at <= NOW() - INTERVAL '23 hours'
       ORDER BY captured_at DESC
       LIMIT 1`,
      [String(channelId)]
    );
    if (snapRes.rows?.[0]?.subscribers_count !== undefined && snapRes.rows?.[0]?.subscribers_count !== null) {
      return Math.max(0, Number(snapRes.rows[0].subscribers_count) || 0);
    }
  } catch {
    // في حال عدم توفر جدول اللقطات أو خطأ استعلام، نستخدم القيمة المخزنة في القناة
  }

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

async function pauseActiveCampaignsForChannel(client, channel) {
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
                 updated_at = $2
             WHERE id = $3
             RETURNING *`,
            [syncStatus, Date.now(), row.id]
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
                 status = $4,
                 updated_at = $5
             WHERE id = $6
             RETURNING *`,
            [prevCount, delta24h, syncStatus, nextStatus, Date.now(), row.id]
          );

      let pausedCampaigns = 0;
      if (shouldSuspend) {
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
        errorMessage: chatRes.error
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
      error: chatRes.error
    };
  }

  const chat = chatRes.result || {};
  const nextTitle = String(chat.title || row.title || "").trim();
  const nextUsername = String(chat.username || row.username || "")
    .replace(/^@/, "")
    .trim();
  const nextPhotoUrl = await resolvePreservedPhotoUrl(chat, row);

  let nextSubscribers = Math.max(0, Number(row.subscribers || 0));
  const countRes = await callTelegramApi("getChatMemberCount", {
    chat_id: chat.id ?? chatIdentifier
  });
  if (countRes.ok && typeof countRes.result === "number") {
    nextSubscribers = Math.max(0, countRes.result);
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
      adminCheckError = memberRes.error;
    }
  }

  const baseline24h = await resolveBaseline24hSubscribers(
    row.id,
    nextSubscribers,
    row.subscribers_prev_24h
  );
  const delta24h = nextSubscribers - baseline24h;
  const anomaly = detectSubscriberAnomaly(
    Number(row.subscribers || 0),
    nextSubscribers
  );

  const accessConfirmedLost = adminCheckConfirmed && !isBotAdmin;
  const syncStatus = accessConfirmedLost
    ? CHANNEL_SYNC_STATUS.BOT_REMOVED
    : adminCheckTransient
      ? CHANNEL_SYNC_STATUS.ERROR
      : CHANNEL_SYNC_STATUS.OK;

  const updated = await withTransaction(async (client) => {
    const nextStatus = accessConfirmedLost
      ? CHANNEL_STATUS.BOT_REMOVED
      : adminCheckConfirmed &&
          isBotAdmin &&
          (row.status === CHANNEL_STATUS.BOT_REMOVED ||
            row.status === CHANNEL_STATUS.PERMISSION_LOST)
        ? CHANNEL_STATUS.PENDING_REVIEW
        : row.status;

    const updRes = await client.query(
      `UPDATE ${Tables.CHANNELS}
       SET title = $1,
           username = $2,
           photo_url = $3,
           subscribers = $4,
           subscribers_prev_24h = $5,
           subscribers_delta_24h = $6,
           last_synced_at = NOW(),
           is_bot_admin = $7,
           bot_has_admin = $7,
           permissions_verified = $7,
           sync_status = $8,
           status = $9,
           updated_at = $10
       WHERE id = $11
       RETURNING *`,
      [
        nextTitle,
        nextUsername,
        nextPhotoUrl,
        nextSubscribers,
        baseline24h,
        delta24h,
        isBotAdmin,
        syncStatus,
        nextStatus,
        Date.now(),
        row.id
      ]
    );

    let pausedCampaigns = 0;
    if (accessConfirmedLost) {
      pausedCampaigns = await pauseActiveCampaignsForChannel(client, row);
    }

    await insertChannelSnapshot(client, {
      channelId: row.id,
      title: nextTitle,
      username: nextUsername,
      subscribersCount: nextSubscribers,
      subscribersDelta: nextSubscribers - Number(row.subscribers || 0),
      isBotAdmin,
      syncStatus,
      errorMessage: adminCheckError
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
    status: syncStatus,
    channelStatus: updated.row?.status || channel.status,
    isBotAdmin,
    subscribers: nextSubscribers,
    subscribersPrev24h: baseline24h,
    subscribersDelta24h: delta24h,
    anomaly: anomaly.flagged ? anomaly : null,
    pausedCampaigns: updated.pausedCampaigns,
    ...(adminCheckError ? { error: adminCheckError } : {})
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
    Math.min(200, Number(options.batchSize) || DEFAULT_BATCH_SIZE)
  );
  const forceAll = Boolean(options.forceAll);
  const maxDurationMs = Math.max(
    3000,
    Number(options.maxDurationMs) ||
      Number(TG_RATE_LIMIT_CONFIG?.syncBudgetMs) ||
      25000
  );
  const batchDelayMs = Number(TG_RATE_LIMIT_CONFIG?.batchDelayMs) || 150;

  try {
    const sql = forceAll
      ? `SELECT *
         FROM ${Tables.CHANNELS}
         WHERE deleted_at IS NULL
           AND status <> $1
         ORDER BY last_synced_at ASC NULLS FIRST, updated_at ASC
         LIMIT $2`
      : `SELECT *
         FROM ${Tables.CHANNELS}
         WHERE deleted_at IS NULL
           AND status <> $1
           AND (
             last_synced_at IS NULL
             OR last_synced_at <= NOW() - ($3 * INTERVAL '1 hour')
           )
         ORDER BY last_synced_at ASC NULLS FIRST, updated_at ASC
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
        results.push({
          channelId: String(row.id),
          status: CHANNEL_SYNC_STATUS.ERROR,
          isBotAdmin: fallbackIsBotAdmin,
          error: err?.message || "Unexpected sync error"
        });
      }

      if (batchDelayMs > 0) {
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
