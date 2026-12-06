const inflightReadRequests = new Map();

function getDefaultInitData() {
  try {
    return window?.Telegram?.WebApp?.initData || "";
  } catch {
    return "";
  }
}

function getSavedUserId() {
  try {
    return localStorage.getItem("tg_ads_uid")?.trim() || localStorage.getItem("telega_ads_uid")?.trim() || "";
  } catch {
    return "";
  }
}

function saveUserId(userId) {
  try {
    if (userId) {
      const clean = String(userId).trim();
      localStorage.setItem("tg_ads_uid", clean);
      localStorage.setItem("telega_ads_uid", clean);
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

function resolveForceSyncParam(options = {}) {
  return options?.forceSync === true ? { forceSync: "1" } : {};
}

function deduplicateGetRequest(key, executor) {
  if (!key) return executor();
  const existing = inflightReadRequests.get(key);
  if (existing) return existing;

  const promise = Promise.resolve()
    .then(executor)
    .finally(() => {
      if (inflightReadRequests.get(key) === promise) {
        inflightReadRequests.delete(key);
      }
    });

  inflightReadRequests.set(key, promise);
  return promise;
}

async function executeHttpRequest(url, options = {}, fallbackPrefix = "TG Ads Request failed") {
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
  const method = String(options.method || "GET").toUpperCase();

  const mergedOptions = {
    ...options,
    headers: {
      ...(initData ? { "X-Telegram-Init-Data": initData } : {}),
      ...(options.headers || {})
    }
  };

  const url = `/api${normalizedPath}`;
  if (method === "GET" && !options.body) {
    const dedupKey = `GET:${url}:${mergedOptions.headers["x-user-id"] || ""}:${mergedOptions.headers["x-admin-key"] || ""}`;
    return deduplicateGetRequest(dedupKey, () =>
      executeHttpRequest(url, mergedOptions, "TG Ads Request failed")
    );
  }

  return executeHttpRequest(url, mergedOptions, "TG Ads Request failed");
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
    const method = String(options.method || "GET").toUpperCase();
    const explicitUserId = options.userId ? String(options.userId) : this.defaultUserId;

    try {
      const mergedOptions = {
        ...options,
        headers: {
          ...(effectiveInitData ? { "X-Telegram-Init-Data": effectiveInitData } : {}),
          ...buildUserIdHeader(explicitUserId),
          ...(options.headers || {})
        }
      };

      if (method === "GET" && !options.body) {
        const dedupKey = `SVC_GET:${fullUrl}:${mergedOptions.headers["x-user-id"] || ""}:${mergedOptions.headers["x-admin-key"] || ""}`;
        return await deduplicateGetRequest(dedupKey, () =>
          executeHttpRequest(fullUrl, mergedOptions, "TG Ads HTTP")
        );
      }

      return await executeHttpRequest(fullUrl, mergedOptions, "TG Ads HTTP");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error || "TG Ads Request failed");
      console.error(`[TG Ads API Error ${normalizedEndpoint}]:`, message);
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

  fetchLiveStats(userId = "", options = { forceSync: false }) {
    const resolvedUserId = this.resolveUserId(userId);
    const qs = buildQueryString({
      userId: resolvedUserId,
      ...resolveForceSyncParam(options)
    });
    return this.request(`/stats/live${qs}`, {
      headers: buildUserIdHeader(resolvedUserId)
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

  markNotificationsRead(userId = "") {
    const resolvedUserId = this.resolveUserId(userId);
    return this.request("/notifications/read", {
      method: "POST",
      headers: buildUserIdHeader(resolvedUserId),
      body: JSON.stringify(resolvedUserId ? { userId: resolvedUserId } : {})
    });
  }

  getSupportTickets(userId = "") {
    const resolvedUserId = this.resolveUserId(userId);
    const qs = buildQueryString({ userId: resolvedUserId });
    return this.request(`/support${qs}`, {
      headers: buildUserIdHeader(resolvedUserId)
    });
  }

  sendSupportTicket(message, userId = "") {
    const resolvedUserId = this.resolveUserId(userId);
    return this.request("/support", {
      method: "POST",
      headers: buildUserIdHeader(resolvedUserId),
      body: JSON.stringify({
        message,
        ...(resolvedUserId ? { userId: resolvedUserId } : {})
      })
    });
  }

  // ==================== Channels (3-Step Discovery & Onboarding in TG Ads) ====================

  getChannels(options = { forceSync: false }) {
    const qs = buildQueryString(resolveForceSyncParam(options));
    return this.request(`/channels${qs}`);
  }

  addChannel(usernameOrPayload, ownerId = "") {
    const resolvedOwnerId = this.resolveUserId(
      ownerId || (usernameOrPayload && typeof usernameOrPayload === "object" ? usernameOrPayload.ownerId || usernameOrPayload.userId : "")
    );
    const body =
      usernameOrPayload && typeof usernameOrPayload === "object"
        ? {
            ...usernameOrPayload,
            ...(resolvedOwnerId ? { ownerId: resolvedOwnerId, userId: resolvedOwnerId } : {})
          }
        : {
            username: usernameOrPayload,
            ...(resolvedOwnerId ? { ownerId: resolvedOwnerId, userId: resolvedOwnerId } : {})
          };
    return this.request("/channels", {
      method: "POST",
      headers: buildUserIdHeader(resolvedOwnerId),
      body: JSON.stringify(body)
    });
  }

  getMyChannels(ownerId = "", options = { forceSync: false }) {
    const resolvedOwnerId = this.resolveUserId(ownerId);
    const qs = buildQueryString({
      ownerId: resolvedOwnerId,
      ...resolveForceSyncParam(options)
    });
    return this.request(`/channels${qs}`, {
      headers: buildUserIdHeader(resolvedOwnerId)
    });
  }

  checkChannelDiscovery(userId = "", channelHint = "") {
    const resolvedUserId = this.resolveUserId(userId);
    const qs = buildQueryString({ userId: resolvedUserId, channel: channelHint });

    return this.request(`/channels/detected${qs}`, {
      headers: buildUserIdHeader(resolvedUserId)
    });
  }

  getDetectedChannels(userId = "") {
    const resolvedUserId = this.resolveUserId(userId);
    const qs = buildQueryString({ userId: resolvedUserId });
    return this.request(`/channels/detected${qs}`, {
      headers: buildUserIdHeader(resolvedUserId)
    });
  }

  configureChannel(payload = {}) {
    const resolvedUserId = this.resolveUserId(payload?.ownerId || payload?.userId);
    return this.request("/channels/configure", {
      method: "POST",
      headers: buildUserIdHeader(resolvedUserId),
      body: JSON.stringify({
        ...payload,
        ...(resolvedUserId ? { ownerId: resolvedUserId, userId: resolvedUserId } : {})
      })
    });
  }

  advanceChannelStep(payload = {}) {
    return this.configureChannel(payload);
  }

  confirmChannelRegistration(payload = {}) {
    return this.configureChannel(payload);
  }

  updateChannel(channelId, payload = {}) {
    const ownerId = this.resolveUserId(payload?.ownerTelegramId || payload?.ownerId || payload?.userId);
    return this.request(`/channels/${encodeURIComponent(String(channelId ?? ""))}`, {
      method: "PATCH",
      headers: buildUserIdHeader(ownerId),
      body: JSON.stringify(payload)
    });
  }

  getVerifiedChannels(params = {}) {
    const qs = buildQueryString(params);
    return this.request(`/channels/verified${qs}`);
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

  getCampaigns(options = { forceSync: false }) {
    const qs = buildQueryString(resolveForceSyncParam(options));
    return this.request(`/campaigns${qs}`);
  }

  createCampaign(payload = {}) {
    const uid = this.resolveUserId(payload?.userId || payload?.advertiserId || payload?.advertiserTelegramId);
    return this.request("/campaigns", {
      method: "POST",
      headers: buildUserIdHeader(uid),
      body: JSON.stringify(payload)
    });
  }

  updateCampaign(campaignId, payload = {}) {
    const uid = this.resolveUserId(payload?.advertiserTelegramId || payload?.userId || payload?.advertiserId);
    return this.request(`/campaigns/${encodeURIComponent(String(campaignId ?? ""))}`, {
      method: "PATCH",
      headers: buildUserIdHeader(uid),
      body: JSON.stringify(payload)
    });
  }

  deleteCampaign(campaignId, advertiserId = "") {
    const resolvedId = this.resolveUserId(advertiserId);
    return this.request(`/campaigns/${encodeURIComponent(String(campaignId ?? ""))}`, {
      method: "DELETE",
      headers: buildUserIdHeader(resolvedId)
    });
  }

  getMyCampaigns(advertiserId = "", options = { forceSync: false }) {
    const resolvedId = this.resolveUserId(advertiserId);
    const qs = buildQueryString({
      advertiserId: resolvedId,
      ...resolveForceSyncParam(options)
    });
    return this.request(`/campaigns${qs}`, {
      headers: buildUserIdHeader(resolvedId)
    });
  }

  resumeCampaign(campaignId, advertiserId = "", addBudget = 0) {
    const resolvedId = this.resolveUserId(advertiserId);
    return this.request(`/campaigns/${encodeURIComponent(String(campaignId ?? ""))}/resume`, {
      method: "POST",
      headers: buildUserIdHeader(resolvedId),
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
    return this.request(`/logs/publications${qs}`, {
      headers: buildUserIdHeader(resolvedUserId)
    });
  }

  // ==================== Wallet & Referrals ====================

  fetchWalletOverview(userId, referredBy = "", options = { forceSync: false }) {
    const resolvedUserId = this.resolveUserId(userId);
    const qs = buildQueryString({
      userId: resolvedUserId,
      ref: referredBy,
      ...resolveForceSyncParam(options)
    });

    return this.request(`/wallet/overview${qs}`, {
      headers: buildUserIdHeader(resolvedUserId)
    });
  }

  getBudgetRewards(userId = "", options = { forceSync: false }) {
    const resolvedUserId = this.resolveUserId(userId);
    const qs = buildQueryString({
      userId: resolvedUserId,
      ...resolveForceSyncParam(options)
    });
    return this.request(`/wallet/budget-rewards${qs}`, {
      headers: buildUserIdHeader(resolvedUserId)
    });
  }

  claimBudgetReward(campaignId, userId = "") {
    const resolvedUserId = this.resolveUserId(userId);
    return this.request("/wallet/budget-rewards/claim", {
      method: "POST",
      headers: buildUserIdHeader(resolvedUserId),
      body: JSON.stringify({
        ...(resolvedUserId ? { userId: resolvedUserId } : {}),
        campaignId
      })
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

  fetchReferrals(userId, lang = "") {
    const resolvedUserId = this.resolveUserId(userId);
    const qs = buildQueryString({ userId: resolvedUserId, lang });

    return this.request(`/referrals${qs}`, {
      headers: buildUserIdHeader(resolvedUserId)
    });
  }

  // ==================== TG Ads Admin ====================

  getAdminStats() {
    const adminKey = String(this.defaultAdminKey || "").trim();
    return this.request("/admin/stats", {
      headers: adminKey ? { "x-admin-key": adminKey } : {}
    });
  }

  sendAdminBroadcast(message) {
    const adminKey = String(this.defaultAdminKey || "").trim();
    return this.request("/admin/broadcast", {
      method: "POST",
      headers: adminKey ? { "x-admin-key": adminKey } : {},
      body: JSON.stringify({ message })
    });
  }

  getAdminSupportTickets() {
    const adminKey = String(this.defaultAdminKey || "").trim();
    return this.request("/admin/support", {
      headers: adminKey ? { "x-admin-key": adminKey } : {}
    });
  }

  replySupportTicket(ticketId, reply) {
    const adminKey = String(this.defaultAdminKey || "").trim();
    const safeId = encodeURIComponent(String(ticketId ?? ""));
    return this.request(`/admin/support/${safeId}/reply`, {
      method: "POST",
      headers: adminKey ? { "x-admin-key": adminKey } : {},
      body: JSON.stringify({ reply })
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
    const adminKey = String(this.defaultAdminKey || "").trim();
    const qs = buildQueryString({ adminId: resolvedAdminId });
    return this.request(`/admin/channels/pending${qs}`, {
      headers: {
        ...buildUserIdHeader(resolvedAdminId),
        ...(adminKey ? { "x-admin-key": adminKey } : {})
      }
    });
  }

  decideChannel(channelId, adminId = "", decision = "") {
    const resolvedAdminId = this.resolveUserId(adminId);
    const adminKey = String(this.defaultAdminKey || "").trim();
    return this.request(`/admin/channels/${encodeURIComponent(String(channelId ?? ""))}/decision`, {
      method: "POST",
      headers: {
        ...buildUserIdHeader(resolvedAdminId),
        ...(adminKey ? { "x-admin-key": adminKey } : {})
      },
      body: JSON.stringify({ adminId: resolvedAdminId || adminId, decision })
    });
  }

  getAdminHealth(adminId = "") {
    const resolvedAdminId = this.resolveUserId(adminId);
    const adminKey = String(this.defaultAdminKey || "").trim();
    const qs = buildQueryString({ adminId: resolvedAdminId });
    return this.request(`/admin/health${qs}`, {
      headers: {
        ...buildUserIdHeader(resolvedAdminId),
        ...(adminKey ? { "x-admin-key": adminKey } : {})
      }
    });
  }

  createBackup(adminId = "") {
    const resolvedAdminId = this.resolveUserId(adminId);
    const adminKey = String(this.defaultAdminKey || "").trim();
    return this.request("/admin/backup", {
      method: "POST",
      headers: {
        ...buildUserIdHeader(resolvedAdminId),
        ...(adminKey ? { "x-admin-key": adminKey } : {})
      },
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
  fetchLiveStats: (userId = "", options = { forceSync: false }) =>
    getSharedApiClient(userId).fetchLiveStats(userId, options),
  getMyChannels: (ownerId, options = { forceSync: false }) =>
    getSharedApiClient(ownerId).getMyChannels(ownerId, options),
  checkChannelDiscovery: (userId, channelHint) =>
    getSharedApiClient(userId).checkChannelDiscovery(userId, channelHint),
  getDetectedChannels: (userId) => getSharedApiClient(userId).getDetectedChannels(userId),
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
    getSharedApiClient(payload?.advertiserTelegramId || payload?.userId || payload?.advertiserId).updateCampaign(campaignId, payload),
  deleteCampaign: (campaignId, advertiserId = "") =>
    getSharedApiClient(advertiserId).deleteCampaign(campaignId, advertiserId),
  getMyCampaigns: (advertiserId, options = { forceSync: false }) =>
    getSharedApiClient(advertiserId).getMyCampaigns(advertiserId, options),
  resumeCampaign: (campaignId, advertiserId, addBudget = 0) =>
    getSharedApiClient(advertiserId).resumeCampaign(campaignId, advertiserId, addBudget),
  settleCampaign: (campaignId, spentUsd) =>
    getSharedApiClient().settleCampaign(campaignId, spentUsd),
  getPublishLogs: (userId = "") => getSharedApiClient(userId).getPublishLogs(userId),
  getBudgetRewards: (userId = "", options = { forceSync: false }) =>
    getSharedApiClient(userId).getBudgetRewards(userId, options),
  claimBudgetReward: (campaignId, userId = "") =>
    getSharedApiClient(userId).claimBudgetReward(campaignId, userId),
  getNotifications: (userId = "") => getSharedApiClient(userId).getNotifications(userId),
  getSupportTickets: (userId = "") => getSharedApiClient(userId).getSupportTickets(userId),
  getAdminSupportTickets: () => getSharedApiClient().getAdminSupportTickets(),
  replySupportTicket: (ticketId, reply) =>
    getSharedApiClient().replySupportTicket(ticketId, reply),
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

export function fetchLiveStats(userId = "", options = { forceSync: false }) {
  return getSharedApiClient(userId).fetchLiveStats(userId, options);
}

export function fetchNotifications(telegramId) {
  return getSharedApiClient(telegramId).getNotifications(telegramId);
}

export function getSupportTickets(userId = "") {
  return getSharedApiClient(userId).getSupportTickets(userId);
}

export function getAdminSupportTickets() {
  return getSharedApiClient().getAdminSupportTickets();
}

export function replySupportTicket(ticketId, reply) {
  return getSharedApiClient().replySupportTicket(ticketId, reply);
}

export function fetchMyChannels(ownerTelegramId, options = { forceSync: false }) {
  return getSharedApiClient(ownerTelegramId).getMyChannels(ownerTelegramId, options);
}

export function fetchVerifiedChannels(params = {}) {
  const qs = buildQueryString(params);
  return requestApi(`/channels/verified${qs}`);
}

export function checkChannelDiscovery(userId, channelHint = "") {
  return getSharedApiClient(userId).checkChannelDiscovery(userId, channelHint);
}

export function getDetectedChannels(userId) {
  return getSharedApiClient(userId).getDetectedChannels(userId);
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
    body: JSON.stringify(payload),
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

export function fetchCampaigns(advertiserTelegramId, options = { forceSync: false }) {
  return getSharedApiClient(advertiserTelegramId).getMyCampaigns(advertiserTelegramId, options);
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

export function deleteCampaign(campaignId, advertiserId = "") {
  const resolvedId = normalizeUserId(advertiserId, getSavedUserId());
  return requestApi(`/campaigns/${encodeURIComponent(String(campaignId ?? ""))}`, {
    method: "DELETE",
    headers: buildUserIdHeader(resolvedId)
  });
}

export function fetchWallet(telegramId, options = { forceSync: false }) {
  return getSharedApiClient(telegramId).fetchWalletOverview(telegramId, "", options);
}

export function fetchBudgetRewards(userId = "", options = { forceSync: false }) {
  return getSharedApiClient(userId).getBudgetRewards(userId, options);
}

export function claimBudgetReward(campaignId, userId = "") {
  const resolvedUserId = normalizeUserId(userId, getSavedUserId());
  return requestApi("/wallet/budget-rewards/claim", {
    method: "POST",
    headers: buildUserIdHeader(resolvedUserId),
    body: JSON.stringify({
      ...(resolvedUserId ? { userId: resolvedUserId } : {}),
      campaignId
    })
  });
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

export function fetchWalletOverview(userId, referredBy = "", options = { forceSync: false }) {
  return getSharedApiClient(userId).fetchWalletOverview(userId, referredBy, options);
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

export function fetchReferrals(userId, lang = "") {
  return getSharedApiClient(userId).fetchReferrals(userId, lang);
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
