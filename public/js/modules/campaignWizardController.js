// public/js/modules/campaignWizardController.js
import { formatNumberEn, normalizeLatinDigits } from "/js/language/i18n.js";
import { showToast, showOnlyPanel } from "/js/modules/ui.js";
import {
  escapeHtml,
  safeTranslate,
  isSafeMediaUrl,
  inferMediaTypeFromCampaign,
  renderCampaignMediaHtml,
  renderChannelAvatarHtml,
  isQuickAdCampaign,
  resolveBudgetRewardSummary,
  formatDispatchToastMessage
} from "/js/modules/campaignFormatters.js";
import {
  getVerifiedChannelsCache,
  getSelectedChannelIdsSet,
  setSelectedChannelIdsList,
  clearSelectedChannelIds,
  getCurrentCampaignStep,
  setCurrentCampaignStep,
  getAdvertiserBalanceUsd,
  getQuickAdState,
  setQuickAdState,
  resetQuickAdState
} from "/js/modules/campaignStateStore.js";
import {
  resolveAdvertiserId,
  createCampaignRequest,
  updateCampaignRequest
} from "/js/modules/campaignApiClient.js";

const MAX_MEDIA_SIZE_BYTES = 20 * 1024 * 1024;

export function createCampaignWizardController({
  apiService,
  ctxObj,
  panelsGroupSelector,
  toggleCreateBtn,
  openMyCampaignsBtn,
  openVerifiedBtn,
  openLogsBtn,
  highlightTopNavButton,
  refreshAdvertiserBalance,
  fetchAndRenderVerifiedChannels,
  onCampaignSubmitted
}) {
  const chooserModal = document.getElementById("ad-format-chooser-modal");
  const closeChooserBtn = document.getElementById("btn-close-ad-format-chooser");
  const chooseStandardBtn = document.getElementById("btn-choose-standard-ad");
  const chooseQuickAdBtn = document.getElementById("btn-choose-quick-ad");
  const closeWizardBtn = document.getElementById("btn-close-campaign-wizard");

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

  let uploadedMedia = { mediaUrl: "", mediaType: "none", localPreviewUrl: "" };
  let isUploadingMedia = false;

  function openFormatChooserModal() {
    chooserModal?.classList.remove("hidden");
  }

  function closeFormatChooserModal() {
    chooserModal?.classList.add("hidden");
  }

  function getEditingCampaignId() {
    return String(editingIdInput?.value || "").trim();
  }

  function setEditingCampaignId(id = "") {
    if (editingIdInput) {
      editingIdInput.value = String(id || "").trim();
    }
  }

  function isQuickAdMode() {
    const hiddenVal = String(adFormatInput?.value || "").trim().toLowerCase();
    return hiddenVal === "quick_ad" || getQuickAdState().active === true;
  }

  function setMediaFileNameDisplay(fileNameText = "") {
    if (!mediaFileNameEl) return;
    const clean = String(fileNameText || "").trim();
    mediaFileNameEl.textContent = clean || safeTranslate("noFileChosen", "No file chosen");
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

    const qState = getQuickAdState();
    const ctrlState = ctxObj?.quickAdCtrl?.getState?.() || null;
    const preview =
      ctrlState?.preview || parsedFromInput?.previewPayload || qState.preview || null;

    const targetUrl = String(
      quickAdUrlInput?.value ||
        ctrlState?.targetUrl ||
        parsedFromInput?.targetUrl ||
        qState.targetUrl ||
        ""
    ).trim();

    const ctaKey = String(
      quickAdCtaSelect?.value ||
        ctrlState?.ctaKey ||
        parsedFromInput?.ctaKey ||
        qState.ctaKey ||
        "open_app"
    ).trim();

    const customCtaLabel = String(
      quickAdCustomCtaInput?.value ||
        ctrlState?.customCtaLabel ||
        parsedFromInput?.customCtaLabel ||
        parsedFromInput?.custom_cta_label ||
        qState.customCtaLabel ||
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
        qState.ctaLabel ||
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
      preview?.description || preview?.text || contentInput?.value || ""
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

  function applyAdFormatMode(format = "standard") {
    const isQuick = String(format).trim().toLowerCase() === "quick_ad";
    setQuickAdState({ ...getQuickAdState(), active: isQuick });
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
    if (getCurrentCampaignStep() === 3) {
      renderStep3SummaryAndPreview();
    }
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
    const channels = getVerifiedChannelsCache();
    const budget = Number(normalizeLatinDigits(budgetInput?.value || "0"));
    const isOpenTarget = Boolean(openTargetCheckbox?.checked && budget > 1000);
    if (isOpenTarget) {
      return [...channels];
    }

    const selectedLang = String(targetLangSelect?.value || "all").trim().toLowerCase();
    const selectedCat = String(targetCatSelect?.value || "all").trim().toLowerCase();
    const rawMin = Number(normalizeLatinDigits(minPriceInput?.value ?? ""));
    const rawMax = Number(normalizeLatinDigits(maxPriceInput?.value ?? ""));
    const minCpm = Number.isFinite(rawMin) && minPriceInput?.value !== "" ? rawMin : 0;
    const maxCpm = Number.isFinite(rawMax) && maxPriceInput?.value !== "" ? rawMax : Infinity;

    return channels.filter((ch) => {
      const chLang = String(ch?.language || "").trim().toLowerCase();
      const chCat = String(ch?.category || "").trim().toLowerCase();
      const chPrice = Number(ch?.cpmPrice ?? 1);

      if (selectedLang && selectedLang !== "all" && chLang !== selectedLang) return false;
      if (selectedCat && selectedCat !== "all" && chCat !== selectedCat) return false;
      if (Number.isFinite(chPrice) && (chPrice < minCpm || chPrice > maxCpm)) return false;
      return true;
    });
  }

  function updateSelectedChannelsBadge(visibleCount = null) {
    const count = getSelectedChannelIdsSet().size;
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
    const balance = getAdvertiserBalanceUsd();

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
      const insufficient = budget > 0 && balance > 0 && budget > balance;
      const zeroBalance = budget > 0 && balance <= 0;
      budgetWarningEl.classList.toggle("hidden", !(insufficient || zeroBalance));
    }
  }

  function renderWizardSelectableChannels() {
    if (!selectableChannelsEl) return;

    const filteredChannels = getFilteredWizardChannels();
    const selectedSet = getSelectedChannelIdsSet();
    updateSelectedChannelsBadge(filteredChannels.length);

    const statsText = safeTranslate(
      "wizardChannelsStats",
      "Visible: {visible} • Selected: {selected}",
      { visible: filteredChannels.length, selected: selectedSet.size }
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

    if (!getVerifiedChannelsCache().length) {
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
        const isSelected = selectedSet.has(chId);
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
    const selectedCount = getSelectedChannelIdsSet().size;

    const scheduleMap = {
      immediate: safeTranslate("scheduleImmediate", "Publish immediately after launch"),
      peak_hours: safeTranslate("schedulePeakHours", "Scheduled during peak hours"),
      custom_date: scheduleAtInput?.value
        ? safeTranslate("scheduleCustomDateAt", "Scheduled for: {date}", {
            date: scheduleAtInput.value.replace("T", " ")
          })
        : safeTranslate("scheduleCustomDate", "Custom date & time")
    };
    const scheduleLabel =
      scheduleMap[scheduleSelect?.value || "immediate"] ||
      safeTranslate("scheduleImmediateDefault", "Immediate publish");

    if (step3SummaryEl) {
      const targetingDesc = isOpenTarget
        ? safeTranslate("targetingOpenAllChannels", "🌍 Open targeting across all channels")
        : selectedCount > 0
          ? safeTranslate("targetingSpecificChannelsCount", "🎯 {count} channels selected manually", {
              count: selectedCount
            })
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
          safeTranslate(
            "enterValidBudgetMin1",
            "Please enter a valid budget of at least $1.00 USDT"
          )
        );
        budgetInput?.focus();
        return false;
      }
      const minP = Number(normalizeLatinDigits(minPriceInput?.value || "1"));
      const maxP = Number(normalizeLatinDigits(maxPriceInput?.value || "3"));
      if (!openTargetCheckbox?.checked && minP > maxP) {
        showToast(
          safeTranslate(
            "minCpmLessThanMaxCpm",
            "Minimum CPM price must be less than or equal to maximum"
          )
        );
        return false;
      }
      return true;
    }

    return true;
  }

  function goToCampaignStep(stepNum) {
    const targetStep = Number(stepNum);
    const currentStep = getCurrentCampaignStep();
    if (targetStep > currentStep) {
      for (let s = currentStep; s < targetStep; s += 1) {
        if (!validateStep(s)) return;
      }
    }

    setCurrentCampaignStep(targetStep);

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
    const specificChannelIds = Array.from(getSelectedChannelIdsSet());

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
    resetQuickAdState();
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
    clearSelectedChannelIds();
    updateSelectedChannelsBadge();
    setCurrentCampaignStep(1);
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
    if (!getVerifiedChannelsCache().length) {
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
      const targetUrl = String(
        campaign.targetUrl || campaign.target_url || campaign.buttonUrl || ""
      ).trim();
      const ctaKey = String(campaign.ctaKey || campaign.cta_key || "open_app").trim();
      const customCtaLabel = String(
        campaign.customCtaLabel || campaign.custom_cta_label || ""
      ).trim();
      const previewPayload = campaign.previewPayload || campaign.preview_payload || null;
      setQuickAdState({
        active: true,
        targetUrl,
        ctaKey,
        ctaLabel: String(campaign.buttonText || "Open App").trim(),
        customCtaLabel,
        preview: previewPayload
      });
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
    const bodyText = String(campaign.adText ?? campaign.postText ?? campaign.content ?? "");
    if (contentInput) contentInput.value = bodyText;

    const budgetVal = Number(campaign.budgetUsd ?? campaign.totalBudget ?? campaign.budget ?? 0);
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
    if (targetLangSelect) targetLangSelect.value = resolvedLang;

    const catFromArray =
      Array.isArray(t.categories) && t.categories.length > 0 ? String(t.categories[0]) : "";
    const resolvedCat = catFromArray || String(campaign.targetCategory || "all");
    if (targetCatSelect) targetCatSelect.value = resolvedCat;

    const specificIds = Array.isArray(t.specificChannelIds)
      ? t.specificChannelIds
      : Array.isArray(campaign.selectedChannelIds)
        ? campaign.selectedChannelIds
        : [];
    setSelectedChannelIdsList(specificIds);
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
    if (scheduleSelect) scheduleSelect.value = schedType;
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
    if (!getVerifiedChannelsCache().length) {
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
      response = await updateCampaignRequest(apiService, editingId, updateBody);
    } else {
      response = await createCampaignRequest(payload);
    }

    resetCampaignForm();
    closeFormatChooserModal();
    showOnlyPanel("my-campaigns-panel", panelsGroupSelector);
    highlightTopNavButton(openMyCampaignsBtn);
    showToast(formatDispatchToastMessage(successToast, response, Boolean(payload?.saveAsDraft)));
    await onCampaignSubmitted(refreshBalanceAfter);
  }

  function bindEvents() {
    if (closeChooserBtn && !closeChooserBtn.dataset.bound) {
      closeChooserBtn.dataset.bound = "true";
      closeChooserBtn.addEventListener("click", closeFormatChooserModal);
    }

    if (chooserModal && !chooserModal.dataset.bound) {
      chooserModal.dataset.bound = "true";
      chooserModal.addEventListener("click", (e) => {
        if (e.target === chooserModal) closeFormatChooserModal();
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
            goToCampaignStep(getCurrentCampaignStep() || 1);
            await refreshAdvertiserBalance();
            if (!getVerifiedChannelsCache().length) {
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
          closeFormatChooserModal();
          showOnlyPanel("my-campaigns-panel", panelsGroupSelector);
          highlightTopNavButton(openMyCampaignsBtn);
        }
      });
    }

    if (closeWizardBtn && !closeWizardBtn.dataset.bound) {
      closeWizardBtn.dataset.bound = "true";
      closeWizardBtn.addEventListener("click", () => {
        setEditingCampaignId("");
        closeFormatChooserModal();
        showOnlyPanel("my-campaigns-panel", panelsGroupSelector);
        highlightTopNavButton(openMyCampaignsBtn);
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
        const selectedSet = getSelectedChannelIdsSet();
        const selectAllBtn = e.target.closest('[data-action="select-all"]');
        if (selectAllBtn) {
          getFilteredWizardChannels().forEach((ch) => {
            if (ch?.id !== undefined && ch?.id !== null) selectedSet.add(String(ch.id));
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
            visibleIds.forEach((id) => selectedSet.delete(id));
          } else {
            selectedSet.clear();
          }
          renderWizardSelectableChannels();
          return;
        }

        const btn = e.target.closest(".btn-wizard-toggle-ch");
        if (!btn) return;
        const chId = String(btn.dataset.id || "");
        if (!chId) return;
        if (selectedSet.has(chId)) selectedSet.delete(chId);
        else selectedSet.add(chId);
        renderWizardSelectableChannels();
      });
    }

    [targetLangSelect, targetCatSelect, minPriceInput, maxPriceInput].forEach((filterEl) => {
      if (!filterEl || filterEl.dataset.filterBound) return;
      filterEl.dataset.filterBound = "true";
      const eventName = filterEl.tagName === "SELECT" ? "change" : "input";
      filterEl.addEventListener(eventName, () => {
        if (getCurrentCampaignStep() === 2) renderWizardSelectableChannels();
        else updateSelectedChannelsBadge();
      });
    });

    if (btnPreset && !btnPreset.dataset.bound) {
      btnPreset.dataset.bound = "true";
      btnPreset.addEventListener("change", () => {
        btnCustom?.classList.toggle("hidden", btnPreset.value !== "custom");
        renderStep3SummaryAndPreview();
      });
    }

    [btnCustom, contentInput, titleInput, btnUrl, quickAdUrlInput, quickAdCustomCtaInput].forEach(
      (el) => {
        if (!el || el.dataset.previewBound) return;
        el.dataset.previewBound = "true";
        el.addEventListener("input", () => {
          if (getCurrentCampaignStep() === 3) renderStep3SummaryAndPreview();
        });
      }
    );

    if (quickAdCtaSelect && !quickAdCtaSelect.dataset.previewBound) {
      quickAdCtaSelect.dataset.previewBound = "true";
      quickAdCtaSelect.addEventListener("change", () => {
        if (getCurrentCampaignStep() === 3) renderStep3SummaryAndPreview();
      });
    }

    if (budgetInput && !budgetInput.dataset.bound) {
      budgetInput.dataset.bound = "true";
      budgetInput.addEventListener("input", () => {
        syncBudgetAndBalanceState();
        if (getCurrentCampaignStep() === 2) renderWizardSelectableChannels();
      });
    }

    if (openTargetCheckbox && !openTargetCheckbox.dataset.bound) {
      openTargetCheckbox.dataset.bound = "true";
      openTargetCheckbox.addEventListener("change", () => {
        syncBudgetAndBalanceState();
        if (getCurrentCampaignStep() === 2) renderWizardSelectableChannels();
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
          if (getCurrentCampaignStep() === 3) renderStep3SummaryAndPreview();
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
          if (getCurrentCampaignStep() === 3) renderStep3SummaryAndPreview();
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
          if (getCurrentCampaignStep() === 3) renderStep3SummaryAndPreview();
        } catch (err) {
          clearUploadedMediaState();
          const errMsg =
            err?.message || safeTranslate("mediaUploadFailed", "Failed to upload media file");
          if (mediaStatusEl) mediaStatusEl.textContent = `❌ ${errMsg}`;
          showToast(errMsg);
          if (getCurrentCampaignStep() === 3) renderStep3SummaryAndPreview();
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
              ? safeTranslate(
                  "campaignUpdatedLaunchedToast",
                  "🚀 Ad campaign updated and launched"
                )
              : safeTranslate("campaignLaunchedToast", "🚀 Ad campaign launched successfully"),
            true
          );
        } catch (err) {
          showToast(
            err?.message || safeTranslate("campaignLaunchFailed", "Failed to launch campaign")
          );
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

    setMediaFileNameDisplay("");
    syncBudgetAndBalanceState();
  }

  return {
    bindEvents,
    openFormatChooserModal,
    closeFormatChooserModal,
    getEditingCampaignId,
    resetCampaignForm,
    openCampaignEditor,
    goToCampaignStep,
    syncBudgetAndBalanceState,
    renderWizardSelectableChannels,
    updateSelectedChannelsBadge,
    renderStep3SummaryAndPreview
  };
}
