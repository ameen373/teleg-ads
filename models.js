import admin from "firebase-admin";
import dotenv from "dotenv";

dotenv.config();

if (!admin.apps.length) {
  const rawKey = process.env.FIREBASE_PRIVATE_KEY;
  const privateKey = rawKey
    ? rawKey.trim().replace(/^["']|["']$/g, "").replace(/\\n/g, "\n")
    : undefined;

  const appOptions = {};

  if (
    process.env.FIREBASE_PROJECT_ID &&
    process.env.FIREBASE_CLIENT_EMAIL &&
    privateKey
  ) {
    appOptions.credential = admin.credential.cert({
      projectId: process.env.FIREBASE_PROJECT_ID.trim(),
      clientEmail: process.env.FIREBASE_CLIENT_EMAIL.trim(),
      privateKey
    });
  }

  if (process.env.FIREBASE_STORAGE_BUCKET) {
    appOptions.storageBucket = process.env.FIREBASE_STORAGE_BUCKET.trim();
  }

  if (appOptions.credential || appOptions.storageBucket) {
    admin.initializeApp(appOptions);
  } else {
    admin.initializeApp();
  }
}

export const db = admin.firestore();

try {
  db.settings({ ignoreUndefinedProperties: true });
} catch {
  // تجاهل في حال تم ضبط إعدادات Firestore مسبقاً
}

export const bucket = process.env.FIREBASE_STORAGE_BUCKET
  ? admin.storage().bucket()
  : null;

export const FieldValue = admin.firestore.FieldValue;

// أسماء مجموعات قاعدة البيانات الموحدة (متوافقة مع كلا التسميتين)
export const Collections = {
  USERS: "users",
  CHANNELS: "channels",
  CAMPAIGNS: "campaigns",
  DRAFTS: "campaign_drafts",
  POST_LOGS: "post_logs",
  TRANSACTIONS: "transactions",
  WITHDRAWALS: "withdrawals",
  EARNING_HOLDS: "earning_holds",
  NOTIFICATIONS: "notifications",
  SYSTEM_HEALTH: "system_health",
  BACKUPS: "database_backups",
  TICKETS: "support_tickets",
  AUDIT_LOGS: "security_audit_logs"
};

export const COLLECTIONS = {
  USERS: Collections.USERS,
  CHANNELS: Collections.CHANNELS,
  CAMPAIGNS: Collections.CAMPAIGNS,
  DRAFTS: Collections.DRAFTS,
  POST_LOGS: Collections.POST_LOGS,
  TRANSACTIONS: Collections.TRANSACTIONS,
  WITHDRAWALS: Collections.WITHDRAWALS,
  EARNING_HOLDS: Collections.EARNING_HOLDS,
  NOTIFICATIONS: Collections.NOTIFICATIONS,
  SYSTEM_HEALTH: Collections.SYSTEM_HEALTH,
  BACKUPS: Collections.BACKUPS,
  TICKETS: Collections.TICKETS,
  AUDIT_LOGS: Collections.AUDIT_LOGS
};

// مراجع مجموعات Firestore الجاهزة للاستخدام المباشر
export const CollectionRefs = Object.fromEntries(
  Object.entries(Collections).map(([key, collectionName]) => [
    key,
    db.collection(collectionName)
  ])
);

// الثوابت والقواعد المعتمدة في النظام والمحفظة
export const CONFIG = {
  BOT_USERNAME: "adTelega_bot",
  BOT_LINK: "https://t.me/adTelega_bot",
  MIN_CPM_PRICE: 1.0,
  MAX_CPM_PRICE: 3.0,
  AUTO_APPROVE_SUBSCRIBERS: 1000,
  OPEN_TARGETING_MIN_BUDGET: 1000.0,
  REFERRAL_COMMISSION_RATE: 0.1,
  MIN_DEPOSIT: 10.0,
  MIN_WITHDRAWAL: 30.0,
  WITHDRAWAL_FEE: 3.0
};

export const WALLET_CONSTANTS = {
  DEPOSIT_NETWORK: "USDT - BEP20",
  WITHDRAWAL_NETWORK: "USDT - TRC20",
  DEPOSIT_ADDRESS: "0xf9278f55585a0e6e35f12299493134056f2f19b0",
  MIN_DEPOSIT_USD: CONFIG.MIN_DEPOSIT,
  MIN_WITHDRAWAL_USD: CONFIG.MIN_WITHDRAWAL,
  WITHDRAWAL_FEE_USD: CONFIG.WITHDRAWAL_FEE,
  EARNINGS_HOLD_HOURS: 24,
  REFERRAL_COMMISSION_RATE: CONFIG.REFERRAL_COMMISSION_RATE,
  RECENT_TRANSACTIONS_LIMIT: 10
};

export const TRANSACTION_TYPES = {
  DEPOSIT: "deposit",
  WITHDRAWAL: "withdrawal",
  EARNING: "earning",
  REFERRAL_COMMISSION: "referral_commission",
  CAMPAIGN_SPEND: "campaign_spend",
  CAMPAIGN_REFUND: "campaign_refund",
  WITHDRAWAL_FEE: "withdrawal_fee"
};

export const TRANSACTION_STATUS = {
  PENDING: "pending",
  APPROVED: "approved",
  REJECTED: "rejected",
  PROCESSING: "processing",
  COMPLETED: "completed",
  FAILED: "failed"
};

export const WITHDRAWAL_STEPS = [
  "submitted",
  "under_review",
  "trc20_broadcast",
  "completed"
];

export const CHANNEL_STATUS = {
  PENDING_REVIEW: "pending_review",
  PENDING_ADMIN: "pending_admin",
  APPROVED: "approved",
  REJECTED: "rejected",
  BOT_REMOVED: "bot_removed"
};

export const CAMPAIGN_STATUS = {
  DRAFT: "draft",
  SCHEDULED: "scheduled",
  ACTIVE: "active",
  PAUSED: "paused",
  COMPLETED: "completed"
};

// اللغات الـ 19 المعتمدة
export const SUPPORTED_LANGUAGES_LIST = [
  "English",
  "Chinese",
  "Hindi",
  "Spanish",
  "Arabic",
  "French",
  "Bengali",
  "Portuguese",
  "Indonesian",
  "Urdu",
  "Russian",
  "German",
  "Japanese",
  "Nigerian Pidgin",
  "Marathi",
  "Vietnamese",
  "Telugu",
  "Swahili",
  "Turkish"
];

export const SUPPORTED_LANGUAGES = [
  { code: "en", name: "English", label: "🇬🇧 English" },
  { code: "zh", name: "Chinese", label: "🇨🇳 Chinese" },
  { code: "hi", name: "Hindi", label: "🇮🇳 Hindi" },
  { code: "es", name: "Spanish", label: "🇪🇸 Spanish" },
  { code: "ar", name: "Arabic", label: "🇸🇦 Arabic" },
  { code: "fr", name: "French", label: "🇫🇷 French" },
  { code: "bn", name: "Bengali", label: "🇧🇩 Bengali" },
  { code: "pt", name: "Portuguese", label: "🇵🇹 Portuguese" },
  { code: "id", name: "Indonesian", label: "🇮🇩 Indonesian" },
  { code: "ur", name: "Urdu", label: "🇵🇰 Urdu" },
  { code: "ru", name: "Russian", label: "🇷🇺 Russian" },
  { code: "de", name: "German", label: "🇩🇪 German" },
  { code: "ja", name: "Japanese", label: "🇯🇵 Japanese" },
  { code: "pcm", name: "Nigerian Pidgin", label: "🇳🇬 Nigerian Pidgin" },
  { code: "mr", name: "Marathi", label: "🇮🇳 Marathi" },
  { code: "vi", name: "Vietnamese", label: "🇻🇳 Vietnamese" },
  { code: "te", name: "Telugu", label: "🇮🇳 Telugu" },
  { code: "sw", name: "Swahili", label: "🇰🇪 Swahili" },
  { code: "tr", name: "Turkish", label: "🇹🇷 Turkish" }
];

// التصنيفات الـ 13 المعتمدة
export const CHANNEL_CATEGORIES = [
  { id: "entertainment", name: "الترفيه", ar: "🎬 الترفيه", en: "🎬 Entertainment" },
  { id: "news", name: "الأخبار ووسائل الإعلام", ar: "📰 الأخبار ووسائل الإعلام", en: "📰 News & Media" },
  { id: "movies", name: "الأفلام والمسلسلات", ar: "🍿 الأفلام والمسلسلات", en: "🍿 Movies & Series" },
  { id: "fashion", name: "الموضة والجمال", ar: "💄 الموضة والجمال", en: "💄 Fashion & Beauty" },
  { id: "gaming", name: "الألعاب", ar: "🎮 الألعاب", en: "🎮 Gaming" },
  { id: "art", name: "الفن والتصوير", ar: "🎨 الفن والتصوير", en: "🎨 Art & Photography" },
  { id: "crypto", name: "العملات المشفرة", ar: "🪙 العملات المشفرة", en: "🪙 Cryptocurrency" },
  { id: "tech", name: "التقنيات", ar: "💻 التقنيات", en: "💻 Technology" },
  { id: "education", name: "التعليم", ar: "📚 التعليم", en: "📚 Education" },
  { id: "cooking", name: "الطبخ", ar: "🍳 الطبخ", en: "🍳 Cooking" },
  { id: "health", name: "الصحة", ar: "🩺 الصحة", en: "🩺 Health" },
  { id: "sports", name: "الرياضة", ar: "⚽ الرياضة", en: "⚽ Sports" },
  { id: "other", name: "أخرى", ar: "🌐 أخرى", en: "🌐 Other" }
];

export const SUPPORTED_CATEGORIES = CHANNEL_CATEGORIES.map((cat) => cat.name);

// دوال التحقق وتقريب المبالغ
export function roundMoney(amount) {
  const num = Number(amount);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

export function isValidTrc20Address(address) {
  if (typeof address !== "string") return false;
  const trimmed = address.trim();
  return /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(trimmed);
}

export function isValidTxid(txid) {
  if (typeof txid !== "string") return false;
  const trimmed = txid.trim();
  return (
    /^(0x)?[0-9a-fA-F]{64}$/.test(trimmed) ||
    /^[a-zA-Z0-9_-]{16,128}$/.test(trimmed)
  );
}

// نموذج بيانات المستخدم الموحّد (الحساب + المحفظة + الإحالات + المفضلة)
export function createUserRecord(uid, data = {}) {
  const nowIso = new Date().toISOString();
  const safeUid = String(uid ?? "").trim();
  const fullName = [data.firstName, data.lastName].filter(Boolean).join(" ").trim();

  const balanceUsd = roundMoney(data.balanceUsd ?? data.advertiserBalance ?? 0);
  const availableEarningsUsd = roundMoney(
    data.availableEarningsUsd ?? data.publisherBalance ?? 0
  );
  const pendingEarningsUsd = roundMoney(
    data.pendingEarningsUsd ?? data.pendingEarnings ?? 0
  );
  const referralEarningsUsd = roundMoney(
    data.referralEarningsUsd ?? data.totalReferralEarnings ?? 0
  );

  return {
    uid: safeUid,
    telegramId: data.telegramId ? String(data.telegramId) : safeUid,
    username: data.username || "",
    firstName: data.firstName || "",
    lastName: data.lastName || "",
    languageCode: data.languageCode || "en",
    email: data.email || "",
    name: data.name || fullName || data.firstName || "مستخدم",
    role: data.role === "admin" ? "admin" : "user",
    advertiserBalance: balanceUsd,
    publisherBalance: availableEarningsUsd,
    balanceUsd,
    pendingEarningsUsd,
    availableEarningsUsd,
    totalSpentUsd: roundMoney(data.totalSpentUsd ?? 0),
    totalEarnedUsd: roundMoney(data.totalEarnedUsd ?? 0),
    referralEarningsUsd,
    referredByPublisherId:
      data.referredByPublisherId ??
      (typeof data.referredBy === "string" && data.referredBy.trim()
        ? data.referredBy.trim()
        : null),
    trc20WalletAddress:
      typeof data.trc20WalletAddress === "string" ? data.trc20WalletAddress.trim() : "",
    referralCode: data.referralCode || safeUid,
    referredBy:
      typeof data.referredBy === "string" && data.referredBy.trim()
        ? data.referredBy.trim()
        : null,
    favoriteChannels: Array.isArray(data.favoriteChannels) ? data.favoriteChannels : [],
    createdAt: data.createdAt || FieldValue.serverTimestamp(),
    updatedAt: data.updatedAt || FieldValue.serverTimestamp(),
    createdAtIso: nowIso,
    updatedAtIso: nowIso
  };
}

export function createUserDoc(telegramId, payload = {}) {
  const safeId = String(telegramId ?? "").trim();
  return createUserRecord(safeId, {
    ...payload,
    telegramId: safeId
  });
}

export function createUserSchema(telegramUser, referrerId = null) {
  const uid = String(telegramUser?.id ?? "").trim();
  return createUserRecord(uid, {
    telegramId: uid,
    username: telegramUser?.username || "",
    firstName: telegramUser?.first_name || "User",
    lastName: telegramUser?.last_name || "",
    languageCode: telegramUser?.language_code || "en",
    referredBy: referrerId ? String(referrerId) : null,
    referredByPublisherId: referrerId ? String(referrerId) : null
  });
}

// نموذج بيانات القناة (موحّد ومتوافق مع الاستدعاءات القديمة والجديدة)
export function createChannelSchema(input = {}) {
  const subscribers = Number(input.subscribers || 0);
  const rawCpm = Number(input.cpmPrice ?? CONFIG.MIN_CPM_PRICE);
  const cpmPrice = roundMoney(
    Math.min(CONFIG.MAX_CPM_PRICE, Math.max(CONFIG.MIN_CPM_PRICE, Number.isFinite(rawCpm) ? rawCpm : CONFIG.MIN_CPM_PRICE))
  );
  const isAutoApproved = subscribers > CONFIG.AUTO_APPROVE_SUBSCRIBERS;
  const ownerId = String(input.ownerId ?? input.ownerTelegramId ?? "");

  const matchedLanguage = SUPPORTED_LANGUAGES_LIST.includes(input.language)
    ? input.language
    : SUPPORTED_LANGUAGES.find((l) => l.code === input.language)?.name || "Arabic";

  const matchedCategory = SUPPORTED_CATEGORIES.includes(input.category)
    ? input.category
    : CHANNEL_CATEGORIES.find((c) => c.id === input.category)?.name || "أخرى";

  const botHasAdmin = Boolean(input.botHasAdmin ?? input.botIsAdmin ?? true);
  const promoPostSent = Boolean(input.promoPostSent ?? input.welcomePostSent ?? false);

  return {
    chatId: String(input.chatId ?? ""),
    username: String(input.username || ""),
    title: String(input.title || ""),
    photoUrl: input.photoUrl || "",
    subscribers,
    ownerId,
    ownerTelegramId: ownerId,
    cpmPrice,
    language: matchedLanguage,
    category: matchedCategory,
    status:
      input.status ||
      (isAutoApproved ? CHANNEL_STATUS.APPROVED : CHANNEL_STATUS.PENDING_ADMIN),
    botHasAdmin,
    botIsAdmin: botHasAdmin,
    promoPostSent,
    welcomePostSent: promoPostSent,
    promoMessageId: input.promoMessageId ?? null,
    totalViewsDelivered: Number(input.totalViewsDelivered || 0),
    totalEarned: roundMoney(input.totalEarned ?? 0),
    createdAt: input.createdAt ?? Date.now(),
    updatedAt: input.updatedAt ?? Date.now()
  };
}

export function createChannelDoc(ownerTelegramId, payload = {}) {
  return createChannelSchema({
    ...payload,
    ownerId: String(ownerTelegramId),
    ownerTelegramId: String(ownerTelegramId)
  });
}

// نموذج بيانات الحملة الإعلانية (موحّد ومتوافق مع الاستدعاءات القديمة والجديدة)
export function createCampaignSchema(input = {}) {
  const budget = roundMoney(input.budget ?? input.totalBudget ?? 0);
  const openTargeting = Boolean(
    (input.targeting?.openTargeting ?? input.openTargeting) &&
      budget > CONFIG.OPEN_TARGETING_MIN_BUDGET
  );
  const advertiserId = String(input.advertiserId ?? input.advertiserTelegramId ?? "");
  const adText = String(input.adText ?? input.postText ?? "");

  return {
    advertiserId,
    advertiserTelegramId: advertiserId,
    title: String(input.title || ""),
    adText,
    postText: adText,
    mediaUrl: input.mediaUrl || "",
    mediaType: input.mediaType || "none",
    buttonText: String(input.buttonText || "Open"),
    buttonUrl: String(input.buttonUrl || ""),
    totalBudget: budget,
    remainingBudget: roundMoney(input.remainingBudget ?? budget),
    spentBudget: roundMoney(input.spentBudget ?? input.spentAmount ?? 0),
    budget,
    spentAmount: roundMoney(input.spentAmount ?? input.spentBudget ?? 0),
    totalViews: Number(input.totalViews ?? input.stats?.totalViews ?? 0),
    targetPriceMin:
      input.targetPriceMin !== undefined && input.targetPriceMin !== null
        ? Number(input.targetPriceMin)
        : input.targeting?.minPrice ?? null,
    targetPriceMax:
      input.targetPriceMax !== undefined && input.targetPriceMax !== null
        ? Number(input.targetPriceMax)
        : input.targeting?.maxPrice ?? null,
    targetLanguage: input.targetLanguage || "ALL",
    targetCategory: input.targetCategory || "ALL",
    openTargeting,
    scheduleAt: input.scheduleAt ?? input.scheduledAt ?? null,
    selectedChannelIds: Array.isArray(input.selectedChannelIds)
      ? input.selectedChannelIds
      : input.targeting?.specificChannelIds || [],
    targeting: {
      minPrice: Number(input.targeting?.minPrice ?? input.targetPriceMin ?? CONFIG.MIN_CPM_PRICE),
      maxPrice: Number(input.targeting?.maxPrice ?? input.targetPriceMax ?? CONFIG.MAX_CPM_PRICE),
      languages: Array.isArray(input.targeting?.languages) ? input.targeting.languages : [],
      categories: Array.isArray(input.targeting?.categories) ? input.targeting.categories : [],
      openTargeting,
      specificChannelIds: Array.isArray(input.targeting?.specificChannelIds)
        ? input.targeting.specificChannelIds
        : Array.isArray(input.selectedChannelIds)
        ? input.selectedChannelIds
        : []
    },
    scheduleType: input.scheduleType || "immediate",
    scheduledAt: input.scheduledAt ?? input.scheduleAt ?? null,
    status: input.status || CAMPAIGN_STATUS.ACTIVE,
    stats: {
      totalViews: Number(input.stats?.totalViews ?? input.totalViews ?? 0),
      channelsPublished: Number(input.stats?.channelsPublished ?? 0),
      lastSyncAt: Number(input.stats?.lastSyncAt ?? Date.now())
    },
    createdAt: input.createdAt ?? Date.now(),
    updatedAt: input.updatedAt ?? Date.now()
  };
}

export function createCampaignDoc(advertiserTelegramId, payload = {}) {
  return createCampaignSchema({
    ...payload,
    advertiserId: String(advertiserTelegramId),
    advertiserTelegramId: String(advertiserTelegramId),
    budget: payload.budget ?? 0,
    status: payload.status || CAMPAIGN_STATUS.DRAFT
  });
}

// نموذج حجز الأرباح لدورة 24 ساعة
export function createEarningHoldRecord(data = {}) {
  const earnedAtDate = data.earnedAt ? new Date(data.earnedAt) : new Date();
  const safeEarnedAt = Number.isNaN(earnedAtDate.getTime()) ? new Date() : earnedAtDate;
  const releaseAtDate = new Date(
    safeEarnedAt.getTime() + WALLET_CONSTANTS.EARNINGS_HOLD_HOURS * 60 * 60 * 1000
  );

  return {
    id: data.id || "",
    userId: String(data.userId ?? ""),
    sourceType: data.sourceType || "ad_payout",
    sourceId: data.sourceId || "",
    grossAmountUsd: roundMoney(data.grossAmountUsd),
    commissionPaidUsd: roundMoney(data.commissionPaidUsd ?? 0),
    netAmountUsd: roundMoney(data.netAmountUsd),
    released: Boolean(data.released ?? false),
    earnedAt: safeEarnedAt.toISOString(),
    releaseAt: releaseAtDate.toISOString(),
    releasedAt: data.releasedAt || null
  };
}

// نموذج المعاملة المالية (موحّد ومتوافق مع الاستدعاءات القديمة والجديدة)
export function createTransactionRecord(data = {}) {
  const nowIso = new Date().toISOString();
  const amountUsd = roundMoney(data.amountUsd ?? data.amount ?? 0);

  return {
    id: data.id || "",
    userId: String(data.userId ?? data.userTelegramId ?? ""),
    userTelegramId: String(data.userTelegramId ?? data.userId ?? ""),
    walletType: data.walletType || null,
    type: data.type || TRANSACTION_TYPES.EARNING,
    status: data.status || TRANSACTION_STATUS.PENDING,
    amountUsd,
    amount: amountUsd,
    feeUsd: roundMoney(data.feeUsd ?? 0),
    netAmountUsd: roundMoney(data.netAmountUsd ?? amountUsd),
    network: data.network || null,
    address: data.address || null,
    txid: data.txid || null,
    referenceId: data.referenceId || data.txid || null,
    campaignId: data.campaignId || null,
    fromUserId: data.fromUserId || null,
    notes: data.notes || "",
    createdAt: data.createdAt || nowIso,
    updatedAt: data.updatedAt || nowIso
  };
}

export function createTransactionDoc(payload = {}) {
  return createTransactionRecord({
    ...payload,
    userId: payload.userTelegramId ?? payload.userId,
    amountUsd: payload.amount ?? payload.amountUsd,
    txid: payload.referenceId ?? payload.txid,
    status: payload.status || TRANSACTION_STATUS.COMPLETED,
    createdAt: payload.createdAt || FieldValue.serverTimestamp()
  });
}

// نموذج الإشعارات
export function createNotificationDoc(targetTelegramId, title, message, type = "info") {
  return {
    targetTelegramId: String(targetTelegramId),
    userId: String(targetTelegramId),
    title: String(title || ""),
    message: String(message || ""),
    type: type || "info",
    read: false,
    createdAt: FieldValue.serverTimestamp()
  };
}

// نموذج طلب السحب
export function createWithdrawalRequestRecord(data = {}) {
  const nowIso = new Date().toISOString();
  const amountUsd = roundMoney(data.amountUsd);
  const feeUsd = roundMoney(data.feeUsd ?? WALLET_CONSTANTS.WITHDRAWAL_FEE_USD);
  const netAmountUsd = roundMoney(Math.max(0, amountUsd - feeUsd));
  const step = WITHDRAWAL_STEPS.includes(data.step) ? data.step : "submitted";
  const cleanAddress =
    typeof data.trc20Address === "string" ? data.trc20Address.trim() : "";

  return {
    id: data.id || "",
    userId: String(data.userId ?? ""),
    amountUsd,
    feeUsd,
    netAmountUsd,
    network: WALLET_CONSTANTS.WITHDRAWAL_NETWORK,
    trc20Address: cleanAddress,
    status: data.status || TRANSACTION_STATUS.PENDING,
    step,
    stepHistory: Array.isArray(data.stepHistory)
      ? data.stepHistory
      : [
          {
            step: "submitted",
            label: "تم استلام طلب السحب",
            timestamp: nowIso
          }
        ],
    txHash: data.txHash || null,
    adminNote: data.adminNote || "",
    createdAt: data.createdAt || nowIso,
    updatedAt: data.updatedAt || nowIso
  };
}

// إنشاء أو تحديث مستخدم تيليجرام في Firestore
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
    const userRef = db.collection(Collections.USERS).doc(uid);
    const snapshot = await userRef.get();
    const serverNow = FieldValue.serverTimestamp();

    const profileUpdates = {
      uid,
      telegramId: uid,
      username: tgUser.username || "",
      firstName: tgUser.first_name || "",
      lastName: tgUser.last_name || "",
      languageCode: tgUser.language_code || "en",
      updatedAt: serverNow
    };

    if (tgUser.first_name || tgUser.last_name) {
      profileUpdates.name = [tgUser.first_name, tgUser.last_name]
        .filter(Boolean)
        .join(" ")
        .trim();
    }

    if (!snapshot.exists) {
      const baseRecord = createUserRecord(uid, {
        ...extraData,
        telegramId: uid,
        username: tgUser.username || "",
        firstName: tgUser.first_name || "",
        lastName: tgUser.last_name || "",
        languageCode: tgUser.language_code || "en"
      });

      await userRef.set({
        ...baseRecord,
        createdAt: serverNow,
        updatedAt: serverNow
      });

      return baseRecord;
    }

    await userRef.update(profileUpdates);
    const updatedSnap = await userRef.get();
    return updatedSnap.data() || { uid, ...profileUpdates };
  } catch (error) {
    console.error("[Firestore upsertTelegramUser Error]:", error);
    throw error;
  }
}

// تسجيل الأحداث الأمنية في Firestore
export async function logSecurityEvent(eventType, details = {}) {
  try {
    await db.collection(Collections.AUDIT_LOGS).add({
      eventType: String(eventType || "unknown_event"),
      details: details ?? {},
      timestamp: FieldValue.serverTimestamp()
    });
  } catch (error) {
    console.error("[Audit Log Error]:", error);
  }
}
