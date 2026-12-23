// public/js/modules/publisherAdPurchase.js
import { purchasePublisherAdApi } from "./api.js";
import {
  getAdvertiserAvailableBalance,
  getPublisherAvailableEarnings,
  getTotalPurchasableBalance,
  checkCampaignBudgetAvailability
} from "./wallet.js";

function toWesternDigitsString(value) {
  return String(value ?? "").replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 1632));
}

function normalizeUsdAmount(value) {
  const cleaned = toWesternDigitsString(value).replace(/[^0-9.-]/g, "");
  const num = Number(cleaned);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Number(num.toFixed(2));
}

function createLocalIdempotencyKey() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
    return `pub_ad_${globalThis.crypto.randomUUID()}`;
  }
  return `pub_ad_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
}

export class PublisherAdPurchaseController {
  constructor(options = {}) {
    this.storagePrefix = options.storagePrefix || "tg_ads_idempotency_";
    this.inFlight = new Map();
    this.walletSnapshot = {
      advertiserBalanceUsd: 0,
      availableEarningsUsd: 0,
      purchasableBalanceUsd: 0
    };
    this.bindWalletEvents();
  }

  bindWalletEvents() {
    if (typeof window === "undefined" || this._walletListenerBound) return;
    this._walletListenerBound = true;

    window.addEventListener("tgads:wallet-updated", (event) => {
      const detail = event?.detail;
      if (!detail || typeof detail !== "object") return;
      const adv = Number(detail.advertiserBalance ?? detail.wallet?.balanceUsd);
      const earn = Number(detail.availableEarningsUsd ?? detail.wallet?.availableEarningsUsd);

      this.walletSnapshot = {
        advertiserBalanceUsd: Number.isFinite(adv) ? Math.max(0, adv) : this.walletSnapshot.advertiserBalanceUsd,
        availableEarningsUsd: Number.isFinite(earn) ? Math.max(0, earn) : this.walletSnapshot.availableEarningsUsd,
        purchasableBalanceUsd: 0
      };
      this.walletSnapshot.purchasableBalanceUsd = Number(
        (this.walletSnapshot.advertiserBalanceUsd + this.walletSnapshot.availableEarningsUsd).toFixed(2)
      );
    });
  }

  getBalanceSummary() {
    const liveAdv = getAdvertiserAvailableBalance();
    const liveEarn = getPublisherAvailableEarnings();
    const liveTotal = getTotalPurchasableBalance();

    const advertiserBalanceUsd = liveTotal > 0 || liveAdv > 0 ? liveAdv : this.walletSnapshot.advertiserBalanceUsd;
    const availableEarningsUsd = liveTotal > 0 || liveEarn > 0 ? liveEarn : this.walletSnapshot.availableEarningsUsd;
    const purchasableBalanceUsd = Number((advertiserBalanceUsd + availableEarningsUsd).toFixed(2));

    return {
      advertiserBalanceUsd,
      availableEarningsUsd,
      purchasableBalanceUsd
    };
  }

  evaluateBudget(budgetUsd) {
    const normalizedBudget = normalizeUsdAmount(budgetUsd);
    const liveCheck = checkCampaignBudgetAvailability(normalizedBudget);
    if (liveCheck.totalPurchasable > 0 || normalizedBudget === 0) {
      return {
        ...liveCheck,
        budgetUsd: normalizedBudget
      };
    }

    const summary = this.getBalanceSummary();
    if (normalizedBudget <= 0) {
      return {
        ok: false,
        budgetUsd: 0,
        available: summary.advertiserBalanceUsd,
        earningsAvailable: summary.availableEarningsUsd,
        totalPurchasable: summary.purchasableBalanceUsd,
        required: 0,
        shortfall: 0,
        requiresInternalTransfer: false
      };
    }

    if (summary.advertiserBalanceUsd + 1e-9 >= normalizedBudget) {
      return {
        ok: true,
        budgetUsd: normalizedBudget,
        available: summary.advertiserBalanceUsd,
        earningsAvailable: summary.availableEarningsUsd,
        totalPurchasable: summary.purchasableBalanceUsd,
        required: normalizedBudget,
        shortfall: 0,
        requiresInternalTransfer: false
      };
    }

    if (summary.purchasableBalanceUsd + 1e-9 >= normalizedBudget) {
      return {
        ok: true,
        budgetUsd: normalizedBudget,
        available: summary.advertiserBalanceUsd,
        earningsAvailable: summary.availableEarningsUsd,
        totalPurchasable: summary.purchasableBalanceUsd,
        required: normalizedBudget,
        shortfall: Number((normalizedBudget - summary.advertiserBalanceUsd).toFixed(2)),
        requiresInternalTransfer: true
      };
    }

    return {
      ok: false,
      budgetUsd: normalizedBudget,
      available: summary.advertiserBalanceUsd,
      earningsAvailable: summary.availableEarningsUsd,
      totalPurchasable: summary.purchasableBalanceUsd,
      required: normalizedBudget,
      shortfall: Number((normalizedBudget - summary.purchasableBalanceUsd).toFixed(2)),
      requiresInternalTransfer: false
    };
  }

  getOrCreateKey(draftId = "default") {
    const storageKey = `${this.storagePrefix}${toWesternDigitsString(draftId)}`;
    try {
      const existing = sessionStorage.getItem(storageKey);
      if (existing) return existing;
      const fresh = createLocalIdempotencyKey();
      sessionStorage.setItem(storageKey, fresh);
      return fresh;
    } catch {
      return createLocalIdempotencyKey();
    }
  }

  clearKey(draftId = "default") {
    try {
      sessionStorage.removeItem(`${this.storagePrefix}${toWesternDigitsString(draftId)}`);
    } catch {
      // تجاهل أخطاء التخزين
    }
  }

  async submitPurchase(payload = {}, options = {}) {
    const draftId = options.draftId || payload.draftId || payload.campaignId || "default";
    const idempotencyKey = options.idempotencyKey || this.getOrCreateKey(draftId);
    const normalizedBudget = normalizeUsdAmount(payload.budgetUsd);
    const evaluation = this.evaluateBudget(normalizedBudget);

    const enrichedPayload = {
      ...payload,
      budgetUsd: normalizedBudget > 0 ? normalizedBudget : payload.budgetUsd,
      useEarningsTransfer:
        payload.useEarningsTransfer !== undefined
          ? Boolean(payload.useEarningsTransfer)
          : evaluation.requiresInternalTransfer
    };

    if (this.inFlight.has(idempotencyKey)) {
      return this.inFlight.get(idempotencyKey);
    }

    const promise = (async () => {
      try {
        const result = await purchasePublisherAdApi(enrichedPayload, {
          idempotencyKey,
          userId: options.userId
        });
        // بعد نجاح الشراء النهائي، نمسح مفتاح المسودة حتى تبدأ عملية جديدة بمفتاح جديد
        this.clearKey(draftId);

        if (typeof window !== "undefined" && result && typeof result === "object") {
          try {
            window.dispatchEvent(
              new CustomEvent("tgads:wallet-updated", {
                detail: {
                  advertiserBalance: result.balanceAfterUsd,
                  availableEarningsUsd: result.availableEarningsAfterUsd,
                  source: "publisher_ad_purchase"
                }
              })
            );
          } catch {
            // تجاهل أخطاء الحدث
          }
        }

        return result;
      } catch (err) {
        // في حالة تعارض الحمولة (409) نولّد مفتاحاً جديداً للمستخدم
        if (err?.status === 409 && err?.code === "IDEMPOTENCY_KEY_CONFLICT") {
          this.clearKey(draftId);
        }
        throw err;
      } finally {
        this.inFlight.delete(idempotencyKey);
      }
    })();

    this.inFlight.set(idempotencyKey, promise);
    return promise;
  }
}

export const publisherAdPurchaseController = new PublisherAdPurchaseController();
