// public/js/modules/campaigns.js
import { showToast } from "/js/modules/ui.js";
import { fetchCampaigns as apiFetchCampaigns, fetchVerifiedChannels as apiFetchVerifiedChannels } from "/js/modules/api.js";
import {
  buildFilterSelectOptions,
  escapeHtml,
  safeTranslate
} from "/js/modules/campaignFormatters.js";
import {
  getActiveUserId,
  setActiveUserId,
  setCampaignsCache,
  setVerifiedChannelsCache,
  setFavoriteChannelIdsList,
  getSelectedChannelIdsSet
} from "/js/modules/campaignStateStore.js";
import {
  FORCE_SYNC_OPTIONS,
  createCampaignRequest,
  settleCampaignBudgetRequest,
  deleteCampaignRequest
} from "/js/modules/campaignApiClient.js";
import { createCampaignWizardController } from "/js/modules/campaignWizardController.js";
import { createMarketplaceViewController } from "/js/modules/campaignMarketplaceView.js";
import { createCampaignLifecycleController } from "/js/modules/campaignLifecycleActions.js";

export async function createCampaign(advertiserIdOrPayload, title, budgetUsd, extraPayload = {}) {
  return createCampaignRequest(advertiserIdOrPayload, title, budgetUsd, extraPayload);
}

export async function settleCampaignBudget(campaignId, spentUsd) {
  return settleCampaignBudgetRequest(campaignId, spentUsd);
}

export async function deleteCampaign(campaignId) {
  return deleteCampaignRequest(campaignId);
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
  setFavoriteChannelIdsList(ids);
}

export async function loadAndRenderCampaigns(userId) {
  try {
    if (userId) setActiveUserId(String(userId));
    const data = await apiFetchCampaigns(getActiveUserId() || userId, FORCE_SYNC_OPTIONS);
    setCampaignsCache(Array.isArray(data?.campaigns) ? data.campaigns : []);
  } catch (err) {
    showToast(err?.message || safeTranslate("campaignsLoadFailed", "Failed to load campaigns"));
  }
}

export async function loadAndRenderMarketplace() {
  try {
    const data = await apiFetchVerifiedChannels();
    setVerifiedChannelsCache(Array.isArray(data?.channels) ? data.channels : []);
  } catch (err) {
    showToast(
      err?.message ||
        safeTranslate("verifiedChannelsLoadFailed", "Failed to load verified channels")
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
    setActiveUserId(String(ctxObj.userId));
  }
  if (Array.isArray(ctxObj?.user?.favoriteChannels)) {
    setFavoriteChannelIdsList(ctxObj.user.favoriteChannels);
  }

  const toggleCreateBtn =
    document.getElementById("btn-open-create-campaign") ||
    document.querySelector('[data-action="toggle-create-campaign"]');
  const openMyCampaignsBtn = document.getElementById("btn-open-my-campaigns");
  const openVerifiedBtn = document.getElementById("btn-open-verified-channels");
  const openLogsBtn = document.getElementById("btn-open-publish-logs");
  const panelsGroupSelector = "#section-campaigns .collapsible-panel";

  function highlightTopNavButton(activeBtn) {
    [toggleCreateBtn, openMyCampaignsBtn, openVerifiedBtn, openLogsBtn].forEach((btn) => {
      if (!btn || btn === toggleCreateBtn) return;
      btn.classList.toggle("active", btn === activeBtn);
    });
  }

  let lifecycleController = null;
  let marketplaceController = null;

  const wizardController = createCampaignWizardController({
    apiService,
    ctxObj,
    panelsGroupSelector,
    toggleCreateBtn,
    openMyCampaignsBtn,
    openVerifiedBtn,
    openLogsBtn,
    highlightTopNavButton,
    refreshAdvertiserBalance: async () => {
      await lifecycleController?.refreshAdvertiserBalance?.();
    },
    fetchAndRenderVerifiedChannels: async () => {
      await marketplaceController?.fetchAndRenderVerifiedChannels?.();
    },
    onCampaignSubmitted: async (refreshBalanceAfter) => {
      await lifecycleController?.renderMyCampaigns?.();
      if (refreshBalanceAfter) {
        await lifecycleController?.refreshAdvertiserBalance?.();
      }
    }
  });

  lifecycleController = createCampaignLifecycleController({
    apiService,
    ctxObj,
    panelsGroupSelector,
    openMyCampaignsBtn,
    highlightTopNavButton,
    closeFormatChooserModal: wizardController.closeFormatChooserModal,
    wizardController
  });

  marketplaceController = createMarketplaceViewController({
    apiService,
    ctxObj,
    panelsGroupSelector,
    highlightTopNavButton,
    closeFormatChooserModal: wizardController.closeFormatChooserModal,
    getEditingCampaignId: wizardController.getEditingCampaignId,
    resetCampaignForm: wizardController.resetCampaignForm,
    addSelectedChannelId: (id) => getSelectedChannelIdsSet().add(String(id)),
    updateSelectedChannelsBadge: wizardController.updateSelectedChannelsBadge,
    syncBudgetAndBalanceState: wizardController.syncBudgetAndBalanceState,
    renderWizardSelectableChannels: wizardController.renderWizardSelectableChannels,
    goToCampaignStep: wizardController.goToCampaignStep,
    renderStep3SummaryAndPreview: wizardController.renderStep3SummaryAndPreview,
    refreshAdvertiserBalance: lifecycleController.refreshAdvertiserBalance
  });

  lifecycleController.bindEvents();
  marketplaceController.bindEvents();
  wizardController.bindEvents();

  return {
    loadCampaigns: lifecycleController.renderMyCampaigns,
    syncLiveCampaignStats: lifecycleController.syncLiveCampaignStats,
    createCampaign,
    settleCampaignBudget,
    deleteCampaign
  };
}
