// public/js/modules/campaignApiClient.js
import {
  requestApi,
  fetchLiveStats,
  createCampaign as apiCreateCampaign,
  updateCampaign as apiUpdateCampaign,
  fetchCampaigns as apiFetchCampaigns,
  fetchVerifiedChannels as apiFetchVerifiedChannels,
  toggleFavoriteChannel as apiToggleFavoriteChannel
} from "/js/modules/api.js";
import { safeTranslate } from "/js/modules/campaignFormatters.js";
import { getActiveUserId } from "/js/modules/campaignStateStore.js";

export const FORCE_SYNC_OPTIONS = Object.freeze({ forceSync: true });

export function resolveAdvertiserId(apiService, ctxObj) {
  if (ctxObj && ctxObj.userId) return String(ctxObj.userId);
  const activeUserId = getActiveUserId();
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
    const saved =
      localStorage.getItem("tg_ads_uid")?.trim() ||
      localStorage.getItem("telega_ads_uid")?.trim();
    if (saved) return saved;
  } catch {
    // Ignore DOM/storage access errors
  }
  return null;
}

export async function createCampaignRequest(advertiserIdOrPayload, title, budgetUsd, extraPayload = {}) {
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
      : new Error(
          String(err || safeTranslate("campaignCreateFailed", "Failed to create campaign"))
        );
  }
}

export async function updateCampaignRequest(apiService, campaignId, payload) {
  if (typeof apiService?.updateCampaign === "function") {
    return apiService.updateCampaign(campaignId, payload);
  }
  return apiUpdateCampaign(campaignId, payload);
}

export async function settleCampaignBudgetRequest(campaignId, spentUsd) {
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
      : new Error(
          String(err || safeTranslate("campaignSettleFailed", "Failed to settle campaign budget"))
        );
  }
}

export async function deleteCampaignRequest(campaignId) {
  try {
    const safeId = encodeURIComponent(String(campaignId ?? ""));
    return await requestApi(`/campaigns/${safeId}`, {
      method: "DELETE"
    });
  } catch (err) {
    throw err instanceof Error
      ? err
      : new Error(
          String(err || safeTranslate("campaignDeleteFailed", "Failed to delete campaign"))
        );
  }
}

export async function resumeCampaignRequest(apiService, campaignId, userId, addBudget) {
  if (typeof apiService?.resumeCampaign === "function") {
    return apiService.resumeCampaign(campaignId, userId, addBudget);
  }
  return requestApi(`/campaigns/${encodeURIComponent(String(campaignId ?? ""))}/resume`, {
    method: "POST",
    body: JSON.stringify({ advertiserId: userId, addBudget })
  });
}

export async function fetchCampaignsRequest(apiService, userId) {
  if (typeof apiService?.getMyCampaigns === "function") {
    return apiService.getMyCampaigns(userId, FORCE_SYNC_OPTIONS);
  }
  if (typeof apiService?.getCampaigns === "function") {
    return apiService.getCampaigns(FORCE_SYNC_OPTIONS);
  }
  return apiFetchCampaigns(userId, FORCE_SYNC_OPTIONS);
}

export async function fetchVerifiedChannelsRequest(apiService, params = {}) {
  if (typeof apiService?.getVerifiedChannels === "function") {
    return apiService.getVerifiedChannels(params);
  }
  return apiFetchVerifiedChannels();
}

export async function toggleFavoriteChannelRequest(apiService, userId, channelId) {
  const favFn =
    typeof apiService?.toggleFavoriteChannel === "function"
      ? apiService.toggleFavoriteChannel.bind(apiService)
      : apiToggleFavoriteChannel;
  return favFn(userId, channelId);
}

export async function fetchWalletOverviewRequest(apiService, userId) {
  const cleanUserId = String(userId ?? "").trim();
  if (!cleanUserId) return null;
  if (typeof apiService?.fetchWalletOverview === "function") {
    return apiService.fetchWalletOverview(cleanUserId, "", FORCE_SYNC_OPTIONS);
  }
  return requestApi(`/wallet/overview?userId=${encodeURIComponent(cleanUserId)}&forceSync=1`);
}

export async function fetchLiveStatsRequest(apiService, userId) {
  if (typeof apiService?.fetchLiveStats === "function") {
    return apiService.fetchLiveStats(userId, FORCE_SYNC_OPTIONS);
  }
  return fetchLiveStats(userId, FORCE_SYNC_OPTIONS);
}
