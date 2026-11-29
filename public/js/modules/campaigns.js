import { t, getLang } from "../language/i18n.js";
import { showToast, showOnlyPanel } from "./ui.js";

async function safeImport(path) {
  try {
    return await import(path);
  } catch {
    return {};
  }
}

let optionalApi = {};
let activeUserId = null;
let campaignsCache = [];
let verifiedChannelsCache = [];
let favoriteChannelIds = new Set();
let onlyFavorites = false;
let selectedChannelIdsForCampaign = new Set();
let uploadedMediaPayload = null;

const helpersReady = safeImport("./api.js").then((mod) => {
  optionalApi = mod || {};
});

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeTranslate(key, fallback = "No campaigns") {
  try {
    if (typeof t === "function") {
      const result = t(key);
      if (typeof result === "string" && result.trim() !== "") {
        return result;
      }
    }
  } catch {
    // تجاهل أخطاء الترجمة واستخدام القيمة الاحتياطية
  }
  return fallback;
}

async function postCampaignJson(url, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

export async function createCampaign(advertiserIdOrPayload, title, budgetUsd, extraPayload = {}) {
  if (advertiserIdOrPayload && typeof advertiserIdOrPayload === "object") {
    await helpersReady;
    if (typeof optionalApi.createCampaign === "function") {
      return optionalApi.createCampaign(advertiserIdOrPayload);
    }
    return postCampaignJson("/api/campaigns", advertiserIdOrPayload);
  }

  const payload = {
    ...(advertiserIdOrPayload ? { userId: advertiserIdOrPayload, advertiserId: advertiserIdOrPayload } : {}),
    title,
    budget: budgetUsd,
    budgetUsd,
    ...extraPayload
  };
  return postCampaignJson("/api/campaigns/create", payload);
}

export async function settleCampaignBudget(campaignId, spentUsd) {
  return postCampaignJson(`/api/campaigns/${encodeURIComponent(String(campaignId ?? ""))}/settle`, {
    spentUsd
  });
}

function resolveAdvertiserId(apiService, ctxObj) {
  if (ctxObj && ctxObj.userId) {
    return String(ctxObj.userId);
  }
  if (activeUserId) {
    return String(activeUserId);
  }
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
    const saved = localStorage.getItem("telega_ads_uid")?.trim();
    if (saved) return saved;
  } catch {
    // تجاهل أخطاء الوصول إلى DOM أو localStorage
  }
  return null;
}

export function populateCampaignTargetSelects(languages = [], categories = []) {
  const [langIds, catIds] = [
    ["campaign-target-language", "wizard-campaign-target-language", "target-language"],
    ["campaign-target-category", "wizard-campaign-target-category", "target-category"]
  ];

  langIds.forEach((id) => {
    const el = document.getElementById(id);
    if (el) {
      el.innerHTML =
        '<option value="ALL">ALL</option>' +
        languages.map((l) => `<option value="${escapeHtml(l)}">${escapeHtml(l)}</option>`).join("");
    }
  });

  catIds.forEach((id) => {
    const el = document.getElementById(id);
    if (el) {
      el.innerHTML =
        '<option value="ALL">ALL</option>' +
        categories.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join("");
    }
  });
}

export function setFavoriteChannelsList(ids = []) {
  favoriteChannelIds = new Set(Array.isArray(ids) ? ids : []);
}

function setWizardStep(stepNum) {
  document.querySelectorAll(".step-chip").forEach((chip) => {
    chip.classList.toggle("active", Number(chip.dataset.step) === Number(stepNum));
  });
  document.querySelectorAll(".wizard-step-panel").forEach((panel) => {
    panel.classList.toggle("hidden", panel.id !== `wizard-step-${stepNum}`);
  });
  if (Number(stepNum) === 4) {
    updateWizardLivePreview();
  }
}

function syncBudgetOpenTargeting() {
  const wizardBudget = Number(document.getElementById("wizard-campaign-budget")?.value || 0);
  const panelBudget = Number(
    (document.getElementById("ad-budget-input") || document.getElementById("campaign-budget"))?.value || 0
  );
  const budgetVal = wizardBudget || panelBudget;
  const isOpen = budgetVal > 1000;

  document.getElementById("open-targeting-banner")?.classList.toggle("hidden", !isOpen);
  document.getElementById("standard-targeting-fields")?.classList.toggle("hidden", isOpen);

  const openTargetCheckbox = document.getElementById("campaign-open-targeting");
  const standardBox = document.getElementById("standard-targeting-box");
  if (openTargetCheckbox) {
    if (!isOpen) {
      openTargetCheckbox.checked = false;
      openTargetCheckbox.disabled = true;
    } else {
      openTargetCheckbox.disabled = false;
    }
  }
  if (standardBox) {
    standardBox.classList.toggle("hidden", Boolean(openTargetCheckbox?.checked));
  }
}

function updateWizardLivePreview() {
  const text =
    (document.getElementById("wizard-campaign-text") || document.getElementById("campaign-text"))?.value || "";
  const presetBtn = document.getElementById("campaign-preset-button")?.value || "Open";
  const customBtnText = document.getElementById("campaign-custom-button-text")?.value || "";
  const btnUrl = document.getElementById("campaign-button-url")?.value || "#";
  const btnLabel = presetBtn === "custom" ? customBtnText || "Open" : presetBtn;

  const previewTextEl = document.getElementById("preview-text");
  const previewBtnWrap = document.getElementById("preview-button-wrap");
  const previewMediaWrap = document.getElementById("preview-media-wrap");

  if (previewTextEl) previewTextEl.textContent = text;
  if (previewBtnWrap) {
    previewBtnWrap.innerHTML = `<a class="btn btn-primary btn-sm" href="${escapeHtml(btnUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(btnLabel)}</a>`;
  }
  if (previewMediaWrap) {
    if (uploadedMediaPayload?.dataUrl) {
      if (uploadedMediaPayload.mimeType?.startsWith("video/")) {
        previewMediaWrap.innerHTML = `<video src="${uploadedMediaPayload.dataUrl}" controls></video>`;
      } else {
        previewMediaWrap.innerHTML = `<img src="${uploadedMediaPayload.dataUrl}" alt="" />`;
      }
    } else {
      previewMediaWrap.innerHTML = "";
    }
  }
}

function collectWizardCampaignData(overrideStatus, apiService, ctxObj) {
  const uid = resolveAdvertiserId(apiService, ctxObj);
  const budget = Number(
    (document.getElementById("wizard-campaign-budget") || document.getElementById("campaign-budget"))?.value || 0
  );
  const presetBtn = document.getElementById("campaign-preset-button")?.value || "Open";
  const customBtn = document.getElementById("campaign-custom-button-text")?.value?.trim() || "";
  const buttonText = presetBtn === "custom" ? customBtn || "Open" : presetBtn;
  const buttonUrl = document.getElementById("campaign-button-url")?.value?.trim() || "";

  const scheduleMode = document.getElementById("campaign-schedule-mode")?.value || "now";
  const scheduleAt =
    scheduleMode === "scheduled"
      ? document.getElementById("campaign-schedule-at")?.value || null
      : null;

  const status = overrideStatus || (scheduleMode === "scheduled" ? "scheduled" : "active");

  return {
    advertiserTelegramId: uid,
    advertiserId: uid,
    userId: uid,
    title:
      (document.getElementById("wizard-campaign-title") || document.getElementById("campaign-title"))?.value?.trim() ||
      "",
    postText:
      (document.getElementById("wizard-campaign-text") || document.getElementById("campaign-text"))?.value?.trim() ||
      "",
    budget,
    budgetUsd: budget,
    mediaType: uploadedMediaPayload?.mimeType?.startsWith("video/")
      ? "video"
      : uploadedMediaPayload?.mimeType?.startsWith("image/")
      ? "photo"
      : "none",
    mediaBase64: uploadedMediaPayload?.dataUrl || "",
    mediaFileName: uploadedMediaPayload?.fileName || "",
    mediaMimeType: uploadedMediaPayload?.mimeType || "",
    targetPriceMin: document.getElementById("campaign-price-min")?.value || null,
    targetPriceMax: document.getElementById("campaign-price-max")?.value || null,
    targetLanguage:
      (document.getElementById("wizard-campaign-target-language") ||
        document.getElementById("campaign-target-language"))?.value || "ALL",
    targetCategory:
      (document.getElementById("wizard-campaign-target-category") ||
        document.getElementById("campaign-target-category"))?.value || "ALL",
    buttonText,
    buttonUrl,
    scheduleAt,
    selectedChannelIds: Array.from(selectedChannelIdsForCampaign),
    status
  };
}

function renderWizardCampaignsList() {
  const listEl = document.getElementById("campaigns-list");
  if (!listEl) return;

  if (!campaignsCache.length) {
    const emptyText = escapeHtml(safeTranslate("empty_campaigns", "—"));
    listEl.innerHTML = `<div class="card muted-label">${emptyText}</div>`;
    return;
  }

  listEl.innerHTML = campaignsCache
    .map((camp) => {
      const statusLabel =
        safeTranslate(`statusLabels.${camp.status}`) ||
        camp.statusUsd ||
        camp.status ||
        "Running";
      const canResume = camp.status === "paused" || camp.status === "draft";
      const canPause = camp.status === "active";

      return `
        <div class="list-item">
          <div class="item-top">
            <div>
              <strong>${escapeHtml(camp.title || "Campaign")}</strong>
              <div class="muted-label" style="font-size:0.8rem;">
                Views: <strong>${Number(camp.totalViews ?? camp.stats?.totalViews ?? 0)}</strong> |
                Spent: <strong>$${Number(camp.spentAmount ?? 0).toFixed(2)}</strong> /
                Budget: <strong>$${Number(camp.budget ?? camp.budgetUsd ?? camp.totalBudget ?? 0).toFixed(2)}</strong>
                ${camp.openTargeting ? " | 🌍" : ""}
              </div>
            </div>
            <div style="display:flex;gap:6px;align-items:center;">
              <span class="pill">${escapeHtml(statusLabel)}</span>
              ${
                canResume
                  ? `<button type="button" class="btn btn-success btn-sm btn-resume-campaign" data-id="${escapeHtml(camp.id)}">Resume</button>`
                  : ""
              }
              ${
                canPause
                  ? `<button type="button" class="btn btn-secondary btn-sm btn-pause-campaign" data-id="${escapeHtml(camp.id)}">Pause</button>`
                  : ""
              }
            </div>
          </div>
        </div>
      `;
    })
    .join("");
}

export async function loadAndRenderCampaigns(userId) {
  if (userId) activeUserId = String(userId);
  await helpersReady;
  if (typeof optionalApi.fetchCampaigns !== "function") return;
  const data = await optionalApi.fetchCampaigns(activeUserId || userId);
  campaignsCache = Array.isArray(data?.campaigns) ? data.campaigns : [];
  renderWizardCampaignsList();
}

export async function loadAndRenderMarketplace() {
  await helpersReady;
  if (typeof optionalApi.fetchVerifiedChannels !== "function") return;
  const data = await optionalApi.fetchVerifiedChannels();
  verifiedChannelsCache = Array.isArray(data?.channels) ? data.channels : [];
  const marketEl = document.getElementById("marketplace-channels-list");
  if (marketEl) {
    marketEl.dispatchEvent(new CustomEvent("telega:render-channels"));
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
    favoriteChannelIds = new Set(ctxObj.user.favoriteChannels);
  }

  let uploadedMedia = { mediaUrl: "", mediaType: "none" };

  const toggleBtn =
    document.querySelector('[data-action="toggle-create-campaign"]') ||
    document.getElementById("btn-open-create-campaign");
  const openMyCampaignsBtn = document.getElementById("btn-open-my-campaigns");
  const openVerifiedBtn = document.getElementById("btn-open-verified-channels");
  const openLogsBtn = document.getElementById("btn-open-publish-logs");

  const panel = document.getElementById("create-campaign-panel");
  const submitBtn =
    document.getElementById("submit-campaign-btn") ||
    document.getElementById("btn-launch-campaign");
  const saveDraftBtn = document.getElementById("btn-save-draft");

  const titleInput =
    document.getElementById("ad-title-input") ||
    document.getElementById("campaign-title");
  const contentInput =
    document.getElementById("ad-content-input") ||
    document.getElementById("campaign-text");
  const budgetInput =
    document.getElementById("ad-budget-input") ||
    document.getElementById("campaign-budget");

  const mediaInput = document.getElementById("campaign-media-file");
  const wizardMediaInput = document.getElementById("wizard-campaign-media-file");
  const btnPreset = document.getElementById("campaign-btn-preset");
  const btnCustom = document.getElementById("campaign-btn-custom");
  const btnUrl = document.getElementById("campaign-btn-url");
  const openTargetCheckbox = document.getElementById("campaign-open-targeting");
  const previewBox = document.getElementById("campaign-live-preview");

  const listContainer = document.getElementById("campaigns-list");
  const myCampaignsListEl = document.getElementById("my-campaigns-list");
  const verifiedListEl = document.getElementById("verified-channels-list");
  const marketplaceListEl = document.getElementById("marketplace-channels-list");

  const panelsGroupSelector = document.getElementById("section-promotion")
    ? "#section-promotion .collapsible-panel"
    : "#section-campaigns .collapsible-panel";

  function setCampaignPanel(panelId, forceState) {
    const target = document.getElementById(panelId);
    if (!target) return;
    if (typeof forceState === "boolean") {
      target.classList.toggle("hidden", !forceState);
    } else if (document.querySelector(panelsGroupSelector)) {
      showOnlyPanel(panelId, panelsGroupSelector);
    } else {
      target.classList.toggle("hidden");
    }
  }

  function getSelectedButtonLabel() {
    if (!btnPreset) return "Open";
    if (btnPreset.value === "custom") {
      return (btnCustom?.value || "").trim() || "Open";
    }
    return btnPreset.value;
  }

  function updateLivePreview() {
    if (previewBox) {
      const bodyText = contentInput?.value || "...";
      const btnLabel = getSelectedButtonLabel();
      const mediaNote =
        uploadedMedia.mediaType !== "none" ? `\n[مرفق: ${uploadedMedia.mediaType}]` : "";

      previewBox.textContent =
        `${bodyText}${mediaNote}\n\n` +
        `— — —\n` +
        `Powered by Telega.ads (رابط إحالة الناشر)\n` +
        `[ زر تفاعلي: ${btnLabel} ]`;
    }
    updateWizardLivePreview();
  }

  function collectCampaignForm(saveAsDraft = false) {
    const title = titleInput?.value?.trim() || "";
    const adText = contentInput?.value?.trim() || "";
    const budget = Number(budgetInput?.value || 0);
    const openTargeting = Boolean(openTargetCheckbox?.checked && budget > 1000);
    const minPrice = Number(document.getElementById("target-min-price")?.value || 1);
    const maxPrice = Number(document.getElementById("target-max-price")?.value || 3);
    const langVal = document.getElementById("target-language")?.value || "all";
    const catVal = document.getElementById("target-category")?.value || "all";
    const buttonText = getSelectedButtonLabel();
    const buttonUrl = btnUrl?.value?.trim() || "";
    const scheduleType = document.getElementById("campaign-schedule")?.value || "immediate";
    const advertiserId = resolveAdvertiserId(apiService, ctxObj);

    return {
      ...(advertiserId ? { advertiserId, userId: advertiserId } : {}),
      title,
      content: adText,
      adText,
      mediaUrl: uploadedMedia.mediaUrl,
      mediaType: uploadedMedia.mediaType,
      buttonText,
      buttonUrl,
      budget,
      budgetUsd: budget,
      scheduleType,
      saveAsDraft,
      targeting: {
        minPrice,
        maxPrice,
        languages: langVal && langVal !== "all" ? [langVal] : [],
        categories: catVal && catVal !== "all" ? [catVal] : [],
        openTargeting
      }
    };
  }

  function resetCampaignForm() {
    if (titleInput) titleInput.value = "";
    if (contentInput) contentInput.value = "";
    if (budgetInput) budgetInput.value = "";
    if (mediaInput) mediaInput.value = "";
    const statusEl = document.getElementById("campaign-media-status");
    if (statusEl) statusEl.textContent = "";
    uploadedMedia = { mediaUrl: "", mediaType: "none" };
    syncBudgetOpenTargeting();
    updateLivePreview();
  }

  function renderEmptyState() {
    if (!listContainer) return;
    const emptyText = escapeHtml(safeTranslate("empty_campaigns", "No campaigns"));
    listContainer.innerHTML = `<div class="glass-panel data-card"><span style="color:var(--text-muted)">${emptyText}</span></div>`;
  }

  async function loadCampaigns() {
    const uid = resolveAdvertiserId(apiService, ctxObj);
    if (uid) activeUserId = uid;

    if (uid) {
      await helpersReady;
      if (typeof optionalApi.fetchCampaigns === "function") {
        try {
          const wData = await optionalApi.fetchCampaigns(uid);
          if (Array.isArray(wData?.campaigns)) {
            campaignsCache = wData.campaigns;
            renderWizardCampaignsList();
            return;
          }
        } catch {
          // الانتقال إلى مسار getCampaigns القديم
        }
      }
    }

    if (!listContainer) return;

    if (!apiService || typeof apiService.getCampaigns !== "function") {
      renderEmptyState();
      return;
    }

    try {
      const res = await apiService.getCampaigns();
      const campaigns = Array.isArray(res?.campaigns) ? res.campaigns : [];

      if (campaigns.length === 0) {
        renderEmptyState();
        return;
      }

      listContainer.innerHTML = campaigns
        .map((cp) => {
          const rawBudget = cp?.budgetUsd ?? cp?.budget ?? cp?.totalBudget ?? 0;
          const numericBudget = Number(rawBudget);
          const displayBudget = Number.isFinite(numericBudget) ? numericBudget : 0;
          const safeTitle = escapeHtml(cp?.title ?? "");
          const safeStatus = escapeHtml(cp?.status || "Running");

          return `
          <div class="glass-panel data-card">
            <div>
              <strong>${safeTitle}</strong>
              <div style="font-size:0.8rem;color:var(--text-muted)">$${displayBudget} USDT</div>
            </div>
            <span style="color:var(--accent-primary);font-weight:700">${safeStatus}</span>
          </div>`;
        })
        .join("");
    } catch {
      renderEmptyState();
    }
  }

  async function renderMyCampaigns() {
    const userId = resolveAdvertiserId(apiService, ctxObj);
    if (!myCampaignsListEl || !userId || typeof apiService?.getMyCampaigns !== "function") return;

    try {
      const { campaigns } = await apiService.getMyCampaigns(userId);
      if (!campaigns || !campaigns.length) {
        myCampaignsListEl.innerHTML = '<div class="item-card"><p class="hint-text">لا توجد حملات بعد.</p></div>';
        return;
      }

      myCampaignsListEl.innerHTML = campaigns
        .map((c) => {
          const statusMap = {
            active: safeTranslate("statusActive", "Active"),
            paused: safeTranslate("statusPaused", "Paused"),
            scheduled: safeTranslate("statusScheduled", "Scheduled"),
            draft: safeTranslate("statusDraft", "Draft")
          };
          const statusLabel = escapeHtml(statusMap[c?.status] || c?.status || "");
          const safeStatusClass = escapeHtml(c?.status || "");
          const safeTitle = escapeHtml(c?.title || "");
          const safeId = escapeHtml(c?.id || "");
          const canResume = c?.status === "paused" || c?.status === "draft";

          return `
            <div class="item-card">
              <div class="item-header">
                <strong>${safeTitle}</strong>
                <span class="status-pill status-${safeStatusClass}">${statusLabel}</span>
              </div>
              <p class="hint-text">المشاهدات: ${Number(c?.stats?.totalViews || 0)} | القنوات المنشورة: ${Number(c?.stats?.channelsPublished || 0)}</p>
              <p class="hint-text">الميزانية المتبقية: $${Number(c?.remainingBudget || 0).toFixed(2)} / $${Number(c?.totalBudget || 0).toFixed(2)}</p>
              ${
                canResume
                  ? `
                    <div class="row-gap mt-8">
                      <input id="topup-${safeId}" type="number" min="0" step="1" placeholder="شحن ميزانية ($)" class="input-field" />
                      <button class="primary-btn btn-resume-campaign" data-id="${safeId}" type="button">استئناف (Resume)</button>
                    </div>
                  `
                  : ""
              }
            </div>
          `;
        })
        .join("");

      myCampaignsListEl.querySelectorAll(".btn-resume-campaign").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const id = btn.getAttribute("data-id") || "";
          const addBudget = Number(document.getElementById(`topup-${id}`)?.value || 0);
          if (typeof apiService?.resumeCampaign !== "function") return;
          try {
            await apiService.resumeCampaign(id, userId, addBudget);
            showToast("تم استئناف الحملة وإعادة النشر");
            await renderMyCampaigns();
          } catch (err) {
            showToast(err?.message || "تعذر استئناف الحملة");
          }
        });
      });
    } catch (err) {
      showToast(err?.message || "تعذر تحميل الحملات");
    }
  }

  function renderChannelCardsInto(targetEl, mode) {
    if (!targetEl) return;
    const lang = typeof getLang === "function" ? getLang() : "ar";
    const searchQuery = (
      document.getElementById("marketplace-search")?.value ||
      document.getElementById("search-verified-channels")?.value ||
      ""
    )
      .trim()
      .toLowerCase();

    const fallbackAvatar =
      'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="44" height="44"><rect width="44" height="44" fill="%23dbeafe"/></svg>';

    const filtered = verifiedChannelsCache.filter((ch) => {
      if (onlyFavorites && !favoriteChannelIds.has(ch?.id)) return false;
      if (!searchQuery) return true;
      return (
        (ch?.title || "").toLowerCase().includes(searchQuery) ||
        (ch?.username || "").toLowerCase().includes(searchQuery)
      );
    });

    if (!filtered.length) {
      targetEl.innerHTML =
        mode === "marketplace"
          ? `<div class="card muted-label">—</div>`
          : '<div class="item-card"><p class="hint-text">لا توجد قنوات مطابقة.</p></div>';
      return;
    }

    targetEl.innerHTML = filtered
      .map((ch) => {
        const rawId = String(ch?.id ?? "");
        const safeId = escapeHtml(rawId);
        const safeTitle = escapeHtml(ch?.title || ch?.username || "");
        const isFav = favoriteChannelIds.has(rawId);
        const isSelected = selectedChannelIdsForCampaign.has(rawId);
        const catObj = (window.__TELEGA_META__?.categories || []).find((x) => x.id === ch?.category);
        const catText = escapeHtml(catObj ? (lang === "ar" ? catObj.ar : catObj.en) : ch?.category || "");
        const avatar = escapeHtml(ch?.photoUrl || fallbackAvatar);
        const safeLang = escapeHtml(ch?.language || "");
        const subscribers = Number(ch?.subscribers || 0);
        const cpmPrice = Number(ch?.cpmPrice || 0);

        if (mode === "marketplace") {
          return `
            <div class="list-item">
              <div class="item-top">
                <div class="item-title-row">
                  ${ch?.photoUrl ? `<img class="channel-thumb" src="${avatar}" alt="" />` : ""}
                  <div>
                    <strong>${safeTitle}</strong>
                    <div class="muted-label" style="font-size:0.8rem;">
                      Subs: ${subscribers} | CPM: $${cpmPrice} | ${safeLang} | ${catText}
                    </div>
                  </div>
                </div>
                <div style="display:flex;gap:6px;">
                  <button type="button" class="btn btn-ghost btn-sm btn-fav-channel" data-id="${safeId}">
                    ${isFav ? "★" : "☆"}
                  </button>
                  <button type="button" class="btn ${isSelected ? "btn-success" : "btn-primary"} btn-sm btn-select-channel" data-id="${safeId}">
                    ${isSelected ? "✓" : "+"}
                  </button>
                </div>
              </div>
            </div>
          `;
        }

        return `
          <div class="item-card">
            <div class="item-header">
              <img src="${avatar}" alt="${safeTitle}" class="channel-avatar" />
              <div>
                <strong>${safeTitle}</strong>
                <p class="hint-text">${subscribers} مشترك | $${cpmPrice} / 1000 مشاهدة</p>
              </div>
            </div>
            <p class="hint-text">اللغة: ${safeLang} | التصنيف: ${catText}</p>
            <div class="row-gap mt-8">
              <button class="ghost-btn btn-fav-channel" data-id="${safeId}" type="button">
                ${isFav ? "⭐ في المفضلة" : "☆ للمفضلة"}
              </button>
              <button class="primary-btn btn-publish-here" data-id="${safeId}" type="button">
                نشر هنا
              </button>
            </div>
          </div>
        `;
      })
      .join("");
  }

  function renderAllChannelLists() {
    renderChannelCardsInto(verifiedListEl, "verified");
    renderChannelCardsInto(marketplaceListEl, "marketplace");
  }

  async function handleFavoriteToggle(channelId) {
    const uid = resolveAdvertiserId(apiService, ctxObj);
    if (!uid || !channelId) return;

    try {
      await helpersReady;
      const favFn = optionalApi.toggleFavoriteChannel || apiService?.toggleFavoriteChannel;
      if (typeof favFn === "function") {
        const res = await favFn(uid, channelId);
        const list = Array.isArray(res?.favoriteChannels) ? res.favoriteChannels : [];
        favoriteChannelIds = new Set(list);
        if (ctxObj?.user) {
          ctxObj.user.favoriteChannels = list;
        }
      } else if (favoriteChannelIds.has(channelId)) {
        favoriteChannelIds.delete(channelId);
      } else {
        favoriteChannelIds.add(channelId);
      }
      renderAllChannelLists();
    } catch (err) {
      showToast(err?.message || "تعذر تحديث المفضلة");
    }
  }

  async function fetchAndRenderVerifiedChannels() {
    const search =
      document.getElementById("search-verified-channels")?.value ||
      document.getElementById("marketplace-search")?.value ||
      "";
    try {
      await helpersReady;
      if (typeof optionalApi.fetchVerifiedChannels === "function") {
        const res = await optionalApi.fetchVerifiedChannels();
        verifiedChannelsCache = Array.isArray(res?.channels) ? res.channels : [];
      } else if (typeof apiService?.getVerifiedChannels === "function") {
        const res = await apiService.getVerifiedChannels({ search });
        verifiedChannelsCache = Array.isArray(res?.channels) ? res.channels : [];
      }
      renderAllChannelLists();
    } catch (err) {
      showToast(err?.message || "تعذر تحميل القنوات المعتمدة");
    }
  }

  async function renderPublishLogs() {
    const listEl = document.getElementById("publish-logs-list");
    if (!listEl || typeof apiService?.getPublishLogs !== "function") return;
    const userId = resolveAdvertiserId(apiService, ctxObj);
    try {
      const { logs } = await apiService.getPublishLogs(userId);
      if (!logs || !logs.length) {
        listEl.innerHTML = '<div class="item-card"><p class="hint-text">لا توجد عمليات نشر مسجلة.</p></div>';
        return;
      }

      listEl.innerHTML = logs
        .map(
          (l) => `
          <div class="item-card">
            <strong>مشاهدات محتسبة: ${Number(l?.countedViews || 0)}</strong>
            <p class="hint-text">المبلغ المسوى: $${Number(l?.settledAmount || 0).toFixed(2)}</p>
          </div>
        `
        )
        .join("");
    } catch (err) {
      showToast(err?.message || "تعذر تحميل سجل النشر");
    }
  }

  // ==================== Wizard Bindings ====================
  const btnToggleCampList = document.getElementById("btn-toggle-campaigns-list");
  if (btnToggleCampList && !btnToggleCampList.dataset.bound) {
    btnToggleCampList.dataset.bound = "true";
    btnToggleCampList.addEventListener("click", async () => {
      setCampaignPanel("campaigns-list-panel");
      const uid = resolveAdvertiserId(apiService, ctxObj);
      if (uid) await loadAndRenderCampaigns(uid);
    });
  }

  const btnOpenWizard = document.getElementById("btn-open-campaign-wizard");
  if (btnOpenWizard && !btnOpenWizard.dataset.bound) {
    btnOpenWizard.dataset.bound = "true";
    btnOpenWizard.addEventListener("click", () => {
      setCampaignPanel("campaign-wizard");
      setWizardStep(1);
      syncBudgetOpenTargeting();
    });
  }

  const btnCloseWizard = document.getElementById("btn-close-campaign-wizard");
  if (btnCloseWizard && !btnCloseWizard.dataset.bound) {
    btnCloseWizard.dataset.bound = "true";
    btnCloseWizard.addEventListener("click", () => {
      setCampaignPanel("campaign-wizard", false);
    });
  }

  const btnToggleMarket = document.getElementById("btn-toggle-marketplace");
  if (btnToggleMarket && !btnToggleMarket.dataset.bound) {
    btnToggleMarket.dataset.bound = "true";
    btnToggleMarket.addEventListener("click", async () => {
      setCampaignPanel("marketplace-panel");
      await fetchAndRenderVerifiedChannels();
    });
  }

  document.querySelectorAll(".step-chip").forEach((chip) => {
    if (chip.dataset.bound) return;
    chip.dataset.bound = "true";
    chip.addEventListener("click", () => setWizardStep(chip.dataset.step));
  });

  document.querySelectorAll(".next-step-btn").forEach((btn) => {
    if (btn.dataset.bound) return;
    btn.dataset.bound = "true";
    btn.addEventListener("click", () => setWizardStep(btn.dataset.next));
  });

  document.querySelectorAll(".prev-step-btn").forEach((btn) => {
    if (btn.dataset.bound) return;
    btn.dataset.bound = "true";
    btn.addEventListener("click", () => setWizardStep(btn.dataset.prev));
  });

  const wizardBudgetEl = document.getElementById("wizard-campaign-budget");
  if (wizardBudgetEl && !wizardBudgetEl.dataset.bound) {
    wizardBudgetEl.dataset.bound = "true";
    wizardBudgetEl.addEventListener("input", syncBudgetOpenTargeting);
  }

  const presetSelectEl = document.getElementById("campaign-preset-button");
  if (presetSelectEl && !presetSelectEl.dataset.bound) {
    presetSelectEl.dataset.bound = "true";
    presetSelectEl.addEventListener("change", (e) => {
      const isCustom = e.target.value === "custom";
      document.getElementById("custom-button-text-wrap")?.classList.toggle("hidden", !isCustom);
      btnCustom?.classList.toggle("hidden", !isCustom);
      updateLivePreview();
    });
  }

  const scheduleModeEl = document.getElementById("campaign-schedule-mode");
  if (scheduleModeEl && !scheduleModeEl.dataset.bound) {
    scheduleModeEl.dataset.bound = "true";
    scheduleModeEl.addEventListener("change", (e) => {
      const isSched = e.target.value === "scheduled";
      document.getElementById("schedule-datetime-wrap")?.classList.toggle("hidden", !isSched);
    });
  }

  if (wizardMediaInput && !wizardMediaInput.dataset.bound) {
    wizardMediaInput.dataset.bound = "true";
    wizardMediaInput.addEventListener("change", (e) => {
      const file = e.target.files?.[0];
      if (!file) {
        uploadedMediaPayload = null;
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        uploadedMediaPayload = {
          dataUrl: String(reader.result || ""),
          fileName: file.name,
          mimeType: file.type
        };
        updateWizardLivePreview();
      };
      reader.readAsDataURL(file);
    });
  }

  const btnWizardDraft = document.getElementById("btn-wizard-save-draft");
  if (btnWizardDraft && !btnWizardDraft.dataset.bound) {
    btnWizardDraft.dataset.bound = "true";
    btnWizardDraft.addEventListener("click", async () => {
      const uid = resolveAdvertiserId(apiService, ctxObj);
      if (!uid) return;
      try {
        const payload = collectWizardCampaignData("draft", apiService, ctxObj);
        await createCampaign(payload);
        document.getElementById("form-campaign")?.reset();
        uploadedMediaPayload = null;
        selectedChannelIdsForCampaign.clear();
        setCampaignPanel("campaign-wizard", false);
        await loadAndRenderCampaigns(uid);
        setCampaignPanel("campaigns-list-panel", true);
        showToast("تم حفظ الحملة كمسودة");
      } catch (err) {
        showToast(err?.message || "تعذر حفظ المسودة");
      }
    });
  }

  const wizardForm = document.getElementById("form-campaign");
  if (wizardForm && !wizardForm.dataset.bound) {
    wizardForm.dataset.bound = "true";
    wizardForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const uid = resolveAdvertiserId(apiService, ctxObj);
      if (!uid) return;
      try {
        const payload = collectWizardCampaignData(undefined, apiService, ctxObj);
        await createCampaign(payload);
        e.target.reset();
        uploadedMediaPayload = null;
        selectedChannelIdsForCampaign.clear();
        setCampaignPanel("campaign-wizard", false);
        await loadAndRenderCampaigns(uid);
        setCampaignPanel("campaigns-list-panel", true);
        showToast("تم إطلاق الحملة بنجاح");
      } catch (err) {
        showToast(err?.message || "تعذر إطلاق الحملة");
      }
    });
  }

  if (listContainer && !listContainer.dataset.campaignActionsBound) {
    listContainer.dataset.campaignActionsBound = "true";
    listContainer.addEventListener("click", async (e) => {
      const uid = resolveAdvertiserId(apiService, ctxObj);
      const resumeBtn = e.target.closest(".btn-resume-campaign");
      if (resumeBtn) {
        try {
          await helpersReady;
          if (typeof optionalApi.updateCampaign === "function") {
            await optionalApi.updateCampaign(resumeBtn.dataset.id, { status: "active" });
          }
          await loadAndRenderCampaigns(uid);
          showToast("تم استئناف الحملة");
        } catch (err) {
          showToast(err?.message || "تعذر استئناف الحملة");
        }
        return;
      }

      const pauseBtn = e.target.closest(".btn-pause-campaign");
      if (pauseBtn) {
        try {
          await helpersReady;
          if (typeof optionalApi.updateCampaign === "function") {
            await optionalApi.updateCampaign(pauseBtn.dataset.id, { status: "paused" });
          }
          await loadAndRenderCampaigns(uid);
          showToast("تم إيقاف الحملة مؤقتاً");
        } catch (err) {
          showToast(err?.message || "تعذر إيقاف الحملة مؤقتاً");
        }
      }
    });
  }

  if (marketplaceListEl && !marketplaceListEl.dataset.bound) {
    marketplaceListEl.dataset.bound = "true";
    marketplaceListEl.addEventListener("telega:render-channels", renderAllChannelLists);
    marketplaceListEl.addEventListener("click", async (e) => {
      const favBtn = e.target.closest(".btn-fav-channel");
      if (favBtn) {
        await handleFavoriteToggle(favBtn.dataset.id);
        return;
      }

      const selBtn = e.target.closest(".btn-select-channel");
      if (selBtn) {
        const chId = selBtn.dataset.id;
        if (selectedChannelIdsForCampaign.has(chId)) {
          selectedChannelIdsForCampaign.delete(chId);
        } else {
          selectedChannelIdsForCampaign.add(chId);
        }
        renderAllChannelLists();
      }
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
        const channelId = pubBtn.getAttribute("data-id") || "";
        const payload = collectCampaignForm(false);
        payload.targeting.specificChannelIds = [channelId];
        try {
          if (typeof apiService?.createCampaign === "function") {
            await apiService.createCampaign(payload);
          } else {
            await createCampaign(payload.userId, payload.title, payload.budgetUsd, payload);
          }
          showToast("تم إرسال الإعلان للنشر في القناة المحددة");
          await loadCampaigns();
        } catch (err) {
          showToast("يرجى تعبئة بيانات الحملة والميزانية أولاً: " + (err?.message || ""));
        }
      }
    });
  }

  // ==================== Classic Panel Bindings ====================
  if (btnPreset && !btnPreset.dataset.classicBound) {
    btnPreset.dataset.classicBound = "true";
    btnPreset.addEventListener("change", () => {
      btnCustom?.classList.toggle("hidden", btnPreset.value !== "custom");
      updateLivePreview();
    });
  }

  if (btnCustom && !btnCustom.dataset.bound) {
    btnCustom.dataset.bound = "true";
    btnCustom.addEventListener("input", updateLivePreview);
  }
  if (contentInput && !contentInput.dataset.bound) {
    contentInput.dataset.bound = "true";
    contentInput.addEventListener("input", updateLivePreview);
  }
  if (budgetInput && !budgetInput.dataset.bound) {
    budgetInput.dataset.bound = "true";
    budgetInput.addEventListener("input", syncBudgetOpenTargeting);
  }
  if (openTargetCheckbox && !openTargetCheckbox.dataset.bound) {
    openTargetCheckbox.dataset.bound = "true";
    openTargetCheckbox.addEventListener("change", syncBudgetOpenTargeting);
  }

  if (mediaInput && !mediaInput.dataset.bound) {
    mediaInput.dataset.bound = "true";
    mediaInput.addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (!file || typeof apiService?.uploadMedia !== "function") return;
      const statusEl = document.getElementById("campaign-media-status");
      try {
        if (statusEl) statusEl.textContent = "جاري رفع الملف...";
        const res = await apiService.uploadMedia(file);
        uploadedMedia = { mediaUrl: res?.mediaUrl || "", mediaType: res?.mediaType || "none" };
        if (statusEl) {
          statusEl.textContent = `تم إرفاق ${res?.mediaType === "video" ? "فيديو" : "صورة"}`;
        }
        updateLivePreview();
      } catch (err) {
        if (statusEl) statusEl.textContent = "";
        showToast(err?.message || "تعذر رفع الملف");
      }
    });
  }

  if (toggleBtn && !toggleBtn.dataset.campaignToggleBound) {
    toggleBtn.dataset.campaignToggleBound = "true";
    toggleBtn.addEventListener("click", () => {
      if (panel && document.querySelector(panelsGroupSelector)) {
        showOnlyPanel("create-campaign-panel", panelsGroupSelector);
      } else {
        panel?.classList.toggle("hidden");
      }
      syncBudgetOpenTargeting();
      updateLivePreview();
    });
  }

  if (submitBtn && !submitBtn.dataset.campaignSubmitBound) {
    submitBtn.dataset.campaignSubmitBound = "true";
    submitBtn.addEventListener("click", async () => {
      if (!titleInput || !contentInput || !budgetInput) return;

      const title = titleInput.value.trim();
      const content = contentInput.value.trim();
      const budget = parseFloat(budgetInput.value);
      if (!title || !content || Number.isNaN(budget) || budget <= 0) return;

      submitBtn.disabled = true;
      try {
        const payload = collectCampaignForm(false);

        if (apiService && typeof apiService.createCampaign === "function") {
          await apiService.createCampaign(payload);
        } else {
          await createCampaign(payload.userId, title, budget, payload);
        }

        resetCampaignForm();
        panel?.classList.add("hidden");
        showToast(btnPreset || mediaInput || openTargetCheckbox ? "تم إطلاق الحملة بنجاح" : "✓");
        await loadCampaigns();
      } catch (err) {
        showToast(err?.message || "Error");
      } finally {
        submitBtn.disabled = false;
      }
    });
  }

  if (saveDraftBtn && !saveDraftBtn.dataset.campaignDraftBound) {
    saveDraftBtn.dataset.campaignDraftBound = "true";
    saveDraftBtn.addEventListener("click", async () => {
      try {
        const payload = collectCampaignForm(true);
        if (apiService && typeof apiService.createCampaign === "function") {
          await apiService.createCampaign(payload);
        } else {
          await createCampaign(payload.userId, payload.title, payload.budgetUsd, payload);
        }
        showToast("تم حفظ الحملة كمسودة");
        await loadCampaigns();
      } catch (err) {
        showToast(err?.message || "تعذر حفظ المسودة");
      }
    });
  }

  if (openMyCampaignsBtn && !openMyCampaignsBtn.dataset.bound) {
    openMyCampaignsBtn.dataset.bound = "true";
    openMyCampaignsBtn.addEventListener("click", async () => {
      showOnlyPanel("my-campaigns-panel", panelsGroupSelector);
      await renderMyCampaigns();
    });
  }

  if (openVerifiedBtn && !openVerifiedBtn.dataset.bound) {
    openVerifiedBtn.dataset.bound = "true";
    openVerifiedBtn.addEventListener("click", async () => {
      showOnlyPanel("verified-channels-panel", panelsGroupSelector);
      await fetchAndRenderVerifiedChannels();
    });
  }

  if (openLogsBtn && !openLogsBtn.dataset.bound) {
    openLogsBtn.dataset.bound = "true";
    openLogsBtn.addEventListener("click", async () => {
      showOnlyPanel("publish-logs-panel", panelsGroupSelector);
      await renderPublishLogs();
    });
  }

  const marketSearchEl = document.getElementById("marketplace-search");
  if (marketSearchEl && !marketSearchEl.dataset.bound) {
    marketSearchEl.dataset.bound = "true";
    marketSearchEl.addEventListener("input", renderAllChannelLists);
  }

  const verifiedSearchEl = document.getElementById("search-verified-channels");
  if (verifiedSearchEl && !verifiedSearchEl.dataset.bound) {
    verifiedSearchEl.dataset.bound = "true";
    verifiedSearchEl.addEventListener("input", fetchAndRenderVerifiedChannels);
  }

  const btnFilterFavMarket = document.getElementById("btn-filter-favorites");
  if (btnFilterFavMarket && !btnFilterFavMarket.dataset.bound) {
    btnFilterFavMarket.dataset.bound = "true";
    btnFilterFavMarket.addEventListener("click", (e) => {
      onlyFavorites = !onlyFavorites;
      e.target.classList.toggle("btn-primary", onlyFavorites);
      renderAllChannelLists();
    });
  }

  const btnFilterAll = document.getElementById("btn-filter-all-channels");
  if (btnFilterAll && !btnFilterAll.dataset.bound) {
    btnFilterAll.dataset.bound = "true";
    btnFilterAll.addEventListener("click", (e) => {
      onlyFavorites = false;
      e.target.classList.add("active");
      document.getElementById("btn-filter-fav-channels")?.classList.remove("active");
      renderAllChannelLists();
    });
  }

  const btnFilterFav = document.getElementById("btn-filter-fav-channels");
  if (btnFilterFav && !btnFilterFav.dataset.bound) {
    btnFilterFav.dataset.bound = "true";
    btnFilterFav.addEventListener("click", (e) => {
      onlyFavorites = true;
      e.target.classList.add("active");
      document.getElementById("btn-filter-all-channels")?.classList.remove("active");
      renderAllChannelLists();
    });
  }

  syncBudgetOpenTargeting();
  updateLivePreview();

  return {
    loadCampaigns,
    createCampaign,
    settleCampaignBudget
  };
}
