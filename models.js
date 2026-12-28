// models.js
import { config, BOT_USERNAME, BOT_LINK } from "./config/envConfig.js";

// الثوابت والقواعد المعتمدة في منصة TG Ads والمحفظة
export const CONFIG = {
  BOT_USERNAME,
  BOT_LINK,
  MIN_CPM_PRICE: config.minCpmPrice,
  MAX_CPM_PRICE: config.maxCpmPrice,
  AUTO_APPROVE_SUBSCRIBERS: config.autoApproveSubscribers,
  OPEN_TARGETING_MIN_BUDGET: config.openTargetingMinBudget,
  REFERRAL_COMMISSION_RATE: config.referralCommissionRate,
  MIN_DEPOSIT: config.minDepositUsd,
  MIN_WITHDRAWAL: config.minWithdrawalUsd,
  WITHDRAWAL_FEE: config.withdrawalFeeUsd,
  CHANNEL_POLL_INTERVAL_MS: config.channelPollIntervalMs,
  INIT_DATA_MAX_AGE_SECONDS: config.initDataMaxAgeSeconds,
  CHANNEL_SYNC_INTERVAL_HOURS: 24
};

export const WALLET_CONSTANTS = {
  DEPOSIT_NETWORK: config.depositNetwork,
  WITHDRAWAL_NETWORK: config.withdrawalNetwork,
  DEPOSIT_ADDRESS: config.depositAddress,
  MIN_DEPOSIT_USD: CONFIG.MIN_DEPOSIT,
  MIN_WITHDRAWAL_USD: CONFIG.MIN_WITHDRAWAL,
  WITHDRAWAL_FEE_USD: CONFIG.WITHDRAWAL_FEE,
  EARNINGS_HOLD_HOURS: config.earningsHoldHours,
  REFERRAL_COMMISSION_RATE: CONFIG.REFERRAL_COMMISSION_RATE,
  PLATFORM_FEE_PERCENT: config.platformFeePercent,
  PLATFORM_FEE_RATE: config.platformFeeRate,
  RECENT_TRANSACTIONS_LIMIT: 10
};

export const BUDGET_REWARD_TIERS = [
  { id: "tier_starter", minBudgetUsd: 0, maxBudgetUsd: 100, rate: 0.05, percentage: 5 },
  { id: "tier_growth", minBudgetUsd: 100, maxBudgetUsd: 1000, rate: 0.1, percentage: 10 },
  { id: "tier_scale", minBudgetUsd: 1000, maxBudgetUsd: null, rate: 0.2, percentage: 20 }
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
  BOT_REMOVED: "bot_removed",
  ARCHIVED: "archived"
};

export const CHANNEL_SYNC_STATUS = {
  OK: "ok",
  PENDING: "pending",
  BOT_REMOVED: "bot_removed",
  NOT_FOUND: "not_found",
  ERROR: "error"
};

export const CAMPAIGN_STATUS = {
  DRAFT: "draft",
  SCHEDULED: "scheduled",
  ACTIVE: "active",
  PAUSED: "paused",
  COMPLETED: "completed",
  ENDED: "ended"
};

export const CAMPAIGN_FORMATS = {
  STANDARD: "standard",
  QUICK_AD: "quick_ad"
};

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

function safeJsonParse(rawValue, fallback) {
  if (rawValue === null || rawValue === undefined) return fallback;
  if (typeof rawValue === "object") return rawValue;
  if (typeof rawValue !== "string") return fallback;
  const trimmed = rawValue.trim();
  if (!trimmed) return fallback;
  try {
    return JSON.parse(trimmed);
  } catch {
    return fallback;
  }
}

function toIsoOrNull(value) {
  if (!value) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  const num = Number(value);
  if (Number.isFinite(num) && num > 0) {
    const date = new Date(num);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function toTimestampMs(value) {
  if (value === null || value === undefined || value === "") return 0;
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? value : 0;
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? 0 : value.getTime();
  }
  const num = Number(value);
  if (Number.isFinite(num) && num > 0) return num;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function parseOptionalBoolean(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (value === 1) return true;
    if (value === 0) return false;
    return null;
  }
  const normalized = String(value).trim().toLowerCase();
  if (normalized === "true" || normalized === "t" || normalized === "1" || normalized === "yes") {
    return true;
  }
  if (normalized === "false" || normalized === "f" || normalized === "0" || normalized === "no") {
    return false;
  }
  return null;
}

function normalizeChannelStatusValue(rawStatus) {
  const normalized = String(rawStatus || "").trim().toLowerCase();
  if (!normalized) return null;
  if (Object.values(CHANNEL_STATUS).includes(normalized)) {
    return normalized;
  }
  return null;
}

export function normalizeCampaignFormat(rawFormat) {
  const normalized = String(rawFormat || "")
    .trim()
    .toLowerCase()
    .replace(/-/g, "_");
  if (normalized === CAMPAIGN_FORMATS.QUICK_AD) {
    return CAMPAIGN_FORMATS.QUICK_AD;
  }
  return CAMPAIGN_FORMATS.STANDARD;
}

function normalizePreviewPayload(rawPayload) {
  const parsed = safeJsonParse(rawPayload, null);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  return parsed;
}

export async function logSecurityEvent(eventType, details = {}) {
  try {
    const safeEventType = String(eventType || "unknown_security_event").trim();
    const safeDetails =
      details && typeof details === "object" && !Array.isArray(details)
        ? details
        : { value: details };
    const payload = {
      timestamp: new Date().toISOString(),
      platform: "TG Ads",
      eventType: safeEventType,
      ...safeDetails
    };
    console.warn("[TG Ads SECURITY_EVENT]", JSON.stringify(payload));
  } catch (err) {
    try {
      console.warn("[TG Ads SECURITY_EVENT_LOG_ERROR]", err?.message || String(err));
    } catch (_) {
      // تجاهل أي خطأ أثناء التسجيل لضمان عدم إيقاف التنفيذ
    }
  }
}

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

function normalizeSyncStatus(rawStatus, isBotAdmin = true, channelStatus = null) {
  const normalizedStatus = normalizeChannelStatusValue(channelStatus);
  const val = String(rawStatus || "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");

  if (Object.values(CHANNEL_SYNC_STATUS).includes(val)) {
    if (val === CHANNEL_SYNC_STATUS.BOT_REMOVED && isBotAdmin === true) {
      return CHANNEL_SYNC_STATUS.OK;
    }
    return val;
  }
  if (val === "removed" || val === "kicked" || val === "left") {
    return isBotAdmin === true ? CHANNEL_SYNC_STATUS.OK : CHANNEL_SYNC_STATUS.BOT_REMOVED;
  }
  if (val === "permission_lost") {
    if (normalizedStatus === CHANNEL_STATUS.APPROVED && isBotAdmin !== false) {
      return CHANNEL_SYNC_STATUS.OK;
    }
    return isBotAdmin === true ? CHANNEL_SYNC_STATUS.OK : CHANNEL_SYNC_STATUS.BOT_REMOVED;
  }
  if (val === "notfound" || val === "chat_not_found") {
    return CHANNEL_SYNC_STATUS.NOT_FOUND;
  }
  if (val === "failed") {
    return CHANNEL_SYNC_STATUS.ERROR;
  }
  if (normalizedStatus === CHANNEL_STATUS.ARCHIVED) {
    return isBotAdmin === false ? CHANNEL_SYNC_STATUS.BOT_REMOVED : CHANNEL_SYNC_STATUS.OK;
  }
  return isBotAdmin !== false ? CHANNEL_SYNC_STATUS.OK : CHANNEL_SYNC_STATUS.BOT_REMOVED;
}

export function buildBotStartChannelUrl(botUsername = CONFIG.BOT_USERNAME, startParam = "") {
  const cleanBot = String(botUsername || CONFIG.BOT_USERNAME)
    .replace(/^@/, "")
    .trim();
  const baseUrl = `https://t.me/${cleanBot}?startchannel=true`;
  if (!startParam) return baseUrl;
  return `${baseUrl}&admin=post_messages+edit_messages+delete_messages`;
}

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

export function calculatePublisherCommission(
  grossAmount,
  platformFeeRate = WALLET_CONSTANTS.PLATFORM_FEE_RATE
) {
  const grossAmountUsd = roundMoney(Math.max(0, Number(grossAmount) || 0));
  const rawRate = Number(platformFeeRate);
  const safeRate =
    Number.isFinite(rawRate) && rawRate >= 0 && rawRate < 1
      ? rawRate
      : WALLET_CONSTANTS.PLATFORM_FEE_RATE;
  const platformFeeUsd = roundMoney(grossAmountUsd * safeRate);
  const netAmountUsd = roundMoney(Math.max(0, grossAmountUsd - platformFeeUsd));

  return {
    grossAmountUsd,
    platformFeeUsd,
    netAmountUsd
  };
}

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
    /^[0-9]{6,32}$/.test(trimmed) ||
    /^[a-zA-Z0-9_-]{16,128}$/.test(trimmed)
  );
}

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

export function mapUserRow(row) {
  if (!row) return null;
  const uid = String(row.telegram_user_id || "").trim();
  const parsedFavs = safeJsonParse(row.favorite_channels, []);
  const favs = Array.isArray(row.favorite_channels)
    ? row.favorite_channels
    : Array.isArray(parsedFavs)
      ? parsedFavs
      : [];
  return createUserRecord(uid, {
    telegram_user_id: uid,
    telegramId: uid,
    username: row.username || "",
    firstName: row.first_name || "",
    lastName: row.last_name || "",
    name: row.name || "",
    languageCode: row.language_code || "en",
    email: row.email || "",
    role: row.role || USER_ROLES.USER,
    isAdmin: Boolean(row.is_admin),
    balanceUsd: Number(row.balance_usd ?? 0),
    pendingEarningsUsd: Number(row.pending_earnings_usd ?? 0),
    availableEarningsUsd: Number(row.available_earnings_usd ?? 0),
    totalSpentUsd: Number(row.total_spent_usd ?? 0),
    totalEarnedUsd: Number(row.total_earned_usd ?? 0),
    referralEarningsUsd: Number(row.referral_earnings_usd ?? 0),
    claimableBudgetRewardsUsd: Number(row.claimable_budget_rewards_usd ?? 0),
    claimedBudgetRewardsUsd: Number(row.claimed_budget_rewards_usd ?? 0),
    referredByPublisherId: row.referred_by_publisher_id || null,
    referredBy: row.referred_by_publisher_id || null,
    trc20WalletAddress: row.trc20_wallet_address || "",
    referralCode: row.referral_code || uid,
    favoriteChannels: favs,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at
  });
}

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
  const rawPhotoUniqueId = input.photoUniqueId ?? input.photo_unique_id;
  const photoUniqueId =
    rawPhotoUniqueId === null || rawPhotoUniqueId === undefined
      ? null
      : String(rawPhotoUniqueId).trim() || null;

  return {
    id: input.id || (chatId ? `${ownerId || "anon"}_${chatId}` : ""),
    chatId,
    username: cleanUsername,
    title: String(input.title || cleanUsername || chatId || ""),
    photoUrl: preservedPhotoUrl,
    photoUniqueId,
    photo_unique_id: photoUniqueId,
    subscribers: Number.isFinite(subscribers) ? subscribers : 0,
    ownerId,
    ownerTelegramId: ownerId,
    discoveredByUserId: ownerId,
    botHasAdmin: hasAdmin,
    botIsAdmin: hasAdmin,
    isBotAdmin: hasAdmin,
    permissionsVerified: Boolean(input.permissionsVerified ?? hasAdmin),
    discoveryStatus: input.discoveryStatus || CHANNEL_DISCOVERY_STATUS.DETECTED,
    currentStep: Number(input.currentStep || CHANNEL_ONBOARDING_STEPS.CONFIGURE_CHANNEL),
    detectedAt: input.detectedAt ?? now,
    updatedAt: input.updatedAt ?? now
  };
}

export function createChannelSchema(input = {}) {
  const subscribers = Math.max(0, Number(input.subscribers ?? 0) || 0);
  const subscribersPrev24h = Math.max(
    0,
    Number(input.subscribersPrev24h ?? input.subscribers_prev_24h ?? subscribers) || 0
  );
  const subscribersDelta24h =
    input.subscribersDelta24h !== undefined || input.subscribers_delta_24h !== undefined
      ? Number(input.subscribersDelta24h ?? input.subscribers_delta_24h) || 0
      : subscribers - subscribersPrev24h;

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
  const preservedPhotoUrl = String(input.photoUrl ?? input.photo ?? input.photo_url ?? "").trim();
  const rawPhotoUniqueId = input.photoUniqueId ?? input.photo_unique_id;
  const photoUniqueId =
    rawPhotoUniqueId === null || rawPhotoUniqueId === undefined
      ? null
      : String(rawPhotoUniqueId).trim() || null;

  const explicitBotAdmin = [
    parseOptionalBoolean(input.is_bot_admin),
    parseOptionalBoolean(input.isBotAdmin),
    parseOptionalBoolean(input.botHasAdmin),
    parseOptionalBoolean(input.botIsAdmin)
  ].find((v) => v !== null);
  const explicitPermissionsVerified = parseOptionalBoolean(
    input.permissionsVerified ?? input.permissions_verified
  );

  const botHasAdmin =
    explicitBotAdmin !== null
      ? explicitBotAdmin
      : explicitPermissionsVerified !== null
        ? explicitPermissionsVerified
        : true;

  const promoPostSent = Boolean(input.promoPostSent ?? input.welcomePostSent ?? false);
  const onboardingStep = Number(
    input.onboardingStep ?? CHANNEL_ONBOARDING_STEPS.CONFIRM_REGISTRATION
  );
  const deletedAt = toIsoOrNull(input.deletedAt ?? input.deleted_at ?? null);
  const lastSyncedAt = toIsoOrNull(input.lastSyncedAt ?? input.last_synced_at ?? null);

  const requestedStatus = normalizeChannelStatusValue(input.status);
  const resolvedStatus = deletedAt
    ? CHANNEL_STATUS.ARCHIVED
    : requestedStatus ||
      (isAutoApproved ? CHANNEL_STATUS.APPROVED : CHANNEL_STATUS.PENDING_ADMIN);

  const syncStatus = normalizeSyncStatus(
    input.syncStatus ?? input.sync_status,
    botHasAdmin,
    resolvedStatus
  );
  const rawLastSyncError =
    input.lastSyncError ?? input.last_sync_error ?? input.syncError ?? input.errorMessage ?? null;
  const lastSyncError =
    rawLastSyncError === null || rawLastSyncError === undefined
      ? null
      : String(rawLastSyncError).trim() || null;

  const permissionsVerified =
    explicitPermissionsVerified !== null
      ? explicitPermissionsVerified || (resolvedStatus === CHANNEL_STATUS.APPROVED && botHasAdmin)
      : botHasAdmin;

  return {
    id: String(input.id || input.chatId || "").trim(),
    chatId: String(input.chatId ?? "").trim(),
    username: String(input.username || "").replace(/^@/, "").trim(),
    title: String(input.title || "").trim(),
    photoUrl: preservedPhotoUrl,
    photo_url: preservedPhotoUrl,
    photoUniqueId,
    photo_unique_id: photoUniqueId,
    subscribers: Number.isFinite(subscribers) ? subscribers : 0,
    subscribersPrev24h,
    subscribers_prev_24h: subscribersPrev24h,
    subscribersDelta24h,
    subscribers_delta_24h: subscribersDelta24h,
    lastSyncedAt,
    last_synced_at: lastSyncedAt,
    isBotAdmin: botHasAdmin,
    is_bot_admin: botHasAdmin,
    syncStatus,
    sync_status: syncStatus,
    lastSyncError,
    last_sync_error: lastSyncError,
    deletedAt,
    deleted_at: deletedAt,
    isArchived: Boolean(deletedAt || resolvedStatus === CHANNEL_STATUS.ARCHIVED),
    ownerId,
    ownerTelegramId: ownerId,
    cpmPrice,
    language: matchedLanguage,
    category: matchedCategory,
    status: resolvedStatus,
    onboardingStep,
    botHasAdmin,
    botIsAdmin: botHasAdmin,
    permissionsVerified,
    discoveredViaEvent: Boolean(input.discoveredViaEvent ?? false),
    promoPostSent,
    welcomePostSent: promoPostSent,
    promoMessageId: input.promoMessageId ?? null,
    rejectionReason: input.rejectionReason || null,
    totalViewsDelivered: Number(input.totalViewsDelivered || 0),
    totalEarned: roundMoney(input.totalEarned ?? 0),
    createdAt: Number(input.createdAt ?? Date.now()),
    updatedAt: Number(input.updatedAt ?? Date.now())
  };
}

export function mapChannelRow(row) {
  if (!row) return null;

  const isBotAdminFlag = parseOptionalBoolean(row.is_bot_admin);
  const botHasAdminFlag = parseOptionalBoolean(row.bot_has_admin);
  const botIsAdminFlag = parseOptionalBoolean(row.bot_is_admin);
  const permissionsVerifiedFlag = parseOptionalBoolean(row.permissions_verified);

  const rawStatus = normalizeChannelStatusValue(row.status);
  const deletedAt = toIsoOrNull(row.deleted_at);
  const lastSyncedAt = toIsoOrNull(row.last_synced_at);

  const createdAtMs = toTimestampMs(row.created_at);
  const updatedAtMs = toTimestampMs(row.updated_at);
  const lastSyncedAtMs = toTimestampMs(row.last_synced_at);
  const latestActivityMs = Math.max(updatedAtMs, lastSyncedAtMs, createdAtMs);

  const adminFlags = [isBotAdminFlag, botHasAdminFlag, botIsAdminFlag].filter(
    (v) => v !== null
  );
  const hasAnyTrueAdminFlag = adminFlags.includes(true);
  const hasAnyFalseAdminFlag = adminFlags.includes(false);

  let botHasAdmin;
  if (adminFlags.length > 0) {
    if (hasAnyTrueAdminFlag && hasAnyFalseAdminFlag) {
      // إذا تعارضت الأعلام القديمة والجديدة، لا نسقط القناة المعتمدة أو المؤكدة حديثاً
      const isStaleFalse =
        lastSyncedAtMs > 0 && updatedAtMs > 0 && lastSyncedAtMs < updatedAtMs;
      const normalizedSync = String(row.sync_status || "").trim().toLowerCase();
      const syncConfirmsOk = normalizedSync === CHANNEL_SYNC_STATUS.OK;
      if (
        syncConfirmsOk ||
        isStaleFalse ||
        rawStatus === CHANNEL_STATUS.APPROVED ||
        permissionsVerifiedFlag === true
      ) {
        botHasAdmin = true;
      } else {
        botHasAdmin = isBotAdminFlag ?? botHasAdminFlag ?? botIsAdminFlag;
      }
    } else {
      botHasAdmin = hasAnyTrueAdminFlag;
    }
  } else if (permissionsVerifiedFlag !== null) {
    botHasAdmin = permissionsVerifiedFlag;
  } else {
    botHasAdmin = rawStatus === CHANNEL_STATUS.APPROVED;
  }

  // الحفاظ على حالة القناة المعتمدة أو المؤرشفة من القلب الخاطئ إذا لم يكن هناك حذف فعلي
  let status;
  if (deletedAt) {
    status = CHANNEL_STATUS.ARCHIVED;
  } else if (rawStatus === CHANNEL_STATUS.ARCHIVED) {
    status = CHANNEL_STATUS.ARCHIVED;
  } else if (rawStatus) {
    status = rawStatus;
  } else {
    status = CHANNEL_STATUS.PENDING_ADMIN;
  }

  const permissionsVerified =
    permissionsVerifiedFlag === true
      ? true
      : permissionsVerifiedFlag === false
        ? botHasAdmin && status === CHANNEL_STATUS.APPROVED && latestActivityMs > 0
          ? true
          : false
        : botHasAdmin;

  const promoPostSent = Boolean(row.promo_post_sent);
  const subscribers = Number(row.subscribers || 0);
  const subscribersPrev24h = Number(row.subscribers_prev_24h ?? subscribers);
  const subscribersDelta24h =
    row.subscribers_delta_24h !== undefined && row.subscribers_delta_24h !== null
      ? Number(row.subscribers_delta_24h)
      : subscribers - subscribersPrev24h;
  const syncStatus = normalizeSyncStatus(row.sync_status, botHasAdmin, status);
  const photoUrl = String(row.photo_url ?? row.photoUrl ?? "").trim();
  const rawPhotoUniqueId = row.photo_unique_id ?? row.photoUniqueId;
  const photoUniqueId =
    rawPhotoUniqueId === null || rawPhotoUniqueId === undefined
      ? null
      : String(rawPhotoUniqueId).trim() || null;
  const rawLastSyncError = row.last_sync_error ?? row.lastSyncError;
  const lastSyncError =
    rawLastSyncError === null || rawLastSyncError === undefined
      ? null
      : String(rawLastSyncError).trim() || null;

  return {
    id: String(row.id),
    chatId: String(row.chat_id || row.id),
    username: row.username || "",
    title: row.title || "",
    photoUrl,
    photo_url: photoUrl,
    photoUniqueId,
    photo_unique_id: photoUniqueId,
    subscribers,
    subscribersPrev24h,
    subscribers_prev_24h: subscribersPrev24h,
    subscribersDelta24h,
    subscribers_delta_24h: subscribersDelta24h,
    lastSyncedAt,
    last_synced_at: lastSyncedAt,
    isBotAdmin: botHasAdmin,
    is_bot_admin: botHasAdmin,
    syncStatus,
    sync_status: syncStatus,
    lastSyncError,
    last_sync_error: lastSyncError,
    deletedAt,
    deleted_at: deletedAt,
    isArchived: Boolean(deletedAt || status === CHANNEL_STATUS.ARCHIVED),
    ownerId: row.owner_id || "",
    ownerTelegramId: row.owner_id || "",
    cpmPrice: roundMoney(row.cpm_price ?? CONFIG.MIN_CPM_PRICE),
    language: row.language || "ar",
    category: row.category || "other",
    status,
    onboardingStep: Number(row.onboarding_step || CHANNEL_ONBOARDING_STEPS.CONFIRM_REGISTRATION),
    botHasAdmin,
    botIsAdmin: botHasAdmin,
    permissionsVerified,
    discoveredViaEvent: Boolean(row.discovered_via_event ?? false),
    promoPostSent,
    welcomePostSent: promoPostSent,
    promoMessageId: row.promo_message_id ?? null,
    rejectionReason: row.rejection_reason || null,
    totalViewsDelivered: Number(row.total_views_delivered || 0),
    totalEarned: roundMoney(row.total_earned ?? 0),
    createdAt: createdAtMs,
    updatedAt: updatedAtMs
  };
}

export function createChannelSnapshotRecord(input = {}) {
  const subscribersCount = Math.max(
    0,
    Number(input.subscribersCount ?? input.subscribers_count ?? input.subscribers ?? 0) || 0
  );
  const subscribersDelta = Number(
    input.subscribersDelta ?? input.subscribers_delta ?? 0
  ) || 0;
  const isBotAdmin = Boolean(
    input.isBotAdmin ?? input.is_bot_admin ?? input.botHasAdmin ?? true
  );
  const syncStatus = normalizeSyncStatus(
    input.syncStatus ?? input.sync_status,
    isBotAdmin
  );
  const capturedAt = toIsoOrNull(input.capturedAt ?? input.captured_at) || new Date().toISOString();

  return {
    id: input.id ? String(input.id) : null,
    channelId: String(input.channelId ?? input.channel_id ?? "").trim(),
    title: String(input.title || "").trim(),
    username: String(input.username || "").replace(/^@/, "").trim(),
    subscribersCount,
    subscribersDelta,
    isBotAdmin,
    syncStatus,
    errorMessage: input.errorMessage ?? input.error_message ?? null,
    capturedAt
  };
}

export function mapChannelSnapshotRow(row) {
  if (!row) return null;
  return createChannelSnapshotRecord({
    id: row.id,
    channel_id: row.channel_id,
    title: row.title,
    username: row.username,
    subscribers_count: row.subscribers_count,
    subscribers_delta: row.subscribers_delta,
    is_bot_admin: row.is_bot_admin,
    sync_status: row.sync_status,
    error_message: row.error_message,
    captured_at: row.captured_at
  });
}

export function canArchiveOrDeleteChannel(channel, activeCampaignsCount = 0) {
  const count = Math.max(0, Number(activeCampaignsCount) || 0);
  if (!channel) {
    return { allowed: false, reason: "channel_not_found", activeCampaignsCount: 0 };
  }
  if (channel.deletedAt || channel.status === CHANNEL_STATUS.ARCHIVED) {
    return { allowed: false, reason: "already_archived", activeCampaignsCount: count };
  }
  if (count > 0) {
    return {
      allowed: false,
      reason: "active_campaigns_exist",
      activeCampaignsCount: count
    };
  }
  return { allowed: true, reason: null, activeCampaignsCount: 0 };
}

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

  const adFormat = normalizeCampaignFormat(
    input.adFormat ?? input.ad_format ?? input.campaignType ?? input.campaign_type
  );
  const targetUrl = String(
    input.targetUrl ?? input.target_url ?? input.buttonUrl ?? ""
  ).trim();
  const ctaKey = String(input.ctaKey ?? input.cta_key ?? "").trim();
  const previewPayload = normalizePreviewPayload(
    input.previewPayload ?? input.preview_payload ?? null
  );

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
    id: String(input.id || "").trim(),
    advertiserId,
    advertiserTelegramId: advertiserId,
    adFormat,
    ad_format: adFormat,
    campaignType: adFormat,
    campaign_type: adFormat,
    targetUrl,
    target_url: targetUrl,
    ctaKey,
    cta_key: ctaKey,
    previewPayload,
    preview_payload: previewPayload,
    title: String(input.title || "").trim(),
    adText,
    postText: adText,
    content: adText,
    mediaUrl: String(input.mediaUrl || ""),
    mediaType: String(input.mediaType || "none"),
    buttonText: String(input.buttonText || "Open"),
    buttonUrl: String(input.buttonUrl || targetUrl || ""),
    budget: cleanBudget,
    budgetUsd: cleanBudget,
    totalBudget: cleanBudget,
    remainingBudget,
    remainingBudgetUsd: remainingBudget,
    spentBudget,
    spentUsd: spentBudget,
    spentAmount: spentBudget,
    settled: Boolean(input.settled ?? false),
    settledRefundUsd: roundMoney(input.settledRefundUsd ?? 0),
    endedAt: input.endedAt ?? null,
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
      channelsPublished: Number(statsChannelsPublished(input)),
      lastSyncAt: Number(input.stats?.lastSyncAt ?? Date.now())
    },
    createdAt: Number(input.createdAt ?? Date.now()),
    updatedAt: Number(input.updatedAt ?? Date.now())
  };
}

function statsChannelsPublished(input) {
  return input.stats?.channelsPublished ?? 0;
}

export function mapCampaignRow(row) {
  if (!row) return null;
  const targeting = safeJsonParse(row.targeting, {});
  const stats = safeJsonParse(row.stats, {});
  const budgetUsd = roundMoney(row.budget_usd ?? 0);
  const spentUsd = roundMoney(row.spent_budget_usd ?? 0);
  const remainingBudgetUsd = roundMoney(row.remaining_budget_usd ?? 0);
  const totalViews = Number(row.total_views ?? stats.totalViews ?? 0);
  const adFormat = normalizeCampaignFormat(
    row.ad_format ?? row.campaign_type ?? CAMPAIGN_FORMATS.STANDARD
  );
  const targetUrl = String(row.target_url ?? row.button_url ?? "").trim();
  const ctaKey = String(row.cta_key ?? "").trim();
  const previewPayload = normalizePreviewPayload(row.preview_payload);

  return {
    id: String(row.id),
    advertiserId: String(row.advertiser_id || ""),
    advertiserTelegramId: String(row.advertiser_id || ""),
    adFormat,
    ad_format: adFormat,
    campaignType: adFormat,
    campaign_type: adFormat,
    targetUrl,
    target_url: targetUrl,
    ctaKey,
    cta_key: ctaKey,
    previewPayload,
    preview_payload: previewPayload,
    title: row.title || "",
    adText: row.ad_text || "",
    postText: row.ad_text || "",
    content: row.ad_text || "",
    mediaUrl: row.media_url || "",
    mediaType: row.media_type || "none",
    buttonText: row.button_text || "Open",
    buttonUrl: row.button_url || targetUrl || "",
    budget: budgetUsd,
    budgetUsd,
    totalBudget: budgetUsd,
    remainingBudget: remainingBudgetUsd,
    remainingBudgetUsd,
    spentBudget: spentUsd,
    spentUsd,
    spentAmount: spentUsd,
    settled: Boolean(row.settled ?? false),
    settledRefundUsd: roundMoney(row.settled_refund_usd ?? 0),
    endedAt: row.ended_at || null,
    budgetRewardTierId: row.budget_reward_tier_id || "tier_starter",
    budgetRewardRate: roundExact(row.budget_reward_rate ?? 0.05, 4),
    budgetRewardPercentage: Number(row.budget_reward_percentage ?? 5),
    budgetRewardAmountUsd: roundMoney(row.budget_reward_amount_usd ?? 0),
    budgetRewardStatus: row.budget_reward_status || BUDGET_REWARD_STATUS.PENDING,
    budgetRewardClaimed: Boolean(row.budget_reward_claimed),
    budgetRewardClaimedAt: row.budget_reward_claimed_at || null,
    budgetRewardClaimId: row.budget_reward_claim_id || null,
    targeting,
    scheduleType: row.schedule_type || "immediate",
    scheduledAt: row.scheduled_at ?? null,
    status: row.status || CAMPAIGN_STATUS.ACTIVE,
    totalViews,
    stats: {
      totalViews,
      channelsPublished: Number(stats.channelsPublished ?? 0),
      lastSyncAt: Number(stats.lastSyncAt ?? row.updated_at ?? Date.now())
    },
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0)
  };
}

export function mapPostLogRow(row) {
  if (!row) return null;
  const extra = safeJsonParse(row.extra, {});
  const views = Number(row.views ?? extra.countedViews ?? extra.trackedViews ?? 0);
  return {
    id: String(row.id),
    campaignId: String(row.campaign_id || ""),
    channelId: String(row.channel_id || ""),
    chatId: String(row.chat_id || ""),
    advertiserId: extra.advertiserId || "",
    advertiserTelegramId: extra.advertiserId || "",
    publisherId: extra.publisherId || "",
    publisherTelegramId: extra.publisherId || "",
    messageId: row.message_id ? Number(row.message_id) || row.message_id : null,
    cpmPrice: Number(extra.cpmPrice ?? CONFIG.MIN_CPM_PRICE),
    previousRunViews: Number(extra.previousRunViews ?? views),
    countedViews: views,
    trackedViews: views,
    settledAmount: roundMoney(row.earned_usd ?? extra.settledAmount ?? 0),
    unbilledCostUsd: Number(extra.unbilledCostUsd ?? 0),
    deletedFromChannel: Boolean(extra.deletedFromChannel ?? false),
    publishingStartedAt: extra.publishingStartedAt ?? null,
    status: row.status || "published",
    publishedAt: Number(extra.publishedAt ?? 0),
    lastCheckedAt: Number(extra.lastCheckedAt ?? 0),
    lastViewSyncAt: Number(extra.lastViewSyncAt ?? 0),
    removedAt: extra.removedAt ?? null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updatedAt: Number(extra.updatedAt ?? Date.now())
  };
}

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

export function mapBudgetRewardClaimRow(row) {
  if (!row) return null;
  return createBudgetRewardClaimRecord({
    id: row.id,
    userId: row.user_id,
    campaignId: row.campaign_id,
    campaignTitle: row.campaign_title,
    campaignBudgetUsd: row.campaign_budget_usd,
    spentBudgetUsd: row.spent_budget_usd,
    tierId: row.tier_id,
    rewardRate: row.reward_rate,
    rewardPercentage: row.reward_percentage,
    rewardAmountUsd: row.reward_amount_usd,
    status: row.status,
    creditedToWallet: row.credited_to_wallet,
    transactionId: row.transaction_id,
    notes: row.notes,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
    claimedAt: row.claimed_at instanceof Date ? row.claimed_at.toISOString() : row.claimed_at
  });
}

export function createEarningHoldRecord(data = {}) {
  const earnedAtDate = data.earnedAt ? new Date(data.earnedAt) : new Date();
  const safeEarnedAt = Number.isNaN(earnedAtDate.getTime())
    ? new Date()
    : earnedAtDate;
  const releaseAtDate = new Date(
    safeEarnedAt.getTime() +
      WALLET_CONSTANTS.EARNINGS_HOLD_HOURS * 60 * 60 * 1000
  );

  const rawGross =
    data.grossAmountUsd ??
    data.gross_amount_usd ??
    data.grossAmount ??
    data.gross_amount;
  const rawFee =
    data.platformFeeUsd ??
    data.platform_fee_usd ??
    data.platformFee ??
    data.platform_fee ??
    data.commissionPaidUsd ??
    data.commission_paid_usd;
  const rawNet =
    data.netAmountUsd ??
    data.net_amount_usd ??
    data.netAmount ??
    data.net_amount;

  let grossAmountUsd;
  let platformFeeUsd;
  let netAmountUsd;

  if (rawGross !== undefined && rawGross !== null && rawGross !== "") {
    const calc = calculatePublisherCommission(rawGross);
    grossAmountUsd = calc.grossAmountUsd;
    platformFeeUsd =
      rawFee !== undefined && rawFee !== null && rawFee !== ""
        ? roundMoney(Math.max(0, Number(rawFee) || 0))
        : calc.platformFeeUsd;
    netAmountUsd =
      rawNet !== undefined && rawNet !== null && rawNet !== ""
        ? roundMoney(Math.max(0, Number(rawNet) || 0))
        : roundMoney(Math.max(0, grossAmountUsd - platformFeeUsd));
  } else if (rawNet !== undefined && rawNet !== null && rawNet !== "") {
    netAmountUsd = roundMoney(Math.max(0, Number(rawNet) || 0));
    platformFeeUsd =
      rawFee !== undefined && rawFee !== null && rawFee !== ""
        ? roundMoney(Math.max(0, Number(rawFee) || 0))
        : 0;
    grossAmountUsd = roundMoney(netAmountUsd + platformFeeUsd);
  } else {
    grossAmountUsd = 0;
    platformFeeUsd = 0;
    netAmountUsd = 0;
  }

  return {
    id: String(data.id || ""),
    userId: String(data.userId ?? "").trim(),
    sourceType: String(data.sourceType || "ad_payout"),
    sourceId: String(data.sourceId || ""),
    grossAmountUsd,
    platformFeeUsd,
    commissionPaidUsd: platformFeeUsd,
    netAmountUsd,
    released: Boolean(data.released ?? false),
    earnedAt: safeEarnedAt.toISOString(),
    releaseAt: data.releaseAt || releaseAtDate.toISOString(),
    releasedAt: data.releasedAt || null
  };
}

export function mapEarningHoldRow(row) {
  if (!row) return null;
  return createEarningHoldRecord({
    id: String(row.id),
    userId: String(row.user_id),
    sourceType: row.source_type || "ad_payout",
    sourceId: row.source_id || "",
    grossAmountUsd: row.gross_amount_usd ?? 0,
    platformFeeUsd: row.platform_fee_usd ?? row.commission_paid_usd ?? 0,
    netAmountUsd: row.net_amount_usd ?? 0,
    released: Boolean(row.released),
    earnedAt: row.earned_at instanceof Date ? row.earned_at.toISOString() : row.earned_at,
    releaseAt: row.release_at instanceof Date ? row.release_at.toISOString() : row.release_at,
    releasedAt: row.released_at instanceof Date ? row.released_at.toISOString() : row.released_at
  });
}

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

export function mapTransactionRow(row) {
  if (!row) return null;
  return createTransactionRecord({
    id: row.id,
    userId: row.user_id,
    walletType: row.wallet_type,
    type: row.type,
    status: row.status,
    amountUsd: row.amount_usd,
    feeUsd: row.fee_usd,
    netAmountUsd: row.net_amount_usd,
    network: row.network,
    address: row.address,
    txid: row.txid,
    campaignId: row.campaign_id,
    rewardClaimId: row.reward_claim_id,
    fromUserId: row.from_user_id,
    notes: row.notes,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at
  });
}

export function mapDepositRow(row) {
  if (!row) return null;
  const parsedHistory = safeJsonParse(row.step_history, []);
  const stepHistory = Array.isArray(row.step_history)
    ? row.step_history
    : Array.isArray(parsedHistory)
      ? parsedHistory
      : [];
  const meta = stepHistory.find((item) => item && item.transactionId) || {};
  return {
    id: String(row.id),
    transactionId: row.tx_hash || meta.transactionId || null,
    userId: String(row.user_id),
    amountUsd: roundMoney(row.amount_usd ?? 0),
    network: row.network || WALLET_CONSTANTS.DEPOSIT_NETWORK,
    depositAddress: WALLET_CONSTANTS.DEPOSIT_ADDRESS,
    txid: row.address_or_tx || "",
    status: row.status || TRANSACTION_STATUS.PENDING,
    adminNote: row.admin_note || "",
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at
  };
}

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

export function mapWithdrawalRow(row) {
  if (!row) return null;
  const parsedHistory = safeJsonParse(row.step_history, []);
  const stepHistory = Array.isArray(row.step_history)
    ? row.step_history
    : Array.isArray(parsedHistory)
      ? parsedHistory
      : [];
  return {
    id: String(row.id),
    userId: String(row.user_id),
    amountUsd: roundMoney(row.amount_usd ?? 0),
    feeUsd: roundMoney(row.fee_usd ?? WALLET_CONSTANTS.WITHDRAWAL_FEE_USD),
    netAmountUsd: roundMoney(row.net_amount_usd ?? 0),
    network: row.network || WALLET_CONSTANTS.WITHDRAWAL_NETWORK,
    trc20Address: row.address_or_tx || "",
    status: row.status || TRANSACTION_STATUS.PENDING,
    step: row.step || "submitted",
    stepHistory,
    txHash: row.tx_hash || null,
    adminNote: row.admin_note || "",
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at
  };
}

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
  const repliedByName = String(input.repliedByName || "الإدارة").trim();

  const normalizedReplies = Array.isArray(input.replies)
    ? input.replies
        .filter((r) => r && typeof r === "object")
        .map((r, index) => ({
          id: String(
            r.id || `rep_${Date.now()}_${index}_${Math.random().toString(36).slice(2, 7)}`
          ),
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
      senderName: repliedByName,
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

export function mapSupportTicketRow(row) {
  if (!row) return null;
  const parsedReplies = safeJsonParse(row.replies, []);
  const replies = Array.isArray(row.replies)
    ? row.replies
    : Array.isArray(parsedReplies)
      ? parsedReplies
      : [];
  return createSupportTicketSchema({
    id: row.id,
    userId: row.user_id,
    username: row.username,
    name: row.name,
    message: row.message,
    status: row.status,
    adminReply: row.admin_reply,
    replies,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at
  });
}
