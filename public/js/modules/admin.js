import { showToast, showOnlyPanel, activateSection } from "/js/modules/ui.js";
import {
  requestApi,
  fetchPendingAdminChannels,
  decidePendingChannel,
  fetchAdminOverview,
  reviewDeposit,
  updateWithdrawalStep
} from "/js/modules/api.js";

const WITHDRAWAL_STEPS = [
  "submitted",
  "under_review",
  "trc20_broadcast",
  "completed"
];

let verifiedAdminId = null;
let verifiedAdminKey = "";
let isAdminVerified = false;
let adminVerifyInFlight = null;

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function getAdminKeyInput() {
  const input =
    document.getElementById("admin-secret-key-input") ||
    document.getElementById("adminKeyInput");
  return String(input?.value || verifiedAdminKey || "").trim();
}

function setAdminKeyValue(val) {
  const clean = String(val || "").trim();
  verifiedAdminKey = clean;
  const input =
    document.getElementById("admin-secret-key-input") ||
    document.getElementById("adminKeyInput");
  if (input && input.value !== clean) {
    input.value = clean;
  }
}

function hasAdminCredentials() {
  return Boolean(verifiedAdminId || getAdminKeyInput());
}

function lockAdminSurface() {
  isAdminVerified = false;
  verifiedAdminId = null;

  const adminSection = document.getElementById("section-admin");
  const adminNavBtn = document.getElementById("nav-admin-btn");
  const adminPanel = document.getElementById("admin-panel");

  if (adminSection) {
    adminSection.classList.add("hidden-admin");
    adminSection.classList.remove("owner-unlocked", "active-view", "active");
  }
  if (adminNavBtn) {
    adminNavBtn.classList.add("hidden-admin");
    adminNavBtn.classList.remove("active");
    adminNavBtn.setAttribute("aria-hidden", "true");
    adminNavBtn.style.display = "none";
  }
  if (adminPanel) {
    adminPanel.classList.add("hidden");
  }

  const activeNav = document.querySelector(".bottom-nav .nav-item.active");
  if (!activeNav || activeNav.getAttribute("data-target") === "section-admin") {
    activateSection("account");
  }
}

function unlockAdminSurface(adminId = null) {
  if (adminId) {
    verifiedAdminId = String(adminId);
  }
  isAdminVerified = true;

  const adminSection = document.getElementById("section-admin");
  const adminNavBtn = document.getElementById("nav-admin-btn");

  if (adminSection) {
    adminSection.classList.remove("hidden-admin");
    adminSection.classList.add("owner-unlocked");
  }
  if (adminNavBtn) {
    adminNavBtn.classList.remove("hidden-admin");
    adminNavBtn.removeAttribute("aria-hidden");
    adminNavBtn.style.display = "";
  }
}

async function verifyAdminSessionWithBackend(candidateAdminId = null, candidateKey = "") {
  if (adminVerifyInFlight) {
    return adminVerifyInFlight;
  }

  adminVerifyInFlight = (async () => {
    const keyToUse = String(candidateKey || getAdminKeyInput() || "").trim();
    const uidToUse = candidateAdminId || verifiedAdminId || "";
    const headers = {};
    if (keyToUse) headers["x-admin-key"] = keyToUse;
    if (uidToUse) headers["x-user-id"] = String(uidToUse);

    if (!headers["x-admin-key"] && !headers["x-user-id"]) {
      const initData = window?.Telegram?.WebApp?.initData;
      if (!initData) {
        return { ok: false, adminId: null };
      }
    }

    try {
      const query = uidToUse ? `?adminId=${encodeURIComponent(String(uidToUse))}` : "";
      const res = await requestApi(`/admin/overview${query}`, {
        method: "GET",
        headers
      });
      if (res && res.ok !== false && (res.stats || res.overview || res.deposits || res.withdrawals || res.channels || res.verified)) {
        if (keyToUse) setAdminKeyValue(keyToUse);
        const resolvedId = res.adminId || uidToUse || "verified_admin";
        unlockAdminSurface(resolvedId);
        return { ok: true, adminId: resolvedId, data: res };
      }
      return { ok: false, adminId: null };
    } catch {
      return { ok: false, adminId: null };
    } finally {
      adminVerifyInFlight = null;
    }
  })();

  return adminVerifyInFlight;
}

async function ensureVerifiedAdmin(candidateAdminId = null, { showError = false } = {}) {
  const keyNow = getAdminKeyInput();
  if (isAdminVerified && (!keyNow || keyNow === verifiedAdminKey)) {
    return verifiedAdminId || candidateAdminId || "verified_admin";
  }
  if (!hasAdminCredentials() && !window?.Telegram?.WebApp?.initData) {
    lockAdminSurface();
    if (showError) {
      showToast("وصول الإدارة مقيد — يلزم تحقق رسمي من الخادم");
    }
    return null;
  }

  const check = await verifyAdminSessionWithBackend(candidateAdminId, keyNow);
  if (check.ok) {
    return check.adminId;
  }

  lockAdminSurface();
  if (showError) {
    showToast("فشل التحقق من صلاحيات الإدارة في TG Ads");
  }
  return null;
}

export function initAdminModule(apiServiceOrCtx) {
  const isContextObj =
    apiServiceOrCtx &&
    typeof apiServiceOrCtx === "object" &&
    "api" in apiServiceOrCtx &&
    !("getPendingAdminChannels" in apiServiceOrCtx);

  const apiService = isContextObj ? apiServiceOrCtx.api : apiServiceOrCtx;
  const ctxObj = isContextObj ? apiServiceOrCtx : null;

  if (ctxObj?.adminKey) {
    setAdminKeyValue(ctxObj.adminKey);
  }
  if (apiService && typeof apiService.setAdminKey === "function" && verifiedAdminKey) {
    apiService.setAdminKey(verifiedAdminKey);
  }

  const adminSection = document.getElementById("section-admin");
  const adminNavBtn = document.getElementById("nav-admin-btn");
  const adminPanel = document.getElementById("admin-panel");
  const pendingListEl = document.getElementById("admin-pending-channels-list");
  const overviewBox = document.getElementById("admin-overview-box");
  const depositsListEl = document.getElementById("admin-deposits-list");
  const withdrawalsListEl = document.getElementById("admin-withdrawals-list");
  const supportListEl = document.getElementById("admin-support-list");
  const healthBox = document.getElementById("admin-health-box");
  const backupBox = document.getElementById("admin-backup-box");

  const panelsGroupSelector = "#section-admin .collapsible-panel";

  lockAdminSurface();

  function highlightAdminTopBtn(activeBtn) {
    [
      document.getElementById("btn-admin-open-channels"),
      document.getElementById("btn-admin-open-overview"),
      document.getElementById("btn-admin-open-support"),
      document.getElementById("btn-admin-open-system")
    ].forEach((btn) => {
      if (btn) btn.classList.toggle("active", btn === activeBtn);
    });
  }

  function resolveAdminId(explicitId) {
    if (explicitId) return String(explicitId);
    if (verifiedAdminId) return String(verifiedAdminId);
    if (ctxObj?.userId) return String(ctxObj.userId);
    if (apiService?.userId) return String(apiService.userId);
    return null;
  }

  function buildAdminAuthHeaders(adminId) {
    const headers = {};
    const key = getAdminKeyInput();
    if (key) {
      headers["x-admin-key"] = key;
      if (apiService && typeof apiService.setAdminKey === "function") {
        apiService.setAdminKey(key);
      }
    }
    if (adminId) {
      headers["x-user-id"] = String(adminId);
    }
    const initData = window?.Telegram?.WebApp?.initData;
    if (initData) {
      headers["X-Telegram-Init-Data"] = initData;
    }
    return headers;
  }

  async function renderPendingChannels(explicitAdminId) {
    const adminId = await ensureVerifiedAdmin(resolveAdminId(explicitAdminId), { showError: true });
    if (!adminId || !pendingListEl) return;

    try {
      const data =
        typeof apiService?.getPendingAdminChannels === "function"
          ? await apiService.getPendingAdminChannels(adminId)
          : await fetchPendingAdminChannels(adminId);
      const channels = Array.isArray(data?.channels) ? data.channels : [];

      if (!channels.length) {
        pendingListEl.innerHTML =
          '<div class="item-card"><p class="hint-text">لا توجد قنوات بانتظار المراجعة حالياً في TG Ads.</p></div>';
        return;
      }

      pendingListEl.innerHTML = channels
        .map((ch) => {
          const safeId = escapeHtml(ch?.id || "");
          const safeTitle = escapeHtml(ch?.title || ch?.username || ch?.chatId || "");
          const safeOwner = escapeHtml(ch?.ownerTelegramId || ch?.ownerId || "");
          const subs = Number(ch?.subscribers || 0).toLocaleString();
          const cpm = Number(ch?.cpmPrice || 1).toFixed(2);
          const safeLang = escapeHtml(ch?.language || "");
          const safeCat = escapeHtml(ch?.category || "");
          return `
            <div class="item-card">
              <div class="item-header">
                <strong>${safeTitle}</strong>
                <span class="pill">${subs} مشترك</span>
              </div>
              <p class="hint-text">المالك: <code>${safeOwner}</code> | السعر: $${cpm} | اللغة: ${safeLang} | التصنيف: ${safeCat}</p>
              <div class="row-gap mt-8">
                <button class="primary-btn btn-sm btn-decide-channel" data-id="${safeId}" data-decision="approved" type="button">✅ قبول</button>
                <button class="ghost-btn btn-sm btn-decide-channel" data-id="${safeId}" data-decision="rejected" type="button">❌ رفض</button>
              </div>
            </div>
          `;
        })
        .join("");

      pendingListEl.querySelectorAll(".btn-decide-channel").forEach((btn) => {
        if (btn.dataset.bound) return;
        btn.dataset.bound = "true";
        btn.addEventListener("click", async () => {
          const verifiedNow = await ensureVerifiedAdmin(adminId, { showError: true });
          if (!verifiedNow) return;

          const id = btn.getAttribute("data-id") || "";
          const decision = btn.getAttribute("data-decision") || "";
          btn.disabled = true;
          try {
            if (typeof apiService?.decideChannel === "function") {
              await apiService.decideChannel(id, verifiedNow, decision);
            } else {
              await decidePendingChannel(id, verifiedNow, decision);
            }
            showToast(decision === "approved" ? "تم اعتماد القناة بنجاح" : "تم رفض القناة");
            await renderPendingChannels(verifiedNow);
          } catch (err) {
            showToast(err?.message || "تعذر تحديث حالة القناة");
          } finally {
            btn.disabled = false;
          }
        });
      });
    } catch (err) {
      showToast(err?.message || "تعذر تحميل القنوات المعلقة");
    }
  }

  function renderDeposits(deposits) {
    if (!depositsListEl) return;
    if (!Array.isArray(deposits) || !deposits.length) {
      depositsListEl.innerHTML = '<div class="item-card"><p class="hint-text">لا توجد طلبات إيداع.</p></div>';
      return;
    }

    depositsListEl.innerHTML = deposits
      .map((d) => {
        const safeId = escapeHtml(d?.id || "");
        const safeUser = escapeHtml(d?.userId || "");
        const amount = Number(d?.amountUsd || 0).toFixed(2);
        const safeTxid = escapeHtml(d?.txid || "");
        const safeStatus = escapeHtml(d?.status || "");
        const isPending = d?.status === "pending_review" || d?.status === "submitted";
        return `
          <div class="item-card">
            <div class="item-header">
              <strong>$${amount} USDT</strong>
              <span class="status-pill status-${safeStatus}">${safeStatus}</span>
            </div>
            <p class="hint-text">المستخدم: <code>${safeUser}</code> | TXID: <code>${safeTxid}</code></p>
            ${
              isPending
                ? `
                  <div class="row-gap mt-8">
                    <input id="dep-note-${safeId}" type="text" placeholder="ملاحظة الإدارة (اختياري)" class="modern-input input-sm" />
                    <button class="primary-btn btn-sm btn-review-dep" data-id="${safeId}" data-decision="approve" type="button">تأكيد الشحن</button>
                    <button class="ghost-btn btn-sm btn-review-dep" data-id="${safeId}" data-decision="reject" type="button">رفض</button>
                  </div>
                `
                : ""
            }
          </div>
        `;
      })
      .join("");

    depositsListEl.querySelectorAll(".btn-review-dep").forEach((btn) => {
      if (btn.dataset.bound) return;
      btn.dataset.bound = "true";
      btn.addEventListener("click", async () => {
        const verifiedNow = await ensureVerifiedAdmin(null, { showError: true });
        if (!verifiedNow) return;

        const id = btn.getAttribute("data-id") || "";
        const decision = btn.getAttribute("data-decision") || "";
        const note = document.getElementById(`dep-note-${id}`)?.value?.trim() || "";
        btn.disabled = true;
        try {
          await reviewDeposit(getAdminKeyInput(), id, decision, note);
          showToast(decision === "approve" ? "تم تأكيد الإيداع وإضافة الرصيد" : "تم رفض طلب الإيداع");
          await renderAdminOverview();
        } catch (err) {
          showToast(err?.message || "تعذر مراجعة الإيداع");
        } finally {
          btn.disabled = false;
        }
      });
    });
  }

  function renderWithdrawals(withdrawals) {
    if (!withdrawalsListEl) return;
    if (!Array.isArray(withdrawals) || !withdrawals.length) {
      withdrawalsListEl.innerHTML = '<div class="item-card"><p class="hint-text">لا توجد طلبات سحب.</p></div>';
      return;
    }

    withdrawalsListEl.innerHTML = withdrawals
      .map((w) => {
        const safeId = escapeHtml(w?.id || "");
        const safeUser = escapeHtml(w?.userId || "");
        const amount = Number(w?.amountUsd || 0).toFixed(2);
        const netAmount = Number(w?.netAmountUsd || 0).toFixed(2);
        const safeAddr = escapeHtml(w?.trc20Address || "");
        const safeStatus = escapeHtml(w?.status || "");
        const safeStep = escapeHtml(w?.step || "submitted");
        const safeTxHash = escapeHtml(w?.txHash || "");
        const isDone = w?.status === "completed" || w?.status === "rejected";
        return `
          <div class="item-card">
            <div class="item-header">
              <strong>$${amount} (الصافي: $${netAmount})</strong>
              <span class="status-pill status-${safeStatus}">${safeStatus} — ${safeStep}</span>
            </div>
            <p class="hint-text">المستخدم: <code>${safeUser}</code> | TRC20: <code>${safeAddr}</code></p>
            ${
              !isDone
                ? `
                  <div class="row-gap mt-8" style="flex-wrap:wrap;">
                    <select id="wd-step-${safeId}" class="modern-input input-sm" style="max-width:170px;">
                      ${WITHDRAWAL_STEPS.map(
                        (s) => `<option value="${s}" ${w?.step === s ? "selected" : ""}>${s}</option>`
                      ).join("")}
                    </select>
                    <input id="wd-tx-${safeId}" type="text" placeholder="TRC20 TxHash (عند الإرسال/الإكمال)" value="${safeTxHash}" class="modern-input input-sm" style="max-width:210px;" />
                    <button class="primary-btn btn-sm btn-wd-step" data-id="${safeId}" type="button">تحديث المرحلة</button>
                    <button class="ghost-btn btn-sm btn-wd-reject" data-id="${safeId}" type="button">رفض وإرجاع الرصيد</button>
                  </div>
                `
                : ""
            }
          </div>
        `;
      })
      .join("");

    withdrawalsListEl.querySelectorAll(".btn-wd-step").forEach((btn) => {
      if (btn.dataset.bound) return;
      btn.dataset.bound = "true";
      btn.addEventListener("click", async () => {
        const verifiedNow = await ensureVerifiedAdmin(null, { showError: true });
        if (!verifiedNow) return;

        const id = btn.getAttribute("data-id") || "";
        const step = document.getElementById(`wd-step-${id}`)?.value;
        const txHash = document.getElementById(`wd-tx-${id}`)?.value?.trim() || "";
        btn.disabled = true;
        try {
          await updateWithdrawalStep(getAdminKeyInput(), id, { step, txHash });
          showToast("تم تحديث مرحلة السحب بنجاح");
          await renderAdminOverview();
        } catch (err) {
          showToast(err?.message || "تعذر تحديث مرحلة السحب");
        } finally {
          btn.disabled = false;
        }
      });
    });

    withdrawalsListEl.querySelectorAll(".btn-wd-reject").forEach((btn) => {
      if (btn.dataset.bound) return;
      btn.dataset.bound = "true";
      btn.addEventListener("click", async () => {
        const verifiedNow = await ensureVerifiedAdmin(null, { showError: true });
        if (!verifiedNow) return;

        const id = btn.getAttribute("data-id") || "";
        btn.disabled = true;
        try {
          await updateWithdrawalStep(getAdminKeyInput(), id, {
            reject: true,
            adminNote: "مرفوض من الإدارة وتم إرجاع الرصيد"
          });
          showToast("تم رفض طلب السحب وإرجاع الرصيد للمستخدم");
          await renderAdminOverview();
        } catch (err) {
          showToast(err?.message || "تعذر رفض طلب السحب");
        } finally {
          btn.disabled = false;
        }
      });
    });
  }

  async function renderAdminOverview() {
    const verifiedNow = await ensureVerifiedAdmin(null, { showError: true });
    if (!verifiedNow) return;

    const key = getAdminKeyInput();
    try {
      const data = await fetchAdminOverview(key);
      if (overviewBox && data?.stats) {
        const st = data.stats;
        overviewBox.innerHTML = `
          <div class="item-card">
            <p class="hint-text">
              المستخدمون: <strong>${Number(st.usersCount || 0).toLocaleString()}</strong> |
              القنوات المعتمدة: <strong>${Number(st.approvedChannelsCount || 0).toLocaleString()}</strong> |
              الحملات النشطة: <strong>${Number(st.activeCampaignsCount || 0).toLocaleString()}</strong>
            </p>
            <p class="hint-text">
              إيداعات بانتظار المراجعة: <strong>${Number(st.pendingDepositsCount || 0)}</strong> |
              سحوبات قيد التنفيذ: <strong>${Number(st.pendingWithdrawalsCount || 0)}</strong> |
              أرباح المنصة: <strong>$${Number(st.platformRevenueUsd || 0).toFixed(2)}</strong>
            </p>
          </div>
        `;
      }
      renderDeposits(data?.deposits || []);
      renderWithdrawals(data?.withdrawals || []);
    } catch (err) {
      showToast(err?.message || "تعذر تحميل نظرة الإدارة المالية");
    }
  }

  async function renderAdminSupportTickets() {
    const verifiedNow = await ensureVerifiedAdmin(null, { showError: true });
    if (!verifiedNow || !supportListEl) return;

    try {
      const res =
        typeof apiService?.getAdminSupportTickets === "function"
          ? await apiService.getAdminSupportTickets()
          : await requestApi("/admin/support", {
              headers: buildAdminAuthHeaders(verifiedNow)
            });
      const tickets = Array.isArray(res?.tickets) ? res.tickets : [];
      if (!tickets.length) {
        supportListEl.innerHTML =
          '<div class="item-card"><p class="hint-text">لا توجد تذاكر دعم فني حالياً في TG Ads.</p></div>';
        return;
      }

      supportListEl.innerHTML = tickets
        .map((tk) => {
          const safeId = escapeHtml(tk?.id || "");
          const safeUser = escapeHtml(tk?.userId || "");
          const safeStatus = escapeHtml(tk?.status || "open");
          const safeMsg = escapeHtml(tk?.message || "");
          const safeReply = escapeHtml(tk?.reply || "");
          return `
            <div class="item-card">
              <div class="item-header">
                <strong>تذكرة من: <code>${safeUser}</code></strong>
                <span class="status-pill status-${safeStatus}">${safeStatus}</span>
              </div>
              <p class="hint-text mt-8">${safeMsg}</p>
              ${
                tk?.reply
                  ? `<p class="hint-text"><strong>الرد الحالي:</strong> ${safeReply}</p>`
                  : ""
              }
              <div class="row-gap mt-8">
                <input id="support-reply-${safeId}" type="text" placeholder="اكتب رد الإدارة..." value="${safeReply}" class="modern-input input-sm" />
                <button class="primary-btn btn-sm btn-reply-support" data-id="${safeId}" type="button">إرسال الرد</button>
              </div>
            </div>
          `;
        })
        .join("");

      supportListEl.querySelectorAll(".btn-reply-support").forEach((btn) => {
        if (btn.dataset.bound) return;
        btn.dataset.bound = "true";
        btn.addEventListener("click", async () => {
          const reVerified = await ensureVerifiedAdmin(null, { showError: true });
          if (!reVerified) return;

          const id = btn.getAttribute("data-id") || "";
          const reply = document.getElementById(`support-reply-${id}`)?.value?.trim() || "";
          if (!reply) {
            showToast("يرجى كتابة نص الرد أولاً");
            return;
          }
          btn.disabled = true;
          try {
            if (typeof apiService?.replySupportTicket === "function") {
              await apiService.replySupportTicket(id, reply);
            } else {
              await requestApi(`/admin/support/${encodeURIComponent(id)}/reply`, {
                method: "POST",
                headers: buildAdminAuthHeaders(reVerified),
                body: JSON.stringify({ reply })
              });
            }
            showToast("تم إرسال رد الإدارة بنجاح");
            await renderAdminSupportTickets();
          } catch (err) {
            showToast(err?.message || "تعذر إرسال الرد");
          } finally {
            btn.disabled = false;
          }
        });
      });
    } catch (err) {
      showToast(err?.message || "تعذر تحميل رسائل الدعم الفني");
    }
  }

  async function renderSystemHealthAndBackup(triggerBackup = false) {
    const verifiedNow = await ensureVerifiedAdmin(null, { showError: true });
    if (!verifiedNow) return;

    try {
      const healthRes = await requestApi(
        `/admin/health?adminId=${encodeURIComponent(verifiedNow)}`,
        {
          headers: buildAdminAuthHeaders(verifiedNow)
        }
      );
      if (healthBox && healthRes?.health) {
        const h = healthRes.health;
        healthBox.innerHTML = `
          <div class="item-card">
            <p class="hint-text">
              حالة قاعدة البيانات: <strong>${escapeHtml(h.dbMode || "unknown")}</strong> |
              حالة البوت: <strong>${h.botConfigured ? "متصل ✓" : "غير مضبوط"}</strong>
            </p>
            <p class="hint-text">
              المستخدمون: ${Number(h.counts?.users || 0).toLocaleString()} |
              القنوات: ${Number(h.counts?.channels || 0).toLocaleString()} |
              الحملات: ${Number(h.counts?.campaigns || 0).toLocaleString()} |
              الإيداعات: ${Number(h.counts?.deposits || 0).toLocaleString()} |
              السحوبات: ${Number(h.counts?.withdrawals || 0).toLocaleString()}
            </p>
          </div>
        `;
      }

      if (triggerBackup) {
        const backupRes = await requestApi("/admin/backup", {
          method: "POST",
          headers: buildAdminAuthHeaders(verifiedNow),
          body: JSON.stringify({ adminId: verifiedNow })
        });
        if (backupBox && backupRes?.backup) {
          backupBox.innerHTML = `
            <div class="item-card">
              <p class="hint-text">✅ تم إنشاء نسخة احتياطية بتاريخ: <code>${escapeHtml(backupRes.backup.createdAt || "")}</code></p>
            </div>
          `;
        }
        showToast("تم إنشاء نسخة احتياطية بنجاح");
      }
    } catch (err) {
      showToast(err?.message || "تعذر فحص حالة النظام أو النسخ الاحتياطي");
    }
  }

  const openChannelsBtn = document.getElementById("btn-admin-open-channels");
  if (openChannelsBtn && !openChannelsBtn.dataset.bound) {
    openChannelsBtn.dataset.bound = "true";
    openChannelsBtn.addEventListener("click", async () => {
      const verifiedNow = await ensureVerifiedAdmin(null, { showError: true });
      if (!verifiedNow) return;
      showOnlyPanel("admin-channels-panel", panelsGroupSelector);
      highlightAdminTopBtn(openChannelsBtn);
      await renderPendingChannels(verifiedNow);
    });
  }

  const openOverviewBtn = document.getElementById("btn-admin-open-overview");
  if (openOverviewBtn && !openOverviewBtn.dataset.bound) {
    openOverviewBtn.dataset.bound = "true";
    openOverviewBtn.addEventListener("click", async () => {
      const verifiedNow = await ensureVerifiedAdmin(null, { showError: true });
      if (!verifiedNow) return;
      showOnlyPanel("admin-overview-panel", panelsGroupSelector);
      highlightAdminTopBtn(openOverviewBtn);
      await renderAdminOverview();
    });
  }

  const openSupportBtn = document.getElementById("btn-admin-open-support");
  if (openSupportBtn && !openSupportBtn.dataset.bound) {
    openSupportBtn.dataset.bound = "true";
    openSupportBtn.addEventListener("click", async () => {
      const verifiedNow = await ensureVerifiedAdmin(null, { showError: true });
      if (!verifiedNow) return;
      showOnlyPanel("admin-support-panel", panelsGroupSelector);
      highlightAdminTopBtn(openSupportBtn);
      await renderAdminSupportTickets();
    });
  }

  const openSystemBtn = document.getElementById("btn-admin-open-system");
  if (openSystemBtn && !openSystemBtn.dataset.bound) {
    openSystemBtn.dataset.bound = "true";
    openSystemBtn.addEventListener("click", async () => {
      const verifiedNow = await ensureVerifiedAdmin(null, { showError: true });
      if (!verifiedNow) return;
      showOnlyPanel("admin-system-panel", panelsGroupSelector);
      highlightAdminTopBtn(openSystemBtn);
      await renderSystemHealthAndBackup(false);
    });
  }

  const refreshBtn = document.getElementById("btn-refresh-admin");
  if (refreshBtn && !refreshBtn.dataset.bound) {
    refreshBtn.dataset.bound = "true";
    refreshBtn.addEventListener("click", async () => {
      const verifiedNow = await ensureVerifiedAdmin(null, { showError: true });
      if (!verifiedNow) return;
      await Promise.all([renderPendingChannels(verifiedNow), renderAdminOverview()]);
      showToast("تم تحديث بيانات لوحة إدارة TG Ads");
    });
  }

  const backupBtn = document.getElementById("btn-admin-create-backup");
  if (backupBtn && !backupBtn.dataset.bound) {
    backupBtn.dataset.bound = "true";
    backupBtn.addEventListener("click", () => renderSystemHealthAndBackup(true));
  }

  const broadcastBtn = document.getElementById("btn-admin-send-broadcast");
  if (broadcastBtn && !broadcastBtn.dataset.bound) {
    broadcastBtn.dataset.bound = "true";
    broadcastBtn.addEventListener("click", async () => {
      const verifiedNow = await ensureVerifiedAdmin(null, { showError: true });
      if (!verifiedNow) return;

      const input = document.getElementById("admin-broadcast-input");
      const message = input?.value?.trim() || "";
      if (!message) {
        showToast("يرجى كتابة نص الرسالة الجماعية أولاً");
        return;
      }
      broadcastBtn.disabled = true;
      try {
        const res =
          typeof apiService?.sendAdminBroadcast === "function"
            ? await apiService.sendAdminBroadcast(message)
            : await requestApi("/admin/broadcast", {
                method: "POST",
                headers: buildAdminAuthHeaders(verifiedNow),
                body: JSON.stringify({ message })
              });
        if (input) input.value = "";
        showToast(`تم إرسال الإشعار إلى ${res?.sentCount ?? 0} مستخدم في TG Ads`);
      } catch (err) {
        showToast(err?.message || "تعذر إرسال الرسالة الجماعية");
      } finally {
        broadcastBtn.disabled = false;
      }
    });
  }

  if (adminNavBtn && !adminNavBtn.dataset.adminGuardBound) {
    adminNavBtn.dataset.adminGuardBound = "true";
    adminNavBtn.addEventListener("click", async (event) => {
      if (!isAdminVerified) {
        event.preventDefault();
        event.stopImmediatePropagation();
        const verifiedNow = await ensureVerifiedAdmin(null, { showError: true });
        if (!verifiedNow) {
          lockAdminSurface();
          return;
        }
        activateSection("section-admin");
      }
    });
  }

  if (adminSection && !adminSection.dataset.adminSectionGuardBound) {
    adminSection.dataset.adminSectionGuardBound = "true";
    const observer = new MutationObserver(() => {
      const isVisible =
        adminSection.classList.contains("active-view") ||
        adminSection.classList.contains("active");
      if (isVisible && !isAdminVerified) {
        lockAdminSurface();
      }
    });
    observer.observe(adminSection, {
      attributes: true,
      attributeFilter: ["class"]
    });
  }

  if (adminPanel && !adminPanel.dataset.adminPanelGuardBound) {
    adminPanel.dataset.adminPanelGuardBound = "true";
    const panelObserver = new MutationObserver(() => {
      if (!adminPanel.classList.contains("hidden") && !isAdminVerified) {
        adminPanel.classList.add("hidden");
        lockAdminSurface();
      }
    });
    panelObserver.observe(adminPanel, {
      attributes: true,
      attributeFilter: ["class"]
    });
  }

  return {
    renderPendingChannels,
    renderAdminOverview,
    renderAdminSupportTickets,
    renderSystemHealthAndBackup,
    async setAdminContext(adminId, options = {}) {
      const nextKey = typeof options === "string" ? options : options?.adminKey || "";
      if (nextKey) {
        setAdminKeyValue(nextKey);
      }

      if (!adminId && !getAdminKeyInput() && !window?.Telegram?.WebApp?.initData) {
        lockAdminSurface();
        return false;
      }

      const check = await verifyAdminSessionWithBackend(adminId, nextKey);
      if (!check.ok) {
        lockAdminSurface();
        return false;
      }

      if (adminPanel) {
        adminPanel.classList.remove("hidden");
      }
      return true;
    }
  };
}
