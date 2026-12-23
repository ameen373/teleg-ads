// middlewares/authMiddleware.js - TG Ads authentication & authorization middleware
import crypto from "crypto";
import { USER_ROLES, roundMoney, logSecurityEvent } from "../models.js";
import { BOT_TOKEN, config, isUserAdmin } from "../config/envConfig.js";
import { ensureUserDoc } from "../services/walletService.js";
import { query, Tables } from "../config/neonConfig.js";

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

function normalizeSessionLanguage(rawLang) {
  const clean = String(rawLang || "").trim().toLowerCase();
  if (!clean) return "en";
  return clean.startsWith("ar") ? "ar" : "en";
}

function verifyTelegramWebAppDataDetailed(initData) {
  if (!initData || typeof initData !== "string") {
    return { user: null, reason: "MISSING_INIT_DATA" };
  }
  if (!BOT_TOKEN) {
    return { user: null, reason: "MISSING_BOT_TOKEN" };
  }
  try {
    const urlParams = new URLSearchParams(initData);
    const hash = urlParams.get("hash");
    const authDateRaw = urlParams.get("auth_date");

    if (!hash || !authDateRaw) {
      return { user: null, reason: "MISSING_HASH_OR_AUTH_DATE" };
    }

    const authDateSeconds = Number(authDateRaw);
    const nowSeconds = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(authDateSeconds) || authDateSeconds <= 0) {
      return { user: null, reason: "INVALID_AUTH_DATE" };
    }
    if (nowSeconds - authDateSeconds > config.initDataMaxAgeSeconds) {
      return { user: null, reason: "EXPIRED_AUTH_DATE" };
    }
    if (authDateSeconds - nowSeconds > 300) {
      return { user: null, reason: "FUTURE_AUTH_DATE" };
    }

    urlParams.delete("hash");
    const dataCheckString = Array.from(urlParams.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, val]) => `${key}=${val}`)
      .join("\n");

    const secretKey = crypto
      .createHmac("sha256", "WebAppData")
      .update(BOT_TOKEN)
      .digest();

    const calculatedHash = crypto
      .createHmac("sha256", secretKey)
      .update(dataCheckString)
      .digest("hex");

    const hashBuf = Buffer.from(hash, "hex");
    const calcBuf = Buffer.from(calculatedHash, "hex");
    if (hashBuf.length !== calcBuf.length || !crypto.timingSafeEqual(hashBuf, calcBuf)) {
      return { user: null, reason: "INVALID_HASH" };
    }

    const userRaw = urlParams.get("user");
    if (!userRaw) {
      return { user: null, reason: "MISSING_USER" };
    }

    const parsedUser = JSON.parse(userRaw);
    if (!parsedUser || !parsedUser.id) {
      return { user: null, reason: "MISSING_USER" };
    }

    return { user: parsedUser, reason: null };
  } catch {
    return { user: null, reason: "PARSE_ERROR" };
  }
}

export function verifyTelegramWebAppData(initData) {
  if (!initData || typeof initData !== "string" || !BOT_TOKEN) return null;
  try {
    const urlParams = new URLSearchParams(initData);
    const hash = urlParams.get("hash");
    const authDateRaw = urlParams.get("auth_date");

    if (!hash || !authDateRaw) return null;

    const authDateSeconds = Number(authDateRaw);
    const nowSeconds = Math.floor(Date.now() / 1000);
    if (
      !Number.isFinite(authDateSeconds) ||
      authDateSeconds <= 0 ||
      nowSeconds - authDateSeconds > config.initDataMaxAgeSeconds ||
      authDateSeconds - nowSeconds > 300
    ) {
      return null;
    }

    urlParams.delete("hash");
    const dataCheckString = Array.from(urlParams.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, val]) => `${key}=${val}`)
      .join("\n");

    const secretKey = crypto
      .createHmac("sha256", "WebAppData")
      .update(BOT_TOKEN)
      .digest();

    const calculatedHash = crypto
      .createHmac("sha256", secretKey)
      .update(dataCheckString)
      .digest("hex");

    const hashBuf = Buffer.from(hash, "hex");
    const calcBuf = Buffer.from(calculatedHash, "hex");
    if (hashBuf.length !== calcBuf.length || !crypto.timingSafeEqual(hashBuf, calcBuf)) {
      return null;
    }

    const userRaw = urlParams.get("user");
    if (!userRaw) return null;

    const parsedUser = JSON.parse(userRaw);
    if (!parsedUser || !parsedUser.id) return null;

    return parsedUser;
  } catch {
    return null;
  }
}

export const telegramAuthMiddleware = asyncHandler(async (req, res, next) => {
  const initData = req.headers["x-telegram-init-data"];
  const { user: verifiedUser, reason } = verifyTelegramWebAppDataDetailed(initData);

  if (!verifiedUser || !verifiedUser.id) {
    await logSecurityEvent("UNVERIFIED_ACCESS_ATTEMPT", {
      ip: req.ip,
      path: req.originalUrl || req.path,
      method: req.method,
      reason: reason || "MISSING_USER"
    });
    return res.status(401).json({ error: "Unauthorized or expired Telegram session" });
  }

  const telegramUserId = String(verifiedUser.id).trim();
  const spoofedHeaderUserId = String(req.headers["x-user-id"] || "").trim();

  // initData الموثّقة هي المرجع الوحيد للهوية؛ رفض أي x-user-id مخالفة لها بوضوح
  if (spoofedHeaderUserId && spoofedHeaderUserId !== telegramUserId) {
    await logSecurityEvent("USER_ID_SPOOF_ATTEMPT", {
      verifiedUserId: telegramUserId,
      spoofedHeaderUserId,
      ip: req.ip,
      path: req.originalUrl || req.path,
      method: req.method
    });
    return res.status(403).json({
      error: "Forbidden: x-user-id does not match verified Telegram session",
      code: "USER_ID_MISMATCH"
    });
  }

  const isEnvAdmin = isUserAdmin(telegramUserId);
  const rawLanguage = verifiedUser.language_code || "en";

  const dbUser = await ensureUserDoc(telegramUserId, {
    telegram_user_id: telegramUserId,
    telegramId: telegramUserId,
    username: verifiedUser.username || "",
    firstName: verifiedUser.first_name || "",
    lastName: verifiedUser.last_name || "",
    languageCode: rawLanguage
  });

  const isDbAdmin = Boolean(
    dbUser && (dbUser.isAdmin === true || dbUser.role === USER_ROLES.ADMIN)
  );
  const effectiveIsAdmin = Boolean(isEnvAdmin && isDbAdmin);
  const sessionLanguage = normalizeSessionLanguage(
    dbUser?.languageCode || dbUser?.language_code || rawLanguage
  );

  req.tgUser = verifiedUser;
  req.telegramUserId = telegramUserId;
  req.uid = telegramUserId;
  req.userRecord = dbUser;
  req.userLanguage = sessionLanguage;
  req.languageCode = sessionLanguage;
  req.userRole = effectiveIsAdmin ? USER_ROLES.ADMIN : USER_ROLES.USER;
  req.isOwner = effectiveIsAdmin;
  req.isAdmin = effectiveIsAdmin;
  next();
});

export const ownerOnlyMiddleware = asyncHandler(async (req, res, next) => {
  const providedKey = String(req.header("x-admin-key") || "").trim();
  const hasValidApiKey = Boolean(config.adminApiKey) && providedKey === config.adminApiKey;

  const hasVerifiedAdminSession = Boolean(
    req.uid &&
      isUserAdmin(req.uid) &&
      req.isAdmin === true &&
      req.userRole === USER_ROLES.ADMIN
  );

  if (!hasVerifiedAdminSession && !hasValidApiKey) {
    await logSecurityEvent("ADMIN_BREACH_ATTEMPT", {
      userId: req.uid || req.tgUser?.id || null,
      username: req.tgUser?.username || "",
      ip: req.ip,
      path: req.path,
      method: req.method
    });
    return res.status(403).json({ error: "Forbidden: Admin privileges required" });
  }
  next();
});

function hasVerifiedAdminPrivileges(req) {
  const providedKey = String(req.header("x-admin-key") || "").trim();
  const hasValidApiKey = Boolean(config.adminApiKey) && providedKey === config.adminApiKey;
  const hasVerifiedAdminSession = Boolean(
    req.uid &&
      isUserAdmin(req.uid) &&
      req.isAdmin === true &&
      req.userRole === USER_ROLES.ADMIN
  );
  return hasVerifiedAdminSession || hasValidApiKey;
}

function extractChannelLookupKey(req) {
  const rawId =
    req.params?.channelId ??
    req.params?.id ??
    req.body?.channelId ??
    req.body?.channel_id ??
    req.body?.chatId ??
    req.body?.chat_id ??
    req.query?.channelId ??
    "";
  return String(rawId || "").trim();
}

export async function verifyChannelOwnership(userId, channelOrId, options = {}) {
  const actorId = String(userId || "").trim();
  if (!actorId) {
    return { allowed: false, code: "UNAUTHORIZED", status: 401, channel: null };
  }

  let channelRow = null;
  if (channelOrId && typeof channelOrId === "object") {
    channelRow = channelOrId;
  } else {
    const lookupKey = String(channelOrId || "").trim();
    if (!lookupKey) {
      return { allowed: false, code: "INVALID_CHANNEL_ID", status: 400, channel: null };
    }
    const res = await query(
      `SELECT * FROM ${Tables.CHANNELS} WHERE CAST(id AS TEXT) = $1 OR CAST(chat_id AS TEXT) = $1 LIMIT 1`,
      [lookupKey]
    );
    channelRow = res.rows?.[0] || null;
  }

  if (!channelRow) {
    return { allowed: false, code: "CHANNEL_NOT_FOUND", status: 404, channel: null };
  }

  const ownerId = String(
    channelRow.owner_id ?? channelRow.ownerId ?? channelRow.ownerTelegramId ?? ""
  ).trim();
  const isAdmin = Boolean(options.isAdmin);
  const isOwner = Boolean(ownerId && ownerId === actorId);

  if (!isOwner && !isAdmin) {
    return {
      allowed: false,
      code: "CHANNEL_OWNERSHIP_REQUIRED",
      status: 403,
      channel: channelRow
    };
  }

  const isDeleted = Boolean(channelRow.deleted_at || channelRow.deletedAt);
  if (isDeleted && !options.allowArchived) {
    return {
      allowed: false,
      code: "CHANNEL_ARCHIVED",
      status: 409,
      channel: channelRow
    };
  }

  return {
    allowed: true,
    code: "OK",
    status: 200,
    channel: channelRow,
    isOwner,
    isAdmin
  };
}

export const channelOwnerOrAdminMiddleware = asyncHandler(async (req, res, next) => {
  const actorId = String(req.uid || req.tgUser?.id || "").trim();
  const isAdmin = hasVerifiedAdminPrivileges(req);

  if (!actorId && !isAdmin) {
    await logSecurityEvent("CHANNEL_AUTH_MISSING", {
      ip: req.ip,
      path: req.path,
      method: req.method
    });
    return res.status(401).json({ error: "Unauthorized session" });
  }

  const lookupKey = extractChannelLookupKey(req);
  if (!lookupKey) {
    return res.status(400).json({ error: "Channel identifier is required" });
  }

  const allowArchived = Boolean(req.body?.allowArchived === true || req.query?.includeArchived === "true");
  const check = await verifyChannelOwnership(actorId, lookupKey, {
    isAdmin,
    allowArchived
  });

  if (!check.allowed) {
    if (check.status === 403) {
      await logSecurityEvent("CHANNEL_OWNERSHIP_VIOLATION", {
        userId: actorId,
        channelId: lookupKey,
        ownerId: check.channel?.owner_id || null,
        ip: req.ip,
        path: req.path,
        method: req.method
      });
    }
    return res.status(check.status).json({
      error:
        check.status === 403
          ? "Forbidden: You do not own this channel"
          : check.status === 404
            ? "Channel not found"
            : "Channel is archived or unavailable",
      code: check.code
    });
  }

  req.channelRecord = check.channel;
  req.isChannelOwner = Boolean(check.isOwner);
  next();
});

export { roundMoney };
