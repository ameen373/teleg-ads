// services/userStoreService.js - TG Ads user persistence & language normalization service
import { query, withTransaction, Tables, sanitizeDbError } from "../config/neonConfig.js";
import { TG_RATE_LIMIT_CONFIG } from "../config/envConfig.js";
import { createUserRecord, mapUserRow, USER_ROLES } from "../models.js";

const USER_CACHE_TTL_MS = Math.max(
  5000,
  Math.min(15000, Number(TG_RATE_LIMIT_CONFIG.cacheTtlMs || 10000))
);
const USER_CACHE_MAX_ENTRIES = Math.min(
  2000,
  Number(TG_RATE_LIMIT_CONFIG.cacheMaxEntries || 2000)
);

const USER_SELECT_COLUMNS = `
  telegram_user_id, username, first_name, last_name, name, language_code, email,
  role, is_admin, wallet_balance, wallet_unified_at, balance_usd, available_earnings_usd,
  pending_earnings_usd, referral_earnings_usd, claimable_budget_rewards_usd,
  claimed_budget_rewards_usd, total_spent_usd, total_earned_usd,
  referred_by_publisher_id, trc20_wallet_address, referral_code,
  favorite_channels, created_at, updated_at
`;

const userCache = new Map();
const inFlightUserLookups = new Map();

function normalizeUserLanguage(rawLang, fallback = "en") {
  const clean = String(rawLang ?? "").trim().toLowerCase();
  if (!clean) return fallback;
  return clean.startsWith("ar") ? "ar" : "en";
}

function pruneUserCache(now = Date.now()) {
  for (const [key, entry] of userCache.entries()) {
    if (!entry || entry.expiresAt <= now) {
      userCache.delete(key);
    }
  }
  while (userCache.size > USER_CACHE_MAX_ENTRIES) {
    const oldestKey = userCache.keys().next().value;
    if (!oldestKey) break;
    userCache.delete(oldestKey);
  }
}

function getCachedUser(uid) {
  const now = Date.now();
  pruneUserCache(now);
  const entry = userCache.get(uid);
  if (!entry || entry.expiresAt <= now) return null;
  return entry.value;
}

function setCachedUser(uid, userRecord) {
  if (!uid || !userRecord) return;
  userCache.set(uid, {
    value: userRecord,
    expiresAt: Date.now() + USER_CACHE_TTL_MS
  });
  pruneUserCache();
}

function invalidateCachedUser(uid) {
  if (uid) {
    userCache.delete(String(uid));
  }
}

// Fetch user record by telegram_user_id from Neon PostgreSQL with short-TTL cache & deduplication
export async function getUserByTelegramId(telegramUserId, options = {}) {
  try {
    const uid = String(telegramUserId ?? "").trim();
    if (!uid) return null;

    const bypassCache = Boolean(options?.bypassCache);
    if (!bypassCache) {
      const cached = getCachedUser(uid);
      if (cached) return cached;

      const existingFlight = inFlightUserLookups.get(uid);
      if (existingFlight) return existingFlight;
    }

    const lookupPromise = (async () => {
      const res = await query(
        `SELECT ${USER_SELECT_COLUMNS} FROM ${Tables.USERS} WHERE telegram_user_id = $1 LIMIT 1`,
        [uid]
      );
      if (!res.rows || res.rows.length === 0) return null;
      const mapped = mapUserRow(res.rows[0]);
      setCachedUser(uid, mapped);
      return mapped;
    })();

    if (!bypassCache) {
      inFlightUserLookups.set(uid, lookupPromise);
      lookupPromise.finally(() => {
        if (inFlightUserLookups.get(uid) === lookupPromise) {
          inFlightUserLookups.delete(uid);
        }
      });
    }

    return await lookupPromise;
  } catch (error) {
    const safeErr = sanitizeDbError(error);
    console.error("[TG Ads Neon getUserByTelegramId Error]:", safeErr.message);
    return null;
  }
}

// Create or update a Telegram user record in Neon PostgreSQL inside a transaction
export async function upsertTelegramUser(tgUser, extraData = {}) {
  try {
    if (
      !tgUser ||
      tgUser.id === undefined ||
      tgUser.id === null ||
      String(tgUser.id).trim() === ""
    ) {
      throw new Error("Invalid Telegram user payload: missing id");
    }

    const uid = String(tgUser.id).trim();
    const nowIso = new Date().toISOString();

    const result = await withTransaction(async (client) => {
      const existingRes = await query(
        `SELECT ${USER_SELECT_COLUMNS} FROM ${Tables.USERS} WHERE telegram_user_id = $1 FOR UPDATE`,
        [uid],
        client
      );

      if (existingRes.rows.length === 0) {
        const normalizedInitialLang = normalizeUserLanguage(
          extraData?.languageCode ?? extraData?.language_code ?? tgUser.language_code,
          "en"
        );
        const baseRecord = createUserRecord(uid, {
          role: USER_ROLES.USER,
          ...extraData,
          telegram_user_id: uid,
          telegramId: uid,
          username: tgUser.username || "",
          firstName: tgUser.first_name || "",
          lastName: tgUser.last_name || "",
          languageCode: normalizedInitialLang,
          createdAt: nowIso,
          updatedAt: nowIso
        });

        const insertRes = await query(
          `INSERT INTO ${Tables.USERS} (
            telegram_user_id, username, first_name, last_name, name, language_code, email,
            role, is_admin, wallet_balance, balance_usd, available_earnings_usd, pending_earnings_usd,
            referral_earnings_usd, claimable_budget_rewards_usd, claimed_budget_rewards_usd,
            total_spent_usd, total_earned_usd, referred_by_publisher_id, trc20_wallet_address,
            referral_code, favorite_channels, wallet_unified_at, created_at, updated_at
          ) VALUES (
            $1, $2, $3, $4, $5, $6, $7,
            $8, $9, $10, $10, $10, $11,
            $12, $13, $14,
            $15, $16, $17, $18,
            $19, $20::jsonb, $21::timestamptz, $21::timestamptz, $22::timestamptz
          ) RETURNING ${USER_SELECT_COLUMNS}`,
          [
            baseRecord.telegram_user_id,
            baseRecord.username,
            baseRecord.firstName,
            baseRecord.lastName,
            baseRecord.name,
            normalizeUserLanguage(baseRecord.languageCode, "en"),
            baseRecord.email,
            baseRecord.role,
            baseRecord.isAdmin,
            baseRecord.walletBalanceUsd,
            baseRecord.pendingEarningsUsd,
            baseRecord.referralEarningsUsd,
            baseRecord.claimableBudgetRewardsUsd,
            baseRecord.claimedBudgetRewardsUsd,
            baseRecord.totalSpentUsd,
            baseRecord.totalEarnedUsd,
            baseRecord.referredByPublisherId,
            baseRecord.trc20WalletAddress,
            baseRecord.referralCode,
            JSON.stringify(baseRecord.favoriteChannels || []),
            nowIso,
            nowIso
          ],
          client
        );

        return mapUserRow(insertRes.rows[0]);
      }

      const prev = mapUserRow(existingRes.rows[0]);
      const fullName = [tgUser.first_name, tgUser.last_name]
        .filter(Boolean)
        .join(" ")
        .trim();

      const nextUsername = tgUser.username !== undefined ? tgUser.username || "" : prev.username;
      const nextFirstName = tgUser.first_name !== undefined ? tgUser.first_name || "" : prev.firstName;
      const nextLastName = tgUser.last_name !== undefined ? tgUser.last_name || "" : prev.lastName;
      const prevLang = normalizeUserLanguage(prev.languageCode, "en");
      const nextLang = tgUser.language_code
        ? normalizeUserLanguage(tgUser.language_code, prevLang)
        : prevLang;
      const nextName = fullName || prev.name;

      const hasProfileChanges =
        nextUsername !== prev.username ||
        nextFirstName !== prev.firstName ||
        nextLastName !== prev.lastName ||
        nextName !== prev.name ||
        nextLang !== prevLang;

      if (!hasProfileChanges) {
        return prev;
      }

      const updateRes = await query(
        `UPDATE ${Tables.USERS}
         SET username = $2,
             first_name = $3,
             last_name = $4,
             name = $5,
             language_code = $6,
             updated_at = $7::timestamptz
         WHERE telegram_user_id = $1
         RETURNING ${USER_SELECT_COLUMNS}`,
        [uid, nextUsername, nextFirstName, nextLastName, nextName, nextLang, nowIso],
        client
      );

      return mapUserRow(updateRes.rows[0]);
    });

    setCachedUser(uid, result);
    return result;
  } catch (error) {
    invalidateCachedUser(tgUser?.id);
    const safeErr = sanitizeDbError(error);
    console.error("[TG Ads Neon upsertTelegramUser Error]:", safeErr.message);
    throw safeErr;
  }
}

// Record security and administrative audit events in Neon PostgreSQL
export async function logSecurityEvent(eventType, details = {}) {
  try {
    const actorId = details?.userId ?? details?.adminId ?? details?.telegram_user_id ?? null;
    const id = `audit_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    await query(
      `INSERT INTO ${Tables.AUDIT_LOGS} (
        id, platform, event_type, actor_telegram_id, ip, path, details, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, NOW())`,
      [
        id,
        "TG Ads",
        String(eventType || "UNKNOWN_EVENT"),
        actorId ? String(actorId).trim() : null,
        details?.ip ? String(details.ip) : null,
        details?.path ? String(details.path) : null,
        JSON.stringify(details ?? {})
      ]
    );
  } catch (error) {
    const safeErr = sanitizeDbError(error);
    console.error("[TG Ads Audit Log Error]:", safeErr.message);
  }
}
