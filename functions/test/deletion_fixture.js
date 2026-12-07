"use strict";

// BE1b-3: shared by deletion_engine.test.js and deletion_callables.test.js - a
// facility with something in every collection it can have, the things a wipe
// must keep, a fake Storage bucket, and the engine with a clock the test
// moves.

const assert = require("node:assert/strict");
const { FieldValue, FakeTimestamp, HttpsError } = require("./fake_firestore");

// Loaded on use: the tests that need it are skipped until it exists.
const deletion = () => require("../facility_deletion");

// ---------------------------------------------------------------------------
// A facility with something in every collection, and things that must stay.

const F = "F1";
const fpath = (c) => `facilities/${F}/${c}`;
const count = (db, c) => db.all(c).length;

function seedFacility(db, { sales = 10 } = {}) {
  db.seed("facilities", F, { name: "Ukuli", type: "Agrovet", createdBy: "owner", subscriptionExpiresAt: "keep" });
  db.seed("facilities", "F2", { name: "Other", createdBy: "outsider" });
  db.seed("users", "owner", { role: "admin", status: "active", fullName: "Asha Owner", facilityIds: [F], facilities: [{ facilityId: F, name: "Ukuli" }] });
  db.seed("users", "helper", { role: "assistant", status: "active", facilityIds: [F, "F2"], facilities: [{ facilityId: F }, { facilityId: "F2" }] });
  for (let i = 0; i < sales; i++) db.seed(fpath("sales"), `S${String(i).padStart(3, "0")}`, { totalAmount: i });
  for (const c of deletion().WIPE_REMOVES.filter((c) => c !== "sales")) db.seed(fpath(c), "x1", { v: 1 });
  db.seed(`${fpath("products")}/x1/batches`, "b1", { qty: 1 });
  db.seed(`${fpath("products")}/gone/batches`, "b2", { qty: 1 }); // a trashed product's batches
  db.seed(fpath("trash_products"), "gone", { name: "old" });
  db.seed(`${fpath("dailyReports")}/x1/private`, "activityLog", { entries: [] });
  db.seed(fpath("activity_logs"), "a1", { description: "before" });
  db.seed(fpath("payment_submissions"), "p1", { status: "approved" });
  db.seed("inviteCodes", "CODE11", { facilityId: F });
  db.seed("inviteCodes", "CODE22", { facilityId: "F2" });
  db.seed("facilities/F2/sales", "S1", { totalAmount: 5 });
}

function fakeBucket(files = []) {
  const store = new Set(files);
  return {
    files: store,
    fail: false,
    file(name) {
      return {
        delete: async () => {
          if (this.fail) throw Object.assign(new Error("down"), { code: 503 });
          if (!store.has(name)) throw Object.assign(new Error("No such object"), { code: 404 });
          store.delete(name);
        },
      };
    },
    async deleteFiles({ prefix }) {
      if (this.fail) throw Object.assign(new Error("down"), { code: 503 });
      for (const f of [...store]) if (f.startsWith(prefix)) store.delete(f);
    },
  };
}

const FILES = [`product_images/${F}/a.jpg`, `payment_proofs/${F}/p.jpg`, `facility_logos/${F}.png`, "product_images/F2/b.jpg", "avatars/owner.png"];

// A clock that moves 1 s each time it is read: the budget counts reads.
function engine(db, bucket, { chunkSize = 3, budgetSeconds = 4 } = {}) {
  let t = Date.parse("2026-12-07T10:00:00Z");
  const clock = { advance: (ms) => (t += ms) };
  const now = () => new Date((t += 1000));
  db.clock = () => new Date(t);
  const e = deletion().create({ db, bucket, FieldValue, Timestamp: FakeTimestamp, HttpsError, now, chunkSize, budgetMs: budgetSeconds * 1000 });
  return { ...e, clock };
}

const OWNER = { uid: "owner", email: "owner@example.com" };

async function untilDone(step, max = 200) {
  const answers = [];
  for (let i = 0; i < max; i++) {
    const r = await step();
    answers.push(r);
    if (r.done) return answers;
    assert.deepEqual(r.failures, [], "no failure expected here");
  }
  throw new Error("never finished");
}


module.exports = { F, fpath, count, seedFacility, fakeBucket, FILES, engine, OWNER, untilDone, deletion };
