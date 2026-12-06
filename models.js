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

  if (appOptions.credential) {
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

export const bucket = null;

export const FieldValue = admin.firestore.FieldValue;

// أسماء مجموعات قاعدة البيانات الموحدة لمنصة TG Ads
export const Collections = {
  USERS: "users",
  CHANNELS: "channels",
  DETECTED_CHANNELS: "detected_channels",
  CAMPAIGNS: "campaigns",
  DRAFTS: "campaign_drafts",
  POST_LOGS: "post_logs",
  TRANSACTIONS: "transactions",
  DEPOSITS: "deposits",
  WITHDRAWALS: "withdrawals",
  EARNING_HOLDS: "earning_holds",
  BUDGET_REWARD_CLAIMS: "budget_reward_claims",
  NOTIFICATIONS: "notifications",
  SYSTEM_HEALTH: "system_health",
  SYSTEM_STATE: "system_state",
  BACKUPS: "database_backups",
  TICKETS: "support_tickets",
  AUDIT_LOGS: "security_audit_logs"
};

// مراجع مجموعات Firestore الجاهزة للاستخدام المباشر
export const CollectionRefs = Object.fromEntries(
  Object.entries(Collections).map(([key, collectionName]) => [
    key,
    db.collection(collectionName)
  ])
);

const cleanBotUsername = (process.env.BOT_USERNAME || "adTelega_bot")
  .trim()
  .replace(/^@/, "");

// الثوابت والقواعد المعتمدة في منصة TG Ads والمحفظة
export const CONFIG = {
  BOT_USERNAME: cleanBotUsername,
  BOT_LINK: `https://t.me/${cleanBotUsername}`,
  MIN_CPM_PRICE: 1.0,
  MAX_CPM_PRICE: 3.0,
  AUTO_APPROVE_SUBSCRIBERS: 1000,
  OPEN_TARGETING_MIN_BUDGET: 1000.0,
  REFERRAL_COMMISSION_RATE: 0.1,
  MIN_DEPOSIT: 10.0,
  MIN_WITHDRAWAL: 30.0,
  WITHDRAWAL_FEE: 3.0,
  CHANNEL_POLL_INTERVAL_MS: 3000,
  INIT_DATA_MAX_AGE_SECONDS: 86400
};

export const WALLET_CONSTANTS = {
  DEPOSIT_NETWORK: "USDT - BEP20",
  WITHDRAWAL_NETWORK: "USDT - TRC20",
  DEPOSIT_ADDRESS: (
    process.env.DEPOSIT_WALLET_BEP20 || "0xf9278f55585a0e6e35f12299493134056f2f19b0"
  ).trim(),
  MIN_DEPOSIT_USD: CONFIG.MIN_DEPOSIT,
  MIN_WITHDRAWAL_USD: CONFIG.MIN_WITHDRAWAL,
  WITHDRAWAL_FEE_USD: CONFIG.WITHDRAWAL_FEE,
  EARNINGS_HOLD_HOURS: 24,
  REFERRAL_COMMISSION_RATE: CONFIG.REFERRAL_COMMISSION_RATE,
  RECENT_TRANSACTIONS_LIMIT: 10
};

// شرائح وحالات مكافأة استهلاك الميزانية للمعلنين
export const BUDGET_REWARD_TIERS = [
  {
    id: "tier_starter",
    minBudgetUsd: 0,
    maxBudgetUsd: 100,
    rate: 0.05,
    percentage: 5
  },
  {
    id: "tier_growth",
    minBudgetUsd: 100,
    maxBudgetUsd: 1000,
    rate: 0.1,
    percentage: 10
  },
  {
    id: "tier_scale",
    minBudgetUsd: 1000,
    maxBudgetUsd: null,
    rate: 0.2,
    percentage: 20
  }
];

export const BUDGET_REWARD_STATUS = {
  PENDING: "pending",
  CLAIMABLE: "claimable",
  CLAIMED: "claimed"
};

export const USER_ROLES = {
  USER: "user",
  ADMIN: "admin"
};

export const TRANSACTION_TYPES = {
  DEPOSIT: "deposit",
  WITHDRAWAL: "withdrawal",
  EARNING: "earning",
  REFERRAL_COMMISSION: "referral_commission",
  CAMPAIGN_SPEND: "campaign_spend",
  CAMPAIGN_REFUND: "campaign_refund",
  WITHDRAWAL_FEE: "withdrawal_fee",
  BUDGET_REWARD: "budget_reward"
};

export const TRANSACTION_STATUS = {
  PENDING: "pending",
  APPROVED: "approved",
  REJECTED: "rejected",
  PROCESSING: "processing",
  COMPLETED: "completed",
  FAILED: "failed"
};

export const SUPPORT_TICKET_STATUS = {
  OPEN: "open",
  REPLIED: "replied"
};

export const WITHDRAWAL_STEPS = [
  "submitted",
  "under_review",
  "trc20_broadcast",
  "completed"
];

export const CHANNEL_ONBOARDING_STEPS = {
  ADD_BOT_ADMIN: 1,
  CONFIGURE_CHANNEL: 2,
  CONFIRM_REGISTRATION: 3
};

export const CHANNEL_DISCOVERY_STATUS = {
  WAITING_FOR_ADMIN: "waiting_for_admin",
  DETECTED: "detected",
  CONFIGURED: "configured",
  CONFIRMED: "confirmed",
  EXPIRED: "expired"
};

export const CHANNEL_STATUS = {
  AWAITING_SETUP: "awaiting_setup",
  DISCOVERED: "discovered",
  PENDING_REVIEW: "pending_review",
  PENDING_ADMIN: "pending_admin",
  APPROVED: "approved",
  REJECTED: "rejected",
  PERMISSION_LOST: "permission_lost",
  BOT_REMOVED: "bot_removed"
};

export const CAMPAIGN_STATUS = {
  DRAFT: "draft",
  SCHEDULED: "scheduled",
  ACTIVE: "active",
  PAUSED: "paused",
  COMPLETED: "completed",
  ENDED: "ended"
};

// اللغات الـ 19 المعتمدة في TG Ads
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

// التصنيفات الـ 13 المعتمدة في TG Ads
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

function resolveChannelLanguage(rawLanguage) {
  const normalized = String(rawLanguage || "").trim();
  if (!normalized) return "ar";
  const matched = SUPPORTED_LANGUAGES.find(
    (l) => l.code === normalized || l.name.toLowerCase() === normalized.toLowerCase()
  );
  return matched ? matched.code : normalized;
}

function resolveChannelCategory(rawCategory) {
  const normalized = String(rawCategory || "").trim();
  if (!normalized) return "other";
  const matched = CHANNEL_CATEGORIES.find(
    (c) =>
      c.id === normalized ||
      c.name === normalized ||
      c.ar === normalized ||
      c.en === normalized
  );
  return matched ? matched.id : normalized;
}

// بناء رابط الإضافة المباشر للبوت كمشرف في القناة لمنصة TG Ads
export function buildBotStartChannelUrl(botUsername = CONFIG.BOT_USERNAME, startParam = "") {
  const cleanBot = String(botUsername || CONFIG.BOT_USERNAME)
    .replace(/^@/, "")
    .trim();
  const baseUrl = `https://t.me/${cleanBot}?startchannel=true`;
  if (!startParam) return baseUrl;
  return `${baseUrl}&admin=post_messages+edit_messages+delete_messages`;
}

// دوال التحقق وتقريب المبالغ
export function roundExact(amount, decimals = 6) {
  const num = Number(amount);
  if (!Number.isFinite(num)) return 0;
  const safeDecimals = Math.max(0, Math.min(12, Math.floor(Number(decimals) || 6)));
  const factor = Math.pow(10, safeDecimals);
  return Math.round((num + Number.EPSILON) * factor) / factor;
}

export function roundMoney(amount) {
  const num = Number(amount);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

// حساب شريحة ونسبة وقيمة مكافأة استهلاك الميزانية بناءً على الميزانية الإجمالية للحملة
export function calculateBudgetReward(budgetUsd, spentBudgetUsd = 0, isBudgetExhausted = false) {
  const safeBudget = roundMoney(Math.max(0, Number(budgetUsd) || 0));
  const safeSpent = roundMoney(Math.max(0, Number(spentBudgetUsd) || 0));

  let tier = BUDGET_REWARD_TIERS[0];
  if (safeBudget >= 1000) {
    tier = BUDGET_REWARD_TIERS[2];
  } else if (safeBudget >= 100) {
    tier = BUDGET_REWARD_TIERS[1];
  }

  const rewardRate = tier.rate;
  const rewardPercentage = tier.percentage;
  const rewardAmountUsd = roundMoney(safeBudget * rewardRate);
  const budgetExhausted = Boolean(
    isBudgetExhausted || (safeBudget > 0 && safeSpent >= safeBudget)
  );

  return {
    tierId: tier.id,
    rewardRate,
    rewardPercentage,
    rewardAmountUsd,
    budgetExhausted
  };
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

// نموذج بيانات المستخدم الموحّد في TG Ads (مرتبط بـ telegram_user_id ومفصول الصلاحيات)
export function createUserRecord(uid, data = {}) {
  const nowIso = new Date().toISOString();
  const safeUid = String(data.telegram_user_id ?? data.telegramId ?? uid ?? "").trim();
  const fullName = [data.firstName, data.lastName].filter(Boolean).join(" ").trim();

  const isAdmin = Boolean(data.isAdmin === true || data.role === USER_ROLES.ADMIN);
  const role = isAdmin ? USER_ROLES.ADMIN : USER_ROLES.USER;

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
  const claimableBudgetRewardsUsd = roundMoney(
    data.claimableBudgetRewardsUsd ?? 0
  );
  const claimedBudgetRewardsUsd = roundMoney(
    data.claimedBudgetRewardsUsd ?? data.totalBudgetRewardsClaimedUsd ?? 0
  );

  const rawReferrer = data.referredByPublisherId ?? data.referredBy;
  const referrerRef =
    typeof rawReferrer === "string" && rawReferrer.trim()
      ? rawReferrer.trim().replace(/^ref_/i, "")
      : null;

  return {
    uid: safeUid,
    telegram_user_id: safeUid,
    telegramId: safeUid,
    username: String(data.username || "").trim(),
    firstName: String(data.firstName || "").trim(),
    lastName: String(data.lastName || "").trim(),
    languageCode: String(data.languageCode || "en").trim(),
    email: String(data.email || "").trim(),
    name: String(data.name || fullName || data.firstName || "مستخدم").trim(),
    role,
    isAdmin,
    balanceUsd,
    advertiserBalance: balanceUsd,
    pendingEarningsUsd,
    availableEarningsUsd,
    publisherBalance: availableEarningsUsd,
    totalSpentUsd: roundMoney(data.totalSpentUsd ?? 0),
    totalEarnedUsd: roundMoney(data.totalEarnedUsd ?? 0),
    referralEarningsUsd,
    claimableBudgetRewardsUsd,
    claimedBudgetRewardsUsd,
    totalBudgetRewardsClaimedUsd: claimedBudgetRewardsUsd,
    referredByPublisherId: referrerRef,
    referredBy: referrerRef,
    trc20WalletAddress:
      typeof data.trc20WalletAddress === "string" ? data.trc20WalletAddress.trim() : "",
    referralCode: String(data.referralCode || safeUid).trim(),
    favoriteChannels: Array.isArray(data.favoriteChannels)
      ? data.favoriteChannels.map((id) => String(id))
      : [],
    createdAt: data.createdAt || nowIso,
    updatedAt: data.updatedAt || nowIso
  };
}

// دالة متوافقة مع الاستدعاء القديم createUserSchema(telegramUser, referrerId)
export function createUserSchema(telegramUser, referrerId = null) {
  const uid = String(telegramUser?.id ?? "").trim();
  const cleanRef = referrerId ? String(referrerId).trim().replace(/^ref_/i, "") : null;
  return createUserRecord(uid, {
    telegram_user_id: uid,
    telegramId: uid,
    username: telegramUser?.username || "",
    firstName: telegramUser?.first_name || "User",
    lastName: telegramUser?.last_name || "",
    languageCode: telegramUser?.language_code || "en",
    referredBy: cleanRef,
    referredByPublisherId: cleanRef
  });
}

// نموذج سجل القناة المكتشفة مؤقتاً عبر my_chat_member قبل التأكيد النهائي (يحافظ على photoUrl)
export function createDetectedChannelRecord(input = {}) {
  const now = Date.now();
  const subscribers = Number(input.subscribers ?? input.memberCount ?? 0);
  const chatId = String(input.chatId ?? input.chat_id ?? "").trim();
  const cleanUsername = String(input.username || "").replace(/^@/, "").trim();
  const ownerId = String(
    input.discoveredByUserId ?? input.ownerId ?? input.ownerTelegramId ?? input.actorUserId ?? ""
  ).trim();
  const hasAdmin = Boolean(input.botHasAdmin ?? input.botIsAdmin ?? true);
  const preservedPhotoUrl = String(input.photoUrl ?? input.photo ?? "").trim();

  return {
    id: input.id || (chatId ? `${ownerId || "anon"}_${chatId}` : ""),
    chatId,
    username: cleanUsername,
    title: String(input.title || cleanUsername || chatId || ""),
    photoUrl: preservedPhotoUrl,
    subscribers: Number.isFinite(subscribers) ? subscribers : 0,
    ownerId,
    ownerTelegramId: ownerId,
    discoveredByUserId: ownerId,
    botHasAdmin: hasAdmin,
    botIsAdmin: hasAdmin,
    permissionsVerified: Boolean(input.permissionsVerified ?? hasAdmin),
    discoveryStatus: input.discoveryStatus || CHANNEL_DISCOVERY_STATUS.DETECTED,
    currentStep: Number(input.currentStep || CHANNEL_ONBOARDING_STEPS.CONFIGURE_CHANNEL),
    detectedAt: input.detectedAt ?? now,
    updatedAt: input.updatedAt ?? now
  };
}

// نموذج بيانات القناة في TG Ads (موحّد ومتوافق مع الاستدعاءات القديمة والجديدة والخطوات الثلاث ويحفظ photoUrl)
export function createChannelSchema(input = {}) {
  const subscribers = Number(input.subscribers ?? 0);
  const rawCpm = Number(input.cpmPrice ?? CONFIG.MIN_CPM_PRICE);
  const cpmPrice = roundMoney(
    Math.min(
      CONFIG.MAX_CPM_PRICE,
      Math.max(
        CONFIG.MIN_CPM_PRICE,
        Number.isFinite(rawCpm) ? rawCpm : CONFIG.MIN_CPM_PRICE
      )
    )
  );
  const isAutoApproved = subscribers > CONFIG.AUTO_APPROVE_SUBSCRIBERS;
  const ownerId = String(input.ownerId ?? input.ownerTelegramId ?? "").trim();
  const matchedLanguage = resolveChannelLanguage(input.language);
  const matchedCategory = resolveChannelCategory(input.category);
  const preservedPhotoUrl = String(input.photoUrl ?? input.photo ?? "").trim();

  const botHasAdmin = Boolean(input.botHasAdmin ?? input.botIsAdmin ?? true);
  const promoPostSent = Boolean(input.promoPostSent ?? input.welcomePostSent ?? false);
  const onboardingStep = Number(
    input.onboardingStep ?? CHANNEL_ONBOARDING_STEPS.CONFIRM_REGISTRATION
  );

  return {
    chatId: String(input.chatId ?? "").trim(),
    username: String(input.username || "").replace(/^@/, "").trim(),
    title: String(input.title || "").trim(),
    photoUrl: preservedPhotoUrl,
    subscribers: Number.isFinite(subscribers) ? subscribers : 0,
    ownerId,
    ownerTelegramId: ownerId,
    cpmPrice,
    language: matchedLanguage,
    category: matchedCategory,
    status:
      input.status ||
      (isAutoApproved ? CHANNEL_STATUS.APPROVED : CHANNEL_STATUS.PENDING_ADMIN),
    onboardingStep,
    botHasAdmin,
    botIsAdmin: botHasAdmin,
    permissionsVerified: Boolean(input.permissionsVerified ?? botHasAdmin),
    discoveredViaEvent: Boolean(input.discoveredViaEvent ?? false),
    promoPostSent,
    welcomePostSent: promoPostSent,
    promoMessageId: input.promoMessageId ?? null,
    totalViewsDelivered: Number(input.totalViewsDelivered || 0),
    totalEarned: roundMoney(input.totalEarned ?? 0),
    createdAt: input.createdAt ?? Date.now(),
    updatedAt: input.updatedAt ?? Date.now()
  };
}

// نموذج بيانات الحملة الإعلانية (موحّد ومتوافق مع الاستدعاءات القديمة والجديدة وحقول مكافأة الميزانية)
export function createCampaignSchema(input = {}) {
  const cleanBudget = roundMoney(input.budgetUsd ?? input.budget ?? input.totalBudget ?? 0);
  const spentBudget = roundMoney(input.spentUsd ?? input.spentBudget ?? input.spentAmount ?? 0);
  const remainingBudget = roundMoney(
    input.remainingBudgetUsd ??
      input.remainingBudget ??
      Math.max(0, cleanBudget - spentBudget)
  );
  const openTargeting = Boolean(
    (input.targeting?.openTargeting ?? input.openTargeting) &&
      cleanBudget > CONFIG.OPEN_TARGETING_MIN_BUDGET
  );
  const advertiserId = String(
    input.advertiserId ?? input.advertiserTelegramId ?? ""
  ).trim();
  const adText = String(input.adText ?? input.postText ?? input.content ?? "");
  const specificChannelIds = Array.isArray(input.targeting?.specificChannelIds)
    ? input.targeting.specificChannelIds
    : Array.isArray(input.selectedChannelIds)
      ? input.selectedChannelIds
      : [];

  const rewardCalc = calculateBudgetReward(
    cleanBudget,
    spentBudget,
    input.budgetExhausted
  );

  const validRewardStatuses = Object.values(BUDGET_REWARD_STATUS);
  const rewardRate = roundExact(
    input.budgetRewardRate ?? input.rewardRate ?? rewardCalc.rewardRate,
    4
  );
  const rewardPercentage = Number(
    input.budgetRewardPercentage ??
      input.rewardPercentage ??
      Math.round(rewardRate * 100)
  );
  const rewardAmountUsd = roundMoney(
    input.budgetRewardAmountUsd ??
      input.rewardAmountUsd ??
      roundMoney(cleanBudget * rewardRate)
  );

  let rewardStatus = input.budgetRewardStatus ?? input.rewardStatus;
  if (!validRewardStatuses.includes(rewardStatus)) {
    if (input.budgetRewardClaimed || input.rewardClaimed || input.claimedAt) {
      rewardStatus = BUDGET_REWARD_STATUS.CLAIMED;
    } else if (rewardCalc.budgetExhausted) {
      rewardStatus = BUDGET_REWARD_STATUS.CLAIMABLE;
    } else {
      rewardStatus = BUDGET_REWARD_STATUS.PENDING;
    }
  }

  const rewardClaimed =
    rewardStatus === BUDGET_REWARD_STATUS.CLAIMED ||
    Boolean(input.budgetRewardClaimed ?? input.rewardClaimed ?? false);

  return {
    advertiserId,
    advertiserTelegramId: advertiserId,
    title: String(input.title || "").trim(),
    adText,
    postText: adText,
    content: adText,
    mediaUrl: String(input.mediaUrl || ""),
    mediaType: String(input.mediaType || "none"),
    buttonText: String(input.buttonText || "Open"),
    buttonUrl: String(input.buttonUrl || ""),
    budget: cleanBudget,
    budgetUsd: cleanBudget,
    totalBudget: cleanBudget,
    remainingBudget,
    remainingBudgetUsd: remainingBudget,
    spentBudget,
    spentUsd: spentBudget,
    spentAmount: spentBudget,
    budgetRewardTierId: String(input.budgetRewardTierId || rewardCalc.tierId),
    budgetRewardRate: rewardRate,
    budgetRewardPercentage: rewardPercentage,
    budgetRewardAmountUsd: rewardAmountUsd,
    budgetRewardStatus: rewardStatus,
    budgetRewardClaimed: rewardClaimed,
    budgetRewardClaimedAt: input.budgetRewardClaimedAt ?? input.rewardClaimedAt ?? null,
    budgetRewardClaimId: input.budgetRewardClaimId ?? input.rewardClaimId ?? null,
    targeting: {
      minPrice: Number(
        input.targeting?.minPrice ??
          input.targetPriceMin ??
          CONFIG.MIN_CPM_PRICE
      ),
      maxPrice: Number(
        input.targeting?.maxPrice ??
          input.targetPriceMax ??
          CONFIG.MAX_CPM_PRICE
      ),
      languages: Array.isArray(input.targeting?.languages)
        ? input.targeting.languages
        : input.targetLanguage &&
            input.targetLanguage !== "ALL" &&
            input.targetLanguage !== "all"
          ? [input.targetLanguage]
          : [],
      categories: Array.isArray(input.targeting?.categories)
        ? input.targeting.categories
        : input.targetCategory &&
            input.targetCategory !== "ALL" &&
            input.targetCategory !== "all"
          ? [input.targetCategory]
          : [],
      openTargeting,
      specificChannelIds
    },
    scheduleType: String(input.scheduleType || "immediate"),
    scheduledAt: input.scheduledAt ?? input.scheduleAt ?? null,
    status: String(input.status || CAMPAIGN_STATUS.ACTIVE),
    totalViews: Number(input.stats?.totalViews ?? input.totalViews ?? 0),
    stats: {
      totalViews: Number(input.stats?.totalViews ?? input.totalViews ?? 0),
      channelsPublished: Number(input.stats?.channelsPublished ?? 0),
      lastSyncAt: Number(input.stats?.lastSyncAt ?? Date.now())
    },
    createdAt: input.createdAt ?? Date.now(),
    updatedAt: input.updatedAt ?? Date.now()
  };
}

// نموذج سجل مطالبة مكافأة استهلاك الميزانية (budget_reward_claims)
export function createBudgetRewardClaimRecord(data = {}) {
  const nowIso = new Date().toISOString();
  const userId = String(
    data.userId ?? data.advertiserId ?? data.telegram_user_id ?? ""
  ).trim();
  const campaignId = String(data.campaignId ?? "").trim();
  const campaignBudgetUsd = roundMoney(
    data.campaignBudgetUsd ?? data.budgetUsd ?? data.budget ?? 0
  );
  const spentBudgetUsd = roundMoney(
    data.spentBudgetUsd ?? data.spentUsd ?? campaignBudgetUsd
  );

  const rewardCalc = calculateBudgetReward(
    campaignBudgetUsd,
    spentBudgetUsd,
    data.budgetExhausted ?? true
  );

  const rewardRate = roundExact(
    data.rewardRate ?? data.budgetRewardRate ?? rewardCalc.rewardRate,
    4
  );
  const rewardPercentage = Number(
    data.rewardPercentage ??
      data.budgetRewardPercentage ??
      Math.round(rewardRate * 100)
  );
  const rewardAmountUsd = roundMoney(
    data.rewardAmountUsd ??
      data.amountUsd ??
      roundMoney(campaignBudgetUsd * rewardRate)
  );

  const validStatuses = Object.values(BUDGET_REWARD_STATUS);
  const status = validStatuses.includes(data.status)
    ? data.status
    : BUDGET_REWARD_STATUS.CLAIMED;

  const claimedAt =
    status === BUDGET_REWARD_STATUS.CLAIMED
      ? data.claimedAt || nowIso
      : data.claimedAt || null;

  return {
    id: String(data.id || "").trim(),
    userId,
    advertiserId: userId,
    campaignId,
    campaignTitle: String(data.campaignTitle || "").trim(),
    campaignBudgetUsd,
    spentBudgetUsd,
    tierId: String(data.tierId || rewardCalc.tierId),
    rewardRate,
    rewardPercentage,
    rewardAmountUsd,
    amountUsd: rewardAmountUsd,
    status,
    creditedToWallet: String(data.creditedToWallet || "advertiser").trim(),
    transactionId: data.transactionId ? String(data.transactionId).trim() : null,
    notes: String(data.notes || ""),
    createdAt: data.createdAt || nowIso,
    updatedAt: data.updatedAt || nowIso,
    claimedAt
  };
}

// نموذج حجز الأرباح لدورة 24 ساعة
export function createEarningHoldRecord(data = {}) {
  const earnedAtDate = data.earnedAt ? new Date(data.earnedAt) : new Date();
  const safeEarnedAt = Number.isNaN(earnedAtDate.getTime())
    ? new Date()
    : earnedAtDate;
  const releaseAtDate = new Date(
    safeEarnedAt.getTime() +
      WALLET_CONSTANTS.EARNINGS_HOLD_HOURS * 60 * 60 * 1000
  );

  return {
    id: String(data.id || ""),
    userId: String(data.userId ?? "").trim(),
    sourceType: String(data.sourceType || "ad_payout"),
    sourceId: String(data.sourceId || ""),
    grossAmountUsd: roundMoney(data.grossAmountUsd),
    commissionPaidUsd: roundMoney(data.commissionPaidUsd ?? 0),
    netAmountUsd: roundMoney(data.netAmountUsd),
    released: Boolean(data.released ?? false),
    earnedAt: safeEarnedAt.toISOString(),
    releaseAt: data.releaseAt || releaseAtDate.toISOString(),
    releasedAt: data.releasedAt || null
  };
}

// نموذج المعاملة المالية
export function createTransactionRecord(data = {}) {
  const nowIso = new Date().toISOString();
  const amountUsd = roundMoney(data.amountUsd ?? data.amount ?? 0);
  const uid = String(data.userId ?? data.userTelegramId ?? "").trim();

  return {
    id: String(data.id || ""),
    userId: uid,
    userTelegramId: uid,
    walletType: String(data.walletType || "publisher"),
    type: String(data.type || TRANSACTION_TYPES.EARNING),
    status: String(data.status || TRANSACTION_STATUS.PENDING),
    amountUsd,
    feeUsd: roundMoney(data.feeUsd ?? 0),
    netAmountUsd: roundMoney(data.netAmountUsd ?? amountUsd),
    network: data.network || null,
    address: data.address || null,
    txid: data.txid || data.referenceId || null,
    campaignId: data.campaignId || null,
    rewardClaimId: data.rewardClaimId || null,
    fromUserId: data.fromUserId || null,
    notes: String(data.notes || ""),
    createdAt: data.createdAt || nowIso,
    updatedAt: data.updatedAt || nowIso
  };
}

// نموذج طلب السحب
export function createWithdrawalRequestRecord(data = {}) {
  const nowIso = new Date().toISOString();
  const amountUsd = roundMoney(data.amountUsd);
  const feeUsd = roundMoney(data.feeUsd ?? WALLET_CONSTANTS.WITHDRAWAL_FEE_USD);
  const netAmountUsd = roundMoney(data.netAmountUsd ?? Math.max(0, amountUsd - feeUsd));
  const step = WITHDRAWAL_STEPS.includes(data.step) ? data.step : "submitted";
  const cleanAddress =
    typeof data.trc20Address === "string" ? data.trc20Address.trim() : "";

  return {
    id: String(data.id || ""),
    userId: String(data.userId ?? "").trim(),
    amountUsd,
    feeUsd,
    netAmountUsd,
    network: WALLET_CONSTANTS.WITHDRAWAL_NETWORK,
    trc20Address: cleanAddress,
    status: String(data.status || TRANSACTION_STATUS.PENDING),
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
    adminNote: String(data.adminNote || ""),
    createdAt: data.createdAt || nowIso,
    updatedAt: data.updatedAt || nowIso
  };
}

// نموذج تذكرة الدعم الفني الموحد (support_tickets)
export function createSupportTicketSchema(input = {}) {
  const nowIso = new Date().toISOString();
  const userId = String(input.userId ?? input.telegram_user_id ?? "").trim();
  const cleanUsername = String(input.username || "").replace(/^@/, "").trim();
  const cleanName = String(
    input.name ||
      [input.firstName, input.lastName].filter(Boolean).join(" ").trim() ||
      cleanUsername ||
      userId ||
      "مستخدم"
  ).trim();
  const message = String(input.message ?? input.text ?? "").trim().slice(0, 2000);
  const rawAdminReply =
    typeof input.adminReply === "string" ? input.adminReply.trim().slice(0, 2000) : "";

  const normalizedReplies = Array.isArray(input.replies)
    ? input.replies
        .filter((r) => r && typeof r === "object")
        .map((r) => ({
          id: String(r.id || `rep_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`),
          sender: String(r.sender || r.senderRole || "admin").trim(),
          senderId: r.senderId ? String(r.senderId).trim() : null,
          senderName: String(r.senderName || "الإدارة").trim(),
          message: String(r.message ?? r.text ?? "").trim().slice(0, 2000),
          createdAt: r.createdAt || nowIso
        }))
        .filter((r) => r.message.length > 0)
    : [];

  if (rawAdminReply && normalizedReplies.length === 0) {
    normalizedReplies.push({
      id: `rep_${Date.now()}`,
      sender: "admin",
      senderId: input.repliedBy ? String(input.repliedBy).trim() : null,
      senderName: String(input.repliedByName || "الإدارة").trim(),
      message: rawAdminReply,
      createdAt: input.repliedAt || input.updatedAt || nowIso
    });
  }

  const hasReplies = normalizedReplies.length > 0 || Boolean(rawAdminReply);
  const status =
    input.status === SUPPORT_TICKET_STATUS.REPLIED ||
    input.status === SUPPORT_TICKET_STATUS.OPEN
      ? input.status
      : hasReplies
        ? SUPPORT_TICKET_STATUS.REPLIED
        : SUPPORT_TICKET_STATUS.OPEN;

  return {
    id: String(input.id || "").trim(),
    userId,
    username: cleanUsername,
    name: cleanName,
    message,
    status,
    adminReply: rawAdminReply || normalizedReplies[normalizedReplies.length - 1]?.message || "",
    replies: normalizedReplies,
    createdAt: input.createdAt || nowIso,
    updatedAt: input.updatedAt || nowIso
  };
}

// جلب سجل المستخدم بواسطة telegram_user_id بشكل آمن
export async function getUserByTelegramId(telegramUserId) {
  try {
    const uid = String(telegramUserId ?? "").trim();
    if (!uid) return null;

    const snap = await db.collection(Collections.USERS).doc(uid).get();
    if (!snap.exists) return null;
    return snap.data() || null;
  } catch (error) {
    console.error("[Firestore getUserByTelegramId Error]:", error);
    return null;
  }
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
    const nowIso = new Date().toISOString();

    const profileUpdates = {
      uid,
      telegram_user_id: uid,
      telegramId: uid,
      username: tgUser.username || "",
      firstName: tgUser.first_name || "",
      lastName: tgUser.last_name || "",
      languageCode: tgUser.language_code || "en",
      updatedAt: nowIso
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
        telegram_user_id: uid,
        telegramId: uid,
        username: tgUser.username || "",
        firstName: tgUser.first_name || "",
        lastName: tgUser.last_name || "",
        languageCode: tgUser.language_code || "en",
        createdAt: nowIso,
        updatedAt: nowIso
      });

      await userRef.set(baseRecord);
      return baseRecord;
    }

    await userRef.update(profileUpdates);
    return { ...snapshot.data(), ...profileUpdates };
  } catch (error) {
    console.error("[Firestore upsertTelegramUser Error]:", error);
    throw error;
  }
}

// تسجيل الأحداث الأمنية والإدارية في Firestore لمنصة TG Ads
export async function logSecurityEvent(eventType, details = {}) {
  try {
    const actorId = details?.userId ?? details?.adminId ?? details?.telegram_user_id ?? null;
    await db.collection(Collections.AUDIT_LOGS).add({
      platform: "TG Ads",
      eventType: String(eventType || "UNKNOWN_EVENT"),
      actorTelegramId: actorId ? String(actorId).trim() : null,
      ip: details?.ip ? String(details.ip) : null,
      path: details?.path ? String(details.path) : null,
      details: details ?? {},
      createdAt: new Date().toISOString(),
      timestamp: FieldValue.serverTimestamp()
    });
  } catch (error) {
    console.error("[Audit Log Error]:", error);
  }
}
