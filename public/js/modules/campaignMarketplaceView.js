// public/js/modules/campaignMarketplaceView.js
import { getLang, formatNumberEn } from "/js/language/i18n.js";
import { showToast, showOnlyPanel } from "/js/modules/ui.js";
import {
  escapeHtml,
  safeTranslate,
  renderChannelAvatarHtml
} from "/js/modules/campaignFormatters.js";
import {
  getVerifiedChannelsCache,
  setVerifiedChannelsCache,
  getFavoriteChannelIds,
  setFavoriteChannelIdsList,
  getOnlyFavorites,
  setOnlyFavorites
} from "/js/modules/campaignStateStore.js";
import {
  resolveAdvertiserId,
  fetchVerifiedChannelsRequest,
  toggleFavoriteChannelRequest,
  fetchCampaignsRequest
} from "/js/modules/campaignApiClient.js";

export function createMarketplaceViewController({
  apiService,
  ctxObj,
  panelsGroupSelector,
  highlightTopNavButton,
  closeFormatChooserModal,
  getEditingCampaignId,
  resetCampaignForm,
  addSelectedChannelId,
  updateSelectedChannelsBadge,
  syncBudgetAndBalanceState,
  renderWizardSelectableChannels,
  goToCampaignStep,
  renderStep3SummaryAndPreview,
  refreshAdvertiserBalance
}) {
  const verifiedListEl = document.getElementById("verified-channels-list");
  const publishLogsListEl = document.getElementById("publish-logs-list");
  const openVerifiedBtn = document.getElementById("btn-open-verified-channels");
  const openLogsBtn = document.getElementById("btn-open-publish-logs");
  const verifiedSearchEl = document.getElementById("search-verified-channels");
  const btnFilterAll = document.getElementById("btn-filter-all-channels");
  const btnFilterFav = document.getElementById("btn-filter-fav-channels");

  let selectChannelEventBound = false;

  function renderVerifiedChannelsList() {
    if (!verifiedListEl) return;
    const lang = typeof getLang === "function" ? getLang() : "ar";
    const searchQuery = (verifiedSearchEl?.value || "").trim().toLowerCase();
    const channels = getVerifiedChannelsCache();
    const favIds = getFavoriteChannelIds();
    const onlyFavorites = getOnlyFavorites();

    const filtered = channels.filter((ch) => {
      if (onlyFavorites && !favIds.has(String(ch?.id))) return false;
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
        const isFav = favIds.has(rawId);
        const metaCategories =
          window.__TG_ADS_META__?.categories || window.__TELEGA_META__?.categories || [];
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
      const res = await toggleFavoriteChannelRequest(apiService, uid, channelId);
      const list = Array.isArray(res?.favoriteChannels) ? res.favoriteChannels.map(String) : [];
      setFavoriteChannelIdsList(list);
      renderVerifiedChannelsList();
    } catch (err) {
      showToast(err?.message || safeTranslate("favoriteToggleFailed", "Failed to update favorites"));
    }
  }

  async function fetchAndRenderVerifiedChannels() {
    const search = verifiedSearchEl?.value || "";
    try {
      const res = await fetchVerifiedChannelsRequest(apiService, { search });
      setVerifiedChannelsCache(Array.isArray(res?.channels) ? res.channels : []);
      renderVerifiedChannelsList();
      renderWizardSelectableChannels();
    } catch (err) {
      showToast(
        err?.message ||
          safeTranslate("verifiedChannelsLoadFailed", "Failed to load verified channels")
      );
    }
  }

  async function renderPublishLogs() {
    if (!publishLogsListEl || typeof apiService?.getPublishLogs !== "function") return;
    const userId = resolveAdvertiserId(apiService, ctxObj);
    try {
      const { logs } = await apiService.getPublishLogs(userId);
      if (!logs || !logs.length) {
        const noLogsMsg = safeTranslate("noPublishLogsYet", "No publish logs recorded yet.");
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

  async function handleSelectCampaignChannelFromExternalEvent(channelId) {
    const cleanChannelId = String(channelId || "").trim();
    if (!cleanChannelId) return;

    closeFormatChooserModal();
    if (!getEditingCampaignId()) {
      resetCampaignForm();
    }

    addSelectedChannelId(cleanChannelId);
    const openTargetCheckbox = document.getElementById("campaign-open-targeting");
    if (openTargetCheckbox) {
      openTargetCheckbox.checked = false;
    }
    syncBudgetAndBalanceState();

    try {
      if (!getVerifiedChannelsCache().length) {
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
    goToCampaignStep(1);
    renderStep3SummaryAndPreview();

    try {
      await refreshAdvertiserBalance();
    } catch {
      // Ignore silent balance refresh errors
    }

    showToast(
      safeTranslate(
        "channelSelectedForCampaign",
        "Channel selected for campaign — complete your ad details"
      )
    );
  }

  function bindSelectChannelEventListener() {
    if (selectChannelEventBound || typeof window === "undefined") return;
    selectChannelEventBound = true;

    const handler = (event) => {
      const detail = event?.detail;
      const channelId =
        typeof detail === "string" ? detail : detail?.channelId ?? detail?.id ?? "";
      handleSelectCampaignChannelFromExternalEvent(channelId).catch(() => {});
    };

    window.addEventListener("tg-ads:select-campaign-channel", handler);
    window.addEventListener("telega:select-campaign-channel", handler);
  }

  function bindEvents() {
    bindSelectChannelEventListener();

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
            addSelectedChannelId(channelId);
            updateSelectedChannelsBadge();
          }
          if (!getVerifiedChannelsCache().length) {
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

    if (verifiedSearchEl && !verifiedSearchEl.dataset.bound) {
      verifiedSearchEl.dataset.bound = "true";
      verifiedSearchEl.addEventListener("input", renderVerifiedChannelsList);
    }

    if (btnFilterAll && !btnFilterAll.dataset.bound) {
      btnFilterAll.dataset.bound = "true";
      btnFilterAll.addEventListener("click", (e) => {
        setOnlyFavorites(false);
        e.target.classList.add("active");
        btnFilterFav?.classList.remove("active");
        renderVerifiedChannelsList();
      });
    }

    if (btnFilterFav && !btnFilterFav.dataset.bound) {
      btnFilterFav.dataset.bound = "true";
      btnFilterFav.addEventListener("click", (e) => {
        setOnlyFavorites(true);
        e.target.classList.add("active");
        btnFilterAll?.classList.remove("active");
        renderVerifiedChannelsList();
      });
    }
  }

  return {
    bindEvents,
    renderVerifiedChannelsList,
    fetchAndRenderVerifiedChannels,
    renderPublishLogs,
    fetchCampaignsRequest
  };
}
