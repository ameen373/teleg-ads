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

async function executeHttpRequest(url, options = {}, fallbackPrefix = "Request failed") {
  const isFormData = options.body instanceof FormData;
  const headers = {
    ...(isFormData ? {} : { "Content-Type": "application/json" }),
    ...(options.headers || {})
  };

  Object.keys(headers).forEach((key) => {
    if (headers[key] === undefined || headers[key] === null) {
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
}

export async function requestApi(path, options = {}) {
  const rawPath = String(path || "");
  const normalizedPath = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  const initData = options.initData ?? getDefaultInitData();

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
    this.initData = initData || "";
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

  async request(endpoint, options = {}) {
    const rawEndpoint = String(endpoint || "");
    const normalizedEndpoint = rawEndpoint.startsWith("/") ? rawEndpoint : `/${rawEndpoint}`;
    const fullUrl = `${this.baseUrl}${normalizedEndpoint}`;

    try {
      const mergedOptions = {
        ...options,
        headers: {
          ...(this.initData ? { "X-Telegram-Init-Data": this.initData } : {}),
          ...(this.defaultUserId ? { "x-user-id": this.defaultUserId } : {}),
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
    if (userIdOrTelegramUser && typeof userIdOrTelegramUser === "object") {
      const res = await this.request("/user/init", {
        method: "POST",
        body: JSON.stringify({
          telegramUser: userIdOrTelegramUser,
          startParam: extra
        })
      });
      const resolvedId = res?.user?.id || res?.user?.telegramId || userIdOrTelegramUser?.id;
      if (resolvedId) saveUserId(resolvedId);
      return res;
    }

    const resolvedUserId = String(userIdOrTelegramUser || this.defaultUserId || "").trim();
    if (resolvedUserId) saveUserId(resolvedUserId);

    const payload = {
      ...extra,
      ...(resolvedUserId ? { userId: resolvedUserId } : {})
    };

    return this.request("/users/init", {
      method: "POST",
      headers: resolvedUserId ? { "x-user-id": resolvedUserId } : {},
      body: JSON.stringify(payload)
    });
  }

  toggleFavoriteChannel(userId, channelId) {
    const resolvedUserId = String(userId || this.defaultUserId || "").trim();
    return this.request("/user/favorites", {
      method: "POST",
      headers: resolvedUserId ? { "x-user-id": resolvedUserId } : {},
      body: JSON.stringify({ userId: resolvedUserId || userId, channelId })
    });
  }

  getNotifications(userId = "") {
    const resolvedUserId = String(userId || this.defaultUserId || "").trim();
    return this.request(`/notifications?userId=${encodeURIComponent(resolvedUserId)}`, {
      headers: resolvedUserId ? { "x-user-id": resolvedUserId } : {}
    });
  }

  sendSupportTicket(message) {
    return this.request("/support", {
      method: "POST",
      body: JSON.stringify({ message })
    });
  }

  // ==================== Channels (3-Step Discovery & Onboarding) ====================

  getChannels() {
    return this.request("/channels");
  }

  addChannel(username) {
    return this.request("/channels", {
      method: "POST",
      body: JSON.stringify({ username })
    });
  }

  getMyChannels(ownerId = "") {
    const resolvedOwnerId = String(ownerId || this.defaultUserId || "").trim();
    return this.request(`/channels/mine?ownerId=${encodeURIComponent(resolvedOwnerId)}`, {
      headers: resolvedOwnerId ? { "x-user-id": resolvedOwnerId } : {}
    });
  }

  checkChannelDiscovery(userId = "", channelHint = "") {
    const resolvedUserId = String(userId || this.defaultUserId || "").trim();
    const params = new URLSearchParams();
    if (resolvedUserId) params.set("userId", resolvedUserId);
    if (channelHint) params.set("channel", String(channelHint).trim());
    const qs = params.toString();

    return this.request(`/channels/discovery/check${qs ? `?${qs}` : ""}`, {
      headers: resolvedUserId ? { "x-user-id": resolvedUserId } : {}
    });
  }

  getDetectedChannels(userId = "") {
    const resolvedUserId = String(userId || this.defaultUserId || "").trim();
    const qs = resolvedUserId ? `?userId=${encodeURIComponent(resolvedUserId)}` : "";
    return this.request(`/channels/discovery${qs}`, {
      headers: resolvedUserId ? { "x-user-id": resolvedUserId } : {}
    });
  }

  configureChannel(payload = {}) {
    const resolvedUserId = String(
      payload?.ownerId || payload?.userId || this.defaultUserId || ""
    ).trim();
    return this.request("/channels/configure", {
      method: "POST",
      headers: resolvedUserId ? { "x-user-id": resolvedUserId } : {},
      body: JSON.stringify({
        ...payload,
        ...(resolvedUserId ? { ownerId: resolvedUserId, userId: resolvedUserId } : {})
      })
    });
  }

  advanceChannelStep(payload = {}) {
    const resolvedUserId = String(
      payload?.ownerId || payload?.userId || this.defaultUserId || ""
    ).trim();
    return this.request("/channels/onboarding/step", {
      method: "POST",
      headers: resolvedUserId ? { "x-user-id": resolvedUserId } : {},
      body: JSON.stringify({
        ...payload,
        ...(resolvedUserId ? { ownerId: resolvedUserId, userId: resolvedUserId } : {})
      })
    });
  }

  confirmChannelRegistration(payload = {}) {
    const resolvedUserId = String(
      payload?.ownerId || payload?.userId || this.defaultUserId || ""
    ).trim();
    return this.request("/channels/confirm", {
      method: "POST",
      headers: resolvedUserId ? { "x-user-id": resolvedUserId } : {},
      body: JSON.stringify({
        ...payload,
        ...(resolvedUserId ? { ownerId: resolvedUserId, userId: resolvedUserId } : {})
      })
    });
  }

  getVerifiedChannels(params = {}) {
    const qs = new URLSearchParams(params).toString();
    return this.request(`/channels/verified?${qs}`);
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
    const resolvedId = String(advertiserId || this.defaultUserId || "").trim();
    return this.request(`/campaigns/mine?advertiserId=${encodeURIComponent(resolvedId)}`, {
      headers: resolvedId ? { "x-user-id": resolvedId } : {}
    });
  }

  resumeCampaign(campaignId, advertiserId = "", addBudget = 0) {
    const resolvedId = String(advertiserId || this.defaultUserId || "").trim();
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
    const resolvedUserId = String(userId || this.defaultUserId || "").trim();
    return this.request(`/logs/publications?userId=${encodeURIComponent(resolvedUserId)}`);
  }

  // ==================== Wallet & Referrals ====================

  fetchWalletOverview(userId, referredBy = "") {
    const resolvedUserId = String(userId || this.defaultUserId || "").trim();
    const query = new URLSearchParams();
    if (resolvedUserId) {
      query.set("userId", resolvedUserId);
    }
    if (referredBy) {
      query.set("ref", String(referredBy));
    }

    const qs = query.toString();
    const endpoint = qs ? `/wallet/overview?${qs}` : "/wallet/overview";

    return this.request(endpoint, {
      headers: resolvedUserId ? { "x-user-id": resolvedUserId } : {}
    });
  }

  async getDepositHistory(userId = "") {
    const resolvedUserId = String(userId || this.defaultUserId || "").trim();
    const qs = resolvedUserId ? `?userId=${encodeURIComponent(resolvedUserId)}` : "";
    try {
      const data = await this.request(`/wallet/deposits${qs}`, {
        headers: resolvedUserId ? { "x-user-id": resolvedUserId } : {}
      });
      if (Array.isArray(data)) return data;
      if (Array.isArray(data?.deposits)) return data.deposits;
    } catch {
      // الرجوع إلى نظرة المحفظة في حال عدم وجود مسار مستقل
    }
    const overview = await this.fetchWalletOverview(resolvedUserId);
    return Array.isArray(overview?.deposits) ? overview.deposits : [];
  }

  async getWithdrawalHistory(userId = "") {
    const resolvedUserId = String(userId || this.defaultUserId || "").trim();
    const qs = resolvedUserId ? `?userId=${encodeURIComponent(resolvedUserId)}` : "";
    try {
      const data = await this.request(`/wallet/withdrawals${qs}`, {
        headers: resolvedUserId ? { "x-user-id": resolvedUserId } : {}
      });
      if (Array.isArray(data)) return data;
      if (Array.isArray(data?.withdrawals)) return data.withdrawals;
    } catch {
      // الرجوع إلى نظرة المحفظة في حال عدم وجود مسار مستقل
    }
    const overview = await this.fetchWalletOverview(resolvedUserId);
    return Array.isArray(overview?.withdrawals) ? overview.withdrawals : [];
  }

  updateTrc20Address(userId, trc20WalletAddress) {
    const resolvedUserId = String(userId || this.defaultUserId || "").trim();
    return this.request("/wallet/trc20-address", {
      method: "PUT",
      headers: resolvedUserId ? { "x-user-id": resolvedUserId } : {},
      body: JSON.stringify({
        ...(resolvedUserId ? { userId: resolvedUserId } : {}),
        trc20WalletAddress
      })
    });
  }

  createDepositRequest(userId, amountUsd, txid) {
    const resolvedUserId = String(userId || this.defaultUserId || "").trim();
    return this.request("/wallet/deposits", {
      method: "POST",
      headers: resolvedUserId ? { "x-user-id": resolvedUserId } : {},
      body: JSON.stringify({
        ...(resolvedUserId ? { userId: resolvedUserId } : {}),
        amountUsd,
        txid
      })
    });
  }

  createWithdrawalRequest(userId, amountUsd, trc20WalletAddress) {
    const resolvedUserId = String(userId || this.defaultUserId || "").trim();
    return this.request("/wallet/withdrawals", {
      method: "POST",
      headers: resolvedUserId ? { "x-user-id": resolvedUserId } : {},
      body: JSON.stringify({
        ...(resolvedUserId ? { userId: resolvedUserId } : {}),
        amountUsd,
        trc20WalletAddress
      })
    });
  }

  fetchReferrals(userId) {
    const resolvedUserId = String(userId || this.defaultUserId || "").trim();
    const query = resolvedUserId ? `?userId=${encodeURIComponent(resolvedUserId)}` : "";

    return this.request(`/referrals${query}`, {
      headers: resolvedUserId ? { "x-user-id": resolvedUserId } : {}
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
    const resolvedAdminId = String(adminId || this.defaultUserId || "").trim();
    return this.request(`/admin/channels/pending?adminId=${encodeURIComponent(resolvedAdminId)}`);
  }

  decideChannel(channelId, adminId = "", decision = "") {
    const resolvedAdminId = String(adminId || this.defaultUserId || "").trim();
    return this.request(`/admin/channels/${encodeURIComponent(String(channelId ?? ""))}/decision`, {
      method: "POST",
      body: JSON.stringify({ adminId: resolvedAdminId || adminId, decision })
    });
  }

  getAdminHealth(adminId = "") {
    const resolvedAdminId = String(adminId || this.defaultUserId || "").trim();
    return this.request(`/admin/health?adminId=${encodeURIComponent(resolvedAdminId)}`);
  }

  createBackup(adminId = "") {
    const resolvedAdminId = String(adminId || this.defaultUserId || "").trim();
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
  return requestApi("/users/sync", {
    method: "POST",
    body: JSON.stringify(payload)
  });
}

export function initUser(userId, extra = {}) {
  return getSharedApiClient(userId).initUser(userId, extra);
}

export function fetchNotifications(telegramId) {
  return requestApi(`/notifications/${encodeURIComponent(telegramId)}`, {
    headers: telegramId ? { "x-user-id": String(telegramId) } : {}
  });
}

export function fetchMyChannels(ownerTelegramId) {
  return requestApi(`/channels?ownerTelegramId=${encodeURIComponent(ownerTelegramId)}`, {
    headers: ownerTelegramId ? { "x-user-id": String(ownerTelegramId) } : {}
  });
}

export function fetchVerifiedChannels() {
  return requestApi("/channels/verified");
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
    headers: ownerId ? { "x-user-id": String(ownerId) } : {}
  });
}

export function updateChannelSettings(channelId, payload) {
  const ownerId = payload?.ownerTelegramId || payload?.ownerId;
  return requestApi(`/channels/${encodeURIComponent(channelId)}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
    headers: ownerId ? { "x-user-id": String(ownerId) } : {}
  });
}

export function toggleFavoriteChannel(userIdOrTelegramId, channelId) {
  const resolvedUserId = String(userIdOrTelegramId || getSavedUserId() || "").trim();
  return requestApi("/user/favorites", {
    method: "POST",
    headers: resolvedUserId ? { "x-user-id": resolvedUserId } : {},
    body: JSON.stringify({ channelId, userId: resolvedUserId })
  });
}

export function fetchCampaigns(advertiserTelegramId) {
  return requestApi(
    `/campaigns?advertiserTelegramId=${encodeURIComponent(advertiserTelegramId)}`,
    { headers: advertiserTelegramId ? { "x-user-id": String(advertiserTelegramId) } : {} }
  );
}

export function createCampaign(payload) {
  const uid = payload?.advertiserTelegramId || payload?.userId || payload?.advertiserId;
  return requestApi("/campaigns", {
    method: "POST",
    body: JSON.stringify(payload),
    headers: uid ? { "x-user-id": String(uid) } : {}
  });
}

export function updateCampaign(campaignId, payload) {
  const uid = payload?.advertiserTelegramId || payload?.userId || payload?.advertiserId;
  return requestApi(`/campaigns/${encodeURIComponent(campaignId)}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
    headers: uid ? { "x-user-id": String(uid) } : {}
  });
}

export function fetchWallet(telegramId) {
  return requestApi(`/wallet/${encodeURIComponent(telegramId)}`, {
    headers: telegramId ? { "x-user-id": String(telegramId) } : {}
  });
}

export function depositFunds(payload) {
  const uid = payload?.telegramId || payload?.userId;
  return requestApi("/wallet/deposit", {
    method: "POST",
    body: JSON.stringify(payload),
    headers: uid ? { "x-user-id": String(uid) } : {}
  });
}

export function withdrawFunds(payload) {
  const uid = payload?.telegramId || payload?.userId;
  return requestApi("/wallet/withdraw", {
    method: "POST",
    body: JSON.stringify(payload),
    headers: uid ? { "x-user-id": String(uid) } : {}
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
  return requestApi(
    `/admin/channels/pending?adminTelegramId=${encodeURIComponent(adminTelegramId)}`,
    { headers: adminTelegramId ? { "x-user-id": String(adminTelegramId) } : {} }
  );
}

export function decidePendingChannel(channelId, adminTelegramId, decision) {
  return requestApi(`/admin/channels/${encodeURIComponent(channelId)}/decision`, {
    method: "POST",
    headers: adminTelegramId ? { "x-user-id": String(adminTelegramId) } : {},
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
