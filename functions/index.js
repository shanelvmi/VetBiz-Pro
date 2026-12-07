const functions = require("firebase-functions/v1");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { onDocumentWritten, onDocumentCreated, onDocumentUpdated } = require("firebase-functions/v2/firestore");
const admin = require("firebase-admin");
// The same "active admin" test the membership functions use (E4b2).
const { isActiveAdmin } = require("./membership").helpers;

admin.initializeApp();
const db = admin.firestore();

// ---------------------------------------------------------------------------
// Archiving: keeps the live `sales` subcollection small so day-to-day queries
// (and their Firestore read costs) don't grow forever as years of history
// pile up across facilities. Runs daily, moves *fully paid* sales that have
// had no activity for ARCHIVE_AFTER_DAYS into `archived_sales` (already used
// by the Sales Archive screen), and deletes them from the live collection.
//
// Deliberately keyed on `updatedAt` (last activity), not `timestamp`
// (original sale date): a sale created long ago but only just settled today
// has an `updatedAt` of today, so it stays in the active list a while longer
// instead of vanishing into the archive the day after it was finally paid.
//
// Sales that still carry an outstanding balance are left in place regardless
// of age, so open debts stay visible in the normal sales/debtors views.
// ---------------------------------------------------------------------------

const ARCHIVE_AFTER_DAYS = 180;
const ARCHIVE_BATCH_SIZE = 300;
const MAX_BATCHES_PER_FACILITY_PER_RUN = 10; // bounds run time/cost per day

exports.archiveOldSales = onSchedule("every 24 hours", async () => {
  const cutoff = admin.firestore.Timestamp.fromDate(
    new Date(Date.now() - ARCHIVE_AFTER_DAYS * 24 * 60 * 60 * 1000)
  );

  const facilitiesSnap = await db.collection("facilities").get();

  for (const facilityDoc of facilitiesSnap.docs) {
    const facilityId = facilityDoc.id;
    const salesRef = db
      .collection("facilities")
      .doc(facilityId)
      .collection("sales");

    for (let batchNum = 0; batchNum < MAX_BATCHES_PER_FACILITY_PER_RUN; batchNum++) {
      const oldSalesSnap = await salesRef
        .where("updatedAt", "<", cutoff)
        .orderBy("updatedAt", "asc")
        .limit(ARCHIVE_BATCH_SIZE)
        .get();

      if (oldSalesSnap.empty) break;

      const batch = db.batch();
      let archivedCount = 0;

      oldSalesSnap.docs.forEach((doc) => {
        const sale = doc.data();
        const totalAmount = sale.totalAmount || 0;
        const totalPaid = sale.totalPaid || 0;

        // Leave sales with an outstanding balance alone - they still need
        // to show up in day-to-day debtor tracking regardless of age.
        if (totalPaid < totalAmount) return;

        const archiveRef = db
          .collection("facilities")
          .doc(facilityId)
          .collection("archived_sales")
          .doc(doc.id);

        batch.set(archiveRef, sale);
        batch.delete(doc.ref);
        archivedCount++;
      });

      if (archivedCount > 0) {
        await batch.commit();
      }

      // If this batch wasn't full, there's nothing older left to check.
      if (oldSalesSnap.size < ARCHIVE_BATCH_SIZE) break;

      // If nothing in a full batch was eligible (all still owe money),
      // don't keep re-fetching the exact same batch forever this run.
      if (archivedCount === 0) break;
    }
  }

  console.log("Sales archive sweep complete.");
});

// ---------------------------------------------------------------------------
// COUNTED ONCE (BE1b-2, BACKEND_AUDIT finding 2). Firestore delivers an event
// at least once ("a single event may result in multiple function
// invocations"), and with retry on, a failed event is delivered again. The
// summaries below ADD, so a repeat used to count a sale twice. Now each one
// runs in a transaction that first looks for a marker named by the event's
// id, facilities/{facilityId}/_processedEvents/{eventId}, and creates it in
// the same commit as the increments: "handled" and "counted" can't come
// apart. A repeat finds the marker and stops. A failed run commits nothing,
// marker included, so the retry counts it once.
//
// Why event.id: Eventarc's docs say to use the event ID as the idempotency
// key, and by the CloudEvents spec two events with the same source and id
// ARE the same event. A Firestore trigger's source is the database, so the
// id alone names the event.
//
// Markers are server-only (no rule matches _processedEvents, so the app can
// neither read nor write them) and are removed after
// PROCESSED_EVENT_RETENTION_DAYS by purgeOldTrash, long after the 24 h retry
// window has closed.
//
// END CONDITION. With retry on, an event that always fails (a poison event)
// would be retried for 24 hours, every 10 to 600 seconds. An event older than
// MAX_EVENT_AGE_MS is logged and dropped instead: hours of retries is enough
// for any outage, and the log line names the event for the consistency check.
// ---------------------------------------------------------------------------

const { dayKeyEAT } = require("./day_key");

const PROCESSED_EVENTS = "_processedEvents";
const PROCESSED_EVENT_RETENTION_DAYS = 7;
const MAX_EVENT_AGE_MS = 6 * 60 * 60 * 1000;

// Retry a failed event (see above), for the triggers that are safe to repeat.
const RETRY = { retry: true };

// A document id can't hold "/"; event ids don't, but a marker must never
// land on another path because one did.
function eventDocId(event) {
  return String(event.id).replace(/\//g, "_");
}

function isTooOld(event, triggerName) {
  const at = Date.parse(event.time);
  if (!Number.isFinite(at) || Date.now() - at <= MAX_EVENT_AGE_MS) return false;
  console.error(`${triggerName}: dropped event ${event.id} from ${event.time} (older than the retry limit)`, event.params);
  return true;
}

// Runs [plan] once per event. [plan](tx) may read with tx.get (it runs after
// the marker read and before any write, as a transaction requires) and
// returns the writes as [{ ref, data }], each applied as set(merge). No
// writes: nothing to count, so no marker either.
async function applyOncePerEvent(facilityId, event, triggerName, plan) {
  if (isTooOld(event, triggerName)) return;
  const markerRef = db
    .collection("facilities")
    .doc(facilityId)
    .collection(PROCESSED_EVENTS)
    .doc(eventDocId(event));
  await db.runTransaction(async (tx) => {
    const seen = await tx.get(markerRef);
    if (seen.exists) {
      console.log(`${triggerName}: event ${event.id} was already counted; repeat ignored`);
      return;
    }
    const writes = await plan(tx);
    if (writes.length === 0) return;
    tx.create(markerRef, {
      trigger: triggerName,
      eventTime: event.time || null,
      processedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    for (const { ref, data } of writes) tx.set(ref, data, { merge: true });
  });
}

// ---------------------------------------------------------------------------
// NOT DURING A WIPE OR DELETE (BE1b-3, BACKEND_AUDIT finding 4). Wiping or
// deleting a facility deletes every sale, service and transaction, and each
// delete fires its summary trigger, which would write the reversal (negative
// figures, and a marker) into summaries that are being removed too, or that
// belong to a facility that no longer exists.
//
// So the DELETE branch, and only that branch, reads the facility first (one
// read per deleted record; creates and updates read nothing more) and skips
// when the facility is gone, is flagged with deletionState, or the event
// happened during its last wipe (lastWipe; a late or retried delivery
// arrives after the flag is cleared). Read outside the transaction: the job
// updates the facility while it runs, and a transaction read would only
// make the two collide.
// ---------------------------------------------------------------------------

async function skipsBecauseOfDeletion(facilityId, event, triggerName) {
  const facility = await db.collection("facilities").doc(facilityId).get();
  let why = null;
  if (!facility.exists) {
    why = "the facility no longer exists";
  } else {
    const f = facility.data();
    const at = Date.parse(event.time);
    const w = f.lastWipe;
    if (f.deletionState) {
      why = `the facility is being ${f.deletionState.kind === "delete" ? "deleted" : "wiped"}`;
    } else if (w && w.startedAt && w.finishedAt && Number.isFinite(at) && at >= w.startedAt.toMillis() && at <= w.finishedAt.toMillis()) {
      why = "it happened during the facility's wipe";
    }
  }
  if (why) console.log(`${triggerName}: delete event ${event.id} not counted: ${why}`);
  return why !== null;
}

// ---------------------------------------------------------------------------
// Precomputed daily summaries: keeps one small aggregate doc per
// facility/day (facilities/{facilityId}/dailySummaries/{YYYY-MM-DD}) updated
// incrementally on every sale write. Dashboards/reports can then read a
// handful of summary docs for a date range instead of scanning every raw
// sale - see lib/services/sales_summary_service.dart on the app side.
//
// The day is the East Africa day (dayKeyEAT), BE1b-2.
// ---------------------------------------------------------------------------

function dayKeyFor(saleData) {
  if (!saleData || !saleData.timestamp) return null;
  return dayKeyEAT(saleData.timestamp);
}

exports.updateDailySalesSummary = onDocumentWritten(
  { document: "facilities/{facilityId}/sales/{saleId}", ...RETRY },
  async (event) => {
    const { facilityId, saleId } = event.params;
    const before = event.data.before.exists ? event.data.before.data() : null;
    const after = event.data.after.exists ? event.data.after.data() : null;

    const summaryRef = (day) =>
      db
        .collection("facilities")
        .doc(facilityId)
        .collection("dailySummaries")
        .doc(day);

    if (before && !after && (await skipsBecauseOfDeletion(facilityId, event, "updateDailySalesSummary"))) return;

    await applyOncePerEvent(facilityId, event, "updateDailySalesSummary", async (tx) => {
      // A sale disappearing from `sales` happens for two different reasons:
      // a genuine delete, or archiveOldSales relocating it to
      // `archived_sales`. Only the first should reverse its contribution to
      // dailySummaries - an archived sale still fully exists, just
      // elsewhere, and its revenue should stay counted. Because
      // archiveOldSales writes both the archive copy and the delete in one
      // atomic batch, by the time this trigger runs for the delete, the
      // archived_sales doc (same ID) is reliably already there if this was
      // an archive rather than a real deletion.
      if (before && !after) {
        const archivedDoc = await tx.get(
          db.collection("facilities").doc(facilityId).collection("archived_sales").doc(saleId)
        );
        if (archivedDoc.exists) {
          return []; // archived, not deleted - leave dailySummaries untouched
        }
      }

      const beforeDay = dayKeyFor(before);
      const afterDay = dayKeyFor(after);
      const writes = [];

      // Reverse the old contribution (covers both update and delete).
      if (before && beforeDay) {
        writes.push({
          ref: summaryRef(beforeDay),
          data: {
            totalAmount: admin.firestore.FieldValue.increment(-(before.totalAmount || 0)),
            totalPaid: admin.firestore.FieldValue.increment(-(before.totalPaid || 0)),
            totalProfit: admin.firestore.FieldValue.increment(-(before.totalProfit || 0)),
            totalRealizedProfit: admin.firestore.FieldValue.increment(-(before.realizedProfit || 0)),
            totalUnrealizedProfit: admin.firestore.FieldValue.increment(-(before.unrealizedProfit || 0)),
            saleCount: admin.firestore.FieldValue.increment(-1),
          },
        });
      }

      // Apply the new contribution (covers both create and update).
      if (after && afterDay) {
        writes.push({
          ref: summaryRef(afterDay),
          data: {
            totalAmount: admin.firestore.FieldValue.increment(after.totalAmount || 0),
            totalPaid: admin.firestore.FieldValue.increment(after.totalPaid || 0),
            totalProfit: admin.firestore.FieldValue.increment(after.totalProfit || 0),
            totalRealizedProfit: admin.firestore.FieldValue.increment(after.realizedProfit || 0),
            totalUnrealizedProfit: admin.firestore.FieldValue.increment(after.unrealizedProfit || 0),
            saleCount: admin.firestore.FieldValue.increment(1),
            facilityId,
            date: afterDay,
          },
        });
      }
      return writes;
    });
  }
);

// ---------------------------------------------------------------------------
// Daily cash collections: `dailySummaries` above tracks revenue by the DATE
// A SALE WAS MADE - it deliberately doesn't move an old sale's numbers just
// because it got paid later. That's correct for "how much did we sell on
// day X", but it means it can't answer a different, equally real question:
// "how much actual cash did we collect on day X" - because a payment on an
// old credit sale gets filed under the sale's original date, not the day
// the money actually arrived.
//
// `dailyCollections` answers that second question. It's fed by every
// document created in `payments` - which now covers BOTH the upfront
// amount collected at sale time (see SaleProvider.addSale) AND later debt
// repayments (see AddPaymentScreen) - so every payments doc, whichever of
// those wrote it, adds to the bucket for the day it was actually written.
// ---------------------------------------------------------------------------

exports.updateDailyCollections = onDocumentCreated(
  { document: "facilities/{facilityId}/payments/{paymentId}", ...RETRY },
  async (event) => {
    const { facilityId } = event.params;
    const payment = event.data?.data();

    if (!payment || !payment.timestamp || typeof payment.amount !== "number") {
      return;
    }

    const dayKey = dayKeyEAT(payment.timestamp);

    const collectionRef = db
      .collection("facilities")
      .doc(facilityId)
      .collection("dailyCollections")
      .doc(dayKey);

    await applyOncePerEvent(facilityId, event, "updateDailyCollections", async () => [
      {
        ref: collectionRef,
        data: {
          totalCollected: admin.firestore.FieldValue.increment(payment.amount),
          paymentCount: admin.firestore.FieldValue.increment(1),
          facilityId,
          date: dayKey,
        },
      },
    ]);
  }
);

// ---------------------------------------------------------------------------
// Daily service summaries: same pattern as updateDailySalesSummary, but for
// the `services` collection. Bucketed by `serviceDate` (when the service
// was actually performed) rather than `updatedAt`, for the same reason
// sales use `timestamp`: a service performed months ago that only just got
// paid off today shouldn't have its revenue silently move into today's
// bucket. serviceDate is set by the app's service form (defaults to "now"
// if the user doesn't pick one), so it should always be present - if it's
// ever missing on an older/legacy record, that record is simply skipped
// here rather than guessed at.
// ---------------------------------------------------------------------------

function serviceDayKeyFor(serviceData) {
  if (!serviceData || !serviceData.serviceDate) return null;
  return dayKeyEAT(serviceData.serviceDate);
}

exports.updateDailyServiceSummary = onDocumentWritten(
  { document: "facilities/{facilityId}/services/{serviceId}", ...RETRY },
  async (event) => {
    const { facilityId, serviceId } = event.params;
    const before = event.data.before.exists ? event.data.before.data() : null;
    const after = event.data.after.exists ? event.data.after.data() : null;

    const summaryRef = (day) =>
      db
        .collection("facilities")
        .doc(facilityId)
        .collection("dailyServiceSummaries")
        .doc(day);

    if (before && !after && (await skipsBecauseOfDeletion(facilityId, event, "updateDailyServiceSummary"))) return;

    await applyOncePerEvent(facilityId, event, "updateDailyServiceSummary", async (tx) => {
      // Same fix already needed for sales: a service disappearing from
      // `services` could be a genuine delete, or archiveOldServices
      // relocating it to `archived_services`. Only a real delete should
      // reverse its contribution to dailyServiceSummaries.
      if (before && !after) {
        const archivedDoc = await tx.get(
          db.collection("facilities").doc(facilityId).collection("archived_services").doc(serviceId)
        );
        if (archivedDoc.exists) {
          return []; // archived, not deleted - leave dailyServiceSummaries untouched
        }
      }

      const beforeDay = serviceDayKeyFor(before);
      const afterDay = serviceDayKeyFor(after);
      const writes = [];

      if (before && beforeDay) {
        writes.push({
          ref: summaryRef(beforeDay),
          data: {
            totalAmount: admin.firestore.FieldValue.increment(-(before.totalAmount || 0)),
            totalServiceProfit: admin.firestore.FieldValue.increment(-(before.totalServiceProfit || 0)),
            totalUnrealizedServiceProfit: admin.firestore.FieldValue.increment(-(before.unrealizedServiceProfit || 0)),
            serviceCount: admin.firestore.FieldValue.increment(-1),
          },
        });
      }

      if (after && afterDay) {
        writes.push({
          ref: summaryRef(afterDay),
          data: {
            totalAmount: admin.firestore.FieldValue.increment(after.totalAmount || 0),
            totalServiceProfit: admin.firestore.FieldValue.increment(after.totalServiceProfit || 0),
            totalUnrealizedServiceProfit: admin.firestore.FieldValue.increment(after.unrealizedServiceProfit || 0),
            serviceCount: admin.firestore.FieldValue.increment(1),
            facilityId,
            date: afterDay,
          },
        });
      }
      return writes;
    });
  }
);

// ---------------------------------------------------------------------------
// Daily transaction summaries: same pattern again, for the `transactions`
// collection. `date` is always present (non-nullable in the app's
// TransactionModel), so no null-skipping needed here. Buckets separately by
// type (expense / profit / other income) since the dashboard needs each of
// those as its own figure, matching TransactionProvider's own
// totalExpenses/subProfit/totalOtherIncome getters (same case-insensitive
// type matching).
// ---------------------------------------------------------------------------

function transactionDayKeyFor(txData) {
  if (!txData || !txData.date) return null;
  return dayKeyEAT(txData.date);
}

exports.updateDailyTransactionSummary = onDocumentWritten(
  { document: "facilities/{facilityId}/transactions/{transactionId}", ...RETRY },
  async (event) => {
    const { facilityId } = event.params;
    const before = event.data.before.exists ? event.data.before.data() : null;
    const after = event.data.after.exists ? event.data.after.data() : null;

    if (before && !after && (await skipsBecauseOfDeletion(facilityId, event, "updateDailyTransactionSummary"))) return;

    const beforeDay = transactionDayKeyFor(before);
    const afterDay = transactionDayKeyFor(after);

    const summaryRef = (day) =>
      db
        .collection("facilities")
        .doc(facilityId)
        .collection("dailyTransactionSummaries")
        .doc(day);

    const fieldFor = (type) => {
      const t = (type || "").toLowerCase();
      if (t === "expense") return "totalExpense";
      if (t === "profit") return "totalProfit";
      if (t === "other income") return "totalOtherIncome";
      return null;
    };

    const writes = [];

    if (before && beforeDay) {
      const field = fieldFor(before.type);
      if (field) {
        writes.push({
          ref: summaryRef(beforeDay),
          data: { [field]: admin.firestore.FieldValue.increment(-(before.amount || 0)) },
        });
      }
    }

    if (after && afterDay) {
      const field = fieldFor(after.type);
      if (field) {
        writes.push({
          ref: summaryRef(afterDay),
          data: {
            [field]: admin.firestore.FieldValue.increment(after.amount || 0),
            facilityId,
            date: afterDay,
          },
        });
      }
    }

    // Two writes to the SAME day document (an amount or type change) are
    // applied in order within the one commit, the reversal first, as the
    // two separate set()s were before.
    await applyOncePerEvent(facilityId, event, "updateDailyTransactionSummary", async () => writes);
  }
);

// ---------------------------------------------------------------------------
// Archiving for Services: same pattern as archiveOldSales - keeps the live
// `services` subcollection small as it grows (especially with multiple
// vets recording services daily). Keyed on `updatedAt` (last activity),
// not `serviceDate`, for the same reason as sales: a service performed
// long ago but only just settled today shouldn't vanish into the archive
// the day after being paid off. Only fully-paid services are archived;
// anything still owed stays in the live list regardless of age.
// ---------------------------------------------------------------------------

exports.archiveOldServices = onSchedule("every 24 hours", async () => {
  const cutoff = admin.firestore.Timestamp.fromDate(
    new Date(Date.now() - ARCHIVE_AFTER_DAYS * 24 * 60 * 60 * 1000)
  );

  const facilitiesSnap = await db.collection("facilities").get();

  for (const facilityDoc of facilitiesSnap.docs) {
    const facilityId = facilityDoc.id;
    const servicesRef = db
      .collection("facilities")
      .doc(facilityId)
      .collection("services");

    for (let batchNum = 0; batchNum < MAX_BATCHES_PER_FACILITY_PER_RUN; batchNum++) {
      const oldServicesSnap = await servicesRef
        .where("updatedAt", "<", cutoff)
        .orderBy("updatedAt", "asc")
        .limit(ARCHIVE_BATCH_SIZE)
        .get();

      if (oldServicesSnap.empty) break;

      const batch = db.batch();
      let archivedCount = 0;

      oldServicesSnap.docs.forEach((doc) => {
        const service = doc.data();
        const totalAmount = service.totalAmount || 0;
        const totalPaid = service.totalPaid || 0;

        // Leave services with an outstanding balance alone.
        if (totalPaid < totalAmount) return;

        const archiveRef = db
          .collection("facilities")
          .doc(facilityId)
          .collection("archived_services")
          .doc(doc.id);

        batch.set(archiveRef, service);
        batch.delete(doc.ref);
        archivedCount++;
      });

      if (archivedCount > 0) {
        await batch.commit();
      }

      if (oldServicesSnap.size < ARCHIVE_BATCH_SIZE) break;
      if (archivedCount === 0) break;
    }
  }

  console.log("Services archive sweep complete.");
});

// ---------------------------------------------------------------------------
// Manage Account: two real, callable actions replacing what were
// previously fake buttons that showed a success message without doing
// anything.
// ---------------------------------------------------------------------------

/**
 * Log Out of All Devices - revokes every existing refresh token for the
 * calling user, forcing every signed-in device (including this one) to
 * re-authenticate. This is the standard Firebase Auth way to implement
 * "sign out everywhere" - there is no per-device session list to
 * selectively clear, so this is the correct real equivalent.
 */
exports.revokeAllSessions = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError(
      "unauthenticated",
      "You must be signed in to do this."
    );
  }

  try {
    await admin.auth().revokeRefreshTokens(context.auth.uid);
    return { success: true };
  } catch (error) {
    console.error("revokeAllSessions error:", error);
    throw new functions.https.HttpsError(
      "internal",
      "Could not revoke sessions."
    );
  }
});

// wipeFacilityData: see "WIPE AND DELETE" further down (BE1b-3).

// ---------------------------------------------------------------------------
// Trash auto-purge: deleted Products, Clients, and Services get moved to
// trash_products/trash_clients/trash_services (see the app's provider
// delete methods) instead of being erased immediately, so an accidental
// delete can be restored. This keeps trash from growing forever by
// permanently removing anything sitting there for more than 30 days.
// ---------------------------------------------------------------------------

const TRASH_RETENTION_DAYS = 30;
const TRASH_COLLECTIONS = ["trash_products", "trash_clients", "trash_services", "trash_sales", "trash_transactions"];
const MARKER_PURGE_BATCH = 400;
const MAX_MARKER_PURGE_ROUNDS = 25; // up to 10,000 markers per facility per day

exports.purgeOldTrash = onSchedule("every 24 hours", async () => {
  const cutoff = admin.firestore.Timestamp.fromDate(
    new Date(Date.now() - TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000)
  );

  const facilitiesSnap = await db.collection("facilities").get();

  for (const facilityDoc of facilitiesSnap.docs) {
    const facilityId = facilityDoc.id;

    for (const trashCollection of TRASH_COLLECTIONS) {
      try {
        const oldItemsSnap = await db
          .collection("facilities")
          .doc(facilityId)
          .collection(trashCollection)
          .where("deletedAt", "<", cutoff)
          .limit(300)
          .get();

        if (oldItemsSnap.empty) continue;

        // Trashed products leave their batches subcollection dangling
        // (Firestore doesn't cascade-delete subcollections) - clean that
        // up too when a product is actually purged for good, or it's
        // orphaned data in Firestore forever with nothing pointing to it.
        if (trashCollection === "trash_products") {
          for (const doc of oldItemsSnap.docs) {
            const batchesRef = db
              .collection("facilities")
              .doc(facilityId)
              .collection("products")
              .doc(doc.id)
              .collection("batches");
            await db.recursiveDelete(batchesRef);
          }
        }

        const batch = db.batch();
        oldItemsSnap.docs.forEach((doc) => batch.delete(doc.ref));
        await batch.commit();
      } catch (error) {
        console.error(`Error purging ${trashCollection} for facility ${facilityId}:`, error);
      }
    }

    // BE1b-2: the summary triggers' "already counted" markers. Kept
    // PROCESSED_EVENT_RETENTION_DAYS, long after an event can be delivered
    // again (24 h retry window), then removed here rather than by a TTL
    // policy, which would need a console step. A busy facility writes
    // hundreds a day, so this loops in batches, with a cap per run; what is
    // left waits for tomorrow. One-field range query: no composite index.
    try {
      const markerCutoff = admin.firestore.Timestamp.fromDate(
        new Date(Date.now() - PROCESSED_EVENT_RETENTION_DAYS * 24 * 60 * 60 * 1000)
      );
      for (let round = 0; round < MAX_MARKER_PURGE_ROUNDS; round++) {
        const oldMarkers = await db
          .collection("facilities")
          .doc(facilityId)
          .collection(PROCESSED_EVENTS)
          .where("processedAt", "<", markerCutoff)
          .limit(MARKER_PURGE_BATCH)
          .get();
        if (oldMarkers.empty) break;
        const batch = db.batch();
        oldMarkers.docs.forEach((doc) => batch.delete(doc.ref));
        await batch.commit();
        if (oldMarkers.size < MARKER_PURGE_BATCH) break;
      }
    } catch (error) {
      console.error(`Error purging ${PROCESSED_EVENTS} for facility ${facilityId}:`, error);
    }
  }

  console.log("Trash purge sweep complete.");
});

/**
 * Records a once-daily snapshot of each facility's current balances -
 * total product stock value, total outstanding debt, and total client
 * count. Unlike the flow-metric aggregates above (sales, services,
 * transactions - each already has its own daily summary, built from
 * records that get created once and never change), these three are
 * point-in-time balances that get updated in place as debts are paid
 * down or stock moves, not appended as new records the way a sale is -
 * there's no way to reconstruct "what was the outstanding debt last
 * Tuesday" after the fact from the raw collections alone. This is what
 * makes a dashboard trend indicator for these three cards possible at
 * all: without a daily record of what the value actually was, there's
 * nothing to compare today's figure against.
 *
 * Formulas mirror the client-side computations exactly - ProductProvider.
 * totalProductValue ((stockQty + sellableQty) * buyPrice, summed),
 * DebtProvider.totalOutstanding (amountOwed, summed), ClientProvider.
 * clients.length (a plain count) - kept in sync deliberately, since a
 * snapshot computed with a different formula than what's shown live
 * would make the two numbers subtly, silently disagree.
 */
exports.recordDailySnapshots = onSchedule(
  { schedule: "0 0 * * *", timeZone: "Africa/Dar_es_Salaam" },
  async (event) => {
  // WHICH DAY (BE1b-2). This runs at 00:00 EAT and records the balances as
  // the day that has just ENDED left them, so it is filed under that day:
  // the app reads "yesterday's" snapshot as the balance at the end of
  // yesterday (Insights, the daily report, the dashboard's previous period).
  // The UTC date gave that day too, but only by luck - at 00:00 EAT it is
  // still 21:00 the day before in UTC - and it would have flipped for a run
  // that started after 03:00 EAT. Now it is the East Africa day before the
  // SCHEDULED time, so a late or repeated run files under the same day.
  const ranAt = event && event.scheduleTime ? new Date(event.scheduleTime) : new Date();
  const today = dayKeyEAT(new Date(ranAt.getTime() - 24 * 60 * 60 * 1000)); // YYYY-MM-DD, the day that ended

  const facilitiesSnap = await db.collection("facilities").get();

  for (const facilityDoc of facilitiesSnap.docs) {
    const facilityId = facilityDoc.id;

    try {
      const [productsSnap, debtsSnap, clientsCountSnap] = await Promise.all([
        db.collection("facilities").doc(facilityId).collection("products").get(),
        db.collection("facilities").doc(facilityId).collection("debts").get(),
        db.collection("facilities").doc(facilityId).collection("clients").count().get(),
      ]);

      let totalProductValue = 0;
      const sellableStock = {};
      productsSnap.docs.forEach((doc) => {
        const d = doc.data();
        const stockQty = Number(d.stockQty) || 0;
        const sellableQty = Number(d.sellableQty) || 0;
        const buyPrice = Number(d.buyPrice) || 0;
        totalProductValue += (stockQty + sellableQty) * buyPrice;
        sellableStock[doc.id] = sellableQty;
      });

      let totalOutstanding = 0;
      debtsSnap.docs.forEach((doc) => {
        const d = doc.data();
        totalOutstanding += Number(d.amountOwed) || 0;
      });

      const totalClients = clientsCountSnap.data().count;

      await Promise.all([
        db
          .collection("facilities")
          .doc(facilityId)
          .collection("dailySnapshots")
          .doc(today)
          .set({
            totalProductValue,
            totalOutstanding,
            totalClients,
            recordedAt: admin.firestore.FieldValue.serverTimestamp(),
          }),
        db
          .collection("facilities")
          .doc(facilityId)
          .collection("dailyStockSnapshots")
          .doc(today)
          .set({
            sellableStock,
            recordedAt: admin.firestore.FieldValue.serverTimestamp(),
          }),
      ]);
    } catch (error) {
      console.error(`Error recording daily snapshot for facility ${facilityId}:`, error);
    }
  }

  console.log("Daily snapshot sweep complete.");
});

// Mirrors SubscriptionProvider's exact status/wording logic (Dart side)
// so the Notifications screen finally has something real to show for
// subscription/trial expiry - previously this only ever existed as a
// live computation on the Dashboard, never written anywhere, so it
// could never appear in the Notifications screen no matter how that
// screen filtered.
//
// Runs daily. For each facility close enough to needing attention
// (grace, locked, or 7 days or fewer remaining on an active/trial
// period), upserts one notification at a fixed document ID -
// refreshing the day-count wording each run without creating a new
// document every day, and without resetting readAt on a notification
// someone's already seen (createdAt is only set on first write, via
// merge). Set to expire in 2 days as a safety net: as long as this
// function keeps running daily, the notification stays current; if it
// ever stops, the notification quietly disappears instead of
// lingering with stale information. Once a facility no longer needs
// attention (renewed, or never had a subscription/trial date at all),
// any existing notification is deleted.
const kGracePeriodDays = 3;
const kAttentionThresholdDays = 7;

exports.checkSubscriptionExpiry = onSchedule(
  { schedule: "30 0 * * *", timeZone: "Africa/Dar_es_Salaam" },
  async () => {
  const facilitiesSnap = await db.collection("facilities").get();

  for (const facilityDoc of facilitiesSnap.docs) {
    const facilityId = facilityDoc.id;
    const notifRef = db
      .collection("facilities")
      .doc(facilityId)
      .collection("notifications")
      .doc("subscription_expiring");

    try {
      const data = facilityDoc.data() || {};
      const subscriptionExpiresAt = data.subscriptionExpiresAt ? data.subscriptionExpiresAt.toDate() : null;
      const trialExpiresAt = data.trialExpiresAt ? data.trialExpiresAt.toDate() : null;
      const isTrial = subscriptionExpiresAt === null;
      const expiresAt = subscriptionExpiresAt || trialExpiresAt;

      // Neither date set at all - an "open," indefinite trial (a
      // facility created before this feature existed). Nothing to
      // warn about, and nothing to clean up either, so just move on.
      if (expiresAt === null) continue;

      const now = new Date();
      const graceEnd = new Date(expiresAt.getTime() + kGracePeriodDays * 24 * 60 * 60 * 1000);
      const isLocked = now >= graceEnd;
      const isGrace = !isLocked && now >= expiresAt;
      // Mirrors SubscriptionProvider.daysRemaining exactly - truncate to
      // whole hours first, then divide by 24 and ceil - not a direct
      // ceil of the raw millisecond difference. The two disagree at
      // specific boundary moments (confirmed: exactly 7 days + 30
      // minutes remaining gives Dart 7 but a raw-ms ceil 8), which
      // silently failed the <=7 threshold here even while the
      // Dashboard and bell, reading Dart's own number, already showed
      // "7 days" and lit up red - exactly the mismatch this function
      // exists to prevent.
      const diffHours = Math.trunc((expiresAt.getTime() - now.getTime()) / (60 * 60 * 1000));
      const daysRemaining = diffHours >= 0 ? Math.ceil(diffHours / 24) : -Math.ceil(-diffHours / 24);
      const needsAttention = isLocked || isGrace || daysRemaining <= kAttentionThresholdDays;

      if (!needsAttention) {
        // Was flagged before, isn't anymore (renewed, most likely) -
        // remove any notification left over from an earlier run.
        await notifRef.delete().catch(() => {});
        continue;
      }

      let title;
      let message;
      if (isLocked) {
        title = isTrial ? "Trial Ended" : "Subscription Expired";
        message = isTrial
          ? "Your trial has ended. The app is in read-only mode."
          : "Your subscription has expired. The app is in read-only mode.";
      } else if (isGrace) {
        title = isTrial ? "Trial Ended" : "Subscription Expired";
        message = isTrial
          ? "Your trial has ended. You have a few days of grace before read-only mode begins."
          : "Your subscription has expired. You have a few days of grace before read-only mode begins.";
      } else if (isTrial) {
        title = "Trial Expiring Soon";
        message = `Your trial expires in ${daysRemaining} day${daysRemaining === 1 ? "" : "s"}.`;
      } else {
        title = "Subscription Expiring Soon";
        message = `Your subscription expires in ${daysRemaining} day${daysRemaining === 1 ? "" : "s"}.`;
      }

      const notifExpiresAt = new Date(now.getTime() + 2 * 24 * 60 * 60 * 1000);
      const existing = await notifRef.get();

      const payload = {
        type: "subscriptionExpiring",
        title,
        message,
        expiresAt: admin.firestore.Timestamp.fromDate(notifExpiresAt),
      };
      if (!existing.exists) {
        payload.createdAt = admin.firestore.FieldValue.serverTimestamp();
      }
      await notifRef.set(payload, { merge: true });
    } catch (error) {
      console.error(`Error checking subscription expiry for facility ${facilityId}:`, error);
    }
  }
});

/**
 * Delete Facility - a Platform Admin action, not a facility-admin one.
 * Deletes every business record for the facility AND the facility
 * document itself, removes the facility's reference from every user who
 * has it (not just the caller - any admin or assistant assigned to this
 * facility), and deletes the facility's logo from Storage if it has one.
 *
 * Now uses a single recursiveDelete on the facility document itself
 * rather than looping through a manually maintained subcollection list -
 * that list previously missed trash_products, trash_clients,
 * trash_services, trash_sales, and payment_submissions (all real
 * subcollections, confirmed against firestore.rules), which would have
 * silently survived this function untouched. recursiveDelete on the
 * whole document closes that gap completely, and stays complete even if
 * a new subcollection is added later and nobody remembers to update a
 * list for it.
 *
 * This is what a manual Firestore deletion can't safely do on its own:
 * a client can delete the facility document, but it can't reach into
 * every other user's document to clean up their reference to it, and it
 * can't recursively delete subcollections without reading and deleting
 * every document one by one. Restricted to Platform Admins - this is
 * irreversible and affects accounts beyond the caller's own, so it's a
 * platform-level action, not something a facility admin should be able
 * to trigger themselves. See deleteOwnFacility below for the
 * facility-admin equivalent, which additionally blocks on assigned
 * assistants - a restriction that doesn't apply here, since a Platform
 * Admin cleaning up a facility isn't blocked by staff still being
 * assigned to it.
 */
exports.deleteFacility = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError(
      "unauthenticated",
      "You must be signed in to do this."
    );
  }

  const facilityId = data && data.facilityId;
  if (!facilityId || typeof facilityId !== "string") {
    throw new functions.https.HttpsError(
      "invalid-argument",
      "facilityId is required."
    );
  }

  // Only a Platform Admin can do this - checked directly here since
  // this bypasses Firestore rules entirely (Admin SDK), same reasoning
  // as wipeFacilityData's own check above.
  const platformAdminDoc = await db.collection("platform_admins").doc(context.auth.uid).get();
  if (!platformAdminDoc.exists) {
    throw new functions.https.HttpsError(
      "permission-denied",
      "Only a Platform Admin can delete a facility."
    );
  }

  const facilityRef = db.collection("facilities").doc(facilityId);
  const facilityDoc = await facilityRef.get();
  if (!facilityDoc.exists) {
    throw new functions.https.HttpsError(
      "not-found",
      "This facility no longer exists."
    );
  }

  // Everything past this point is wrapped in one try/catch - any
  // unexpected error (a permissions issue, a malformed record, anything
  // not already an HttpsError above) now surfaces its real message to
  // the client instead of falling through to Firebase's generic
  // "internal" error, which hides the actual cause entirely. The real
  // message is also always in the Cloud Functions logs regardless -
  // Firebase Console -> Functions -> Logs, or `firebase functions:log`
  // - but this makes the common case visible without needing to go
  // looking for it.
  try {
    // The facility's logo isn't touched by deleting the Firestore
    // document - cleaned up here explicitly so it doesn't become an
    // orphaned file in Storage. Not every facility has one, so a
    // missing-file error here is expected and fine, not a real failure.
    try {
      await admin.storage().bucket().file(`facility_logos/${facilityId}.png`).delete();
    } catch (storageError) {
      // No logo existed for this facility - nothing to clean up.
    }

    // Remove this facility from every user who has it - not just the
    // caller. An assistant (or another admin) left with a reference to
    // a now-deleted facility is exactly the dangling-reference problem
    // a manual Firestore deletion can't fix on its own.
    const affectedUsers = await db
      .collection("users")
      .where("facilityIds", "array-contains", facilityId)
      .get();

    if (!affectedUsers.empty) {
      const batch = db.batch();
      affectedUsers.forEach((userDoc) => {
        const userData = userDoc.data();
        const remainingFacilities = (userData.facilities || []).filter(
          (f) => f && f.facilityId !== facilityId
        );
        const remainingFacilityIds = (userData.facilityIds || []).filter(
          (id) => id !== facilityId
        );
        batch.update(userDoc.ref, {
          facilities: remainingFacilities,
          facilityIds: remainingFacilityIds,
        });
      });
      await batch.commit();
    }

    // Recursively deletes the facility document AND every subcollection
    // beneath it in one call - replaces the previous manual loop through
    // a hardcoded subcollection list (which missed several real
    // subcollections - see the comment above this function) with
    // something that's inherently complete, not dependent on a list
    // staying accurate over time.
    await admin.firestore().recursiveDelete(facilityRef);

    return { success: true, usersUpdated: affectedUsers.size };
  } catch (error) {
    console.error(`deleteFacility failed for ${facilityId}:`, error);
    throw new functions.https.HttpsError(
      "internal",
      `Could not delete this facility: ${error.message || error}`
    );
  }
});

/**
 * Delete Own Facility - a facility Admin deleting a facility they
 * themselves created, from the View Facilities screen. Distinct from
 * deleteFacility above (which is a Platform Admin action with no
 * assistant restriction) in two ways: restricted to the facility's own
 * creator rather than a Platform Admin, and blocks entirely if any
 * assistant is still assigned - removing someone's access out from under
 * them as a side effect of an unrelated delete isn't something a regular
 * facility Admin should be able to do silently, the way a Platform Admin
 * cleanup action reasonably can.
 *
 * Uses recursiveDelete on the whole facility document, same reasoning as
 * deleteFacility above - inherently complete, not dependent on a
 * manually maintained subcollection list ever falling out of date.
 */
exports.deleteOwnFacility = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError(
      "unauthenticated",
      "You must be signed in to do this."
    );
  }

  const facilityId = data && data.facilityId;
  if (!facilityId || typeof facilityId !== "string") {
    throw new functions.https.HttpsError(
      "invalid-argument",
      "facilityId is required."
    );
  }

  const callerUid = context.auth.uid;
  const facilityRef = db.collection("facilities").doc(facilityId);
  const facilityDoc = await facilityRef.get();

  if (!facilityDoc.exists) {
    throw new functions.https.HttpsError("not-found", "Facility not found.");
  }

  // Only this facility's own creator can delete it this way - checked
  // here server-side, not just assumed from whatever the client claims.
  const facilityData = facilityDoc.data();
  if (facilityData.createdBy !== callerUid) {
    throw new functions.https.HttpsError(
      "permission-denied",
      "Only this facility's admin can delete it."
    );
  }

  // E4b2 (W4): and still an active admin - a creator who was later
  // deactivated or demoted could delete everything in it before.
  const callerDoc = await db.collection("users").doc(callerUid).get();
  if (!isActiveAdmin(callerDoc.data())) {
    throw new functions.https.HttpsError(
      "permission-denied",
      "Only an active admin can delete a facility."
    );
  }

  // Re-checked here too, not just in the client's UI - a client-side
  // check alone can always be bypassed by calling this function
  // directly.
  const assistantsSnap = await db
    .collection("users")
    .where("role", "==", "assistant")
    .where("facilityIds", "array-contains", facilityId)
    .limit(1)
    .get();

  if (!assistantsSnap.empty) {
    throw new functions.https.HttpsError(
      "failed-precondition",
      "Remove or reassign all assistants before deleting this facility."
    );
  }

  try {
    // The logo file in Storage isn't touched by deleting the Firestore
    // document - cleaned up here explicitly so it doesn't become an
    // orphaned file. Not every facility has one, so a missing-file
    // error here is expected and fine, not a real failure.
    try {
      await admin.storage().bucket().file(`facility_logos/${facilityId}.png`).delete();
    } catch (storageError) {
      // No logo existed for this facility - nothing to clean up.
    }

    // Remove this facility from every user who has it - not just the
    // caller. Mirrors deleteFacility above: an assistant left with a
    // reference to a now-deleted facility is exactly the
    // dangling-reference problem a manual client-side update can't
    // reliably fix (assistants aren't in the caller's own account, so
    // the caller updating only themselves would leave every assistant's
    // account still pointing at a facility that's gone).
    const affectedUsers = await db
      .collection("users")
      .where("facilityIds", "array-contains", facilityId)
      .get();

    if (!affectedUsers.empty) {
      const batch = db.batch();
      affectedUsers.forEach((userDoc) => {
        const userData = userDoc.data();
        const remainingFacilities = (userData.facilities || []).filter(
          (f) => f && f.facilityId !== facilityId
        );
        const remainingFacilityIds = (userData.facilityIds || []).filter(
          (id) => id !== facilityId
        );
        batch.update(userDoc.ref, {
          facilities: remainingFacilities,
          facilityIds: remainingFacilityIds,
        });
      });
      await batch.commit();
    }

    // Recursively deletes the facility document and every subcollection
    // beneath it - products (and each product's own batches
    // sub-subcollection), sales, clients, debts, payments, activity
    // logs, every precomputed summary collection, trash, pending
    // payment submissions, all of it - in one call, inherently
    // complete rather than dependent on a hardcoded list.
    await admin.firestore().recursiveDelete(facilityRef);

    return { success: true, usersUpdated: affectedUsers.size };
  } catch (error) {
    console.error(`deleteOwnFacility failed for ${facilityId}:`, error);
    throw new functions.https.HttpsError(
      "internal",
      `Could not delete this facility: ${error.message || error}`
    );
  }
});

/**
 * Remove User (Platform Admin) - permanently deletes a deactivated
 * user's account (Firestore profile + Firebase Auth), platform-wide -
 * not scoped to sharing a facility with the caller, since a Platform
 * Admin oversees every facility, not just some of them. Deliberately
 * restricted to accounts already status === 'deactivated', mirroring
 * the same safety gate already used in the client UI for facility
 * Admins removing their own assistants - even a fully trusted Platform
 * Admin shouldn't be able to permanently delete a currently-active
 * account in one click without deactivating it first. A Platform
 * Admin's own account can never be removed this way, regardless of
 * status, for the same reason it can never be deactivated at all.
 */
exports.platformRemoveUser = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError(
      "unauthenticated",
      "You must be signed in to do this."
    );
  }

  const targetUid = data && data.userId;
  if (!targetUid || typeof targetUid !== "string") {
    throw new functions.https.HttpsError(
      "invalid-argument",
      "userId is required."
    );
  }

  const callerUid = context.auth.uid;
  const callerPlatformAdminDoc = await db
    .collection("platform_admins")
    .doc(callerUid)
    .get();
  if (!callerPlatformAdminDoc.exists) {
    throw new functions.https.HttpsError(
      "permission-denied",
      "Only a Platform Admin can remove a user this way."
    );
  }

  const targetDoc = await db.collection("users").doc(targetUid).get();

  if (!targetDoc.exists) {
    // Firestore doc already gone - still attempt the Auth cleanup in
    // case that's the part left dangling (an account whose profile was
    // removed by an older path). Safe here: only a Platform Admin gets
    // this far.
    try {
      await admin.auth().deleteUser(targetUid);
    } catch (error) {
      // Already gone from Auth too, or never existed.
    }
    return { success: true };
  }

  const targetIsPlatformAdmin = await db
    .collection("platform_admins")
    .doc(targetUid)
    .get();
  if (targetIsPlatformAdmin.exists) {
    throw new functions.https.HttpsError(
      "failed-precondition",
      "A Platform Admin's own account can't be removed this way."
    );
  }

  const targetData = targetDoc.data();
  const targetStatus = (targetData.status || "active").toString();
  if (targetStatus !== "deactivated") {
    throw new functions.https.HttpsError(
      "failed-precondition",
      "Deactivate this account first before removing it."
    );
  }

  try {
    await db.collection("users").doc(targetUid).delete();
  } catch (error) {
    console.error(
      `platformRemoveUser: failed to delete Firestore doc for ${targetUid}:`,
      error
    );
    throw new functions.https.HttpsError(
      "internal",
      `Could not remove this user's profile: ${error.message || error}`
    );
  }

  try {
    await admin.auth().deleteUser(targetUid);
  } catch (error) {
    // The Firestore profile is already gone at this point - a failure
    // here is logged but doesn't roll back or fail the whole
    // operation, since the account's access is already fully revoked
    // either way.
    console.error(
      `platformRemoveUser: failed to delete Auth account for ${targetUid}:`,
      error
    );
  }

  return { success: true };
});

// ---------------------------------------------------------------------------
// Notification triggers: each of these fires the moment a specific kind of
// record is created, and writes a single, real `notifications` document -
// the piece the Dashboard bell dropdown and the full Notifications screen
// both read from. Every one of these is ephemeral (no expiresAt) rather
// than persistent, since each represents a one-time event that happened
// once, not an ongoing condition like a promotion - it should simply
// disappear once someone's actually seen it, matching how
// FacilityNotification.isCurrentlyVisible already treats ephemeral entries.
// ---------------------------------------------------------------------------

function formatTsh(amount) {
  return Math.round(amount).toLocaleString("en-US");
}

// ONE PER EVENT (BE1b-2, BACKEND_AUDIT finding 5). These used .add(), a new
// random id each time, so a repeated event (at-least-once delivery, or a
// retry) gave a second copy of the same notice. The id is now made from the
// event's id, `<type>_<eventId>`, and written with create(): a repeat finds it
// already there and stops. The content is unchanged. (The app never looks a
// notification up by its id; the ids are opaque to it.)
async function createNotificationOnce(facilityId, type, event, data) {
  const ref = db
    .collection("facilities")
    .doc(facilityId)
    .collection("notifications")
    .doc(`${type}_${eventDocId(event)}`);
  try {
    await ref.create(data);
  } catch (error) {
    // 6 = ALREADY_EXISTS: this event's notification was written by an
    // earlier delivery. Done; anything else is a real failure (retried).
    if (error && (error.code === 6 || error.code === "already-exists")) {
      console.log(`${ref.path} already exists; repeat of event ${event.id} ignored`);
      return;
    }
    throw error;
  }
}

exports.notifyOnPaymentReceived = onDocumentCreated(
  { document: "facilities/{facilityId}/payments/{paymentId}", ...RETRY },
  async (event) => {
    const { facilityId, paymentId } = event.params;
    const payment = event.data?.data();

    if (!payment || typeof payment.amount !== "number") return;
    if (isTooOld(event, "notifyOnPaymentReceived")) return;

    // clientName isn't stored on the payment document itself (see
    // Payment.fromFirestore in the Flutter app, which looks it up
    // separately at read time) - so it's looked up here too, rather
    // than assumed. A payment can also exist with no clientId at all
    // (e.g. a walk-in sale paid on the spot), which is a valid case,
    // not an error - falls back to a generic label instead of skipping
    // the notification entirely.
    let clientName = "a client";
    if (payment.clientId) {
      const clientSnap = await db
        .collection("facilities")
        .doc(facilityId)
        .collection("clients")
        .doc(payment.clientId)
        .get();
      if (clientSnap.exists && clientSnap.data().name) {
        clientName = clientSnap.data().name;
      }
    }

    await createNotificationOnce(facilityId, "paymentReceived", event, {
      type: "paymentReceived",
      title: "Payment Received",
      message: `From ${clientName} · Tsh ${formatTsh(payment.amount)}`,
      relatedEntityType: "payment",
      relatedEntityId: paymentId,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  }
);

exports.notifyOnServiceRecorded = onDocumentCreated(
  { document: "facilities/{facilityId}/services/{serviceId}", ...RETRY },
  async (event) => {
    const { facilityId, serviceId } = event.params;
    const service = event.data?.data();

    if (!service) return;
    if (isTooOld(event, "notifyOnServiceRecorded")) return;

    const clientName = service.clientName || "a client";
    const serviceName = service.name || "Service";

    await createNotificationOnce(facilityId, "serviceRecorded", event, {
      type: "serviceRecorded",
      title: "Service Recorded",
      message: `Client: ${clientName} · ${serviceName}`,
      relatedEntityType: "service",
      relatedEntityId: serviceId,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  }
);

exports.notifyOnNewClient = onDocumentCreated(
  { document: "facilities/{facilityId}/clients/{clientId}", ...RETRY },
  async (event) => {
    const { facilityId, clientId } = event.params;
    const client = event.data?.data();

    if (!client || !client.name) return;
    if (isTooOld(event, "notifyOnNewClient")) return;

    const phonePart = client.phone ? ` · ${client.phone}` : "";

    await createNotificationOnce(facilityId, "newClient", event, {
      type: "newClient",
      title: "New Client Added",
      message: `${client.name}${phonePart}`,
      relatedEntityType: "client",
      relatedEntityId: clientId,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  }
);

// ---------------------------------------------------------------------------
// Product stock-status change notifications: mirrors
// Product.primaryStatus / Product.hasRestockShelfAlert from the Flutter app
// (lib/models/product.dart) in JavaScript, since Cloud Functions can't call
// Dart code directly. IMPORTANT: if the threshold logic in product.dart
// ever changes, this must be updated to match, or the two will silently
// drift apart - there is no shared source of truth between the two
// languages here.
//
// Fires only on a genuine transition into a worse status (or newly needing
// a shelf restock), never on every product write - editing a product's
// name or price, for instance, leaves its status unchanged and produces
// no notification. Also never fires on improvement (e.g. restocked back
// to "in stock" isn't an alert).
// ---------------------------------------------------------------------------

const DEFAULT_SHELF_MIN_LEVEL = 3;
const DEFAULT_LOW_STOCK_THRESHOLD = 5;
const DEFAULT_REORDER_POINT = 10;

function pickEffectiveThreshold(explicitVal, computedVal, defaultVal) {
  if (typeof explicitVal === "number") return explicitVal;
  if (typeof computedVal === "number") return computedVal;
  return defaultVal;
}

function computeProductStatus(product) {
  const stockQty = product.stockQty || 0;
  const sellableQty = product.sellableQty || 0;
  const totalStock = stockQty + sellableQty;

  if (totalStock === 0) {
    return product.hasEverHadStock ? "criticalStock" : "neverStocked";
  }

  const lowStockThreshold = pickEffectiveThreshold(
    product.lowStockThreshold,
    product.computedLowStockThreshold,
    DEFAULT_LOW_STOCK_THRESHOLD
  );
  if (totalStock <= lowStockThreshold) return "lowStock";

  const reorderPoint = pickEffectiveThreshold(
    product.reorderPoint,
    product.computedReorderPoint,
    DEFAULT_REORDER_POINT
  );
  if (totalStock <= reorderPoint) return "reorderSoon";

  return "inStock";
}

function computeHasRestockShelfAlert(product) {
  const shelfMinLevel = pickEffectiveThreshold(
    product.shelfMinLevel,
    product.computedShelfMinLevel,
    DEFAULT_SHELF_MIN_LEVEL
  );
  const sellableQty = product.sellableQty || 0;
  const stockQty = product.stockQty || 0;
  const deficit = shelfMinLevel - sellableQty;
  if (deficit <= 0) return false;
  return stockQty >= deficit;
}

const STATUS_NOTIFICATION_INFO = {
  criticalStock: { type: "criticalStock", title: "Critical - Out of Stock Everywhere" },
  lowStock: { type: "lowStock", title: "Low Stock" },
  reorderSoon: { type: "reorderSoon", title: "Reorder Soon" },
};

exports.notifyOnProductStatusChange = onDocumentUpdated(
  { document: "facilities/{facilityId}/products/{productId}", ...RETRY },
  async (event) => {
    const { facilityId, productId } = event.params;
    const before = event.data?.before?.data();
    const after = event.data?.after?.data();
    if (!before || !after) return;
    if (isTooOld(event, "notifyOnProductStatusChange")) return;

    const beforeStatus = computeProductStatus(before);
    const afterStatus = computeProductStatus(after);
    const beforeRestockAlert = computeHasRestockShelfAlert(before);
    const afterRestockAlert = computeHasRestockShelfAlert(after);

    const productName = after.name || "A product";
    const writes = [];

    if (afterStatus !== beforeStatus && STATUS_NOTIFICATION_INFO[afterStatus]) {
      const info = STATUS_NOTIFICATION_INFO[afterStatus];
      writes.push({
        type: info.type,
        title: info.title,
        message: `${productName} - Shelf: ${after.sellableQty || 0} · Store: ${after.stockQty || 0}`,
        relatedEntityType: "product",
        relatedEntityId: productId,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    }

    // A separate, non-exclusive signal from the primary status above - a
    // product can newly need shelf restocking without its overall status
    // changing at all (e.g. staying "in stock" the whole time).
    if (!beforeRestockAlert && afterRestockAlert) {
      writes.push({
        type: "restockShelf",
        title: "Restock Shelf",
        message: `${productName} - ${after.sellableQty || 0} on shelf · ${after.stockQty || 0} in store`,
        relatedEntityType: "product",
        relatedEntityId: productId,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    }

    if (writes.length === 0) return;

    // One event can give two notices of different types (a status and a
    // restock), so the type keeps their ids apart.
    await Promise.all(writes.map((n) => createNotificationOnce(facilityId, n.type, event, n)));
  }
);

// ---------------------------------------------------------------------------
// MEMBERSHIP - who belongs to which facility, and in what role.
//
// Everything that writes this lives in membership.js and runs here, with the
// Admin SDK, after checking who is asking. The app no longer writes any of
// it directly (see firestore.rules): that's what stops a person writing
// themselves into someone else's facility, marking themselves approved, or
// choosing their own trial length.
// ---------------------------------------------------------------------------
const { randomInt } = require("crypto");
const { onCall, HttpsError } = require("firebase-functions/v2/https");

// WHERE THESE RUN. The database lives in africa-south1 (Johannesburg), and each
// of these makes several sequential database round trips. Run from the
// default region (us-central1) every one of those crossed continents, on top of
// the cold start - registering took many seconds, with nothing on screen to
// say why. Next to the database it's a few milliseconds a trip.
//
// africa-south1 only offers 2nd generation functions, which is why these are
// onCall from firebase-functions/v2 rather than functions.https.onCall.
// (The app must call the same region: see kMembershipFunctionsRegion.)
//
// Every callable is deployed open to be CALLED by anyone - the deploy tool
// grants that itself for callables - which it has to be, because
// checkInviteCode runs before the person has an account. That is permission
// to call the endpoint, not permission to DO anything: each function checks
// who is asking (membership.js) and refuses what they aren't entitled to.
const MEMBERSHIP_REGION = "africa-south1";
const membership = require("./membership").create({
  db,
  // Deactivating an assistant disables their sign-in; removing one signs
  // them out (C2, E4b2).
  auth: admin.auth(),
  FieldValue: admin.firestore.FieldValue,
  Timestamp: admin.firestore.Timestamp,
  HttpsError,
  randomInt,
});

// membership.js takes (data, context); a 2nd gen callable receives one request
// object. This adapts one to the other, so membership.js - and its unit
// tests - stay exactly as they were.
//
// ipHash (P1): the invite-code rate limit counts a caller with no account by
// IP. Only the hash is passed on; the raw address never leaves this adapter.
const { hashIp } = require("./membership").helpers;
function membershipCallable(name) {
  return onCall({ region: MEMBERSHIP_REGION }, (request) =>
    membership[name](request.data, {
      auth: request.auth,
      ipHash: hashIp(request.rawRequest && request.rawRequest.ip),
    })
  );
}

// Callable by anyone, signed in or not: the registration screen checks an
// invite code before the person has an account. Answers only whether the
// code works, and the facility's name and type - never its id.
exports.checkInviteCode = membershipCallable("checkInviteCode");
exports.registerOwner = membershipCallable("registerOwner");
exports.joinWithInvite = membershipCallable("joinWithInvite");
// For someone already registered who has no facility any more (removed from
// theirs): ask to join another with a fresh invite code.
exports.joinFacilityWithInvite = membershipCallable("joinFacilityWithInvite");
exports.addFacility = membershipCallable("addFacility");
exports.createInviteCode = membershipCallable("createInviteCode");
exports.reassignAssistant = membershipCallable("reassignAssistant");
exports.removeAssistantFromFacility = membershipCallable("removeAssistantFromFacility");
// Approve, reject, deactivate or reactivate an assistant - stamped by the
// server, with a history. Reject also removes them from the facility.
exports.setAssistantStatus = membershipCallable("setAssistantStatus");
// The operator console's deactivate / reactivate (Platform Admins only),
// which also switches the person's sign-in off or on (E4b2, W5).
exports.platformSetUserStatus = membershipCallable("platformSetUserStatus");

// Called by the Edit Facility screen right after saving, so the new name
// shows straight away.
exports.syncFacilityDetails = membershipCallable("syncFacilityDetails");

// The safety net behind it: whatever edits a facility's name or type (or an
// Other facility's typeDetail, RW2b2) -
// this screen, a Platform Admin, anything - every member's copy follows.
exports.syncFacilityDetailsOnWrite = onDocumentUpdated(
  "facilities/{facilityId}",
  async (event) => {
    const before = event.data?.before?.data();
    const after = event.data?.after?.data();
    if (!before || !after) return;
    if (before.name === after.name && before.type === after.type && before.typeDetail === after.typeDetail) return;
    await membership.propagateFacilityDetails(event.params.facilityId);
  }
);

// ---------------------------------------------------------------------------
// WIPE AND DELETE (BE1b-3, BACKEND_AUDIT findings 4 and 10). Three callables,
// now 2nd gen in africa-south1 next to the database, with the SAME names and
// the SAME checks of who may call as the 1st-gen ones in us-central1 they
// replace. (Those stay deployed until installed apps have updated; the owner
// deletes them. A function is named by region and name, so both can exist.)
//
// Each call does at most about 40 seconds of work (facility_deletion.js) and
// answers { done, removed, failures }; the app calls again until done:true.
// Success is never claimed while something failed: a failure answers
// done:false with the step that failed, the facility stays flagged, and the
// next call resumes.
// ---------------------------------------------------------------------------

const facilityDeletion = require("./facility_deletion").create({
  db,
  // Looked up on use, not here: at load time (the deploy reads this file)
  // there is no default bucket configured, and bucket() would throw.
  bucket: {
    file: (name) => admin.storage().bucket().file(name),
    deleteFiles: (options) => admin.storage().bucket().deleteFiles(options),
  },
  FieldValue: admin.firestore.FieldValue,
  Timestamp: admin.firestore.Timestamp,
  HttpsError,
});

// Room for the slowest chunk after the 40-second budget, and memory for
// 400-document chunks with their batches.
const DELETION_OPTIONS = { region: MEMBERSHIP_REGION, timeoutSeconds: 300, memory: "512MiB" };

function facilityIdOf(request) {
  const facilityId = request.data && request.data.facilityId;
  if (!facilityId || typeof facilityId !== "string") {
    throw new HttpsError("invalid-argument", "facilityId is required.");
  }
  return facilityId;
}

function signedIn(request) {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "You must be signed in to do this.");
  }
  return { uid: request.auth.uid, email: (request.auth.token && request.auth.token.email) || null };
}

/**
 * Wipe All Business Data - permanently deletes the business records of one
 * facility. Deliberately does NOT touch the facility document itself (name,
 * logo, settings), the `users` collection (the team and their sign-in), the
 * subscription record (payment_submissions and the payment proofs), the
 * facility's invite codes, or the activity log, which gets one line saying
 * who wiped it (owner decisions, BE1b-3). The full list is WIPE_REMOVES in
 * facility_deletion.js.
 *
 * Restricted to admins of that facility - this is irreversible, so it
 * should never be reachable by a regular staff account.
 */
exports.wipeFacilityData = onCall(DELETION_OPTIONS, async (request) => {
  const caller = signedIn(request);
  const facilityId = facilityIdOf(request);

  // Confirm the caller is an admin and actually belongs to this facility -
  // mirrors the same check used in Firestore security rules, done here
  // explicitly since this bypasses those rules entirely (Admin SDK).
  //
  // E4b2 (W3): the role alone let a DEACTIVATED admin still listed in the
  // facility wipe it, and any Co-admin too. Now: an active admin
  // (isActiveAdmin, shared with membership.js) who created this facility,
  // or a Platform Admin. Checked again on every call of the job.
  const platformAdminDoc = await db.collection("platform_admins").doc(caller.uid).get();
  if (!platformAdminDoc.exists) {
    const userDoc = await db.collection("users").doc(caller.uid).get();
    const userData = userDoc.data();

    if (!isActiveAdmin(userData)) {
      throw new HttpsError("permission-denied", "Only an admin can wipe business data.");
    }

    const facilityIds = userData.facilityIds || [];
    if (!facilityIds.includes(facilityId)) {
      throw new HttpsError("permission-denied", "You do not belong to this facility.");
    }

    const facilityDoc = await db.collection("facilities").doc(facilityId).get();
    if (!facilityDoc.exists || facilityDoc.data().createdBy !== caller.uid) {
      throw new HttpsError("permission-denied", "Only the admin who created this facility can wipe its data.");
    }
  }

  return facilityDeletion.wipe(facilityId, caller);
});
