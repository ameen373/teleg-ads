// public/js/modules/publisherAdPurchase.js
import { requestApi } from "./api.js";

function generateIdempotencyKey() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `adp_${crypto.randomUUID()}`;
  }
  return `adp_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * شراء/نشر إعلان من الرصيد الداخلي مع مفتاح Idempotency موحّد لمنع الخصم المكرر
 */
export async function submitPublisherAdPurchase(payload = {}, options = {}) {
  const idempotencyKey = options.idempotencyKey || generateIdempotencyKey();

  const data = await requestApi("/publisher-ads/purchase", {
    method: "POST",
    headers: {
      "Idempotency-Key": idempotencyKey
    },
    body: JSON.stringify({
      ...payload,
      idempotencyKey
    })
  });

  return {
    ...data,
    idempotencyKey
  };
}
