import { t } from "/js/language/i18n.js";

let maintenanceModulePromise = null;

function isAdminMaintenanceUrl(url) {
  const raw = String(url || "");
  try {
    const parsed = new URL(raw, "http://localhost");
    return parsed.pathname === "/admin/maintenance" || parsed.pathname === "/api/admin/maintenance";
  } catch {
    return raw.includes("/admin/maintenance");
  }
}

function triggerMaintenanceScreenSafely(status, data) {
  try {
    if (!maintenanceModulePromise) {
      maintenanceModulePromise = import("./maintenance.js").catch(() => null);
    }
    maintenanceModulePromise.then((mod) => {
      if (typeof mod?.handleApiMaintenanceResponse === "function") {
        mod.handleApiMaintenanceResponse(status, data);
      }
    }).catch(() => {});
  } catch {
    // تجاهل أخطاء واجهة الصيانة لمنع تعطيل التطبيق
  }
}

function resolveApiErrorMessage(key, fallbackText, params = {}) {
  try {
    if (typeof t === "function") {
      const translated = t(key, params, fallbackText);
      if (translated && translated !== key) {
        return translated;
      }
    }
  } catch {
    // تجاهل أخطاء الترجمة في حال عدم جاهزية القاموس
  }
  return fallbackText;
}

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
    if (userId !== undefined && userId !== null && String(userId).trim() !== "") {
      localStorage.setItem("telega_ads_uid", String(userId).trim());
    }
  } catch {
    // تجاهل أخطاء التخزين في حال عدم توفر localStorage
  }
}

function normalizeUserId(value, fallback = "") {
  const primary = value !== undefined && value !== null ? String(value).trim() : "";
  if (primary) return primary;

  const sec = fallback !== undefined && fallback !== null ? String(fallback).trim() : "";
  if (sec) return sec;

  return getSavedUserId();
}

function buildUserIdHeader(userId) {
  const normalized = normalizeUserId(userId);
  return normalized ? { "x-user-id": normalized } : {};
}

function buildAdminKeyHeader(adminKey) {
  const normalized = adminKey !== undefined && adminKey !== null ? String(adminKey).trim() : "";
  return normalized ? { "x-admin-key": normalized } : {};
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

function extractRetryAfterSeconds(response, data) {
  const headerVal = response?.headers?.get?.("Retry-After") || response?.headers?.get?.("retry-after");
  const raw =
    data?.retry_after ??
    data?.retryAfter ??
    data?.retryAfterSeconds ??
    headerVal;
  if (raw === undefined || raw === null || String(raw).trim() === "") return null;
  const num = Number(raw);
  if (Number.isFinite(num) && num >= 0) return num;
  const parsedDate = Date.parse(String(raw));
  if (!Number.isNaN(parsedDate)) {
    return Math.max(0, Math.ceil((parsedDate - Date.now()) / 1000));
  }
  return null;
}

function attachErrorMetadata(err, source = {}) {
  if (!err || typeof err !== "object") return err;
  if (source?.code !== undefined && err.code === undefined) err.code = source.code;
  if (source?.status !== undefined && err.status === undefined) err.status = source.status;
  if (source?.maintenance !== undefined) err.maintenance = Boolean(source.maintenance);
  if (source?.rateLimited !== undefined) err.rateLimited = Boolean(source.rateLimited);
  const retryAfter = source?.retry_after ?? source?.retryAfter;
  if (retryAfter !== undefined && retryAfter !== null) {
    err.retry_after = retryAfter;
    err.retryAfter = retryAfter;
  }
  if (source?.data !== undefined && err.data === undefined) err.data = source.data;
  return err;
}

async function executeHttpRequest(
  url,
  options = {},
  fallbackKey = "api_request_failed",
  fallbackPrefix = "TG Ads request failed"
) {
  const resolvedFallbackPrefix = resolveApiErrorMessage(fallbackKey, fallbackPrefix);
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
    const isMaintenance =
      response.status === 503 ||
      data?.maintenance === true ||
      data?.code === "MAINTENANCE_MODE";
    const isRateLimited = response.status === 429 || data?.code === "RATE_LIMITED";
    const retryAfter = extractRetryAfterSeconds(response, data);

    if (isMaintenance && !isAdminMaintenanceUrl(url)) {
      triggerMaintenanceScreenSafely(response.status, data);
    }

    if (!response.ok) {
      const serverMsg =
        typeof data?.error === "string" && data.error.trim()
          ? data.error.trim()
          : typeof data?.message === "string" && data.message.trim()
            ? data.message.trim()
            : "";
      const translatedServerMsg = serverMsg ? resolveApiErrorMessage(serverMsg, serverMsg) : "";
      const err = new Error(
        translatedServerMsg || `${resolvedFallbackPrefix} (${response.status})`
      );
      err.status = response.status;
      err.data = data;
      if (data?.code) {
        err.code = data.code;
      } else if (isMaintenance) {
        err.code = "MAINTENANCE_MODE";
      } else if (isRateLimited) {
        err.code = "RATE_LIMITED";
      }
      if (isMaintenance) err.maintenance = true;
      if (isRateLimited) err.rateLimited = true;
      if (retryAfter !== null) {
        err.retry_after = retryAfter;
        err.retryAfter = retryAfter;
      }
      throw err;
    }

    if (retryAfter !== null && data && typeof data === "object") {
      if (data.retry_after === undefined) data.retry_after = retryAfter;
      if (data.retryAfter === undefined) data.retryAfter = retryAfter;
    }
    return data;
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error || "");
    const message = rawMsg
      ? resolveApiErrorMessage(rawMsg, rawMsg)
      : resolvedFallbackPrefix;
    if (error instanceof Error && error.message === message) {
      attachErrorMetadata(error, error);
      throw error;
    }
    const err = new Error(message);
    attachErrorMetadata(err, error);
    throw err;
  }
}

export async function requestApi(path, options = {}) {
  const rawPath = String(path || "");
  const normalizedPath = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  const liveInitData = getDefaultInitData();
  const initData = options.initData || liveInitData;
  const effectiveUserId = normalizeUserId(options.userId || options.headers?.["x-user-id"]);

  const mergedOptions = {
    ...options,
    headers: {
      ...(initData ? { "X-Telegram-Init-Data": initData } : {}),
      ...buildUserIdHeader(effectiveUserId),
      ...(options.headers || {})
    }
  };

  return executeHttpRequest(
    `/api${normalizedPath}`,
    mergedOptions,
    "api_request_failed",
    "TG Ads request failed"
  );
}

export class ApiService {
  constructor(initData = "", options = {}) {
    this.initData = initData || getDefaultInitData() || "";
    this.baseUrl = String(options.baseUrl || "/api").replace(/\/+$/, "");
    this.defaultUserId = options.userId ? String(options.userId).trim() : getSavedUserId();
    this.defaultAdminKey = options.adminKey ? String(options.adminKey).trim() : "";
  }

  get userId() {
    return this.defaultUserId;
  }

  set userId(value) {
    this.defaultUserId = value ? String(value).trim() : "";
    if (this.defaultUserId) {
      saveUserId(this.defaultUserId);
    }
  }

  get adminKey() {
    return this.defaultAdminKey;
  }

  set adminKey(value) {
    this.defaultAdminKey = value ? String(value).trim() : "";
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

  resolveAdminKey(explicitAdminKey = "") {
    return String(explicitAdminKey || this.defaultAdminKey || "").trim();
  }

  async request(endpoint, options = {}) {
    const rawEndpoint = String(endpoint || "");
    const normalizedEndpoint = rawEndpoint.startsWith("/") ? rawEndpoint : `/${rawEndpoint}`;
    const fullUrl = `${this.baseUrl}${normalizedEndpoint}`;
    const effectiveInitData = this.resolveInitData(options.initData);
    const effectiveUserId = this.resolveUserId(options.userId || options.headers?.["x-user-id"]);

    try {
      const mergedOptions = {
        ...options,
        headers: {
          ...(effectiveInitData ? { "X-Telegram-Init-Data": effectiveInitData } : {}),
          ...buildUserIdHeader(effectiveUserId),
          ...(options.headers || {})
        }
      };

      return await executeHttpRequest(
        fullUrl,
        mergedOptions,
        "api_http_failed",
        "TG Ads HTTP error"
      );
    } catch (error) {
      const fallbackMsg = resolveApiErrorMessage("api_request_failed", "TG Ads request failed");
      const rawMsg = error instanceof Error ? error.message : String(error || "");
      const message = rawMsg ? resolveApiErrorMessage(rawMsg, rawMsg) : fallbackMsg;
      console.error(`[TG Ads API Error ${normalizedEndpoint}]:`, message);
      if (error instanceof Error && error.message === message) {
        attachErrorMetadata(error, error);
        throw error;
      }
      const err = new Error(message);
      attachErrorMetadata(err, error);
      throw err;
    }
  }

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
          ...(resolvedUserId ? { userId: resolvedUserId, telegramId: resolvedUserId } : {}),
          name:
            [userIdOrTelegramUser.first_name, userIdOrTelegramUser.last_name]
              .filter(Boolean)
              .join(" ")
              .trim() || userIdOrTelegramUser.username,
          username: userIdOrTelegramUser.username,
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

  markNotificationRead(notificationId, userId = "") {
    const resolvedUserId = this.resolveUserId(userId);
    const safeId = encodeURIComponent(String(notificationId ?? ""));
    return this.request(`/notifications/${safeId}/read`, {
      method: "POST",
      headers: buildUserIdHeader(resolvedUserId),
      body: JSON.stringify(resolvedUserId ? { userId: resolvedUserId } : {})
    });
  }

  deleteNotification(notificationId, userId = "") {
    const resolvedUserId = this.resolveUserId(userId);
    const safeId = encodeURIComponent(String(notificationId ?? ""));
    const qs = buildQueryString({ userId: resolvedUserId });
    return this.request(`/notifications/${safeId}${qs}`, {
      method: "DELETE",
      headers: buildUserIdHeader(resolvedUserId)
    });
  }

  clearNotifications(userId = "") {
    const resolvedUserId = this.resolveUserId(userId);
    const qs = buildQueryString({ userId: resolvedUserId });
    return this.request(`/notifications${qs}`, {
      method: "DELETE",
      headers: buildUserIdHeader(resolvedUserId)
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

  getChannels(options = { forceSync: false }) {
    const qs = buildQueryString(resolveForceSyncParam(options));
    return this.request(`/channels${qs}`);
  }

  addChannel(usernameOrPayload, ownerId = "") {
    const resolvedOwnerId = this.resolveUserId(
      ownerId || (typeof usernameOrPayload === "object" ? usernameOrPayload?.ownerId || usernameOrPayload?.ownerTelegramId : "")
    );
    const body =
      usernameOrPayload && typeof usernameOrPayload === "object"
        ? {
            ...usernameOrPayload,
            ...(resolvedOwnerId && !usernameOrPayload.ownerId && !usernameOrPayload.ownerTelegramId
              ? { ownerId: resolvedOwnerId }
              : {})
          }
        : {
            username: usernameOrPayload,
            ...(resolvedOwnerId ? { ownerId: resolvedOwnerId } : {})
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

  checkChannelDiscovery(userId = "", channelHint = "", options = { forceSync: false }) {
    const resolvedUserId = this.resolveUserId(userId);
    const qs = buildQueryString({
      userId: resolvedUserId,
      channel: channelHint,
      ...resolveForceSyncParam(options)
    });

    return this.request(`/channels/detected${qs}`, {
      headers: buildUserIdHeader(resolvedUserId)
    });
  }

  getDetectedChannels(userId = "", options = { forceSync: false }) {
    const resolvedUserId = this.resolveUserId(userId);
    const explicitInitData = typeof options?.initData === "string" ? options.initData : "";
    const qs = buildQueryString({
      userId: resolvedUserId,
      ...resolveForceSyncParam(options)
    });
    return this.request(`/channels/detected${qs}`, {
      ...(explicitInitData ? { initData: explicitInitData } : {}),
      headers: buildUserIdHeader(resolvedUserId)
    });
  }

  configureChannel(payload = {}) {
    const resolvedUserId = this.resolveUserId(payload?.ownerId || payload?.userId || payload?.ownerTelegramId);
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
    const resolvedUserId = this.resolveUserId(payload?.ownerId || payload?.userId || payload?.ownerTelegramId);
    return this.request(`/channels/${encodeURIComponent(String(channelId ?? ""))}`, {
      method: "PATCH",
      headers: buildUserIdHeader(resolvedUserId),
      body: JSON.stringify(payload)
    });
  }

  deleteChannel(channelId, ownerId = "") {
    const resolvedOwnerId = this.resolveUserId(ownerId);
    return this.request(`/channels/${encodeURIComponent(String(channelId ?? ""))}`, {
      method: "DELETE",
      headers: buildUserIdHeader(resolvedOwnerId)
    });
  }

  syncChannel(channelId, ownerId = "", options = { forceSync: true }) {
    const resolvedOwnerId = this.resolveUserId(ownerId);
    const qs = buildQueryString(resolveForceSyncParam(options));
    return this.request(`/channels/${encodeURIComponent(String(channelId ?? ""))}/sync${qs}`, {
      method: "POST",
      headers: buildUserIdHeader(resolvedOwnerId)
    });
  }

  getVerifiedChannels(params = {}) {
    const qs = buildQueryString(params);
    return this.request(`/channels/verified${qs}`);
  }

  uploadMedia(file, userId = "") {
    const resolvedUserId = this.resolveUserId(userId);
    const fd = new FormData();
    fd.append("media", file);
    if (resolvedUserId) {
      fd.append("userId", resolvedUserId);
    }
    return this.request("/media/upload", {
      method: "POST",
      headers: buildUserIdHeader(resolvedUserId),
      body: fd
    });
  }

  getCampaigns(options = { forceSync: false }) {
    const qs = buildQueryString(resolveForceSyncParam(options));
    return this.request(`/campaigns${qs}`);
  }

  createCampaign(payload = {}) {
    const uid = this.resolveUserId(payload?.advertiserTelegramId || payload?.userId || payload?.advertiserId);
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

  settleCampaign(campaignId, spentUsd, userId = "") {
    const resolvedId = this.resolveUserId(userId);
    const body = spentUsd !== undefined ? { spentUsd } : {};
    return this.request(`/campaigns/${encodeURIComponent(String(campaignId ?? ""))}/settle`, {
      method: "POST",
      headers: buildUserIdHeader(resolvedId),
      body: JSON.stringify(body)
    });
  }

  fetchWalletOverview(userId = "", referredBy = "", options = { forceSync: false }) {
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

  fetchReferrals(userId = "", lang = "") {
    const resolvedUserId = this.resolveUserId(userId);
    const qs = buildQueryString({ userId: resolvedUserId, lang });

    return this.request(`/referrals${qs}`, {
      headers: buildUserIdHeader(resolvedUserId)
    });
  }

  getAdminStats(adminKey = "") {
    const resolvedAdminKey = this.resolveAdminKey(adminKey);
    return this.request("/admin/stats", {
      headers: buildAdminKeyHeader(resolvedAdminKey)
    });
  }

  sendAdminBroadcast(message, adminKey = "") {
    const resolvedAdminKey = this.resolveAdminKey(adminKey);
    return this.request("/admin/broadcast", {
      method: "POST",
      headers: buildAdminKeyHeader(resolvedAdminKey),
      body: JSON.stringify({ message })
    });
  }

  getAdminSupportTickets(adminKey = "") {
    const resolvedAdminKey = this.resolveAdminKey(adminKey);
    return this.request("/admin/support", {
      headers: buildAdminKeyHeader(resolvedAdminKey)
    });
  }

  replySupportTicket(ticketId, reply, adminKey = "") {
    const resolvedAdminKey = this.resolveAdminKey(adminKey);
    const safeId = encodeURIComponent(String(ticketId ?? ""));
    return this.request(`/admin/support/${safeId}/reply`, {
      method: "POST",
      headers: buildAdminKeyHeader(resolvedAdminKey),
      body: JSON.stringify({ reply })
    });
  }

  fetchAdminOverview(adminKey) {
    const resolvedAdminKey = this.resolveAdminKey(adminKey);
    return this.request("/admin/overview", {
      headers: buildAdminKeyHeader(resolvedAdminKey)
    });
  }

  reviewDeposit(adminKey, depositId, decision, adminNote = "") {
    const resolvedAdminKey = this.resolveAdminKey(adminKey);
    const safeId = encodeURIComponent(String(depositId ?? ""));
    return this.request(`/admin/deposits/${safeId}/review`, {
      method: "POST",
      headers: buildAdminKeyHeader(resolvedAdminKey),
      body: JSON.stringify({ decision, adminNote })
    });
  }

  updateWithdrawalStep(adminKey, withdrawalId, payload = {}) {
    const resolvedAdminKey = this.resolveAdminKey(adminKey);
    const safeId = encodeURIComponent(String(withdrawalId ?? ""));
    return this.request(`/admin/withdrawals/${safeId}/step`, {
      method: "POST",
      headers: buildAdminKeyHeader(resolvedAdminKey),
      body: JSON.stringify(payload)
    });
  }

  getPendingAdminChannels(adminId = "", adminKey = "") {
    const resolvedAdminId = this.resolveUserId(adminId);
    const resolvedAdminKey = this.resolveAdminKey(adminKey);
    const qs = buildQueryString({ adminId: resolvedAdminId });
    return this.request(`/admin/channels/pending${qs}`, {
      headers: {
        ...buildUserIdHeader(resolvedAdminId),
        ...buildAdminKeyHeader(resolvedAdminKey)
      }
    });
  }

  decideChannel(channelId, adminId = "", decision = "", adminKey = "") {
    const resolvedAdminId = this.resolveUserId(adminId);
    const resolvedAdminKey = this.resolveAdminKey(adminKey);
    return this.request(`/admin/channels/${encodeURIComponent(String(channelId ?? ""))}/decision`, {
      method: "POST",
      headers: {
        ...buildUserIdHeader(resolvedAdminId),
        ...buildAdminKeyHeader(resolvedAdminKey)
      },
      body: JSON.stringify({ adminId: resolvedAdminId || adminId, decision })
    });
  }

  getAdminHealth(adminId = "", adminKey = "") {
    const resolvedAdminId = this.resolveUserId(adminId);
    const resolvedAdminKey = this.resolveAdminKey(adminKey);
    const qs = buildQueryString({ adminId: resolvedAdminId });
    return this.request(`/admin/health${qs}`, {
      headers: {
        ...buildUserIdHeader(resolvedAdminId),
        ...buildAdminKeyHeader(resolvedAdminKey)
      }
    });
  }

  getMaintenanceAdminState(adminKey = "", adminId = "") {
    const resolvedAdminId = this.resolveUserId(adminId);
    const resolvedAdminKey = this.resolveAdminKey(adminKey);
    return this.request("/admin/maintenance", {
      headers: {
        ...buildUserIdHeader(resolvedAdminId),
        ...buildAdminKeyHeader(resolvedAdminKey)
      }
    });
  }

  updateMaintenanceAdminState(payload = {}, adminKey = "", adminId = "") {
    const resolvedAdminId = this.resolveUserId(adminId);
    const resolvedAdminKey = this.resolveAdminKey(adminKey);
    return this.request("/admin/maintenance", {
      method: "POST",
      headers: {
        ...buildUserIdHeader(resolvedAdminId),
        ...buildAdminKeyHeader(resolvedAdminKey)
      },
      body: JSON.stringify(payload)
    });
  }

  createBackup(adminId = "", adminKey = "") {
    const resolvedAdminId = this.resolveUserId(adminId);
    const resolvedAdminKey = this.resolveAdminKey(adminKey);
    return this.request("/admin/backup", {
      method: "POST",
      headers: {
        ...buildUserIdHeader(resolvedAdminId),
        ...buildAdminKeyHeader(resolvedAdminKey)
      },
      body: JSON.stringify({ adminId: resolvedAdminId || adminId })
    });
  }
}

function getSharedApiClient(userId = "", adminKey = "") {
  return new ApiService(getDefaultInitData(), {
    userId: normalizeUserId(userId),
    adminKey
  });
}

export const api = {
  getMeta: () => getSharedApiClient().getMeta(),
  syncUser: (payload = {}) => getSharedApiClient().syncUser(payload),
  initUser: (telegramUser, startParam) => getSharedApiClient().initUser(telegramUser, startParam),
  fetchLiveStats: (userId = "", options = { forceSync: false }) =>
    getSharedApiClient(userId).fetchLiveStats(userId, { forceSync: false, ...options }),
  getChannels: (options = { forceSync: false }) =>
    getSharedApiClient().getChannels({ forceSync: false, ...options }),
  addChannel: (usernameOrPayload, ownerId = "") =>
    getSharedApiClient(ownerId).addChannel(usernameOrPayload, ownerId),
  getMyChannels: (ownerId = "", options = { forceSync: false }) =>
    getSharedApiClient(ownerId).getMyChannels(ownerId, { forceSync: false, ...options }),
  checkChannelDiscovery: (userId = "", channelHint = "", options = { forceSync: false }) =>
    getSharedApiClient(userId).checkChannelDiscovery(userId, channelHint, {
      forceSync: false,
      ...options
    }),
  getDetectedChannels: (userId = "", options = { forceSync: false }) =>
    getSharedApiClient(userId).getDetectedChannels(userId, { forceSync: false, ...options }),
  configureChannel: (payload = {}) =>
    getSharedApiClient(payload?.ownerId || payload?.userId || payload?.ownerTelegramId).configureChannel(payload),
  advanceChannelStep: (payload = {}) =>
    getSharedApiClient(payload?.ownerId || payload?.userId || payload?.ownerTelegramId).advanceChannelStep(payload),
  confirmChannelRegistration: (payload = {}) =>
    getSharedApiClient(payload?.ownerId || payload?.userId || payload?.ownerTelegramId).confirmChannelRegistration(payload),
  updateChannel: (channelId, payload = {}) =>
    getSharedApiClient(payload?.ownerId || payload?.userId || payload?.ownerTelegramId).updateChannel(channelId, payload),
  deleteChannel: (channelId, ownerId = "") =>
    getSharedApiClient(ownerId).deleteChannel(channelId, ownerId),
  syncChannel: (channelId, ownerId = "", options = { forceSync: true }) =>
    getSharedApiClient(ownerId).syncChannel(channelId, ownerId, { forceSync: true, ...options }),
  getVerifiedChannels: (params = {}) => getSharedApiClient().getVerifiedChannels(params),
  toggleFavoriteChannel: (userId, channelId) =>
    getSharedApiClient(userId).toggleFavoriteChannel(userId, channelId),
  uploadMedia: (file, userId = "") => getSharedApiClient(userId).uploadMedia(file, userId),
  getCampaigns: (options = { forceSync: false }) =>
    getSharedApiClient().getCampaigns({ forceSync: false, ...options }),
  createCampaign: (payload = {}) =>
    getSharedApiClient(payload?.userId || payload?.advertiserId || payload?.advertiserTelegramId).createCampaign(payload),
  updateCampaign: (campaignId, payload = {}) =>
    getSharedApiClient(payload?.advertiserTelegramId || payload?.userId || payload?.advertiserId).updateCampaign(campaignId, payload),
  deleteCampaign: (campaignId, advertiserId = "") =>
    getSharedApiClient(advertiserId).deleteCampaign(campaignId, advertiserId),
  getMyCampaigns: (advertiserId = "", options = { forceSync: false }) =>
    getSharedApiClient(advertiserId).getMyCampaigns(advertiserId, { forceSync: false, ...options }),
  resumeCampaign: (campaignId, advertiserId = "", addBudget = 0) =>
    getSharedApiClient(advertiserId).resumeCampaign(campaignId, advertiserId, addBudget),
  settleCampaign: (campaignId, spentUsd, userId = "") =>
    getSharedApiClient(userId).settleCampaign(campaignId, spentUsd, userId),
  fetchWalletOverview: (userId = "", referredBy = "", options = { forceSync: false }) =>
    getSharedApiClient(userId).fetchWalletOverview(userId, referredBy, { forceSync: false, ...options }),
  getBudgetRewards: (userId = "", options = { forceSync: false }) =>
    getSharedApiClient(userId).getBudgetRewards(userId, { forceSync: false, ...options }),
  claimBudgetReward: (campaignId, userId = "") =>
    getSharedApiClient(userId).claimBudgetReward(campaignId, userId),
  updateTrc20Address: (userId = "", trc20WalletAddress = "") =>
    getSharedApiClient(userId).updateTrc20Address(userId, trc20WalletAddress),
  createDepositRequest: (userId = "", amountUsd, txid = "") =>
    getSharedApiClient(userId).createDepositRequest(userId, amountUsd, txid),
  createWithdrawalRequest: (userId = "", amountUsd, trc20WalletAddress = "") =>
    getSharedApiClient(userId).createWithdrawalRequest(userId, amountUsd, trc20WalletAddress),
  fetchReferrals: (userId = "", lang = "") => getSharedApiClient(userId).fetchReferrals(userId, lang),
  getNotifications: (userId = "") => getSharedApiClient(userId).getNotifications(userId),
  markNotificationsRead: (userId = "") => getSharedApiClient(userId).markNotificationsRead(userId),
  markNotificationRead: (notificationId, userId = "") =>
    getSharedApiClient(userId).markNotificationRead(notificationId, userId),
  deleteNotification: (notificationId, userId = "") =>
    getSharedApiClient(userId).deleteNotification(notificationId, userId),
  clearNotifications: (userId = "") => getSharedApiClient(userId).clearNotifications(userId),
  getSupportTickets: (userId = "") => getSharedApiClient(userId).getSupportTickets(userId),
  sendSupportTicket: (message, userId = "") =>
    getSharedApiClient(userId).sendSupportTicket(message, userId),
  getAdminStats: (adminKey = "") => getSharedApiClient("", adminKey).getAdminStats(adminKey),
  sendAdminBroadcast: (message, adminKey = "") =>
    getSharedApiClient("", adminKey).sendAdminBroadcast(message, adminKey),
  getAdminSupportTickets: (adminKey = "") =>
    getSharedApiClient("", adminKey).getAdminSupportTickets(adminKey),
  replySupportTicket: (ticketId, reply, adminKey = "") =>
    getSharedApiClient("", adminKey).replySupportTicket(ticketId, reply, adminKey),
  fetchAdminOverview: (adminKey = "") =>
    getSharedApiClient("", adminKey).fetchAdminOverview(adminKey),
  reviewDeposit: (adminKey, depositId, decision, adminNote = "") =>
    getSharedApiClient("", adminKey).reviewDeposit(adminKey, depositId, decision, adminNote),
  updateWithdrawalStep: (adminKey, withdrawalId, payload = {}) =>
    getSharedApiClient("", adminKey).updateWithdrawalStep(adminKey, withdrawalId, payload),
  getDepositHistory: (userId = "") => getSharedApiClient(userId).getDepositHistory(userId),
  getWithdrawalHistory: (userId = "") => getSharedApiClient(userId).getWithdrawalHistory(userId),
  getPendingAdminChannels: (adminId = "", adminKey = "") =>
    getSharedApiClient(adminId, adminKey).getPendingAdminChannels(adminId, adminKey),
  decideChannel: (channelId, adminId = "", decision = "", adminKey = "") =>
    getSharedApiClient(adminId, adminKey).decideChannel(channelId, adminId, decision, adminKey),
  getAdminHealth: (adminId = "", adminKey = "") =>
    getSharedApiClient(adminId, adminKey).getAdminHealth(adminId, adminKey),
  getMaintenanceAdminState: (adminKey = "", adminId = "") =>
    getSharedApiClient(adminId, adminKey).getMaintenanceAdminState(adminKey, adminId),
  updateMaintenanceAdminState: (payload = {}, adminKey = "", adminId = "") =>
    getSharedApiClient(adminId, adminKey).updateMaintenanceAdminState(payload, adminKey, adminId),
  createBackup: (adminId = "", adminKey = "") =>
    getSharedApiClient(adminId, adminKey).createBackup(adminId, adminKey)
};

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
  return getSharedApiClient(userId).fetchLiveStats(userId, { forceSync: false, ...options });
}

export function getChannels(options = { forceSync: false }) {
  return getSharedApiClient().getChannels({ forceSync: false, ...options });
}

export function addChannel(usernameOrPayload, ownerId = "") {
  return getSharedApiClient(ownerId).addChannel(usernameOrPayload, ownerId);
}

export function updateChannel(channelId, payload = {}) {
  const ownerId = payload?.ownerTelegramId || payload?.ownerId || payload?.userId;
  return getSharedApiClient(ownerId).updateChannel(channelId, payload);
}

export function deleteChannel(channelId, ownerId = "") {
  return getSharedApiClient(ownerId).deleteChannel(channelId, ownerId);
}

export function syncChannel(channelId, ownerId = "", options = { forceSync: true }) {
  return getSharedApiClient(ownerId).syncChannel(channelId, ownerId, { forceSync: true, ...options });
}

export function uploadMedia(file, userId = "") {
  return getSharedApiClient(userId).uploadMedia(file, userId);
}

export function getCampaigns(options = { forceSync: false }) {
  return getSharedApiClient().getCampaigns({ forceSync: false, ...options });
}

export function resumeCampaign(campaignId, advertiserId = "", addBudget = 0) {
  return getSharedApiClient(advertiserId).resumeCampaign(campaignId, advertiserId, addBudget);
}

export function settleCampaign(campaignId, spentUsd, userId = "") {
  return getSharedApiClient(userId).settleCampaign(campaignId, spentUsd, userId);
}

export function fetchNotifications(telegramId) {
  return getSharedApiClient(telegramId).getNotifications(telegramId);
}

export function markNotificationsRead(userId = "") {
  return getSharedApiClient(userId).markNotificationsRead(userId);
}

export function markNotificationRead(notificationId, userId = "") {
  return getSharedApiClient(userId).markNotificationRead(notificationId, userId);
}

export function deleteNotification(notificationId, userId = "") {
  return getSharedApiClient(userId).deleteNotification(notificationId, userId);
}

export function clearNotifications(userId = "") {
  return getSharedApiClient(userId).clearNotifications(userId);
}

export function getSupportTickets(userId = "") {
  return getSharedApiClient(userId).getSupportTickets(userId);
}

export function sendSupportTicket(message, userId = "") {
  return getSharedApiClient(userId).sendSupportTicket(message, userId);
}

export function getAdminSupportTickets(adminKey = "") {
  return getSharedApiClient("", adminKey).getAdminSupportTickets(adminKey);
}

export function replySupportTicket(ticketId, reply, adminKey = "") {
  return getSharedApiClient("", adminKey).replySupportTicket(ticketId, reply, adminKey);
}

export function getAdminStats(adminKey = "") {
  return getSharedApiClient("", adminKey).getAdminStats(adminKey);
}

export function sendAdminBroadcast(message, adminKey = "") {
  return getSharedApiClient("", adminKey).sendAdminBroadcast(message, adminKey);
}

export function getAdminHealth(adminId = "", adminKey = "") {
  return getSharedApiClient(adminId, adminKey).getAdminHealth(adminId, adminKey);
}

export function getMaintenanceAdminState(adminKey = "", adminId = "") {
  return getSharedApiClient(adminId, adminKey).getMaintenanceAdminState(adminKey, adminId);
}

export function updateMaintenanceAdminState(payload = {}, adminKey = "", adminId = "") {
  return getSharedApiClient(adminId, adminKey).updateMaintenanceAdminState(payload, adminKey, adminId);
}

export function createBackup(adminId = "", adminKey = "") {
  return getSharedApiClient(adminId, adminKey).createBackup(adminId, adminKey);
}

export function fetchMyChannels(ownerTelegramId, options = { forceSync: false }) {
  return getSharedApiClient(ownerTelegramId).getMyChannels(ownerTelegramId, {
    forceSync: false,
    ...options
  });
}

export function fetchVerifiedChannels(params = {}) {
  const qs = buildQueryString(params);
  return requestApi(`/channels/verified${qs}`);
}

export function checkChannelDiscovery(userId, channelHint = "", options = { forceSync: false }) {
  return getSharedApiClient(userId).checkChannelDiscovery(userId, channelHint, {
    forceSync: false,
    ...options
  });
}

export function getDetectedChannels(userId, options = { forceSync: false }) {
  return getSharedApiClient(userId).getDetectedChannels(userId, { forceSync: false, ...options });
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
  return getSharedApiClient(advertiserTelegramId).getMyCampaigns(advertiserTelegramId, {
    forceSync: false,
    ...options
  });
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
  return getSharedApiClient(telegramId).fetchWalletOverview(telegramId, "", {
    forceSync: false,
    ...options
  });
}

export function fetchBudgetRewards(userId = "", options = { forceSync: false }) {
  return getSharedApiClient(userId).getBudgetRewards(userId, { forceSync: false, ...options });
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
  return getSharedApiClient(userId).fetchWalletOverview(userId, referredBy, {
    forceSync: false,
    ...options
  });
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
    body: JSON.stringify({ adminId: adminTelegramId, decision })
  });
}

export function fetchAdminOverview(adminKey) {
  return getSharedApiClient("", adminKey).fetchAdminOverview(adminKey);
}

export function reviewDeposit(adminKey, depositId, decision, adminNote = "") {
  return getSharedApiClient("", adminKey).reviewDeposit(adminKey, depositId, decision, adminNote);
}

export function updateWithdrawalStep(adminKey, withdrawalId, payload = {}) {
  return getSharedApiClient("", adminKey).updateWithdrawalStep(adminKey, withdrawalId, payload);
}
