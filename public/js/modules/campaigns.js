// public/js/modules/campaigns.js
import { t, getLang, formatNumberEn, normalizeLatinDigits } from "/js/language/i18n.js";
import { showToast, showOnlyPanel } from "/js/modules/ui.js";
import {
  requestApi,
  fetchLiveStats,
  createCampaign as apiCreateCampaign,
  updateCampaign as apiUpdateCampaign,
  fetchCampaigns as apiFetchCampaigns,
  fetchVerifiedChannels as apiFetchVerifiedChannels,
  toggleFavoriteChannel as apiToggleFavoriteChannel
} from "/js/modules/api.js";

const LIVE_STATS_INTERVAL_MS = 15 * 1000;
const MAX_MEDIA_SIZE_BYTES = 20 * 1024 * 1024;
const FORCE_SYNC_OPTIONS = Object.freeze({ forceSync: true });

let activeUserId = null;
let campaignsCache = [];
let verifiedChannelsCache = [];
let favoriteChannelIds = new Set();
let onlyFavorites = false;
let campaignStatusFilter = "all";
let selectedChannelIdsForCampaign = new Set();
let currentCampaignStep = 1;
let advertiserBalanceUsd = 0;
let walletUpdateEventBound = false;

// Isolated state for Quick Ad flow to avoid interfering with standard campaign state
let quickAdState = {
  active: false,
  targetUrl: "",
  ctaKey: "open_app",
  ctaLabel: "Open App",
  customCtaLabel: "",
  preview: null
};

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeTranslate(key, fallback = "", params = null) {
  try {
    if (typeof t === "function") {
      const result = params ? t(key, params) : t(key);
      if (typeof result === "string" && result.trim() !== "" && result !== key) {
        return result;
      }
    }
  } catch {
    // Ignore translation errors and fall back
  }
  if (typeof fallback === "string" && params && typeof params === "object") {
    return Object.entries(params).reduce(
      (acc, [k, v]) => acc.replace(new RegExp(`\\{${k}\\}`, "g"), String(v ?? "")),
      fallback
    );
  }
  return fallback;
}

function isSafeMediaUrl(rawUrl) {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed) return "";
  if (/^\/api\/telegram\/file\?path=.+/i.test(trimmed)) {
    return trimmed;
  }
  if (/^(https?:\/\/|blob:|data:image\/|data:video\/)/i.test(trimmed)) {
    return trimmed;
  }
  return "";
}

function inferMediaTypeFromCampaign(c) {
  const explicit = String(c?.mediaType || "").trim().toLowerCase();
  if (explicit === "video" || explicit === "photo") return explicit;
  const url = String(c?.mediaUrl || "").trim();
  if (!url) return "none";
  if (/\.(mp4|mov|webm|mkv)(\?|$)/i.test(url) || url.startsWith("data:video/")) {
    return "video";
  }
  return "photo";
}

function renderCampaignMediaHtml(mediaType, mediaSrc, titleText = "") {
  const safeSrc = isSafeMediaUrl(mediaSrc);
  const safeAlt = escapeHtml(titleText || safeTranslate("adMediaAlt", "Ad Media"));
  if (!safeSrc || mediaType === "none") return "";

  if (mediaType === "video") {
    return `
      <div class="campaign-media-preview" style="margin-bottom:10px;">
        <video
          src="${escapeHtml(safeSrc)}"
          controls
          preload="metadata"
          style="display:block;width:100%;max-height:240px;border-radius:10px;object-fit:cover;background:#000;"
        ></video>
      </div>
    `;
  }

  return `
    <div class="campaign-media-preview" style="margin-bottom:10px;">
      <img
        src="${escapeHtml(safeSrc)}"
        alt="${safeAlt}"
        loading="lazy"
        style="display:block;width:100%;max-height:240px;border-radius:10px;object-fit:cover;"
        onerror="this.style.display='none';"
      />
    </div>
  `;
}

function getValidChannelPhotoUrl(ch) {
  const rawUrl =
    ch?.photoUrl ||
    ch?.photo_url ||
    ch?.avatar ||
    ch?.avatarUrl ||
    ch?.image ||
    ch?.photo ||
    "";
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed) return "";
  if (/^(https?:\/\/|data:image\/|\/)/i.test(trimmed)) {
    return trimmed;
  }
  return "";
}

function getChannelAvatarInitial(ch) {
  const rawTitle = String(ch?.title || ch?.username || "").trim();
  const cleanTitle = rawTitle.replace(/^@/, "");
  if (cleanTitle) {
    return Array.from(cleanTitle)[0].toUpperCase();
  }
  return "📢";
}

function renderChannelAvatarHtml(ch, titleText) {
  const safeTitle = escapeHtml(titleText || safeTranslate("channelLabel", "Channel"));
  const initial = escapeHtml(getChannelAvatarInitial(ch));
  const photoUrl = getValidChannelPhotoUrl(ch);

  if (!photoUrl) {
    return `
      <div class="channel-avatar-wrap">
        <div class="channel-avatar channel-avatar-fallback" aria-label="${safeTitle}">${initial}</div>
      </div>
    `;
  }

  const safeSrc = escapeHtml(photoUrl);
  return `
    <div class="channel-avatar-wrap">
      <img
        src="${safeSrc}"
        alt="${safeTitle}"
        class="channel-avatar"
        loading="lazy"
        onerror="this.style.display='none'; if (this.nextElementSibling) this.nextElementSibling.style.display='flex';"
      />
      <div class="channel-avatar channel-avatar-fallback" style="display:none;" aria-hidden="true">${initial}</div>
    </div>
  `;
}

function getCampaignTotalViews(c) {
  const v = c?.stats?.totalViews ?? c?.totalViews ?? 0;
  return Number.isFinite(Number(v)) ? Number(v) : 0;
}

function getCampaignRemainingUsd(c) {
  const v = c?.remainingBudgetUsd ?? c?.remainingBudget ?? 0;
  return Number.isFinite(Number(v)) ? Number(v) : 0;
}

function getCampaignSpentUsd(c) {
  if (c?.spentUsd !== undefined && c?.spentUsd !== null && Number.isFinite(Number(c.spentUsd))) {
    return Number(c.spentUsd);
  }
  const total = Number(c?.budgetUsd ?? c?.totalBudget ?? c?.budget ?? 0);
  const rem = getCampaignRemainingUsd(c);
  return Math.max(0, Number((total - rem).toFixed(4)));
}

function getCampaignChannelsPublished(c) {
  const rawCount = c?.stats?.channelsPublished ?? c?.channelsPublished ?? 0;
  const numericCount = Number.isFinite(Number(rawCount)) ? Number(rawCount) : 0;
  const logsArr = Array.isArray(c?.postLogs)
    ? c.postLogs
    : Array.isArray(c?.logs)
      ? c.logs
      : [];

  const publishedFromLogs = logsArr.filter(
    (item) => String(item?.status || "").toLowerCase() === "published"
  ).length;

  if (numericCount > 0) {
    return Math.max(numericCount, publishedFromLogs);
  }
  return publishedFromLogs;
}

function isQuickAdCampaign(c) {
  const fmt = String(c?.adFormat ?? c?.ad_format ?? c?.campaignType ?? c?.campaign_type ?? "")
    .trim()
    .toLowerCase();
  return fmt === "quick_ad";
}

function resolveBudgetRewardSummary(c, totalBudget, spentBudget, remainingBudget) {
  const safeBudget = Number.isFinite(Number(totalBudget)) ? Math.max(0, Number(totalBudget)) : 0;
  const safeSpent = Number.isFinite(Number(spentBudget)) ? Math.max(0, Number(spentBudget)) : 0;
  const safeRemaining = Number.isFinite(Number(remainingBudget))
    ? Math.max(0, Number(remainingBudget))
    : Math.max(0, Number((safeBudget - safeSpent).toFixed(4)));

  const budgetCompleted =
    safeBudget > 0 && (safeSpent + 1e-6 >= safeBudget || safeRemaining <= 1e-6);

  const completionPct =
    safeBudget > 0
      ? Math.min(100, Math.max(0, Number(((safeSpent / safeBudget) * 100).toFixed(1))))
      : 0;

  let rewardPercentage = Number(c?.budgetReward?.rewardPercentage ?? c?.rewardPercentage);
  if (!Number.isFinite(rewardPercentage) || rewardPercentage <= 0) {
    if (safeBudget >= 1000) rewardPercentage = 20;
    else if (safeBudget >= 100) rewardPercentage = 10;
    else rewardPercentage = 5;
  }

  let rewardAmountUsd = Number(c?.budgetReward?.rewardAmountUsd ?? c?.rewardAmountUsd);
  if (!Number.isFinite(rewardAmountUsd) || rewardAmountUsd < 0) {
    rewardAmountUsd = Number(((safeBudget * rewardPercentage) / 100).toFixed(2));
  }

  const rawStatus = String(
    c?.budgetReward?.status ?? c?.rewardStatus ?? (c?.budgetRewardClaimed ? "claimed" : "")
  )
    .trim()
    .toLowerCase();

  let rewardStatus = "pending";
  if (rawStatus === "claimed" || c?.budgetRewardClaimed === true) {
    rewardStatus = "claimed";
  } else if (rawStatus === "claimable" || budgetCompleted) {
    rewardStatus = "claimable";
  }

  const statusMetaMap = {
    pending: {
      key: "pending",
      label: safeTranslate("rewardStatusPending", "Pending"),
      badgeClass: "status-scheduled"
    },
    claimable: {
      key: "claimable",
      label: safeTranslate("rewardStatusClaimable", "Ready to Claim"),
      badgeClass: "status-active"
    },
    claimed: {
      key: "claimed",
      label: safeTranslate("rewardStatusClaimed", "Already Claimed"),
      badgeClass: "status-completed"
    }
  };

  const statusMeta = statusMetaMap[rewardStatus] || statusMetaMap.pending;

  return {
    budgetCompleted,
    completionPct,
    rewardPercentage,
    rewardAmountUsd,
    rewardStatus: statusMeta.key,
    rewardStatusLabel: statusMeta.label,
    rewardBadgeClass: statusMeta.badgeClass
  };
}

function renderCampaignBudgetRewardBadgeHtml(c, totalBudget, spentBudget, remainingBudget) {
  const info = resolveBudgetRewardSummary(c, totalBudget, spentBudget, remainingBudget);
  const completionLabel = info.budgetCompleted
    ? safeTranslate("budgetConsumptionCompleted", "Budget consumption completed (100%)")
    : safeTranslate("budgetConsumptionProgress", "Budget consumption: {pct}%", {
        pct: info.completionPct
      });
  const expectedRewardLabel = safeTranslate(
    "expectedBudgetRewardLabel",
    "Expected reward"
  );
  const atCompletionLabel = safeTranslate(
    "atBudgetCompletionLabel",
    "upon full consumption"
  );

  return `
    <div class="hint-text" style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px;margin-top:4px;font-size:0.82rem;">
      <span>
        ${info.budgetCompleted ? "✅" : "⏳"} ${escapeHtml(completionLabel)} •
        🎁 ${escapeHtml(expectedRewardLabel)}: <strong>${escapeHtml(String(info.rewardPercentage))}%</strong>
        (<strong>$${info.rewardAmountUsd.toFixed(2)}</strong> ${escapeHtml(atCompletionLabel)})
      </span>
      <span class="status-pill ${escapeHtml(info.rewardBadgeClass)}" style="font-size:0.75rem;">
        ${escapeHtml(info.rewardStatusLabel)}
      </span>
    </div>
  `;
}

function hasCampaignMetricsChanged(prevList = [], nextList = []) {
  if (!Array.isArray(prevList) || !Array.isArray(nextList)) return true;
  if (prevList.length !== nextList.length) return true;

  const prevMap = new Map(prevList.map((c) => [String(c?.id ?? ""), c]));
  return nextList.some((c) => {
    const id = String(c?.id ?? "");
    const oldC = prevMap.get(id);
    if (!oldC) return true;
    const oldReward = resolveBudgetRewardSummary(
      oldC,
      oldC?.budgetUsd ?? oldC?.totalBudget ?? oldC?.budget ?? 0,
      getCampaignSpentUsd(oldC),
      getCampaignRemainingUsd(oldC)
    );
    const nextReward = resolveBudgetRewardSummary(
      c,
      c?.budgetUsd ?? c?.totalBudget ?? c?.budget ?? 0,
      getCampaignSpentUsd(c),
      getCampaignRemainingUsd(c)
    );
    return (
      getCampaignTotalViews(oldC) !== getCampaignTotalViews(c) ||
      getCampaignRemainingUsd(oldC).toFixed(4) !== getCampaignRemainingUsd(c).toFixed(4) ||
      getCampaignSpentUsd(oldC).toFixed(4) !== getCampaignSpentUsd(c).toFixed(4) ||
      getCampaignChannelsPublished(oldC) !== getCampaignChannelsPublished(c) ||
      String(oldC?.status || "") !== String(c?.status || "") ||
      oldReward.rewardStatus !== nextReward.rewardStatus ||
      oldReward.rewardAmountUsd.toFixed(2) !== nextReward.rewardAmountUsd.toFixed(2)
    );
  });
}

function mergeCampaignsWithLiveStats(currentCampaigns = [], liveStatsPayload = {}) {
  const incomingList = Array.isArray(liveStatsPayload?.campaigns)
    ? liveStatsPayload.campaigns
    : null;

  const byId = new Map();
  if (incomingList) {
    incomingList.forEach((item) => {
      const id = String(item?.id ?? item?.campaignId ?? "");
      if (id) byId.set(id, item);
    });
  }

  const perCampaignMap =
    liveStatsPayload?.campaignStats && typeof liveStatsPayload.campaignStats === "object"
      ? liveStatsPayload.campaignStats
      : null;

  return currentCampaigns.map((c) => {
    const id = String(c?.id ?? "");
    const matched = byId.get(id) || (perCampaignMap ? perCampaignMap[id] : null);
    if (!matched) return c;

    const totalViews =
      matched.totalViews ?? matched.stats?.totalViews ?? getCampaignTotalViews(c);
    const channelsPublished =
      matched.channelsPublished ??
      matched.stats?.channelsPublished ??
      getCampaignChannelsPublished(c);
    const remainingBudgetUsd =
      matched.remainingBudgetUsd ?? matched.remainingBudget ?? c.remainingBudgetUsd;
    const spentUsd = matched.spentUsd ?? c.spentUsd;

    return {
      ...c,
      ...(remainingBudgetUsd !== undefined
        ? { remainingBudgetUsd: Number(remainingBudgetUsd) }
        : {}),
      ...(spentUsd !== undefined ? { spentUsd: Number(spentUsd) } : {}),
      ...(matched.status !== undefined ? { status: matched.status } : {}),
      ...(matched.budgetReward !== undefined ? { budgetReward: matched.budgetReward } : {}),
      ...(matched.rewardStatus !== undefined ? { rewardStatus: matched.rewardStatus } : {}),
      ...(matched.budgetRewardClaimed !== undefined
        ? { budgetRewardClaimed: matched.budgetRewardClaimed }
        : {}),
      stats: {
        ...(c.stats || {}),
        totalViews: Number(totalViews),
        channelsPublished: Number(channelsPublished)
      }
    };
  });
}

function extractBalanceFromPayload(payload = {}) {
  const wallet = payload?.wallet && typeof payload.wallet === "object" ? payload.wallet : null;

  const unifiedCandidate = wallet?.unifiedBalance ?? payload?.unifiedBalance;
  if (unifiedCandidate !== undefined && unifiedCandidate !== null && Number.isFinite(Number(unifiedCandidate))) {
    return Number(unifiedCandidate);
  }

  const rawBalance = wallet?.balanceUsd ?? payload?.balanceUsd;
  const rawEarnings = wallet?.availableEarningsUsd ?? payload?.availableEarningsUsd;
  const hasBalance = rawBalance !== undefined && rawBalance !== null && Number.isFinite(Number(rawBalance));
  const hasEarnings =
    rawEarnings !== undefined && rawEarnings !== null && Number.isFinite(Number(rawEarnings));

  if (hasBalance && hasEarnings) {
    return Number((Number(rawBalance) + Number(rawEarnings)).toFixed(2));
  }

  const candidate =
    wallet?.balanceUsd ??
    wallet?.advertiserBalance ??
    payload?.advertiserBalanceUsd ??
    payload?.advertiserBalance ??
    payload?.balanceUsd;
  if (candidate !== undefined && candidate !== null && Number.isFinite(Number(candidate))) {
    return Number(candidate);
  }
  return null;
}

export async function createCampaign(advertiserIdOrPayload, title, budgetUsd, extraPayload = {}) {
  try {
    if (advertiserIdOrPayload && typeof advertiserIdOrPayload === "object") {
      return await apiCreateCampaign(advertiserIdOrPayload);
    }

    const payload = {
      ...(advertiserIdOrPayload
        ? { userId: advertiserIdOrPayload, advertiserId: advertiserIdOrPayload }
        : {}),
      title,
      budget: budgetUsd,
      budgetUsd,
      ...extraPayload
    };
    return await apiCreateCampaign(payload);
  } catch (err) {
    throw err instanceof Error
      ? err
      : new Error(String(err || safeTranslate("campaignCreateFailed", "Failed to create campaign")));
  }
}

export async function settleCampaignBudget(campaignId, spentUsd) {
  try {
    const safeId = encodeURIComponent(String(campaignId ?? ""));
    const body = spentUsd !== undefined ? { spentUsd } : {};
    return await requestApi(`/campaigns/${safeId}/settle`, {
      method: "POST",
      body: JSON.stringify(body)
    });
  } catch (err) {
    throw err instanceof Error
      ? err
      : new Error(String(err || safeTranslate("campaignSettleFailed", "Failed to settle campaign budget")));
  }
}

export async function deleteCampaign(campaignId) {
  try {
    const safeId = encodeURIComponent(String(campaignId ?? ""));
    return await requestApi(`/campaigns/${safeId}`, {
      method: "DELETE"
    });
  } catch (err) {
    throw err instanceof Error
      ? err
      : new Error(String(err || safeTranslate("campaignDeleteFailed", "Failed to delete campaign")));
  }
}

function resolveAdvertiserId(apiService, ctxObj) {
  if (ctxObj && ctxObj.userId) return String(ctxObj.userId);
  if (activeUserId) return String(activeUserId);
  if (apiService) {
    if (typeof apiService.getCurrentUserId === "function") {
      const uid = apiService.getCurrentUserId();
      if (uid) return String(uid);
    }
    if (apiService.userId || apiService.advertiserId) {
      return String(apiService.userId ?? apiService.advertiserId);
    }
  }
  try {
    const uidInput = document.getElementById("activeUserIdInput")?.value?.trim();
    if (uidInput) return uidInput;
    const saved = localStorage.getItem("tg_ads_uid")?.trim() || localStorage.getItem("telega_ads_uid")?.trim();
    if (saved) return saved;
  } catch {
    // Ignore DOM/storage access errors
  }
  return null;
}

function buildFilterSelectOptions(items, defaultLabel, preferCodeField) {
  const lang = typeof getLang === "function" ? getLang() : "ar";
  const optionsHtml = items
    .map((item) => {
      const code =
        typeof item === "object"
          ? preferCodeField === "code"
            ? item.code || item.id
            : item.id || item.code
          : item;
      const label =
        typeof item === "object"
          ? lang === "ar"
            ? item.ar || item.name
            : item.en || item.name
          : item;
      return `<option value="${escapeHtml(code)}">${escapeHtml(label)}</option>`;
    })
    .join("");
  return `<option value="all">${escapeHtml(defaultLabel)}</option>${optionsHtml}`;
}

export function populateCampaignTargetSelects(languages = [], categories = []) {
  const allLangLabel = safeTranslate("allLanguages", "All Languages");
  const allCatLabel = safeTranslate("allCategories", "All Categories");

  ["target-language", "campaign-target-language"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.innerHTML = buildFilterSelectOptions(languages, allLangLabel, "code");
  });

  ["target-category", "campaign-target-category"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.innerHTML = buildFilterSelectOptions(categories, allCatLabel, "id");
  });
}

export function setFavoriteChannelsList(ids = []) {
  favoriteChannelIds = new Set(Array.isArray(ids) ? ids.map(String) : []);
}

export async function loadAndRenderCampaigns(userId) {
  try {
    if (userId) activeUserId = String(userId);
    const data = await apiFetchCampaigns(activeUserId || userId, FORCE_SYNC_OPTIONS);
    campaignsCache = Array.isArray(data?.campaigns) ? data.campaigns : [];
  } catch (err) {
    showToast(err?.message || safeTranslate("campaignsLoadFailed", "Failed to load campaigns"));
  }
}

export async function loadAndRenderMarketplace() {
  try {
    const data = await apiFetchVerifiedChannels();
    verifiedChannelsCache = Array.isArray(data?.channels) ? data.channels : [];
  } catch (err) {
    showToast(
      err?.message || safeTranslate("verifiedChannelsLoadFailed", "Failed to load verified channels")
    );
  }
}

export function initCampaignsModule(apiServiceOrCtx) {
  const isContextObj =
    apiServiceOrCtx &&
    typeof apiServiceOrCtx === "object" &&
    "api" in apiServiceOrCtx &&
    !("getCampaigns" in apiServiceOrCtx);

  const apiService = isContextObj ? apiServiceOrCtx.api : apiServiceOrCtx;
  const ctxObj = isContextObj ? apiServiceOrCtx : null;

  if (ctxObj?.userId) {
    activeUserId = String(ctxObj.userId);
  }
  if (Array.isArray(ctxObj?.user?.favoriteChannels)) {
    favoriteChannelIds = new Set(ctxObj.user.favoriteChannels.map(String));
  }

  let uploadedMedia = { mediaUrl: "", mediaType: "none", localPreviewUrl: "" };
  let isUploadingMedia = false;
  let liveStatsTimerId = null;
  let liveStatsVisibilityBound = false;
  let liveStatsEventBound = false;
  let selectChannelEventBound = false;

  const toggleCreateBtn =
    document.getElementById("btn-open-create-campaign") ||
    document.querySelector('[data-action="toggle-create-campaign"]');
  const closeWizardBtn = document.getElementById("btn-close-campaign-wizard");
  const openMyCampaignsBtn = document.getElementById("btn-open-my-campaigns");
  const openVerifiedBtn = document.getElementById("btn-open-verified-channels");
  const openLogsBtn = document.getElementById("btn-open-publish-logs");

  const chooserModal = document.getElementById("ad-format-chooser-modal");
  const closeChooserBtn = document.getElementById("btn-close-ad-format-chooser");
  const chooseStandardBtn = document.getElementById("btn-choose-standard-ad");
  const chooseQuickAdBtn = document.getElementById("btn-choose-quick-ad");

  const panel = document.getElementById("create-campaign-panel");
  const wizardTitleEl = document.getElementById("campaign-wizard-title");
  const editingIdInput = document.getElementById("campaign-editing-id");
  const adFormatInput = document.getElementById("campaign-ad-format");
  const quickAdPayloadInput = document.getElementById("campaign-quick-ad-payload");

  const standardStep1Box = document.getElementById("standard-ad-step1-container");
  const quickAdStep1Box = document.getElementById("quick-ad-step1-container");
  const quickAdUrlInput = document.getElementById("quick-ad-target-url");
  const quickAdCtaSelect = document.getElementById("quick-ad-cta-select");
  const quickAdCustomCtaInput = document.getElementById("quick-ad-custom-cta-input");

  const titleInput = document.getElementById("ad-title-input");
  const contentInput = document.getElementById("ad-content-input");
  const mediaInput = document.getElementById("campaign-media-file");
  const mediaChooseBtn = document.getElementById("campaign-media-choose-btn");
  const mediaFileNameEl = document.getElementById("campaign-media-file-name");
  const mediaStatusEl = document.getElementById("campaign-media-status");
  const btnPreset = document.getElementById("campaign-btn-preset");
  const btnCustom = document.getElementById("campaign-btn-custom");
  const btnUrl = document.getElementById("campaign-btn-url");

  const budgetInput = document.getElementById("ad-budget-input");
  const budgetWarningEl = document.getElementById("campaign-budget-warning");
  const walletBalanceDisplayEl = document.getElementById("campaign-wallet-balance-display");
  const openTargetCheckbox = document.getElementById("campaign-open-targeting");
  const openTargetingBanner = document.getElementById("open-targeting-banner");
  const standardTargetingBox = document.getElementById("standard-targeting-box");
  const minPriceInput = document.getElementById("target-min-price");
  const maxPriceInput = document.getElementById("target-max-price");
  const targetLangSelect = document.getElementById("target-language");
  const targetCatSelect = document.getElementById("target-category");
  const selectableChannelsEl = document.getElementById("wizard-selectable-channels");
  const selectedCountBadgeEl = document.getElementById("selected-channels-count-badge");

  const scheduleSelect = document.getElementById("campaign-schedule");
  const scheduleAtInput = document.getElementById("campaign-schedule-at");
  const step3SummaryEl = document.getElementById("campaign-step3-summary");
  const previewBox = document.getElementById("campaign-live-preview");
  const submitBtn = document.getElementById("submit-campaign-btn");
  const saveDraftBtn = document.getElementById("btn-save-draft");

  const myCampaignsListEl = document.getElementById("my-campaigns-list");
  const verifiedListEl = document.getElementById("verified-channels-list");
  const publishLogsListEl = document.getElementById("publish-logs-list");

  const panelsGroupSelector = "#section-campaigns .collapsible-panel";

  function openFormatChooserModal() {
    chooserModal?.classList.remove("hidden");
  }

  function closeFormatChooserModal() {
    chooserModal?.classList.add("hidden");
  }

  function isQuickAdMode() {
    const hiddenVal = String(adFormatInput?.value || "").trim().toLowerCase();
    return hiddenVal === "quick_ad" || quickAdState.active === true;
  }

  function applyAdFormatMode(format = "standard") {
    const isQuick = String(format).trim().toLowerCase() === "quick_ad";
    quickAdState.active = isQuick;
    if (adFormatInput) {
      adFormatInput.value = isQuick ? "quick_ad" : "standard";
    }

    standardStep1Box?.classList.toggle("hidden", isQuick);
    quickAdStep1Box?.classList.toggle("hidden", !isQuick);

    if (wizardTitleEl) {
      wizardTitleEl.textContent = isQuick
        ? safeTranslate("quick_ad_wizard_title", "Create Quick Ad")
        : safeTranslate("createCampaignTitle", "Create New Ad Campaign");
    }

    ctxObj?.quickAdCtrl?.setMode?.(isQuick ? "quick_ad" : "standard");
    if (currentCampaignStep === 3) {
      renderStep3SummaryAndPreview();
    }
  }

  function readQuickAdPayloadFromDom() {
    let parsedFromInput = null;
    const rawJson = String(quickAdPayloadInput?.value || "").trim();
    if (rawJson) {
      try {
        parsedFromInput = JSON.parse(rawJson);
      } catch {
        parsedFromInput = null;
      }
    }

    const ctrlState = ctxObj?.quickAdCtrl?.getState?.() || null;
    const preview =
      ctrlState?.preview ||
      parsedFromInput?.previewPayload ||
      quickAdState.preview ||
      null;

    const targetUrl = String(
      quickAdUrlInput?.value ||
        ctrlState?.targetUrl ||
        parsedFromInput?.targetUrl ||
        quickAdState.targetUrl ||
        ""
    ).trim();

    const ctaKey = String(
      quickAdCtaSelect?.value ||
        ctrlState?.ctaKey ||
        parsedFromInput?.ctaKey ||
        quickAdState.ctaKey ||
        "open_app"
    ).trim();

    const customCtaLabel = String(
      quickAdCustomCtaInput?.value ||
        ctrlState?.customCtaLabel ||
        parsedFromInput?.customCtaLabel ||
        parsedFromInput?.custom_cta_label ||
        quickAdState.customCtaLabel ||
        ""
    ).trim();

    const selectedOptionText =
      quickAdCtaSelect && quickAdCtaSelect.selectedIndex >= 0
        ? String(quickAdCtaSelect.options[quickAdCtaSelect.selectedIndex]?.text || "").trim()
        : "";

    const buttonText = String(
      customCtaLabel ||
        ctrlState?.buttonText ||
        selectedOptionText ||
        parsedFromInput?.buttonText ||
        quickAdState.ctaLabel ||
        "Open App"
    ).trim();

    const derivedTitle = String(
      preview?.title ||
        preview?.siteName ||
        titleInput?.value ||
        safeTranslate("quick_ad_default_title", "Quick Ad")
    )
      .trim()
      .slice(0, 100);

    const derivedDescription = String(
      preview?.description ||
        preview?.text ||
        contentInput?.value ||
        ""
    )
      .trim()
      .slice(0, 1000);

    const mediaUrl = isSafeMediaUrl(preview?.imageUrl || preview?.mediaUrl || "");
    const mediaType = mediaUrl ? "photo" : "none";

    return {
      targetUrl,
      ctaKey,
      customCtaLabel,
      buttonText,
      title: derivedTitle,
      description: derivedDescription,
      mediaUrl,
      mediaType,
      previewPayload: preview
    };
  }

  function setMediaFileNameDisplay(fileNameText = "") {
    if (!mediaFileNameEl) return;
    const clean = String(fileNameText || "").trim();
    mediaFileNameEl.textContent =
      clean || safeTranslate("noFileChosen", "No file chosen");
  }

  function isUserEditingInsideCampaignsList() {
    if (!myCampaignsListEl || typeof document === "undefined") return false;
    const activeEl = document.activeElement;
    if (!activeEl || !myCampaignsListEl.contains(activeEl)) return false;
    const tag = String(activeEl.tagName || "").toUpperCase();
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || Boolean(activeEl.isContentEditable);
  }

  function getEditingCampaignId() {
    return String(editingIdInput?.value || "").trim();
  }

  function setEditingCampaignId(id = "") {
    if (editingIdInput) {
      editingIdInput.value = String(id || "").trim();
    }
  }

  function clearUploadedMediaState() {
    if (uploadedMedia.localPreviewUrl && uploadedMedia.localPreviewUrl.startsWith("blob:")) {
      try {
        URL.revokeObjectURL(uploadedMedia.localPreviewUrl);
      } catch {
        // Ignore blob cleanup errors
      }
    }
    uploadedMedia = { mediaUrl: "", mediaType: "none", localPreviewUrl: "" };
    if (mediaInput) mediaInput.value = "";
    setMediaFileNameDisplay("");
    if (mediaStatusEl) mediaStatusEl.textContent = "";
  }

  function applyAdvertiserBalance(balance) {
    const num = Number(balance);
    if (!Number.isFinite(num)) return;
    advertiserBalanceUsd = Math.max(0, num);
    if (walletBalanceDisplayEl) {
      walletBalanceDisplayEl.textContent = `$${advertiserBalanceUsd.toFixed(2)} USDT`;
    }
    syncBudgetAndBalanceState();
  }

  function bindWalletUpdateEventListener() {
    if (walletUpdateEventBound || typeof window === "undefined") return;
    walletUpdateEventBound = true;

    window.addEventListener("tgads:wallet-updated", (event) => {
      const detail = event?.detail;
      if (!detail || typeof detail !== "object") return;
      const nextBalance = extractBalanceFromPayload(detail);
      if (nextBalance !== null && Math.abs(nextBalance - advertiserBalanceUsd) > 1e-9) {
        applyAdvertiserBalance(nextBalance);
      }
    });
  }

  function highlightTopNavButton(activeBtn) {
    [toggleCreateBtn, openMyCampaignsBtn, openVerifiedBtn, openLogsBtn].forEach((btn) => {
      if (!btn || btn === toggleCreateBtn) return;
      btn.classList.toggle("active", btn === activeBtn);
    });
  }

  function openMyCampaignsView() {
    closeFormatChooserModal();
    showOnlyPanel("my-campaigns-panel", panelsGroupSelector);
    highlightTopNavButton(openMyCampaignsBtn);
  }

  function getSelectedButtonLabel() {
    if (isQuickAdMode()) {
      return readQuickAdPayloadFromDom().buttonText;
    }
    if (!btnPreset) return "Open";
    if (btnPreset.value === "custom") {
      return (btnCustom?.value || "").trim() || "Open";
    }
    return btnPreset.value;
  }

  function getFilteredWizardChannels() {
    const budget = Number(normalizeLatinDigits(budgetInput?.value || "0"));
    const isOpenTarget = Boolean(openTargetCheckbox?.checked && budget > 1000);
    if (isOpenTarget) {
      return [...verifiedChannelsCache];
    }

    const selectedLang = String(targetLangSelect?.value || "all").trim().toLowerCase();
    const selectedCat = String(targetCatSelect?.value || "all").trim().toLowerCase();

    const rawMin = Number(normalizeLatinDigits(minPriceInput?.value ?? ""));
    const rawMax = Number(normalizeLatinDigits(maxPriceInput?.value ?? ""));
    const minCpm = Number.isFinite(rawMin) && minPriceInput?.value !== "" ? rawMin : 0;
    const maxCpm = Number.isFinite(rawMax) && maxPriceInput?.value !== "" ? rawMax : Infinity;

    return verifiedChannelsCache.filter((ch) => {
      const chLang = String(ch?.language || "").trim().toLowerCase();
      const chCat = String(ch?.category || "").trim().toLowerCase();
      const chPrice = Number(ch?.cpmPrice ?? 1);

      if (selectedLang && selectedLang !== "all" && chLang !== selectedLang) {
        return false;
      }
      if (selectedCat && selectedCat !== "all" && chCat !== selectedCat) {
        return false;
      }
      if (Number.isFinite(chPrice) && (chPrice < minCpm || chPrice > maxCpm)) {
        return false;
      }
      return true;
    });
  }

  function updateSelectedChannelsBadge(visibleCount = null) {
    const count = selectedChannelIdsForCampaign.size;
    if (selectedCountBadgeEl) {
      selectedCountBadgeEl.textContent =
        count > 0
          ? safeTranslate("selectedChannelsCount", "{count} channels selected", { count })
          : safeTranslate("allChannelsByFilter", "All by filter");
    }
    const statsEl = document.getElementById("wizard-channels-filter-stats");
    if (statsEl) {
      const totalVisible =
        typeof visibleCount === "number" ? visibleCount : getFilteredWizardChannels().length;
      statsEl.textContent = safeTranslate(
        "wizardChannelsStats",
        "Visible: {visible} • Selected: {selected}",
        { visible: totalVisible, selected: count }
      );
    }
  }

  function syncBudgetAndBalanceState() {
    const budget = Number(normalizeLatinDigits(budgetInput?.value || "0"));
    const isOver1000 = budget > 1000;

    openTargetingBanner?.classList.toggle("hidden", !isOver1000);

    if (openTargetCheckbox) {
      if (!isOver1000) {
        openTargetCheckbox.checked = false;
        openTargetCheckbox.disabled = true;
      } else {
        openTargetCheckbox.disabled = false;
      }
    }

    if (standardTargetingBox) {
      standardTargetingBox.classList.toggle("hidden", Boolean(openTargetCheckbox?.checked));
    }

    if (budgetWarningEl) {
      const insufficient = budget > 0 && advertiserBalanceUsd > 0 && budget > advertiserBalanceUsd;
      const zeroBalance = budget > 0 && advertiserBalanceUsd <= 0;
      budgetWarningEl.classList.toggle("hidden", !(insufficient || zeroBalance));
    }
  }

  function renderWizardSelectableChannels() {
    if (!selectableChannelsEl) return;

    const filteredChannels = getFilteredWizardChannels();
    updateSelectedChannelsBadge(filteredChannels.length);

    const statsText = safeTranslate(
      "wizardChannelsStats",
      "Visible: {visible} • Selected: {selected}",
      { visible: filteredChannels.length, selected: selectedChannelIdsForCampaign.size }
    );
    const selectAllLabel = safeTranslate("selectAllChannels", "Select All");
    const clearSelectionLabel = safeTranslate("clearChannelSelection", "Clear Selection");

    const toolbarHtml = `
      <div class="row-gap" style="justify-content:space-between;align-items:center;flex-wrap:wrap;margin-bottom:8px;padding:6px 8px;border-radius:8px;background:rgba(255,255,255,0.04);">
        <span id="wizard-channels-filter-stats" class="hint-text" style="font-size:0.8rem;">
          ${escapeHtml(statsText)}
        </span>
        <div class="row-gap" style="gap:6px;">
          <button type="button" class="secondary-btn btn-sm" data-action="select-all">${escapeHtml(selectAllLabel)}</button>
          <button type="button" class="ghost-btn btn-sm" data-action="clear-selection">${escapeHtml(clearSelectionLabel)}</button>
        </div>
      </div>
    `;

    if (!verifiedChannelsCache.length) {
      const noVerifiedMsg = safeTranslate(
        "noVerifiedChannelsAutoPublish",
        "No verified channels available right now; auto-publishing will apply targeting rules."
      );
      selectableChannelsEl.innerHTML =
        toolbarHtml + `<div class="hint-text" style="padding:8px;">${escapeHtml(noVerifiedMsg)}</div>`;
      return;
    }

    if (!filteredChannels.length) {
      const noMatchMsg = safeTranslate(
        "noMatchingChannelsForFilter",
        "No channels match the selected filter right now."
      );
      selectableChannelsEl.innerHTML =
        toolbarHtml + `<div class="hint-text" style="padding:8px;">${escapeHtml(noMatchMsg)}</div>`;
      return;
    }

    const subscribersWord = safeTranslate("subscribersLabel", "subscribers");
    const selectedBtnText = safeTranslate("channelSelectedBtn", "✓ Selected");
    const chooseBtnText = safeTranslate("channelChooseBtn", "+ Select");

    const listHtml = filteredChannels
      .map((ch) => {
        const chId = String(ch.id);
        const isSelected = selectedChannelIdsForCampaign.has(chId);
        const displayTitle = ch.title || ch.username || "";
        const avatarHtml = renderChannelAvatarHtml(ch, displayTitle);
        return `
          <div class="item-card" style="padding:8px 10px;display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:6px;">
            <div style="display:flex;align-items:center;gap:10px;min-width:0;flex:1;">
              ${avatarHtml}
              <div style="min-width:0;">
                <strong style="font-size:0.9rem;display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(displayTitle)}</strong>
                <div class="hint-text" style="font-size:0.78rem;">
                  ${formatNumberEn(ch.subscribers || 0)} ${escapeHtml(subscribersWord)} • $${Number(ch.cpmPrice || 1).toFixed(2)} CPM • ${escapeHtml(ch.language || "")} • ${escapeHtml(ch.category || "")}
                </div>
              </div>
            </div>
            <button type="button" class="${isSelected ? "primary-btn" : "secondary-btn"} btn-sm btn-wizard-toggle-ch" style="flex-shrink:0;" data-id="${escapeHtml(chId)}">
              ${escapeHtml(isSelected ? selectedBtnText : chooseBtnText)}
            </button>
          </div>
        `;
      })
      .join("");

    selectableChannelsEl.innerHTML = toolbarHtml + listHtml;
  }

  function renderStep3SummaryAndPreview() {
    const isQuick = isQuickAdMode();
    const quickData = isQuick ? readQuickAdPayloadFromDom() : null;

    const title = isQuick
      ? quickData.title || safeTranslate("quick_ad_default_title", "Quick Ad")
      : titleInput?.value?.trim() || "—";
    const bodyText = isQuick
      ? quickData.description || quickData.targetUrl || "..."
      : contentInput?.value?.trim() || "...";
    const budget = Number(normalizeLatinDigits(budgetInput?.value || "0"));
    const rewardInfo = resolveBudgetRewardSummary({}, budget, 0, budget);
    const btnLabel = getSelectedButtonLabel();
    const btnLink = isQuick
      ? quickData.targetUrl || "—"
      : btnUrl?.value?.trim() ||
        safeTranslate("autoPublisherReferralLink", "Automatic publisher referral link");
    const isOpenTarget = Boolean(openTargetCheckbox?.checked && budget > 1000);
    const minCpm = Number(normalizeLatinDigits(minPriceInput?.value || "1")).toFixed(2);
    const maxCpm = Number(normalizeLatinDigits(maxPriceInput?.value || "3")).toFixed(2);
    const langText =
      targetLangSelect?.options[targetLangSelect.selectedIndex]?.text ||
      safeTranslate("allLanguages", "All Languages");
    const catText =
      targetCatSelect?.options[targetCatSelect.selectedIndex]?.text ||
      safeTranslate("allCategories", "All Categories");
    const selectedCount = selectedChannelIdsForCampaign.size;

    const scheduleMap = {
      immediate: safeTranslate("scheduleImmediate", "Publish immediately after launch"),
      peak_hours: safeTranslate("schedulePeakHours", "Scheduled during peak hours"),
      custom_date: scheduleAtInput?.value
        ? safeTranslate(
            "scheduleCustomDateAt",
            "Scheduled for: {date}",
            { date: scheduleAtInput.value.replace("T", " ") }
          )
        : safeTranslate("scheduleCustomDate", "Custom date & time")
    };
    const scheduleLabel =
      scheduleMap[scheduleSelect?.value || "immediate"] ||
      safeTranslate("scheduleImmediateDefault", "Immediate publish");

    if (step3SummaryEl) {
      const targetingDesc = isOpenTarget
        ? safeTranslate("targetingOpenAllChannels", "🌍 Open targeting across all channels")
        : selectedCount > 0
          ? safeTranslate(
              "targetingSpecificChannelsCount",
              "🎯 {count} channels selected manually",
              { count: selectedCount }
            )
          : `CPM ($${minCpm} - $${maxCpm}) • ${escapeHtml(langText)} • ${escapeHtml(catText)}`;

      const summaryTitle = escapeHtml(
        safeTranslate("campaignSummaryTitle", "📋 Campaign Summary Before Launch")
      );
      const formatLabel = escapeHtml(safeTranslate("quick_ad_format_label", "Ad Format"));
      const formatValue = escapeHtml(
        isQuick
          ? safeTranslate("quick_ad_badge", "Quick Ad")
          : safeTranslate("quick_ad_option_standard_title", "Custom Post Ad")
      );
      const nameLabel = escapeHtml(safeTranslate("campaignNameLabel", "Campaign Name"));
      const budgetLabel = escapeHtml(safeTranslate("totalBudgetLabel", "Total Budget"));
      const rewardSummaryLabel = escapeHtml(
        safeTranslate("expectedBudgetRewardSummary", "Expected Budget Reward")
      );
      const uponCompletionLabel = escapeHtml(
        safeTranslate("uponBudgetCompletion", "upon full consumption")
      );
      const targetingLabel = escapeHtml(safeTranslate("targetingLabel", "Targeting"));
      const timingLabel = escapeHtml(safeTranslate("timingLabel", "Schedule"));
      const buttonUrlLabel = escapeHtml(safeTranslate("buttonUrlLabel", "Button Link"));

      step3SummaryEl.innerHTML = `
        <h4 style="margin:0 0 8px 0;">${summaryTitle}</h4>
        <div class="hint-text" style="line-height:1.7;">
          <div><strong>${formatLabel}:</strong> ${formatValue}</div>
          <div><strong>${nameLabel}:</strong> ${escapeHtml(title)}</div>
          <div><strong>${budgetLabel}:</strong> <span class="highlight-success">$${budget.toFixed(2)} USDT</span></div>
          <div><strong>${rewardSummaryLabel}:</strong> <strong>${escapeHtml(String(rewardInfo.rewardPercentage))}%</strong> ($${rewardInfo.rewardAmountUsd.toFixed(2)} ${uponCompletionLabel})</div>
          <div><strong>${targetingLabel}:</strong> ${targetingDesc}</div>
          <div><strong>${timingLabel}:</strong> ${escapeHtml(scheduleLabel)}</div>
          <div><strong>${buttonUrlLabel}:</strong> ${escapeHtml(btnLink)}</div>
        </div>
      `;
    }

    if (previewBox) {
      const previewGroupEl = previewBox.closest(".form-group");
      if (isQuick) {
        previewBox.innerHTML = "";
        previewGroupEl?.classList.add("hidden");
      } else {
        previewGroupEl?.classList.remove("hidden");

        const previewSrc = uploadedMedia.mediaUrl || uploadedMedia.localPreviewUrl;
        const previewMediaType = uploadedMedia.mediaType;
        const mediaHtml =
          previewMediaType !== "none" && previewSrc
            ? renderCampaignMediaHtml(previewMediaType, previewSrc, title)
            : "";

        const botUsername = String(ctxObj?.botUsername || "adTelega_bot").replace(/^@/, "");
        const directBotUrl = `https://t.me/${encodeURIComponent(botUsername)}`;
        const whatIsThisLabel = escapeHtml(
          safeTranslate("quick_ad_what_is_this", "What is this?")
        );

        previewBox.innerHTML = `
          <div style="display:flex;justify-content:space-between;align-items:center;font-size:0.78rem;opacity:0.85;margin-bottom:6px;">
            <a href="${escapeHtml(directBotUrl)}" target="_blank" rel="noopener noreferrer" style="text-decoration:none;font-weight:600;">TG Ads</a>
            <span>${whatIsThisLabel}</span>
          </div>
          <div style="font-weight:700;margin-bottom:6px;">${escapeHtml(title)}</div>
          ${mediaHtml}
          <div style="white-space:pre-wrap;margin-bottom:10px;">${escapeHtml(bodyText)}</div>
          <div style="margin-top:10px;">
            <span class="primary-btn btn-sm" style="display:inline-block;width:100%;text-align:center;pointer-events:none;">
              🔗 ${escapeHtml(btnLabel)}
            </span>
          </div>
        `;
      }
    }
  }

  function validateStep(stepNumber) {
    if (isUploadingMedia) {
      showToast(
        safeTranslate("waitMediaUploadComplete", "Please wait until media upload finishes first")
      );
      return false;
    }

    if (stepNumber === 1) {
      if (isQuickAdMode()) {
        const quickData = readQuickAdPayloadFromDom();
        if (!quickData.targetUrl || !/^https?:\/\//i.test(quickData.targetUrl)) {
          showToast(
            safeTranslate(
              "quick_ad_invalid_url",
              "Please enter a valid target URL starting with https:// or http://"
            )
          );
          quickAdUrlInput?.focus();
          return false;
        }
        return true;
      }

      const title = titleInput?.value?.trim() || "";
      const content = contentInput?.value?.trim() || "";
      if (!title) {
        showToast(safeTranslate("enterCampaignTitle", "Please enter the ad campaign title"));
        titleInput?.focus();
        return false;
      }
      if (!content) {
        showToast(safeTranslate("enterCampaignText", "Please write the ad message text"));
        contentInput?.focus();
        return false;
      }
      return true;
    }

    if (stepNumber === 2) {
      const budget = Number(normalizeLatinDigits(budgetInput?.value || "0"));
      if (Number.isNaN(budget) || budget < 1) {
        showToast(
          safeTranslate("enterValidBudgetMin1", "Please enter a valid budget of at least $1.00 USDT")
        );
        budgetInput?.focus();
        return false;
      }
      const minP = Number(normalizeLatinDigits(minPriceInput?.value || "1"));
      const maxP = Number(normalizeLatinDigits(maxPriceInput?.value || "3"));
      if (!openTargetCheckbox?.checked && minP > maxP) {
        showToast(
          safeTranslate("minCpmLessThanMaxCpm", "Minimum CPM price must be less than or equal to maximum")
        );
        return false;
      }
      return true;
    }

    return true;
  }

  function goToCampaignStep(stepNum) {
    const targetStep = Number(stepNum);
    if (targetStep > currentCampaignStep) {
      for (let s = currentCampaignStep; s < targetStep; s += 1) {
        if (!validateStep(s)) return;
      }
    }

    currentCampaignStep = targetStep;

    document.querySelectorAll(".campaign-step-tab").forEach((tab) => {
      tab.classList.toggle("active", Number(tab.dataset.campaignStep) === targetStep);
    });

    [1, 2, 3].forEach((num) => {
      const box = document.getElementById(`campaign-step-${num}`);
      if (box) box.classList.toggle("hidden", num !== targetStep);
    });

    if (targetStep === 1) {
      applyAdFormatMode(isQuickAdMode() ? "quick_ad" : "standard");
    } else if (targetStep === 2) {
      syncBudgetAndBalanceState();
      renderWizardSelectableChannels();
    } else if (targetStep === 3) {
      renderStep3SummaryAndPreview();
    }
  }

  async function refreshAdvertiserBalance() {
    const uid = resolveAdvertiserId(apiService, ctxObj);
    if (!uid) return;
    try {
      const data =
        typeof apiService?.fetchWalletOverview === "function"
          ? await apiService.fetchWalletOverview(uid, "", FORCE_SYNC_OPTIONS)
          : await requestApi(
              `/wallet/overview?userId=${encodeURIComponent(uid)}&forceSync=1`
            );
      const bal = extractBalanceFromPayload(data);
      if (bal !== null) {
        applyAdvertiserBalance(bal);
      }
    } catch {
      // Ignore silent balance refresh errors
    }
  }

  function collectCampaignForm(saveAsDraft = false) {
    const isQuick = isQuickAdMode();
    const quickData = isQuick ? readQuickAdPayloadFromDom() : null;

    const title = isQuick
      ? quickData.title || safeTranslate("quick_ad_default_title", "Quick Ad")
      : titleInput?.value?.trim() || "";
    const adText = isQuick
      ? quickData.description || quickData.targetUrl
      : contentInput?.value?.trim() || "";
    const budget = Number(normalizeLatinDigits(budgetInput?.value || "0"));
    const openTargeting = Boolean(openTargetCheckbox?.checked && budget > 1000);
    const minPrice = Number(normalizeLatinDigits(minPriceInput?.value || "1"));
    const maxPrice = Number(normalizeLatinDigits(maxPriceInput?.value || "3"));
    const langVal = targetLangSelect?.value || "all";
    const catVal = targetCatSelect?.value || "all";
    const buttonText = getSelectedButtonLabel();
    const buttonUrl = isQuick ? quickData.targetUrl : btnUrl?.value?.trim() || "";
    const scheduleType = scheduleSelect?.value || "immediate";
    const scheduledAt =
      scheduleType === "custom_date" && scheduleAtInput?.value
        ? new Date(scheduleAtInput.value).toISOString()
        : null;
    const advertiserId = resolveAdvertiserId(apiService, ctxObj);
    const specificChannelIds = Array.from(selectedChannelIdsForCampaign);

    const hasValidMedia = isQuick
      ? Boolean(quickData.mediaUrl)
      : Boolean(uploadedMedia.mediaUrl);
    const finalMediaUrl = isQuick
      ? quickData.mediaUrl
      : hasValidMedia
        ? uploadedMedia.mediaUrl
        : "";
    const finalMediaType = isQuick
      ? quickData.mediaType
      : hasValidMedia
        ? uploadedMedia.mediaType
        : "none";

    return {
      ...(advertiserId ? { advertiserId, userId: advertiserId } : {}),
      adFormat: isQuick ? "quick_ad" : "standard",
      ad_format: isQuick ? "quick_ad" : "standard",
      campaignType: isQuick ? "quick_ad" : "standard",
      campaign_type: isQuick ? "quick_ad" : "standard",
      ...(isQuick
        ? {
            targetUrl: quickData.targetUrl,
            target_url: quickData.targetUrl,
            ctaKey: quickData.ctaKey,
            cta_key: quickData.ctaKey,
            customCtaLabel: quickData.customCtaLabel,
            custom_cta_label: quickData.customCtaLabel,
            previewPayload: quickData.previewPayload,
            preview_payload: quickData.previewPayload
          }
        : {}),
      title,
      content: adText,
      adText,
      postText: adText,
      mediaUrl: finalMediaUrl,
      mediaType: finalMediaType,
      buttonText,
      buttonUrl,
      budget,
      budgetUsd: budget,
      scheduleType,
      scheduledAt,
      status: saveAsDraft
        ? "draft"
        : scheduleType === "peak_hours" || scheduleType === "custom_date"
          ? "scheduled"
          : "active",
      saveAsDraft,
      selectedChannelIds: specificChannelIds,
      openTargeting,
      targetPriceMin: minPrice,
      targetPriceMax: maxPrice,
      targetLanguage: langVal,
      targetCategory: catVal,
      targeting: {
        minPrice,
        maxPrice,
        languages: langVal && langVal !== "all" ? [langVal] : [],
        categories: catVal && catVal !== "all" ? [catVal] : [],
        openTargeting,
        specificChannelIds
      }
    };
  }

  function resetCampaignForm() {
    setEditingCampaignId("");
    quickAdState = {
      active: false,
      targetUrl: "",
      ctaKey: "open_app",
      ctaLabel: "Open App",
      customCtaLabel: "",
      preview: null
    };
    if (quickAdPayloadInput) quickAdPayloadInput.value = "";
    if (quickAdUrlInput) quickAdUrlInput.value = "";
    if (quickAdCustomCtaInput) quickAdCustomCtaInput.value = "";
    ctxObj?.quickAdCtrl?.reset?.();
    applyAdFormatMode("standard");

    if (titleInput) titleInput.value = "";
    if (contentInput) contentInput.value = "";
    if (budgetInput) budgetInput.value = "";
    if (btnPreset) btnPreset.value = "Open";
    if (btnCustom) {
      btnCustom.value = "";
      btnCustom.classList.add("hidden");
    }
    if (btnUrl) btnUrl.value = "";
    if (scheduleSelect) scheduleSelect.value = "immediate";
    if (scheduleAtInput) {
      scheduleAtInput.value = "";
      scheduleAtInput.classList.add("hidden");
    }
    clearUploadedMediaState();
    selectedChannelIdsForCampaign.clear();
    updateSelectedChannelsBadge();
    currentCampaignStep = 1;
    goToCampaignStep(1);
  }

  async function openWizardWithFormat(format = "standard") {
    closeFormatChooserModal();
    if (!getEditingCampaignId()) {
      resetCampaignForm();
    }
    applyAdFormatMode(format);
    showOnlyPanel("create-campaign-panel", panelsGroupSelector);
    highlightTopNavButton(null);
    goToCampaignStep(1);
    await refreshAdvertiserBalance();
    if (!verifiedChannelsCache.length) {
      await fetchAndRenderVerifiedChannels();
    } else {
      renderWizardSelectableChannels();
    }
  }

  async function openCampaignEditor(campaign) {
    if (!campaign || !campaign.id) return;

    resetCampaignForm();
    setEditingCampaignId(String(campaign.id));

    const isQuick = isQuickAdCampaign(campaign);
    applyAdFormatMode(isQuick ? "quick_ad" : "standard");

    if (isQuick) {
      const targetUrl = String(campaign.targetUrl || campaign.target_url || campaign.buttonUrl || "").trim();
      const ctaKey = String(campaign.ctaKey || campaign.cta_key || "open_app").trim();
      const customCtaLabel = String(
        campaign.customCtaLabel || campaign.custom_cta_label || ""
      ).trim();
      const previewPayload = campaign.previewPayload || campaign.preview_payload || null;
      quickAdState = {
        active: true,
        targetUrl,
        ctaKey,
        ctaLabel: String(campaign.buttonText || "Open App").trim(),
        customCtaLabel,
        preview: previewPayload
      };
      if (quickAdUrlInput) quickAdUrlInput.value = targetUrl;
      if (quickAdCtaSelect && ctaKey) quickAdCtaSelect.value = ctaKey;
      if (quickAdCustomCtaInput) quickAdCustomCtaInput.value = customCtaLabel;
      if (quickAdPayloadInput && previewPayload) {
        quickAdPayloadInput.value = JSON.stringify({
          targetUrl,
          ctaKey,
          customCtaLabel,
          custom_cta_label: customCtaLabel,
          buttonText: campaign.buttonText || "Open App",
          previewPayload
        });
      }
      ctxObj?.quickAdCtrl?.hydrateFromCampaign?.(campaign);
    }

    if (titleInput) titleInput.value = String(campaign.title || "");
    const bodyText = String(
      campaign.adText ?? campaign.postText ?? campaign.content ?? ""
    );
    if (contentInput) contentInput.value = bodyText;

    const budgetVal = Number(
      campaign.budgetUsd ?? campaign.totalBudget ?? campaign.budget ?? 0
    );
    if (budgetInput) budgetInput.value = budgetVal > 0 ? String(budgetVal) : "";

    const rawBtnText = String(campaign.buttonText || "Open").trim();
    const presetOptions = btnPreset
      ? Array.from(btnPreset.options).map((o) => o.value)
      : ["Open", "Visit", "Join", "More"];
    if (btnPreset) {
      if (presetOptions.includes(rawBtnText) && rawBtnText !== "custom") {
        btnPreset.value = rawBtnText;
        btnCustom?.classList.add("hidden");
        if (btnCustom) btnCustom.value = "";
      } else {
        btnPreset.value = "custom";
        if (btnCustom) {
          btnCustom.value = rawBtnText;
          btnCustom.classList.remove("hidden");
        }
      }
    }

    if (btnUrl) btnUrl.value = String(campaign.buttonUrl || "");

    const t = campaign.targeting || {};
    if (openTargetCheckbox) {
      openTargetCheckbox.checked = Boolean(t.openTargeting ?? campaign.openTargeting);
    }
    if (minPriceInput && (t.minPrice !== undefined || campaign.targetPriceMin !== undefined)) {
      minPriceInput.value = String(t.minPrice ?? campaign.targetPriceMin ?? 1);
    }
    if (maxPriceInput && (t.maxPrice !== undefined || campaign.targetPriceMax !== undefined)) {
      maxPriceInput.value = String(t.maxPrice ?? campaign.targetPriceMax ?? 3);
    }

    const langFromArray =
      Array.isArray(t.languages) && t.languages.length > 0 ? String(t.languages[0]) : "";
    const resolvedLang = langFromArray || String(campaign.targetLanguage || "all");
    if (targetLangSelect) {
      targetLangSelect.value = resolvedLang;
    }

    const catFromArray =
      Array.isArray(t.categories) && t.categories.length > 0 ? String(t.categories[0]) : "";
    const resolvedCat = catFromArray || String(campaign.targetCategory || "all");
    if (targetCatSelect) {
      targetCatSelect.value = resolvedCat;
    }

    const specificIds = Array.isArray(t.specificChannelIds)
      ? t.specificChannelIds
      : Array.isArray(campaign.selectedChannelIds)
        ? campaign.selectedChannelIds
        : [];
    selectedChannelIdsForCampaign = new Set(specificIds.map(String).filter(Boolean));
    updateSelectedChannelsBadge();

    const rawMediaUrl = String(campaign.mediaUrl || "").trim();
    const rawMediaType = inferMediaTypeFromCampaign(campaign);
    if (!isQuick && rawMediaUrl && rawMediaType !== "none") {
      uploadedMedia = {
        mediaUrl: rawMediaUrl,
        mediaType: rawMediaType,
        localPreviewUrl: ""
      };
      setMediaFileNameDisplay("");
      if (mediaStatusEl) {
        mediaStatusEl.textContent = safeTranslate(
          "mediaAlreadyAttached",
          "✅ Media already attached to campaign"
        );
      }
    }

    const schedType = String(campaign.scheduleType || "immediate");
    if (scheduleSelect) {
      scheduleSelect.value = schedType;
    }
    if (scheduleAtInput) {
      const showSchedDate = schedType === "custom_date";
      scheduleAtInput.classList.toggle("hidden", !showSchedDate);
      if (campaign.scheduledAt) {
        const dt = new Date(campaign.scheduledAt);
        if (!Number.isNaN(dt.getTime())) {
          const pad = (n) => String(n).padStart(2, "0");
          scheduleAtInput.value = `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}T${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
        }
      } else {
        scheduleAtInput.value = "";
      }
    }

    showOnlyPanel("create-campaign-panel", panelsGroupSelector);
    highlightTopNavButton(null);
    goToCampaignStep(1);
    await refreshAdvertiserBalance();
    if (!verifiedChannelsCache.length) {
      await fetchAndRenderVerifiedChannels();
    } else {
      renderWizardSelectableChannels();
    }
    showToast(
      safeTranslate("editingCampaignToast", "Editing campaign: {title}", {
        title: campaign.title || ""
      })
    );
  }

  function formatDispatchToastMessage(baseMessage, responseData, isDraft = false) {
    const summary =
      responseData?.dispatchSummary ||
      (responseData?.publishedChannelsCount !== undefined ||
      responseData?.eligibleChannelsCount !== undefined
        ? {
            publishedChannelsCount: responseData.publishedChannelsCount ?? 0,
            eligibleChannelsCount: responseData.eligibleChannelsCount ?? 0
          }
        : null);

    if (!summary || typeof summary !== "object") {
      return baseMessage;
    }

    const publishedCount = Number(summary.publishedChannelsCount ?? 0);
    const eligibleCount = Number(summary.eligibleChannelsCount ?? 0);

    if (isDraft) {
      return safeTranslate(
        "draftEligibleChannelsInfo",
        "{message} (Available matching channels: {eligible})",
        { message: baseMessage, eligible: eligibleCount }
      );
    }

    if (publishedCount > 0) {
      return safeTranslate(
        "publishedChannelsSummary",
        "{message} — Published to {published} of {eligible} eligible channels",
        { message: baseMessage, published: publishedCount, eligible: eligibleCount }
      );
    }

    return safeTranslate(
      "waitingMatchingChannelSummary",
      "{message} — Waiting for a matching channel (Eligible: {eligible})",
      { message: baseMessage, eligible: eligibleCount }
    );
  }

  async function submitCampaignPayload(payload, successToast, refreshBalanceAfter = false) {
    if (isUploadingMedia) {
      showToast(
        safeTranslate("waitMediaUploadComplete", "Please wait until media upload finishes first")
      );
      return;
    }

    const editingId = getEditingCampaignId();
    let response;

    if (editingId) {
      const updateBody = {
        ...payload,
        status: payload.saveAsDraft ? "draft" : payload.status || "active"
      };
      response =
        typeof apiService?.updateCampaign === "function"
          ? await apiService.updateCampaign(editingId, updateBody)
          : await apiUpdateCampaign(editingId, updateBody);
    } else {
      response =
        typeof apiService?.createCampaign === "function"
          ? await apiService.createCampaign(payload)
          : await createCampaign(payload);
    }

    resetCampaignForm();
    openMyCampaignsView();
    showToast(formatDispatchToastMessage(successToast, response, Boolean(payload?.saveAsDraft)));
    await renderMyCampaigns();
    if (refreshBalanceAfter) {
      await refreshAdvertiserBalance();
    }
  }

  function paintCampaignsFromCache(userId) {
    if (!myCampaignsListEl) return;

    const campaigns = Array.isArray(campaignsCache) ? campaignsCache : [];
    const activeCount = campaigns.filter((c) => c?.status === "active").length;
    const badgeEl = document.getElementById("badge-campaigns");
    if (badgeEl) {
      badgeEl.textContent = String(activeCount);
      badgeEl.classList.toggle("hidden", activeCount === 0);
    }

    const filtered =
      campaignStatusFilter === "all"
        ? campaigns
        : campaigns.filter(
            (c) => String(c?.status || "").toLowerCase() === campaignStatusFilter
          );

    if (!filtered.length) {
      const emptyCampaignsText = safeTranslate(
        "noCampaignsInFilter",
        "No matching campaigns in this section right now."
      );
      myCampaignsListEl.innerHTML = `<div class="item-card"><p class="hint-text">${escapeHtml(emptyCampaignsText)}</p></div>`;
      return;
    }

    const statusLabels = {
      active: safeTranslate("statusActive", "Active"),
      paused: safeTranslate("statusPaused", "Paused"),
      scheduled: safeTranslate("statusScheduled", "Scheduled"),
      draft: safeTranslate("statusDraft", "Draft"),
      ended: safeTranslate("statusEnded", "Ended"),
      completed: safeTranslate("statusCompleted", "Completed")
    };

    const viewsLabel = escapeHtml(safeTranslate("viewsLabel", "Views"));
    const channelsLabel = escapeHtml(safeTranslate("channelsLabel", "Channels"));
    const remainingLabel = escapeHtml(safeTranslate("remainingBudgetLabel", "Remaining"));
    const spentLabel = escapeHtml(safeTranslate("spentBudgetLabel", "Spent"));
    const openTargetBadgeText = escapeHtml(
      safeTranslate("openTargetingBadge", "Open Targeting")
    );
    const quickAdBadgeText = escapeHtml(safeTranslate("quick_ad_badge", "Quick Ad"));
    const pauseBtnText = escapeHtml(safeTranslate("pauseCampaignBtn", "⏸️ Pause"));
    const topupPlaceholder = escapeHtml(
      safeTranslate("topupBudgetPlaceholder", "Add budget ($)")
    );
    const resumeBtnText = escapeHtml(safeTranslate("resumeCampaignBtn", "▶️ Resume"));
    const settleBtnText = escapeHtml(
      safeTranslate("settleCampaignBtn", "🏁 End & Refund Remaining")
    );
    const editBtnText = escapeHtml(safeTranslate("editCampaignBtn", "✏️ Edit"));
    const deleteBtnText = escapeHtml(safeTranslate("deleteCampaignBtn", "🗑️ Delete"));
    const defaultCampaignTitle = safeTranslate("defaultCampaignTitle", "Ad Campaign");

    myCampaignsListEl.innerHTML = filtered
      .map((c) => {
        const statusKey = String(c?.status || "active").toLowerCase();
        const statusLabel = escapeHtml(statusLabels[statusKey] || statusKey);
        const rawTitle = c?.title || defaultCampaignTitle;
        const safeTitle = escapeHtml(rawTitle);
        const safeId = escapeHtml(c?.id || "");
        const totalBudget = Number(c?.budgetUsd ?? c?.totalBudget ?? c?.budget ?? 0);
        const remainingBudget = getCampaignRemainingUsd(c);
        const spentBudget = getCampaignSpentUsd(c);
        const totalViews = getCampaignTotalViews(c);
        const channelsPublished = getCampaignChannelsPublished(c);
        const inferredMediaType = inferMediaTypeFromCampaign(c);
        const campaignMediaHtml = renderCampaignMediaHtml(
          inferredMediaType,
          c?.mediaUrl || "",
          rawTitle
        );
        const budgetRewardHtml = renderCampaignBudgetRewardBadgeHtml(
          c,
          totalBudget,
          spentBudget,
          remainingBudget
        );

        const canPause = statusKey === "active";
        const canResume = statusKey === "paused" || statusKey === "draft";
        const canSettle = (statusKey === "active" || statusKey === "paused") && !c?.settled;
        const canEdit = statusKey !== "completed";
        const canDelete = true;

        return `
          <div class="item-card">
            <div class="item-header" style="gap:10px;align-items:flex-start;">
              <div style="min-width:0;flex:1;">
                <strong style="word-break:break-word;line-height:1.4;">${safeTitle}</strong>
                ${isQuickAdCampaign(c) ? `<span class="pill" style="margin-inline-start:6px;font-size:0.72rem;">⚡ ${quickAdBadgeText}</span>` : ""}
              </div>
              <span class="status-pill status-${escapeHtml(statusKey)}" style="flex-shrink:0;">${statusLabel}</span>
            </div>
            ${campaignMediaHtml}
            <p class="hint-text">
              👁️ ${viewsLabel}: <strong>${formatNumberEn(totalViews)}</strong> |
              📢 ${channelsLabel}: <strong>${formatNumberEn(channelsPublished)}</strong>
            </p>
            <p class="hint-text">
              💰 ${remainingLabel}: <strong>$${remainingBudget.toFixed(2)}</strong> / $${totalBudget.toFixed(2)} |
              💸 ${spentLabel}: <strong>$${spentBudget.toFixed(2)}</strong>
              ${c?.openTargeting ? ` | 🌍 ${openTargetBadgeText}` : ""}
            </p>
            ${budgetRewardHtml}

            <div class="row-gap mt-8" style="flex-wrap:wrap;">
              ${
                canPause
                  ? `<button class="secondary-btn btn-sm btn-pause-campaign" data-id="${safeId}" type="button">${pauseBtnText}</button>`
                  : ""
              }
              ${
                canResume
                  ? `
                    <input id="topup-${safeId}" type="number" min="0" step="1" placeholder="${topupPlaceholder}" class="modern-input input-sm" style="max-width:130px;" />
                    <button class="primary-btn btn-sm btn-resume-campaign" data-id="${safeId}" type="button">${resumeBtnText}</button>
                  `
                  : ""
              }
              ${
                canSettle
                  ? `<button class="ghost-btn btn-sm btn-settle-campaign" data-id="${safeId}" type="button">${settleBtnText}</button>`
                  : ""
              }
              ${
                canEdit
                  ? `<button class="secondary-btn btn-sm btn-edit-campaign" data-id="${safeId}" type="button">${editBtnText}</button>`
                  : ""
              }
              ${
                canDelete
                  ? `<button class="ghost-btn btn-sm btn-delete-campaign" data-id="${safeId}" type="button">${deleteBtnText}</button>`
                  : ""
              }
            </div>
          </div>
        `;
      })
      .join("");

    myCampaignsListEl.querySelectorAll(".btn-pause-campaign").forEach((btn) => {
      if (btn.dataset.bound) return;
      btn.dataset.bound = "true";
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-id") || "";
        try {
          if (typeof apiService?.updateCampaign === "function") {
            await apiService.updateCampaign(id, { status: "paused" });
          } else {
            await apiUpdateCampaign(id, { status: "paused" });
          }
          showToast(safeTranslate("campaignPausedToast", "Campaign paused"));
          await renderMyCampaigns();
        } catch (err) {
          showToast(err?.message || safeTranslate("campaignPauseFailed", "Failed to pause campaign"));
        }
      });
    });

    myCampaignsListEl.querySelectorAll(".btn-resume-campaign").forEach((btn) => {
      if (btn.dataset.bound) return;
      btn.dataset.bound = "true";
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-id") || "";
        const rawTopup = document.getElementById(`topup-${id}`)?.value ?? "0";
        const addBudget = Number(normalizeLatinDigits(rawTopup));
        try {
          let res;
          if (typeof apiService?.resumeCampaign === "function") {
            res = await apiService.resumeCampaign(id, userId, addBudget);
          } else {
            res = await requestApi(`/campaigns/${encodeURIComponent(id)}/resume`, {
              method: "POST",
              body: JSON.stringify({ advertiserId: userId, addBudget })
            });
          }
          showToast(
            formatDispatchToastMessage(
              safeTranslate("campaignResumedToast", "Campaign resumed and queued for publishing"),
              res,
              false
            )
          );
          await renderMyCampaigns();
          await refreshAdvertiserBalance();
        } catch (err) {
          showToast(err?.message || safeTranslate("campaignResumeFailed", "Failed to resume campaign"));
        }
      });
    });

    myCampaignsListEl.querySelectorAll(".btn-settle-campaign").forEach((btn) => {
      if (btn.dataset.bound) return;
      btn.dataset.bound = "true";
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-id") || "";
        try {
          const res = await settleCampaignBudget(id);
          const refunded = Number(res?.refundAmountUsd || 0);
          showToast(
            refunded > 0
              ? safeTranslate(
                  "campaignSettledRefundToast",
                  "Campaign ended and ${amount} refunded to your balance",
                  { amount: `$${refunded.toFixed(2)}` }
                )
              : safeTranslate("campaignSettledToast", "Campaign ended successfully")
          );
          await renderMyCampaigns();
          await refreshAdvertiserBalance();
        } catch (err) {
          showToast(err?.message || safeTranslate("campaignSettleFailed", "Failed to end campaign"));
        }
      });
    });

    myCampaignsListEl.querySelectorAll(".btn-edit-campaign").forEach((btn) => {
      if (btn.dataset.bound) return;
      btn.dataset.bound = "true";
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-id") || "";
        const targetCampaign = campaignsCache.find((item) => String(item?.id) === String(id));
        if (targetCampaign) {
          await openCampaignEditor(targetCampaign);
        }
      });
    });

    myCampaignsListEl.querySelectorAll(".btn-delete-campaign").forEach((btn) => {
      if (btn.dataset.bound) return;
      btn.dataset.bound = "true";
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-id") || "";
        const targetCampaign = campaignsCache.find((item) => String(item?.id) === String(id));
        const label = targetCampaign?.title
          ? `"${targetCampaign.title}"`
          : safeTranslate("thisCampaignLabel", "this campaign");
        const confirmed =
          typeof window.confirm === "function"
            ? window.confirm(
                safeTranslate("confirmDeleteCampaign", "Are you sure you want to delete {label}?", {
                  label
                })
              )
            : true;
        if (!confirmed) return;

        btn.disabled = true;
        try {
          const res = await deleteCampaign(id);
          const refunded = Number(res?.refundedAmountUsd || 0);
          if (getEditingCampaignId() === String(id)) {
            resetCampaignForm();
          }
          showToast(
            refunded > 0
              ? safeTranslate(
                  "campaignDeletedRefundToast",
                  "Campaign deleted and {amount} refunded to your balance",
                  { amount: `$${refunded.toFixed(2)}` }
                )
              : safeTranslate("campaignDeletedToast", "Campaign deleted successfully")
          );
          await renderMyCampaigns();
          await refreshAdvertiserBalance();
        } catch (err) {
          showToast(err?.message || safeTranslate("campaignDeleteFailed", "Failed to delete campaign"));
        } finally {
          btn.disabled = false;
        }
      });
    });
  }

  async function renderMyCampaigns() {
    const userId = resolveAdvertiserId(apiService, ctxObj);
    if (!myCampaignsListEl) return;

    try {
      let campaigns = [];
      if (typeof apiService?.getMyCampaigns === "function") {
        const res = await apiService.getMyCampaigns(userId, FORCE_SYNC_OPTIONS);
        campaigns = Array.isArray(res?.campaigns) ? res.campaigns : [];
      } else if (typeof apiService?.getCampaigns === "function") {
        const res = await apiService.getCampaigns(FORCE_SYNC_OPTIONS);
        campaigns = Array.isArray(res?.campaigns) ? res.campaigns : [];
      } else {
        const res = await apiFetchCampaigns(userId, FORCE_SYNC_OPTIONS);
        campaigns = Array.isArray(res?.campaigns) ? res.campaigns : [];
      }

      campaignsCache = campaigns;
      paintCampaignsFromCache(userId);
    } catch (err) {
      showToast(err?.message || safeTranslate("campaignsLoadFailed", "Failed to load campaigns"));
    }
  }

  function applyLiveStatsPayload(liveData) {
    if (!liveData || typeof liveData !== "object") return;
    const userId = resolveAdvertiserId(apiService, ctxObj);

    const liveBalance = extractBalanceFromPayload(liveData);
    if (liveBalance !== null) {
      applyAdvertiserBalance(liveBalance);
    }

    const prevList = [...campaignsCache];
    const nextList = mergeCampaignsWithLiveStats(prevList, liveData);
    if (hasCampaignMetricsChanged(prevList, nextList)) {
      campaignsCache = nextList;
      if (!isUserEditingInsideCampaignsList()) {
        paintCampaignsFromCache(userId);
      }
    }
  }

  async function syncLiveCampaignStats() {
    const userId = resolveAdvertiserId(apiService, ctxObj);
    if (!userId) return null;

    try {
      const [liveData, freshCampaignsRes] = await Promise.all([
        typeof apiService?.fetchLiveStats === "function"
          ? apiService.fetchLiveStats(userId, FORCE_SYNC_OPTIONS)
          : fetchLiveStats(userId, FORCE_SYNC_OPTIONS),
        typeof apiService?.getMyCampaigns === "function"
          ? apiService.getMyCampaigns(userId, FORCE_SYNC_OPTIONS).catch(() => null)
          : apiFetchCampaigns(userId, FORCE_SYNC_OPTIONS).catch(() => null)
      ]);

      const freshCampaigns = Array.isArray(freshCampaignsRes?.campaigns)
        ? freshCampaignsRes.campaigns
        : null;

      if (freshCampaigns) {
        const mergedWithLive = liveData
          ? mergeCampaignsWithLiveStats(freshCampaigns, liveData)
          : freshCampaigns;
        if (hasCampaignMetricsChanged(campaignsCache, mergedWithLive)) {
          campaignsCache = mergedWithLive;
          if (!isUserEditingInsideCampaignsList()) {
            paintCampaignsFromCache(userId);
          }
        }
        if (liveData) {
          const liveBalance = extractBalanceFromPayload(liveData);
          if (liveBalance !== null) {
            applyAdvertiserBalance(liveBalance);
          }
        }
        return liveData || { campaigns: mergedWithLive };
      }

      if (!liveData) return null;
      applyLiveStatsPayload(liveData);
      return liveData;
    } catch {
      return null;
    }
  }

  async function handleSelectCampaignChannelFromExternalEvent(channelId) {
    const cleanChannelId = String(channelId || "").trim();
    if (!cleanChannelId) return;

    closeFormatChooserModal();

    if (!getEditingCampaignId()) {
      resetCampaignForm();
    }

    selectedChannelIdsForCampaign.add(cleanChannelId);
    if (openTargetCheckbox) {
      openTargetCheckbox.checked = false;
    }
    syncBudgetAndBalanceState();

    try {
      if (!verifiedChannelsCache.length) {
        await fetchAndRenderVerifiedChannels();
      } else {
        renderWizardSelectableChannels();
      }
    } catch {
      renderWizardSelectableChannels();
    }
    updateSelectedChannelsBadge();

    showOnlyPanel("create-campaign-panel", panelsGroupSelector);
    highlightTopNavButton(null);
    currentCampaignStep = 1;
    goToCampaignStep(1);
    renderStep3SummaryAndPreview();

    try {
      await refreshAdvertiserBalance();
    } catch {
      // Ignore balance refresh failures during external channel selection
    }

    showToast(
      safeTranslate("channelSelectedForCampaign", "Channel selected for campaign — complete your ad details")
    );
  }

  function bindSelectChannelEventListener() {
    if (selectChannelEventBound || typeof window === "undefined") return;
    selectChannelEventBound = true;

    window.addEventListener("tg-ads:select-campaign-channel", (event) => {
      const detail = event?.detail;
      const channelId =
        typeof detail === "string"
          ? detail
          : detail?.channelId ?? detail?.id ?? "";
      handleSelectCampaignChannelFromExternalEvent(channelId).catch(() => {});
    });

    window.addEventListener("telega:select-campaign-channel", (event) => {
      const detail = event?.detail;
      const channelId =
        typeof detail === "string"
          ? detail
          : detail?.channelId ?? detail?.id ?? "";
      handleSelectCampaignChannelFromExternalEvent(channelId).catch(() => {});
    });
  }

  function bindLiveStatsEventListener() {
    if (liveStatsEventBound || typeof window === "undefined") return;
    liveStatsEventBound = true;

    window.addEventListener("tgads:live-stats-updated", (event) => {
      const detail = event?.detail;
      if (detail && typeof detail === "object") {
        applyLiveStatsPayload(detail);
      }
      syncLiveCampaignStats().catch(() => {});
    });
  }

  function startLiveCampaignStatsPolling() {
    bindLiveStatsEventListener();

    if (!liveStatsVisibilityBound && typeof document !== "undefined") {
      liveStatsVisibilityBound = true;
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") {
          syncLiveCampaignStats().catch(() => {});
        }
      });
    }

    if (liveStatsTimerId) {
      clearInterval(liveStatsTimerId);
      liveStatsTimerId = null;
    }

    liveStatsTimerId = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") {
        return;
      }
      syncLiveCampaignStats().catch(() => {});
    }, LIVE_STATS_INTERVAL_MS);
  }

  bindWalletUpdateEventListener();
  bindSelectChannelEventListener();
  startLiveCampaignStatsPolling();

  function renderVerifiedChannelsList() {
    if (!verifiedListEl) return;
    const lang = typeof getLang === "function" ? getLang() : "ar";
    const searchQuery = (document.getElementById("search-verified-channels")?.value || "")
      .trim()
      .toLowerCase();

    const filtered = verifiedChannelsCache.filter((ch) => {
      if (onlyFavorites && !favoriteChannelIds.has(String(ch?.id))) return false;
      if (!searchQuery) return true;
      return (
        (ch?.title || "").toLowerCase().includes(searchQuery) ||
        (ch?.username || "").toLowerCase().includes(searchQuery)
      );
    });

    if (!filtered.length) {
      const noSearchMatchMsg = safeTranslate(
        "noVerifiedChannelsMatchSearch",
        "No verified channels match your search."
      );
      verifiedListEl.innerHTML = `<div class="item-card"><p class="hint-text">${escapeHtml(noSearchMatchMsg)}</p></div>`;
      return;
    }

    const subscribersWord = escapeHtml(safeTranslate("subscribersLabel", "subscribers"));
    const langFieldLabel = escapeHtml(safeTranslate("languageLabel", "Language"));
    const catFieldLabel = escapeHtml(safeTranslate("categoryLabel", "Category"));
    const inFavoritesText = escapeHtml(safeTranslate("inFavoritesBtn", "⭐ In Favorites"));
    const addToFavoritesText = escapeHtml(safeTranslate("addToFavoritesBtn", "☆ Favorite"));
    const publishHereText = escapeHtml(safeTranslate("publishHereBtn", "📢 Publish Ad Here"));

    verifiedListEl.innerHTML = filtered
      .map((ch) => {
        const rawId = String(ch?.id ?? "");
        const safeId = escapeHtml(rawId);
        const displayTitle = ch?.title || ch?.username || "";
        const safeTitle = escapeHtml(displayTitle);
        const safeUser = ch?.username ? `@${escapeHtml(ch.username.replace(/^@/, ""))}` : "";
        const isFav = favoriteChannelIds.has(rawId);
        const metaCategories = window.__TG_ADS_META__?.categories || window.__TELEGA_META__?.categories || [];
        const catObj = metaCategories.find((x) => x.id === ch?.category);
        const catText = escapeHtml(
          catObj ? (lang === "ar" ? catObj.ar : catObj.en) : ch?.category || ""
        );
        const avatarHtml = renderChannelAvatarHtml(ch, displayTitle);
        const safeLang = escapeHtml(ch?.language || "");
        const subscribers = Number(ch?.subscribers || 0);
        const cpmPrice = Number(ch?.cpmPrice || 1);

        return `
          <div class="item-card">
            <div class="item-top">
              <div class="item-header" style="margin-bottom:0;min-width:0;flex:1;">
                ${avatarHtml}
                <div style="min-width:0;">
                  <strong style="display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${safeTitle}</strong>
                  <div class="hint-text" style="font-size:0.8rem;">${safeUser ? `${safeUser} • ` : ""}${formatNumberEn(subscribers)} ${subscribersWord}</div>
                </div>
              </div>
              <span class="pill" style="flex-shrink:0;">$${cpmPrice.toFixed(2)} CPM</span>
            </div>
            <p class="hint-text mt-8">${langFieldLabel}: ${safeLang} | ${catFieldLabel}: ${catText}</p>
            <div class="row-gap mt-8">
              <button class="secondary-btn btn-fav-channel" data-id="${safeId}" type="button">
                ${isFav ? inFavoritesText : addToFavoritesText}
              </button>
              <button class="primary-btn full-width btn-publish-here" data-id="${safeId}" type="button">
                ${publishHereText}
              </button>
            </div>
          </div>
        `;
      })
      .join("");
  }

  async function handleFavoriteToggle(channelId) {
    const uid = resolveAdvertiserId(apiService, ctxObj);
    if (!uid || !channelId) return;

    try {
      const favFn =
        typeof apiService?.toggleFavoriteChannel === "function"
          ? apiService.toggleFavoriteChannel.bind(apiService)
          : apiToggleFavoriteChannel;
      const res = await favFn(uid, channelId);
      const list = Array.isArray(res?.favoriteChannels) ? res.favoriteChannels.map(String) : [];
      favoriteChannelIds = new Set(list);
      renderVerifiedChannelsList();
    } catch (err) {
      showToast(err?.message || safeTranslate("favoriteToggleFailed", "Failed to update favorites"));
    }
  }

  async function fetchAndRenderVerifiedChannels() {
    const search = document.getElementById("search-verified-channels")?.value || "";
    try {
      if (typeof apiService?.getVerifiedChannels === "function") {
        const res = await apiService.getVerifiedChannels({ search });
        verifiedChannelsCache = Array.isArray(res?.channels) ? res.channels : [];
      } else {
        const res = await apiFetchVerifiedChannels();
        verifiedChannelsCache = Array.isArray(res?.channels) ? res.channels : [];
      }
      renderVerifiedChannelsList();
      renderWizardSelectableChannels();
    } catch (err) {
      showToast(
        err?.message || safeTranslate("verifiedChannelsLoadFailed", "Failed to load verified channels")
      );
    }
  }

  async function renderPublishLogs() {
    if (!publishLogsListEl || typeof apiService?.getPublishLogs !== "function") return;
    const userId = resolveAdvertiserId(apiService, ctxObj);
    try {
      const { logs } = await apiService.getPublishLogs(userId);
      if (!logs || !logs.length) {
        const noLogsMsg = safeTranslate(
          "noPublishLogsYet",
          "No publish logs recorded yet."
        );
        publishLogsListEl.innerHTML = `<div class="item-card"><p class="hint-text">${escapeHtml(noLogsMsg)}</p></div>`;
        return;
      }

      const activeLang = typeof getLang === "function" ? getLang() : "ar";
      const locale = String(activeLang).toLowerCase().startsWith("en") ? "en-US" : "ar-EG";
      const campaignPrefix = escapeHtml(safeTranslate("campaignLogPrefix", "Campaign #"));
      const countedViewsLabel = escapeHtml(safeTranslate("countedViewsLabel", "Counted Views"));
      const settlementLabel = escapeHtml(safeTranslate("settlementAmountLabel", "Settlement"));

      publishLogsListEl.innerHTML = logs
        .map((l) => {
          const dateStr = l?.publishedAt
            ? new Date(l.publishedAt).toLocaleString(locale, {
                dateStyle: "short",
                timeStyle: "short"
              })
            : "";
          return `
            <div class="item-card">
              <div class="item-header">
                <strong>${campaignPrefix}${escapeHtml(String(l?.campaignId || "").slice(-6))}</strong>
                <span class="pill">${escapeHtml(dateStr)}</span>
              </div>
              <p class="hint-text">
                👁️ ${countedViewsLabel}: <strong>${formatNumberEn(l?.countedViews || 0)}</strong> |
                💵 ${settlementLabel}: <strong>$${Number(l?.settledAmount || 0).toFixed(2)}</strong>
              </p>
            </div>
          `;
        })
        .join("");
    } catch (err) {
      showToast(err?.message || safeTranslate("publishLogsLoadFailed", "Failed to load publish logs"));
    }
  }

  // ==================== Chooser & 3-Step Wizard Event Bindings ====================

  if (closeChooserBtn && !closeChooserBtn.dataset.bound) {
    closeChooserBtn.dataset.bound = "true";
    closeChooserBtn.addEventListener("click", closeFormatChooserModal);
  }

  if (chooserModal && !chooserModal.dataset.bound) {
    chooserModal.dataset.bound = "true";
    chooserModal.addEventListener("click", (e) => {
      if (e.target === chooserModal) {
        closeFormatChooserModal();
      }
    });
  }

  if (chooseStandardBtn && !chooseStandardBtn.dataset.bound) {
    chooseStandardBtn.dataset.bound = "true";
    chooseStandardBtn.addEventListener("click", () => {
      openWizardWithFormat("standard").catch(() => {});
    });
  }

  if (chooseQuickAdBtn && !chooseQuickAdBtn.dataset.bound) {
    chooseQuickAdBtn.dataset.bound = "true";
    chooseQuickAdBtn.addEventListener("click", () => {
      openWizardWithFormat("quick_ad").catch(() => {});
    });
  }

  if (toggleCreateBtn && !toggleCreateBtn.dataset.bound) {
    toggleCreateBtn.dataset.bound = "true";
    toggleCreateBtn.addEventListener("click", async () => {
      const isCurrentlyHidden = panel?.classList.contains("hidden");
      if (isCurrentlyHidden) {
        if (getEditingCampaignId()) {
          showOnlyPanel("create-campaign-panel", panelsGroupSelector);
          highlightTopNavButton(null);
          goToCampaignStep(currentCampaignStep || 1);
          await refreshAdvertiserBalance();
          if (!verifiedChannelsCache.length) {
            await fetchAndRenderVerifiedChannels();
          } else {
            renderWizardSelectableChannels();
          }
          return;
        }
        if (chooserModal) {
          openFormatChooserModal();
        } else {
          await openWizardWithFormat("standard");
        }
      } else {
        openMyCampaignsView();
      }
    });
  }

  if (closeWizardBtn && !closeWizardBtn.dataset.bound) {
    closeWizardBtn.dataset.bound = "true";
    closeWizardBtn.addEventListener("click", () => {
      setEditingCampaignId("");
      openMyCampaignsView();
    });
  }

  document.querySelectorAll(".campaign-step-tab").forEach((tab) => {
    if (tab.dataset.bound) return;
    tab.dataset.bound = "true";
    tab.addEventListener("click", () => {
      goToCampaignStep(Number(tab.dataset.campaignStep));
    });
  });

  const step1NextBtn = document.getElementById("btn-camp-step1-next");
  if (step1NextBtn && !step1NextBtn.dataset.bound) {
    step1NextBtn.dataset.bound = "true";
    step1NextBtn.addEventListener("click", () => goToCampaignStep(2));
  }

  const step2BackBtn = document.getElementById("btn-camp-step2-back");
  if (step2BackBtn && !step2BackBtn.dataset.bound) {
    step2BackBtn.dataset.bound = "true";
    step2BackBtn.addEventListener("click", () => goToCampaignStep(1));
  }

  const step2NextBtn = document.getElementById("btn-camp-step2-next");
  if (step2NextBtn && !step2NextBtn.dataset.bound) {
    step2NextBtn.dataset.bound = "true";
    step2NextBtn.addEventListener("click", () => goToCampaignStep(3));
  }

  const step3BackBtn = document.getElementById("btn-camp-step3-back");
  if (step3BackBtn && !step3BackBtn.dataset.bound) {
    step3BackBtn.dataset.bound = "true";
    step3BackBtn.addEventListener("click", () => goToCampaignStep(2));
  }

  if (selectableChannelsEl && !selectableChannelsEl.dataset.bound) {
    selectableChannelsEl.dataset.bound = "true";
    selectableChannelsEl.addEventListener("click", (e) => {
      const selectAllBtn = e.target.closest('[data-action="select-all"]');
      if (selectAllBtn) {
        const visible = getFilteredWizardChannels();
        visible.forEach((ch) => {
          if (ch?.id !== undefined && ch?.id !== null) {
            selectedChannelIdsForCampaign.add(String(ch.id));
          }
        });
        renderWizardSelectableChannels();
        return;
      }

      const clearSelectionBtn = e.target.closest('[data-action="clear-selection"]');
      if (clearSelectionBtn) {
        const visibleIds = new Set(
          getFilteredWizardChannels().map((ch) => String(ch?.id ?? ""))
        );
        if (visibleIds.size > 0) {
          visibleIds.forEach((id) => selectedChannelIdsForCampaign.delete(id));
        } else {
          selectedChannelIdsForCampaign.clear();
        }
        renderWizardSelectableChannels();
        return;
      }

      const btn = e.target.closest(".btn-wizard-toggle-ch");
      if (!btn) return;
      const chId = String(btn.dataset.id || "");
      if (!chId) return;
      if (selectedChannelIdsForCampaign.has(chId)) {
        selectedChannelIdsForCampaign.delete(chId);
      } else {
        selectedChannelIdsForCampaign.add(chId);
      }
      renderWizardSelectableChannels();
    });
  }

  [targetLangSelect, targetCatSelect, minPriceInput, maxPriceInput].forEach((filterEl) => {
    if (!filterEl || filterEl.dataset.filterBound) return;
    filterEl.dataset.filterBound = "true";
    const eventName = filterEl.tagName === "SELECT" ? "change" : "input";
    filterEl.addEventListener(eventName, () => {
      if (currentCampaignStep === 2) {
        renderWizardSelectableChannels();
      } else {
        updateSelectedChannelsBadge();
      }
    });
  });

  if (btnPreset && !btnPreset.dataset.bound) {
    btnPreset.dataset.bound = "true";
    btnPreset.addEventListener("change", () => {
      btnCustom?.classList.toggle("hidden", btnPreset.value !== "custom");
      renderStep3SummaryAndPreview();
    });
  }

  [btnCustom, contentInput, titleInput, btnUrl, quickAdUrlInput, quickAdCustomCtaInput].forEach((el) => {
    if (!el || el.dataset.previewBound) return;
    el.dataset.previewBound = "true";
    el.addEventListener("input", () => {
      if (currentCampaignStep === 3) renderStep3SummaryAndPreview();
    });
  });

  if (quickAdCtaSelect && !quickAdCtaSelect.dataset.previewBound) {
    quickAdCtaSelect.dataset.previewBound = "true";
    quickAdCtaSelect.addEventListener("change", () => {
      if (currentCampaignStep === 3) renderStep3SummaryAndPreview();
    });
  }

  if (budgetInput && !budgetInput.dataset.bound) {
    budgetInput.dataset.bound = "true";
    budgetInput.addEventListener("input", () => {
      syncBudgetAndBalanceState();
      if (currentCampaignStep === 2) {
        renderWizardSelectableChannels();
      }
    });
  }

  if (openTargetCheckbox && !openTargetCheckbox.dataset.bound) {
    openTargetCheckbox.dataset.bound = "true";
    openTargetCheckbox.addEventListener("change", () => {
      syncBudgetAndBalanceState();
      if (currentCampaignStep === 2) {
        renderWizardSelectableChannels();
      }
    });
  }

  if (scheduleSelect && !scheduleSelect.dataset.bound) {
    scheduleSelect.dataset.bound = "true";
    scheduleSelect.addEventListener("change", () => {
      scheduleAtInput?.classList.toggle("hidden", scheduleSelect.value !== "custom_date");
      renderStep3SummaryAndPreview();
    });
  }

  if (scheduleAtInput && !scheduleAtInput.dataset.bound) {
    scheduleAtInput.dataset.bound = "true";
    scheduleAtInput.addEventListener("change", renderStep3SummaryAndPreview);
  }

  if (mediaChooseBtn && mediaInput && !mediaChooseBtn.dataset.bound) {
    mediaChooseBtn.dataset.bound = "true";
    mediaChooseBtn.addEventListener("click", (e) => {
      e.preventDefault();
      if (isUploadingMedia) return;
      mediaInput.click();
    });
  }

  if (mediaInput && !mediaInput.dataset.bound) {
    mediaInput.dataset.bound = "true";
    mediaInput.addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (!file) {
        clearUploadedMediaState();
        if (currentCampaignStep === 3) renderStep3SummaryAndPreview();
        return;
      }

      setMediaFileNameDisplay(file.name);

      if (file.size > MAX_MEDIA_SIZE_BYTES) {
        clearUploadedMediaState();
        const errMsg = safeTranslate(
          "mediaSizeLimitExceeded",
          "Media file size exceeds the maximum allowed limit (20MB)"
        );
        if (mediaStatusEl) mediaStatusEl.textContent = `❌ ${errMsg}`;
        showToast(errMsg);
        if (currentCampaignStep === 3) renderStep3SummaryAndPreview();
        return;
      }

      const localUrl = URL.createObjectURL(file);
      const inferredType = file.type.startsWith("video/") ? "video" : "photo";
      const mediaKindLabel =
        inferredType === "video"
          ? safeTranslate("mediaTypeVideo", "video")
          : safeTranslate("mediaTypePhoto", "photo");

      if (typeof apiService?.uploadMedia !== "function") {
        clearUploadedMediaState();
        const errMsg = safeTranslate(
          "mediaUploadServiceUnavailable",
          "Media upload service is currently unavailable"
        );
        if (mediaStatusEl) mediaStatusEl.textContent = `❌ ${errMsg}`;
        showToast(errMsg);
        return;
      }

      isUploadingMedia = true;
      if (submitBtn) submitBtn.disabled = true;
      if (saveDraftBtn) saveDraftBtn.disabled = true;

      try {
        if (mediaStatusEl) {
          mediaStatusEl.textContent = safeTranslate(
            "uploadingMediaProgress",
            "⏳ Uploading {type}...",
            { type: mediaKindLabel }
          );
        }
        const res = await apiService.uploadMedia(file);
        const remoteUrl = String(res?.mediaUrl || "").trim();
        if (!remoteUrl) {
          throw new Error(
            safeTranslate("mediaUrlMissingFromServer", "Server did not return a media URL")
          );
        }

        const resolvedType =
          res?.mediaType === "video" || res?.mediaType === "photo"
            ? res.mediaType
            : inferredType;
        const resolvedKindLabel =
          resolvedType === "video"
            ? safeTranslate("mediaTypeVideo", "video")
            : safeTranslate("mediaTypePhoto", "photo");

        uploadedMedia = {
          mediaUrl: remoteUrl,
          mediaType: resolvedType,
          localPreviewUrl: localUrl
        };

        if (mediaStatusEl) {
          mediaStatusEl.textContent = safeTranslate(
            "mediaUploadSuccess",
            "✅ {type} uploaded successfully",
            { type: resolvedKindLabel }
          );
        }
        if (currentCampaignStep === 3) {
          renderStep3SummaryAndPreview();
        }
      } catch (err) {
        clearUploadedMediaState();
        const errMsg =
          err?.message || safeTranslate("mediaUploadFailed", "Failed to upload media file");
        if (mediaStatusEl) mediaStatusEl.textContent = `❌ ${errMsg}`;
        showToast(errMsg);
        if (currentCampaignStep === 3) {
          renderStep3SummaryAndPreview();
        }
      } finally {
        isUploadingMedia = false;
        if (submitBtn) submitBtn.disabled = false;
        if (saveDraftBtn) saveDraftBtn.disabled = false;
      }
    });
  }

  if (submitBtn && !submitBtn.dataset.bound) {
    submitBtn.dataset.bound = "true";
    submitBtn.addEventListener("click", async () => {
      if (!validateStep(1) || !validateStep(2)) return;

      const isEditing = Boolean(getEditingCampaignId());
      submitBtn.disabled = true;
      try {
        await submitCampaignPayload(
          collectCampaignForm(false),
          isEditing
            ? safeTranslate("campaignUpdatedLaunchedToast", "🚀 Ad campaign updated and launched")
            : safeTranslate("campaignLaunchedToast", "🚀 Ad campaign launched successfully"),
          true
        );
      } catch (err) {
        showToast(err?.message || safeTranslate("campaignLaunchFailed", "Failed to launch campaign"));
      } finally {
        submitBtn.disabled = false;
      }
    });
  }

  if (saveDraftBtn && !saveDraftBtn.dataset.bound) {
    saveDraftBtn.dataset.bound = "true";
    saveDraftBtn.addEventListener("click", async () => {
      if (!validateStep(1)) return;

      const isEditing = Boolean(getEditingCampaignId());
      saveDraftBtn.disabled = true;
      try {
        await submitCampaignPayload(
          collectCampaignForm(true),
          isEditing
            ? safeTranslate("draftUpdatedToast", "💾 Draft updated successfully")
            : safeTranslate("draftSavedToast", "💾 Campaign saved as draft"),
          false
        );
      } catch (err) {
        showToast(err?.message || safeTranslate("draftSaveFailed", "Failed to save draft"));
      } finally {
        saveDraftBtn.disabled = false;
      }
    });
  }

  if (openMyCampaignsBtn && !openMyCampaignsBtn.dataset.bound) {
    openMyCampaignsBtn.dataset.bound = "true";
    openMyCampaignsBtn.addEventListener("click", async () => {
      openMyCampaignsView();
      await renderMyCampaigns();
    });
  }

  document.querySelectorAll(".campaign-status-filter").forEach((chip) => {
    if (chip.dataset.bound) return;
    chip.dataset.bound = "true";
    chip.addEventListener("click", async () => {
      campaignStatusFilter = chip.dataset.campFilter || "all";
      document.querySelectorAll(".campaign-status-filter").forEach((c) => {
        c.classList.toggle("active", c === chip);
      });
      await renderMyCampaigns();
    });
  });

  if (openVerifiedBtn && !openVerifiedBtn.dataset.bound) {
    openVerifiedBtn.dataset.bound = "true";
    openVerifiedBtn.addEventListener("click", async () => {
      closeFormatChooserModal();
      showOnlyPanel("verified-channels-panel", panelsGroupSelector);
      highlightTopNavButton(openVerifiedBtn);
      await fetchAndRenderVerifiedChannels();
    });
  }

  if (verifiedListEl && !verifiedListEl.dataset.bound) {
    verifiedListEl.dataset.bound = "true";
    verifiedListEl.addEventListener("click", async (e) => {
      const favBtn = e.target.closest(".btn-fav-channel");
      if (favBtn) {
        await handleFavoriteToggle(favBtn.getAttribute("data-id") || "");
        return;
      }

      const pubBtn = e.target.closest(".btn-publish-here");
      if (pubBtn) {
        const channelId = String(pubBtn.getAttribute("data-id") || "").trim();
        if (channelId) {
          selectedChannelIdsForCampaign.add(channelId);
          updateSelectedChannelsBadge();
        }
        if (!verifiedChannelsCache.length) {
          await fetchAndRenderVerifiedChannels();
        }
        closeFormatChooserModal();
        showOnlyPanel("create-campaign-panel", panelsGroupSelector);
        highlightTopNavButton(null);
        goToCampaignStep(1);
        renderStep3SummaryAndPreview();
        await refreshAdvertiserBalance();
        showToast(
          safeTranslate(
            "channelSelectedCompleteIn3Steps",
            "Channel selected — complete your ad details in 3 steps"
          )
        );
      }
    });
  }

  if (openLogsBtn && !openLogsBtn.dataset.bound) {
    openLogsBtn.dataset.bound = "true";
    openLogsBtn.addEventListener("click", async () => {
      closeFormatChooserModal();
      showOnlyPanel("publish-logs-panel", panelsGroupSelector);
      highlightTopNavButton(openLogsBtn);
      await renderPublishLogs();
    });
  }

  const verifiedSearchEl = document.getElementById("search-verified-channels");
  if (verifiedSearchEl && !verifiedSearchEl.dataset.bound) {
    verifiedSearchEl.dataset.bound = "true";
    verifiedSearchEl.addEventListener("input", renderVerifiedChannelsList);
  }

  const btnFilterAll = document.getElementById("btn-filter-all-channels");
  if (btnFilterAll && !btnFilterAll.dataset.bound) {
    btnFilterAll.dataset.bound = "true";
    btnFilterAll.addEventListener("click", (e) => {
      onlyFavorites = false;
      e.target.classList.add("active");
      document.getElementById("btn-filter-fav-channels")?.classList.remove("active");
      renderVerifiedChannelsList();
    });
  }

  const btnFilterFav = document.getElementById("btn-filter-fav-channels");
  if (btnFilterFav && !btnFilterFav.dataset.bound) {
    btnFilterFav.dataset.bound = "true";
    btnFilterFav.addEventListener("click", (e) => {
      onlyFavorites = true;
      e.target.classList.add("active");
      document.getElementById("btn-filter-all-channels")?.classList.remove("active");
      renderVerifiedChannelsList();
    });
  }

  setMediaFileNameDisplay("");
  syncBudgetAndBalanceState();

  return {
    loadCampaigns: renderMyCampaigns,
    syncLiveCampaignStats,
    createCampaign,
    settleCampaignBudget,
    deleteCampaign
  };
}
