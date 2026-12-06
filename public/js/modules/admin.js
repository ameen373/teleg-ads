import { showToast } from "/js/modules/ui.js";
import { api } from "/js/modules/api.js";

const ADMIN_SESSION_STORAGE_KEY = "telega_ads_admin_unlocked";
const ADMIN_OWNER_ID = "8510035364";

let activeAdminTelegramId = "";
let activeAdminKey = "";
let isAdminVerifiedOnServer = false;

function normalizeAdminId(val) {
  return String(val ?? "").trim();
}

function normalizeAdminKey(val) {
  return String(val ?? "").trim();
}

function getStoredAdminKey() {
  try {
    return (
      sessionStorage.getItem("telega_ads_admin_key")?.trim() ||
      localStorage.getItem("telega_ads_admin_key")?.trim() ||
      ""
    );
  } catch {
    return "";
  }
}

function persistAdminKey(key) {
  const clean = normalizeAdminKey(key);
  try {
    if (clean) {
      sessionStorage.setItem("telega_ads_admin_key", clean);
      localStorage.setItem("telega_ads_admin_key", clean);
    } else {
      sessionStorage.removeItem("telega_ads_admin_key");
      localStorage.removeItem("telega_ads_admin_key");
    }
  } catch {
    // تجاهل أخطاء التخزين
  }
}

function setAdminUnlockedState(unlocked) {
  const section = document.getElementById("section-admin");
  const navBtn = document.getElementById("nav-admin-btn");
  const isOwner = Boolean(unlocked && isAdminVerifiedOnServer);

  if (section) {
    section.classList.toggle("hidden-admin", !isOwner);
    section.classList.toggle("owner-unlocked", isOwner);
    if (!isOwner && section.classList.contains("active")) {
      section.classList.remove("active");
    }
  }

  if (navBtn) {
    navBtn.classList.toggle("hidden", !isOwner);
    navBtn.classList.toggle("hidden-admin", !isOwner);
    navBtn.disabled = !isOwner;
  }

  try {
    if (isOwner) {
      sessionStorage.setItem(ADMIN_SESSION_STORAGE_KEY, "1");
    } else {
      sessionStorage.removeItem(ADMIN_SESSION_STORAGE_KEY);
    }
  } catch {
    // تجاهل أخطاء التخزين
  }
}

export function isCurrentUserAdminOwner(telegramId = "") {
  const candidate = normalizeAdminId(
    telegramId ||
      activeAdminTelegramId ||
      window.Telegram?.WebApp?.initDataUnsafe?.user?.id ||
      ""
  );
  return candidate === ADMIN_OWNER_ID && isAdminVerifiedOnServer;
}

export function setCurrentAdminContext(telegramId = "", adminKey = "") {
  const cleanId = normalizeAdminId(telegramId);
  if (cleanId) {
    activeAdminTelegramId = cleanId;
  }
  const cleanKey = normalizeAdminKey(adminKey);
  if (cleanKey) {
    activeAdminKey = cleanKey;
    persistAdminKey(cleanKey);
  }
}

function resolveAdminId(fallbackId = "") {
  return normalizeAdminId(
    fallbackId ||
      activeAdminTelegramId ||
      window.Telegram?.WebApp?.initDataUnsafe?.user?.id ||
      ""
  );
}

function resolveAdminKey(fallbackKey = "") {
  return normalizeAdminKey(fallbackKey || activeAdminKey || getStoredAdminKey());
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function getAuthHeaders(adminId = "", adminKey = "") {
  const headers = { "Content-Type": "application/json" };
  const uid = resolveAdminId(adminId);
  const key = resolveAdminKey(adminKey);
  try {
    const initData = window.Telegram?.WebApp?.initData;
    if (initData) {
      headers["X-Telegram-Init-Data"] = initData;
      headers["x-telegram-init-data"] = initData;
    }
  } catch {
    // تجاهل أخطاء الوصول إلى Telegram WebApp
  }
  if (uid) {
    headers["x-user-id"] = uid;
  }
  if (key) {
    headers["x-admin-key"] = key;
  }
  return headers;
}

function formatMoney(val) {
  const num = Number(val);
  return `$${(Number.isFinite(num) ? Math.round(num * 100) / 100 : 0).toFixed(2)}`;
}

function renderStats(stats = {}) {
  const grid = document.getElementById("adminStatsGrid");
  if (!grid) return;

  const cards = [
    { label: "المستخدمون", value: stats.usersCount ?? stats.totalUsers ?? 0 },
    { label: "القنوات المعتمدة", value: stats.approvedChannelsCount ?? stats.approvedChannels ?? 0 },
    { label: "قنوات بانتظار المراجعة", value: stats.pendingChannelsCount ?? stats.pendingChannels ?? 0 },
    { label: "الحملات النشطة", value: stats.activeCampaignsCount ?? stats.activeCampaigns ?? 0 },
    { label: "إيداعات معلقة", value: stats.pendingDepositsCount ?? stats.pendingDeposits ?? 0 },
    { label: "سحوبات قيد التنفيذ", value: stats.openWithdrawalsCount ?? stats.openWithdrawals ?? 0 },
    { label: "إجمالي الإيداعات المعتمدة", value: formatMoney(stats.approvedDepositsUsd ?? stats.totalDepositsUsd ?? 0) },
    { label: "إجمالي السحوبات المكتملة", value: formatMoney(stats.completedWithdrawalsUsd ?? stats.totalWithdrawalsUsd ?? 0) }
  ];

  grid.innerHTML = cards
    .map(
      (c) => `
      <div class="stat-card">
        <div class="stat-label">${escapeHtml(c.label)}</div>
        <div class="stat-value">${escapeHtml(String(c.value))}</div>
      </div>
    `
    )
    .join("");
}

function renderPendingChannels(channels = [], adminId = "") {
  const container = document.getElementById("adminPendingChannelsList");
  if (!container) return;

  if (!Array.isArray(channels) || channels.length === 0) {
    container.innerHTML = `<p class="muted-note">لا توجد قنوات بانتظار المراجعة في TG Ads حالياً.</p>`;
    return;
  }

  container.innerHTML = channels
    .map((ch) => {
      const id = escapeHtml(String(ch.id ?? ""));
      const title = escapeHtml(String(ch.title || ch.username || ch.chatId || "قناة"));
      const username = ch.username ? `@${escapeHtml(String(ch.username).replace(/^@/, ""))}` : "";
      const subs = Number(ch.subscribers || 0).toLocaleString();
      const cpm = formatMoney(ch.cpmPrice ?? 1);
      const ownerId = escapeHtml(String(ch.ownerId || ch.ownerTelegramId || ""));

      return `
        <div class="list-item" data-channel-id="${id}">
          <div class="item-top">
            <div>
              <strong>${title}</strong> ${username ? `<span class="muted-label">${username}</span>` : ""}
              <div class="muted-label" style="font-size:0.8rem;margin-top:2px;">
                المشتركون: ${subs} • CPM: ${cpm} • المالك: <code>${ownerId}</code>
              </div>
            </div>
            <span class="badge pending">pending_admin</span>
          </div>
          <div class="row-gap" style="margin-top:8px;gap:8px;">
            <button type="button" class="btn btn-primary btn-sm admin-ch-decision" data-id="${id}" data-decision="approve">
              ✓ اعتماد القناة
            </button>
            <button type="button" class="btn btn-secondary btn-sm admin-ch-decision" data-id="${id}" data-decision="reject">
              ✕ رفض القناة
            </button>
          </div>
        </div>
      `;
    })
    .join("");

  container.querySelectorAll(".admin-ch-decision").forEach((btn) => {
    if (btn.dataset.bound) return;
    btn.dataset.bound = "true";
    btn.addEventListener("click", async () => {
      const channelId = btn.getAttribute("data-id");
      const decision = btn.getAttribute("data-decision");
      if (!channelId || !decision) return;
      btn.disabled = true;
      try {
        await decidePendingChannel(channelId, decision, adminId);
        showToast(decision === "approve" ? "تم اعتماد القناة بنجاح" : "تم رفض القناة");
        await refreshAdminDashboard(adminId);
      } catch (err) {
        showToast(err?.message || "تعذر تنفيذ القرار");
      } finally {
        btn.disabled = false;
      }
    });
  });
}

function renderDepositsQueue(deposits = [], adminId = "") {
  const container = document.getElementById("adminDepositsList");
  if (!container) return;

  if (!Array.isArray(deposits) || deposits.length === 0) {
    container.innerHTML = `<p class="muted-note">لا توجد طلبات إيداع للمراجعة حالياً.</p>`;
    return;
  }

  container.innerHTML = deposits
    .map((dep) => {
      const id = escapeHtml(String(dep.id ?? ""));
      const amount = formatMoney(dep.amountUsd ?? dep.amount ?? 0);
      const txid = escapeHtml(String(dep.txid || dep.txHash || ""));
      const status = escapeHtml(String(dep.status || "pending"));
      const uid = escapeHtml(String(dep.userId || dep.telegramId || ""));
      const isPending = status === "pending";

      return `
        <div class="list-item" data-deposit-id="${id}">
          <div class="item-top">
            <div>
              <strong>${amount}</strong> • مستخدم: <code>${uid}</code>
              <div class="muted-label" style="font-size:0.8rem;margin-top:2px;">
                TXID: <code>${txid}</code>
              </div>
            </div>
            <span class="badge ${status}">${status}</span>
          </div>
          ${
            isPending
              ? `
                <div class="row-gap" style="margin-top:8px;gap:8px;">
                  <button type="button" class="btn btn-primary btn-sm admin-dep-review" data-id="${id}" data-decision="approve">
                    ✓ تأكيد الإيداع
                  </button>
                  <button type="button" class="btn btn-secondary btn-sm admin-dep-review" data-id="${id}" data-decision="reject">
                    ✕ رفض الإيداع
                  </button>
                </div>
              `
              : ""
          }
        </div>
      `;
    })
    .join("");

  container.querySelectorAll(".admin-dep-review").forEach((btn) => {
    if (btn.dataset.bound) return;
    btn.dataset.bound = "true";
    btn.addEventListener("click", async () => {
      const depositId = btn.getAttribute("data-id");
      const decision = btn.getAttribute("data-decision");
      if (!depositId || !decision) return;
      btn.disabled = true;
      try {
        await reviewDepositRequest(depositId, decision, "", adminId);
        showToast(decision === "approve" ? "تم تأكيد الإيداع وإضافة الرصيد" : "تم رفض طلب الإيداع");
        await refreshAdminDashboard(adminId);
      } catch (err) {
        showToast(err?.message || "تعذر مراجعة الإيداع");
      } finally {
        btn.disabled = false;
      }
    });
  });
}

function renderWithdrawalsQueue(withdrawals = [], adminId = "") {
  const container = document.getElementById("adminWithdrawalsList");
  if (!container) return;

  if (!Array.isArray(withdrawals) || withdrawals.length === 0) {
    container.innerHTML = `<p class="muted-note">لا توجد طلبات سحب حالياً.</p>`;
    return;
  }

  container.innerHTML = withdrawals
    .map((wd) => {
      const id = escapeHtml(String(wd.id ?? ""));
      const amount = formatMoney(wd.amountUsd ?? wd.amount ?? 0);
      const net = formatMoney(wd.netAmountUsd ?? 0);
      const addr = escapeHtml(String(wd.trc20Address || wd.trc20WalletAddress || ""));
      const status = escapeHtml(String(wd.status || "pending"));
      const step = escapeHtml(String(wd.step || "submitted"));
      const isDone = status === "completed" || status === "rejected";

      return `
        <div class="list-item" data-withdrawal-id="${id}">
          <div class="item-top">
            <div>
              <strong>${amount}</strong> (الصافي: <strong>${net}</strong>) • المرحلة: <span class="pill">${step}</span>
              <div class="muted-label" style="font-size:0.8rem;margin-top:2px;">
                TRC20: <code>${addr}</code>
              </div>
            </div>
            <span class="badge ${status}">${status}</span>
          </div>
          ${
            !isDone
              ? `
                <div class="row-gap" style="margin-top:8px;gap:8px;flex-wrap:wrap;">
                  <button type="button" class="btn btn-secondary btn-sm admin-wd-step" data-id="${id}" data-step="under_review" data-status="processing">
                    مراجعة أمنية
                  </button>
                  <button type="button" class="btn btn-secondary btn-sm admin-wd-step" data-id="${id}" data-step="trc20_broadcast" data-status="processing">
                    إرسال TRC20
                  </button>
                  <button type="button" class="btn btn-primary btn-sm admin-wd-step" data-id="${id}" data-step="completed" data-status="completed">
                    ✓ إتمام السحب
                  </button>
                  <button type="button" class="btn btn-ghost btn-sm admin-wd-step" data-id="${id}" data-step="rejected" data-status="rejected">
                    ✕ رفض وإرجاع
                  </button>
                </div>
              `
              : ""
          }
        </div>
      `;
    })
    .join("");

  container.querySelectorAll(".admin-wd-step").forEach((btn) => {
    if (btn.dataset.bound) return;
    btn.dataset.bound = "true";
    btn.addEventListener("click", async () => {
      const withdrawalId = btn.getAttribute("data-id");
      const step = btn.getAttribute("data-step");
      const status = btn.getAttribute("data-status");
      if (!withdrawalId) return;
      btn.disabled = true;
      try {
        await updateWithdrawalStepRequest(withdrawalId, { step, status }, adminId);
        showToast("تم تحديث حالة طلب السحب");
        await refreshAdminDashboard(adminId);
      } catch (err) {
        showToast(err?.message || "تعذر تحديث طلب السحب");
      } finally {
        btn.disabled = false;
      }
    });
  });
}

function renderSupportTicketsAdmin(tickets = [], adminId = "") {
  const container = document.getElementById("adminSupportTicketsList");
  if (!container) return;

  if (!Array.isArray(tickets) || tickets.length === 0) {
    container.innerHTML = `<p class="muted-note">لا توجد رسائل دعم حالياً.</p>`;
    return;
  }

  container.innerHTML = tickets
    .map((tItem) => {
      const id = escapeHtml(String(tItem.id ?? ""));
      const uid = escapeHtml(String(tItem.userId || tItem.telegramId || ""));
      const msg = escapeHtml(String(tItem.message || ""));
      const reply = tItem.reply ? escapeHtml(String(tItem.reply)) : "";

      return `
        <div class="list-item" data-ticket-id="${id}">
          <div class="item-top">
            <strong>مستخدم: <code>${uid}</code></strong>
            <span class="pill">${reply ? "تم الرد" : "بانتظار الرد"}</span>
          </div>
          <p class="hint-text" style="margin-top:6px;white-space:pre-wrap;">${msg}</p>
          ${reply ? `<div class="muted-label" style="margin-top:4px;">الرد السابق: ${reply}</div>` : ""}
          <div class="row-gap" style="margin-top:8px;gap:8px;">
            <input type="text" class="modern-input input-sm admin-ticket-reply-input" placeholder="اكتب الرد..." />
            <button type="button" class="btn btn-primary btn-sm admin-ticket-reply-btn" data-id="${id}">
              إرسال الرد
            </button>
          </div>
        </div>
      `;
    })
    .join("");

  container.querySelectorAll(".admin-ticket-reply-btn").forEach((btn) => {
    if (btn.dataset.bound) return;
    btn.dataset.bound = "true";
    btn.addEventListener("click", async () => {
      const ticketId = btn.getAttribute("data-id");
      const card = btn.closest("[data-ticket-id]");
      const inputEl = card?.querySelector(".admin-ticket-reply-input");
      const replyText = inputEl?.value?.trim() || "";
      if (!ticketId || !replyText) {
        showToast("يرجى كتابة نص الرد أولاً");
        return;
      }
      btn.disabled = true;
      try {
        await replyToSupportTicket(ticketId, replyText, adminId);
        if (inputEl) inputEl.value = "";
        showToast("تم إرسال الرد بنجاح");
        await refreshAdminDashboard(adminId);
      } catch (err) {
        showToast(err?.message || "تعذر إرسال الرد");
      } finally {
        btn.disabled = false;
      }
    });
  });
}

async function adminFetchJson(path, options = {}, adminId = "", adminKey = "") {
  const headers = {
    ...getAuthHeaders(adminId, adminKey),
    ...(options.headers || {})
  };
  const resp = await fetch(`/api${path}`, {
    ...options,
    headers
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data?.error || data?.message || `Admin request failed (${resp.status})`);
  }
  return data;
}

export async function decidePendingChannel(channelId, decision, adminId = "") {
  const uid = resolveAdminId(adminId);
  return adminFetchJson(
    `/admin/channels/${encodeURIComponent(String(channelId))}/decision`,
    {
      method: "POST",
      body: JSON.stringify({ adminId: uid, adminTelegramId: uid, decision })
    },
    uid
  );
}

export async function reviewDepositRequest(depositId, decision, adminNote = "", adminId = "") {
  const uid = resolveAdminId(adminId);
  return adminFetchJson(
    `/admin/deposits/${encodeURIComponent(String(depositId))}/review`,
    {
      method: "POST",
      body: JSON.stringify({ adminId: uid, decision, adminNote })
    },
    uid
  );
}

export async function updateWithdrawalStepRequest(withdrawalId, payload = {}, adminId = "") {
  const uid = resolveAdminId(adminId);
  return adminFetchJson(
    `/admin/withdrawals/${encodeURIComponent(String(withdrawalId))}/step`,
    {
      method: "POST",
      body: JSON.stringify({ adminId: uid, ...payload })
    },
    uid
  );
}

export async function replyToSupportTicket(ticketId, reply, adminId = "") {
  const uid = resolveAdminId(adminId);
  if (typeof api?.replySupportTicket === "function") {
    return api.replySupportTicket(ticketId, reply);
  }
  return adminFetchJson(
    `/admin/support/${encodeURIComponent(String(ticketId))}/reply`,
    {
      method: "POST",
      body: JSON.stringify({ adminId: uid, reply })
    },
    uid
  );
}

export async function refreshAdminDashboard(adminId = "", adminKey = "") {
  const uid = resolveAdminId(adminId);
  const key = resolveAdminKey(adminKey);

  try {
    const query = uid ? `?adminId=${encodeURIComponent(uid)}` : "";
    const [overviewRes, pendingChRes, ticketsRes] = await Promise.all([
      adminFetchJson(`/admin/overview${query}`, { method: "GET" }, uid, key).catch(() => null),
      adminFetchJson(`/admin/channels/pending${query}`, { method: "GET" }, uid, key).catch(
        () => ({ channels: [] })
      ),
      adminFetchJson(`/admin/support${query}`, { method: "GET" }, uid, key).catch(() => ({
        tickets: []
      }))
    ]);

    if (!overviewRes) {
      isAdminVerifiedOnServer = false;
      setAdminUnlockedState(false);
      return null;
    }

    isAdminVerifiedOnServer = true;
    setAdminUnlockedState(true);

    renderStats(overviewRes.stats || overviewRes);
    renderPendingChannels(pendingChRes?.channels || overviewRes.pendingChannels || [], uid);
    renderDepositsQueue(overviewRes.pendingDeposits || overviewRes.deposits || [], uid);
    renderWithdrawalsQueue(overviewRes.withdrawals || [], uid);
    renderSupportTicketsAdmin(ticketsRes?.tickets || overviewRes.supportTickets || [], uid);

    return overviewRes;
  } catch (err) {
    isAdminVerifiedOnServer = false;
    setAdminUnlockedState(false);
    showToast(err?.message || "تعذر تحميل لوحة إدارة TG Ads");
    return null;
  }
}

export function initAdminModule(options = {}) {
  if (options?.userId) {
    activeAdminTelegramId = normalizeAdminId(options.userId);
  }
  if (options?.adminKey) {
    activeAdminKey = normalizeAdminKey(options.adminKey);
    persistAdminKey(activeAdminKey);
  }

  isAdminVerifiedOnServer = false;
  setAdminUnlockedState(false);

  const refreshBtn = document.getElementById("btn-admin-refresh");
  if (refreshBtn && !refreshBtn.dataset.bound) {
    refreshBtn.dataset.bound = "true";
    refreshBtn.addEventListener("click", async () => {
      await refreshAdminDashboard(resolveAdminId(), resolveAdminKey());
    });
  }

  const broadcastForm = document.getElementById("adminBroadcastForm");
  if (broadcastForm && !broadcastForm.dataset.bound) {
    broadcastForm.dataset.bound = "true";
    broadcastForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!isCurrentUserAdminOwner()) {
        showToast("صلاحية إدارة TG Ads غير مفعلة");
        return;
      }
      const textarea = document.getElementById("adminBroadcastMessage");
      const message = textarea?.value?.trim() || "";
      if (!message) {
        showToast("يرجى كتابة نص الرسالة الجماعية");
        return;
      }
      const submitBtn = broadcastForm.querySelector('button[type="submit"]');
      if (submitBtn) submitBtn.disabled = true;
      try {
        await adminFetchJson(
          "/admin/broadcast",
          {
            method: "POST",
            body: JSON.stringify({
              adminId: resolveAdminId(),
              message
            })
          },
          resolveAdminId(),
          resolveAdminKey()
        );
        if (textarea) textarea.value = "";
        showToast("تم إرسال البث الجماعي لمستخدمي TG Ads بنجاح");
      } catch (err) {
        showToast(err?.message || "تعذر إرسال البث الجماعي");
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });
  }

  const backupBtn = document.getElementById("btn-admin-backup");
  if (backupBtn && !backupBtn.dataset.bound) {
    backupBtn.dataset.bound = "true";
    backupBtn.addEventListener("click", async () => {
      if (!isCurrentUserAdminOwner()) return;
      backupBtn.disabled = true;
      try {
        await adminFetchJson(
          "/admin/backup",
          {
            method: "POST",
            body: JSON.stringify({ adminId: resolveAdminId() })
          },
          resolveAdminId(),
          resolveAdminKey()
        );
        showToast("تم إنشاء نسخة احتياطية بنجاح");
      } catch (err) {
        showToast(err?.message || "تعذر إنشاء النسخة الاحتياطية");
      } finally {
        backupBtn.disabled = false;
      }
    });
  }

  return {
    refresh: (uid = "", key = "") => refreshAdminDashboard(uid, key),
    setAdminContext: setCurrentAdminContext,
    isAdminOwner: isCurrentUserAdminOwner
  };
}
