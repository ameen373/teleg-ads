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

function classifyInitDataFailure(reason) {
  switch (reason) {
    case "MISSING_INIT_DATA":
    case "MISSING_HASH_OR_AUTH_DATE":
    case "MISSING_USER":
      return {
        code: "INIT_DATA_MISSING",
        error: "Missing Telegram initData session"
      };
    case "EXPIRED_AUTH_DATE":
      return {
        code: "INIT_DATA_EXPIRED",
        error: "Expired Telegram initData session"
      };
    case "INVALID_AUTH_DATE":
    case "FUTURE_AUTH_DATE":
    case "INVALID_HASH":
    case "PARSE_ERROR":
    case "MISSING_BOT_TOKEN":
    default:
      return {
        code: "INIT_DATA_INVALID",
        error: "Invalid Telegram initData signature or payload"
      };
  }
}

/**
 * مقارنة آمنة زمنياً للمفاتيح/التجزئات لتفادي هجمات التوقيت (Timing Attacks)
 * ولا تُسرّب أي قيمة أو طول للمفاتيح.
 */
function timingSafeEqualString(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (!a || !b) return false;

  const key = crypto.createHash("sha256").update("tg-ads-timing-safe-compare").digest();
  const digestA = crypto.createHmac("sha256", key).update(a).digest();
  const digestB = crypto.createHmac("sha256", key).update(b).digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

function parseAndValidateTelegramInitData(initData) {
  if (!initData || typeof initData !== "string") {
    return { user: null, reason: "MISSING_INIT_DATA" };
  }
  const trimmed = initData.trim();
  if (!trimmed) {
    return { user: null, reason: "MISSING_INIT_DATA" };
  }
  if (!BOT_TOKEN) {
    return { user: null, reason: "MISSING_BOT_TOKEN" };
  }

  try {
    const urlParams = new URLSearchParams(trimmed);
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

    const normalizedHash = String(hash).trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(normalizedHash)) {
      return { user: null, reason: "INVALID_HASH" };
    }

    if (!timingSafeEqualString(normalizedHash, calculatedHash)) {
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

export function verifyTelegramWebAppDataDetailed(initData) {
  return parseAndValidateTelegramInitData(initData);
}

export function verifyTelegramWebAppData(initData) {
  const { user } = parseAndValidateTelegramInitData(initData);
  return user || null;
}

function hasValidAdminApiKey(req) {
  const configuredKey = config.adminApiKey;
  if (!configuredKey || typeof configuredKey !== "string") return false;
  const providedKey = String(req.header("x-admin-key") || "").trim();
  if (!providedKey) return false;
  return timingSafeEqualString(providedKey, configuredKey.trim());
}

function hasVerifiedAdminPrivileges(req) {
  const hasValidApiKey = hasValidAdminApiKey(req);
  const hasVerifiedAdminSession = Boolean(
    req.uid &&
      isUserAdmin(req.uid) &&
      req.isAdmin === true &&
      req.userRole === USER_ROLES.ADMIN
  );
  return hasVerifiedAdminSession || hasValidApiKey;
}

export const telegramAuthMiddleware = asyncHandler(async (req, res, next) => {
  const rawInitData = req.headers["x-telegram-init-data"];
  const initData = typeof rawInitData === "string" ? rawInitData.trim() : "";

  if (!initData) {
    const failure = classifyInitDataFailure("MISSING_INIT_DATA");
    await logSecurityEvent("MISSING_AUTH_HEADER", {
      ip: req.ip,
      path: req.originalUrl || req.path,
      method: req.method,
      reason: "MISSING_INIT_DATA",
      authFailureType: "INIT_DATA"
    });
    return res.status(401).json({
      error: failure.error,
      code: failure.code,
      reason: "MISSING_INIT_DATA",
      authFailureType: "INIT_DATA"
    });
  }

  const { user: verifiedUser, reason } = verifyTelegramWebAppDataDetailed(initData);

  if (!verifiedUser || !verifiedUser.id) {
    const normalizedReason = reason || "MISSING_USER";
    const failure = classifyInitDataFailure(normalizedReason);
    const eventName =
      normalizedReason === "MISSING_INIT_DATA"
        ? "MISSING_AUTH_HEADER"
        : "UNVERIFIED_ACCESS_ATTEMPT";
    await logSecurityEvent(eventName, {
      ip: req.ip,
      path: req.originalUrl || req.path,
      method: req.method,
      reason: normalizedReason,
      authFailureType: "INIT_DATA"
    });
    return res.status(401).json({
      error: failure.error,
      code: failure.code,
      reason: normalizedReason,
      authFailureType: "INIT_DATA"
    });
  }

  const telegramUserId = String(verifiedUser.id).trim();
  const isEnvAdmin = Boolean(isUserAdmin(telegramUserId));
  const rawLanguage = verifiedUser.language_code || "en";

  const dbUser = await ensureUserDoc(telegramUserId, {
    telegram_user_id: telegramUserId,
    telegramId: telegramUserId,
    username: verifiedUser.username || "",
    firstName: verifiedUser.first_name || "",
    lastName: verifiedUser.last_name || "",
    languageCode: rawLanguage
  });

  const hasDbUser = Boolean(dbUser && typeof dbUser === "object");
  const isDbAdmin = Boolean(
    hasDbUser && (dbUser.isAdmin === true || dbUser.role === USER_ROLES.ADMIN)
  );
  // لا نرفض مستخدماً صحيحاً في ADMIN_IDS بسبب تأخر مزامنة حقل قديم في قاعدة البيانات
  const effectiveIsAdmin = Boolean(isEnvAdmin || (hasDbUser && isDbAdmin));
  const sessionLanguage = normalizeSessionLanguage(
    dbUser?.languageCode || dbUser?.language_code || rawLanguage
  );

  req.tgUser = verifiedUser;
  req.telegramUserId = telegramUserId;
  req.uid = telegramUserId;
  req.userRecord = dbUser;
  req.userLanguage = sessionLanguage;
  req.languageCode = sessionLanguage;
  req.isEnvAdmin = isEnvAdmin;
  req.authFailureType = null;
  req.adminCheckReason = isEnvAdmin ? "ENV_ADMIN" : "NOT_IN_ADMIN_IDS";
  req.userRole = effectiveIsAdmin ? USER_ROLES.ADMIN : USER_ROLES.USER;
  req.isOwner = effectiveIsAdmin;
  req.isAdmin = effectiveIsAdmin;
  next();
});

export const ownerOnlyMiddleware = asyncHandler(async (req, res, next) => {
  const hasValidApiKey = hasValidAdminApiKey(req);
  const envAdmin = Boolean(req.uid && isUserAdmin(req.uid));

  const hasVerifiedAdminSession = Boolean(
    req.uid &&
      envAdmin &&
      req.isAdmin === true &&
      req.userRole === USER_ROLES.ADMIN
  );

  if (!hasVerifiedAdminSession && !hasValidApiKey) {
    const reason = !req.uid
      ? "MISSING_AUTH_SESSION"
      : !envAdmin
        ? "NOT_IN_ADMIN_IDS"
        : "ADMIN_SESSION_MISMATCH";
    await logSecurityEvent("ADMIN_BREACH_ATTEMPT", {
      userId: req.uid || req.tgUser?.id || null,
      username: req.tgUser?.username || "",
      ip: req.ip,
      path: req.originalUrl || req.path,
      method: req.method,
      reason,
      authFailureType: "ADMIN_IDS"
    });
    return res.status(403).json({
      error: "Forbidden: Admin privileges required (user is not listed in ADMIN_IDS)",
      code: "NOT_IN_ADMIN_IDS",
      reason,
      authFailureType: "ADMIN_IDS"
    });
  }
  next();
});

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
  const isAdmin = Boolean(options.isAdmin);

  if (!actorId && !isAdmin) {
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
  const isOwner = Boolean(actorId && ownerId && timingSafeEqualString(ownerId, actorId));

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
    await logSecurityEvent("MISSING_AUTH_HEADER", {
      ip: req.ip,
      path: req.originalUrl || req.path,
      method: req.method,
      reason: "CHANNEL_AUTH_MISSING"
    });
    return res.status(401).json({ error: "Unauthorized session" });
  }

  const lookupKey = extractChannelLookupKey(req);
  if (!lookupKey) {
    return res.status(400).json({ error: "Channel identifier is required" });
  }

  const allowArchived = Boolean(
    req.body?.allowArchived === true || req.query?.includeArchived === "true"
  );
  const check = await verifyChannelOwnership(actorId, lookupKey, {
    isAdmin,
    allowArchived
  });

  if (!check.allowed) {
    if (check.status === 403) {
      await logSecurityEvent("CHANNEL_OWNERSHIP_VIOLATION", {
        userId: actorId || null,
        channelId: lookupKey,
        ip: req.ip,
        path: req.originalUrl || req.path,
        method: req.method
      });
    }
    return res.status(check.status).json({
      error:
        check.status === 403
          ? "Forbidden: You do not own this channel"
          : check.status === 404
            ? "Channel not found"
            : check.status === 401
              ? "Unauthorized session"
              : "Channel is archived or unavailable",
      code: check.code
    });
  }

  req.channelRecord = check.channel;
  req.isChannelOwner = Boolean(check.isOwner);
  next();
});

export { roundMoney };
