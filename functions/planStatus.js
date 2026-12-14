const crypto = require("crypto");
const { getFirestore } = require("firebase-admin/firestore");
const { defineSecret } = require("firebase-functions/params");

// How many designs a person has left. This is a copy of the rules of the HomeStage server
// (functions/helpers/subscription.js and plans.js there). Keep the numbers the same.
const REVENUECAT_SECRET_KEY = defineSecret("REVENUECAT_SECRET_KEY");
const REVENUECAT_API = "https://api.revenuecat.com/v1";
const ENTITLEMENT_ID = "pro";
const WAIT_LIMIT_MS = 8000;
const FREE_GENERATIONS = 1;
const GENERATIONS_PER_PLAN = { homestage_weekly: 10, homestage_monthly: 30 };
const GENERATIONS_PER_PACK = { homestage_3_designs: 3 };

function isStillActive(entitlement) {
  const endDate = entitlement.grace_period_expires_date ?? entitlement.expires_date;
  if (!endDate) return true;
  return Date.parse(endDate) > Date.now();
}

function readSubscription(subscriber) {
  const entitlement = subscriber?.entitlements?.[ENTITLEMENT_ID];
  if (!entitlement || !isStillActive(entitlement)) return null;
  const generations = GENERATIONS_PER_PLAN[entitlement.product_identifier];
  if (!generations) return null;
  // Same key as the HomeStage server: designs of one subscription are counted in subscriptionUsage/{usageKey}.
  const firstPurchase = subscriber?.subscriptions?.[entitlement.product_identifier]?.original_purchase_date ?? "";
  const usageKey = crypto
    .createHash("sha256")
    .update(entitlement.product_identifier + "|" + (firstPurchase || subscriber?.original_app_user_id || ""))
    .digest("hex");
  return {
    productId: entitlement.product_identifier,
    generations,
    periodStart: entitlement.purchase_date ?? "",
    usageKey,
  };
}

// Same as the HomeStage server: used pack designs are counted in packUsage/{packKey},
// packKey comes from the very first pack purchase.
function countPackGenerations(subscriber) {
  let total = 0;
  const all = [];
  for (const [productId, list] of Object.entries(subscriber?.non_subscriptions ?? {})) {
    const perPack = GENERATIONS_PER_PACK[productId];
    if (perPack && Array.isArray(list)) {
      // A pack Apple gave the money back for is not counted.
      total += perPack * list.filter((item) => !item.refunded_at).length;
      all.push(...list);
    }
  }
  const first = all.sort((a, b) => String(a.purchase_date).localeCompare(String(b.purchase_date)))[0];
  const firstId = first?.store_transaction_id ?? first?.id ?? subscriber?.original_app_user_id ?? "";
  const packKey = total > 0 ? crypto.createHash("sha256").update("packs|" + firstId).digest("hex") : null;
  return { packGenerations: total, packKey };
}

async function readPurchases(uid) {
  const response = await fetch(REVENUECAT_API + "/subscribers/" + encodeURIComponent(uid), {
    headers: { Authorization: "Bearer " + REVENUECAT_SECRET_KEY.value() },
    signal: AbortSignal.timeout(WAIT_LIMIT_MS),
  });
  if (!response.ok) throw new Error("RevenueCat: HTTP " + response.status);
  const subscriber = (await response.json()).subscriber;
  return { subscription: readSubscription(subscriber), ...countPackGenerations(subscriber) };
}

// The phone of this user (devices/{deviceKey} lists its uids). Purchases belong to the phone:
// its RevenueCat user is "device_<deviceKey>".
async function findPhone(uid) {
  const snapshot = await getFirestore().collection("devices").where("uids", "array-contains", uid).get();
  const seenAt = (doc) => doc.data().lastSeenAt?.toMillis?.() ?? 0;
  const latest = snapshot.docs.sort((a, b) => seenAt(b) - seenAt(a))[0];
  return latest ? { key: latest.id, data: latest.data() } : null;
}

async function getPlanStatus(uid) {
  const db = getFirestore();
  const [user, phone] = await Promise.all([
    db.collection("users").doc(uid).get().then((snapshot) => snapshot.data() ?? {}),
    findPhone(uid),
  ]);
  const device = phone?.data ?? null;
  const freeUsed = Math.max(user.freeGenerationsUsed ?? 0, device?.freeGenerationsUsed ?? 0);
  const freeLeft = Math.max(0, FREE_GENERATIONS - freeUsed);
  if (user.plan === "paid") return { tester: true, subscription: null, packLeft: 0, freeLeft };

  let purchases = null;
  try {
    purchases = await readPurchases(phone ? "device_" + phone.key : uid);
  } catch (error) {
    console.warn("[planStatus] could not check purchases:", error?.message ?? error);
  }
  // Gifts are counted on the user, bought packs in packUsage/{packKey}.
  const giftLeft = Math.max(0, (user.giftGenerations ?? 0) - (user.giftGenerationsUsed ?? 0));
  if (!purchases) {
    return { unknown: true, subscription: null, packLeft: giftLeft, freeLeft };
  }

  const { subscription, packGenerations, packKey } = purchases;
  const usage = subscription ? (await db.collection("subscriptionUsage").doc(subscription.usageKey).get()).data() ?? {} : null;
  const boughtUsed = packKey ? ((await db.collection("packUsage").doc(packKey).get()).data() ?? {}).used ?? 0 : 0;
  const used = subscription && usage.periodStart === subscription.periodStart ? usage.used ?? 0 : 0;
  return {
    subscription: subscription
      ? {
          productId: subscription.productId,
          total: subscription.generations,
          left: Math.max(0, subscription.generations - used),
        }
      : null,
    packLeft: giftLeft + Math.max(0, packGenerations - boughtUsed),
    freeLeft,
  };
}

module.exports = { getPlanStatus, REVENUECAT_SECRET_KEY };
