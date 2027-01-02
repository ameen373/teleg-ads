// public/js/modules/campaignLifecycleActions.js
import { formatNumberEn, normalizeLatinDigits } from "/js/language/i18n.js";
import { showToast, showOnlyPanel } from "/js/modules/ui.js";
import {
  escapeHtml,
  safeTranslate,
  inferMediaTypeFromCampaign,
  renderCampaignMediaHtml,
  getCampaignTotalViews,
  getCampaignRemainingUsd,
  getCampaignSpentUsd,
  getCampaignChannelsPublished,
  isQuickAdCampaign,
  renderCampaignBudgetRewardBadgeHtml,
  hasCampaignMetricsChanged,
  mergeCampaignsWithLiveStats,
  extractBalanceFromPayload,
  formatDispatchToastMessage
} from "/js/modules/campaignFormatters.js";
import {
  getCampaignsCache,
  setCampaignsCache,
  getCampaignStatusFilter,
  setCampaignStatusFilter,
  getAdvertiserBalanceUsd,
  setAdvertiserBalanceUsd,
  isWalletUpdateEventBound,
  markWalletUpdateEventBound
} from "/js/modules/campaignStateStore.js";
import {
  resolveAdvertiserId,
  fetchCampaignsRequest,
  updateCampaignRequest,
  resumeCampaignRequest,
  settleCampaignBudgetRequest,
  deleteCampaignRequest,
  fetchWalletOverviewRequest,
  fetchLiveStatsRequest
} from "/js/modules/campaignApiClient.js";

const LIVE_STATS_INTERVAL_MS = 15 * 1000;

function computeCampaignsOverviewMetrics(campaigns = []) {
  const list = Array.isArray(campaigns) ? campaigns : [];
  let activeCount = 0;
  let totalViews = 0;
  let totalChannels = 0;
  let totalBudget = 0;
  let totalSpent = 0;
  let totalRemaining = 0;

  for (const c of list) {
    if (String(c?.status || "").toLowerCase() === "active") activeCount += 1;
    const budget = Number(c?.budgetUsd ?? c?.totalBudget ?? c?.budget ?? 0);
    const rem = getCampaignRemainingUsd(c);
    const spent = getCampaignSpentUsd(c);
    totalBudget += Number.isFinite(budget) ? Math.max(0, budget) : 0;
    totalRemaining += rem;
    totalSpent += spent;
    totalViews += getCampaignTotalViews(c);
    totalChannels += getCampaignChannelsPublished(c);
  }

  const avgCpm = totalViews > 0 ? (totalSpent / totalViews) * 1000 : 0;
  return {
    totalCampaigns: list.length,
    activeCount,
    totalViews,
    totalChannels,
    totalBudget,
    totalSpent,
    totalRemaining,
    avgCpm
  };
}

export function createCampaignLifecycleController({
  apiService,
  ctxObj,
  panelsGroupSelector,
  openMyCampaignsBtn,
  highlightTopNavButton,
  closeFormatChooserModal,
  wizardController
}) {
  const myCampaignsPanelEl = document.getElementById("my-campaigns-panel");
  const myCampaignsListEl = document.getElementById("my-campaigns-list");
  const walletBalanceDisplayEl = document.getElementById("campaign-wallet-balance-display");

  let liveStatsTimerId = null;
  let liveStatsVisibilityBound = false;
  let liveStatsEventBound = false;
  let panelObserverBound = false;

  function isMyCampaignsPanelVisible() {
    if (!myCampaignsPanelEl) return false;
    if (myCampaignsPanelEl.classList.contains("hidden")) return false;
    const section = myCampaignsPanelEl.closest(".view-section");
    if (section && !section.classList.contains("active-view")) return false;
    return true;
  }

  function getKpiSummaryContainer() {
    if (!myCampaignsPanelEl) return null;
    return myCampaignsPanelEl.querySelector("#tg-campaigns-kpi-summary");
  }

  function hideKpiSummary() {
    const container = getKpiSummaryContainer();
    if (!container) return;
    container.classList.add("hidden");
    container.innerHTML = "";
  }

  function renderKpiSummary(campaigns, metrics = null) {
    const container = getKpiSummaryContainer();
    if (!container) return;

    const list = Array.isArray(campaigns) ? campaigns : [];
    if (!isMyCampaignsPanelVisible() || list.length === 0) {
      container.classList.add("hidden");
      container.innerHTML = "";
      return;
    }

    const m = metrics || computeCampaignsOverviewMetrics(list);
    const viewsLbl = escapeHtml(safeTranslate("viewsLabel", "Views"));
    const spentLbl = escapeHtml(safeTranslate("spentBudgetLabel", "Spent"));
    const remLbl = escapeHtml(safeTranslate("remainingBudgetLabel", "Remaining"));
    const cpmLbl = escapeHtml(safeTranslate("avgCpmLabel", "Avg CPM"));

    container.classList.remove("hidden");
    container.style.cssText =
      "display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin-bottom:12px;";
    container.innerHTML = `
      <div class="item-card" style="padding:10px 12px;margin:0;">
        <div class="hint-text" style="font-size:0.74rem;">${viewsLbl}</div>
        <strong style="font-size:1.05rem;direction:ltr;unicode-bidi:isolate;">${formatNumberEn(m.totalViews)}</strong>
      </div>
      <div class="item-card" style="padding:10px 12px;margin:0;">
        <div class="hint-text" style="font-size:0.74rem;">${spentLbl}</div>
        <strong style="font-size:1.05rem;direction:ltr;unicode-bidi:isolate;">$${m.totalSpent.toFixed(2)}</strong>
      </div>
      <div class="item-card" style="padding:10px 12px;margin:0;">
        <div class="hint-text" style="font-size:0.74rem;">${remLbl}</div>
        <strong style="font-size:1.05rem;direction:ltr;unicode-bidi:isolate;">$${m.totalRemaining.toFixed(2)}</strong>
      </div>
      <div class="item-card" style="padding:10px 12px;margin:0;">
        <div class="hint-text" style="font-size:0.74rem;">${cpmLbl}</div>
        <strong style="font-size:1.05rem;direction:ltr;unicode-bidi:isolate;">$${m.avgCpm.toFixed(2)}</strong>
      </div>
    `;
  }

  function observePanelVisibility() {
    if (panelObserverBound || !myCampaignsPanelEl || typeof MutationObserver === "undefined") {
      return;
    }
    panelObserverBound = true;

    const syncVisibility = () => {
      if (!isMyCampaignsPanelVisible()) {
        hideKpiSummary();
      } else {
        const cached = getCampaignsCache();
        if (Array.isArray(cached) && cached.length > 0) {
          renderKpiSummary(cached);
        }
      }
    };

    const panelObserver = new MutationObserver(syncVisibility);
    panelObserver.observe(myCampaignsPanelEl, {
      attributes: true,
      attributeFilter: ["class"]
    });

    const sectionEl = myCampaignsPanelEl.closest(".view-section");
    if (sectionEl) {
      const sectionObserver = new MutationObserver(syncVisibility);
      sectionObserver.observe(sectionEl, {
        attributes: true,
        attributeFilter: ["class"]
      });
    }
  }

  function applyAdvertiserBalance(balance) {
    const num = Number(balance);
    if (!Number.isFinite(num)) return;
    setAdvertiserBalanceUsd(Math.max(0, num));
    if (walletBalanceDisplayEl) {
      walletBalanceDisplayEl.textContent = `$${getAdvertiserBalanceUsd().toFixed(2)} USDT`;
    }
    wizardController?.syncBudgetAndBalanceState?.();
  }

  async function refreshAdvertiserBalance() {
    const uid = resolveAdvertiserId(apiService, ctxObj);
    if (!uid) return;
    try {
      const data = await fetchWalletOverviewRequest(apiService, uid);
      const bal = extractBalanceFromPayload(data);
      if (bal !== null) {
        applyAdvertiserBalance(bal);
      }
    } catch {
      // Ignore silent balance refresh errors
    }
  }

  function bindWalletUpdateEventListener() {
    if (isWalletUpdateEventBound() || typeof window === "undefined") return;
    markWalletUpdateEventBound();

    window.addEventListener("tgads:wallet-updated", (event) => {
      const detail = event?.detail;
      if (!detail || typeof detail !== "object") return;
      const nextBalance = extractBalanceFromPayload(detail);
      if (
        nextBalance !== null &&
        Math.abs(nextBalance - getAdvertiserBalanceUsd()) > 1e-9
      ) {
        applyAdvertiserBalance(nextBalance);
      }
    });
  }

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

  function paintCampaignsFromCache(userId) {
    if (!myCampaignsListEl) return;

    const campaigns = getCampaignsCache();
    const metrics = computeCampaignsOverviewMetrics(campaigns);
    renderKpiSummary(campaigns, metrics);

    const badgeEl = document.getElementById("badge-campaigns");
    if (badgeEl) {
      badgeEl.textContent = String(metrics.activeCount);
      badgeEl.classList.toggle("hidden", metrics.activeCount === 0);
    }

    const statusFilter = getCampaignStatusFilter();
    const filtered =
      statusFilter === "all"
        ? campaigns
        : campaigns.filter(
            (c) => String(c?.status || "").toLowerCase() === statusFilter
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
    const budgetLabel = escapeHtml(safeTranslate("budgetLabel", "Budget"));
    const openTargetBadgeText = escapeHtml(
      safeTranslate("openTargetingBadge", "Open Targeting")
    );
    const quickAdBadgeText = escapeHtml(safeTranslate("quick_ad_badge", "Quick Ad"));
    const pauseBtnText = escapeHtml(safeTranslate("pauseCampaignBtn", "Pause"));
    const topupPlaceholder = escapeHtml(
      safeTranslate("topupBudgetPlaceholder", "Add $")
    );
    const resumeBtnText = escapeHtml(safeTranslate("resumeCampaignBtn", "Resume"));
    const settleBtnText = escapeHtml(
      safeTranslate("settleCampaignBtn", "End & Refund")
    );
    const editBtnText = escapeHtml(safeTranslate("editCampaignBtn", "Edit"));
    const deleteBtnText = escapeHtml(safeTranslate("deleteCampaignBtn", "Delete"));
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
        const cpm = totalViews > 0 ? (spentBudget / totalViews) * 1000 : 0;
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

        return `
          <div class="item-card tg-campaign-card">
            <div class="item-header" style="gap:10px;align-items:flex-start;">
              <div style="min-width:0;flex:1;">
                <strong style="word-break:break-word;line-height:1.4;font-size:0.98rem;">${safeTitle}</strong>
                <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:4px;">
                  ${isQuickAdCampaign(c) ? `<span class="pill" style="font-size:0.7rem;">${quickAdBadgeText}</span>` : ""}
                  ${c?.openTargeting ? `<span class="pill" style="font-size:0.7rem;">${openTargetBadgeText}</span>` : ""}
                </div>
              </div>
              <span class="status-pill status-${escapeHtml(statusKey)}" style="flex-shrink:0;">${statusLabel}</span>
            </div>

            ${campaignMediaHtml}

            <div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;margin-top:10px;padding:8px 10px;border-radius:10px;background:rgba(148,163,184,0.08);">
              <div>
                <div class="hint-text" style="font-size:0.72rem;">${viewsLabel}</div>
                <strong style="font-size:0.9rem;direction:ltr;unicode-bidi:isolate;">${formatNumberEn(totalViews)}</strong>
              </div>
              <div>
                <div class="hint-text" style="font-size:0.72rem;">${channelsLabel}</div>
                <strong style="font-size:0.9rem;direction:ltr;unicode-bidi:isolate;">${formatNumberEn(channelsPublished)}</strong>
              </div>
              <div>
                <div class="hint-text" style="font-size:0.72rem;">CPM</div>
                <strong style="font-size:0.9rem;direction:ltr;unicode-bidi:isolate;">$${cpm.toFixed(2)}</strong>
              </div>
            </div>

            <div style="display:flex;flex-wrap:wrap;justify-content:space-between;gap:6px;margin-top:8px;font-size:0.8rem;">
              <span class="hint-text">${spentLabel}: <strong style="direction:ltr;unicode-bidi:isolate;">$${spentBudget.toFixed(2)}</strong></span>
              <span class="hint-text">${remainingLabel}: <strong style="direction:ltr;unicode-bidi:isolate;">$${remainingBudget.toFixed(2)}</strong></span>
              <span class="hint-text">${budgetLabel}: <strong style="direction:ltr;unicode-bidi:isolate;">$${totalBudget.toFixed(2)}</strong></span>
            </div>

            ${budgetRewardHtml}

            <div class="tg-campaign-actions-row" style="display:flex;flex-wrap:nowrap;align-items:center;gap:6px;overflow-x:auto;margin-top:10px;padding-top:8px;border-top:1px solid rgba(148,163,184,0.16);">
              ${
                canPause
                  ? `<button class="secondary-btn btn-sm btn-pause-campaign" data-id="${safeId}" type="button" style="flex-shrink:0;">${pauseBtnText}</button>`
                  : ""
              }
              ${
                canResume
                  ? `
                    <input id="topup-${safeId}" type="number" min="0" step="1" placeholder="${topupPlaceholder}" class="modern-input input-sm" style="width:76px;min-width:76px;flex-shrink:0;" />
                    <button class="primary-btn btn-sm btn-resume-campaign" data-id="${safeId}" type="button" style="flex-shrink:0;">${resumeBtnText}</button>
                  `
                  : ""
              }
              ${
                canSettle
                  ? `<button class="ghost-btn btn-sm btn-settle-campaign" data-id="${safeId}" type="button" style="flex-shrink:0;">${settleBtnText}</button>`
                  : ""
              }
              ${
                canEdit
                  ? `<button class="secondary-btn btn-sm btn-edit-campaign" data-id="${safeId}" type="button" style="flex-shrink:0;">${editBtnText}</button>`
                  : ""
              }
              <button class="ghost-btn btn-sm btn-delete-campaign" data-id="${safeId}" type="button" style="flex-shrink:0;">${deleteBtnText}</button>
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
          await updateCampaignRequest(apiService, id, { status: "paused" });
          showToast(safeTranslate("campaignPausedToast", "Campaign paused"));
          await renderMyCampaigns();
        } catch (err) {
          showToast(
            err?.message || safeTranslate("campaignPauseFailed", "Failed to pause campaign")
          );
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
          const res = await resumeCampaignRequest(apiService, id, userId, addBudget);
          showToast(
            formatDispatchToastMessage(
              safeTranslate(
                "campaignResumedToast",
                "Campaign resumed and queued for publishing"
              ),
              res,
              false
            )
          );
          await renderMyCampaigns();
          await refreshAdvertiserBalance();
        } catch (err) {
          showToast(
            err?.message || safeTranslate("campaignResumeFailed", "Failed to resume campaign")
          );
        }
      });
    });

    myCampaignsListEl.querySelectorAll(".btn-settle-campaign").forEach((btn) => {
      if (btn.dataset.bound) return;
      btn.dataset.bound = "true";
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-id") || "";
        try {
          const res = await settleCampaignBudgetRequest(id);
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
          showToast(
            err?.message || safeTranslate("campaignSettleFailed", "Failed to end campaign")
          );
        }
      });
    });

    myCampaignsListEl.querySelectorAll(".btn-edit-campaign").forEach((btn) => {
      if (btn.dataset.bound) return;
      btn.dataset.bound = "true";
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-id") || "";
        const targetCampaign = getCampaignsCache().find(
          (item) => String(item?.id) === String(id)
        );
        if (targetCampaign) {
          await wizardController?.openCampaignEditor?.(targetCampaign);
        }
      });
    });

    myCampaignsListEl.querySelectorAll(".btn-delete-campaign").forEach((btn) => {
      if (btn.dataset.bound) return;
      btn.dataset.bound = "true";
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-id") || "";
        const targetCampaign = getCampaignsCache().find(
          (item) => String(item?.id) === String(id)
        );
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
          const res = await deleteCampaignRequest(id);
          const refunded = Number(res?.refundedAmountUsd || 0);
          if (wizardController?.getEditingCampaignId?.() === String(id)) {
            wizardController.resetCampaignForm();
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
          showToast(
            err?.message || safeTranslate("campaignDeleteFailed", "Failed to delete campaign")
          );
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
      const res = await fetchCampaignsRequest(apiService, userId);
      const campaigns = Array.isArray(res?.campaigns) ? res.campaigns : [];
      setCampaignsCache(campaigns);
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

    const prevList = [...getCampaignsCache()];
    const nextList = mergeCampaignsWithLiveStats(prevList, liveData);
    if (hasCampaignMetricsChanged(prevList, nextList)) {
      setCampaignsCache(nextList);
      if (!isUserEditingInsideCampaignsList()) {
        paintCampaignsFromCache(userId);
      } else {
        renderKpiSummary(nextList);
      }
    }
  }

  async function syncLiveCampaignStats() {
    const userId = resolveAdvertiserId(apiService, ctxObj);
    if (!userId) return null;

    try {
      const [liveData, freshCampaignsRes] = await Promise.all([
        fetchLiveStatsRequest(apiService, userId),
        fetchCampaignsRequest(apiService, userId).catch(() => null)
      ]);

      const freshCampaigns = Array.isArray(freshCampaignsRes?.campaigns)
        ? freshCampaignsRes.campaigns
        : null;

      if (freshCampaigns) {
        const mergedWithLive = liveData
          ? mergeCampaignsWithLiveStats(freshCampaigns, liveData)
          : freshCampaigns;
        if (hasCampaignMetricsChanged(getCampaignsCache(), mergedWithLive)) {
          setCampaignsCache(mergedWithLive);
          if (!isUserEditingInsideCampaignsList()) {
            paintCampaignsFromCache(userId);
          } else {
            renderKpiSummary(mergedWithLive);
          }
        }
        if (liveData) {
          const liveBalance = extractBalanceFromPayload(liveData);
          if (liveBalance !== null) applyAdvertiserBalance(liveBalance);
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

  function bindEvents() {
    observePanelVisibility();
    bindWalletUpdateEventListener();
    startLiveCampaignStatsPolling();

    if (openMyCampaignsBtn && !openMyCampaignsBtn.dataset.bound) {
      openMyCampaignsBtn.dataset.bound = "true";
      openMyCampaignsBtn.addEventListener("click", async () => {
        closeFormatChooserModal();
        showOnlyPanel("my-campaigns-panel", panelsGroupSelector);
        highlightTopNavButton(openMyCampaignsBtn);
        await renderMyCampaigns();
      });
    }

    document.querySelectorAll(".campaign-status-filter").forEach((chip) => {
      if (chip.dataset.bound) return;
      chip.dataset.bound = "true";
      chip.addEventListener("click", async () => {
        setCampaignStatusFilter(chip.dataset.campFilter || "all");
        document.querySelectorAll(".campaign-status-filter").forEach((c) => {
          c.classList.toggle("active", c === chip);
        });
        await renderMyCampaigns();
      });
    });
  }

  return {
    bindEvents,
    renderMyCampaigns,
    syncLiveCampaignStats,
    refreshAdvertiserBalance
  };
}
