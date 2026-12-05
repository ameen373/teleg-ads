import { db, bucket, FieldValue, Collections, CollectionRefs } from "../models.js";

export const collections = {
  users: CollectionRefs?.USERS || db.collection(Collections.USERS || "users"),
  channels: CollectionRefs?.CHANNELS || db.collection(Collections.CHANNELS || "channels"),
  campaigns: CollectionRefs?.CAMPAIGNS || db.collection(Collections.CAMPAIGNS || "campaigns"),
  drafts: CollectionRefs?.DRAFTS || db.collection(Collections.DRAFTS || "campaign_drafts"),
  postLogs: CollectionRefs?.POST_LOGS || db.collection(Collections.POST_LOGS || "post_logs"),
  tickets: CollectionRefs?.TICKETS || db.collection(Collections.TICKETS || "support_tickets"),
  transactions:
    CollectionRefs?.TRANSACTIONS || db.collection(Collections.TRANSACTIONS || "transactions"),
  deposits: CollectionRefs?.DEPOSITS || db.collection(Collections.DEPOSITS || "deposits"),
  withdrawals:
    CollectionRefs?.WITHDRAWALS || db.collection(Collections.WITHDRAWALS || "withdrawals"),
  earningHolds:
    CollectionRefs?.EARNING_HOLDS || db.collection(Collections.EARNING_HOLDS || "earning_holds"),
  notifications:
    CollectionRefs?.NOTIFICATIONS || db.collection(Collections.NOTIFICATIONS || "notifications"),
  backups: CollectionRefs?.BACKUPS || db.collection(Collections.BACKUPS || "database_backups"),
  systemState:
    CollectionRefs?.SYSTEM_STATE || db.collection(Collections.SYSTEM_STATE || "system_state")
};

export { db, bucket, FieldValue, Collections, CollectionRefs };

// روابط الملف:
// يستورد من: ../models.js (db, bucket, FieldValue, Collections, CollectionRefs).
// يصدّر: collections وdb وbucket وFieldValue وCollections وCollectionRefs.
// يرتبط بـ: services وbot وjobs وroutes التي تنفذ عمليات القراءة والكتابة والمعاملات الذرية على Firestore وStorage.
