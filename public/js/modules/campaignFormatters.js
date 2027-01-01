// public/js/modules/campaignFormatters.js
import { t, getLang } from "/js/language/i18n.js";

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function safeTranslate(key, fallback = "", params = null) {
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

export function isSafeMediaUrl(rawUrl) {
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

export function inferMediaTypeFromCampaign(c) {
  const explicit = String(c?.mediaType || "").trim().toLowerCase();
  if (explicit === "video" || explicit === "photo") return explicit;
  const url = String(c?.mediaUrl || "").trim();
  if (!url) return "none";
  if (/\.(mp4|mov|webm|mkv)(\?|$)/i.test(url) || url.startsWith("data:video/")) {
    return "video";
  }
  return "photo";
}

export function renderCampaignMediaHtml(mediaType, mediaSrc, titleText = "") {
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
          style="display:block;width:100%;max-height:220px;border-radius:10px;object-fit:cover;background:#000;"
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
        style="display:block;width:100%;max-height:220px;border-radius:10px;object-fit:cover;"
        onerror="this.style.display='none';"
      />
    </div>
  `;
}

export function getValidChannelPhotoUrl(ch) {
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

export function getChannelAvatarInitial(ch) {
  const rawTitle = String(ch?.title || ch?.username || "").trim();
  const cleanTitle = rawTitle.replace(/^@/, "");
  if (cleanTitle) {
    return Array.from(cleanTitle)[0].toUpperCase();
  }
  return "📢";
}

export function renderChannelAvatarHtml(ch, titleText) {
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

export function getCampaignTotalViews(c) {
  const v = c?.stats?.totalViews ?? c?.totalViews ?? 0;
  return Number.isFinite(Number(v)) ? Number(v) : 0;
}

export function getCampaignRemainingUsd(c) {
  const v = c?.remainingBudgetUsd ?? c?.remainingBudget ?? 0;
  return Number.isFinite(Number(v)) ? Number(v) : 0;
}

export function getCampaignSpentUsd(c) {
  if (c?.spentUsd !== undefined && c?.spentUsd !== null && Number.isFinite(Number(c.spentUsd))) {
    return Number(c.spentUsd);
  }
  const total = Number(c?.budgetUsd ?? c?.totalBudget ?? c?.budget ?? 0);
  const rem = getCampaignRemainingUsd(c);
  return Math.max(0, Number((total - rem).toFixed(4)));
}

export function getCampaignChannelsPublished(c) {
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

export function isQuickAdCampaign(c) {
  const fmt = String(c?.adFormat ?? c?.ad_format ?? c?.campaignType ?? c?.campaign_type ?? "")
    .trim()
    .toLowerCase();
  return fmt === "quick_ad";
}

export function resolveBudgetRewardSummary(c, totalBudget, spentBudget, remainingBudget) {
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

export function renderCampaignBudgetRewardBadgeHtml(c, totalBudget, spentBudget, remainingBudget) {
  const info = resolveBudgetRewardSummary(c, totalBudget, spentBudget, remainingBudget);
  const rewardLabel = safeTranslate("expectedBudgetRewardLabel", "Reward");
  const pctText = `${info.completionPct.toFixed(1)}%`;

  return `
    <div class="tg-camp-progress-wrap" style="margin-top:10px;">
      <div class="tg-camp-progress-head" style="display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:0.78rem;margin-bottom:5px;">
        <span style="opacity:0.85;">${escapeHtml(rewardLabel)} ${escapeHtml(String(info.rewardPercentage))}% · $${info.rewardAmountUsd.toFixed(2)}</span>
        <span style="font-weight:600;direction:ltr;unicode-bidi:isolate;">${escapeHtml(pctText)}</span>
      </div>
      <div class="tg-camp-progress-track" style="height:6px;border-radius:999px;background:rgba(148,163,184,0.22);overflow:hidden;">
        <div class="tg-camp-progress-fill" style="height:100%;width:${escapeHtml(String(info.completionPct))}%;border-radius:999px;background:var(--primary,#0284c7);transition:width 0.25s ease;"></div>
      </div>
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:6px;">
        <span class="status-pill ${escapeHtml(info.rewardBadgeClass)}" style="font-size:0.72rem;">
          ${escapeHtml(info.rewardStatusLabel)}
        </span>
        ${
          info.budgetCompleted
            ? `<span style="font-size:0.74rem;opacity:0.8;">100%</span>`
            : ""
        }
      </div>
    </div>
  `;
}

export function hasCampaignMetricsChanged(prevList = [], nextList = []) {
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

export function mergeCampaignsWithLiveStats(currentCampaigns = [], liveStatsPayload = {}) {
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

export function extractBalanceFromPayload(payload = {}) {
  const wallet = payload?.wallet && typeof payload.wallet === "object" ? payload.wallet : null;

  const unifiedCandidate = wallet?.unifiedBalance ?? payload?.unifiedBalance;
  if (
    unifiedCandidate !== undefined &&
    unifiedCandidate !== null &&
    Number.isFinite(Number(unifiedCandidate))
  ) {
    return Number(unifiedCandidate);
  }

  const rawBalance = wallet?.balanceUsd ?? payload?.balanceUsd;
  const rawEarnings = wallet?.availableEarningsUsd ?? payload?.availableEarningsUsd;
  const hasBalance =
    rawBalance !== undefined && rawBalance !== null && Number.isFinite(Number(rawBalance));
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

export function buildFilterSelectOptions(items, defaultLabel, preferCodeField) {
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

export function formatDispatchToastMessage(baseMessage, responseData, isDraft = false) {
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
