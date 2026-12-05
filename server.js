import express from "express";
import crypto from "crypto";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import cors from "cors";
import helmet from "helmet";
import dotenv from "dotenv";
import {
  db,
  bucket,
  FieldValue,
  Collections,
  CollectionRefs,
  CONFIG,
  WALLET_CONSTANTS,
  USER_ROLES,
  TRANSACTION_TYPES,
  TRANSACTION_STATUS,
  SUPPORT_TICKET_STATUS,
  WITHDRAWAL_STEPS,
  SUPPORTED_LANGUAGES,
  CHANNEL_CATEGORIES,
  roundExact,
  roundMoney,
  isValidTrc20Address,
  isValidTxid,
  createUserRecord,
  createChannelSchema,
  createCampaignSchema,
  createEarningHoldRecord,
  createTransactionRecord,
  createWithdrawalRequestRecord,
  createSupportTicketSchema,
  upsertTelegramUser,
  logSecurityEvent
} from "./models.js";

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const publicDir = path.join(__dirname, "public");

const app = express();

app.set("etag", false);

app.use(
  helmet({
    contentSecurityPolicy: false
  })
);
app.use(cors());
app.use(express.json({ limit: "25mb" }));

// منع التخزين المؤقت نهائياً لجميع مسارات API لمنع تسرب حالة المالك عبر Vercel Edge Cache
app.use("/api", (_req, res, next) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.setHeader("Surrogate-Control", "no-store");
  next();
});

const mimeTypesByExt = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska"
};

function applyStaticContentType(res, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (mimeTypesByExt[ext]) {
    res.setHeader("Content-Type", mimeTypesByExt[ext]);
  }
}

app.use(
  express.static(publicDir, {
    etag: false,
    setHeaders: (res, filePath) => {
      applyStaticContentType(res, filePath);
      if (filePath.endsWith("index.html") || filePath.endsWith("admin.js")) {
        res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      } else {
        res.setHeader("Cache-Control", "public, max-age=3600");
      }
    }
  })
);

let TelegramBot = null;
try {
  const tgMod = await import("node-telegram-bot-api");
  TelegramBot = tgMod.default || tgMod;
} catch {
  TelegramBot = null;
}

let uploadMiddleware = (_req, _res, next) => next();
try {
  const multerMod = await import("multer");
  const multer = multerMod.default || multerMod;
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 25 * 1024 * 1024 }
  });
  uploadMiddleware = upload.single("media");
} catch {
  uploadMiddleware = (_req, res) =>
    res.status(503).json({ error: "حزمة رفع الملفات غير مثبتة على الخادم" });
}

function parseNumberEnv(rawValue, fallback) {
  const num = Number(rawValue);
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

function sanitizeEnvId(rawValue) {
  return String(rawValue || "")
    .replace(/['"\s]/g, "")
    .trim();
}

const config = {
  port: parseNumberEnv(process.env.PORT, 3000),
  depositAddress: (process.env.DEPOSIT_WALLET_BEP20 || WALLET_CONSTANTS.DEPOSIT_ADDRESS).trim(),
  minDepositUsd: parseNumberEnv(process.env.MIN_DEPOSIT_USD, WALLET_CONSTANTS.MIN_DEPOSIT_USD),
  minWithdrawalUsd: parseNumberEnv(
    process.env.MIN_WITHDRAWAL_USD,
    WALLET_CONSTANTS.MIN_WITHDRAWAL_USD
  ),
  withdrawalFeeUsd: parseNumberEnv(
    process.env.WITHDRAWAL_FEE_USD,
    WALLET_CONSTANTS.WITHDRAWAL_FEE_USD
  ),
  earningsHoldHours: parseNumberEnv(
    process.env.EARNINGS_HOLD_HOURS,
    WALLET_CONSTANTS.EARNINGS_HOLD_HOURS
  ),
  referralCommissionRate: parseNumberEnv(
    process.env.REFERRAL_COMMISSION_RATE,
    WALLET_CONSTANTS.REFERRAL_COMMISSION_RATE
  ),
  adminApiKey: (process.env.ADMIN_API_KEY || "").trim(),
  initDataMaxAgeSeconds: parseNumberEnv(
    process.env.INIT_DATA_MAX_AGE_SECONDS,
    CONFIG.INIT_DATA_MAX_AGE_SECONDS
  )
};

const BOT_TOKEN = (process.env.BOT_TOKEN || "").trim();
const BOT_USERNAME = (process.env.BOT_USERNAME || CONFIG.BOT_USERNAME || "adTelega_bot")
  .trim()
  .replace(/^@/, "");
const VIEWS_CHECK_CHAT_ID = sanitizeEnvId(process.env.VIEWS_CHECK_CHAT_ID || "");

// عزل صلاحية الإدارة للمالك المحدد فقط عبر معرف تيليجرام
const OWNER_ID = sanitizeEnvId(
  process.env.OWNER_TELEGRAM_ID || process.env.ADMIN_TELEGRAM_ID || ""
);

const MEDIA_STORAGE_CHAT_ID =
  sanitizeEnvId(process.env.MEDIA_STORAGE_CHAT_ID || "") ||
  VIEWS_CHECK_CHAT_ID ||
  OWNER_ID;

const EXTRA_ADMIN_IDS = (process.env.ADMIN_TELEGRAM_IDS || "")
  .split(",")
  .map((id) => sanitizeEnvId(id))
  .filter(Boolean);

const ADMIN_IDS = new Set([OWNER_ID, ...EXTRA_ADMIN_IDS].filter(Boolean));

const bot = BOT_TOKEN && TelegramBot ? new TelegramBot(BOT_TOKEN, { polling: false }) : null;

const collections = {
  users: CollectionRefs?.USERS || db.collection(Collections.USERS || "users"),
  channels: CollectionRefs?.CHANNELS || db.collection(Collections.CHANNELS || "channels"),
  campaigns: CollectionRefs?.CAMPAIGNS || db.collection(Collections.CAMPAIGNS || "campaigns"),
  drafts: CollectionRefs?.DRAFTS || db.collection(Collections.DRAFTS || "campaign_drafts"),
  postLogs: CollectionRefs?.POST_LOGS || db.collection(Collections.POST_LOGS || "post_logs"),
  tickets: CollectionRefs?.TICKETS || db.collection(Collections.TICKETS || "support_tickets"),
  transactions:
    CollectionRefs?.TRANSACTIONS || db.collection(Collections.TRANSACTIONS || "transactions"),
  deposits: CollectionRefs?.DEPOSITS || db.collection(Collections.DEPOSITS || "deposits"),
  withdrawals:
    CollectionRefs?.WITHDRAWALS || db.collection(Collections.WITHDRAWALS || "withdrawals"),
  earningHolds:
    CollectionRefs?.EARNING_HOLDS || db.collection(Collections.EARNING_HOLDS || "earning_holds"),
  notifications:
    CollectionRefs?.NOTIFICATIONS || db.collection(Collections.NOTIFICATIONS || "notifications"),
  backups: CollectionRefs?.BACKUPS || db.collection(Collections.BACKUPS || "database_backups"),
  systemState:
    CollectionRefs?.SYSTEM_STATE || db.collection(Collections.SYSTEM_STATE || "system_state")
};

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

function generateId(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString("hex")}`;
}

function toTimeMs(val) {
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

function sortByCreatedAtDesc(items) {
  return [...items].sort((a, b) => toTimeMs(b?.createdAt) - toTimeMs(a?.createdAt));
}

function isUserAdmin(uid) {
  const cleanId = sanitizeEnvId(uid);
  if (!cleanId || ADMIN_IDS.size === 0) return false;
  return ADMIN_IDS.has(cleanId);
}

function escapeHtmlAttr(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeHtmlText(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function normalizeValidMessageId(rawMessageId) {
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

function normalizeChatIdValue(rawChatId) {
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

// ==================== استدعاء Telegram Bot API مباشرة ====================

async function telegramApi(method, body = {}) {
  if (!BOT_TOKEN) {
    throw new Error("BOT_TOKEN is not configured");
  }
  const isFormData = typeof FormData !== "undefined" && body instanceof FormData;
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: "POST",
    ...(isFormData
      ? { body }
      : {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body)
        })
  });
  const data = await res.json();
  if (!data.ok) {
    throw new Error(data.description || `Telegram API error on ${method}`);
  }
  return data.result;
}

function detectMediaKind(mimeType = "", fileName = "") {
  const cleanMime = String(mimeType || "").trim().toLowerCase();
  const cleanName = String(fileName || "").trim().toLowerCase();
  if (cleanMime.startsWith("video/") || /\.(mp4|mov|webm|mkv|avi|m4v)(\?|$)/i.test(cleanName)) {
    return "video";
  }
  if (cleanMime.startsWith("image/") || /\.(jpg|jpeg|png|gif|webp|bmp)(\?|$)/i.test(cleanName)) {
    return "photo";
  }
  return null;
}

function resolveDefaultFileName(kind, fileName = "", mimeType = "") {
  const sanitized = String(fileName || "")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .trim();
  if (sanitized) return sanitized;
  if (kind === "video") {
    const ext = mimeType.includes("webm")
      ? "webm"
      : mimeType.includes("quicktime")
        ? "mov"
        : "mp4";
    return `upload_${Date.now()}.${ext}`;
  }
  const ext = mimeType.includes("png")
    ? "png"
    : mimeType.includes("webp")
      ? "webp"
      : mimeType.includes("gif")
        ? "gif"
        : "jpg";
  return `upload_${Date.now()}.${ext}`;
}

function extractTelegramFilePathFromUrl(mediaUrl) {
  const raw = String(mediaUrl || "").trim();
  if (!raw.startsWith("/api/telegram/file")) return null;
  try {
    const parsed = new URL(raw, "http://localhost");
    const filePath = String(parsed.searchParams.get("path") || "").trim();
    if (
      !filePath ||
      filePath.includes("..") ||
      filePath.includes("\\") ||
      filePath.startsWith("http") ||
      filePath.startsWith("/")
    ) {
      return null;
    }
    return filePath;
  } catch {
    return null;
  }
}

async function buildTelegramMediaInput(mediaUrl, mediaType = "photo") {
  const safeUrl = String(mediaUrl || "").trim();
  const kind = mediaType === "video" ? "video" : "photo";
  const tgFilePath = extractTelegramFilePathFromUrl(safeUrl);

  if (tgFilePath) {
    if (!BOT_TOKEN) {
      throw new Error("BOT_TOKEN is not configured");
    }
    const tgFileUrl = `https://api.telegram.org/file/bot${BOT_TOKEN}/${tgFilePath}`;
    const tgRes = await fetch(tgFileUrl);
    if (!tgRes.ok) {
      throw new Error(`Failed to fetch media file from Telegram (${tgRes.status})`);
    }
    const ext = path.extname(tgFilePath).toLowerCase();
    const headerMime = tgRes.headers.get("content-type");
    const contentType =
      headerMime && headerMime !== "application/octet-stream"
        ? headerMime
        : mimeTypesByExt[ext] || (kind === "video" ? "video/mp4" : "image/jpeg");
    const arrayBuffer = await tgRes.arrayBuffer();
    const fileName = resolveDefaultFileName(kind, path.basename(tgFilePath), contentType);
    const blob = new Blob([Buffer.from(arrayBuffer)], { type: contentType });
    return {
      isBlob: true,
      blob,
      fileName,
      value: blob
    };
  }

  return {
    isBlob: false,
    blob: null,
    fileName: resolveDefaultFileName(kind, path.basename(safeUrl)),
    value: safeUrl
  };
}

async function saveBufferToStorage(buffer, filePath, contentType) {
  if (!BOT_TOKEN) {
    throw new Error("BOT_TOKEN غير مضبوط لرفع الملفات عبر تيليجرام");
  }
  if (!MEDIA_STORAGE_CHAT_ID) {
    throw new Error(
      "لم تتوفر دردشة تخزين (MEDIA_STORAGE_CHAT_ID أو VIEWS_CHECK_CHAT_ID أو OWNER_ID) لرفع الملفات عبر تيليجرام"
    );
  }

  const kind = detectMediaKind(contentType, filePath) || "photo";
  const isVideo = kind === "video";
  const safeFileName = resolveDefaultFileName(kind, path.basename(String(filePath || "")), contentType);
  const effectiveContentType =
    contentType || (isVideo ? "video/mp4" : "image/jpeg");

  const formData = new FormData();
  formData.append("chat_id", MEDIA_STORAGE_CHAT_ID);
  const blob = new Blob([buffer], { type: effectiveContentType });
  formData.append(isVideo ? "video" : "photo", blob, safeFileName);

  const sentMessage = await telegramApi(isVideo ? "sendVideo" : "sendPhoto", formData);

  let fileId = "";
  if (isVideo) {
    fileId = sentMessage?.video?.file_id || sentMessage?.document?.file_id || "";
  } else {
    const photos = Array.isArray(sentMessage?.photo) ? sentMessage.photo : [];
    fileId = photos.length > 0 ? photos[photos.length - 1]?.file_id || "" : "";
  }

  if (!fileId) {
    throw new Error("فشل استخراج معرف الملف من استجابة تيليجرام");
  }

  const fileInfo = await telegramApi("getFile", { file_id: fileId });
  if (!fileInfo?.file_path) {
    throw new Error("فشل الحصول على مسار الملف file_path من تيليجرام");
  }

  return {
    mediaUrl: "/api/telegram/file?path=" + encodeURIComponent(fileInfo.file_path),
    mediaType: isVideo ? "video" : "photo",
    filePath: fileInfo.file_path
  };
}

function isBotMemberAuthorized(member) {
  if (!member) return false;
  return (
    member.status === "creator" ||
    (member.status === "administrator" && Boolean(member.can_post_messages ?? true))
  );
}

// إرجاع رابط بروكسي API يعمل على Vercel دون الاعتماد على ملفات مؤقتة محلية
async function resolveTelegramChatPhotoUrl(chatInfo, fallbackUrl = "") {
  const safeFallback = String(fallbackUrl || "").trim();
  const fileId = chatInfo?.photo?.big_file_id || chatInfo?.photo?.small_file_id;
  if (!fileId || !BOT_TOKEN) return safeFallback;

  try {
    const fileInfo = await telegramApi("getFile", { file_id: fileId });
    if (fileInfo?.file_path) {
      return `/api/telegram/file?path=${encodeURIComponent(fileInfo.file_path)}`;
    }
  } catch {
    // الإبقاء على رابط الصورة السابق عند تعذر جلبها
  }
  return safeFallback;
}

async function fetchTelegramChannelSnapshot(chatId, botId = null, existingPhotoUrl = "") {
  const resolvedBotId = botId || (await telegramApi("getMe")).id;
  const [member, chatInfo, memberCount] = await Promise.all([
    telegramApi("getChatMember", { chat_id: chatId, user_id: resolvedBotId }),
    telegramApi("getChat", { chat_id: chatId }),
    telegramApi("getChatMemberCount", { chat_id: chatId })
  ]);
  const photoUrl = await resolveTelegramChatPhotoUrl(chatInfo, existingPhotoUrl);
  return {
    chatInfo,
    subscribers: Number(memberCount || 0),
    botHasAdmin: isBotMemberAuthorized(member),
    photoUrl
  };
}

// ==================== التحقق الأمني من جلسة تيليجرام وصلاحيات المالك ====================

function verifyTelegramWebAppData(initData) {
  if (!initData || typeof initData !== "string" || !BOT_TOKEN) return null;
  try {
    const urlParams = new URLSearchParams(initData);
    const hash = urlParams.get("hash");
    const authDateRaw = urlParams.get("auth_date");

    if (!hash || !authDateRaw) return null;

    // التحقق من حداثة الجلسة (auth_date) لمنع إعادة استخدام بيانات منتهية الصلاحية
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

const telegramAuthMiddleware = asyncHandler(async (req, res, next) => {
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

const ownerOnlyMiddleware = asyncHandler(async (req, res, next) => {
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

// ==================== دوال المستخدم والمحفظة والإشعارات ====================

async function ensureUserDoc(uid, extra = {}) {
  const safeUid = String(uid || "").trim();
  if (!safeUid) return null;

  const shouldBeAdmin = isUserAdmin(safeUid);
  const targetRole = shouldBeAdmin ? USER_ROLES.ADMIN : USER_ROLES.USER;
  const userRef = collections.users.doc(safeUid);

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(userRef);
    if (!snap.exists) {
      let referredBy = extra.referredBy
        ? String(extra.referredBy).trim().replace(/^ref_/i, "")
        : null;
      if (referredBy === safeUid) {
        referredBy = null;
      }
      if (referredBy) {
        const refSnap = await tx.get(collections.users.doc(referredBy));
        if (!refSnap.exists) {
          referredBy = null;
        }
      }
      const record = createUserRecord(safeUid, {
        ...extra,
        telegram_user_id: safeUid,
        telegramId: safeUid,
        role: targetRole,
        isAdmin: shouldBeAdmin,
        referredBy,
        referredByPublisherId: referredBy
      });
      tx.set(userRef, record);
      return record;
    }

    const existing = snap.data() || {};
    const updates = {};
    if (existing.telegram_user_id !== safeUid) updates.telegram_user_id = safeUid;
    if (existing.telegramId !== safeUid) updates.telegramId = safeUid;
    if (extra.email && !existing.email) updates.email = extra.email;
    if (extra.name && (!existing.name || existing.name === "مستخدم")) updates.name = extra.name;
    if (extra.username && existing.username !== extra.username) updates.username = extra.username;
    if (extra.firstName && !existing.firstName) updates.firstName = extra.firstName;
    if (extra.lastName && !existing.lastName) updates.lastName = extra.lastName;

    if (existing.role !== targetRole) {
      updates.role = targetRole;
    }
    if (Boolean(existing.isAdmin) !== shouldBeAdmin) {
      updates.isAdmin = shouldBeAdmin;
    }

    if (!existing.referralCode) updates.referralCode = safeUid;

    const candidateRefId = extra.referredBy
      ? String(extra.referredBy).trim().replace(/^ref_/i, "")
      : "";
    if (candidateRefId && !existing.referredBy && candidateRefId !== safeUid) {
      const refSnap = await tx.get(collections.users.doc(candidateRefId));
      if (refSnap.exists) {
        updates.referredBy = candidateRefId;
        updates.referredByPublisherId = candidateRefId;
      }
    }

    if (Object.keys(updates).length > 0) {
      updates.updatedAt = new Date().toISOString();
      tx.update(userRef, updates);
      return { ...existing, ...updates };
    }
    return existing;
  });
}

async function releaseMatureEarningsForUser(uid) {
  const safeUid = String(uid || "").trim();
  if (!safeUid) return;

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const userRef = collections.users.doc(safeUid);

  const userHoldsSnap = await collections.earningHolds.where("userId", "==", safeUid).get();
  if (userHoldsSnap.empty) return;

  const candidateRefs = userHoldsSnap.docs
    .filter((docSnap) => {
      const d = docSnap.data() || {};
      return d.released === false && toTimeMs(d.releaseAt) > 0 && toTimeMs(d.releaseAt) <= nowMs;
    })
    .map((docSnap) => docSnap.ref);

  if (candidateRefs.length === 0) return;

  await db.runTransaction(async (tx) => {
    const userSnap = await tx.get(userRef);
    if (!userSnap.exists) return;

    let totalToReleaseExact = 0;
    const validDocs = [];

    for (const ref of candidateRefs) {
      const freshSnap = await tx.get(ref);
      if (!freshSnap.exists) continue;
      const holdData = freshSnap.data() || {};
      if (!holdData.released && toTimeMs(holdData.releaseAt) <= nowMs) {
        totalToReleaseExact = roundExact(
          totalToReleaseExact + Number(holdData.netAmountUsd || 0),
          6
        );
        validDocs.push(ref);
      }
    }

    const totalToRelease = roundMoney(totalToReleaseExact);
    if (totalToRelease <= 0 || validDocs.length === 0) return;

    const userData = userSnap.data() || {};
    const currentPending = roundExact(userData.pendingEarningsUsd || 0, 6);
    const currentAvailable = roundExact(
      userData.availableEarningsUsd ?? userData.publisherBalance ?? 0,
      6
    );
    const newPending = roundExact(Math.max(0, currentPending - totalToReleaseExact), 6);
    const newAvailable = roundExact(currentAvailable + totalToReleaseExact, 6);

    for (const ref of validDocs) {
      tx.update(ref, {
        released: true,
        releasedAt: nowIso
      });
    }

    tx.update(userRef, {
      pendingEarningsUsd: newPending,
      availableEarningsUsd: newAvailable,
      publisherBalance: newAvailable,
      updatedAt: nowIso
    });
  });
}

async function sendSystemNotification(userId, title, message, type = "info") {
  if (!userId) return;
  try {
    const targetStr = String(userId);
    const notifRef = collections.notifications.doc();
    await notifRef.set({
      id: notifRef.id,
      userId: targetStr,
      targetTelegramId: targetStr,
      title,
      message,
      type,
      read: false,
      createdAt: Date.now()
    });

    if (BOT_TOKEN && targetStr !== "ADMIN" && /^\d+$/.test(targetStr)) {
      try {
        if (bot) {
          await bot.sendMessage(targetStr, `🔔 *${title}*\n\n${message}`, {
            parse_mode: "Markdown"
          });
        } else {
          await telegramApi("sendMessage", {
            chat_id: targetStr,
            text: `🔔 *${title}*\n\n${message}`,
            parse_mode: "Markdown"
          });
        }
      } catch {
        // تجاهل إذا لم يبدأ المستخدم محادثة خاصة مع البوت بعد
      }
    }
  } catch (err) {
    console.error("[sendSystemNotification Error]:", err.message);
  }
}

async function notifyAdmins(title, message) {
  await sendSystemNotification("ADMIN", title, message, "admin");
  for (const adminId of ADMIN_IDS) {
    await sendSystemNotification(adminId, title, message, "admin");
  }
}

// ==================== دوال الإحالة والرسائل المنسقة لمنصة TG Ads ====================

function normalizeReferralCode(publisherId) {
  return String(publisherId || "")
    .trim()
    .replace(/^ref_/i, "");
}

function buildReferralLink(publisherId) {
  const refCode = normalizeReferralCode(publisherId);
  if (!refCode) {
    return `https://t.me/${BOT_USERNAME}`;
  }
  return `https://t.me/${BOT_USERNAME}?start=ref_${encodeURIComponent(refCode)}`;
}

function buildPromoBody(brandLabel, lang = "ar") {
  if (String(lang || "").toLowerCase().startsWith("en")) {
    return (
      `🌟 Join the ${brandLabel} network and maximize your Telegram growth!\n` +
      `🚀 Monetize your channels or launch targeted ad campaigns with ease.`
    );
  }
  return (
    `🌟 انضم إلى شبكة ${brandLabel} وحقق نجاحك الإعلاني!\n` +
    `🚀 استثمر قنواتك أو أطلق حملاتك الإعلانية المستهدفة بكل سهولة.`
  );
}

function buildPlatformPromoText(publisherId = "", lang = "ar") {
  const refLink = escapeHtmlAttr(buildReferralLink(publisherId));
  return buildPromoBody(`<a href="${refLink}">TG Ads</a>`, lang);
}

function buildPlainInviteText(lang = "ar") {
  return buildPromoBody("TG Ads", lang);
}

function buildOpenButtonMarkup(publisherId = "") {
  const refLink = buildReferralLink(publisherId);
  return {
    inline_keyboard: [[{ text: "Open", url: refLink }]]
  };
}

function buildReferralInvitePayload(publisherId, lang = "ar") {
  const refCode = normalizeReferralCode(publisherId);
  const refLink = buildReferralLink(refCode);
  const inviteHtml = buildPlatformPromoText(refCode, lang);
  const invitePlainText = buildPlainInviteText(lang);
  const shareUrl = `https://t.me/share/url?url=${encodeURIComponent(refLink)}&text=${encodeURIComponent(invitePlainText)}`;

  return {
    referralCode: refCode,
    referralLink: refLink,
    botUsername: BOT_USERNAME,
    parseMode: "HTML",
    inviteHtml,
    shareText: inviteHtml,
    invitePlainText,
    shareUrl,
    button: {
      text: "Open",
      url: refLink
    },
    replyMarkup: buildOpenButtonMarkup(refCode)
  };
}

function formatAdvertiserPost(campaign, publisherId) {
  const refLink = escapeHtmlAttr(buildReferralLink(publisherId));
  const rawTitle = String(campaign.title || "").trim();
  const rawBody = String(campaign.adText || campaign.postText || campaign.content || "").trim();

  let postContent = "";
  if (rawTitle) {
    const startsWithTitle =
      rawBody === rawTitle ||
      rawBody.startsWith(`${rawTitle}\n`) ||
      rawBody.startsWith(`${rawTitle} `);
    if (startsWithTitle) {
      postContent = escapeHtmlText(rawBody);
    } else if (rawBody) {
      postContent = `<b>${escapeHtmlText(rawTitle)}</b>\n\n${escapeHtmlText(rawBody)}`;
    } else {
      postContent = `<b>${escapeHtmlText(rawTitle)}</b>`;
    }
  } else {
    postContent = escapeHtmlText(rawBody);
  }

  return `${postContent}\n\n—\nPowered by <a href="${refLink}">TG Ads</a>`;
}

// ==================== منطق البوت الذكي ومزامنة القنوات ====================

async function publishPlatformFreePromo(channelRef, channelData) {
  const alreadySent = Boolean(channelData.promoPostSent || channelData.welcomePostSent);
  const hasAdmin = Boolean(channelData.botHasAdmin ?? channelData.botIsAdmin);
  if (!BOT_TOKEN || alreadySent || !hasAdmin) return;

  try {
    const ownerId = channelData.ownerId || channelData.ownerTelegramId || "";
    const channelLang = channelData.language || "ar";
    const sentMsg = await telegramApi("sendMessage", {
      chat_id: channelData.chatId,
      text: buildPlatformPromoText(ownerId, channelLang),
      parse_mode: "HTML",
      disable_web_page_preview: false,
      reply_markup: buildOpenButtonMarkup(ownerId)
    });

    const validMsgId = normalizeValidMessageId(sentMsg?.message_id);

    await channelRef.update({
      promoPostSent: true,
      welcomePostSent: true,
      promoMessageId: validMsgId,
      welcomeMessageId: validMsgId,
      updatedAt: Date.now()
    });
  } catch (err) {
    console.error("Error publishing TG Ads promo:", err.message);
  }
}

async function syncChannelFromTelegram(channelDocId, channelData) {
  const chat = await telegramApi("getChat", { chat_id: channelData.chatId });

  if (chat.type !== "channel" || !chat.username) {
    await collections.channels.doc(channelDocId).update({
      status: "rejected",
      botHasAdmin: false,
      botIsAdmin: false,
      rejectionReason: "private_or_non_public_channel",
      updatedAt: Date.now()
    });
    return { valid: false, reason: "private_or_non_public_channel" };
  }

  const snapshot = await fetchTelegramChannelSnapshot(
    channelData.chatId,
    null,
    channelData.photoUrl || ""
  );
  const { subscribers, botHasAdmin: isAdmin, photoUrl } = snapshot;

  const isUnconfigured =
    channelData.status === "awaiting_setup" || channelData.status === "discovered";

  let nextStatus = channelData.status;
  if (!isAdmin) {
    if (!isUnconfigured) {
      nextStatus = "permission_lost";
    }
  } else if (
    channelData.status !== "rejected" &&
    channelData.status !== "awaiting_setup" &&
    channelData.status !== "discovered"
  ) {
    nextStatus =
      subscribers > CONFIG.AUTO_APPROVE_SUBSCRIBERS ? "approved" : "pending_admin";
  }

  const updatedFields = {
    title: chat.title || channelData.title,
    username: chat.username,
    photoUrl: photoUrl || channelData.photoUrl || "",
    subscribers,
    botHasAdmin: isAdmin,
    botIsAdmin: isAdmin,
    status: nextStatus,
    updatedAt: Date.now()
  };

  const docRef = collections.channels.doc(channelDocId);
  await docRef.update(updatedFields);

  const merged = { ...channelData, ...updatedFields, id: channelDocId };
  if (
    merged.status === "approved" &&
    merged.botHasAdmin &&
    !merged.promoPostSent &&
    !merged.welcomePostSent
  ) {
    await publishPlatformFreePromo(docRef, merged);
  }

  return { valid: true, channel: merged };
}

export async function handleBotMyChatMemberUpdate(update) {
  try {
    if (!BOT_TOKEN || !update || !update.chat) return;

    const chat = update.chat;
    const actor = update.from;
    const newStatus = update.new_chat_member?.status;

    if (chat.type !== "channel") return;

    const cleanChatId = sanitizeEnvId(chat.id);
    const systemChannelIds = new Set(
      [MEDIA_STORAGE_CHAT_ID, VIEWS_CHECK_CHAT_ID]
        .map((id) => sanitizeEnvId(id))
        .filter(Boolean)
    );
    const isSystemChannel = Boolean(cleanChatId && systemChannelIds.has(cleanChatId));

    const channelDocId = String(chat.id);
    const channelRef = collections.channels.doc(channelDocId);
    let existingSnap = await channelRef.get();

    if (!existingSnap.exists) {
      const querySnap = await collections.channels
        .where("chatId", "==", channelDocId)
        .limit(1)
        .get();
      if (!querySnap.empty) {
        existingSnap = querySnap.docs[0];
      }
    }

    const isAdminNow = newStatus === "administrator" || newStatus === "creator";
    const canPostMessages =
      newStatus === "creator" || Boolean(update.new_chat_member?.can_post_messages);

    if (!chat.username) {
      if (isSystemChannel) {
        return;
      }
      if (isAdminNow && actor?.id) {
        await sendSystemNotification(
          String(actor.id),
          "تم رفض القناة الخاصة",
          `❌ يتم قبول القنوات العامة فقط التي تمتلك معرفاً عاماً (@username) في منصة TG Ads (@${BOT_USERNAME}). يرجى جعل القناة عامة ثم إعادة المحاولة.`,
          "warning"
        );
        try {
          await telegramApi("leaveChat", { chat_id: chat.id });
        } catch {}
      }
      return;
    }

    let chatInfo = chat;
    let subscribersCount = existingSnap.exists ? existingSnap.data().subscribers || 0 : 0;
    try {
      chatInfo = await telegramApi("getChat", { chat_id: chat.id });
      subscribersCount = Number(await telegramApi("getChatMemberCount", { chat_id: chat.id }));
    } catch {}

    const photoUrl = await resolveTelegramChatPhotoUrl(
      chatInfo,
      existingSnap.exists ? existingSnap.data().photoUrl || "" : ""
    );

    if (!existingSnap.exists) {
      if (!isAdminNow) return;

      const ownerId = actor?.id ? String(actor.id) : "";
      if (ownerId) {
        await ensureUserDoc(ownerId, {
          telegram_user_id: ownerId,
          telegramId: ownerId,
          username: actor.username || "",
          firstName: actor.first_name || "",
          lastName: actor.last_name || "",
          languageCode: actor.language_code || "en"
        });
      }

      const newChannel = createChannelSchema({
        chatId: chat.id,
        username: chat.username,
        title: chatInfo.title || chat.title,
        photoUrl,
        subscribers: subscribersCount,
        ownerId,
        ownerTelegramId: ownerId,
        cpmPrice: CONFIG.MIN_CPM_PRICE,
        language: "ar",
        category: "other"
      });

      newChannel.botHasAdmin = isAdminNow && canPostMessages;
      newChannel.botIsAdmin = newChannel.botHasAdmin;
      newChannel.status = "awaiting_setup";
      await channelRef.set(newChannel);

      if (ownerId) {
        await sendSystemNotification(
          ownerId,
          "تم التعرف على إضافتك لبوت TG Ads",
          `تم رصد إضافتك للبوت @${BOT_USERNAME} كمسؤول في القناة "${newChannel.title}". افتح قسم "قنواتي" في TG Ads لإكمال تحديد السعر (1$ - 3$) واللغة والتصنيف.`,
          "channel_detected"
        );
      }
      return;
    }

    const prev = existingSnap.data();
    const targetRef = existingSnap.ref;
    const existingOwnerId = String(prev.ownerId || prev.ownerTelegramId || "").trim();
    const actorOwnerId = actor?.id ? String(actor.id).trim() : "";
    const ownerId = existingOwnerId || actorOwnerId;

    const updates = {
      ownerId,
      ownerTelegramId: ownerId,
      title: chatInfo.title || prev.title,
      username: chat.username,
      photoUrl: photoUrl || prev.photoUrl || "",
      subscribers: subscribersCount,
      botHasAdmin: isAdminNow && canPostMessages,
      botIsAdmin: isAdminNow && canPostMessages,
      updatedAt: Date.now()
    };

    if (!isAdminNow || !canPostMessages) {
      const wasAlreadyLost = prev.status === "permission_lost";
      if (prev.status !== "awaiting_setup" && prev.status !== "discovered") {
        updates.status = "permission_lost";
      }
      await targetRef.update(updates);
      if (
        ownerId &&
        !wasAlreadyLost &&
        prev.status !== "awaiting_setup" &&
        prev.status !== "discovered"
      ) {
        await sendSystemNotification(
          ownerId,
          "تنبيه صلاحيات البوت في TG Ads",
          `فقد البوت صلاحية النشر أو الإشراف في القناة "${updates.title}". يرجى إعادة منح الصلاحيات لاستمرار استقبال الإعلانات.`,
          "permission_warning"
        );
      }
    } else if (prev.status === "permission_lost") {
      updates.status =
        subscribersCount > CONFIG.AUTO_APPROVE_SUBSCRIBERS ? "approved" : "pending_admin";
      await targetRef.update(updates);
      if (updates.status === "approved" && !prev.promoPostSent) {
        await publishPlatformFreePromo(targetRef, { ...prev, ...updates });
      }
    } else {
      await targetRef.update(updates);
    }
  } catch (err) {
    console.error("[handleBotMyChatMemberUpdate Error]:", err.message);
  }
}

// ==================== منطق نشر الحملات وجلب المشاهدات والخصم الذري ====================

async function syncCampaignPublishedStats(campaignId) {
  const safeCampaignId = String(campaignId || "").trim();
  if (!safeCampaignId) return 0;

  const logsSnap = await collections.postLogs
    .where("campaignId", "==", safeCampaignId)
    .get();

  const publishedCount = logsSnap.docs.filter(
    (d) => String(d.data()?.status || "").toLowerCase() === "published"
  ).length;

  await collections.campaigns.doc(safeCampaignId).update({
    "stats.channelsPublished": publishedCount
  });

  return publishedCount;
}

async function removeCampaignPostsFromChannels(campaignId, mode = "paused", deleteLogs = false) {
  const safeCampaignId = String(campaignId || "").trim();
  if (!safeCampaignId) return { removedCount: 0, deletedLogsCount: 0 };

  const logsSnap = await collections.postLogs
    .where("campaignId", "==", safeCampaignId)
    .get();

  let removedCount = 0;
  let deletedLogsCount = 0;

  for (const logDoc of logsSnap.docs) {
    const log = logDoc.data() || {};
    const chatId = normalizeChatIdValue(log.chatId);
    const messageId = normalizeValidMessageId(log.messageId);

    if (BOT_TOKEN && chatId && messageId) {
      try {
        await telegramApi("deleteMessage", {
          chat_id: chatId,
          message_id: messageId
        });
      } catch (err) {
        console.error(
          `[removeCampaignPostsFromChannels deleteMessage Error] (${safeCampaignId} / ${chatId}):`,
          err.message
        );
      }
    }

    if (messageId) {
      removedCount += 1;
    }

    if (deleteLogs) {
      await logDoc.ref.delete();
      deletedLogsCount += 1;
    } else {
      const accumulatedViews = Number(
        log.countedViews ?? log.trackedViews ?? log.previousRunViews ?? 0
      );
      const preservedUnbilled = roundExact(log.unbilledCostUsd || 0, 6);

      await logDoc.ref.update({
        previousRunViews: accumulatedViews,
        countedViews: accumulatedViews,
        trackedViews: accumulatedViews,
        unbilledCostUsd: preservedUnbilled,
        messageId: null,
        status: mode,
        removedAt: Date.now(),
        updatedAt: Date.now()
      });
    }
  }

  return { removedCount, deletedLogsCount };
}

async function publishCampaignToChannel(campaignDoc, channelDoc) {
  if (!BOT_TOKEN) return { ok: false, reason: "bot_not_configured" };

  const campaign = campaignDoc.data();
  const channel = channelDoc.data();

  const statusLower = String(campaign.status || "").toLowerCase();
  if (statusLower !== "active") {
    return { ok: false, reason: "campaign_not_active" };
  }

  const hasAdmin = Boolean(channel.botHasAdmin ?? channel.botIsAdmin);
  if (!hasAdmin || channel.status !== "approved") {
    return { ok: false, reason: "channel_not_eligible" };
  }

  const targetChatId = normalizeChatIdValue(channel.chatId || channelDoc.id);
  if (!targetChatId) {
    return { ok: false, reason: "invalid_channel_chat_id" };
  }

  const remaining = roundExact(
    campaign.remainingBudgetUsd ??
      campaign.remainingBudget ??
      Number(campaign.budget || 0) - Number(campaign.spentAmount || 0),
    6
  );
  if (remaining <= 0) {
    return { ok: false, reason: "insufficient_budget" };
  }

  const logId = `${campaignDoc.id}_${channelDoc.id}`;
  const logRef = collections.postLogs.doc(logId);
  const existingLog = await logRef.get();

  let preservedPreviousViews = 0;
  let preservedSettledAmount = 0;
  let preservedUnbilledCostUsd = 0;
  let isRepublish = false;

  if (existingLog.exists) {
    const existingData = existingLog.data() || {};
    const existingMsgId = normalizeValidMessageId(existingData.messageId);
    if (String(existingData.status || "").toLowerCase() === "published" && existingMsgId) {
      return { ok: false, reason: "already_published" };
    }
    isRepublish = true;
    preservedPreviousViews = Number(
      existingData.previousRunViews ??
        existingData.countedViews ??
        existingData.trackedViews ??
        0
    );
    preservedSettledAmount = roundExact(Number(existingData.settledAmount || 0), 6);
    preservedUnbilledCostUsd = roundExact(Number(existingData.unbilledCostUsd || 0), 6);
  } else {
    const duplicateQuery = await collections.postLogs
      .where("campaignId", "==", campaignDoc.id)
      .where("channelId", "==", channelDoc.id)
      .limit(1)
      .get();
    if (!duplicateQuery.empty) {
      const dupData = duplicateQuery.docs[0].data() || {};
      const dupMsgId = normalizeValidMessageId(dupData.messageId);
      if (String(dupData.status || "").toLowerCase() === "published" && dupMsgId) {
        return { ok: false, reason: "already_published" };
      }
      isRepublish = true;
      preservedPreviousViews = Number(
        dupData.previousRunViews ?? dupData.countedViews ?? dupData.trackedViews ?? 0
      );
      preservedSettledAmount = roundExact(Number(dupData.settledAmount || 0), 6);
      preservedUnbilledCostUsd = roundExact(Number(dupData.unbilledCostUsd || 0), 6);
    }
  }

  const publisherId = String(channel.ownerId || channel.ownerTelegramId || "");
  const advertiserId = String(campaign.advertiserId || campaign.advertiserTelegramId || "");
  const formattedText = formatAdvertiserPost(campaign, publisherId);
  const replyMarkup = campaign.buttonText
    ? {
        inline_keyboard: [
          [
            {
              text: campaign.buttonText,
              url: campaign.buttonUrl || buildReferralLink(publisherId)
            }
          ]
        ]
      }
    : undefined;

  let sentMessage;
  if (campaign.mediaType === "photo" && campaign.mediaUrl) {
    const mediaInput = await buildTelegramMediaInput(campaign.mediaUrl, "photo");
    if (mediaInput.isBlob) {
      const formData = new FormData();
      formData.append("chat_id", targetChatId);
      formData.append("photo", mediaInput.blob, mediaInput.fileName);
      formData.append("caption", formattedText);
      formData.append("parse_mode", "HTML");
      if (replyMarkup) {
        formData.append("reply_markup", JSON.stringify(replyMarkup));
      }
      sentMessage = await telegramApi("sendPhoto", formData);
    } else {
      sentMessage = await telegramApi("sendPhoto", {
        chat_id: targetChatId,
        photo: mediaInput.value,
        caption: formattedText,
        parse_mode: "HTML",
        ...(replyMarkup ? { reply_markup: replyMarkup } : {})
      });
    }
  } else if (campaign.mediaType === "video" && campaign.mediaUrl) {
    const mediaInput = await buildTelegramMediaInput(campaign.mediaUrl, "video");
    if (mediaInput.isBlob) {
      const formData = new FormData();
      formData.append("chat_id", targetChatId);
      formData.append("video", mediaInput.blob, mediaInput.fileName);
      formData.append("caption", formattedText);
      formData.append("parse_mode", "HTML");
      if (replyMarkup) {
        formData.append("reply_markup", JSON.stringify(replyMarkup));
      }
      sentMessage = await telegramApi("sendVideo", formData);
    } else {
      sentMessage = await telegramApi("sendVideo", {
        chat_id: targetChatId,
        video: mediaInput.value,
        caption: formattedText,
        parse_mode: "HTML",
        ...(replyMarkup ? { reply_markup: replyMarkup } : {})
      });
    }
  } else {
    sentMessage = await telegramApi("sendMessage", {
      chat_id: targetChatId,
      text: formattedText,
      parse_mode: "HTML",
      disable_web_page_preview: false,
      ...(replyMarkup ? { reply_markup: replyMarkup } : {})
    });
  }

  const publishedMessageId = normalizeValidMessageId(sentMessage?.message_id);
  if (!publishedMessageId) {
    throw new Error("Telegram did not return a valid numeric message_id");
  }

  const publishedAtTs = Date.now();
  await logRef.set(
    {
      id: logId,
      campaignId: campaignDoc.id,
      channelId: channelDoc.id,
      chatId: targetChatId,
      advertiserId,
      advertiserTelegramId: advertiserId,
      publisherId,
      publisherTelegramId: publisherId,
      messageId: publishedMessageId,
      cpmPrice: Number(channel.cpmPrice || CONFIG.MIN_CPM_PRICE),
      previousRunViews: preservedPreviousViews,
      countedViews: preservedPreviousViews,
      trackedViews: preservedPreviousViews,
      settledAmount: preservedSettledAmount,
      unbilledCostUsd: preservedUnbilledCostUsd,
      deletedFromChannel: false,
      status: "published",
      publishedAt: publishedAtTs,
      lastCheckedAt: publishedAtTs,
      lastViewSyncAt: publishedAtTs,
      updatedAt: publishedAtTs
    },
    { merge: true }
  );

  await syncCampaignPublishedStats(campaignDoc.id);
  await campaignDoc.ref.update({
    updatedAt: publishedAtTs
  });

  if (publisherId) {
    await sendSystemNotification(
      publisherId,
      isRepublish ? "إعادة نشر إعلان في قناتك عبر TG Ads" : "نشر إعلان جديد في قناتك عبر TG Ads",
      `تم نشر الحملة "${campaign.title}" في قناة ${channel.title} مع حماية المحتوى وربط الإحالة.`,
      "campaign"
    );
  }

  return { ok: true, messageId: publishedMessageId };
}

function normalizeChannelIdentifier(rawVal) {
  return String(rawVal || "")
    .trim()
    .replace(/^@/, "")
    .toLowerCase();
}

function matchesSpecificChannel(specificIds, chDoc, ch) {
  if (!Array.isArray(specificIds) || specificIds.length === 0) return false;
  const candidateIdentifiers = new Set(
    [chDoc.id, ch?.id, ch?.chatId, ch?.username]
      .map(normalizeChannelIdentifier)
      .filter(Boolean)
  );
  return specificIds.some((id) => candidateIdentifiers.has(normalizeChannelIdentifier(id)));
}

async function dispatchCampaign(campaignDoc) {
  const campaign = campaignDoc.data();
  const budgetUsd = roundExact(
    campaign.budgetUsd ?? campaign.totalBudget ?? campaign.budget ?? 0,
    6
  );
  const t = campaign.targeting || {};

  const approvedSnap = await collections.channels
    .where("status", "==", "approved")
    .get();

  let eligibleChannelsCount = 0;
  let publishedChannelsCount = 0;

  const specificIds = Array.isArray(t.specificChannelIds)
    ? t.specificChannelIds
    : Array.isArray(campaign.selectedChannelIds)
      ? campaign.selectedChannelIds
      : [];

  for (const chDoc of approvedSnap.docs) {
    const ch = chDoc.data();
    const hasAdmin = Boolean(ch.botHasAdmin ?? ch.botIsAdmin);
    if (!hasAdmin) continue;

    const matchesSpecific = matchesSpecificChannel(specificIds, chDoc, ch);
    const matchesOpen =
      Boolean(t.openTargeting || campaign.openTargeting) &&
      budgetUsd > CONFIG.OPEN_TARGETING_MIN_BUDGET;

    const minPrice = Number(t.minPrice ?? campaign.targetPriceMin ?? CONFIG.MIN_CPM_PRICE);
    const maxPrice = Number(t.maxPrice ?? campaign.targetPriceMax ?? CONFIG.MAX_CPM_PRICE);
    const langs = Array.isArray(t.languages)
      ? t.languages
      : campaign.targetLanguage && campaign.targetLanguage !== "ALL" && campaign.targetLanguage !== "all"
        ? [campaign.targetLanguage]
        : [];
    const cats = Array.isArray(t.categories)
      ? t.categories
      : campaign.targetCategory && campaign.targetCategory !== "ALL" && campaign.targetCategory !== "all"
        ? [campaign.targetCategory]
        : [];

    const matchesCriteria =
      specificIds.length === 0 &&
      Number(ch.cpmPrice) >= minPrice &&
      Number(ch.cpmPrice) <= maxPrice &&
      (!langs.length || langs.includes(ch.language)) &&
      (!cats.length || cats.includes(ch.category));

    if (matchesSpecific || matchesOpen || matchesCriteria) {
      eligibleChannelsCount += 1;
      try {
        const publishResult = await publishCampaignToChannel(campaignDoc, chDoc);
        if (publishResult?.ok) {
          publishedChannelsCount += 1;
        }
      } catch (err) {
        console.error(
          `[dispatchCampaign publish error] (campaign=${campaignDoc.id}, channel=${chDoc.id}):`,
          err?.message || err
        );
      }
    }
  }

  return {
    eligibleChannelsCount,
    publishedChannelsCount
  };
}

function isTelegramMessageMissingError(errorMessage) {
  const msg = String(errorMessage || "").toLowerCase();
  return (
    msg.includes("message to forward not found") ||
    msg.includes("message_id_invalid") ||
    msg.includes("message not found") ||
    msg.includes("message identifier is not specified")
  );
}

async function fetchForwardedMessageViews(channelChatId, messageId, logId = "") {
  const checkChatId = sanitizeEnvId(VIEWS_CHECK_CHAT_ID);
  const fromChatId = normalizeChatIdValue(channelChatId);
  const validMessageId = normalizeValidMessageId(messageId);

  if (!checkChatId) {
    console.warn(
      `[syncViewsAndSettle views skipped] (log=${logId}, from=${fromChatId || "missing"}, msg=${String(messageId ?? "")}): VIEWS_CHECK_CHAT_ID is not configured.`
    );
    return { views: null, deletedFromChannel: false, invalidMessage: false };
  }

  if (!fromChatId || !validMessageId) {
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
    if (forwardedMsgId) {
      await telegramApi("deleteMessage", {
        chat_id: checkChatId,
        message_id: forwardedMsgId
      }).catch(() => {});
    }
  }
}

const VIEWS_SYNC_BATCH_SIZE = 20;

async function syncViewsAndSettle() {
  if (!BOT_TOKEN || !sanitizeEnvId(VIEWS_CHECK_CHAT_ID)) return { syncedLogs: 0 };

  const logsSnap = await collections.postLogs.get();
  let syncedLogs = 0;
  const exhaustedCampaignIds = new Set();

  const eligibleLogs = logsSnap.docs
    .map((docSnap) => ({ docSnap, data: docSnap.data() || {} }))
    .filter(({ data }) => {
      const statusLower = String(data.status || "").toLowerCase();
      const validMessageId = normalizeValidMessageId(data.messageId);
      if (!validMessageId) return false;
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
      const aChecked = toTimeMs(a.data.lastCheckedAt ?? a.data.lastViewSyncAt ?? 0);
      const bChecked = toTimeMs(b.data.lastCheckedAt ?? b.data.lastViewSyncAt ?? 0);
      return aChecked - bChecked;
    })
    .slice(0, VIEWS_SYNC_BATCH_SIZE);

  for (const { docSnap: logDoc, data: log } of eligibleLogs) {
    const checkTimestamp = Date.now();
    const validMessageId = normalizeValidMessageId(log.messageId);
    if (!validMessageId) {
      await logDoc.ref
        .update({
          messageId: null,
          lastCheckedAt: checkTimestamp,
          updatedAt: checkTimestamp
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
          updatedAt: checkTimestamp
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
          updatedAt: checkTimestamp
        })
        .catch(() => {});
      continue;
    }

    const sourceChatId = normalizeChatIdValue(channel.chatId || log.chatId || log.channelId);
    const previousRunViews = Number(log.previousRunViews || 0);
    const previousRecordedViews = Number(log.countedViews ?? log.trackedViews ?? previousRunViews);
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
          updatedAt: checkTimestamp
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
          updatedAt: checkTimestamp
        })
        .catch(() => {});
      if (log.campaignId) {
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
          updatedAt: checkTimestamp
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
          updatedAt: checkTimestamp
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
          updatedAt: checkTimestamp
        });
        tx.update(campaignRef, { status: "paused", updatedAt: Date.now() });
        budgetExhausted = true;
        return;
      }

      const cpm = roundExact(freshChannel.data()?.cpmPrice ?? CONFIG.MIN_CPM_PRICE, 6);
      const incrementalCostExact = roundExact((deltaViews / 1000) * cpm, 6);
      const totalAccruedExact = roundExact(prevUnbilledExact + incrementalCostExact, 6);

      // خصم وتحصيل كل ما يمكن تسويته بدقة (حتى الكسور الصغيرة جداً عبر roundExact بـ 6 خانات عشرية)
      // مع الإبقاء على ما يتجاوز الميزانية المتبقية في unbilledCostUsd لعدم تجاوز الميزانية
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
        settledChargeExact > 0 ? roundExact(prevSpentExact + settledChargeExact, 6) : prevSpentExact;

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
        updatedAt: checkTimestamp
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
        updatedAt: Date.now()
      });

      const chData = freshChannel.data() || {};
      tx.update(channelRef, {
        totalViewsDelivered: Number(chData.totalViewsDelivered || 0) + deltaViews,
        totalEarned: roundExact(
          roundExact(chData.totalEarned || 0, 6) + netPublisherEarningsExact,
          6
        ),
        updatedAt: Date.now()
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
            grossAmountUsd: settledChargeExact,
            commissionPaidUsd: referralCommissionExact,
            netAmountUsd: netPublisherEarningsExact,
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
            grossAmountUsd: referralCommissionExact,
            commissionPaidUsd: 0,
            netAmountUsd: referralCommissionExact,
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
    if (exhaustedCampaignId) {
      await removeCampaignPostsFromChannels(exhaustedCampaignId, "paused");
    }
  }

  return { syncedLogs };
}

async function monitorAllChannelsPermissions() {
  if (!BOT_TOKEN) return;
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
        updatedAt: Date.now()
      });

      const ownerId = ch.ownerId || ch.ownerTelegramId;
      if (!hasAdmin && ch.status !== "permission_lost" && ownerId) {
        await sendSystemNotification(
          ownerId,
          "انقطاع صلاحيات البوت في TG Ads",
          `تم رصد فقدان صلاحية النشر للبوت @${BOT_USERNAME} في القناة "${ch.title}".`,
          "permission_lost"
        );
      }
    } catch {
      await doc.ref.update({
        botHasAdmin: false,
        botIsAdmin: false,
        status: "permission_lost",
        updatedAt: Date.now()
      });
    }
  }
}

async function activateDueScheduledCampaigns() {
  const now = new Date();
  const schedSnap = await collections.campaigns
    .where("status", "==", "scheduled")
    .get();

  for (const campDoc of schedSnap.docs) {
    const camp = campDoc.data();
    const dueTime = camp.scheduledAt || camp.scheduleAt;
    if (dueTime && new Date(dueTime) <= now) {
      await campDoc.ref.update({
        status: "active",
        updatedAt: Date.now()
      });
      const freshDoc = await campDoc.ref.get();
      await dispatchCampaign(freshDoc);
    }
  }
}

async function runFullMonitoringCycle() {
  await monitorAllChannelsPermissions();
  await activateDueScheduledCampaigns();
  return syncViewsAndSettle();
}

// ==================== المزامنة التلقائية الذكية (بديل Vercel Cron المجاني) ====================

const AUTO_SYNC_INTERVAL_MS = 2 * 60 * 1000;
const LIVE_STATS_SYNC_INTERVAL_MS = 60 * 1000;
let inMemoryLastSyncAt = 0;

function isForceSyncRequested(req) {
  const raw = String(req?.query?.forceSync ?? req?.query?.sync ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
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

// ==================== بروكسي آمن لملفات تيليجرام بدون تسريب التوكن ====================

app.get(
  "/api/telegram/file",
  asyncHandler(async (req, res) => {
    const rawPath = String(req.query.path || "").trim();
    if (
      !BOT_TOKEN ||
      !rawPath ||
      rawPath.includes("..") ||
      rawPath.includes("\\") ||
      rawPath.startsWith("http") ||
      rawPath.startsWith("/")
    ) {
      return res.status(400).json({ error: "Invalid file path" });
    }
    const tgFileUrl = `https://api.telegram.org/file/bot${BOT_TOKEN}/${rawPath}`;
    const tgRes = await fetch(tgFileUrl);
    if (!tgRes.ok) {
      return res.status(404).json({ error: "File not found" });
    }
    const extContentType = mimeTypesByExt[path.extname(rawPath).toLowerCase()];
    const headerContentType = tgRes.headers.get("content-type");
    const contentType =
      headerContentType && headerContentType !== "application/octet-stream"
        ? headerContentType
        : extContentType || "application/octet-stream";
    const arrayBuffer = await tgRes.arrayBuffer();
    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", "public, max-age=3600");
    return res.send(Buffer.from(arrayBuffer));
  })
);

// ==================== معالج Webhook وإعداده لبوت TG Ads ====================

app.get(
  "/api/bot/setup-webhook",
  asyncHandler(async (req, res) => {
    const forwardedProto = String(req.headers["x-forwarded-proto"] || "")
      .split(",")[0]
      .trim();
    const protocol = forwardedProto || req.protocol || "https";
    const host = String(req.headers["x-forwarded-host"] || req.get("host") || "").trim();

    if (!host) {
      return res.status(400).json({ error: "Unable to determine host for webhook URL" });
    }

    const webhookUrl = `${protocol}://${host}/api/bot/webhook`;
    const allowedUpdates = [
      "my_chat_member",
      "chat_member",
      "message",
      "inline_query",
      "callback_query"
    ];

    const setResult = await telegramApi("setWebhook", {
      url: webhookUrl,
      allowed_updates: allowedUpdates
    });
    const webhookInfo = await telegramApi("getWebhookInfo");

    return res.status(200).json({
      success: true,
      platform: "TG Ads",
      webhookUrl,
      allowedUpdates,
      setWebhook: setResult,
      webhookInfo
    });
  })
);

const telegramWebhookHandler = asyncHandler(async (req, res) => {
  const update = req.body || {};

  if (update.my_chat_member) {
    await handleBotMyChatMemberUpdate(update.my_chat_member);
  }

  if (update.inline_query && BOT_TOKEN) {
    const iq = update.inline_query;
    const rawQuery = String(iq.query || "").trim();
    const refCode = rawQuery.startsWith("ref_")
      ? normalizeReferralCode(rawQuery)
      : String(iq.from.id);
    const userLang = iq.from.language_code || "ar";

    await telegramApi("answerInlineQuery", {
      inline_query_id: iq.id,
      cache_time: 5,
      is_personal: true,
      results: [
        {
          type: "article",
          id: `invite_${refCode}`,
          title: userLang.startsWith("en")
            ? "Share TG Ads Invite"
            : "مشاركة دعوة TG Ads",
          description: userLang.startsWith("en")
            ? "Send formatted invite with Open button"
            : "إرسال دعوة منسّقة مع زر Open",
          input_message_content: {
            message_text: buildPlatformPromoText(refCode, userLang),
            parse_mode: "HTML",
            disable_web_page_preview: false
          },
          reply_markup: buildOpenButtonMarkup(refCode)
        }
      ]
    });
  }

  if (update.message?.text && BOT_TOKEN) {
    const msg = update.message;
    const text = msg.text.trim();

    if (text.startsWith("/start")) {
      const parts = text.split(/\s+/);
      let referrerId = null;
      if (parts[1] && parts[1].startsWith("ref_")) {
        referrerId = normalizeReferralCode(parts[1]);
      }

      const userId = String(msg.from.id);
      const userRef = collections.users.doc(userId);
      const userSnap = await userRef.get();

      if (!userSnap.exists) {
        let validReferrerId = null;
        if (referrerId && referrerId !== userId) {
          const pubChannelSnap = await collections.channels
            .where("ownerId", "==", referrerId)
            .limit(1)
            .get();
          const refUserSnap = await collections.users.doc(referrerId).get();
          if (!pubChannelSnap.empty || refUserSnap.exists) {
            validReferrerId = referrerId;
          }
        }

        await ensureUserDoc(userId, {
          telegram_user_id: userId,
          telegramId: userId,
          username: msg.from.username || "",
          firstName: msg.from.first_name || "User",
          lastName: msg.from.last_name || "",
          languageCode: msg.from.language_code || "en",
          referredBy: validReferrerId
        });

        if (validReferrerId) {
          await sendSystemNotification(
            validReferrerId,
            "إحالة جديدة عبر رابطك في TG Ads",
            "انضم مستخدم جديد إلى منصة TG Ads عبر رابط الإحالة الخاص بك وستصلك عمولة 10% من أرباحه كناشر عند تحقيق المشاهدات.",
            "referral"
          );
        }
      }
    }
  }

  await triggerPassiveMonitoringIfDue();
  res.status(200).json({ ok: true });
});

app.post("/api/bot/webhook", telegramWebhookHandler);
app.post("/webhook/telegram", telegramWebhookHandler);

// ==================== مسارات الإعدادات والمصادقة والمستخدم ====================

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    service: "TG Ads",
    botUsername: BOT_USERNAME,
    timestamp: new Date().toISOString(),
    config: {
      depositAddress: config.depositAddress,
      depositNetwork: WALLET_CONSTANTS.DEPOSIT_NETWORK,
      withdrawalNetwork: WALLET_CONSTANTS.WITHDRAWAL_NETWORK,
      minDepositUsd: config.minDepositUsd,
      minWithdrawalUsd: config.minWithdrawalUsd,
      withdrawalFeeUsd: config.withdrawalFeeUsd,
      earningsHoldHours: config.earningsHoldHours,
      referralCommissionRate: config.referralCommissionRate
    }
  });
});

app.get("/api/meta", (_req, res) => {
  res.json({
    platformName: "TG Ads",
    botUsername: BOT_USERNAME,
    botLink: `https://t.me/${BOT_USERNAME}`,
    minPrice: CONFIG.MIN_CPM_PRICE,
    maxPrice: CONFIG.MAX_CPM_PRICE,
    priceMin: CONFIG.MIN_CPM_PRICE,
    priceMax: CONFIG.MAX_CPM_PRICE,
    autoApproveSubscribers: CONFIG.AUTO_APPROVE_SUBSCRIBERS,
    autoApproveSubscribersThreshold: CONFIG.AUTO_APPROVE_SUBSCRIBERS,
    openTargetingMinBudget: CONFIG.OPEN_TARGETING_MIN_BUDGET,
    openTargetingThreshold: CONFIG.OPEN_TARGETING_MIN_BUDGET,
    languages: SUPPORTED_LANGUAGES,
    categories: CHANNEL_CATEGORIES
  });
});

app.post(
  "/api/auth/sync",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    await triggerPassiveMonitoringIfDue();
    await upsertTelegramUser(req.tgUser);
    const fullName =
      [req.tgUser.first_name, req.tgUser.last_name].filter(Boolean).join(" ").trim() ||
      req.tgUser.username ||
      "مستخدم";

    await ensureUserDoc(req.uid, {
      telegram_user_id: req.uid,
      name: fullName,
      username: req.tgUser.username || "",
      firstName: req.tgUser.first_name || "",
      referredBy: req.body?.referredBy || req.query?.ref
    });
    await releaseMatureEarningsForUser(req.uid);

    const lang = req.body?.lang || req.tgUser.language_code || "ar";
    const invite = buildReferralInvitePayload(req.uid, lang);
    const ownerFlag = Boolean(req.isAdmin && isUserAdmin(req.uid));

    res.json({
      success: true,
      platformName: "TG Ads",
      role: ownerFlag ? USER_ROLES.ADMIN : USER_ROLES.USER,
      isOwner: ownerFlag,
      isAdmin: ownerFlag,
      ownerOnly: ownerFlag,
      officialChannel: process.env.OFFICIAL_CHANNEL_URL || "https://t.me/ttelega_ads",
      botUsername: BOT_USERNAME,
      referral: invite
    });
  })
);

app.post(
  "/api/users/init",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    await triggerPassiveMonitoringIfDue();
    const fullName =
      req.body?.name ||
      [req.tgUser.first_name, req.tgUser.last_name].filter(Boolean).join(" ").trim() ||
      req.tgUser.username ||
      "مستخدم";

    const user = await ensureUserDoc(req.uid, {
      telegram_user_id: req.uid,
      email: req.body?.email,
      name: fullName,
      username: req.tgUser.username || "",
      firstName: req.tgUser.first_name || "",
      referredBy: req.body?.referredBy || req.body?.startParam
    });
    await releaseMatureEarningsForUser(req.uid);
    const freshSnap = await collections.users.doc(req.uid).get();
    const userData = freshSnap.data() || user;
    const ownerFlag = Boolean(req.isAdmin && isUserAdmin(req.uid));
    const safeUser = {
      ...userData,
      telegram_user_id: req.uid,
      role: ownerFlag ? USER_ROLES.ADMIN : USER_ROLES.USER,
      isAdmin: ownerFlag
    };
    const lang = req.body?.lang || req.tgUser.language_code || "ar";
    const invite = buildReferralInvitePayload(safeUser.referralCode || req.uid, lang);

    return res.json({
      user: safeUser,
      role: safeUser.role,
      isOwner: ownerFlag,
      isAdmin: ownerFlag,
      ownerOnly: ownerFlag,
      referral: invite
    });
  })
);

app.post(
  "/api/user/favorites",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const { channelId } = req.body || {};
    if (!channelId) return res.status(400).json({ error: "channelId required" });

    const userRef = collections.users.doc(req.uid);
    const snap = await userRef.get();
    if (!snap.exists) return res.status(404).json({ error: "User not found" });

    const currentFavs = Array.isArray(snap.data().favoriteChannels)
      ? snap.data().favoriteChannels
      : [];
    const exists = currentFavs.includes(String(channelId));
    const nextFavs = exists
      ? currentFavs.filter((id) => id !== String(channelId))
      : [...currentFavs, String(channelId)];

    await userRef.update({ favoriteChannels: nextFavs, updatedAt: new Date().toISOString() });
    res.json({ favoriteChannels: nextFavs });
  })
);

// ==================== مسارات المحفظة والمدفوعات والإحصائيات الحية ====================

app.get(
  "/api/stats/live",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    await triggerPassiveMonitoringIfDue({
      minIntervalMs: LIVE_STATS_SYNC_INTERVAL_MS,
      force: isForceSyncRequested(req)
    });
    await ensureUserDoc(req.uid);
    await releaseMatureEarningsForUser(req.uid);

    const [userSnap, campaignsSnap, channelsSnap, pubLogsSnap, advLogsSnap] = await Promise.all([
      collections.users.doc(req.uid).get(),
      collections.campaigns.where("advertiserId", "==", req.uid).get(),
      collections.channels.where("ownerId", "==", req.uid).get(),
      collections.postLogs.where("publisherId", "==", req.uid).get(),
      collections.postLogs.where("advertiserId", "==", req.uid).get()
    ]);

    const user = userSnap.data() || createUserRecord(req.uid);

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

    return res.json({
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
    });
  })
);

app.get(
  "/api/wallet/overview",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    await triggerPassiveMonitoringIfDue({ force: isForceSyncRequested(req) });
    await ensureUserDoc(req.uid, {
      referredBy: req.query?.ref || req.query?.referredBy
    });
    await releaseMatureEarningsForUser(req.uid);

    const userSnap = await collections.users.doc(req.uid).get();
    const user = userSnap.data() || createUserRecord(req.uid);

    const [txSnap, depositsSnap, withdrawalsSnap, holdsSnap] = await Promise.all([
      collections.transactions.where("userId", "==", req.uid).get(),
      collections.deposits.where("userId", "==", req.uid).get(),
      collections.withdrawals.where("userId", "==", req.uid).get(),
      collections.earningHolds.where("userId", "==", req.uid).get()
    ]);

    const recentTransactions = sortByCreatedAtDesc(
      txSnap.docs.map((d) => d.data())
    ).slice(0, WALLET_CONSTANTS.RECENT_TRANSACTIONS_LIMIT);

    const deposits = sortByCreatedAtDesc(depositsSnap.docs.map((d) => d.data())).slice(0, 25);
    const withdrawals = sortByCreatedAtDesc(withdrawalsSnap.docs.map((d) => d.data())).slice(
      0,
      25
    );
    const pendingHolds = holdsSnap.docs
      .map((d) => d.data())
      .filter((h) => h && h.released === false)
      .sort((a, b) => toTimeMs(a?.releaseAt) - toTimeMs(b?.releaseAt));

    const lang = req.query?.lang || req.tgUser?.language_code || "ar";
    const referralInvite = buildReferralInvitePayload(user.referralCode || req.uid, lang);

    return res.json({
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
      rules: {
        depositAddress: config.depositAddress,
        depositNetwork: WALLET_CONSTANTS.DEPOSIT_NETWORK,
        withdrawalNetwork: WALLET_CONSTANTS.WITHDRAWAL_NETWORK,
        minDepositUsd: config.minDepositUsd,
        minWithdrawalUsd: config.minWithdrawalUsd,
        withdrawalFeeUsd: config.withdrawalFeeUsd,
        earningsHoldHours: config.earningsHoldHours,
        referralCommissionRate: config.referralCommissionRate
      },
      referral: referralInvite,
      recentTransactions,
      deposits,
      withdrawals,
      pendingHolds
    });
  })
);

app.put(
  "/api/wallet/trc20-address",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const address = (req.body?.trc20WalletAddress || req.body?.address || "").toString().trim();

    if (!isValidTrc20Address(address)) {
      return res.status(400).json({ error: "عنوان محفظة USDT - TRC20 غير صالح" });
    }

    await ensureUserDoc(req.uid);
    const nowIso = new Date().toISOString();
    await collections.users.doc(req.uid).update({
      trc20WalletAddress: address,
      updatedAt: nowIso
    });

    return res.json({
      success: true,
      trc20WalletAddress: address,
      updatedAt: nowIso
    });
  })
);

app.post(
  "/api/wallet/deposits",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const amountUsd = roundMoney(req.body?.amountUsd ?? req.body?.amount);
    const txid = (req.body?.txid || req.body?.txHash || "").toString().trim();

    if (amountUsd < config.minDepositUsd) {
      return res.status(400).json({
        error: `الحد الأدنى للإيداع في TG Ads هو $${config.minDepositUsd.toFixed(2)}`
      });
    }
    if (!isValidTxid(txid)) {
      return res.status(400).json({ error: "رقم المعاملة (TXID) غير صالح" });
    }

    await ensureUserDoc(req.uid);

    const existingTxidSnap = await collections.deposits.where("txid", "==", txid).limit(1).get();
    if (!existingTxidSnap.empty) {
      return res.status(409).json({ error: "رقم المعاملة (TXID) مسجل مسبقاً" });
    }

    const nowIso = new Date().toISOString();
    const depositId = generateId("dep");
    const transactionId = generateId("tx");

    const depositRecord = {
      id: depositId,
      transactionId,
      userId: req.uid,
      amountUsd,
      network: WALLET_CONSTANTS.DEPOSIT_NETWORK,
      depositAddress: config.depositAddress,
      txid,
      status: TRANSACTION_STATUS.PENDING,
      adminNote: "",
      createdAt: nowIso,
      updatedAt: nowIso
    };

    const txRecord = createTransactionRecord({
      id: transactionId,
      userId: req.uid,
      userTelegramId: req.uid,
      walletType: "advertiser",
      type: TRANSACTION_TYPES.DEPOSIT,
      status: TRANSACTION_STATUS.PENDING,
      amountUsd,
      feeUsd: 0,
      netAmountUsd: amountUsd,
      network: WALLET_CONSTANTS.DEPOSIT_NETWORK,
      address: config.depositAddress,
      txid,
      notes: "طلب شحن رصيد عبر USDT - BEP20 بانتظار المراجعة الإدارية",
      createdAt: nowIso,
      updatedAt: nowIso
    });

    await db.runTransaction(async (tx) => {
      tx.set(collections.deposits.doc(depositId), depositRecord);
      tx.set(collections.transactions.doc(transactionId), txRecord);
    });

    await notifyAdmins(
      "طلب إيداع جديد USDT - BEP20 في TG Ads",
      `المستخدم ${req.uid} أرسل طلب إيداع بمبلغ $${amountUsd.toFixed(2)} (TXID: ${txid}).`
    );

    return res.status(201).json({
      success: true,
      deposit: depositRecord,
      transaction: txRecord
    });
  })
);

app.post(
  "/api/wallet/withdrawals",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const amountUsd = roundMoney(req.body?.amountUsd ?? req.body?.amount);
    const requestedAddress = (req.body?.trc20WalletAddress || req.body?.address || "")
      .toString()
      .trim();

    if (amountUsd < config.minWithdrawalUsd) {
      return res.status(400).json({
        error: `الحد الأدنى للسحب في TG Ads هو $${config.minWithdrawalUsd.toFixed(2)}`
      });
    }

    await ensureUserDoc(req.uid);
    await releaseMatureEarningsForUser(req.uid);

    const userRef = collections.users.doc(req.uid);
    const nowIso = new Date().toISOString();
    const withdrawalId = generateId("wd");
    const withdrawalTxId = generateId("tx");
    const feeTxId = generateId("tx");

    try {
      const result = await db.runTransaction(async (tx) => {
        const userSnap = await tx.get(userRef);
        if (!userSnap.exists) {
          throw new Error("المستخدم غير موجود");
        }
        const userData = userSnap.data() || {};
        const targetAddress = requestedAddress || userData.trc20WalletAddress || "";

        if (!isValidTrc20Address(targetAddress)) {
          throw new Error("يرجى إدخال أو حفظ عنوان محفظة USDT - TRC20 صالح قبل السحب");
        }

        const availableEarnings = roundMoney(
          userData.availableEarningsUsd ?? userData.publisherBalance ?? 0
        );
        if (availableEarnings < amountUsd) {
          throw new Error("الرصيد المتاح للسحب من الأرباح المحررة غير كافٍ");
        }

        const feeUsd = roundMoney(config.withdrawalFeeUsd);
        if (amountUsd <= feeUsd) {
          throw new Error(`مبلغ السحب يجب أن يكون أكبر من رسوم السحب ($${feeUsd.toFixed(2)})`);
        }

        const netAmountUsd = roundMoney(amountUsd - feeUsd);
        const nextAvailable = roundMoney(availableEarnings - amountUsd);

        const withdrawalRecord = createWithdrawalRequestRecord({
          id: withdrawalId,
          userId: req.uid,
          amountUsd,
          feeUsd,
          netAmountUsd,
          trc20Address: targetAddress,
          status: "pending",
          step: "submitted",
          stepHistory: [
            {
              step: "submitted",
              label: "تم إرسال طلب السحب وخصم المبلغ من الأرباح المتاحة",
              timestamp: nowIso
            }
          ],
          createdAt: nowIso,
          updatedAt: nowIso
        });

        const withdrawalTx = createTransactionRecord({
          id: withdrawalTxId,
          userId: req.uid,
          userTelegramId: req.uid,
          walletType: "publisher",
          type: TRANSACTION_TYPES.WITHDRAWAL,
          status: TRANSACTION_STATUS.PENDING,
          amountUsd,
          feeUsd,
          netAmountUsd,
          network: WALLET_CONSTANTS.WITHDRAWAL_NETWORK,
          address: targetAddress,
          notes: `طلب سحب صافي $${netAmountUsd.toFixed(2)} عبر USDT - TRC20`,
          createdAt: nowIso,
          updatedAt: nowIso
        });

        const feeTx = createTransactionRecord({
          id: feeTxId,
          userId: req.uid,
          userTelegramId: req.uid,
          walletType: "publisher",
          type: TRANSACTION_TYPES.WITHDRAWAL_FEE,
          status: TRANSACTION_STATUS.COMPLETED,
          amountUsd: feeUsd,
          feeUsd: 0,
          netAmountUsd: feeUsd,
          network: WALLET_CONSTANTS.WITHDRAWAL_NETWORK,
          address: targetAddress,
          notes: `رسوم سحب ($${feeUsd.toFixed(2)}) لطلب السحب ${withdrawalId}`,
          createdAt: nowIso,
          updatedAt: nowIso
        });

        tx.update(userRef, {
          availableEarningsUsd: nextAvailable,
          publisherBalance: nextAvailable,
          trc20WalletAddress: targetAddress,
          updatedAt: nowIso
        });
        tx.set(collections.withdrawals.doc(withdrawalId), withdrawalRecord);
        tx.set(collections.transactions.doc(withdrawalTxId), withdrawalTx);
        tx.set(collections.transactions.doc(feeTxId), feeTx);

        return { withdrawal: withdrawalRecord, transaction: withdrawalTx };
      });

      await notifyAdmins(
        "طلب سحب جديد USDT - TRC20 في TG Ads",
        `المستخدم ${req.uid} طلب سحب $${amountUsd.toFixed(2)} (الصافي $${result.withdrawal.netAmountUsd.toFixed(2)}) إلى ${result.withdrawal.trc20Address}.`
      );

      return res.status(201).json({
        success: true,
        withdrawal: result.withdrawal,
        transaction: result.transaction
      });
    } catch (err) {
      return res.status(400).json({ error: err.message || "تعذر إتمام طلب السحب" });
    }
  })
);

app.post(
  "/api/earnings/credit",
  telegramAuthMiddleware,
  ownerOnlyMiddleware,
  asyncHandler(async (req, res) => {
    const targetUserId = (req.body?.userId || "").toString().trim();
    const grossAmountUsd = roundExact(req.body?.amountUsd, 6);
    const sourceType = (req.body?.sourceType || "ad_earning").toString().trim();
    const sourceId = (req.body?.sourceId || generateId("src")).toString().trim();

    if (!targetUserId) {
      return res.status(400).json({ error: "معرف المستخدم المستحق للربح مطلوب" });
    }
    if (grossAmountUsd <= 0) {
      return res.status(400).json({ error: "قيمة الربح يجب أن تكون أكبر من صفر" });
    }

    await ensureUserDoc(targetUserId);

    const now = new Date();
    const nowIso = now.toISOString();
    const releaseAtIso = new Date(
      now.getTime() + config.earningsHoldHours * 60 * 60 * 1000
    ).toISOString();
    const holdId = generateId("hold");
    const userTxId = generateId("tx");

    try {
      const result = await db.runTransaction(async (tx) => {
        const userRef = collections.users.doc(targetUserId);
        const userSnap = await tx.get(userRef);
        if (!userSnap.exists) {
          throw new Error("المستخدم غير موجود");
        }
        const userData = userSnap.data() || {};

        let referrerId =
          userData.referredBy && userData.referredBy !== targetUserId
            ? userData.referredBy
            : null;
        let referrerSnap = null;
        if (referrerId) {
          referrerSnap = await tx.get(collections.users.doc(referrerId));
          if (!referrerSnap.exists) {
            referrerId = null;
            referrerSnap = null;
          }
        }

        const commissionAmount = referrerId
          ? roundExact(grossAmountUsd * roundExact(config.referralCommissionRate, 6), 6)
          : 0;
        const userNetEarning = roundExact(
          Math.max(0, grossAmountUsd - commissionAmount),
          6
        );

        const holdRecord = createEarningHoldRecord({
          id: holdId,
          userId: targetUserId,
          sourceType,
          sourceId,
          grossAmountUsd,
          commissionPaidUsd: commissionAmount,
          netAmountUsd: userNetEarning,
          released: false,
          earnedAt: nowIso,
          releaseAt: releaseAtIso
        });

        const userTxRecord = createTransactionRecord({
          id: userTxId,
          userId: targetUserId,
          userTelegramId: targetUserId,
          walletType: "publisher",
          type: TRANSACTION_TYPES.EARNING,
          status: TRANSACTION_STATUS.COMPLETED,
          amountUsd: userNetEarning,
          feeUsd: commissionAmount,
          netAmountUsd: userNetEarning,
          notes: `ربح مكتسب (يُتاح للسحب تلقائياً بعد ${config.earningsHoldHours} ساعة)`,
          createdAt: nowIso,
          updatedAt: nowIso
        });

        tx.update(userRef, {
          pendingEarningsUsd: roundExact(
            roundExact(userData.pendingEarningsUsd || 0, 6) + userNetEarning,
            6
          ),
          totalEarnedUsd: roundExact(
            roundExact(userData.totalEarnedUsd || 0, 6) + userNetEarning,
            6
          ),
          updatedAt: nowIso
        });
        tx.set(collections.earningHolds.doc(holdId), holdRecord);
        tx.set(collections.transactions.doc(userTxId), userTxRecord);

        let commissionRecord = null;
        if (referrerId && referrerSnap && commissionAmount > 0) {
          const refData = referrerSnap.data() || {};
          const refHoldId = generateId("hold");
          const refTxId = generateId("tx");

          commissionRecord = createEarningHoldRecord({
            id: refHoldId,
            userId: referrerId,
            sourceType: "referral_commission",
            sourceId: holdId,
            grossAmountUsd: commissionAmount,
            commissionPaidUsd: 0,
            netAmountUsd: commissionAmount,
            released: false,
            earnedAt: nowIso,
            releaseAt: releaseAtIso
          });

          const refTxRecord = createTransactionRecord({
            id: refTxId,
            userId: referrerId,
            userTelegramId: referrerId,
            walletType: "publisher",
            type: TRANSACTION_TYPES.REFERRAL_COMMISSION,
            status: TRANSACTION_STATUS.COMPLETED,
            amountUsd: commissionAmount,
            feeUsd: 0,
            netAmountUsd: commissionAmount,
            fromUserId: targetUserId,
            notes: `عمولة إحالة من أرباح المستخدم ${targetUserId}`,
            createdAt: nowIso,
            updatedAt: nowIso
          });

          tx.update(collections.users.doc(referrerId), {
            pendingEarningsUsd: roundExact(
              roundExact(refData.pendingEarningsUsd || 0, 6) + commissionAmount,
              6
            ),
            totalEarnedUsd: roundExact(
              roundExact(refData.totalEarnedUsd || 0, 6) + commissionAmount,
              6
            ),
            referralEarningsUsd: roundExact(
              roundExact(refData.referralEarningsUsd || 0, 6) + commissionAmount,
              6
            ),
            updatedAt: nowIso
          });
          tx.set(collections.earningHolds.doc(refHoldId), commissionRecord);
          tx.set(collections.transactions.doc(refTxId), refTxRecord);
        }

        return {
          hold: holdRecord,
          transaction: userTxRecord,
          referralCommission: commissionRecord
        };
      });

      await logSecurityEvent("ADMIN_MANUAL_EARNING_CREDIT", {
        adminId: req.uid,
        targetUserId,
        grossAmountUsd,
        holdId,
        ip: req.ip,
        path: req.path
      });

      return res.status(201).json({
        success: true,
        ...result
      });
    } catch (err) {
      return res.status(400).json({ error: err.message || "تعذر إضافة الربح" });
    }
  })
);

// ==================== مسارات القنوات (قنواتي + الاكتشاف التلقائي + السوق المعتمد) ====================

app.get(
  "/api/channels/detected",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const allowedUnconfiguredStatuses = new Set(["awaiting_setup", "discovered"]);
    const excludedRegisteredStatuses = new Set([
      "approved",
      "pending_admin",
      "pending_review",
      "rejected"
    ]);

    const [ownerSnap, awaitingSnap, discoveredSnap] = await Promise.all([
      collections.channels.where("ownerId", "==", req.uid).get(),
      collections.channels.where("status", "==", "awaiting_setup").get(),
      collections.channels.where("status", "==", "discovered").get()
    ]);

    const docMap = new Map();
    for (const d of ownerSnap.docs) {
      docMap.set(d.id, d);
    }
    for (const d of [...awaitingSnap.docs, ...discoveredSnap.docs]) {
      const data = d.data() || {};
      const ownerId = String(data.ownerId || data.ownerTelegramId || "").trim();
      if (!ownerId || ownerId === req.uid) {
        docMap.set(d.id, d);
      }
    }

    const botInfo = BOT_TOKEN ? await telegramApi("getMe").catch(() => null) : null;
    const detected = [];

    for (const [docId, docSnap] of docMap.entries()) {
      const data = docSnap.data() || {};
      const currentStatus = String(data.status || "awaiting_setup").trim();
      const chatId = data.chatId || docId;
      let botHasAdmin = Boolean(data.botHasAdmin ?? data.botIsAdmin);
      let subscribers = Number(data.subscribers || 0);
      let title = data.title || data.username || String(chatId);
      let username = data.username || "";
      let photoUrl = String(data.photoUrl || "");

      if (BOT_TOKEN && botInfo?.id && chatId) {
        try {
          const snapshot = await fetchTelegramChannelSnapshot(chatId, botInfo.id, photoUrl);
          subscribers = snapshot.subscribers;
          title = snapshot.chatInfo.title || title;
          username = snapshot.chatInfo.username || username;
          botHasAdmin = snapshot.botHasAdmin;
          photoUrl = snapshot.photoUrl || photoUrl;

          const effectiveOwnerId =
            String(data.ownerId || data.ownerTelegramId || "").trim() || req.uid;

          const updates = {
            ownerId: effectiveOwnerId,
            ownerTelegramId: effectiveOwnerId,
            title,
            username,
            photoUrl,
            subscribers,
            botHasAdmin,
            botIsAdmin: botHasAdmin,
            updatedAt: Date.now()
          };

          if (
            !botHasAdmin &&
            !allowedUnconfiguredStatuses.has(currentStatus) &&
            currentStatus !== "permission_lost"
          ) {
            updates.status = "permission_lost";
          }

          await docSnap.ref.update(updates);
        } catch {
          if (
            !allowedUnconfiguredStatuses.has(currentStatus) &&
            currentStatus !== "permission_lost"
          ) {
            await docSnap.ref
              .update({
                botHasAdmin: false,
                botIsAdmin: false,
                status: "permission_lost",
                updatedAt: Date.now()
              })
              .catch(() => {});
          }
          botHasAdmin = false;
        }
      }

      if (excludedRegisteredStatuses.has(currentStatus)) {
        continue;
      }

      if (!allowedUnconfiguredStatuses.has(currentStatus)) {
        continue;
      }

      if (botHasAdmin === true) {
        detected.push({
          id: docId,
          chatId,
          username,
          title,
          photoUrl,
          subscribers,
          cpmPrice: data.cpmPrice || CONFIG.MIN_CPM_PRICE,
          language: data.language || "ar",
          category: data.category || "other",
          status: currentStatus,
          botHasAdmin: true,
          botIsAdmin: true
        });
      }
    }

    res.json({ channels: detected });
  })
);

app.get(
  "/api/channels",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    await triggerPassiveMonitoringIfDue({ force: isForceSyncRequested(req) });
    const snap = await collections.channels.where("ownerId", "==", req.uid).get();
    const channels = snap.docs
      .map((d) => {
        const data = d.data();
        return {
          id: d.id,
          chatId: data.chatId || d.id,
          username: data.username || "",
          title: data.title,
          photoUrl: String(data.photoUrl || ""),
          subscribers: data.subscribers || 0,
          cpmPrice: data.cpmPrice || CONFIG.MIN_CPM_PRICE,
          language: data.language || "ar",
          category: data.category || "other",
          status: data.status,
          botHasAdmin: Boolean(data.botHasAdmin ?? data.botIsAdmin),
          promoPostSent: Boolean(data.promoPostSent ?? data.welcomePostSent),
          totalViewsDelivered: data.totalViewsDelivered || 0,
          totalEarned: data.totalEarned || 0,
          createdAt: data.createdAt,
          updatedAt: data.updatedAt
        };
      })
      .sort(
        (a, b) =>
          toTimeMs(b.createdAt || b.updatedAt) - toTimeMs(a.createdAt || a.updatedAt)
      );
    res.json({ channels });
  })
);

app.post(
  "/api/channels",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const { username, chatId, cpmPrice, language, category } = req.body || {};
    const targetIdentifier = String(chatId || username || "").trim();
    if (!targetIdentifier) {
      return res.status(400).json({ error: "Channel username or chatId required" });
    }

    const formattedChatId =
      targetIdentifier.startsWith("@") || /^-?\d+$/.test(targetIdentifier)
        ? targetIdentifier
        : `@${targetIdentifier}`;

    if (BOT_TOKEN) {
      try {
        const chat = await telegramApi("getChat", { chat_id: formattedChatId });
        if (chat.type !== "channel" || !chat.username) {
          return res
            .status(400)
            .json({ error: "يتم قبول القنوات العامة ذات المعرف (@username) فقط" });
        }

        const initialPhotoUrl = await resolveTelegramChatPhotoUrl(chat, "");
        const docId = String(chat.id);
        const docRef = collections.channels.doc(docId);
        const existingSnap = await docRef.get();

        if (!existingSnap.exists) {
          const channelData = createChannelSchema({
            chatId: docId,
            username: chat.username,
            title: chat.title,
            photoUrl: initialPhotoUrl,
            ownerId: req.uid,
            ownerTelegramId: req.uid,
            cpmPrice: cpmPrice ?? CONFIG.MIN_CPM_PRICE,
            language: language || "ar",
            category: category || "other"
          });
          await docRef.set(channelData);
        } else {
          const existingData = existingSnap.data() || {};
          const existingOwner = String(
            existingData.ownerId || existingData.ownerTelegramId || ""
          );
          if (existingOwner && existingOwner !== req.uid && !req.isAdmin) {
            return res.status(403).json({ error: "هذه القناة مسجلة لمستخدم آخر" });
          }
          await docRef.update({
            ownerId: req.uid,
            ownerTelegramId: req.uid,
            photoUrl: initialPhotoUrl || existingData.photoUrl || "",
            ...(cpmPrice !== undefined
              ? {
                  cpmPrice: Math.min(
                    CONFIG.MAX_CPM_PRICE,
                    Math.max(CONFIG.MIN_CPM_PRICE, Number(cpmPrice))
                  )
                }
              : {}),
            ...(language ? { language } : {}),
            ...(category ? { category } : {}),
            updatedAt: Date.now()
          });
        }

        const freshSnap = await docRef.get();
        const syncResult = await syncChannelFromTelegram(docId, freshSnap.data());
        if (!syncResult.valid) {
          return res.status(400).json({ error: "القناة غير مؤهلة أو ليست عامة" });
        }

        if (syncResult.channel.status === "pending_admin") {
          await notifyAdmins(
            "قناة بانتظار المراجعة الإدارية في TG Ads",
            `القناة @${syncResult.channel.username} (${syncResult.channel.subscribers} مشترك) بانتظار قرار الإدارة.`
          );
        }

        return res.json({ success: true, id: docId, channel: syncResult.channel });
      } catch (err) {
        return res.status(400).json({ error: err.message });
      }
    }

    const cleanUsername = formattedChatId.startsWith("@")
      ? formattedChatId
      : `@${formattedChatId}`;
    const docRef = await collections.channels.add({
      ownerId: req.uid,
      ownerTelegramId: req.uid,
      username: cleanUsername,
      title: cleanUsername,
      photoUrl: "",
      subscribers: 0,
      cpmPrice: CONFIG.MIN_CPM_PRICE,
      language: "ar",
      category: "other",
      botHasAdmin: false,
      botIsAdmin: false,
      status: "pending_admin",
      createdAt: Date.now(),
      updatedAt: Date.now()
    });

    res.json({ success: true, id: docRef.id });
  })
);

app.post(
  "/api/channels/configure",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const { channelId, cpmPrice, language, category } = req.body || {};
    const priceNum = Number(cpmPrice);

    if (!channelId) {
      return res.status(400).json({ error: "channelId is required" });
    }
    if (
      Number.isNaN(priceNum) ||
      priceNum < CONFIG.MIN_CPM_PRICE ||
      priceNum > CONFIG.MAX_CPM_PRICE
    ) {
      return res.status(400).json({ error: "السعر يجب أن يكون بين 1$ و 3$" });
    }

    const channelRef = collections.channels.doc(String(channelId));
    const snap = await channelRef.get();
    if (!snap.exists) {
      return res
        .status(404)
        .json({ error: "القناة غير موجودة؛ تأكد أولاً من إضافة البوت كمسؤول في قناة عامة" });
    }

    const data = snap.data();
    const ownerId = String(data.ownerId || data.ownerTelegramId || "");
    if (ownerId && ownerId !== req.uid && !req.isAdmin) {
      return res.status(403).json({ error: "غير مصرح لك بتعديل هذه القناة" });
    }

    let subscribers = data.subscribers || 0;
    let botHasAdmin = Boolean(data.botHasAdmin ?? data.botIsAdmin);
    let title = data.title;
    let username = String(data.username || "").trim().replace(/^@/, "");
    let chatType = "channel";
    let photoUrl = String(data.photoUrl || "");

    if (BOT_TOKEN && data.chatId) {
      try {
        const snapshot = await fetchTelegramChannelSnapshot(data.chatId, null, photoUrl);
        subscribers = snapshot.subscribers;
        title = snapshot.chatInfo.title || title;
        username = String(snapshot.chatInfo.username || "").trim().replace(/^@/, "");
        chatType = snapshot.chatInfo.type || "channel";
        botHasAdmin = snapshot.botHasAdmin;
        photoUrl = snapshot.photoUrl || photoUrl;
      } catch {}
    }

    if (chatType !== "channel" || !username) {
      await channelRef.update({
        ownerId: ownerId || req.uid,
        ownerTelegramId: ownerId || req.uid,
        title,
        username: "",
        photoUrl,
        subscribers,
        botHasAdmin: false,
        botIsAdmin: false,
        status: "rejected",
        rejectionReason: "private_or_non_public_channel",
        updatedAt: Date.now()
      });
      return res.status(400).json({
        error: "يتم قبول القنوات العامة فقط التي تمتلك معرفاً عاماً (@username)"
      });
    }

    if (!botHasAdmin) {
      await channelRef.update({
        ownerId: ownerId || req.uid,
        ownerTelegramId: ownerId || req.uid,
        username,
        photoUrl,
        cpmPrice: priceNum,
        language,
        category,
        subscribers,
        botHasAdmin: false,
        botIsAdmin: false,
        status: "permission_lost",
        updatedAt: Date.now()
      });
      return res.status(400).json({
        error: `يجب إضافة البوت @${BOT_USERNAME} كمسؤول بصلاحية النشر في القناة العامة أولاً`
      });
    }

    const nextStatus =
      subscribers > CONFIG.AUTO_APPROVE_SUBSCRIBERS ? "approved" : "pending_admin";

    await channelRef.update({
      ownerId: ownerId || req.uid,
      ownerTelegramId: ownerId || req.uid,
      title,
      username,
      photoUrl,
      subscribers,
      cpmPrice: priceNum,
      language,
      category,
      botHasAdmin: true,
      botIsAdmin: true,
      status: nextStatus,
      updatedAt: Date.now()
    });

    const updatedData = {
      ...data,
      ownerId: ownerId || req.uid,
      ownerTelegramId: ownerId || req.uid,
      title,
      username,
      photoUrl,
      subscribers,
      cpmPrice: priceNum,
      language,
      category,
      botHasAdmin: true,
      status: nextStatus
    };

    if (nextStatus === "approved") {
      await publishPlatformFreePromo(channelRef, updatedData);
      await sendSystemNotification(
        req.uid,
        "تم قبول القناة تلقائياً في TG Ads",
        `تمت الموافقة التلقائية على قناة "${title}" لأن عدد المشتركين (${subscribers}) أكبر من 1000، وتم نشر إعلان TG Ads المجاني.`,
        "channel_approved"
      );
    } else {
      await sendSystemNotification(
        req.uid,
        "القناة بانتظار مراجعة إدارة TG Ads",
        `تم استلام طلب قناة "${title}" (${subscribers} مشترك) وهي بانتظار موافقة أو رفض الإدارة.`,
        "channel_pending"
      );
      await notifyAdmins(
        "قناة جديدة بانتظار المراجعة الإدارية في TG Ads",
        `القناة @${username || title} (${subscribers} مشترك) بانتظار قرار الإدارة.`
      );
    }

    res.json({ success: true, channel: updatedData });
  })
);

app.patch(
  "/api/channels/:id",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { cpmPrice, language, category } = req.body || {};
    const ref = collections.channels.doc(id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: "Channel not found" });

    const data = snap.data();
    const ownerId = String(data.ownerId || data.ownerTelegramId || "");
    if (!req.isAdmin && ownerId !== req.uid) {
      return res.status(403).json({ error: "غير مصرح لك بتعديل هذه القناة" });
    }

    const updates = { updatedAt: Date.now() };
    if (cpmPrice !== undefined) {
      updates.cpmPrice = Math.min(
        CONFIG.MAX_CPM_PRICE,
        Math.max(CONFIG.MIN_CPM_PRICE, Number(cpmPrice))
      );
    }
    if (language) updates.language = String(language);
    if (category) updates.category = String(category);

    await ref.update(updates);
    const updated = await ref.get();
    return res.json({ channel: { id: updated.id, ...updated.data() } });
  })
);

// مسار جلب القنوات المعتمدة لقسم الترويج في TG Ads مع ضمان وجود photoUrl لكل قناة
app.get(
  "/api/channels/verified",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const search = String(req.query.search || "").trim().toLowerCase();
    const language = String(req.query.language || "");
    const category = String(req.query.category || "");
    const minPrice = Number(req.query.minPrice || CONFIG.MIN_CPM_PRICE);
    const maxPrice = Number(req.query.maxPrice || CONFIG.MAX_CPM_PRICE);

    const snap = await collections.channels
      .where("status", "==", "approved")
      .get();

    const list = snap.docs
      .map((d) => {
        const c = d.data();
        const photoUrl = String(c.photoUrl || "").trim();
        return {
          id: d.id,
          username: c.username || "",
          title: c.title,
          photoUrl,
          subscribers: c.subscribers || 0,
          cpmPrice: c.cpmPrice || CONFIG.MIN_CPM_PRICE,
          language: c.language || "ar",
          category: c.category || "other",
          botHasAdmin: Boolean(c.botHasAdmin ?? c.botIsAdmin)
        };
      })
      .filter((c) => {
        if (!c.botHasAdmin) return false;
        if (search && !c.title.toLowerCase().includes(search)) return false;
        if (language && language !== "all" && language !== "ALL" && c.language !== language)
          return false;
        if (category && category !== "all" && category !== "ALL" && c.category !== category)
          return false;
        if (c.cpmPrice < minPrice || c.cpmPrice > maxPrice) return false;
        return true;
      });

    res.json({ channels: list });
  })
);

// ==================== رفع الوسائط والحملات الترويجية ====================

app.post(
  "/api/media/upload",
  telegramAuthMiddleware,
  uploadMiddleware,
  asyncHandler(async (req, res) => {
    if (!req.file) {
      return res.status(400).json({ error: "لم يتم اختيار ملف صورة أو فيديو" });
    }
    if (!BOT_TOKEN) {
      return res.status(503).json({ error: "BOT_TOKEN غير مضبوط على الخادم" });
    }
    if (!MEDIA_STORAGE_CHAT_ID) {
      return res.status(503).json({
        error: "لم يتم ضبط دردشة تخزين (MEDIA_STORAGE_CHAT_ID أو VIEWS_CHECK_CHAT_ID أو OWNER_ID)"
      });
    }

    const mediaKind = detectMediaKind(req.file.mimetype, req.file.originalname);
    if (!mediaKind) {
      return res.status(400).json({ error: "يُسمح فقط برفع الصور أو مقاطع الفيديو" });
    }
    const isVideo = mediaKind === "video";

    const fileName = `campaigns/${Date.now()}_${resolveDefaultFileName(
      mediaKind,
      req.file.originalname,
      req.file.mimetype
    )}`;
    const uploaded = await saveBufferToStorage(req.file.buffer, fileName, req.file.mimetype);

    return res.json({
      mediaUrl: uploaded.mediaUrl,
      mediaType: isVideo ? "video" : "photo"
    });
  })
);

app.get(
  "/api/campaigns",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    await triggerPassiveMonitoringIfDue({ force: isForceSyncRequested(req) });
    const snap = await collections.campaigns.where("advertiserId", "==", req.uid).get();
    const campaigns = [];

    for (const doc of snap.docs) {
      const logsSnap = await collections.postLogs.where("campaignId", "==", doc.id).get();
      const postLogs = logsSnap.docs.map((l) => ({
        id: l.id,
        channelId: l.data().channelId,
        messageId: normalizeValidMessageId(l.data().messageId),
        countedViews: l.data().countedViews ?? l.data().trackedViews ?? 0,
        settledAmount: l.data().settledAmount ?? 0,
        status: l.data().status || "published",
        publishedAt: l.data().publishedAt
      }));

      const actualPublishedCount = postLogs.filter(
        (l) => String(l.status || "").toLowerCase() === "published"
      ).length;

      const docData = doc.data() || {};
      const storedStats = docData.stats || {};
      if (Number(storedStats.channelsPublished ?? -1) !== actualPublishedCount) {
        await doc.ref.update({
          "stats.channelsPublished": actualPublishedCount
        }).catch(() => {});
      }

      campaigns.push({
        id: doc.id,
        ...docData,
        stats: {
          ...storedStats,
          channelsPublished: actualPublishedCount
        },
        logs: postLogs,
        postLogs
      });
    }

    res.json({ campaigns: sortByCreatedAtDesc(campaigns) });
  })
);

app.post(
  "/api/campaigns",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const payload = req.body || {};
    const isDraft = payload.saveAsDraft === true;
    const title = (payload.title || "").toString().trim();
    const adText = (payload.adText || payload.postText || payload.content || "")
      .toString()
      .trim();
    const budgetUsd = roundMoney(payload.budgetUsd ?? payload.budget ?? 0);

    if (!isDraft && (!title || !adText || budgetUsd <= 0)) {
      return res.status(400).json({ error: "يرجى استكمال بيانات الحملة والميزانية" });
    }

    await ensureUserDoc(req.uid);

    let mediaUrl = String(payload.mediaUrl || "").trim();
    let uploadedMediaType = "";
    if (payload.mediaBase64) {
      if (!BOT_TOKEN) {
        return res.status(503).json({ error: "BOT_TOKEN غير مضبوط على الخادم" });
      }
      if (!MEDIA_STORAGE_CHAT_ID) {
        return res.status(503).json({
          error: "لم يتم ضبط دردشة تخزين (MEDIA_STORAGE_CHAT_ID أو VIEWS_CHECK_CHAT_ID أو OWNER_ID)"
        });
      }
      const rawMime = String(payload.mediaMimeType || "").trim();
      const inferredKind =
        detectMediaKind(rawMime, payload.mediaFileName || payload.mediaType || "") || "photo";
      const base64Data = String(payload.mediaBase64).replace(/^data:.*?;base64,/, "");
      const buffer = Buffer.from(base64Data, "base64");
      const safeFileName = resolveDefaultFileName(
        inferredKind,
        payload.mediaFileName,
        rawMime
      );
      const filePath = `campaigns/${req.uid}/${Date.now()}_${safeFileName}`;
      const uploaded = await saveBufferToStorage(
        buffer,
        filePath,
        rawMime || (inferredKind === "video" ? "video/mp4" : "image/jpeg")
      );
      mediaUrl = uploaded.mediaUrl;
      uploadedMediaType = uploaded.mediaType;
    }

    const rawMimeType = String(payload.mediaMimeType || "").toLowerCase();
    let resolvedMediaType =
      uploadedMediaType || String(payload.mediaType || "").trim().toLowerCase();
    if ((!resolvedMediaType || resolvedMediaType === "none") && (mediaUrl || payload.mediaBase64)) {
      if (rawMimeType.startsWith("video/") || /\.(mp4|mov|webm|mkv)(\?|$)/i.test(mediaUrl)) {
        resolvedMediaType = "video";
      } else if (
        rawMimeType.startsWith("image/") ||
        /\.(jpg|jpeg|png|gif|webp)(\?|$)/i.test(mediaUrl)
      ) {
        resolvedMediaType = "photo";
      } else {
        resolvedMediaType = "photo";
      }
    }
    if (!resolvedMediaType) {
      resolvedMediaType = "none";
    }

    const status = isDraft
      ? "draft"
      : payload.scheduleType === "peak_hours" ||
          payload.scheduleType === "custom_date" ||
          payload.status === "scheduled"
        ? "scheduled"
        : "active";

    const campaignId = generateId("cmp");
    const txId = generateId("tx");
    const nowIso = new Date().toISOString();

    const baseSchema = createCampaignSchema({
      advertiserId: req.uid,
      advertiserTelegramId: req.uid,
      title: title.slice(0, 100),
      adText: adText.slice(0, 1000),
      postText: adText.slice(0, 1000),
      mediaUrl,
      mediaType: resolvedMediaType,
      buttonText: payload.buttonText || "Open",
      buttonUrl: payload.buttonUrl || "",
      budget: budgetUsd,
      targeting: payload.targeting,
      selectedChannelIds: payload.selectedChannelIds,
      targetPriceMin: payload.targetPriceMin,
      targetPriceMax: payload.targetPriceMax,
      targetLanguage: payload.targetLanguage,
      targetCategory: payload.targetCategory,
      openTargeting: payload.openTargeting,
      scheduleType: payload.scheduleType,
      scheduledAt: payload.scheduledAt || payload.scheduleAt,
      status
    });

    const campaignRecord = {
      ...baseSchema,
      id: campaignId,
      content: adText.slice(0, 1000),
      budgetUsd,
      spentUsd: 0,
      remainingBudgetUsd: budgetUsd,
      settled: false,
      settledRefundUsd: 0,
      endedAt: null
    };

    try {
      const created = await db.runTransaction(async (tx) => {
        const campaignRef = collections.campaigns.doc(campaignId);
        let spendTx = null;

        if (!isDraft && budgetUsd > 0) {
          const userRef = collections.users.doc(req.uid);
          const userSnap = await tx.get(userRef);
          if (!userSnap.exists) {
            throw new Error("حساب المعلن غير موجود");
          }
          const userData = userSnap.data() || {};
          const currentBalance = roundMoney(
            userData.balanceUsd ?? userData.advertiserBalance ?? 0
          );

          if (currentBalance < budgetUsd) {
            throw new Error("رصيد المحفظة غير كافٍ لتغطية ميزانية الحملة");
          }

          const nextBalance = roundMoney(currentBalance - budgetUsd);
          spendTx = createTransactionRecord({
            id: txId,
            userId: req.uid,
            userTelegramId: req.uid,
            walletType: "advertiser",
            type: TRANSACTION_TYPES.CAMPAIGN_SPEND,
            status: TRANSACTION_STATUS.COMPLETED,
            amountUsd: budgetUsd,
            feeUsd: 0,
            netAmountUsd: budgetUsd,
            campaignId,
            notes: `حجز ميزانية الحملة الإعلانية: ${campaignRecord.title}`,
            createdAt: nowIso,
            updatedAt: nowIso
          });

          tx.update(userRef, {
            balanceUsd: nextBalance,
            advertiserBalance: nextBalance,
            totalSpentUsd: roundMoney((userData.totalSpentUsd || 0) + budgetUsd),
            updatedAt: nowIso
          });
          tx.set(collections.transactions.doc(txId), spendTx);
        }

        tx.set(campaignRef, campaignRecord);
        return { id: campaignId, campaign: campaignRecord, transaction: spendTx };
      });

      let dispatchSummary = {
        eligibleChannelsCount: 0,
        publishedChannelsCount: 0
      };

      if (status === "active") {
        const campaignSnap = await collections.campaigns.doc(campaignId).get();
        dispatchSummary = await dispatchCampaign(campaignSnap);
      }

      const freshCampaignSnap = await collections.campaigns.doc(campaignId).get();
      const latestCampaign = freshCampaignSnap.exists
        ? { id: freshCampaignSnap.id, ...freshCampaignSnap.data() }
        : created.campaign;

      return res.status(201).json({
        success: true,
        id: created.id,
        campaign: latestCampaign,
        transaction: created.transaction,
        eligibleChannelsCount: dispatchSummary.eligibleChannelsCount,
        publishedChannelsCount: dispatchSummary.publishedChannelsCount,
        dispatchSummary
      });
    } catch (err) {
      return res.status(400).json({ error: err.message || "تعذر إنشاء الحملة" });
    }
  })
);

app.patch(
  "/api/campaigns/:id",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const campaignId = (req.params.id || "").toString().trim();
    const body = req.body || {};

    const campaignRef = collections.campaigns.doc(campaignId);
    const snap = await campaignRef.get();
    if (!snap.exists) {
      return res.status(404).json({ error: "الحملة غير موجودة" });
    }

    const existingCampaign = snap.data() || {};
    const ownerId = String(existingCampaign.advertiserId || existingCampaign.advertiserTelegramId || "");
    if (!req.isAdmin && ownerId !== req.uid) {
      return res.status(403).json({ error: "غير مصرح لك بتعديل هذه الحملة" });
    }

    const allowedStatuses = new Set(["active", "paused", "draft"]);
    let nextStatus = existingCampaign.status || "draft";
    if (body.status !== undefined) {
      const candidateStatus = String(body.status || "").trim();
      if (!allowedStatuses.has(candidateStatus)) {
        return res.status(400).json({ error: "حالة الحملة غير صالحة" });
      }
      nextStatus = candidateStatus;
    }

    if (String(nextStatus).toLowerCase() === "paused") {
      await syncViewsAndSettle();
      await removeCampaignPostsFromChannels(campaignId, "paused");
    }

    const nowIso = new Date().toISOString();
    const hasBudgetUpdate = body.budgetUsd !== undefined || body.budget !== undefined;
    const requestedBudget = hasBudgetUpdate
      ? roundMoney(body.budgetUsd ?? body.budget)
      : null;

    if (hasBudgetUpdate && (!Number.isFinite(requestedBudget) || requestedBudget < 0)) {
      return res.status(400).json({ error: "قيمة الميزانية غير صالحة" });
    }

    const budgetTxId = generateId("tx");

    try {
      await db.runTransaction(async (tx) => {
        const freshSnap = await tx.get(campaignRef);
        if (!freshSnap.exists) {
          throw new Error("الحملة غير موجودة");
        }
        const curr = freshSnap.data() || {};
        const currStatusLower = String(curr.status || "").toLowerCase();
        const nextStatusLower = String(nextStatus).toLowerCase();

        const currBudget = roundMoney(curr.budgetUsd ?? curr.totalBudget ?? curr.budget ?? 0);
        const currSpent = roundMoney(curr.spentUsd ?? curr.spentBudget ?? curr.spentAmount ?? 0);
        const currRemaining = roundMoney(
          curr.remainingBudgetUsd ?? curr.remainingBudget ?? Math.max(0, currBudget - currSpent)
        );

        let nextBudget = currBudget;
        let nextRemaining = currRemaining;

        const targetOwnerId = String(curr.advertiserId || curr.advertiserTelegramId || req.uid);
        const userRef = collections.users.doc(targetOwnerId);
        const userSnap = await tx.get(userRef);

        if (hasBudgetUpdate && requestedBudget !== currBudget) {
          const diff = roundMoney(requestedBudget - currBudget);

          if (diff > 0) {
            if (nextStatusLower !== "draft") {
              if (!userSnap.exists) {
                throw new Error("حساب المعلن غير موجود");
              }
              const userData = userSnap.data() || {};
              const currentBalance = roundMoney(
                userData.balanceUsd ?? userData.advertiserBalance ?? 0
              );
              if (currentBalance < diff) {
                throw new Error("رصيد المحفظة غير كافٍ لتغطية الزيادة في ميزانية الحملة");
              }
              const nextBalance = roundMoney(currentBalance - diff);
              tx.update(userRef, {
                balanceUsd: nextBalance,
                advertiserBalance: nextBalance,
                totalSpentUsd: roundMoney((userData.totalSpentUsd || 0) + diff),
                updatedAt: nowIso
              });
              tx.set(
                collections.transactions.doc(budgetTxId),
                createTransactionRecord({
                  id: budgetTxId,
                  userId: targetOwnerId,
                  userTelegramId: targetOwnerId,
                  walletType: "advertiser",
                  type: TRANSACTION_TYPES.CAMPAIGN_SPEND,
                  status: TRANSACTION_STATUS.COMPLETED,
                  amountUsd: diff,
                  feeUsd: 0,
                  netAmountUsd: diff,
                  campaignId,
                  notes: `زيادة ميزانية الحملة الإعلانية: ${curr.title || campaignId}`,
                  createdAt: nowIso,
                  updatedAt: nowIso
                })
              );
            }
            nextBudget = requestedBudget;
            nextRemaining = roundMoney(currRemaining + diff);
          } else if (diff < 0) {
            const reduction = roundMoney(Math.abs(diff));
            const maxReducible = Math.min(reduction, currRemaining);
            nextBudget = roundMoney(Math.max(currSpent, currBudget - maxReducible));
            nextRemaining = roundMoney(Math.max(0, currRemaining - maxReducible));

            if (
              maxReducible > 0 &&
              (currStatusLower === "draft" || currStatusLower === "paused") &&
              userSnap.exists
            ) {
              const userData = userSnap.data() || {};
              const currentBalance = roundMoney(
                userData.balanceUsd ?? userData.advertiserBalance ?? 0
              );
              const nextBalance = roundMoney(currentBalance + maxReducible);
              tx.update(userRef, {
                balanceUsd: nextBalance,
                advertiserBalance: nextBalance,
                totalSpentUsd: roundMoney(
                  Math.max(0, (userData.totalSpentUsd || 0) - maxReducible)
                ),
                updatedAt: nowIso
              });
              tx.set(
                collections.transactions.doc(budgetTxId),
                createTransactionRecord({
                  id: budgetTxId,
                  userId: targetOwnerId,
                  userTelegramId: targetOwnerId,
                  walletType: "advertiser",
                  type: TRANSACTION_TYPES.CAMPAIGN_REFUND,
                  status: TRANSACTION_STATUS.COMPLETED,
                  amountUsd: maxReducible,
                  feeUsd: 0,
                  netAmountUsd: maxReducible,
                  campaignId,
                  notes: `استرداد فرق تقليل ميزانية الحملة: ${curr.title || campaignId}`,
                  createdAt: nowIso,
                  updatedAt: nowIso
                })
              );
            }
          }
        }

        const updates = {
          status: nextStatus,
          budgetUsd: nextBudget,
          totalBudget: nextBudget,
          budget: nextBudget,
          remainingBudgetUsd: nextRemaining,
          remainingBudget: nextRemaining,
          updatedAt: Date.now()
        };

        if (body.title !== undefined) {
          updates.title = String(body.title || "").trim().slice(0, 100);
        }

        const rawText = body.adText ?? body.postText ?? body.content;
        if (rawText !== undefined) {
          const cleanText = String(rawText || "").trim().slice(0, 1000);
          updates.adText = cleanText;
          updates.postText = cleanText;
          updates.content = cleanText;
        }

        if (body.mediaUrl !== undefined) {
          updates.mediaUrl = String(body.mediaUrl || "").trim();
        }
        if (body.mediaType !== undefined) {
          updates.mediaType = String(body.mediaType || "none").trim().toLowerCase() || "none";
        }
        if (body.buttonText !== undefined) {
          updates.buttonText = String(body.buttonText || "").trim();
        }
        if (body.buttonUrl !== undefined) {
          updates.buttonUrl = String(body.buttonUrl || "").trim();
        }

        if (body.targeting !== undefined && body.targeting && typeof body.targeting === "object") {
          const prevTargeting = curr.targeting || {};
          const mergedTargeting = {
            ...prevTargeting,
            ...body.targeting
          };
          if (Array.isArray(body.targeting.specificChannelIds)) {
            mergedTargeting.specificChannelIds = body.targeting.specificChannelIds;
            updates.selectedChannelIds = body.targeting.specificChannelIds;
          }
          if (Array.isArray(body.targeting.languages)) {
            mergedTargeting.languages = body.targeting.languages;
          }
          if (Array.isArray(body.targeting.categories)) {
            mergedTargeting.categories = body.targeting.categories;
          }
          if (body.targeting.minPrice !== undefined) {
            mergedTargeting.minPrice = Number(body.targeting.minPrice);
            updates.targetPriceMin = Number(body.targeting.minPrice);
          }
          if (body.targeting.maxPrice !== undefined) {
            mergedTargeting.maxPrice = Number(body.targeting.maxPrice);
            updates.targetPriceMax = Number(body.targeting.maxPrice);
          }
          if (body.targeting.openTargeting !== undefined) {
            mergedTargeting.openTargeting = Boolean(body.targeting.openTargeting);
            updates.openTargeting = Boolean(body.targeting.openTargeting);
          }
          updates.targeting = mergedTargeting;
        }

        if (body.scheduleType !== undefined) {
          updates.scheduleType = String(body.scheduleType || "immediate").trim();
        }
        if (body.scheduledAt !== undefined) {
          updates.scheduledAt = body.scheduledAt || null;
        }

        tx.update(campaignRef, updates);
      });

      const updatedSnap = await campaignRef.get();
      let dispatchSummary = {
        eligibleChannelsCount: 0,
        publishedChannelsCount: 0
      };

      if (String(nextStatus).toLowerCase() === "active") {
        dispatchSummary = await dispatchCampaign(updatedSnap);
      }

      const finalSnap = await campaignRef.get();
      const publishedCount = await syncCampaignPublishedStats(campaignId);
      const finalData = finalSnap.data() || {};

      return res.json({
        success: true,
        id: campaignId,
        campaign: {
          id: campaignId,
          ...finalData,
          stats: {
            ...(finalData.stats || {}),
            channelsPublished: publishedCount
          }
        },
        eligibleChannelsCount: dispatchSummary.eligibleChannelsCount,
        publishedChannelsCount: dispatchSummary.publishedChannelsCount,
        dispatchSummary
      });
    } catch (err) {
      return res.status(400).json({ error: err.message || "تعذر تعديل الحملة" });
    }
  })
);

app.post(
  "/api/campaigns/:id/resume",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const campaignId = (req.params.id || "").toString().trim();
    const addBudget = roundMoney(req.body?.addBudget || 0);

    const campaignRef = collections.campaigns.doc(campaignId);
    const campaignSnap = await campaignRef.get();
    if (!campaignSnap.exists) return res.status(404).json({ error: "الحملة غير موجودة" });

    const campaign = campaignSnap.data();
    if (String(campaign.advertiserId) !== req.uid && !req.isAdmin) {
      return res.status(403).json({ error: "غير مصرح لك باستئناف هذه الحملة" });
    }

    const nowIso = new Date().toISOString();
    const txId = generateId("tx");
    try {
      if (addBudget > 0) {
        await db.runTransaction(async (tx) => {
          const userRef = collections.users.doc(req.uid);
          const userSnap = await tx.get(userRef);
          const userData = userSnap.data() || {};
          const currentBal = roundMoney(
            userData.balanceUsd ?? userData.advertiserBalance ?? 0
          );
          if (currentBal < addBudget) {
            throw new Error("رصيد المحفظة غير كافٍ لشحن ميزانية الحملة");
          }
          const nextBal = roundMoney(currentBal - addBudget);
          const campaignTitle = campaign.title || campaignId;

          const spendTx = createTransactionRecord({
            id: txId,
            userId: req.uid,
            userTelegramId: req.uid,
            walletType: "advertiser",
            type: TRANSACTION_TYPES.CAMPAIGN_SPEND,
            status: TRANSACTION_STATUS.COMPLETED,
            amountUsd: addBudget,
            feeUsd: 0,
            netAmountUsd: addBudget,
            campaignId,
            notes: `إضافة ميزانية للحملة الإعلانية عند الاستئناف: ${campaignTitle}`,
            createdAt: nowIso,
            updatedAt: nowIso
          });

          tx.update(userRef, {
            balanceUsd: nextBal,
            advertiserBalance: nextBal,
            totalSpentUsd: roundMoney((userData.totalSpentUsd || 0) + addBudget),
            updatedAt: nowIso
          });
          tx.set(collections.transactions.doc(txId), spendTx);
          tx.update(campaignRef, {
            budgetUsd: roundMoney(Number(campaign.budgetUsd || 0) + addBudget),
            totalBudget: roundMoney(Number(campaign.totalBudget || 0) + addBudget),
            budget: roundMoney(Number(campaign.budget || 0) + addBudget),
            remainingBudgetUsd: roundMoney(Number(campaign.remainingBudgetUsd || 0) + addBudget),
            remainingBudget: roundMoney(Number(campaign.remainingBudget || 0) + addBudget),
            status: "active",
            updatedAt: Date.now()
          });
        });
      } else {
        await campaignRef.update({ status: "active", updatedAt: Date.now() });
      }

      const refreshedSnap = await campaignRef.get();
      const dispatchSummary = await dispatchCampaign(refreshedSnap);

      const updatedSnap = await campaignRef.get();
      const publishedCount = await syncCampaignPublishedStats(campaignId);
      const updatedData = updatedSnap.data() || {};
      res.json({
        success: true,
        id: campaignId,
        campaign: {
          id: campaignId,
          ...updatedData,
          stats: {
            ...(updatedData.stats || {}),
            channelsPublished: publishedCount
          }
        },
        eligibleChannelsCount: dispatchSummary.eligibleChannelsCount,
        publishedChannelsCount: dispatchSummary.publishedChannelsCount,
        dispatchSummary
      });
    } catch (err) {
      res.status(400).json({ error: err.message || "تعذر استئناف الحملة" });
    }
  })
);

app.post(
  "/api/campaigns/:campaignId/settle",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const campaignId = (req.params.campaignId || "").toString().trim();
    const providedSpentUsd =
      req.body?.spentUsd !== undefined ? roundMoney(req.body.spentUsd) : null;

    if (!campaignId) {
      return res.status(400).json({ error: "معرف الحملة مطلوب" });
    }

    const preCheckRef = collections.campaigns.doc(campaignId);
    const preCheckSnap = await preCheckRef.get();
    if (!preCheckSnap.exists) {
      return res.status(404).json({ error: "الحملة غير موجودة" });
    }
    const preCheckData = preCheckSnap.data() || {};
    if (!req.isAdmin && preCheckData.advertiserId !== req.uid) {
      return res.status(403).json({ error: "غير مصرح لك بتسوية هذه الحملة" });
    }
    if (preCheckData.settled) {
      return res.status(400).json({ error: "تمت تسوية هذه الحملة مسبقاً" });
    }

    await syncViewsAndSettle();
    await removeCampaignPostsFromChannels(campaignId, "ended");

    const nowIso = new Date().toISOString();
    const refundTxId = generateId("tx");

    try {
      const settlementResult = await db.runTransaction(async (tx) => {
        const campaignRef = collections.campaigns.doc(campaignId);
        const campaignSnap = await tx.get(campaignRef);
        if (!campaignSnap.exists) {
          throw new Error("الحملة غير موجودة");
        }

        const campaignData = campaignSnap.data() || {};
        if (!req.isAdmin && campaignData.advertiserId !== req.uid) {
          throw new Error("غير مصرح لك بتسوية هذه الحملة");
        }
        if (campaignData.settled) {
          throw new Error("تمت تسوية هذه الحملة مسبقاً");
        }

        const budgetUsd = roundMoney(
          campaignData.budgetUsd ?? campaignData.totalBudget ?? campaignData.budget ?? 0
        );
        const spentUsd =
          providedSpentUsd !== null
            ? Math.min(budgetUsd, Math.max(0, providedSpentUsd))
            : roundMoney(
                campaignData.spentUsd ??
                  campaignData.spentBudget ??
                  campaignData.spentAmount ??
                  0
              );

        const refundAmount = roundMoney(Math.max(0, budgetUsd - spentUsd));
        const advertiserRef = collections.users.doc(campaignData.advertiserId);
        const advertiserSnap = await tx.get(advertiserRef);

        if (!advertiserSnap.exists) {
          throw new Error("حساب المعلن غير موجود");
        }

        const advertiserData = advertiserSnap.data() || {};
        const currentBal = roundMoney(
          advertiserData.balanceUsd ?? advertiserData.advertiserBalance ?? 0
        );
        const nextBalance = roundMoney(currentBal + refundAmount);
        const nextTotalSpent = roundMoney(
          Math.max(0, (advertiserData.totalSpentUsd || 0) - refundAmount)
        );

        tx.update(campaignRef, {
          spentUsd,
          spentAmount: spentUsd,
          remainingBudgetUsd: 0,
          remainingBudget: 0,
          status: "ended",
          settled: true,
          settledRefundUsd: refundAmount,
          endedAt: nowIso,
          updatedAt: nowIso
        });

        tx.update(advertiserRef, {
          balanceUsd: nextBalance,
          advertiserBalance: nextBalance,
          totalSpentUsd: nextTotalSpent,
          updatedAt: nowIso
        });

        let refundTx = null;
        if (refundAmount > 0) {
          refundTx = createTransactionRecord({
            id: refundTxId,
            userId: campaignData.advertiserId,
            userTelegramId: campaignData.advertiserId,
            walletType: "advertiser",
            type: TRANSACTION_TYPES.CAMPAIGN_REFUND,
            status: TRANSACTION_STATUS.COMPLETED,
            amountUsd: refundAmount,
            feeUsd: 0,
            netAmountUsd: refundAmount,
            campaignId,
            notes: `إعادة الميزانية المتبقية تلقائياً بعد انتهاء الحملة: ${campaignData.title || campaignId}`,
            createdAt: nowIso,
            updatedAt: nowIso
          });
          tx.set(collections.transactions.doc(refundTxId), refundTx);
        }

        return {
          campaign: {
            ...campaignData,
            spentUsd,
            remainingBudgetUsd: 0,
            status: "ended",
            settled: true,
            settledRefundUsd: refundAmount,
            endedAt: nowIso,
            updatedAt: nowIso
          },
          refundAmountUsd: refundAmount,
          refundTransaction: refundTx
        };
      });

      return res.json({
        success: true,
        ...settlementResult
      });
    } catch (err) {
      return res.status(400).json({ error: err.message || "تعذر تسوية ميزانية الحملة" });
    }
  })
);

app.delete(
  "/api/campaigns/:id",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const campaignId = (req.params.id || "").toString().trim();
    if (!campaignId) {
      return res.status(400).json({ error: "معرف الحملة مطلوب" });
    }

    const campaignRef = collections.campaigns.doc(campaignId);
    const snap = await campaignRef.get();
    if (!snap.exists) {
      return res.status(404).json({ error: "الحملة غير موجودة" });
    }

    const campaign = snap.data() || {};
    const ownerId = String(campaign.advertiserId || campaign.advertiserTelegramId || "");
    if (!req.isAdmin && ownerId !== req.uid) {
      return res.status(403).json({ error: "غير مصرح لك بحذف هذه الحملة" });
    }

    const statusLower = String(campaign.status || "").toLowerCase();
    const isPublishedOrPaused =
      statusLower === "active" ||
      statusLower === "published" ||
      statusLower === "paused" ||
      statusLower === "scheduled";

    if (isPublishedOrPaused) {
      await syncViewsAndSettle().catch(() => {});
      await removeCampaignPostsFromChannels(campaignId, "deleted", true);
    } else {
      await removeCampaignPostsFromChannels(campaignId, "deleted", true);
    }

    const nowIso = new Date().toISOString();
    const refundTxId = generateId("tx");

    try {
      const deleteResult = await db.runTransaction(async (tx) => {
        const freshSnap = await tx.get(campaignRef);
        if (!freshSnap.exists) {
          throw new Error("الحملة غير موجودة");
        }
        const freshCampaign = freshSnap.data() || {};
        const freshStatusLower = String(freshCampaign.status || "").toLowerCase();
        const freshIsDraft = freshStatusLower === "draft";
        const remainingBudgetUsd = roundMoney(
          freshCampaign.remainingBudgetUsd ?? freshCampaign.remainingBudget ?? 0
        );
        const notSettled = !freshCampaign.settled;

        let refundedAmountUsd = 0;
        let refundTransaction = null;

        if (!freshIsDraft && notSettled && remainingBudgetUsd > 0) {
          const targetOwnerId = String(
            freshCampaign.advertiserId || freshCampaign.advertiserTelegramId || req.uid
          );
          const userRef = collections.users.doc(targetOwnerId);
          const userSnap = await tx.get(userRef);

          if (userSnap.exists) {
            const userData = userSnap.data() || {};
            const currentBal = roundMoney(
              userData.balanceUsd ?? userData.advertiserBalance ?? 0
            );
            const nextBal = roundMoney(currentBal + remainingBudgetUsd);
            const nextTotalSpent = roundMoney(
              Math.max(0, (userData.totalSpentUsd || 0) - remainingBudgetUsd)
            );

            tx.update(userRef, {
              balanceUsd: nextBal,
              advertiserBalance: nextBal,
              totalSpentUsd: nextTotalSpent,
              updatedAt: nowIso
            });

            refundedAmountUsd = remainingBudgetUsd;
            refundTransaction = createTransactionRecord({
              id: refundTxId,
              userId: targetOwnerId,
              userTelegramId: targetOwnerId,
              walletType: "advertiser",
              type: TRANSACTION_TYPES.CAMPAIGN_REFUND,
              status: TRANSACTION_STATUS.COMPLETED,
              amountUsd: refundedAmountUsd,
              feeUsd: 0,
              netAmountUsd: refundedAmountUsd,
              campaignId,
              notes: `إعادة الميزانية المتبقية عند حذف الحملة: ${freshCampaign.title || campaignId}`,
              createdAt: nowIso,
              updatedAt: nowIso
            });

            tx.set(collections.transactions.doc(refundTxId), refundTransaction);
          }
        }

        tx.delete(campaignRef);
        return {
          refundedAmountUsd,
          refundTransaction
        };
      });

      return res.json({
        success: true,
        id: campaignId,
        deleted: true,
        ...deleteResult
      });
    } catch (err) {
      return res.status(400).json({ error: err.message || "تعذر حذف الحملة" });
    }
  })
);

// ==================== الإحالات والسجلات والإشعارات والدعم ====================

app.get(
  "/api/referrals/invite",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    await ensureUserDoc(req.uid);
    const userSnap = await collections.users.doc(req.uid).get();
    const userData = userSnap.data() || createUserRecord(req.uid);
    const refCode = userData.referralCode || req.uid;
    const lang = req.query?.lang || req.tgUser?.language_code || "ar";

    return res.json({
      success: true,
      ...buildReferralInvitePayload(refCode, lang)
    });
  })
);

app.get(
  "/api/referrals",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    await ensureUserDoc(req.uid);
    const userSnap = await collections.users.doc(req.uid).get();
    const userData = userSnap.data() || createUserRecord(req.uid);

    const [referredSnap, userTxSnap] = await Promise.all([
      collections.users.where("referredBy", "==", req.uid).get(),
      collections.transactions.where("userId", "==", req.uid).get()
    ]);

    const referredUsers = referredSnap.docs.map((d) => {
      const u = d.data() || {};
      return {
        uid: u.uid,
        name: u.name,
        totalEarnedUsd: roundMoney(u.totalEarnedUsd || 0),
        createdAt: u.createdAt
      };
    });

    const commissionTransactions = sortByCreatedAtDesc(
      userTxSnap.docs
        .map((d) => d.data())
        .filter((tx) => tx && tx.type === TRANSACTION_TYPES.REFERRAL_COMMISSION)
    ).slice(0, 25);

    const refCode = userData.referralCode || req.uid;
    const lang = req.query?.lang || req.tgUser?.language_code || "ar";
    const invitePayload = buildReferralInvitePayload(refCode, lang);

    return res.json({
      ...invitePayload,
      buttonText: "Open",
      commissionRate: config.referralCommissionRate,
      referralEarningsUsd: roundMoney(userData.referralEarningsUsd || 0),
      referredCount: referredUsers.length,
      referredUsers,
      commissionTransactions
    });
  })
);

app.get(
  "/api/logs/publications",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    await triggerPassiveMonitoringIfDue();
    const snap = await collections.postLogs.orderBy("publishedAt", "desc").limit(50).get();
    const logs = snap.docs
      .map((d) => d.data())
      .filter((l) => l.advertiserId === req.uid || l.publisherId === req.uid);
    res.json({ logs });
  })
);

app.get(
  "/api/notifications",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const snap = await collections.notifications.where("userId", "==", req.uid).get();
    let notifications = snap.docs.map((d) => d.data());

    if (req.isAdmin) {
      const adminSnap = await collections.notifications
        .where("targetTelegramId", "==", "ADMIN")
        .get();
      notifications = [...notifications, ...adminSnap.docs.map((d) => d.data())];
    }

    notifications.sort((a, b) => toTimeMs(b.createdAt) - toTimeMs(a.createdAt));
    res.json({ notifications });
  })
);

app.get(
  "/api/support",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const snap = await collections.tickets.where("userId", "==", req.uid).get();
    const tickets = sortByCreatedAtDesc(
      snap.docs.map((d) => createSupportTicketSchema({ id: d.id, ...d.data() }))
    );
    return res.json({ tickets });
  })
);

app.post(
  "/api/support",
  telegramAuthMiddleware,
  asyncHandler(async (req, res) => {
    const rawMessage = req.body?.message;
    if (!rawMessage || !String(rawMessage).trim()) {
      return res.status(400).json({ error: "Message is required" });
    }

    const nowIso = new Date().toISOString();
    const ticketRef = collections.tickets.doc();
    const fullName =
      [req.tgUser?.first_name, req.tgUser?.last_name].filter(Boolean).join(" ").trim() ||
      req.userRecord?.name ||
      req.tgUser?.username ||
      req.uid;

    const ticket = createSupportTicketSchema({
      id: ticketRef.id,
      userId: req.uid,
      username: req.tgUser?.username || req.userRecord?.username || "",
      name: fullName,
      message: String(rawMessage).trim().slice(0, 2000),
      status: SUPPORT_TICKET_STATUS.OPEN,
      adminReply: "",
      replies: [],
      createdAt: nowIso,
      updatedAt: nowIso
    });

    await ticketRef.set(ticket);

    const displayUser = ticket.username ? `@${ticket.username} (${req.uid})` : req.uid;
    await notifyAdmins(
      "رسالة دعم جديدة في TG Ads",
      `المستخدم ${displayUser} (${ticket.name}) أرسل رسالة دعم:\n"${ticket.message}"`
    );

    return res.status(201).json({
      success: true,
      id: ticket.id,
      ticket
    });
  })
);

// ==================== لوحة الإدارة الحصرية للمالك في TG Ads ====================

app.get(
  "/api/admin/support",
  telegramAuthMiddleware,
  ownerOnlyMiddleware,
  asyncHandler(async (_req, res) => {
    const snap = await collections.tickets.get();
    const tickets = sortByCreatedAtDesc(
      snap.docs.map((d) => createSupportTicketSchema({ id: d.id, ...d.data() }))
    );
    return res.json({ tickets });
  })
);

app.post(
  "/api/admin/support/:ticketId/reply",
  telegramAuthMiddleware,
  ownerOnlyMiddleware,
  asyncHandler(async (req, res) => {
    const ticketId = String(req.params.ticketId || "").trim();
    const replyText = String(req.body?.reply ?? req.body?.message ?? "").trim().slice(0, 2000);

    if (!ticketId) {
      return res.status(400).json({ error: "ticketId is required" });
    }
    if (!replyText) {
      return res.status(400).json({ error: "Reply message is required" });
    }

    const ticketRef = collections.tickets.doc(ticketId);
    const snap = await ticketRef.get();
    if (!snap.exists) {
      return res.status(404).json({ error: "Support ticket not found" });
    }

    const existing = createSupportTicketSchema({ id: snap.id, ...snap.data() });
    const nowIso = new Date().toISOString();
    const adminName =
      [req.tgUser?.first_name, req.tgUser?.last_name].filter(Boolean).join(" ").trim() ||
      req.tgUser?.username ||
      "إدارة TG Ads";

    const newReply = {
      id: generateId("rep"),
      sender: "admin",
      senderId: req.uid,
      senderName: adminName,
      message: replyText,
      createdAt: nowIso
    };

    const updatedTicket = createSupportTicketSchema({
      ...existing,
      id: ticketId,
      status: SUPPORT_TICKET_STATUS.REPLIED,
      adminReply: replyText,
      replies: [...existing.replies, newReply],
      createdAt: existing.createdAt,
      updatedAt: nowIso
    });

    await ticketRef.update({
      status: updatedTicket.status,
      adminReply: updatedTicket.adminReply,
      replies: updatedTicket.replies,
      updatedAt: updatedTicket.updatedAt
    });

    await logSecurityEvent("ADMIN_SUPPORT_TICKET_REPLIED", {
      adminId: req.uid,
      ticketId,
      targetUserId: updatedTicket.userId,
      ip: req.ip,
      path: req.path
    });

    if (updatedTicket.userId) {
      await sendSystemNotification(
        updatedTicket.userId,
        "رد فريق دعم TG Ads",
        `تم الرد على رسالتك:\n"${replyText}"`,
        "support_reply"
      );
    }

    return res.json({
      success: true,
      ticket: updatedTicket
    });
  })
);

app.get(
  "/api/admin/stats",
  telegramAuthMiddleware,
  ownerOnlyMiddleware,
  asyncHandler(async (_req, res) => {
    await triggerPassiveMonitoringIfDue({ includeChannelPermissions: true });
    const [usersSnap, channelsSnap, campaignsCountSnap, allCampaignsSnap] = await Promise.all([
      collections.users.count().get(),
      collections.channels.count().get(),
      collections.campaigns.count().get(),
      collections.campaigns.get()
    ]);

    const totalVolume = roundMoney(
      allCampaignsSnap.docs.reduce((sum, docSnap) => {
        const c = docSnap.data() || {};
        const statusLower = String(c.status || "").toLowerCase();
        if (statusLower === "draft") return sum;
        const campaignValue = Number(
          c.spentUsd ??
            c.spentBudget ??
            c.spentAmount ??
            c.budgetUsd ??
            c.totalBudget ??
            c.budget ??
            0
        );
        return sum + (Number.isFinite(campaignValue) && campaignValue > 0 ? campaignValue : 0);
      }, 0)
    );

    res.json({
      totalUsers: usersSnap.data().count,
      totalChannels: channelsSnap.data().count,
      activeCampaigns: campaignsCountSnap.data().count,
      totalVolume
    });
  })
);

app.post(
  "/api/admin/sync",
  telegramAuthMiddleware,
  ownerOnlyMiddleware,
  asyncHandler(async (req, res) => {
    inMemoryLastSyncAt = Date.now();
    await collections.systemState
      .doc("monitoring_lock")
      .set({ lastRunAt: inMemoryLastSyncAt }, { merge: true });
    const result = await runFullMonitoringCycle();

    await logSecurityEvent("ADMIN_MANUAL_SYNC", {
      adminId: req.uid,
      syncedLogs: result.syncedLogs,
      ip: req.ip,
      path: req.path
    });

    res.json({
      success: true,
      syncedLogs: result.syncedLogs,
      timestamp: Date.now()
    });
  })
);

app.get(
  "/api/admin/channels/pending",
  telegramAuthMiddleware,
  ownerOnlyMiddleware,
  asyncHandler(async (_req, res) => {
    const [pendingAdminSnap, pendingReviewSnap] = await Promise.all([
      collections.channels.where("status", "==", "pending_admin").get(),
      collections.channels.where("status", "==", "pending_review").get()
    ]);

    const seen = new Set();
    const channels = [];
    for (const d of [...pendingAdminSnap.docs, ...pendingReviewSnap.docs]) {
      if (!seen.has(d.id)) {
        seen.add(d.id);
        channels.push({ id: d.id, ...d.data() });
      }
    }

    res.json({ channels });
  })
);

app.post(
  "/api/admin/channels/:id/decision",
  telegramAuthMiddleware,
  ownerOnlyMiddleware,
  asyncHandler(async (req, res) => {
    const decision = req.body?.decision === "approve" ? "approved" : "rejected";
    const channelRef = collections.channels.doc(req.params.id);
    const snap = await channelRef.get();
    if (!snap.exists) return res.status(404).json({ error: "القناة غير موجودة" });

    await channelRef.update({ status: decision, updatedAt: Date.now() });
    const data = snap.data();
    const ownerId = data.ownerId || data.ownerTelegramId;

    await logSecurityEvent("ADMIN_CHANNEL_DECISION", {
      adminId: req.uid,
      channelId: req.params.id,
      ownerId,
      decision,
      ip: req.ip,
      path: req.path
    });

    if (decision === "approved") {
      await publishPlatformFreePromo(channelRef, {
        ...data,
        status: "approved"
      });
      await sendSystemNotification(
        ownerId,
        "تمت الموافقة على قناتك في TG Ads",
        `وافقت إدارة TG Ads على قناة "${data.title}" وتم نشر منشور المنصة المجاني.`,
        "channel_approved"
      );
    } else {
      await sendSystemNotification(
        ownerId,
        "تم رفض القناة في TG Ads",
        `نعتذر، تم رفض طلب قناة "${data.title}" من قِبل إدارة TG Ads.`,
        "channel_rejected"
      );
    }

    res.json({ ok: true, status: decision });
  })
);

app.get(
  "/api/admin/health",
  telegramAuthMiddleware,
  ownerOnlyMiddleware,
  asyncHandler(async (_req, res) => {
    let botOnline = false;
    let botUsername = BOT_USERNAME;
    if (BOT_TOKEN) {
      try {
        const me = await telegramApi("getMe");
        botOnline = Boolean(me?.id);
        botUsername = me?.username || botUsername;
      } catch {
        botOnline = false;
      }
    }

    return res.status(200).json({
      ok: true,
      serverOnline: true,
      botOnline,
      botUsername,
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: Date.now()
    });
  })
);

app.post(
  "/api/admin/backup",
  telegramAuthMiddleware,
  ownerOnlyMiddleware,
  asyncHandler(async (req, res) => {
    const [channelsSnap, campaignsSnap, usersSnap] = await Promise.all([
      collections.channels.get(),
      collections.campaigns.get(),
      collections.users.get()
    ]);

    const backupRef = collections.backups.doc();
    const record = {
      id: backupRef.id,
      platform: "TG Ads",
      createdBy: req.uid,
      counts: {
        channels: channelsSnap.size,
        campaigns: campaignsSnap.size,
        users: usersSnap.size
      },
      createdAt: Date.now()
    };

    if (bucket) {
      try {
        const filePath = `backups/backup_${Date.now()}.json`;
        await bucket.file(filePath).save(JSON.stringify(record, null, 2), {
          metadata: { contentType: "application/json" }
        });
        record.filePath = filePath;
      } catch {}
    }

    await backupRef.set(record);
    await logSecurityEvent("ADMIN_BACKUP_CREATED", {
      adminId: req.uid,
      backupId: backupRef.id,
      ip: req.ip,
      path: req.path
    });

    res.json({ backup: record });
  })
);

app.post(
  "/api/admin/broadcast",
  telegramAuthMiddleware,
  ownerOnlyMiddleware,
  asyncHandler(async (req, res) => {
    const { message } = req.body || {};
    if (!message) return res.status(400).json({ error: "Broadcast message required" });

    await logSecurityEvent("ADMIN_BROADCAST_SENT", {
      adminId: req.uid,
      ip: req.ip,
      path: req.path,
      preview: String(message).slice(0, 80)
    });

    res.json({ success: true });
  })
);

app.get(
  "/api/admin/overview",
  telegramAuthMiddleware,
  ownerOnlyMiddleware,
  asyncHandler(async (_req, res) => {
    const [depositsSnap, withdrawalsSnap] = await Promise.all([
      collections.deposits.get(),
      collections.withdrawals.get()
    ]);

    const deposits = sortByCreatedAtDesc(depositsSnap.docs.map((d) => d.data())).slice(0, 50);
    const withdrawals = sortByCreatedAtDesc(withdrawalsSnap.docs.map((d) => d.data())).slice(
      0,
      50
    );

    return res.json({
      deposits,
      withdrawals
    });
  })
);

app.post(
  "/api/admin/deposits/:depositId/review",
  telegramAuthMiddleware,
  ownerOnlyMiddleware,
  asyncHandler(async (req, res) => {
    const depositId = (req.params.depositId || "").toString().trim();
    const decision = (req.body?.decision || "").toString().trim();
    const adminNote = (req.body?.adminNote || "").toString().trim();

    if (!["approve", "reject"].includes(decision)) {
      return res.status(400).json({ error: "القرار يجب أن يكون approve أو reject" });
    }

    const nowIso = new Date().toISOString();
    const depositRef = collections.deposits.doc(depositId);

    try {
      const updated = await db.runTransaction(async (tx) => {
        const depSnap = await tx.get(depositRef);
        if (!depSnap.exists) {
          throw new Error("طلب الإيداع غير موجود");
        }
        const depData = depSnap.data() || {};
        if (depData.status !== TRANSACTION_STATUS.PENDING) {
          throw new Error("تمت مراجعة طلب الإيداع مسبقاً");
        }

        const nextStatus =
          decision === "approve" ? TRANSACTION_STATUS.APPROVED : TRANSACTION_STATUS.REJECTED;
        const userRef = collections.users.doc(depData.userId);
        const userSnap = await tx.get(userRef);

        if (!userSnap.exists) {
          throw new Error("حساب المستخدم غير موجود");
        }

        if (decision === "approve") {
          const userData = userSnap.data() || {};
          const currentBal = roundMoney(
            userData.balanceUsd ?? userData.advertiserBalance ?? 0
          );
          const nextBalance = roundMoney(currentBal + Number(depData.amountUsd || 0));
          tx.update(userRef, {
            balanceUsd: nextBalance,
            advertiserBalance: nextBalance,
            updatedAt: nowIso
          });
        }

        tx.update(depositRef, {
          status: nextStatus,
          adminNote,
          updatedAt: nowIso
        });

        if (depData.transactionId) {
          tx.update(collections.transactions.doc(depData.transactionId), {
            status: nextStatus,
            notes:
              decision === "approve"
                ? `تمت الموافقة على الإيداع وإضافة $${Number(depData.amountUsd).toFixed(2)} للرصيد`
                : `تم رفض طلب الإيداع${adminNote ? `: ${adminNote}` : ""}`,
            updatedAt: nowIso
          });
        }

        return {
          ...depData,
          status: nextStatus,
          adminNote,
          updatedAt: nowIso
        };
      });

      await logSecurityEvent("ADMIN_DEPOSIT_REVIEWED", {
        adminId: req.uid,
        depositId,
        targetUserId: updated.userId,
        amountUsd: updated.amountUsd,
        decision,
        ip: req.ip,
        path: req.path
      });

      await sendSystemNotification(
        updated.userId,
        decision === "approve" ? "تمت الموافقة على الإيداع في TG Ads" : "تم رفض طلب الإيداع في TG Ads",
        decision === "approve"
          ? `تمت إضافة $${Number(updated.amountUsd).toFixed(2)} إلى رصيدك بنجاح.`
          : `تم رفض طلب الإيداع الخاص بك${adminNote ? `: ${adminNote}` : ""}.`,
        "wallet"
      );

      return res.json({ success: true, deposit: updated });
    } catch (err) {
      return res.status(400).json({ error: err.message || "تعذر مراجعة طلب الإيداع" });
    }
  })
);

app.post(
  "/api/admin/withdrawals/:withdrawalId/step",
  telegramAuthMiddleware,
  ownerOnlyMiddleware,
  asyncHandler(async (req, res) => {
    const withdrawalId = (req.params.withdrawalId || "").toString().trim();
    const nextStep = (req.body?.step || "").toString().trim();
    const txHash = (req.body?.txHash || "").toString().trim();
    const adminNote = (req.body?.adminNote || "").toString().trim();
    const reject = Boolean(req.body?.reject);

    const stepLabels = {
      submitted: "تم استلام طلب السحب",
      under_review: "قيد المراجعة الأمنية والتحقق",
      trc20_broadcast: "جاري الإرسال عبر شبكة USDT - TRC20",
      completed: "مكتمل ومؤكد على شبكة TRC20",
      rejected: "مرفوض وتمت إعادة المبلغ إلى الأرباح المتاحة"
    };

    const nowIso = new Date().toISOString();
    const wdRef = collections.withdrawals.doc(withdrawalId);

    try {
      const wdPeekSnap = await wdRef.get();
      if (!wdPeekSnap.exists) {
        return res.status(400).json({ error: "طلب السحب غير موجود" });
      }
      const wdPeekData = wdPeekSnap.data() || {};

      const matchingTxSnap = wdPeekData.userId
        ? await collections.transactions.where("userId", "==", wdPeekData.userId).get()
        : null;

      const updated = await db.runTransaction(async (tx) => {
        const wdSnap = await tx.get(wdRef);
        if (!wdSnap.exists) {
          throw new Error("طلب السحب غير موجود");
        }
        const wdData = wdSnap.data() || {};

        if (wdData.status === "completed" || wdData.status === "rejected") {
          throw new Error("طلب السحب مغلق بالفعل");
        }

        const userRef = collections.users.doc(wdData.userId);
        const userSnap = await tx.get(userRef);
        if (!userSnap.exists) {
          throw new Error("المستخدم غير موجود");
        }
        const userData = userSnap.data() || {};

        const matchingDocs = matchingTxSnap
          ? matchingTxSnap.docs.filter((docSnap) => {
              const d = docSnap.data() || {};
              return (
                d.type === TRANSACTION_TYPES.WITHDRAWAL &&
                roundMoney(d.amountUsd) === roundMoney(wdData.amountUsd) &&
                d.address === wdData.trc20Address
              );
            })
          : [];

        if (reject || nextStep === "rejected") {
          const refundTotal = roundMoney(wdData.amountUsd || 0);
          const currentAvailable = roundMoney(
            userData.availableEarningsUsd ?? userData.publisherBalance ?? 0
          );
          const nextAvailable = roundMoney(currentAvailable + refundTotal);
          tx.update(userRef, {
            availableEarningsUsd: nextAvailable,
            publisherBalance: nextAvailable,
            updatedAt: nowIso
          });

          const history = Array.isArray(wdData.stepHistory) ? [...wdData.stepHistory] : [];
          history.push({
            step: "rejected",
            label: stepLabels.rejected,
            timestamp: nowIso
          });

          const rejectedRecord = {
            ...wdData,
            status: "rejected",
            step: "rejected",
            stepHistory: history,
            adminNote: adminNote || wdData.adminNote || "",
            updatedAt: nowIso
          };

          tx.update(wdRef, rejectedRecord);

          for (const docSnap of matchingDocs) {
            const d = docSnap.data() || {};
            if (d.status === TRANSACTION_STATUS.PENDING) {
              tx.update(docSnap.ref, {
                status: TRANSACTION_STATUS.REJECTED,
                notes: `تم رفض طلب السحب وإعادة $${refundTotal.toFixed(2)} إلى الأرباح المتاحة`,
                updatedAt: nowIso
              });
              break;
            }
          }

          return rejectedRecord;
        }

        if (!WITHDRAWAL_STEPS.includes(nextStep)) {
          throw new Error("مرحلة السحب غير صالحة");
        }

        const statusMap = {
          submitted: "pending",
          under_review: "processing",
          trc20_broadcast: "processing",
          completed: "completed"
        };

        const txStatusMap = {
          submitted: TRANSACTION_STATUS.PENDING,
          under_review: TRANSACTION_STATUS.PROCESSING,
          trc20_broadcast: TRANSACTION_STATUS.PROCESSING,
          completed: TRANSACTION_STATUS.COMPLETED
        };

        const history = Array.isArray(wdData.stepHistory) ? [...wdData.stepHistory] : [];
        if (!history.some((item) => item && item.step === nextStep)) {
          history.push({
            step: nextStep,
            label: stepLabels[nextStep],
            timestamp: nowIso
          });
        }

        const nextRecord = {
          ...wdData,
          step: nextStep,
          status: statusMap[nextStep],
          stepHistory: history,
          txHash: txHash || wdData.txHash || null,
          adminNote: adminNote || wdData.adminNote || "",
          updatedAt: nowIso
        };

        tx.update(wdRef, nextRecord);

        for (const docSnap of matchingDocs) {
          const d = docSnap.data() || {};
          if (d.status !== TRANSACTION_STATUS.REJECTED) {
            tx.update(docSnap.ref, {
              status: txStatusMap[nextStep],
              txid: txHash || d.txid || null,
              notes: `${stepLabels[nextStep]} - صافي $${Number(wdData.netAmountUsd || 0).toFixed(2)}`,
              updatedAt: nowIso
            });
            break;
          }
        }

        return nextRecord;
      });

      await logSecurityEvent("ADMIN_WITHDRAWAL_STEP_UPDATED", {
        adminId: req.uid,
        withdrawalId,
        targetUserId: updated.userId,
        step: updated.step,
        status: updated.status,
        ip: req.ip,
        path: req.path
      });

      await sendSystemNotification(
        updated.userId,
        "تحديث حالة طلب السحب في TG Ads",
        `حالة طلب السحب بمبلغ $${Number(updated.amountUsd).toFixed(2)}: ${stepLabels[updated.step] || updated.step}`,
        "wallet"
      );

      return res.json({ success: true, withdrawal: updated });
    } catch (err) {
      return res.status(400).json({ error: err.message || "تعذر تحديث خطوة السحب" });
    }
  })
);

// ==================== المزامنة الدورية (اختياري عبر Cron خارجي) ====================

const cronSyncHandler = asyncHandler(async (req, res) => {
  const bearerSecret = req.headers.authorization?.replace(/^Bearer\s+/i, "");
  const secret = req.headers["x-cron-secret"] || req.query.secret || bearerSecret;
  if (process.env.CRON_SECRET && secret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: "Unauthorized cron" });
  }

  inMemoryLastSyncAt = Date.now();
  const viewSync = await runFullMonitoringCycle();
  res.json({
    ok: true,
    syncedLogs: viewSync.syncedLogs,
    timestamp: Date.now()
  });
});

app.get("/api/cron/sync", cronSyncHandler);
app.post("/api/cron/run", cronSyncHandler);

// ==================== تقديم الملفات الثابتة والواجهة ومعالجة الأخطاء ====================

app.use("/api", (_req, res) => {
  return res.status(404).json({ error: "API route not found" });
});

app.use((req, res, next) => {
  if (req.method !== "GET" || req.path.startsWith("/webhook/")) {
    return next();
  }

  const hasFileExt = Boolean(path.extname(req.path));
  if (hasFileExt) {
    const candidatePath = path.resolve(publicDir, req.path.replace(/^\/+/, ""));
    if (
      candidatePath.startsWith(publicDir) &&
      fs.existsSync(candidatePath) &&
      fs.statSync(candidatePath).isFile()
    ) {
      applyStaticContentType(res, candidatePath);
      return res.sendFile(candidatePath);
    }
    return res.status(404).json({ error: "Static asset not found" });
  }

  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  return res.sendFile(path.join(publicDir, "index.html"));
});

app.use((err, _req, res, _next) => {
  console.error("[Server Error]:", err);
  res.status(500).json({ error: "Internal Server Error" });
});

if (!process.env.VERCEL) {
  app.listen(config.port, () => {
    console.log(`TG Ads server running securely on port ${config.port}`);
  });
}

export default app;
