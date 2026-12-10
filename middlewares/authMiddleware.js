import crypto from "crypto";
import { USER_ROLES, roundMoney, logSecurityEvent } from "../models.js";
import { BOT_TOKEN, config, isUserAdmin } from "../config/envConfig.js";
import { ensureUserDoc } from "../services/walletService.js";

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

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
  const verifiedUser = verifyTelegramWebAppData(initData);

  if (!verifiedUser || !verifiedUser.id) {
    await logSecurityEvent("UNVERIFIED_ACCESS_ATTEMPT", {
      ip: req.ip,
      path: req.path,
      method: req.method
    });
    return res.status(401).json({ error: "Unauthorized or expired Telegram session" });
  }

  const telegramUserId = String(verifiedUser.id).trim();
  const isEnvAdmin = isUserAdmin(telegramUserId);

  const dbUser = await ensureUserDoc(telegramUserId, {
    telegram_user_id: telegramUserId,
    telegramId: telegramUserId,
    username: verifiedUser.username || "",
    firstName: verifiedUser.first_name || "",
    lastName: verifiedUser.last_name || "",
    languageCode: verifiedUser.language_code || "en"
  });

  const isDbAdmin = Boolean(
    dbUser && (dbUser.isAdmin === true || dbUser.role === USER_ROLES.ADMIN)
  );
  const effectiveIsAdmin = Boolean(isEnvAdmin && isDbAdmin);

  req.tgUser = verifiedUser;
  req.telegramUserId = telegramUserId;
  req.uid = telegramUserId;
  req.userRecord = dbUser;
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

export { roundMoney };
