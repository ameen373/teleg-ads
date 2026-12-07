import { t, getLang } from "/js/language/i18n.js";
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
const USER_ID_STORAGE_KEY = "tg_ads_uid";
const LEGACY_USER_ID_STORAGE_KEY = "telega_ads_uid";

let activeUserId = null;
let campaignsCache = [];
let verifiedChannelsCache = [];
let favoriteChannelIds = new Set();
let onlyFavorites = false;
let campaignStatusFilter = "all";
let selectedChannelIdsForCampaign = new Set();
let currentCampaignStep = 1;
let advertiserBalanceUsd = 0;
let inFlightSyncPromise = null;
const inFlightCampaignActions = new Set();

function toFiniteNum(val, fallback = 0) {
  const num = Number(val);
  return Number.isFinite(num) ? num : fallback;
}

function roundUsd(val) {
  return Number(toFiniteNum(val, 0).toFixed(2));
}

function roundPrecise(val) {
  return Number(toFiniteNum(val, 0).toFixed(4));
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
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

function renderCampaignMediaHtml(mediaType, mediaSrc, titleText = "TG Ads Media") {
  const safeSrc = isSafeMediaUrl(mediaSrc);
  const safeAlt = escapeHtml(titleText || "TG Ads Media");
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

function safeTranslate(key, fallback = "") {
  try {
    if (typeof t === "function") {
      const result = t(key);
      if (typeof result === "string" && result.trim() !== "" && result !== key) {
        return result;
      }
    }
  } catch {
    // تجاهل أخطاء الترجمة واستخدام القيمة الاحتياطية
  }
  return fallback;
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
  const safeTitle = escapeHtml(titleText || safeTranslate("channelLabel", "قناة"));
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
  return Math.max(0, Math.floor(toFiniteNum(v, 0)));
}

function getCampaignRemainingUsd(c) {
  const v = c?.remainingBudgetUsd ?? c?.remainingBudget ?? 0;
  return Math.max(0, roundPrecise(v));
}

function getCampaignSpentUsd(c) {
  if (c?.spentUsd !== undefined && c?.spentUsd !== null && Number.isFinite(Number(c.spentUsd))) {
    return Math.max(0, roundPrecise(c.spentUsd));
  }
  const total = Math.max(0, roundPrecise(c?.budgetUsd ?? c?.totalBudget ?? c?.budget ?? 0));
  const rem = getCampaignRemainingUsd(c);
  return Math.max(0, roundPrecise(total - rem));
}

function getCampaignChannelsPublished(c) {
  const rawCount = c?.stats?.channelsPublished ?? c?.channelsPublished ?? 0;
  const numericCount = Math.max(0, Math.floor(toFiniteNum(rawCount, 0)));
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

function resolveBudgetRewardSummary(c, totalBudget, spentBudget, remainingBudget) {
  const safeBudget = Math.max(0, roundPrecise(totalBudget));
  const safeSpent = Math.max(0, roundPrecise(spentBudget));
  const safeRemaining = Math.max(
    0,
    roundPrecise(
      remainingBudget !== undefined && remainingBudget !== null
        ? remainingBudget
        : safeBudget - safeSpent
    )
  );

  const budgetCompleted =
    safeBudget > 0 && (safeSpent + 1e-6 >= safeBudget || safeRemaining <= 1e-6);

  const completionPct =
    safeBudget > 0
      ? Math.min(100, Math.max(0, Number(((safeSpent / safeBudget) * 100).toFixed(1))))
      : 0;

  let rewardPercentage = toFiniteNum(c?.budgetReward?.rewardPercentage ?? c?.rewardPercentage, 0);
  if (rewardPercentage <= 0) {
    if (safeBudget >= 1000) rewardPercentage = 20;
    else if (safeBudget >= 100) rewardPercentage = 10;
    else rewardPercentage = 5;
  }

  let rewardAmountUsd = toFiniteNum(c?.budgetReward?.rewardAmountUsd ?? c?.rewardAmountUsd, -1);
  if (rewardAmountUsd < 0) {
    rewardAmountUsd = roundUsd((safeBudget * rewardPercentage) / 100);
  } else {
    rewardAmountUsd = roundUsd(rewardAmountUsd);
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
      label: safeTranslate("rewardStatusPending", "معلقة"),
      badgeClass: "status-scheduled"
    },
    claimable: {
      key: "claimable",
      label: safeTranslate("rewardStatusClaimable", "جاهزة للمطالبة"),
      badgeClass: "status-active"
    },
    claimed: {
      key: "claimed",
      label: safeTranslate("rewardStatusClaimed", "مضافة سابقاً"),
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
    ? "اكتمل استهلاك الميزانية (100%)"
    : `استهلاك الميزانية: ${info.completionPct}%`;

  return `
    <div class="hint-text" style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px;margin-top:4px;font-size:0.82rem;">
      <span>
        ${info.budgetCompleted ? "✅" : "⏳"} ${escapeHtml(completionLabel)} •
        🎁 مكافأة متوقعة: <strong>${escapeHtml(String(info.rewardPercentage))}%</strong>
        (<strong>$${info.rewardAmountUsd.toFixed(2)}</strong>)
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
        ? { remainingBudgetUsd: roundPrecise(remainingBudgetUsd) }
        : {}),
      ...(spentUsd !== undefined ? { spentUsd: roundPrecise(spentUsd) } : {}),
      ...(matched.status !== undefined ? { status: matched.status } : {}),
      ...(matched.budgetReward !== undefined ? { budgetReward: matched.budgetReward } : {}),
      ...(matched.rewardStatus !== undefined ? { rewardStatus: matched.rewardStatus } : {}),
      ...(matched.budgetRewardClaimed !== undefined
        ? { budgetRewardClaimed: matched.budgetRewardClaimed }
        : {}),
      stats: {
        ...(c.stats || {}),
        totalViews: Math.max(0, Math.floor(toFiniteNum(totalViews, 0))),
        channelsPublished: Math.max(0, Math.floor(toFiniteNum(channelsPublished, 0)))
      }
    };
  });
}

function extractBalanceFromPayload(payload = {}) {
  const candidate =
    payload?.wallet?.balanceUsd ??
    payload?.wallet?.advertiserBalance ??
    payload?.advertiserBalanceUsd ??
    payload?.balanceUsd;
  if (candidate !== undefined && candidate !== null && Number.isFinite(Number(candidate))) {
    return roundUsd(candidate);
  }
  return null;
}

export async function createCampaign(advertiserIdOrPayload, title, budgetUsd, extraPayload = {}) {
  try {
    if (advertiserIdOrPayload && typeof advertiserIdOrPayload === "object") {
      return await apiCreateCampaign(advertiserIdOrPayload);
    }

    const cleanBudget = roundUsd(budgetUsd);
    const payload = {
      ...(advertiserIdOrPayload
        ? { userId: advertiserIdOrPayload, advertiserId: advertiserIdOrPayload }
        : {}),
      title,
      budget: cleanBudget,
      budgetUsd: cleanBudget,
      ...extraPayload
    };
    return await apiCreateCampaign(payload);
  } catch (err) {
    throw err instanceof Error ? err : new Error(String(err || "تعذر إنشاء الحملة في TG Ads"));
  }
}

export async function settleCampaignBudget(campaignId, spentUsd) {
  const key = `settle:${String(campaignId ?? "").trim()}`;
  if (inFlightCampaignActions.has(key)) {
    throw new Error("جاري تسوية ميزانية الحملة بالفعل في TG Ads");
  }
  inFlightCampaignActions.add(key);
  try {
    const safeId = encodeURIComponent(String(campaignId ?? ""));
    const body = spentUsd !== undefined ? { spentUsd: roundUsd(spentUsd) } : {};
    return await requestApi(`/campaigns/${safeId}/settle`, {
      method: "POST",
      body: JSON.stringify(body)
    });
  } catch (err) {
    throw err instanceof Error ? err : new Error(String(err || "تعذر تسوية ميزانية الحملة"));
  } finally {
    inFlightCampaignActions.delete(key);
  }
}

export async function deleteCampaign(campaignId) {
  const key = `delete:${String(campaignId ?? "").trim()}`;
  if (inFlightCampaignActions.has(key)) {
    throw new Error("جاري حذف الحملة بالفعل في TG Ads");
  }
  inFlightCampaignActions.add(key);
  try {
    const safeId = encodeURIComponent(String(campaignId ?? ""));
    return await requestApi(`/campaigns/${safeId}`, {
      method: "DELETE"
    });
  } catch (err) {
    throw err instanceof Error ? err : new Error(String(err || "تعذر حذف الحملة"));
  } finally {
    inFlightCampaignActions.delete(key);
  }
}

function resolveAdvertiserId(apiService, ctxObj) {
  if (ctxObj && ctxObj.userId) return String(ctxObj.userId).trim();
  if (activeUserId) return String(activeUserId).trim();
  if (apiService) {
    if (typeof apiService.getCurrentUserId === "function") {
      const uid = apiService.getCurrentUserId();
      if (uid) return String(uid).trim();
    }
    if (apiService.userId || apiService.advertiserId) {
      return String(apiService.userId ?? apiService.advertiserId).trim();
    }
  }
  try {
    const uidInput = document.getElementById("activeUserIdInput")?.value?.trim();
    if (uidInput) return uidInput;
    const saved =
      localStorage.getItem(USER_ID_STORAGE_KEY)?.trim() ||
      localStorage.getItem(LEGACY_USER_ID_STORAGE_KEY)?.trim();
    if (saved) return saved;
  } catch {
    // تجاهل أخطاء الوصول إلى DOM أو localStorage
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
  const lang = typeof getLang === "function" ? getLang() : "ar";
  const allLangLabel = lang === "ar" ? "جميع اللغات" : "All Languages";
  const allCatLabel = lang === "ar" ? "جميع التصنيفات" : "All Categories";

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
    if (userId) activeUserId = String(userId).trim();
    const data = await apiFetchCampaigns(activeUserId || userId, FORCE_SYNC_OPTIONS);
    campaignsCache = Array.isArray(data?.campaigns) ? data.campaigns : [];
  } catch (err) {
    showToast(err?.message || "تعذر تحميل الحملات في TG Ads");
  }
}

export async function loadAndRenderMarketplace() {
  try {
    const data = await apiFetchVerifiedChannels();
    verifiedChannelsCache = Array.isArray(data?.channels) ? data.channels : [];
  } catch (err) {
    showToast(err?.message || "تعذر تحميل القنوات المعتمدة في TG Ads");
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
    activeUserId = String(ctxObj.userId).trim();
  }
  if (Array.isArray(ctxObj?.user?.favoriteChannels)) {
    favoriteChannelIds = new Set(ctxObj.user.favoriteChannels.map(String));
  }

  let uploadedMedia = { mediaUrl: "", mediaType: "none", localPreviewUrl: "" };
  let isUploadingMedia = false;
  let liveStatsTimerId = null;
  let liveStatsVisibilityBound = false;
  let liveStatsEventBound = false;
  let walletEventBound = false;
  let selectChannelEventBound = false;

  const toggleCreateBtn =
    document.getElementById("btn-open-create-campaign") ||
    document.querySelector('[data-action="toggle-create-campaign"]');
  const closeWizardBtn = document.getElementById("btn-close-campaign-wizard");
  const openMyCampaignsBtn = document.getElementById("btn-open-my-campaigns");
  const openVerifiedBtn = document.getElementById("btn-open-verified-channels");
  const openLogsBtn = document.getElementById("btn-open-publish-logs");

  const panel = document.getElementById("create-campaign-panel");
  const editingIdInput = document.getElementById("campaign-editing-id");
  const titleInput = document.getElementById("ad-title-input");
  const contentInput = document.getElementById("ad-content-input");
  const mediaInput = document.getElementById("campaign-media-file");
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

  function isUserEditingInsideCampaignsList() {
    if (!myCampaignsListEl || typeof document === "undefined") return false;
    const activeEl = document.activeElement;
    if (!activeEl || !myCampaignsListEl.contains(activeEl)) return false;
    const tag = String(activeEl.tagName || "").toUpperCase();
    return (
      tag === "INPUT" ||
      tag === "TEXTAREA" ||
      tag === "SELECT" ||
      Boolean(activeEl.isContentEditable)
    );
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
        // تجاهل أخطاء تحرير الرابط المؤقت
      }
    }
    uploadedMedia = { mediaUrl: "", mediaType: "none", localPreviewUrl: "" };
    if (mediaInput) mediaInput.value = "";
    if (mediaStatusEl) mediaStatusEl.textContent = "";
  }

  function applyAdvertiserBalance(balance) {
    const num = Number(balance);
    if (!Number.isFinite(num)) return;
    advertiserBalanceUsd = Math.max(0, roundUsd(num));
    if (walletBalanceDisplayEl) {
      walletBalanceDisplayEl.textContent = `$${advertiserBalanceUsd.toFixed(2)} USDT`;
    }
    syncBudgetAndBalanceState();
  }

  function highlightTopNavButton(activeBtn) {
    [toggleCreateBtn, openMyCampaignsBtn, openVerifiedBtn, openLogsBtn].forEach((btn) => {
      if (!btn || btn === toggleCreateBtn) return;
      btn.classList.toggle("active", btn === activeBtn);
    });
  }

  function openMyCampaignsView() {
    showOnlyPanel("my-campaigns-panel", panelsGroupSelector);
    highlightTopNavButton(openMyCampaignsBtn);
  }

  function getSelectedButtonLabel() {
    if (!btnPreset) return "Open";
    if (btnPreset.value === "custom") {
      return (btnCustom?.value || "").trim() || "Open";
    }
    return btnPreset.value;
  }

  function getFilteredWizardChannels() {
    const budget = roundUsd(budgetInput?.value || 0);
    const isOpenTarget = Boolean(openTargetCheckbox?.checked && budget > 1000);
    if (isOpenTarget) {
      return [...verifiedChannelsCache];
    }

    const selectedLang = String(targetLangSelect?.value || "all").trim().toLowerCase();
    const selectedCat = String(targetCatSelect?.value || "all").trim().toLowerCase();

    const rawMin = Number(minPriceInput?.value);
    const rawMax = Number(maxPriceInput?.value);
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
      selectedCountBadgeEl.textContent = count > 0 ? `${count} قناة محددة` : "الكل حسب الفلتر";
    }
    const statsEl = document.getElementById("wizard-channels-filter-stats");
    if (statsEl) {
      const totalVisible =
        typeof visibleCount === "number" ? visibleCount : getFilteredWizardChannels().length;
      statsEl.textContent = `الظاهرة: ${totalVisible} • المحددة: ${count}`;
    }
  }

  function syncBudgetAndBalanceState() {
    const budget = roundUsd(budgetInput?.value || 0);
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
      const insufficient = budget > 0 && advertiserBalanceUsd + 1e-9 < budget;
      budgetWarningEl.classList.toggle("hidden", !insufficient);
    }
  }

  function renderWizardSelectableChannels() {
    if (!selectableChannelsEl) return;

    const filteredChannels = getFilteredWizardChannels();
    updateSelectedChannelsBadge(filteredChannels.length);

    const toolbarHtml = `
      <div class="row-gap" style="justify-content:space-between;align-items:center;flex-wrap:wrap;margin-bottom:8px;padding:6px 8px;border-radius:8px;background:rgba(255,255,255,0.04);">
        <span id="wizard-channels-filter-stats" class="hint-text" style="font-size:0.8rem;">
          الظاهرة: ${filteredChannels.length} • المحددة: ${selectedChannelIdsForCampaign.size}
        </span>
        <div class="row-gap" style="gap:6px;">
          <button type="button" class="secondary-btn btn-sm" data-action="select-all">تحديد الكل</button>
          <button type="button" class="ghost-btn btn-sm" data-action="clear-selection">إلغاء التحديد</button>
        </div>
      </div>
    `;

    if (!verifiedChannelsCache.length) {
      selectableChannelsEl.innerHTML =
        toolbarHtml +
        '<div class="hint-text" style="padding:8px;">لا توجد قنوات معتمدة متاحة حالياً، سيتم النشر تلقائياً حسب معايير الاستهداف.</div>';
      return;
    }

    if (!filteredChannels.length) {
      selectableChannelsEl.innerHTML =
        toolbarHtml +
        '<div class="hint-text" style="padding:8px;">لا توجد قنوات مطابقة للفلتر المحدد حالياً.</div>';
      return;
    }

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
                  ${Math.max(0, Math.floor(toFiniteNum(ch.subscribers, 0))).toLocaleString()} مشترك • $${roundUsd(ch.cpmPrice ?? 1).toFixed(2)} CPM • ${escapeHtml(ch.language || "")} • ${escapeHtml(ch.category || "")}
                </div>
              </div>
            </div>
            <button type="button" class="${isSelected ? "primary-btn" : "secondary-btn"} btn-sm btn-wizard-toggle-ch" style="flex-shrink:0;" data-id="${escapeHtml(chId)}">
              ${isSelected ? "✓ محددة" : "+ اختيار"}
            </button>
          </div>
        `;
      })
      .join("");

    selectableChannelsEl.innerHTML = toolbarHtml + listHtml;
  }

  function renderStep3SummaryAndPreview() {
    const title = titleInput?.value?.trim() || "—";
    const bodyText = contentInput?.value?.trim() || "...";
    const budget = roundUsd(budgetInput?.value || 0);
    const rewardInfo = resolveBudgetRewardSummary({}, budget, 0, budget);
    const btnLabel = getSelectedButtonLabel();
    const btnLink = btnUrl?.value?.trim() || "رابط إحالة الناشر التلقائي";
    const isOpenTarget = Boolean(openTargetCheckbox?.checked && budget > 1000);
    const minCpm = roundUsd(minPriceInput?.value || 1).toFixed(2);
    const maxCpm = roundUsd(maxPriceInput?.value || 3).toFixed(2);
    const langText =
      targetLangSelect?.options[targetLangSelect.selectedIndex]?.text || "جميع اللغات";
    const catText =
      targetCatSelect?.options[targetCatSelect.selectedIndex]?.text || "جميع التصنيفات";
    const selectedCount = selectedChannelIdsForCampaign.size;

    const scheduleMap = {
      immediate: "نشر فوري بعد الإطلاق",
      peak_hours: "مجدول في أوقات الذروة",
      custom_date: scheduleAtInput?.value
        ? `مجدول في: ${scheduleAtInput.value.replace("T", " ")}`
        : "تاريخ ووقت مخصص"
    };
    const scheduleLabel = scheduleMap[scheduleSelect?.value || "immediate"] || "نشر فوري";

    if (step3SummaryEl) {
      const targetingDesc = isOpenTarget
        ? "🌍 استهداف مفتوح لجميع القنوات"
        : selectedCount > 0
          ? `🎯 ${selectedCount} قناة محددة يدوياً`
          : `CPM ($${minCpm} - $${maxCpm}) • ${escapeHtml(langText)} • ${escapeHtml(catText)}`;

      step3SummaryEl.innerHTML = `
        <h4 style="margin:0 0 8px 0;">📋 ملخص الحملة قبل الإطلاق</h4>
        <div class="hint-text" style="line-height:1.7;">
          <div><strong>اسم الحملة:</strong> ${escapeHtml(title)}</div>
          <div><strong>الميزانية الإجمالية:</strong> <span class="highlight-success">$${budget.toFixed(2)} USDT</span></div>
          <div><strong>مكافأة استهلاك الميزانية المتوقعة:</strong> <strong>${escapeHtml(String(rewardInfo.rewardPercentage))}%</strong> ($${rewardInfo.rewardAmountUsd.toFixed(2)} عند اكتمال الاستهلاك)</div>
          <div><strong>الاستهداف:</strong> ${targetingDesc}</div>
          <div><strong>التوقيت:</strong> ${escapeHtml(scheduleLabel)}</div>
          <div><strong>رابط الزر:</strong> ${escapeHtml(btnLink)}</div>
        </div>
      `;
    }

    if (previewBox) {
      const previewSrc = uploadedMedia.mediaUrl || uploadedMedia.localPreviewUrl;
      const mediaHtml =
        uploadedMedia.mediaType !== "none" && previewSrc
          ? renderCampaignMediaHtml(uploadedMedia.mediaType, previewSrc, title)
          : "";

      previewBox.innerHTML = `
        <div style="font-weight:700;margin-bottom:6px;">${escapeHtml(title)}</div>
        ${mediaHtml}
        <div style="white-space:pre-wrap;margin-bottom:10px;">${escapeHtml(bodyText)}</div>
        <div style="border-top:1px solid rgba(255,255,255,0.12);padding-top:6px;font-size:0.82rem;opacity:0.85;">
          Powered by <span style="text-decoration:underline;">TG Ads</span>
        </div>
        <div style="margin-top:10px;">
          <span class="primary-btn btn-sm" style="display:inline-block;width:100%;text-align:center;pointer-events:none;">
            🔗 ${escapeHtml(btnLabel)}
          </span>
        </div>
      `;
    }
  }

  function validateStep(stepNumber) {
    if (isUploadingMedia) {
      showToast("يرجى الانتظار حتى اكتمال رفع ملف الوسائط أولاً");
      return false;
    }

    if (stepNumber === 1) {
      const title = titleInput?.value?.trim() || "";
      const content = contentInput?.value?.trim() || "";
      if (!title) {
        showToast("يرجى إدخال عنوان الحملة الإعلانية");
        titleInput?.focus();
        return false;
      }
      if (!content) {
        showToast("يرجى كتابة نص الرسالة الإعلانية");
        contentInput?.focus();
        return false;
      }
      return true;
    }

    if (stepNumber === 2) {
      const budget = roundUsd(budgetInput?.value || 0);
      if (!Number.isFinite(budget) || budget < 1) {
        showToast("يرجى إدخال ميزانية صحيحة لا تقل عن $1.00 USDT");
        budgetInput?.focus();
        return false;
      }
      const minP = roundUsd(minPriceInput?.value || 1);
      const maxP = roundUsd(maxPriceInput?.value || 3);
      if (!openTargetCheckbox?.checked && minP > maxP) {
        showToast("الحد الأدنى لسعر CPM يجب أن يكون أقل أو يساوي الحد الأقصى");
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

    if (targetStep === 2) {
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
      // تجاهل أخطاء تحديث الرصيد الصامتة
    }
  }

  function collectCampaignForm(saveAsDraft = false) {
    const title = titleInput?.value?.trim() || "";
    const adText = contentInput?.value?.trim() || "";
    const budget = roundUsd(budgetInput?.value || 0);
    const openTargeting = Boolean(openTargetCheckbox?.checked && budget > 1000);
    const minPrice = roundUsd(minPriceInput?.value || 1);
    const maxPrice = roundUsd(maxPriceInput?.value || 3);
    const langVal = targetLangSelect?.value || "all";
    const catVal = targetCatSelect?.value || "all";
    const buttonText = getSelectedButtonLabel();
    const buttonUrl = btnUrl?.value?.trim() || "";
    const scheduleType = scheduleSelect?.value || "immediate";
    const scheduledAt =
      scheduleType === "custom_date" && scheduleAtInput?.value
        ? new Date(scheduleAtInput.value).toISOString()
        : null;
    const advertiserId = resolveAdvertiserId(apiService, ctxObj);
    const specificChannelIds = Array.from(selectedChannelIdsForCampaign);

    const hasValidMedia = Boolean(uploadedMedia.mediaUrl);
    const finalMediaUrl = hasValidMedia ? uploadedMedia.mediaUrl : "";
    const finalMediaType = hasValidMedia ? uploadedMedia.mediaType : "none";

    return {
      ...(advertiserId ? { advertiserId, userId: advertiserId } : {}),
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

  async function openCampaignEditor(campaign) {
    if (!campaign || !campaign.id) return;

    resetCampaignForm();
    setEditingCampaignId(String(campaign.id));

    if (titleInput) titleInput.value = String(campaign.title || "");
    const bodyText = String(
      campaign.adText ?? campaign.postText ?? campaign.content ?? ""
    );
    if (contentInput) contentInput.value = bodyText;

    const budgetVal = roundUsd(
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
      minPriceInput.value = String(roundUsd(t.minPrice ?? campaign.targetPriceMin ?? 1));
    }
    if (maxPriceInput && (t.maxPrice !== undefined || campaign.targetPriceMax !== undefined)) {
      maxPriceInput.value = String(roundUsd(t.maxPrice ?? campaign.targetPriceMax ?? 3));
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
    if (rawMediaUrl && rawMediaType !== "none") {
      uploadedMedia = {
        mediaUrl: rawMediaUrl,
        mediaType: rawMediaType,
        localPreviewUrl: ""
      };
      if (mediaStatusEl) {
        mediaStatusEl.textContent = "✅ وسائط مرفقة مسبقاً بالحملة";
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
    showToast(`جاري تعديل الحملة في TG Ads: ${campaign.title || ""}`);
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

    const publishedCount = Math.max(0, Math.floor(toFiniteNum(summary.publishedChannelsCount, 0)));
    const eligibleCount = Math.max(0, Math.floor(toFiniteNum(summary.eligibleChannelsCount, 0)));

    if (isDraft) {
      return `${baseMessage} (القنوات المطابقة المتاحة حالياً: ${eligibleCount})`;
    }

    if (publishedCount > 0) {
      return `${baseMessage} — تم النشر في ${publishedCount} قناة من أصل ${eligibleCount} قناة مؤهلة`;
    }

    return `${baseMessage} — الحملة بانتظار توفر قناة مطابقة حالياً (المؤهلة: ${eligibleCount})`;
  }

  async function submitCampaignPayload(payload, successToast, refreshBalanceAfter = false) {
    if (isUploadingMedia) {
      showToast("يرجى الانتظار حتى اكتمال رفع ملف الوسائط أولاً");
      return;
    }

    const editingId = getEditingCampaignId();
    const actionKey = editingId ? `update:${editingId}` : "create:new";
    if (inFlightCampaignActions.has(actionKey)) {
      return;
    }

    inFlightCampaignActions.add(actionKey);
    try {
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
    } finally {
      inFlightCampaignActions.delete(actionKey);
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
      myCampaignsListEl.innerHTML =
        '<div class="item-card"><p class="hint-text">لا توجد حملات مطابقة في هذا القسم حالياً.</p></div>';
      return;
    }

    const statusLabels = {
      active: safeTranslate("statusActive", "نشطة"),
      paused: safeTranslate("statusPaused", "متوقفة"),
      scheduled: safeTranslate("statusScheduled", "مجدولة"),
      draft: safeTranslate("statusDraft", "مسودة"),
      ended: safeTranslate("statusEnded", "منتهية"),
      completed: safeTranslate("statusCompleted", "مكتملة")
    };

    myCampaignsListEl.innerHTML = filtered
      .map((c) => {
        const statusKey = String(c?.status || "active").toLowerCase();
        const statusLabel = escapeHtml(statusLabels[statusKey] || statusKey);
        const rawTitle = c?.title || "حملة إعلانية";
        const safeTitle = escapeHtml(rawTitle);
        const safeId = escapeHtml(c?.id || "");
        const totalBudget = roundUsd(c?.budgetUsd ?? c?.totalBudget ?? c?.budget ?? 0);
        const remainingBudget = roundUsd(getCampaignRemainingUsd(c));
        const spentBudget = roundUsd(getCampaignSpentUsd(c));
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
              <strong style="word-break:break-word;line-height:1.4;">${safeTitle}</strong>
              <span class="status-pill status-${escapeHtml(statusKey)}" style="flex-shrink:0;">${statusLabel}</span>
            </div>
            ${campaignMediaHtml}
            <p class="hint-text">
              👁️ المشاهدات: <strong>${totalViews.toLocaleString()}</strong> |
              📢 القنوات: <strong>${channelsPublished}</strong>
            </p>
            <p class="hint-text">
              💰 المتبقي: <strong>$${remainingBudget.toFixed(2)}</strong> / $${totalBudget.toFixed(2)} |
              💸 المنصرف: <strong>$${spentBudget.toFixed(2)}</strong>
              ${c?.openTargeting ? " | 🌍 استهداف مفتوح" : ""}
            </p>
            ${budgetRewardHtml}

            <div class="row-gap mt-8" style="flex-wrap:wrap;">
              ${
                canPause
                  ? `<button class="secondary-btn btn-sm btn-pause-campaign" data-id="${safeId}" type="button">⏸️ إيقاف مؤقت</button>`
                  : ""
              }
              ${
                canResume
                  ? `
                    <input id="topup-${safeId}" type="number" min="0" step="0.01" placeholder="شحن إضافي ($)" class="modern-input input-sm" style="max-width:130px;" />
                    <button class="primary-btn btn-sm btn-resume-campaign" data-id="${safeId}" type="button">▶️ استئناف</button>
                  `
                  : ""
              }
              ${
                canSettle
                  ? `<button class="ghost-btn btn-sm btn-settle-campaign" data-id="${safeId}" type="button">🏁 إنهاء واسترداد المتبقي</button>`
                  : ""
              }
              ${
                canEdit
                  ? `<button class="secondary-btn btn-sm btn-edit-campaign" data-id="${safeId}" type="button">✏️ تعديل</button>`
                  : ""
              }
              ${
                canDelete
                  ? `<button class="ghost-btn btn-sm btn-delete-campaign" data-id="${safeId}" type="button">🗑️ حذف</button>`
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
        const key = `pause:${id}`;
        if (inFlightCampaignActions.has(key)) return;
        inFlightCampaignActions.add(key);
        btn.disabled = true;
        try {
          if (typeof apiService?.updateCampaign === "function") {
            await apiService.updateCampaign(id, { status: "paused" });
          } else {
            await apiUpdateCampaign(id, { status: "paused" });
          }
          showToast("تم إيقاف الحملة مؤقتاً");
          await renderMyCampaigns();
        } catch (err) {
          showToast(err?.message || "تعذر إيقاف الحملة");
        } finally {
          inFlightCampaignActions.delete(key);
          btn.disabled = false;
        }
      });
    });

    myCampaignsListEl.querySelectorAll(".btn-resume-campaign").forEach((btn) => {
      if (btn.dataset.bound) return;
      btn.dataset.bound = "true";
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-id") || "";
        const key = `resume:${id}`;
        if (inFlightCampaignActions.has(key)) return;
        const rawTopup = Number(document.getElementById(`topup-${id}`)?.value || 0);
        if (!Number.isFinite(rawTopup) || rawTopup < 0) {
          showToast("يرجى إدخال مبلغ شحن إضافي صحيح");
          return;
        }
        const addBudget = roundUsd(rawTopup);
        inFlightCampaignActions.add(key);
        btn.disabled = true;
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
          showToast(formatDispatchToastMessage("تم استئناف الحملة وإعادة النشر", res, false));
          await renderMyCampaigns();
          await refreshAdvertiserBalance();
        } catch (err) {
          showToast(err?.message || "تعذر استئناف الحملة");
        } finally {
          inFlightCampaignActions.delete(key);
          btn.disabled = false;
        }
      });
    });

    myCampaignsListEl.querySelectorAll(".btn-settle-campaign").forEach((btn) => {
      if (btn.dataset.bound) return;
      btn.dataset.bound = "true";
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-id") || "";
        btn.disabled = true;
        try {
          const res = await settleCampaignBudget(id);
          const refunded = roundUsd(res?.refundAmountUsd || 0);
          showToast(
            refunded > 0
              ? `تم إنهاء الحملة وإعادة $${refunded.toFixed(2)} إلى رصيدك`
              : "تم إنهاء الحملة بنجاح"
          );
          await renderMyCampaigns();
          await refreshAdvertiserBalance();
        } catch (err) {
          showToast(err?.message || "تعذر إنهاء الحملة");
        } finally {
          btn.disabled = false;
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
        const label = targetCampaign?.title ? `"${targetCampaign.title}"` : "هذه الحملة";
        const confirmed =
          typeof window.confirm === "function"
            ? window.confirm(`هل أنت متأكد من حذف ${label}؟`)
            : true;
        if (!confirmed) return;

        btn.disabled = true;
        try {
          const res = await deleteCampaign(id);
          const refunded = roundUsd(res?.refundedAmountUsd || 0);
          if (getEditingCampaignId() === String(id)) {
            resetCampaignForm();
          }
          showToast(
            refunded > 0
              ? `تم حذف الحملة وإعادة $${refunded.toFixed(2)} إلى رصيدك`
              : "تم حذف الحملة بنجاح"
          );
          await renderMyCampaigns();
          await refreshAdvertiserBalance();
        } catch (err) {
          showToast(err?.message || "تعذر حذف الحملة");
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
      showToast(err?.message || "تعذر تحميل الحملات في TG Ads");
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
    if (inFlightSyncPromise) {
      return inFlightSyncPromise;
    }

    inFlightSyncPromise = (async () => {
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
      } finally {
        inFlightSyncPromise = null;
      }
    })();

    return inFlightSyncPromise;
  }

  async function handleSelectCampaignChannelFromExternalEvent(channelId) {
    const cleanChannelId = String(channelId || "").trim();
    if (!cleanChannelId) return;

    if (!getEditingCampaignId()) {
      resetCampaignForm();
    }

    selectedChannelIdsForCampaign.add(cleanChannelId);
    if (openTargetCheckbox) {
      openTargetCheckbox.checked = false;
    }
    syncBudgetAndBalanceState();

    if (!verifiedChannelsCache.length) {
      await fetchAndRenderVerifiedChannels();
    } else {
      renderWizardSelectableChannels();
    }
    updateSelectedChannelsBadge();

    showOnlyPanel("create-campaign-panel", panelsGroupSelector);
    highlightTopNavButton(null);
    goToCampaignStep(currentCampaignStep || 1);
    if (currentCampaignStep === 3) {
      renderStep3SummaryAndPreview();
    }
    await refreshAdvertiserBalance();
    showToast("تم تحديد القناة للحملة — أكمل بيانات إعلانك في TG Ads");
  }

  function bindSelectChannelEventListener() {
    if (selectChannelEventBound || typeof window === "undefined") return;
    selectChannelEventBound = true;

    window.addEventListener("telega:select-campaign-channel", (event) => {
      const detail = event?.detail;
      const channelId =
        typeof detail === "string"
          ? detail
          : detail?.channelId ?? detail?.id ?? "";
      handleSelectCampaignChannelFromExternalEvent(channelId).catch(() => {});
    });
  }

  function bindWalletBalanceEventListener() {
    if (walletEventBound || typeof window === "undefined") return;
    walletEventBound = true;

    const onWalletUpdated = (event) => {
      const detail = event?.detail;
      if (!detail || typeof detail !== "object") return;
      const bal = extractBalanceFromPayload(detail);
      if (bal !== null) {
        applyAdvertiserBalance(bal);
      }
    };

    window.addEventListener("tgads:wallet-updated", onWalletUpdated);
    window.addEventListener("telega:wallet-updated", onWalletUpdated);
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
    bindWalletBalanceEventListener();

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
      verifiedListEl.innerHTML =
        '<div class="item-card"><p class="hint-text">لا توجد قنوات معتمدة مطابقة لبحثك.</p></div>';
      return;
    }

    verifiedListEl.innerHTML = filtered
      .map((ch) => {
        const rawId = String(ch?.id ?? "");
        const safeId = escapeHtml(rawId);
        const displayTitle = ch?.title || ch?.username || "";
        const safeTitle = escapeHtml(displayTitle);
        const safeUser = ch?.username ? `@${escapeHtml(ch.username.replace(/^@/, ""))}` : "";
        const isFav = favoriteChannelIds.has(rawId);
        const catObj = (window.__TELEGA_META__?.categories || []).find(
          (x) => x.id === ch?.category
        );
        const catText = escapeHtml(
          catObj ? (lang === "ar" ? catObj.ar : catObj.en) : ch?.category || ""
        );
        const avatarHtml = renderChannelAvatarHtml(ch, displayTitle);
        const safeLang = escapeHtml(ch?.language || "");
        const subscribers = Math.max(0, Math.floor(toFiniteNum(ch?.subscribers, 0)));
        const cpmPrice = roundUsd(ch?.cpmPrice ?? 1);

        return `
          <div class="item-card">
            <div class="item-top">
              <div class="item-header" style="margin-bottom:0;min-width:0;flex:1;">
                ${avatarHtml}
                <div style="min-width:0;">
                  <strong style="display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${safeTitle}</strong>
                  <div class="hint-text" style="font-size:0.8rem;">${safeUser ? `${safeUser} • ` : ""}${subscribers.toLocaleString()} مشترك</div>
                </div>
              </div>
              <span class="pill" style="flex-shrink:0;">$${cpmPrice.toFixed(2)} CPM</span>
            </div>
            <p class="hint-text mt-8">اللغة: ${safeLang} | التصنيف: ${catText}</p>
            <div class="row-gap mt-8">
              <button class="secondary-btn btn-fav-channel" data-id="${safeId}" type="button">
                ${isFav ? "⭐ في المفضلة" : "☆ للمفضلة"}
              </button>
              <button class="primary-btn full-width btn-publish-here" data-id="${safeId}" type="button">
                📢 نشر إعلان هنا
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
      showToast(err?.message || "تعذر تحديث المفضلة");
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
      showToast(err?.message || "تعذر تحميل القنوات المعتمدة في TG Ads");
    }
  }

  async function renderPublishLogs() {
    if (!publishLogsListEl || typeof apiService?.getPublishLogs !== "function") return;
    const userId = resolveAdvertiserId(apiService, ctxObj);
    try {
      const { logs } = await apiService.getPublishLogs(userId);
      if (!logs || !logs.length) {
        publishLogsListEl.innerHTML =
          '<div class="item-card"><p class="hint-text">لا توجد عمليات نشر مسجلة حتى الآن.</p></div>';
        return;
      }

      publishLogsListEl.innerHTML = logs
        .map((l) => {
          const dateStr = l?.publishedAt
            ? new Date(l.publishedAt).toLocaleString("ar-EG", {
                dateStyle: "short",
                timeStyle: "short"
              })
            : "";
          return `
            <div class="item-card">
              <div class="item-header">
                <strong>حملة #${escapeHtml(String(l?.campaignId || "").slice(-6))}</strong>
                <span class="pill">${escapeHtml(dateStr)}</span>
              </div>
              <p class="hint-text">
                👁️ المشاهدات المحتسبة: <strong>${Math.max(0, Math.floor(toFiniteNum(l?.countedViews, 0))).toLocaleString()}</strong> |
                💵 التسوية: <strong>$${roundUsd(l?.settledAmount ?? 0).toFixed(2)}</strong>
              </p>
            </div>
          `;
        })
        .join("");
    } catch (err) {
      showToast(err?.message || "تعذر تحميل سجل النشر");
    }
  }

  // ==================== ربط أحداث التبويبات والـ 3 خطوات ====================

  if (toggleCreateBtn && !toggleCreateBtn.dataset.bound) {
    toggleCreateBtn.dataset.bound = "true";
    toggleCreateBtn.addEventListener("click", async () => {
      const isCurrentlyHidden = panel?.classList.contains("hidden");
      if (isCurrentlyHidden) {
        if (!getEditingCampaignId()) {
          resetCampaignForm();
        }
        showOnlyPanel("create-campaign-panel", panelsGroupSelector);
        highlightTopNavButton(null);
        goToCampaignStep(currentCampaignStep || 1);
        await refreshAdvertiserBalance();
        if (!verifiedChannelsCache.length) {
          await fetchAndRenderVerifiedChannels();
        } else {
          renderWizardSelectableChannels();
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

  [btnCustom, contentInput, titleInput, btnUrl].forEach((el) => {
    if (!el || el.dataset.previewBound) return;
    el.dataset.previewBound = "true";
    el.addEventListener("input", () => {
      if (currentCampaignStep === 3) renderStep3SummaryAndPreview();
    });
  });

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

  if (mediaInput && !mediaInput.dataset.bound) {
    mediaInput.dataset.bound = "true";
    mediaInput.addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (!file) {
        clearUploadedMediaState();
        if (currentCampaignStep === 3) renderStep3SummaryAndPreview();
        return;
      }

      if (file.size > MAX_MEDIA_SIZE_BYTES) {
        clearUploadedMediaState();
        const errMsg = "حجم ملف الوسائط يتجاوز الحد الأقصى المسموح به (20MB)";
        if (mediaStatusEl) mediaStatusEl.textContent = `❌ ${errMsg}`;
        showToast(errMsg);
        if (currentCampaignStep === 3) renderStep3SummaryAndPreview();
        return;
      }

      const localUrl = URL.createObjectURL(file);
      const inferredType = file.type.startsWith("video/") ? "video" : "photo";

      if (typeof apiService?.uploadMedia !== "function") {
        clearUploadedMediaState();
        const errMsg = "خدمة رفع الوسائط غير متاحة حالياً";
        if (mediaStatusEl) mediaStatusEl.textContent = `❌ ${errMsg}`;
        showToast(errMsg);
        return;
      }

      isUploadingMedia = true;
      if (submitBtn) submitBtn.disabled = true;
      if (saveDraftBtn) saveDraftBtn.disabled = true;

      try {
        if (mediaStatusEl) {
          mediaStatusEl.textContent = `⏳ جاري رفع ${inferredType === "video" ? "الفيديو" : "الصورة"}...`;
        }
        const res = await apiService.uploadMedia(file);
        const remoteUrl = String(res?.mediaUrl || "").trim();
        if (!remoteUrl) {
          throw new Error("لم يتم إرجاع رابط الوسائط من الخادم");
        }

        const resolvedType =
          res?.mediaType === "video" || res?.mediaType === "photo"
            ? res.mediaType
            : inferredType;

        uploadedMedia = {
          mediaUrl: remoteUrl,
          mediaType: resolvedType,
          localPreviewUrl: localUrl
        };

        if (mediaStatusEl) {
          mediaStatusEl.textContent = `✅ تم رفع ${resolvedType === "video" ? "الفيديو" : "الصورة"} بنجاح`;
        }
        if (currentCampaignStep === 3) {
          renderStep3SummaryAndPreview();
        }
      } catch (err) {
        clearUploadedMediaState();
        const errMsg = err?.message || "تعذر رفع ملف الوسائط";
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
            ? "🚀 تم تحديث وإطلاق الحملة الإعلانية بنجاح في TG Ads"
            : "🚀 تم إطلاق الحملة الإعلانية بنجاح في TG Ads",
          true
        );
      } catch (err) {
        showToast(err?.message || "تعذر إطلاق الحملة");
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
          isEditing ? "💾 تم تحديث المسودة بنجاح" : "💾 تم حفظ الحملة كمسودة",
          false
        );
      } catch (err) {
        showToast(err?.message || "تعذر حفظ المسودة");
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
        showOnlyPanel("create-campaign-panel", panelsGroupSelector);
        highlightTopNavButton(null);
        goToCampaignStep(1);
        renderStep3SummaryAndPreview();
        await refreshAdvertiserBalance();
        showToast("تم اختيار القناة — أكمل بيانات إعلانك في TG Ads");
      }
    });
  }

  if (openLogsBtn && !openLogsBtn.dataset.bound) {
    openLogsBtn.dataset.bound = "true";
    openLogsBtn.addEventListener("click", async () => {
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

  syncBudgetAndBalanceState();

  return {
    loadCampaigns: renderMyCampaigns,
    syncLiveCampaignStats,
    createCampaign,
    settleCampaignBudget,
    deleteCampaign
  };
}
