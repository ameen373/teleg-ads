function getDefaultInitData() {
  try {
    return window?.Telegram?.WebApp?.initData || "";
  } catch {
    return "";
  }
}

function getSavedUserId() {
  try {
    return localStorage.getItem("telega_ads_uid")?.trim() || "";
  } catch {
    return "";
  }
}

function saveUserId(userId) {
  try {
    if (userId) {
      localStorage.setItem("telega_ads_uid", String(userId).trim());
    }
  } catch {
    // تجاهل أخطاء التخزين في حال عدم توفر localStorage
  }
}

function normalizeUserId(value, fallback = "") {
  return String(value || fallback || "").trim();
}

function buildUserIdHeader(userId) {
  return userId ? { "x-user-id": String(userId) } : {};
}

function buildQueryString(paramsObj = {}) {
  const params = new URLSearchParams();
  Object.entries(paramsObj).forEach(([key, val]) => {
    if (val !== undefined && val !== null && String(val).trim() !== "") {
      params.set(key, String(val).trim());
    }
  });
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

function stripChannelDefaultInjections(channelObj) {
  if (!channelObj || typeof channelObj !== "object") return channelObj;
  const cleaned = { ...channelObj };
  if (cleaned.hasExplicitSetup !== true && cleaned.status === "awaiting_setup") {
    if (!cleaned.cpmPriceSet) cleaned.cpmPrice = null;
    if (!cleaned.languageSet) cleaned.language = "";
    if (!cleaned.categorySet) cleaned.category = "";
  }
  return cleaned;
}

function sanitizeChannelResponseData(data) {
  if (!data || typeof data !== "object") return data;
  const next = { ...data };
  if (Array.isArray(next.channels)) {
    next.channels = next.channels.map(stripChannelDefaultInjections);
  }
  if (next.channel && typeof next.channel === "object") {
    next.channel = stripChannelDefaultInjections(next.channel);
  }
  return next;
}

async function executeHttpRequest(url, options = {}, fallbackPrefix = "Request failed") {
  try {
    const isFormData = options.body instanceof FormData;
    const headers = {
      ...(isFormData ? {} : { "Content-Type": "application/json" }),
      ...(options.headers || {})
    };

    Object.keys(headers).forEach((key) => {
      if (headers[key] === undefined || headers[key] === null || headers[key] === "") {
        delete headers[key];
      }
    });

    const response = await fetch(url, {
      ...options,
      headers
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data?.error || data?.message || `${fallbackPrefix} (${response.status})`);
    }
    return data;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error || fallbackPrefix);
    throw error instanceof Error ? error : new Error(message);
  }
}

export async function requestApi(path, options = {}) {
  const rawPath = String(path || "");
  const normalizedPath = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  const liveInitData = getDefaultInitData();
  const initData = options.initData || liveInitData;

  const mergedOptions = {
    ...options,
    headers: {
      ...(initData ? { "X-Telegram-Init-Data": initData } : {}),
      ...(options.headers || {})
    }
  };

  return executeHttpRequest(`/api${normalizedPath}`, mergedOptions, "Request failed");
}

export class ApiService {
  constructor(initData = "", options = {}) {
    this.initData = initData || getDefaultInitData() || "";
    this.baseUrl = String(options.baseUrl || "/api").replace(/\/+$/, "");
    this.defaultUserId = options.userId ? String(options.userId) : "";
    this.defaultAdminKey = options.adminKey ? String(options.adminKey) : "";
  }

  get userId() {
    return this.defaultUserId;
  }

  set userId(value) {
    this.defaultUserId = value ? String(value) : "";
    if (this.defaultUserId) {
      saveUserId(this.defaultUserId);
    }
  }

  get adminKey() {
    return this.defaultAdminKey;
  }

  set adminKey(value) {
    this.defaultAdminKey = value ? String(value) : "";
  }

  setUserId(userId) {
    this.userId = userId;
  }

  setAdminKey(adminKey) {
    this.adminKey = adminKey;
  }

  resolveInitData(explicitInitData = "") {
    return explicitInitData || getDefaultInitData() || this.initData || "";
  }

  resolveUserId(explicitUserId = "") {
    return normalizeUserId(explicitUserId, this.defaultUserId);
  }

  async request(endpoint, options = {}) {
    const rawEndpoint = String(endpoint || "");
    const normalizedEndpoint = rawEndpoint.startsWith("/") ? rawEndpoint : `/${rawEndpoint}`;
    const fullUrl = `${this.baseUrl}${normalizedEndpoint}`;
    const effectiveInitData = this.resolveInitData(options.initData);

    try {
      const mergedOptions = {
        ...options,
        headers: {
          ...(effectiveInitData ? { "X-Telegram-Init-Data": effectiveInitData } : {}),
          ...buildUserIdHeader(this.defaultUserId),
          ...(options.headers || {})
        }
      };

      return await executeHttpRequest(fullUrl, mergedOptions, "HTTP");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error || "Request failed");
      console.error(`[API Error ${normalizedEndpoint}]:`, message);
      throw error instanceof Error ? error : new Error(message);
    }
  }

  // ==================== Meta & Auth & Notifications ====================

  getMeta() {
    return this.request("/meta");
  }

  syncUser(userPayload = {}) {
    return this.request("/auth/sync", {
      method: "POST",
      body: JSON.stringify(userPayload)
    });
  }

  async initUser(userIdOrTelegramUser, extra = {}) {
    const isTgObject = Boolean(userIdOrTelegramUser && typeof userIdOrTelegramUser === "object");
    const resolvedUserId = this.resolveUserId(
      isTgObject ? userIdOrTelegramUser?.id : userIdOrTelegramUser
    );

    if (resolvedUserId) saveUserId(resolvedUserId);

    const payload = isTgObject
      ? {
          name:
            [userIdOrTelegramUser.first_name, userIdOrTelegramUser.last_name]
              .filter(Boolean)
              .join(" ")
              .trim() || userIdOrTelegramUser.username,
          referredBy: typeof extra === "string" ? extra : extra?.referredBy,
          lang: typeof extra === "object" ? extra?.lang : undefined
        }
      : {
          ...extra,
          ...(resolvedUserId ? { userId: resolvedUserId } : {})
        };

    return this.request("/users/init", {
      method: "POST",
      headers: buildUserIdHeader(resolvedUserId),
      body: JSON.stringify(payload)
    });
  }

  toggleFavoriteChannel(userId, channelId) {
    const resolvedUserId = this.resolveUserId(userId);
    return this.request("/user/favorites", {
      method: "POST",
      headers: buildUserIdHeader(resolvedUserId),
      body: JSON.stringify({ userId: resolvedUserId || userId, channelId })
    });
  }

  getNotifications(userId = "") {
    const resolvedUserId = this.resolveUserId(userId);
    const qs = buildQueryString({ userId: resolvedUserId });
    return this.request(`/notifications${qs}`, {
      headers: buildUserIdHeader(resolvedUserId)
    });
  }

  markNotificationsRead() {
    return this.request("/notifications/read", {
      method: "POST"
    });
  }

  sendSupportTicket(message) {
    return this.request("/support", {
      method: "POST",
      body: JSON.stringify({ message })
    });
  }

  // ==================== Channels (3-Step Discovery & Onboarding) ====================

  async getChannels() {
    const res = await this.request("/channels");
    return sanitizeChannelResponseData(res);
  }

  async addChannel(usernameOrPayload) {
    const body =
      usernameOrPayload && typeof usernameOrPayload === "object"
        ? { ...usernameOrPayload }
        : { username: usernameOrPayload };
    const res = await this.request("/channels", {
      method: "POST",
      body: JSON.stringify(body)
    });
    return sanitizeChannelResponseData(res);
  }

  async getMyChannels(ownerId = "") {
    const resolvedOwnerId = this.resolveUserId(ownerId);
    const qs = buildQueryString({ ownerId: resolvedOwnerId });
    const res = await this.request(`/channels${qs}`, {
      headers: buildUserIdHeader(resolvedOwnerId)
    });
    return sanitizeChannelResponseData(res);
  }

  async checkChannelDiscovery(userId = "", channelHint = "") {
    const resolvedUserId = this.resolveUserId(userId);
    const cleanTarget = String(channelHint || "").trim();
    const qs = buildQueryString({
      userId: resolvedUserId,
      channel: cleanTarget,
      channelId: cleanTarget
    });

    const res = await this.request(`/channels/detected${qs}`, {
      headers: buildUserIdHeader(resolvedUserId),
      ...(cleanTarget ? { "x-target-channel": cleanTarget } : {})
    });
    return sanitizeChannelResponseData(res);
  }

  async getDetectedChannels(userId = "", channelHint = "") {
    const resolvedUserId = this.resolveUserId(userId);
    const cleanTarget = String(channelHint || "").trim();
    const qs = buildQueryString({
      userId: resolvedUserId,
      ...(cleanTarget ? { channel: cleanTarget, channelId: cleanTarget } : {})
    });
    const res = await this.request(`/channels/detected${qs}`, {
      headers: buildUserIdHeader(resolvedUserId),
      ...(cleanTarget ? { "x-target-channel": cleanTarget } : {})
    });
    return sanitizeChannelResponseData(res);
  }

  async configureChannel(payload = {}) {
    const resolvedUserId = this.resolveUserId(payload?.ownerId || payload?.userId);
    const targetChannelId = String(payload?.channelId || payload?.chatId || "").trim();
    const res = await this.request("/channels/configure", {
      method: "POST",
      headers: buildUserIdHeader(resolvedUserId),
      body: JSON.stringify({
        ...payload,
        channelId: targetChannelId,
        ...(resolvedUserId ? { ownerId: resolvedUserId, userId: resolvedUserId } : {})
      })
    });
    return sanitizeChannelResponseData(res);
  }

  advanceChannelStep(payload = {}) {
    return this.configureChannel(payload);
  }

  confirmChannelRegistration(payload = {}) {
    return this.configureChannel(payload);
  }

  async updateChannel(channelId, payload = {}) {
    const cleanChannelId = String(channelId ?? "").trim();
    const res = await this.request(`/channels/${encodeURIComponent(cleanChannelId)}`, {
      method: "PATCH",
      body: JSON.stringify({
        ...payload,
        channelId: cleanChannelId
      })
    });
    return sanitizeChannelResponseData(res);
  }

  async getVerifiedChannels(params = {}) {
    const qs = buildQueryString(params);
    const res = await this.request(`/channels/verified${qs}`);
    return sanitizeChannelResponseData(res);
  }

  // ==================== Campaigns & Media ====================

  uploadMedia(file) {
    const fd = new FormData();
    fd.append("media", file);
    return this.request("/media/upload", {
      method: "POST",
      body: fd
    });
  }

  getCampaigns() {
    return this.request("/campaigns");
  }

  createCampaign(payload = {}) {
    return this.request("/campaigns", {
      method: "POST",
      body: JSON.stringify(payload)
    });
  }

  updateCampaign(campaignId, payload = {}) {
    return this.request(`/campaigns/${encodeURIComponent(String(campaignId ?? ""))}`, {
      method: "PATCH",
      body: JSON.stringify(payload)
    });
  }

  getMyCampaigns(advertiserId = "") {
    const resolvedId = this.resolveUserId(advertiserId);
    const qs = buildQueryString({ advertiserId: resolvedId });
    return this.request(`/campaigns${qs}`, {
      headers: buildUserIdHeader(resolvedId)
    });
  }

  resumeCampaign(campaignId, advertiserId = "", addBudget = 0) {
    const resolvedId = this.resolveUserId(advertiserId);
    return this.request(`/campaigns/${encodeURIComponent(String(campaignId ?? ""))}/resume`, {
      method: "POST",
      body: JSON.stringify({ advertiserId: resolvedId || advertiserId, addBudget })
    });
  }

  settleCampaign(campaignId, spentUsd) {
    const body = spentUsd !== undefined ? { spentUsd } : {};
    return this.request(`/campaigns/${encodeURIComponent(String(campaignId ?? ""))}/settle`, {
      method: "POST",
      body: JSON.stringify(body)
    });
  }

  getPublishLogs(userId = "") {
    const resolvedUserId = this.resolveUserId(userId);
    const qs = buildQueryString({ userId: resolvedUserId });
    return this.request(`/logs/publications${qs}`);
  }

  // ==================== Wallet & Referrals ====================

  fetchWalletOverview(userId, referredBy = "") {
    const resolvedUserId = this.resolveUserId(userId);
    const qs = buildQueryString({ userId: resolvedUserId, ref: referredBy });

    return this.request(`/wallet/overview${qs}`, {
      headers: buildUserIdHeader(resolvedUserId)
    });
  }

  async getDepositHistory(userId = "") {
    const overview = await this.fetchWalletOverview(userId);
    return Array.isArray(overview?.deposits) ? overview.deposits : [];
  }

  async getWithdrawalHistory(userId = "") {
    const overview = await this.fetchWalletOverview(userId);
    return Array.isArray(overview?.withdrawals) ? overview.withdrawals : [];
  }

  updateTrc20Address(userId, trc20WalletAddress) {
    const resolvedUserId = this.resolveUserId(userId);
    return this.request("/wallet/trc20-address", {
      method: "PUT",
      headers: buildUserIdHeader(resolvedUserId),
      body: JSON.stringify({
        ...(resolvedUserId ? { userId: resolvedUserId } : {}),
        trc20WalletAddress
      })
    });
  }

  createDepositRequest(userId, amountUsd, txid) {
    const resolvedUserId = this.resolveUserId(userId);
    return this.request("/wallet/deposits", {
      method: "POST",
      headers: buildUserIdHeader(resolvedUserId),
      body: JSON.stringify({
        ...(resolvedUserId ? { userId: resolvedUserId } : {}),
        amountUsd,
        txid
      })
    });
  }

  createWithdrawalRequest(userId, amountUsd, trc20WalletAddress) {
    const resolvedUserId = this.resolveUserId(userId);
    return this.request("/wallet/withdrawals", {
      method: "POST",
      headers: buildUserIdHeader(resolvedUserId),
      body: JSON.stringify({
        ...(resolvedUserId ? { userId: resolvedUserId } : {}),
        amountUsd,
        trc20WalletAddress
      })
    });
  }

  fetchReferrals(userId) {
    const resolvedUserId = this.resolveUserId(userId);
    const qs = buildQueryString({ userId: resolvedUserId });

    return this.request(`/referrals${qs}`, {
      headers: buildUserIdHeader(resolvedUserId)
    });
  }

  // ==================== Admin ====================

  getAdminStats() {
    return this.request("/admin/stats");
  }

  sendAdminBroadcast(message) {
    return this.request("/admin/broadcast", {
      method: "POST",
      body: JSON.stringify({ message })
    });
  }

  fetchAdminOverview(adminKey) {
    const resolvedAdminKey = String(adminKey || this.defaultAdminKey || "").trim();
    return this.request("/admin/overview", {
      headers: resolvedAdminKey ? { "x-admin-key": resolvedAdminKey } : {}
    });
  }

  reviewDeposit(adminKey, depositId, decision, adminNote = "") {
    const resolvedAdminKey = String(adminKey || this.defaultAdminKey || "").trim();
    const safeId = encodeURIComponent(String(depositId ?? ""));
    return this.request(`/admin/deposits/${safeId}/review`, {
      method: "POST",
      headers: resolvedAdminKey ? { "x-admin-key": resolvedAdminKey } : {},
      body: JSON.stringify({ decision, adminNote })
    });
  }

  updateWithdrawalStep(adminKey, withdrawalId, payload = {}) {
    const resolvedAdminKey = String(adminKey || this.defaultAdminKey || "").trim();
    const safeId = encodeURIComponent(String(withdrawalId ?? ""));
    return this.request(`/admin/withdrawals/${safeId}/step`, {
      method: "POST",
      headers: resolvedAdminKey ? { "x-admin-key": resolvedAdminKey } : {},
      body: JSON.stringify(payload)
    });
  }

  getPendingAdminChannels(adminId = "") {
    const resolvedAdminId = this.resolveUserId(adminId);
    const qs = buildQueryString({ adminId: resolvedAdminId });
    return this.request(`/admin/channels/pending${qs}`);
  }

  decideChannel(channelId, adminId = "", decision = "") {
    const resolvedAdminId = this.resolveUserId(adminId);
    return this.request(`/admin/channels/${encodeURIComponent(String(channelId ?? ""))}/decision`, {
      method: "POST",
      body: JSON.stringify({ adminId: resolvedAdminId || adminId, decision })
    });
  }

  getAdminHealth(adminId = "") {
    const resolvedAdminId = this.resolveUserId(adminId);
    const qs = buildQueryString({ adminId: resolvedAdminId });
    return this.request(`/admin/health${qs}`);
  }

  createBackup(adminId = "") {
    const resolvedAdminId = this.resolveUserId(adminId);
    return this.request("/admin/backup", {
      method: "POST",
      body: JSON.stringify({ adminId: resolvedAdminId || adminId })
    });
  }
}

function getSharedApiClient(userId = "") {
  return new ApiService(getDefaultInitData(), {
    userId: userId || getSavedUserId()
  });
}

export const api = {
  getMeta: () => getSharedApiClient().getMeta(),
  initUser: (telegramUser, startParam) => getSharedApiClient().initUser(telegramUser, startParam),
  getMyChannels: (ownerId) => getSharedApiClient(ownerId).getMyChannels(ownerId),
  checkChannelDiscovery: (userId, channelHint) =>
    getSharedApiClient(userId).checkChannelDiscovery(userId, channelHint),
  getDetectedChannels: (userId, channelHint) =>
    getSharedApiClient(userId).getDetectedChannels(userId, channelHint),
  configureChannel: (payload) => getSharedApiClient(payload?.ownerId).configureChannel(payload),
  advanceChannelStep: (payload) => getSharedApiClient(payload?.ownerId).advanceChannelStep(payload),
  confirmChannelRegistration: (payload) =>
    getSharedApiClient(payload?.ownerId).confirmChannelRegistration(payload),
  getVerifiedChannels: (params = {}) => getSharedApiClient().getVerifiedChannels(params),
  toggleFavoriteChannel: (userId, channelId) =>
    getSharedApiClient(userId).toggleFavoriteChannel(userId, channelId),
  uploadMedia: (file) => getSharedApiClient().uploadMedia(file),
  createCampaign: (payload) =>
    getSharedApiClient(payload?.userId || payload?.advertiserId).createCampaign(payload),
  updateCampaign: (campaignId, payload) =>
    getSharedApiClient().updateCampaign(campaignId, payload),
  getMyCampaigns: (advertiserId) =>
    getSharedApiClient(advertiserId).getMyCampaigns(advertiserId),
  resumeCampaign: (campaignId, advertiserId, addBudget = 0) =>
    getSharedApiClient(advertiserId).resumeCampaign(campaignId, advertiserId, addBudget),
  settleCampaign: (campaignId, spentUsd) =>
    getSharedApiClient().settleCampaign(campaignId, spentUsd),
  getPublishLogs: (userId = "") => getSharedApiClient(userId).getPublishLogs(userId),
  getNotifications: (userId = "") => getSharedApiClient(userId).getNotifications(userId),
  getDepositHistory: (userId = "") => getSharedApiClient(userId).getDepositHistory(userId),
  getWithdrawalHistory: (userId = "") => getSharedApiClient(userId).getWithdrawalHistory(userId),
  getPendingAdminChannels: (adminId = "") =>
    getSharedApiClient(adminId).getPendingAdminChannels(adminId),
  decideChannel: (channelId, adminId = "", decision = "") =>
    getSharedApiClient(adminId).decideChannel(channelId, adminId, decision),
  getAdminHealth: (adminId = "") => getSharedApiClient(adminId).getAdminHealth(adminId),
  createBackup: (adminId = "") => getSharedApiClient(adminId).createBackup(adminId)
};

// ==================== Named Helper Exports ====================

export function fetchMeta() {
  return requestApi("/meta");
}

export function syncUser(payload) {
  return requestApi("/auth/sync", {
    method: "POST",
    body: JSON.stringify(payload)
  });
}

export function initUser(userId, extra = {}) {
  return getSharedApiClient(userId).initUser(userId, extra);
}

export function fetchNotifications(telegramId) {
  return getSharedApiClient(telegramId).getNotifications(telegramId);
}

export function fetchMyChannels(ownerTelegramId) {
  return getSharedApiClient(ownerTelegramId).getMyChannels(ownerTelegramId);
}

export function fetchVerifiedChannels() {
  return requestApi("/channels/verified");
}

export function checkChannelDiscovery(userId, channelHint = "") {
  return getSharedApiClient(userId).checkChannelDiscovery(userId, channelHint);
}

export function getDetectedChannels(userId, channelHint = "") {
  return getSharedApiClient(userId).getDetectedChannels(userId, channelHint);
}

export function advanceChannelStep(payload) {
  return getSharedApiClient(payload?.ownerId || payload?.userId).advanceChannelStep(payload);
}

export function confirmChannelRegistration(payload) {
  return getSharedApiClient(payload?.ownerId || payload?.userId).confirmChannelRegistration(payload);
}

export function createOrLinkChannel(payload) {
  const ownerId = payload?.ownerTelegramId || payload?.ownerId;
  return requestApi("/channels", {
    method: "POST",
    body: JSON.stringify(payload),
    headers: buildUserIdHeader(ownerId)
  });
}

export function updateChannelSettings(channelId, payload) {
  const ownerId = payload?.ownerTelegramId || payload?.ownerId;
  return requestApi(`/channels/${encodeURIComponent(channelId)}`, {
    method: "PATCH",
    body: JSON.stringify({
      ...payload,
      channelId: String(channelId ?? "").trim()
    }),
    headers: buildUserIdHeader(ownerId)
  });
}

export function toggleFavoriteChannel(userIdOrTelegramId, channelId) {
  const resolvedUserId = normalizeUserId(userIdOrTelegramId, getSavedUserId());
  return requestApi("/user/favorites", {
    method: "POST",
    headers: buildUserIdHeader(resolvedUserId),
    body: JSON.stringify({ channelId, userId: resolvedUserId })
  });
}

export function fetchCampaigns(advertiserTelegramId) {
  return getSharedApiClient(advertiserTelegramId).getMyCampaigns(advertiserTelegramId);
}

export function createCampaign(payload) {
  const uid = payload?.advertiserTelegramId || payload?.userId || payload?.advertiserId;
  return requestApi("/campaigns", {
    method: "POST",
    body: JSON.stringify(payload),
    headers: buildUserIdHeader(uid)
  });
}

export function updateCampaign(campaignId, payload) {
  const uid = payload?.advertiserTelegramId || payload?.userId || payload?.advertiserId;
  return requestApi(`/campaigns/${encodeURIComponent(campaignId)}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
    headers: buildUserIdHeader(uid)
  });
}

export function fetchWallet(telegramId) {
  return getSharedApiClient(telegramId).fetchWalletOverview(telegramId);
}

export function depositFunds(payload) {
  const uid = payload?.telegramId || payload?.userId;
  return requestApi("/wallet/deposits", {
    method: "POST",
    body: JSON.stringify(payload),
    headers: buildUserIdHeader(uid)
  });
}

export function withdrawFunds(payload) {
  const uid = payload?.telegramId || payload?.userId;
  return requestApi("/wallet/withdrawals", {
    method: "POST",
    body: JSON.stringify(payload),
    headers: buildUserIdHeader(uid)
  });
}

export function fetchWalletOverview(userId, referredBy = "") {
  return getSharedApiClient(userId).fetchWalletOverview(userId, referredBy);
}

export function getDepositHistory(userId = "") {
  return getSharedApiClient(userId).getDepositHistory(userId);
}

export function getWithdrawalHistory(userId = "") {
  return getSharedApiClient(userId).getWithdrawalHistory(userId);
}

export function updateTrc20Address(userId, trc20WalletAddress) {
  return getSharedApiClient(userId).updateTrc20Address(userId, trc20WalletAddress);
}

export function createDepositRequest(userId, amountUsd, txid) {
  return getSharedApiClient(userId).createDepositRequest(userId, amountUsd, txid);
}

export function createWithdrawalRequest(userId, amountUsd, trc20WalletAddress) {
  return getSharedApiClient(userId).createWithdrawalRequest(userId, amountUsd, trc20WalletAddress);
}

export function fetchReferrals(userId) {
  return getSharedApiClient(userId).fetchReferrals(userId);
}

export function fetchPendingAdminChannels(adminTelegramId) {
  return getSharedApiClient(adminTelegramId).getPendingAdminChannels(adminTelegramId);
}

export function decidePendingChannel(channelId, adminTelegramId, decision) {
  return requestApi(`/admin/channels/${encodeURIComponent(channelId)}/decision`, {
    method: "POST",
    headers: buildUserIdHeader(adminTelegramId),
    body: JSON.stringify({ adminTelegramId, decision })
  });
}

export function fetchAdminOverview(adminKey) {
  return getSharedApiClient().fetchAdminOverview(adminKey);
}

export function reviewDeposit(adminKey, depositId, decision, adminNote = "") {
  return getSharedApiClient().reviewDeposit(adminKey, depositId, decision, adminNote);
}

export function updateWithdrawalStep(adminKey, withdrawalId, payload = {}) {
  return getSharedApiClient().updateWithdrawalStep(adminKey, withdrawalId, payload);
}
