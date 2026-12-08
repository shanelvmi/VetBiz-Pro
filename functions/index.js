// No 1st-gen (firebase-functions/v1) function is left in this file (BE1b-4).
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { onDocumentWritten, onDocumentCreated, onDocumentUpdated } = require("firebase-functions/v2/firestore");
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const admin = require("firebase-admin");

// The callables run next to the database (africa-south1); see "WHERE THESE
// RUN" at the membership functions below. Defined here, before the first
// callable that uses it (BE1b-4).
const MEMBERSHIP_REGION = "africa-south1";

// BE1c-1: App Check on every callable, "monitor first, enforce later"
// (BACKEND_AUDIT finding 7, docs/APP_CHECK.md). While APP_CHECK_ENFORCE is
// false a call with a missing or invalid App Check token runs as before; the
// framework logs each call's token state (label callable-request-verification,
// verifications.app VALID / MISSING / INVALID) at no read or write. When the
// metrics show the real app's calls verified, the owner flips this ONE
// constant and deploys the functions: then a call without a valid token is
// refused (unauthenticated) before any handler runs. Tokens are not consumed
// (no replay protection): that needs limited-use tokens in the app.
const APP_CHECK_ENFORCE = false;
// Every callable's options start here (all 17, in this region).
const CALLABLE_OPTIONS = { region: MEMBERSHIP_REGION, enforceAppCheck: APP_CHECK_ENFORCE, consumeAppCheckToken: false };
// The same "active admin" test the membership functions use (E4b2).
const { isActiveAdmin } = require("./membership").helpers;

admin.initializeApp();
const db = admin.firestore();

// ---------------------------------------------------------------------------
// WHERE AND WHEN THE NIGHTLY JOBS RUN (BE1b-4, BACKEND_AUDIT finding 6).
// The database is in africa-south1, but Cloud Scheduler is not offered
// there, and the deploy tool creates a schedule's Scheduler job in the
// function's own region (it has no setting to put it elsewhere): a schedule
// deployed to africa-south1 would have nothing to start it. So the five
// schedules stay in us-central1, where they have always run. They are
// nightly batch jobs nobody waits on: crossing regions makes them slower,
// not wrong. The region is written out so the code says what is deployed,
// and so a change of default can't move them (and leave a second copy
// running) by accident.
//
// Each has a fixed time in East Africa time (the three sweeps used to be
// "every 24 hours", UTC). A failed run of an archive job, purgeOldTrash or
// checkSubscriptionExpiry is retried twice by Cloud Scheduler: each is safe
// to run twice (BACKEND_AUDIT section 2). recordDailySnapshots has its own
// re-run every 30 minutes instead.
// ---------------------------------------------------------------------------
const SCHEDULE_REGION = "us-central1";
const EAT = "Africa/Dar_es_Salaam";
const SCHEDULE_RETRIES = 2;
// Their reads and writes cross regions: a longer timeout, and a time budget
// inside it (sweepFacilities).
const SWEEP_OPTIONS = { region: SCHEDULE_REGION, timeZone: EAT, timeoutSeconds: 300, memory: "512MiB", retryCount: SCHEDULE_RETRIES };

// ---------------------------------------------------------------------------
// TIME BUDGET of the sweeps (BE1b-4). A sweep looks at the clock only
// between units of work (a batch committed, or a facility finished), never
// inside one, and only once this run has done at least one, so every run
// moves forward. Out of time, it notes the facility it was on in
// _jobs/<job> (server-only: no rule matches _jobs), and the next run starts
// there and then goes round to the ones before it: a large backlog is done
// over several nights, and no facility waits behind it for ever. A run that
// gets through every facility clears the note. A small project never comes
// near the budget and gets exactly what it got before (plus one read of the
// _jobs document).
// ---------------------------------------------------------------------------
const SWEEP_BUDGET_MS = 4 * 60 * 1000; // inside the 300 s timeout

// [perFacility](facilityDoc, sweep) does one facility. It calls
// sweep.progressed() after each batch it commits, and returns false if it
// stopped partway because sweep.outOfTime() said so; anything else counts as
// finished. Returns true when every facility was done.
async function sweepFacilities(jobName, perFacility) {
  const started = Date.now();
  let units = 0;
  const sweep = {
    progressed: () => {
      units++;
    },
    outOfTime: () => units > 0 && Date.now() - started >= SWEEP_BUDGET_MS,
  };

  const jobRef = db.collection("_jobs").doc(jobName);
  const jobSnap = await jobRef.get();
  const resumeAt = (jobSnap.exists && jobSnap.data().resumeAt) || null;
  const all = (await db.collection("facilities").get()).docs;
  const order = resumeAt ? [...all.filter((d) => d.id >= resumeAt), ...all.filter((d) => d.id < resumeAt)] : all;

  for (const facilityDoc of order) {
    const finished = !sweep.outOfTime() && (await perFacility(facilityDoc, sweep)) !== false;
    if (!finished) {
      await jobRef.set({ resumeAt: facilityDoc.id, stoppedAt: admin.firestore.FieldValue.serverTimestamp() });
      console.log(`${jobName}: out of time; the next run starts at facility ${facilityDoc.id}`);
      return false;
    }
    sweep.progressed();
  }
  if (resumeAt) await jobRef.set({ resumeAt: null, finishedAt: admin.firestore.FieldValue.serverTimestamp() });
  return true;
}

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

// FINDING 8 (BE1b-3). This took the 300 oldest records past the cutoff and
// skipped the ones still owing money; when all 300 owed, nothing was
// archived, the loop stopped, and the same 300 were read again every day
// while the live collection kept growing. Now the query asks for archivable
// records directly - paymentStatus 'Paid', which the app stores as
// PaymentStatus.of(totalPaid, totalAmount) (firestore.rules checks it for
// services) - oldest activity first. Composite index (paymentStatus,
// updatedAt) on sales and on services: docs/BE1B3_INDEXES.md. The amounts
// are still checked, and the next page always starts after the last record
// read, so a record the check refuses can't hold the others up either.
// Each facility on its own: one that fails is logged and the rest go on.
// BE1b-4: inside the sweep's time budget (sweepFacilities).
async function archivePaidOldRecords(jobName, liveName, archiveName) {
  const cutoff = admin.firestore.Timestamp.fromDate(
    new Date(Date.now() - ARCHIVE_AFTER_DAYS * 24 * 60 * 60 * 1000)
  );

  return sweepFacilities(jobName, async (facilityDoc, sweep) => {
    const facilityId = facilityDoc.id;
    const facilityRef = db.collection("facilities").doc(facilityId);
    try {
      let after = null;
      for (let batchNum = 0; batchNum < MAX_BATCHES_PER_FACILITY_PER_RUN; batchNum++) {
        if (sweep.outOfTime()) return false;
        let query = facilityRef
          .collection(liveName)
          .where("paymentStatus", "==", "Paid")
          .where("updatedAt", "<", cutoff)
          .orderBy("updatedAt", "asc")
          .limit(ARCHIVE_BATCH_SIZE);
        if (after) query = query.startAfter(after);
        const oldSnap = await query.get();

        if (oldSnap.empty) break;

        const batch = db.batch();
        let archivedCount = 0;

        oldSnap.docs.forEach((doc) => {
          const record = doc.data();
          const totalAmount = record.totalAmount || 0;
          const totalPaid = record.totalPaid || 0;

          // Leave records with an outstanding balance alone - they still
          // need to show up in day-to-day debtor tracking regardless of age.
          if (totalPaid < totalAmount) return;

          batch.set(facilityRef.collection(archiveName).doc(doc.id), record);
          batch.delete(doc.ref);
          archivedCount++;
        });

        if (archivedCount > 0) {
          await batch.commit();
        }
        sweep.progressed();

        // If this batch wasn't full, there's nothing older left to check.
        if (oldSnap.size < ARCHIVE_BATCH_SIZE) break;
        after = oldSnap.docs[oldSnap.docs.length - 1];
      }
    } catch (error) {
      console.error(`Error archiving ${liveName} for facility ${facilityId}:`, error);
    }
    return true;
  });
}

exports.archiveOldSales = onSchedule({ schedule: "0 2 * * *", ...SWEEP_OPTIONS }, async () => {
  const done = await archivePaidOldRecords("archiveOldSales", "sales", "archived_sales");
  console.log(done ? "Sales archive sweep complete." : "Sales archive sweep: the rest is done by the next run.");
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
// returns the writes as [{ ref, data, replace? }], each applied as set(merge)
// (set without merge when replace is true). No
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
    // [replace] (BE1c-2a, a counter built whole): set without merge.
    for (const { ref, data, replace } of writes) {
      if (replace) tx.set(ref, data);
      else tx.set(ref, data, { merge: true });
    }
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

// BE1c-2b: the Insights breakdowns of the days a change touches
// (breakdowns.js), read in [tx] and written whole in the same commit as the
// day summary, under the same marker. The reads come before any write, as a
// transaction requires: a plan returns its writes and applyOncePerEvent
// makes them after.
const breakdowns = require("./breakdowns");

async function breakdownWrites(kind, tx, facilityId, event, before, after, beforeDay, afterDay) {
  const col = db.collection("facilities").doc(facilityId).collection(breakdowns.KINDS[kind].summaries);
  const current = {};
  for (const day of new Set([before && beforeDay, after && afterDay].filter(Boolean))) {
    const snap = await tx.get(col.doc(breakdowns.docId(day)));
    current[day] = snap.exists ? snap.data() : null;
  }
  const docs = breakdowns.planChange(kind, { before, after, beforeDay, afterDay, current, event, facilityId });
  return Object.entries(docs).map(([day, data]) => ({ ref: col.doc(breakdowns.docId(day)), data, replace: true }));
}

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
      const writes = await breakdownWrites("sales", tx, facilityId, event, before, after, beforeDay, afterDay);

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
      const writes = await breakdownWrites("services", tx, facilityId, event, before, after, beforeDay, afterDay);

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
// FACILITY COUNTERS (BE1c-2a): productStats and clientStats, see counters.js.
// Counted once per event (the marker), skipped during a wipe or delete like
// the summaries above, and built from the whole collection when the counter
// has never been built (rebuiltAt missing).
// ---------------------------------------------------------------------------
const counters = require("./counters");

const counterRef = (facilityId, kind) =>
  db.collection("facilities").doc(facilityId).collection(counters.COUNTERS).doc(counters.KINDS[kind].statsId);

// Every document of the collection, only the fields the count needs, read
// in [tx] (so a change can't slip between the count and its write). Returns
// the whole counter document, stamped with the commit time.
async function countWhole(tx, facilityId, kind) {
  const k = counters.KINDS[kind];
  const snap = await tx.get(db.collection("facilities").doc(facilityId).collection(kind).select(...k.fields));
  return { ...k.totals(snap.docs), rebuiltAt: admin.firestore.FieldValue.serverTimestamp() };
}

async function applyCounterEvent(kind, triggerName, event) {
  const { facilityId } = event.params;
  const before = event.data.before.exists ? event.data.before.data() : null;
  const after = event.data.after.exists ? event.data.after.data() : null;
  if (before && !after && (await skipsBecauseOfDeletion(facilityId, event, triggerName))) return;
  const delta = counters.KINDS[kind].delta(before, after);
  const ref = counterRef(facilityId, kind);

  await applyOncePerEvent(facilityId, event, triggerName, async (tx) => {
    const current = await tx.get(ref);
    const rebuiltAt = current.exists ? current.data().rebuiltAt : null;
    // Never built: count everything now (this change included). Not merged,
    // so nothing left from before stays in it.
    if (!rebuiltAt) return [{ ref, data: await countWhole(tx, facilityId, kind), replace: true }];
    if (!delta || counters.countedByRebuild(event, rebuiltAt)) return [];
    return [{ ref, data: counters.asIncrements(delta, admin.firestore.FieldValue.increment) }];
  });
}

exports.updateProductCounters = onDocumentWritten(
  { document: "facilities/{facilityId}/products/{productId}", ...RETRY },
  (event) => applyCounterEvent("products", "updateProductCounters", event)
);

exports.updateClientCounters = onDocumentWritten(
  { document: "facilities/{facilityId}/clients/{clientId}", ...RETRY },
  (event) => applyCounterEvent("clients", "updateClientCounters", event)
);

// The owner's repair: both counters of one facility counted again from the
// whole collections. Platform Admin only. Each counter in its own
// transaction; the events before it are then skipped (rebuiltAt).
exports.rebuildFacilityCounters = onCall(CALLABLE_OPTIONS, async (request) => {
  const caller = signedIn(request);
  const facilityId = facilityIdOf(request);
  const platformAdminDoc = await db.collection("platform_admins").doc(caller.uid).get();
  if (!platformAdminDoc.exists) {
    throw new HttpsError("permission-denied", "Only a Platform Admin can rebuild the counters.");
  }
  const facility = await db.collection("facilities").doc(facilityId).get();
  if (!facility.exists) throw new HttpsError("not-found", "This facility no longer exists.");
  if (facility.data().deletionState) {
    throw new HttpsError("failed-precondition", "This facility is being wiped or deleted.");
  }
  const result = {};
  for (const kind of Object.keys(counters.KINDS)) {
    result[kind] = await db.runTransaction(async (tx) => {
      const whole = await countWhole(tx, facilityId, kind);
      tx.set(counterRef(facilityId, kind), whole);
      const counts = { ...whole };
      delete counts.rebuiltAt;
      return counts;
    });
  }
  console.log(`rebuildFacilityCounters: facility ${facilityId} by ${caller.uid}`, result);
  return result;
});

// BE1c-2b: the owner's rebuild of the Insights breakdowns (breakdowns.js) of
// one facility, days `from` to `to` ("YYYY-MM-DD", East Africa days), at most
// REBUILD_MAX_DAYS a call: a longer stretch is done in pieces. Each day and
// kind is counted from its records (live and archived, as the day summary
// counts them) in its own transaction and stamped rebuiltAt, so the events
// before it are skipped. Platform Admin only. Not needed for correctness
// (the app reads a day raw while its breakdown disagrees with its summary);
// it makes such a day cheap again.
const REBUILD_MAX_DAYS = 31;

exports.rebuildInsightsDays = onCall(CALLABLE_OPTIONS, async (request) => {
  const caller = signedIn(request);
  const facilityId = facilityIdOf(request);
  const platformAdminDoc = await db.collection("platform_admins").doc(caller.uid).get();
  if (!platformAdminDoc.exists) {
    throw new HttpsError("permission-denied", "Only a Platform Admin can rebuild the Insights days.");
  }
  const { from, to } = request.data || {};
  const days = breakdowns.dayRange(from, to, REBUILD_MAX_DAYS);
  if (!days) {
    throw new HttpsError("invalid-argument", `from and to must be days (YYYY-MM-DD), from first, at most ${REBUILD_MAX_DAYS} days.`);
  }
  const facilityRef = db.collection("facilities").doc(facilityId);
  const facility = await facilityRef.get();
  if (!facility.exists) throw new HttpsError("not-found", "This facility no longer exists.");
  if (facility.data().deletionState) {
    throw new HttpsError("failed-precondition", "This facility is being wiped or deleted.");
  }
  const Timestamp = admin.firestore.Timestamp;
  const result = [];
  for (const day of days) {
    const [start, end] = breakdowns.dayBoundsEAT(day).map((ms) => Timestamp.fromDate(new Date(ms)));
    const row = { day };
    for (const [kind, spec] of Object.entries(breakdowns.KINDS)) {
      row[kind] = await db.runTransaction(async (tx) => {
        const records = [];
        for (const name of [spec.live, spec.archive]) {
          const snap = await tx.get(facilityRef.collection(name).where(spec.dateField, ">=", start).where(spec.dateField, "<", end));
          snap.docs.forEach((d) => records.push(d.data()));
        }
        const doc = breakdowns.wholeDay(kind, records, day, facilityId);
        tx.set(facilityRef.collection(spec.summaries).doc(breakdowns.docId(day)), {
          ...doc,
          rebuiltAt: admin.firestore.FieldValue.serverTimestamp(),
        });
        return { count: doc[spec.count], capped: doc.capped };
      });
    }
    result.push(row);
  }
  console.log(`rebuildInsightsDays: facility ${facilityId}, ${from} to ${to}, by ${caller.uid}`);
  return { days: result };
});

// BE1c-2b: what last night's counter check found for one facility, for the
// operator console. _jobs has no rule (server-only), so the console asks
// here instead of reading it. Platform Admin only; reads one document.
// { day, checked, mismatch }: checked is false while the night's job has not
// reached the facility; mismatch is null when the counters agreed.
exports.getCounterCheck = onCall(CALLABLE_OPTIONS, async (request) => {
  const caller = signedIn(request);
  const facilityId = facilityIdOf(request);
  const platformAdminDoc = await db.collection("platform_admins").doc(caller.uid).get();
  if (!platformAdminDoc.exists) {
    throw new HttpsError("permission-denied", "Only a Platform Admin can see the counter check.");
  }
  const job = await db.collection("_jobs").doc(SNAPSHOT_JOB).get();
  const data = job.exists ? job.data() : {};
  return {
    day: data.day || null,
    checked: Boolean(data.done && data.done[facilityId] === true),
    mismatch: (data.counterCheck && data.counterCheck[facilityId]) || null,
  };
});

// ---------------------------------------------------------------------------
// Archiving for Services: same pattern as archiveOldSales - keeps the live
// `services` subcollection small as it grows (especially with multiple
// vets recording services daily). Keyed on `updatedAt` (last activity),
// not `serviceDate`, for the same reason as sales: a service performed
// long ago but only just settled today shouldn't vanish into the archive
// the day after being paid off. Only fully-paid services are archived;
// anything still owed stays in the live list regardless of age.
// ---------------------------------------------------------------------------

exports.archiveOldServices = onSchedule({ schedule: "20 2 * * *", ...SWEEP_OPTIONS }, async () => {
  const done = await archivePaidOldRecords("archiveOldServices", "services", "archived_services");
  console.log(done ? "Services archive sweep complete." : "Services archive sweep: the rest is done by the next run.");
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
 *
 * BE1b-4: 2nd gen in africa-south1, same name, same check (it was 1st gen
 * in us-central1; that copy stays deployed until installed apps update).
 * The data sent is ignored: only the caller's own uid is ever revoked.
 */
exports.revokeAllSessions = onCall(CALLABLE_OPTIONS, async (request) => {
  if (!request.auth) {
    throw new HttpsError(
      "unauthenticated",
      "You must be signed in to do this."
    );
  }

  try {
    await admin.auth().revokeRefreshTokens(request.auth.uid);
    return { success: true };
  } catch (error) {
    console.error("revokeAllSessions error:", error);
    throw new HttpsError(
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

// BE1b-4: at 02:40 EAT, inside the sweep's time budget (sweepFacilities).
exports.purgeOldTrash = onSchedule({ schedule: "40 2 * * *", ...SWEEP_OPTIONS }, async () => {
  const cutoff = admin.firestore.Timestamp.fromDate(
    new Date(Date.now() - TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000)
  );

  const done = await sweepFacilities("purgeOldTrash", async (facilityDoc, sweep) => {
    const facilityId = facilityDoc.id;

    for (const trashCollection of TRASH_COLLECTIONS) {
      if (sweep.outOfTime()) return false;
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
        sweep.progressed();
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
        if (sweep.outOfTime()) return false;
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
        sweep.progressed();
        if (oldMarkers.size < MARKER_PURGE_BATCH) break;
      }
    } catch (error) {
      console.error(`Error purging ${PROCESSED_EVENTS} for facility ${facilityId}:`, error);
    }
    return true;
  });

  console.log(done ? "Trash purge sweep complete." : "Trash purge sweep: the rest is done by the next run.");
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
//
// BIG FACILITIES (BE1b-3, BACKEND_AUDIT finding 3). This read every product
// and every debt of every facility in one 60-second run, so a large facility
// could stop the run and leave the facilities after it with no snapshot, and
// the stock map of one document passes 1 MiB at about 30,000 products. Now:
// - each facility on its own; one that fails is logged and retried by the
//   next run (at most SNAPSHOT_MAX_ATTEMPTS times), never stopping the others;
// - products are read in pages; outstanding debt is a sum() aggregation
//   (Firestore's sum skips values that aren't numbers; the app stores
//   amountOwed as a number);
// - the stock map stays in one document up to STOCK_PART_BYTES, exactly as
//   before. Above that it goes into sibling documents {day}_p1, {day}_p2 ...
//   (readable under the same rule) and no {day} document is written, so the
//   app finds none and uses the opening stock it computes, as it does today
//   (the report reads today's key: see BACKEND_AUDIT, open items);
// - a time budget: what isn't done when it runs out is done by the next
//   run. The job also runs every 30 minutes until 05:30 EAT; a run with
//   nothing left reads one document and stops. A facility finished by a
//   later run is recorded a little after midnight.
// Progress for the day is in _jobs/recordDailySnapshots (server-only: no rule
// matches _jobs).
const SNAPSHOT_JOB = "recordDailySnapshots";
const SNAPSHOT_BUDGET_MS = 7 * 60 * 1000; // inside the 540 s timeout
const SNAPSHOT_MAX_ATTEMPTS = 3;
const PRODUCT_PAGE = 1000;
const STOCK_PART_BYTES = 500 * 1000;

// About what Firestore counts for one map entry: the key, its terminator,
// and an 8-byte number.
const stockEntryBytes = (productId) => Buffer.byteLength(productId, "utf8") + 1 + 8;

async function snapshotFacility(facilityId, day) {
  const facilityRef = db.collection("facilities").doc(facilityId);

  let totalProductValue = 0;
  const sellableStock = {};
  let stockBytes = 0;
  let last = null;
  // BE1c-2b: the counter check (checkFacilityCounters) counts the products
  // as they go by, and reads the product counter before and after them.
  const statsCol = facilityRef.collection(counters.COUNTERS);
  const productStatsBefore = await readQuietly(statsCol.doc(counters.PRODUCT_STATS));
  const productsCounted = { total: 0, sellable: 0, lowStock: 0 };
  for (;;) {
    let page = facilityRef.collection("products").limit(PRODUCT_PAGE);
    if (last) page = page.startAfter(last);
    const productsSnap = await page.get();
    const pageCounts = counters.KINDS.products.totals(productsSnap.docs);
    for (const k of Object.keys(productsCounted)) productsCounted[k] += pageCounts[k];
    productsSnap.docs.forEach((doc) => {
      const d = doc.data();
      const stockQty = Number(d.stockQty) || 0;
      const sellableQty = Number(d.sellableQty) || 0;
      const buyPrice = Number(d.buyPrice) || 0;
      totalProductValue += (stockQty + sellableQty) * buyPrice;
      sellableStock[doc.id] = sellableQty;
      stockBytes += stockEntryBytes(doc.id);
    });
    if (productsSnap.size < PRODUCT_PAGE) break;
    last = productsSnap.docs[productsSnap.docs.length - 1];
  }

  const [debtsSum, clientsCountSnap] = await Promise.all([
    facilityRef.collection("debts").aggregate({ total: admin.firestore.AggregateField.sum("amountOwed") }).get(),
    facilityRef.collection("clients").count().get(),
  ]);
  const totalOutstanding = debtsSum.data().total || 0;
  const totalClients = clientsCountSnap.data().count;
  const [productStatsAfter, clientStats] = await Promise.all([
    readQuietly(statsCol.doc(counters.PRODUCT_STATS)),
    readQuietly(statsCol.doc(counters.CLIENT_STATS)),
  ]);
  const check = counters.checkCounters({ productStatsBefore, productStatsAfter, productsCounted, clientStats, clientsCounted: totalClients });

  await facilityRef.collection("dailySnapshots").doc(day).set({
    totalProductValue,
    totalOutstanding,
    totalClients,
    recordedAt: admin.firestore.FieldValue.serverTimestamp(),
  });

  const stockRef = facilityRef.collection("dailyStockSnapshots");
  if (stockBytes <= STOCK_PART_BYTES) {
    await stockRef.doc(day).set({
      sellableStock,
      recordedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    await removeStaleStockParts(stockRef, day, 0);
    return check;
  }
  const parts = [];
  let part = {};
  let partBytes = 0;
  for (const [id, qty] of Object.entries(sellableStock)) {
    if (partBytes + stockEntryBytes(id) > STOCK_PART_BYTES) {
      parts.push(part);
      part = {};
      partBytes = 0;
    }
    part[id] = qty;
    partBytes += stockEntryBytes(id);
  }
  parts.push(part);
  for (let i = 0; i < parts.length; i++) {
    await stockRef.doc(`${day}_p${i + 1}`).set({
      sellableStock: parts[i],
      part: i + 1,
      partCount: parts.length,
      day,
      recordedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  }
  await removeStaleStockParts(stockRef, day, parts.length);
  await stockRef.doc(day).delete();
  return check;
}

// BE1c-2b: a counter read for the check. A failed read is not the
// snapshot's failure: the check says so and the snapshot goes on.
async function readQuietly(ref) {
  try {
    const snap = await ref.get();
    return { exists: snap.exists, data: snap.exists ? snap.data() : null };
  } catch (error) {
    return { error: String((error && error.message) || error) };
  }
}

// ONE ATTEMPT PER RUN (BE1b-4). A facility gets SNAPSHOT_MAX_ATTEMPTS runs
// before the day gives up on it. Two runs that overlap (a repeated delivery,
// or a second copy of the job) both fail on the same facility, and each
// added one, so it reached the limit after fewer real runs. Now the job
// document remembers which run last counted a failure for each facility
// (attemptRuns), and the count goes up only for a run it hasn't counted,
// in a transaction. Returns the count after.
async function countFailedAttempt(jobRef, day, facilityId, runId) {
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(jobRef);
    const job = snap.exists ? snap.data() : {};
    const attempts = (job.attempts && job.attempts[facilityId]) || 0;
    // A new day has begun, or this run was already counted.
    if (job.day !== day || (job.attemptRuns && job.attemptRuns[facilityId] === runId)) return attempts;
    tx.update(jobRef, { [`attempts.${facilityId}`]: attempts + 1, [`attemptRuns.${facilityId}`]: runId });
    return attempts + 1;
  });
}

// STALE PARTS (BE1b-4). The day's stock can be written more than once (a
// facility retried by a later run, or two runs at once), and the number of
// parts depends on how many products there were at the time. A part left
// from a write with more parts, {day}_p3 after a write of two, would hold
// stock the newest write doesn't, under a partCount that disagrees. So after
// each write, the day's parts past the ones just written go; after a
// one-document write, all of them. Found by the part's own `day` field
// (one-field query: no composite index), and by its id, so nothing else in
// the collection is touched.
async function removeStaleStockParts(stockRef, day, keep) {
  const parts = await stockRef.where("day", "==", day).get();
  for (const doc of parts.docs) {
    const isPart = doc.id.startsWith(`${day}_p`);
    if (isPart && !(Number(doc.data().part) <= keep)) await doc.ref.delete();
  }
}

exports.recordDailySnapshots = onSchedule(
  // No Scheduler retry: the next half-hourly run is the retry (BE1b-4).
  { schedule: "0,30 0-5 * * *", timeZone: EAT, region: SCHEDULE_REGION, timeoutSeconds: 540, memory: "512MiB" },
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

  const started = Date.now();
  // Which run this is (BE1b-4): the scheduled time names it, so two
  // deliveries of the same run, or a second copy of the job, are the same
  // run. A run by hand has no scheduled time and counts as its own.
  const runId = event && event.scheduleTime ? String(event.scheduleTime) : `unscheduled-${Date.now()}-${Math.random()}`;

  // The day's progress document is started in a transaction (BE1b-4): two
  // runs that overlap can't both start it, the later one wiping what the
  // earlier one had already recorded.
  const jobRef = db.collection("_jobs").doc(SNAPSHOT_JOB);
  const job = await db.runTransaction(async (tx) => {
    const snap = await tx.get(jobRef);
    const current = snap.exists ? snap.data() : null;
    if (current && current.day === today) return current;
    const fresh = { day: today, done: {}, attempts: {}, attemptRuns: {}, complete: false };
    tx.set(jobRef, fresh);
    return fresh;
  });
  if (job.complete) return; // the day is done; a later run reads only this

  const facilitiesSnap = await db.collection("facilities").get();
  const isSettled = (id) => job.done[id] === true || (job.attempts[id] || 0) >= SNAPSHOT_MAX_ATTEMPTS;
  let ranOut = false;

  for (const facilityDoc of facilitiesSnap.docs) {
    const facilityId = facilityDoc.id;
    if (isSettled(facilityId)) continue;
    if (Date.now() - started >= SNAPSHOT_BUDGET_MS) {
      ranOut = true;
      break;
    }

    try {
      const check = await snapshotFacility(facilityId, today);
      job.done[facilityId] = true;
      // BE1c-2b: a counter that disagrees with the real figures is logged as
      // ONE structured line and kept in this job document (counterCheck, read
      // by the console through getCounterCheck). Never repaired here: the
      // owner decides (rebuildFacilityCounters). A done facility is not
      // looked at again the same day, so the line is written once.
      const update = { [`done.${facilityId}`]: true };
      if (check) {
        update[`counterCheck.${facilityId}`] = check;
        console.error(JSON.stringify({ message: "counter check: mismatch", job: SNAPSHOT_JOB, day: today, facilityId, ...check }));
      }
      await jobRef.update(update);
    } catch (error) {
      job.attempts[facilityId] = await countFailedAttempt(jobRef, today, facilityId, runId);
      console.error(`Error recording daily snapshot for facility ${facilityId} (attempt ${job.attempts[facilityId]}):`, error);
    }
  }

  if (!ranOut && facilitiesSnap.docs.every((d) => isSettled(d.id))) {
    await jobRef.update({ complete: true });
  }
  console.log(`Daily snapshot sweep for ${today}: ${ranOut ? "out of time, the next run carries on" : "complete"}.`);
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
  // BE1b-4: region written out; a failed run retried twice (a fixed id, set
  // with merge: safe to repeat). 300 s, not the default 60: every facility
  // costs one or two round trips across regions (a delete even when there
  // is nothing to say), which 60 s would not cover for a few hundred.
  { schedule: "30 0 * * *", timeZone: EAT, region: SCHEDULE_REGION, timeoutSeconds: 300, retryCount: SCHEDULE_RETRIES },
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

// deleteFacility and deleteOwnFacility: see "WIPE AND DELETE" further down (BE1b-3).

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
 *
 * BE1b-4: 2nd gen in africa-south1, same name, the same checks in the same
 * order (functions/test/account_callables.test.js). The 1st-gen copy in
 * us-central1 stays deployed until installed apps update.
 */
exports.platformRemoveUser = onCall(CALLABLE_OPTIONS, async (request) => {
  const data = request.data;
  if (!request.auth) {
    throw new HttpsError(
      "unauthenticated",
      "You must be signed in to do this."
    );
  }

  const targetUid = data && data.userId;
  if (!targetUid || typeof targetUid !== "string") {
    throw new HttpsError(
      "invalid-argument",
      "userId is required."
    );
  }

  const callerUid = request.auth.uid;
  const callerPlatformAdminDoc = await db
    .collection("platform_admins")
    .doc(callerUid)
    .get();
  if (!callerPlatformAdminDoc.exists) {
    throw new HttpsError(
      "permission-denied",
      "Only a Platform Admin can remove a user this way."
    );
  }

  const targetDoc = await db.collection("users").doc(targetUid).get();

  // BE1c-3 (finding 14): asked BEFORE any deleteUser. It used to come after
  // the no-profile branch, so a Platform Admin whose profile was missing had
  // their sign-in account deleted here.
  const targetIsPlatformAdmin = await db
    .collection("platform_admins")
    .doc(targetUid)
    .get();
  if (targetIsPlatformAdmin.exists) {
    throw new HttpsError(
      "failed-precondition",
      "A Platform Admin's own account can't be removed this way."
    );
  }

  if (!targetDoc.exists) {
    // Firestore doc already gone - still attempt the Auth cleanup in
    // case that's the part left dangling (an account whose profile was
    // removed by an older path). Safe here: only a Platform Admin gets
    // this far, and the target is not one.
    try {
      await admin.auth().deleteUser(targetUid);
    } catch (error) {
      // Already gone from Auth too, or never existed.
    }
    return { success: true };
  }

  const targetData = targetDoc.data();
  const targetStatus = (targetData.status || "active").toString();
  if (targetStatus !== "deactivated") {
    throw new HttpsError(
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
    // BE1c-3 (finding 18): the real error stays in the log above; the app
    // is told only that it failed, and shows its own sentence for internal.
    throw new HttpsError("internal", "Could not remove this user.");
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
const { defineSecret } = require("firebase-functions/params");

// BE1c-3: the key of the trial-limit hashes (trial_keys.js). A Functions
// secret the owner sets once (docs/BE1C3_DEPLOY.md), never in the repo, and
// bound ONLY to the two callables that hash: registerOwner and
// manageTrialKeys. Without it they refuse rather than store a plain hash.
const TRIAL_KEY_SECRET = defineSecret("TRIAL_KEY_SECRET");
// The runtime puts a bound secret in the environment (what .value() reads).
const trialSecret = () => process.env.TRIAL_KEY_SECRET || "";
const TRIAL_KEY_OPTIONS = { ...CALLABLE_OPTIONS, secrets: [TRIAL_KEY_SECRET] };
// onCall, HttpsError: required at the top of the file (BE1b-4).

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
// (MEMBERSHIP_REGION is defined at the top of the file.)
const membership = require("./membership").create({
  db,
  // Deactivating an assistant disables their sign-in; removing one signs
  // them out (C2, E4b2).
  auth: admin.auth(),
  FieldValue: admin.firestore.FieldValue,
  Timestamp: admin.firestore.Timestamp,
  HttpsError,
  randomInt,
  trialSecret,
});

// membership.js takes (data, context); a 2nd gen callable receives one request
// object. This adapts one to the other, so membership.js - and its unit
// tests - stay exactly as they were.
//
// ipHash (P1): the invite-code rate limit counts a caller with no account by
// IP. Only the hash is passed on; the raw address never leaves this adapter.
const { hashIp } = require("./membership").helpers;
function membershipCallable(name, options = CALLABLE_OPTIONS) {
  return onCall(options, (request) =>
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
exports.registerOwner = membershipCallable("registerOwner", TRIAL_KEY_OPTIONS);
exports.joinWithInvite = membershipCallable("joinWithInvite");
// For someone already registered who has no facility any more (removed from
// theirs): ask to join another with a fresh invite code.
exports.joinFacilityWithInvite = membershipCallable("joinFacilityWithInvite");
exports.addFacility = membershipCallable("addFacility");

// BE1c-3: the operator console's trial tools (Platform Admin only):
// refused registrations, look up, grant one more trial, clear.
const trialConsole = require("./trial_keys").createConsole({
  db,
  HttpsError,
  FieldValue: admin.firestore.FieldValue,
  trialSecret,
});
exports.manageTrialKeys = onCall(TRIAL_KEY_OPTIONS, (request) =>
  trialConsole.manageTrialKeys(request)
);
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
const DELETION_OPTIONS = { ...CALLABLE_OPTIONS, timeoutSeconds: 300, memory: "512MiB" };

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

/**
 * Delete Facility - a Platform Admin action, not a facility-admin one.
 * Deletes everything of the facility (every subcollection, its invite
 * codes, its logo, product pictures and payment proofs) and the facility
 * document itself, and removes the facility from every user who has it
 * (not just the caller - any admin or assistant assigned to it).
 *
 * A client can delete the facility document, but it can't reach into every
 * other user's document to clean up their reference to it. Restricted to
 * Platform Admins - this is irreversible and affects accounts beyond the
 * caller's own. See deleteOwnFacility for the facility-admin equivalent,
 * which additionally blocks on assigned assistants - a restriction that
 * doesn't apply here, since a Platform Admin cleaning up a facility isn't
 * blocked by staff still being assigned to it.
 */
exports.deleteFacility = onCall(DELETION_OPTIONS, async (request) => {
  const caller = signedIn(request);
  const facilityId = facilityIdOf(request);

  // Only a Platform Admin can do this - checked directly here since this
  // bypasses Firestore rules entirely (Admin SDK).
  const platformAdminDoc = await db.collection("platform_admins").doc(caller.uid).get();
  if (!platformAdminDoc.exists) {
    throw new HttpsError("permission-denied", "Only a Platform Admin can delete a facility.");
  }

  const facilityDoc = await db.collection("facilities").doc(facilityId).get();
  if (!facilityDoc.exists) {
    throw new HttpsError("not-found", "This facility no longer exists.");
  }

  return facilityDeletion.remove(facilityId, caller);
});

/**
 * Delete Own Facility - a facility Admin deleting a facility they
 * themselves created, from the View Facilities screen. Distinct from
 * deleteFacility above in two ways: restricted to the facility's own
 * creator rather than a Platform Admin, and blocks entirely if any
 * assistant is still assigned - removing someone's access out from under
 * them as a side effect of an unrelated delete isn't something a regular
 * facility Admin should be able to do silently.
 */
exports.deleteOwnFacility = onCall(DELETION_OPTIONS, async (request) => {
  const caller = signedIn(request);
  const facilityId = facilityIdOf(request);

  const facilityDoc = await db.collection("facilities").doc(facilityId).get();
  if (!facilityDoc.exists) {
    throw new HttpsError("not-found", "Facility not found.");
  }

  // Only this facility's own creator can delete it this way - checked
  // here server-side, not just assumed from whatever the client claims.
  if (facilityDoc.data().createdBy !== caller.uid) {
    throw new HttpsError("permission-denied", "Only this facility's admin can delete it.");
  }

  // E4b2 (W4): and still an active admin - a creator who was later
  // deactivated or demoted could delete everything in it before.
  const callerDoc = await db.collection("users").doc(caller.uid).get();
  if (!isActiveAdmin(callerDoc.data())) {
    throw new HttpsError("permission-denied", "Only an active admin can delete a facility.");
  }

  // Re-checked here too, not just in the client's UI - a client-side
  // check alone can always be bypassed by calling this function directly.
  const assistantsSnap = await db
    .collection("users")
    .where("role", "==", "assistant")
    .where("facilityIds", "array-contains", facilityId)
    .limit(1)
    .get();
  if (!assistantsSnap.empty) {
    throw new HttpsError("failed-precondition", "Remove or reassign all assistants before deleting this facility.");
  }

  return facilityDeletion.remove(facilityId, caller);
});
