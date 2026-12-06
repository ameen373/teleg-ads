const USER_ID_STORAGE_KEY = "tg_ads_uid";
const LEGACY_USER_ID_STORAGE_KEY = "telega_ads_uid";
const DEFAULT_REQUEST_TIMEOUT_MS = 15000;
const UPLOAD_REQUEST_TIMEOUT_MS = 30000;

const inflightGetRequests = new Map();

function getDefaultInitData() {
  try {
    return window?.Telegram?.WebApp?.initData || "";
  } catch {
    return "";
  }
}

function getSavedUserId() {
  try {
    const current = localStorage.getItem(USER_ID_STORAGE_KEY)?.trim();
    if (current) {
      return current;
    }
    const legacy = localStorage.getItem(LEGACY_USER_ID_STORAGE_KEY)?.trim() || "";
    if (legacy) {
      localStorage.setItem(USER_ID_STORAGE_KEY, legacy);
      return legacy;
    }
    return "";
  } catch {
    return "";
  }
}

function saveUserId(userId) {
  try {
    const normalized = String(userId || "").trim();
    if (normalized) {
      localStorage.setItem(USER_ID_STORAGE_KEY, normalized);
      localStorage.setItem(LEGACY_USER_ID_STORAGE_KEY, normalized);
    }
  } catch {
    // تجاهل أخطاء التخزين في حال عدم توفر localStorage
  }
}

function normalizeUserId(value, fallback = "") {
  return String(value || fallback || "").trim();
}

function buildUserIdHeader(userId) {
  const normalized = normalizeUserId(userId);
  return normalized ? { "x-user-id": normalized } : {};
}

function buildAdminKeyHeader(adminKey) {
  const normalized = String(adminKey || "").trim();
  return normalized ? { "x-admin-key": normalized } : {};
}

function createIdempotencyKey() {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return `tgads_${crypto.randomUUID()}`;
    }
  } catch {
    // fallback below
  }
  return `tgads_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function isMutatingMethod(method = "GET") {
  const upper = String(method || "GET").toUpperCase();
  return upper === "POST" || upper === "PUT" || upper === "PATCH" || upper === "DELETE";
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

function createTimeoutSignal(externalSignal, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("TG Ads request timed out"));
  }, timeoutMs);

  const onExternalAbort = () => {
    clearTimeout(timer);
    controller.abort(externalSignal?.reason || new Error("TG Ads request aborted"));
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    },
    isTimedOut: () => timedOut
  };
}

async function executeHttpRequest(url, options = {}, fallbackPrefix = "TG Ads Request failed") {
  const method = String(options.method || "GET").toUpperCase();
  const isFormData = options.body instanceof FormData;
  const timeoutMs =
    typeof options.timeoutMs === "number" && options.timeoutMs > 0
      ? options.timeoutMs
      : isFormData
        ? UPLOAD_REQUEST_TIMEOUT_MS
        : DEFAULT_REQUEST_TIMEOUT_MS;

  const headers = {
    ...(isFormData ? {} : { "Content-Type": "application/json" }),
    ...(isMutatingMethod(method) && !options.headers?.["Idempotency-Key"] && !options.headers?.["idempotency-key"]
      ? { "Idempotency-Key": createIdempotencyKey() }
      : {}),
    ...(options.headers || {})
  };

  Object.keys(headers).forEach((key) => {
    if (headers[key] === undefined || headers[key] === null || headers[key] === "") {
      delete headers[key];
    }
  });

  const { timeoutMs: _ignoredTimeout, dedupe: _ignoredDedupe, ...fetchOptions } = options;
  const { signal, cleanup, isTimedOut } = createTimeoutSignal(options.signal, timeoutMs);

  try {
    const response = await fetch(url, {
      ...fetchOptions,
      method,
      headers,
      signal
    });

    const rawText = await response.text().catch(() => "");
    let data = {};
    if (rawText) {
      try {
        data = JSON.parse(rawText);
      } catch {
        data = {};
      }
    }

    if (!response.ok) {
      throw new Error(data?.error || data?.message || `${fallbackPrefix} (${response.status})`);
    }
    return data;
  } catch (error) {
    if (isTimedOut()) {
      throw new Error(`${fallbackPrefix}: انتهت مهلة الاتصال بالخادم`);
    }
    const message = error instanceof Error ? error.message : String(error || fallbackPrefix);
    throw error instanceof Error ? error : new Error(message);
  } finally {
    cleanup();
  }
}

async function executeDedupedGet(dedupeKey, executor) {
  if (inflightGetRequests.has(dedupeKey)) {
    return inflightGetRequests.get(dedupeKey);
  }
  const promise = Promise.resolve()
    .then(executor)
    .finally(() => {
      inflightGetRequests.delete(dedupeKey);
    });
  inflightGetRequests.set(dedupeKey, promise);
  return promise;
}

export async function requestApi(path, options = {}) {
  const rawPath = String(path || "");
  const normalizedPath = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  const liveInitData = getDefaultInitData();
  const initData = options.initData || liveInitData;
  const method = String(options.method || "GET").toUpperCase();

  const mergedOptions = {
    ...options,
    method,
    headers: {
      ...(initData ? { "X-Telegram-Init-Data": initData } : {}),
      ...(options.headers || {})
    }
  };

  const url = `/api${normalizedPath}`;
  if (method === "GET" && options.dedupe !== false && !options.signal) {
    const authMarker = mergedOptions.headers["x-user-id"] || mergedOptions.headers["x-admin-key"] || "";
    return executeDedupedGet(`${method}:${url}:${authMarker}`, () =>
      executeHttpRequest(url, mergedOptions, "TG Ads Request failed")
    );
  }

  return executeHttpRequest(url, mergedOptions, "TG Ads Request failed");
}

export class ApiService {
  constructor(initData = "", options = {}) {
    this.initData = initData || getDefaultInitData() || "";
    this.baseUrl = String(options.baseUrl || "/api").replace(/\/+$/, "");
    this.defaultUserId = options.userId ? String(options.userId).trim() : "";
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
    const method = String(options.method || "GET").toUpperCase();

    try {
      const mergedOptions = {
        ...options,
        method,
        headers: {
          ...(effectiveInitData ? { "X-Telegram-Init-Data": effectiveInitData } : {}),
          ...buildUserIdHeader(this.defaultUserId),
          ...buildAdminKeyHeader(this.defaultAdminKey),
          ...(options.headers || {})
        }
      };

      if (method === "GET" && options.dedupe !== false && !options.signal) {
        const authMarker =
          mergedOptions.headers["x-user-id"] || mergedOptions.headers["x-admin-key"] || "";
        return await executeDedupedGet(`${method}:${fullUrl}:${authMarker}`, () =>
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

  getMeta(options = {}) {
    return this.request("/meta", options);
  }

  syncUser(userPayload = {}, options = {}) {
    const uid = this.resolveUserId(userPayload?.userId || userPayload?.telegramId || userPayload?.id);
    return this.request("/auth/sync", {
      ...options,
      method: "POST",
      headers: {
        ...buildUserIdHeader(uid),
        ...(options.headers || {})
      },
      body: JSON.stringify(userPayload)
    });
  }

  async initUser(userIdOrTelegramUser, extra = {}) {
    const isTgObject = Boolean(userIdOrTelegramUser && typeof userIdOrTelegramUser === "object");
    const resolvedUserId = this.resolveUserId(
      isTgObject ? userIdOrTelegramUser?.id : userIdOrTelegramUser
    );

    if (resolvedUserId) {
      this.defaultUserId = resolvedUserId;
      saveUserId(resolvedUserId);
    }

    const payload = isTgObject
      ? {
          ...(resolvedUserId ? { userId: resolvedUserId } : {}),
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
      ...options,
      dedupe: options?.forceSync === true ? false : options?.dedupe,
      headers: {
        ...buildUserIdHeader(resolvedUserId),
        ...(options?.headers || {})
      }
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
    return this.request(`/channels${qs}`, {
      dedupe: options?.forceSync === true ? false : options?.dedupe
    });
  }

  addChannel(usernameOrPayload) {
    const body =
      usernameOrPayload && typeof usernameOrPayload === "object"
        ? usernameOrPayload
        : { username: usernameOrPayload };
    const ownerId = this.resolveUserId(body?.ownerTelegramId || body?.ownerId || body?.userId);
    return this.request("/channels", {
      method: "POST",
      headers: buildUserIdHeader(ownerId),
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
      dedupe: options?.forceSync === true ? false : options?.dedupe,
      headers: {
        ...buildUserIdHeader(resolvedOwnerId),
        ...(options?.headers || {})
      }
    });
  }

  checkChannelDiscovery(userId = "", channelHint = "") {
    const resolvedUserId = this.resolveUserId(userId);
    const qs = buildQueryString({ userId: resolvedUserId, channel: channelHint });

    return this.request(`/channels/detected${qs}`, {
      dedupe: false,
      headers: buildUserIdHeader(resolvedUserId)
    });
  }

  getDetectedChannels(userId = "") {
    const resolvedUserId = this.resolveUserId(userId);
    const qs = buildQueryString({ userId: resolvedUserId });
    return this.request(`/channels/detected${qs}`, {
      dedupe: false,
      headers: buildUserIdHeader(resolvedUserId)
    });
  }

  configureChannel(payload = {}) {
    const resolvedUserId = this.resolveUserId(payload?.ownerId || payload?.ownerTelegramId || payload?.userId);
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
      body: fd,
      timeoutMs: UPLOAD_REQUEST_TIMEOUT_MS
    });
  }

  getCampaigns(options = { forceSync: false }) {
    const qs = buildQueryString(resolveForceSyncParam(options));
    return this.request(`/campaigns${qs}`, {
      dedupe: options?.forceSync === true ? false : options?.dedupe
    });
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
      dedupe: options?.forceSync === true ? false : options?.dedupe,
      headers: {
        ...buildUserIdHeader(resolvedId),
        ...(options?.headers || {})
      }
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

  settleCampaign(campaignId, spentUsd, advertiserId = "") {
    const resolvedId = this.resolveUserId(advertiserId);
    const body = spentUsd !== undefined ? { spentUsd } : {};
    return this.request(`/campaigns/${encodeURIComponent(String(campaignId ?? ""))}/settle`, {
      method: "POST",
      headers: buildUserIdHeader(resolvedId),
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
      dedupe: options?.forceSync === true ? false : options?.dedupe,
      headers: {
        ...buildUserIdHeader(resolvedUserId),
        ...(options?.headers || {})
      }
    });
  }

  getBudgetRewards(userId = "", options = { forceSync: false }) {
    const resolvedUserId = this.resolveUserId(userId);
    const qs = buildQueryString({
      userId: resolvedUserId,
      ...resolveForceSyncParam(options)
    });
    return this.request(`/wallet/budget-rewards${qs}`, {
      dedupe: options?.forceSync === true ? false : options?.dedupe,
      headers: {
        ...buildUserIdHeader(resolvedUserId),
        ...(options?.headers || {})
      }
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

  fetchReferrals(userId) {
    const resolvedUserId = this.resolveUserId(userId);
    const qs = buildQueryString({ userId: resolvedUserId });

    return this.request(`/referrals${qs}`, {
      headers: buildUserIdHeader(resolvedUserId)
    });
  }

  // ==================== TG Ads Admin ====================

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
    if (resolvedAdminKey) {
      this.defaultAdminKey = resolvedAdminKey;
    }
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
