"use strict";

// ---------------------------------------------------------------------------
// WIPE AND DELETE A FACILITY, IN PIECES (BE1b-3, BACKEND_AUDIT findings 4, 10).
//
// These used to be one recursiveDelete in one 60-second call. A large facility
// was left half-deleted, and the answer was "success" even when a part had
// failed. Now each call does at most [budgetMs] of work and says how far it
// got; the app calls again until the answer is done:true.
//
//   - The facility carries deletionState {kind, startedAt, startedBy} from the
//     first call to the end (server-only: admins can't write it, see
//     isEditingFacilitySettingsOnly in firestore.rules). The summary triggers
//     read it on a DELETE, so the records removed here don't write negative
//     figures back into the summaries (index.js, deletionSkips).
//   - Progress lives in facilities/{f}/_deletion/job, server-only (no rule
//     matches it). Each chunk's deletes and the increase of its count are ONE
//     batch, so the figures can never disagree with what was removed.
//   - The job doc holds a short lease: a second call while one is working
//     answers busy:true and does nothing, so two runs never count twice.
//   - Nothing is remembered as "done" except by being gone: each step asks
//     for the next chunk, and an empty answer means that step is finished.
//     So a call after a failure, or after a timeout, simply carries on.
//
// Why not a task queue: whether Cloud Tasks is offered in africa-south1 is
// unknown, and a queue needs its own IAM setup. The app is already waiting
// with a progress dialog, so it drives the calls.
// ---------------------------------------------------------------------------

const CHUNK_SIZE = 400; // + 1 count update = 401 writes, under the 500 per batch
const CALL_BUDGET_MS = 40 * 1000; // well inside the app's call timeout
const LEASE_MS = 90 * 1000; // longer than one call's work
const JOB_COLLECTION = "_deletion";
const JOB_DOC = "job";

// What a WIPE removes (owner decision, 2026-12-07), in this order: the
// records people make first, then what is derived from them (reports,
// snapshots, summaries) and the triggers' markers last, so a record removed
// early can't leave a figure behind in a summary removed before it.
const WIPE_REMOVES = [
  "sales",
  "services",
  "transactions",
  "payments",
  "debts",
  "clients",
  "products",
  "archived_sales",
  "archived_services",
  "trash_sales",
  "trash_services",
  "trash_transactions",
  "trash_clients",
  "trash_products",
  "stockAdditions",
  "stock_adjustments",
  "dailyReports",
  "notifications",
  "notificationState",
  "counters",
  "dailySnapshots",
  "dailyStockSnapshots",
  "dailySummaries",
  "dailyCollections",
  "dailyServiceSummaries",
  "dailyTransactionSummaries",
  "_processedEvents",
];
// A wipe KEEPS these (and the facility itself, the team in users, and the
// facility's inviteCodes): the activity log, and the subscription record.
const WIPE_KEEPS = ["activity_logs", "payment_submissions"];
// A DELETE removes everything of the facility.
const DELETE_REMOVES = [...WIPE_REMOVES, ...WIPE_KEEPS];

// Storage under the facility: a wipe removes the product pictures (the
// products are gone), and keeps the payment proofs (subscription record).
const productImagesPrefix = (f) => `product_images/${f}/`;
const paymentProofsPrefix = (f) => `payment_proofs/${f}/`;
const logoFile = (f) => `facility_logos/${f}.png`;

function create({ db, bucket, FieldValue, Timestamp, HttpsError, now = () => new Date(), budgetMs = CALL_BUDGET_MS, chunkSize = CHUNK_SIZE }) {
  if (!db || !bucket || !FieldValue || !Timestamp || !HttpsError) throw new Error("facility_deletion.create: missing dependency");

  const facilityRef = (f) => db.collection("facilities").doc(f);
  const jobRef = (f) => facilityRef(f).collection(JOB_COLLECTION).doc(JOB_DOC);

  // The documents found below one document of [collection] that go with it:
  // a product's batches, a report's private activity log, and the batches a
  // trashed product left under products/{id} (they stay there while it is in
  // the trash, see purgeOldTrash).
  function childrenOf(f, collection, doc) {
    if (collection === "products") return [[doc.ref.collection("batches"), "products_batches"]];
    if (collection === "dailyReports") return [[doc.ref.collection("private"), "dailyReports_private"]];
    if (collection === "trash_products") return [[facilityRef(f).collection("products").doc(doc.id).collection("batches"), "products_batches"]];
    return [];
  }

  // Takes the job, or answers busy. Sets deletionState on the facility the
  // first time (and when a delete takes over a wipe), not on every call.
  async function claim(f, kind, uid) {
    return db.runTransaction(async (tx) => {
      const facility = await tx.get(facilityRef(f));
      const jobSnap = await tx.get(jobRef(f));
      if (!facility.exists) throw new HttpsError("not-found", "This facility no longer exists.");
      const state = facility.data().deletionState || null;
      if (state && state.kind === "delete" && kind === "wipe") {
        throw new HttpsError("failed-precondition", "This facility is being deleted.");
      }
      const job = jobSnap.exists ? jobSnap.data() : null;
      const t = now();
      if (job && job.leaseUntil && job.leaseUntil.toMillis() > t.getTime()) return { busy: true, job };
      const startedAt = (state && state.startedAt) || Timestamp.fromDate(t);
      const startedBy = (state && state.startedBy) || uid;
      if (!state || state.kind !== kind) {
        tx.update(facilityRef(f), { deletionState: { kind, startedAt, startedBy } });
      }
      const claimed = {
        kind,
        startedAt,
        startedBy,
        leaseUntil: Timestamp.fromDate(new Date(t.getTime() + LEASE_MS)),
        removed: (job && job.removed) || {},
        usersUpdated: (job && job.usersUpdated) || 0,
        lastFailure: null,
      };
      tx.set(jobRef(f), claimed);
      return { busy: false, job: claimed };
    });
  }

  function context(f, kind, job) {
    const started = now().getTime();
    return {
      f,
      kind,
      job,
      step: null,
      removed: { ...job.removed },
      usersUpdated: job.usersUpdated || 0,
      // A call stops for time only once it has removed something, so every
      // call moves the job on and the calls always come to an end (checking
      // empty collections costs time too; with enough of them a call could
      // otherwise stop before reaching the next one with records, every time).
      progressed: false,
      outOfTime() {
        return this.progressed && now().getTime() - started >= budgetMs;
      },
    };
  }

  // Deletes what [query] finds, a chunk at a time, each chunk with its count
  // in one batch. True when nothing is left; false when the time ran out.
  //
  // The time is checked before each chunk, never inside one: a chunk's
  // children (a few batches per product) are always finished with it. Had the
  // check been there too, a call could spend its time on children and stop
  // before deleting the chunk itself, and so could every call after it.
  async function drain(ctx, query, key, collection, timed = true) {
    for (;;) {
      if (timed && ctx.outOfTime()) return false;
      const snap = await query.limit(chunkSize).get();
      if (snap.empty) return true;
      for (const doc of snap.docs) {
        for (const [child, childKey] of childrenOf(ctx.f, collection, doc)) {
          await drain(ctx, child, childKey, null, false);
        }
      }
      const batch = db.batch();
      snap.docs.forEach((d) => batch.delete(d.ref));
      batch.update(jobRef(ctx.f), { [`removed.${key}`]: FieldValue.increment(snap.size) });
      await batch.commit();
      ctx.removed[key] = (ctx.removed[key] || 0) + snap.size;
      ctx.progressed = true;
      if (snap.size < chunkSize) return true;
    }
  }

  async function drainAll(ctx, collections) {
    for (const name of collections) {
      ctx.step = name;
      if (!(await drain(ctx, facilityRef(ctx.f).collection(name), name, name))) return false;
    }
    return true;
  }

  // A missing file is fine (not every facility has a logo); anything else is
  // a real failure, reported.
  async function deleteFileIfThere(name) {
    try {
      await bucket.file(name).delete();
    } catch (error) {
      if (error && (error.code === 404 || error.code === "404")) return;
      throw error;
    }
  }

  // Out of time: let the next call in straight away.
  async function pause(ctx) {
    await jobRef(ctx.f).update({ leaseUntil: Timestamp.fromDate(now()) });
    return { done: false, kind: ctx.kind, removed: ctx.removed, failures: [] };
  }

  // A failure is kept on the job and returned; the facility stays flagged, and
  // the next call resumes. The raw error goes to the log only (finding 18).
  async function fail(ctx, error) {
    console.error(`${ctx.kind} of facility ${ctx.f} failed at ${ctx.step}:`, error);
    const failure = { step: ctx.step || "start", code: String((error && error.code) || "unknown") };
    try {
      await jobRef(ctx.f).update({ lastFailure: { ...failure, at: Timestamp.fromDate(now()) }, leaseUntil: Timestamp.fromDate(now()) });
    } catch (e) {
      console.error(`could not record the failure for facility ${ctx.f}:`, e);
    }
    return { done: false, kind: ctx.kind, removed: ctx.removed, failures: [failure] };
  }

  async function nameOf(uid, email) {
    const user = await db.collection("users").doc(uid).get();
    const name = user.exists && user.data().fullName;
    return (typeof name === "string" && name.trim()) || email || "Unknown";
  }

  /**
   * One call of a wipe. [caller] = { uid, email }. Checks of who may call are
   * the caller's (index.js), made before this.
   */
  async function wipe(f, caller) {
    const claimed = await claim(f, "wipe", caller.uid);
    if (claimed.busy) return { done: false, busy: true, kind: "wipe", removed: claimed.job.removed || {}, failures: [] };
    const ctx = context(f, "wipe", claimed.job);
    try {
      if (!(await drainAll(ctx, WIPE_REMOVES))) return pause(ctx);
      ctx.step = "product_images";
      await bucket.deleteFiles({ prefix: productImagesPrefix(f) });

      // Finished: one commit clears the flag, keeps when it ran (the triggers
      // use the window for late deliveries), drops the job, and logs who did
      // it. The description is stored English, like every activity line.
      ctx.step = "finish";
      const by = await nameOf(caller.uid, caller.email);
      const batch = db.batch();
      batch.update(facilityRef(f), {
        deletionState: FieldValue.delete(),
        lastWipe: { startedAt: claimed.job.startedAt, finishedAt: Timestamp.fromDate(now()), by: caller.uid },
      });
      batch.delete(jobRef(f));
      batch.set(facilityRef(f).collection("activity_logs").doc(), {
        userId: caller.uid,
        userName: by,
        actionType: "Account",
        description: `Facility data wiped by ${by}`,
        timestamp: FieldValue.serverTimestamp(),
      });
      await batch.commit();
      return { done: true, kind: "wipe", removed: ctx.removed, failures: [] };
    } catch (error) {
      return fail(ctx, error);
    }
  }

  /**
   * One call of a delete (deleteFacility and deleteOwnFacility both).
   */
  async function remove(f, caller) {
    const claimed = await claim(f, "delete", caller.uid);
    if (claimed.busy) return { done: false, busy: true, kind: "delete", removed: claimed.job.removed || {}, failures: [] };
    const ctx = context(f, "delete", claimed.job);
    try {
      // Every member loses the facility first, so nobody keeps working in it
      // while it goes.
      ctx.step = "users";
      for (;;) {
        if (ctx.outOfTime()) return pause(ctx);
        const users = await db.collection("users").where("facilityIds", "array-contains", f).limit(chunkSize).get();
        if (users.empty) break;
        const batch = db.batch();
        users.forEach((u) => {
          const d = u.data();
          batch.update(u.ref, {
            facilities: (d.facilities || []).filter((x) => x && x.facilityId !== f),
            facilityIds: (d.facilityIds || []).filter((id) => id !== f),
          });
        });
        batch.update(jobRef(f), { usersUpdated: FieldValue.increment(users.size) });
        await batch.commit();
        ctx.usersUpdated += users.size;
        ctx.progressed = true;
      }

      if (!(await drainAll(ctx, DELETE_REMOVES))) return pause(ctx);

      ctx.step = "inviteCodes";
      if (!(await drain(ctx, db.collection("inviteCodes").where("facilityId", "==", f), "inviteCodes", null))) return pause(ctx);

      ctx.step = "storage";
      await deleteFileIfThere(logoFile(f));
      await bucket.deleteFiles({ prefix: productImagesPrefix(f) });
      await bucket.deleteFiles({ prefix: paymentProofsPrefix(f) });

      // The last step (owner decision 7): whatever is still under the
      // facility - a collection nobody listed, or a summary or marker a
      // trigger wrote for a record created while this ran - goes, and the
      // facility document straight after it.
      ctx.step = "sweep";
      const swept = [];
      for (const collection of await facilityRef(f).listCollections()) {
        if (collection.id === JOB_COLLECTION) continue;
        if (ctx.outOfTime()) return pause(ctx);
        await db.recursiveDelete(collection);
        swept.push(collection.id);
        ctx.progressed = true;
      }
      ctx.step = "facility";
      await db.recursiveDelete(facilityRef(f));
      return { done: true, kind: "delete", removed: ctx.removed, usersUpdated: ctx.usersUpdated, swept, failures: [] };
    } catch (error) {
      return fail(ctx, error);
    }
  }

  return { wipe, remove };
}

module.exports = {
  create,
  WIPE_REMOVES,
  WIPE_KEEPS,
  DELETE_REMOVES,
  JOB_COLLECTION,
  CHUNK_SIZE,
  CALL_BUDGET_MS,
  LEASE_MS,
};
