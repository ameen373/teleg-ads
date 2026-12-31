// public/js/modules/campaignStateStore.js

const DEFAULT_QUICK_AD_STATE = Object.freeze({
  active: false,
  targetUrl: "",
  ctaKey: "open_app",
  ctaLabel: "Open App",
  customCtaLabel: "",
  preview: null
});

const campaignState = {
  activeUserId: null,
  campaignsCache: [],
  verifiedChannelsCache: [],
  favoriteChannelIds: new Set(),
  onlyFavorites: false,
  campaignStatusFilter: "all",
  selectedChannelIdsForCampaign: new Set(),
  currentCampaignStep: 1,
  advertiserBalanceUsd: 0,
  walletUpdateEventBound: false,
  quickAdState: { ...DEFAULT_QUICK_AD_STATE }
};

export function getActiveUserId() {
  return campaignState.activeUserId;
}

export function setActiveUserId(userId) {
  campaignState.activeUserId = userId ? String(userId) : null;
}

export function getCampaignsCache() {
  return campaignState.campaignsCache;
}

export function setCampaignsCache(list = []) {
  campaignState.campaignsCache = Array.isArray(list) ? list : [];
}

export function getVerifiedChannelsCache() {
  return campaignState.verifiedChannelsCache;
}

export function setVerifiedChannelsCache(list = []) {
  campaignState.verifiedChannelsCache = Array.isArray(list) ? list : [];
}

export function getFavoriteChannelIds() {
  return campaignState.favoriteChannelIds;
}

export function setFavoriteChannelIdsList(ids = []) {
  campaignState.favoriteChannelIds = new Set(
    Array.isArray(ids) ? ids.map(String).filter(Boolean) : []
  );
}

export function getOnlyFavorites() {
  return campaignState.onlyFavorites;
}

export function setOnlyFavorites(value) {
  campaignState.onlyFavorites = Boolean(value);
}

export function getCampaignStatusFilter() {
  return campaignState.campaignStatusFilter;
}

export function setCampaignStatusFilter(filter) {
  campaignState.campaignStatusFilter = String(filter || "all");
}

export function getSelectedChannelIdsSet() {
  return campaignState.selectedChannelIdsForCampaign;
}

export function setSelectedChannelIdsList(ids = []) {
  campaignState.selectedChannelIdsForCampaign = new Set(
    Array.isArray(ids) ? ids.map(String).filter(Boolean) : []
  );
}

export function clearSelectedChannelIds() {
  campaignState.selectedChannelIdsForCampaign.clear();
}

export function getCurrentCampaignStep() {
  return campaignState.currentCampaignStep;
}

export function setCurrentCampaignStep(step) {
  const num = Number(step);
  campaignState.currentCampaignStep = Number.isFinite(num) && num >= 1 && num <= 3 ? num : 1;
}

export function getAdvertiserBalanceUsd() {
  return campaignState.advertiserBalanceUsd;
}

export function setAdvertiserBalanceUsd(balance) {
  const num = Number(balance);
  if (Number.isFinite(num)) {
    campaignState.advertiserBalanceUsd = Math.max(0, num);
  }
}

export function isWalletUpdateEventBound() {
  return campaignState.walletUpdateEventBound;
}

export function markWalletUpdateEventBound() {
  campaignState.walletUpdateEventBound = true;
}

export function getQuickAdState() {
  return campaignState.quickAdState;
}

export function setQuickAdState(nextState = {}) {
  campaignState.quickAdState = {
    ...DEFAULT_QUICK_AD_STATE,
    ...(nextState && typeof nextState === "object" ? nextState : {})
  };
}

export function resetQuickAdState() {
  campaignState.quickAdState = { ...DEFAULT_QUICK_AD_STATE };
}
