"use strict";

// BE1b-3 (BACKEND_AUDIT findings 4 and 10): wiping and deleting a facility in
// pieces. The engine (facility_deletion.js) is driven directly with a tiny
// chunk and a clock the test moves, so "bigger than one chunk", "out of time"
// and "resume" are exact.

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { FakeDb, FakeTimestamp, FieldValue, HttpsError } = require("./fake_firestore");
const { F, fpath, count, seedFacility, fakeBucket, FILES, engine, OWNER, untilDone, deletion: load } = require("./deletion_fixture");

// Skipped until the engine exists (BE1b-3 (3)).
const pendingEngine = { skip: "BE1b-3: facility_deletion.js comes in the next commit" };

describe("BE1b-3: wipe, in pieces", pendingEngine, () => {
  test("a facility larger than one chunk is wiped over several calls; counts are exact", async () => {
    const db = new FakeDb();
    seedFacility(db, { sales: 25 });
    const bucket = fakeBucket(FILES);
    const e = engine(db, bucket);
    const answers = await untilDone(() => e.wipe(F, OWNER));
    assert.ok(answers.length > 3, `took ${answers.length} calls`);
    const last = answers[answers.length - 1];
    assert.deepEqual(last.failures, []);
    assert.equal(last.removed.sales, 25);
    assert.equal(last.removed.products_batches, 2);
    assert.equal(last.removed.dailyReports_private, 1);
    for (const c of load().WIPE_REMOVES) {
      assert.equal(count(db, fpath(c)), 0, `${c} still has documents`);
      assert.ok(last.removed[c] >= 1, `${c} not counted`);
    }
    assert.equal(count(db, `${fpath("products")}/gone/batches`), 0, "a trashed product's batches stay behind");
    // Every answer before the last said "not done" and nothing failed.
    assert.ok(answers.slice(0, -1).every((a) => a.done === false));
  });

  test("a wipe keeps the profile, the team, the subscription record, invite codes and the activity log (plus one line)", async () => {
    const db = new FakeDb();
    seedFacility(db);
    const bucket = fakeBucket(FILES);
    const e = engine(db, bucket, { chunkSize: 400, budgetSeconds: 1000 });
    await untilDone(() => e.wipe(F, OWNER));
    const facility = db.read("facilities", F);
    assert.equal(facility.name, "Ukuli");
    assert.equal(facility.subscriptionExpiresAt, "keep");
    assert.equal(facility.deletionState, undefined, "the flag is cleared");
    assert.ok(facility.lastWipe.startedAt && facility.lastWipe.finishedAt);
    assert.equal(facility.lastWipe.by, "owner");
    assert.deepEqual(db.read("users", "owner").facilityIds, [F]);
    assert.deepEqual(db.read("users", "helper").facilityIds, [F, "F2"]);
    assert.equal(count(db, fpath("payment_submissions")), 1);
    assert.equal(count(db, "inviteCodes"), 2);
    assert.equal(count(db, fpath(load().JOB_COLLECTION)), 0, "the job document goes at the end");
    const logs = db.all(fpath("activity_logs")).map((id) => db.read(fpath("activity_logs"), id));
    assert.equal(logs.length, 2);
    const line = logs.find((l) => l.description !== "before");
    assert.deepEqual({ ...line, timestamp: undefined }, {
      userId: "owner", userName: "Asha Owner", actionType: "Account", description: "Facility data wiped by Asha Owner", timestamp: undefined,
    });
    assert.ok(line.timestamp);
    // Storage: product pictures go, payment proofs and the logo stay; nothing of F2.
    assert.deepEqual([...bucket.files].sort(), ["avatars/owner.png", `facility_logos/${F}.png`, `payment_proofs/${F}/p.jpg`, "product_images/F2/b.jpg"].sort());
    // Nothing of the other facility.
    assert.equal(count(db, "facilities/F2/sales"), 1);
  });

  test("interrupted: the flag stays on; a second call while one works is 'busy' and does nothing; then it resumes", async () => {
    const db = new FakeDb();
    seedFacility(db, { sales: 30 });
    const e = engine(db, fakeBucket());
    const first = await e.wipe(F, OWNER);
    assert.equal(first.done, false);
    assert.equal(db.read("facilities", F).deletionState.kind, "wipe");
    assert.equal(db.read("facilities", F).deletionState.startedBy, "owner");
    const removedSoFar = first.removed.sales;
    assert.ok(removedSoFar > 0 && removedSoFar < 30);

    // A call that is still working holds the lease: simulate it by taking
    // the lease back, as a running call would hold it.
    const job = `${fpath(load().JOB_COLLECTION)}/job`;
    db.docs.get(job).data.leaseUntil = FakeTimestamp.fromDate(new Date(db.clock().getTime() + 60 * 1000));
    const busy = await e.wipe(F, OWNER);
    assert.equal(busy.busy, true);
    assert.equal(busy.done, false);
    assert.equal(count(db, fpath("sales")), 30 - removedSoFar, "a busy answer deletes nothing");

    // The lease runs out (the other call died): the next call carries on.
    e.clock.advance(load().LEASE_MS);
    const answers = await untilDone(() => e.wipe(F, OWNER));
    assert.equal(answers[answers.length - 1].removed.sales, 30, "counted once, across the calls");
  });

  test("a failure partway is reported, nothing is claimed, the flag stays, and a retry resumes", async () => {
    const db = new FakeDb();
    seedFacility(db, { sales: 12 });
    const e = engine(db, fakeBucket(), { chunkSize: 3, budgetSeconds: 1000 });
    let commits = 0;
    db.failCommit = () => {
      if (++commits === 3) throw Object.assign(new Error("backend unavailable"), { code: 14 });
    };
    const failed = await e.wipe(F, OWNER);
    assert.equal(failed.done, false);
    assert.deepEqual(failed.failures, [{ step: "sales", code: "14" }]);
    // The failed chunk is neither deleted nor counted: the figures match.
    assert.equal(failed.removed.sales, 6);
    assert.equal(count(db, fpath("sales")), 6);
    assert.equal(db.read("facilities", F).deletionState.kind, "wipe", "still flagged");
    assert.deepEqual(db.read(fpath(load().JOB_COLLECTION), "job").lastFailure.step, "sales");

    db.failCommit = null;
    const answers = await untilDone(() => e.wipe(F, OWNER));
    const last = answers[answers.length - 1];
    assert.equal(last.removed.sales, 12);
    assert.deepEqual(last.failures, []);
    assert.equal(db.read("facilities", F).deletionState, undefined);
  });

  test("a Storage failure is a failure too, not a success", async () => {
    const db = new FakeDb();
    seedFacility(db, { sales: 1 });
    const bucket = fakeBucket(FILES);
    bucket.fail = true;
    const e = engine(db, bucket, { chunkSize: 400, budgetSeconds: 1000 });
    const r = await e.wipe(F, OWNER);
    assert.equal(r.done, false);
    assert.deepEqual(r.failures, [{ step: "product_images", code: "503" }]);
    assert.equal(db.read("facilities", F).deletionState.kind, "wipe");
    bucket.fail = false;
    assert.equal((await e.wipe(F, OWNER)).done, true);
  });

  test("a wipe is refused while the facility is being deleted; a delete takes over a wipe", async () => {
    const db = new FakeDb();
    seedFacility(db, { sales: 30 });
    const e = engine(db, fakeBucket());
    assert.equal((await e.wipe(F, OWNER)).done, false);
    const answers = await untilDone(() => e.remove(F, OWNER));
    assert.equal(answers[0].kind, "delete");
    assert.equal(db.read("facilities", F), undefined);

    const db2 = new FakeDb();
    seedFacility(db2, { sales: 30 });
    const e2 = engine(db2, fakeBucket());
    assert.equal((await e2.remove(F, OWNER)).done, false);
    await assert.rejects(e2.wipe(F, OWNER), (err) => err.code === "failed-precondition");
  });
});

describe("BE1b-3: delete, in pieces", pendingEngine, () => {
  test("delete removes everything of the facility, markers included, over several calls, and nothing else", async () => {
    const db = new FakeDb();
    seedFacility(db, { sales: 20 });
    db.seed(fpath("somethingNew"), "z", { v: 1 }); // a collection nobody listed
    db.seed(`${fpath("somethingNew")}/z/deeper`, "y", { v: 1 });
    const bucket = fakeBucket(FILES);
    const e = engine(db, bucket);
    const answers = await untilDone(() => e.remove(F, OWNER));
    assert.ok(answers.length > 3);
    const last = answers[answers.length - 1];
    assert.equal(last.removed.sales, 20);
    assert.equal(last.removed._processedEvents, 1);
    assert.equal(last.removed.activity_logs, 1);
    assert.equal(last.removed.payment_submissions, 1);
    assert.equal(last.removed.inviteCodes, 1);
    assert.equal(last.usersUpdated, 2);
    assert.deepEqual(last.swept, ["somethingNew"]);
    assert.ok([...db.docs.keys()].every((k) => !k.startsWith(`facilities/${F}`)), "something of the facility is left");
    assert.deepEqual(db.all("inviteCodes"), ["CODE22"]);
    assert.deepEqual([...bucket.files].sort(), ["avatars/owner.png", "product_images/F2/b.jpg"]);
    assert.deepEqual(db.read("users", "owner").facilityIds, []);
    assert.deepEqual(db.read("users", "helper").facilityIds, ["F2"]);
    assert.deepEqual(db.read("users", "helper").facilities, [{ facilityId: "F2" }]);
    assert.equal(count(db, "facilities/F2/sales"), 1);
  });

  test("a call after the facility is gone answers not-found (the app reads that as finished)", async () => {
    const db = new FakeDb();
    seedFacility(db, { sales: 1 });
    const e = engine(db, fakeBucket(), { chunkSize: 400, budgetSeconds: 1000 });
    assert.equal((await e.remove(F, OWNER)).done, true);
    await assert.rejects(e.remove(F, OWNER), (err) => err.code === "not-found");
  });

  test("records written while a delete runs (a summary, a marker) are swept before the facility goes", async () => {
    const db = new FakeDb();
    seedFacility(db, { sales: 1 });
    // A trigger writes after its collection was drained: simulate by
    // writing during the Storage step.
    const bucket = fakeBucket();
    const original = bucket.deleteFiles.bind(bucket);
    bucket.deleteFiles = async (o) => {
      db.seed(fpath("dailySummaries"), "2026-12-07", { saleCount: 1 });
      db.seed(fpath("_processedEvents"), "late", { trigger: "x" });
      return original(o);
    };
    const e = load().create({ db, bucket, FieldValue, Timestamp: FakeTimestamp, HttpsError, chunkSize: 400 });
    const r = await e.remove(F, OWNER);
    assert.equal(r.done, true);
    assert.deepEqual(r.swept.sort(), ["_processedEvents", "dailySummaries"]);
    assert.ok([...db.docs.keys()].every((k) => !k.startsWith(`facilities/${F}`)));
  });
});

