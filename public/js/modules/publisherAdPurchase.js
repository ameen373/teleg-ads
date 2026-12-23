// public/js/modules/publisherAdPurchase.js
import { purchasePublisherAdApi } from "./api.js";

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
  }

  getOrCreateKey(draftId = "default") {
    const storageKey = `${this.storagePrefix}${String(draftId)}`;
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
      sessionStorage.removeItem(`${this.storagePrefix}${String(draftId)}`);
    } catch {
      // تجاهل أخطاء التخزين
    }
  }

  async submitPurchase(payload = {}, options = {}) {
    const draftId = options.draftId || payload.draftId || payload.campaignId || "default";
    const idempotencyKey = options.idempotencyKey || this.getOrCreateKey(draftId);

    if (this.inFlight.has(idempotencyKey)) {
      return this.inFlight.get(idempotencyKey);
    }

    const promise = (async () => {
      try {
        const result = await purchasePublisherAdApi(payload, {
          idempotencyKey,
          userId: options.userId
        });
        // بعد نجاح الشراء النهائي، نمسح مفتاح المسودة حتى تبدأ عملية جديدة بمفتاح جديد
        this.clearKey(draftId);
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
