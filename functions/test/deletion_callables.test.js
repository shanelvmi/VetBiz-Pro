"use strict";

// BE1b-3: the three callables through index.js (2nd gen, africa-south1), so
// the checks of who may call and the summary triggers are the deployed ones.

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { installTestClock, commitsTake, HOUR } = require("./test_clock");
const testClock = installTestClock();
const { FakeTimestamp } = require("./fake_firestore");
const { loadIndexWithFakes } = require("./fake_admin");
const { F, fpath, count, seedFacility } = require("./deletion_fixture");

class FakeAuth {}
const index = loadIndexWithFakes(FakeAuth);
const as = (uid) => ({ auth: { uid, token: { email: `${uid}@example.com` } } });
const call = (name, uid) => index.exported[name].run({ data: { facilityId: F }, ...as(uid) });
const ts = (iso) => FakeTimestamp.fromDate(new Date(iso));
const SALE = { totalAmount: 1000, totalPaid: 1000, timestamp: ts("2026-12-01T08:00:00Z") };
const txDelete = (id, time) => ({
  id,
  time,
  params: { facilityId: F, transactionId: "T9" },
  data: { before: { exists: true, data: () => ({ type: "Expense", amount: 5, date: SALE.timestamp }) }, after: { exists: false, data: () => undefined } },
});
const deleteEvent = (id, time) => ({
  id,
  time,
  params: { facilityId: F, saleId: "S9" },
  data: { before: { exists: true, data: () => ({ ...SALE }) }, after: { exists: false, data: () => undefined } },
});

describe("BE1b-3: through index.js", () => {
  test("wipeFacilityData: done in one call for a small facility; a late delete from inside it is not counted", async () => {
    index.reset();
    seedFacility(index.db, { sales: 3 });
    // Each batch takes a second, as a real wipe takes time: "during" it exists.
    const r = await commitsTake(index.db, 1000, () => call("wipeFacilityData", "owner"));
    assert.equal(r.done, true);
    assert.deepEqual(r.failures, []);
    assert.equal(r.removed.sales, 3);
    const { lastWipe, deletionState } = index.db.read("facilities", F);
    assert.equal(deletionState, undefined);
    const during = new Date(lastWipe.finishedAt.toMillis() - 1).toISOString();
    await index.exported.updateDailySalesSummary.run(deleteEvent("late", during));
    assert.equal(count(index.db, fpath("dailySummaries")), 0);
    assert.equal(count(index.db, fpath("_processedEvents")), 0);
  });

  test("deleteOwnFacility: done, and a repeat after it answers not-found", async () => {
    index.reset();
    seedFacility(index.db, { sales: 3 });
    index.db.docs.delete("users/helper");
    index.storage.files.add(`facility_logos/${F}.png`);
    const r = await call("deleteOwnFacility", "owner");
    assert.equal(r.done, true);
    assert.equal(index.db.read("facilities", F), undefined);
    assert.equal(index.storage.files.size, 0);
    await assert.rejects(call("deleteOwnFacility", "owner"), (e) => e.code === "not-found");
  });

  test("deleteOwnFacility still refuses while an assistant is assigned", async () => {
    index.reset();
    seedFacility(index.db, { sales: 3 });
    await assert.rejects(call("deleteOwnFacility", "owner"), (e) => e.code === "failed-precondition");
    assert.equal(count(index.db, fpath("sales")), 3);
  });

  test("deleteFacility: a Platform Admin only", async () => {
    index.reset();
    seedFacility(index.db, { sales: 3 });
    await assert.rejects(call("deleteFacility", "owner"), (e) => e.code === "permission-denied");
    index.db.seed("platform_admins", "pa", {});
    assert.equal((await call("deleteFacility", "pa")).done, true);
    assert.deepEqual(index.db.read("users", "helper").facilityIds, ["F2"]);
  });

  test("the summary triggers skip a delete while the facility is flagged, or from inside its last wipe", async () => {
    index.reset();
    // BE1c-3b: an hour ago by the shared clock. (A fixed 2026-12-07 was soon
    // older than the 6-hour event window, so these events were dropped for
    // their age and the test passed without reaching the wipe check.)
    const at = (ms) => testClock.iso(ms - HOUR);
    // Flagged (a wipe or a delete running): skipped, no marker.
    for (const kind of ["wipe", "delete"]) {
      index.db.seed("facilities", F, { name: "Ukuli", deletionState: { kind } });
      await index.exported.updateDailySalesSummary.run(deleteEvent(`flag-${kind}`, new Date().toISOString()));
    }
    // Done, with its window kept: a delete from inside it, delivered late, is
    // skipped by all three; one from after it counts as usual.
    index.db.seed("facilities", F, { name: "Ukuli", lastWipe: { startedAt: ts(at(0)), finishedAt: ts(at(60 * 1000)) } });
    const during = at(30 * 1000);
    await index.exported.updateDailySalesSummary.run(deleteEvent("w1", during));
    await index.exported.updateDailyServiceSummary.run({ ...deleteEvent("w2", during), params: { facilityId: F, serviceId: "V9" } });
    await index.exported.updateDailyTransactionSummary.run(txDelete("w3", during));
    for (const c of ["dailySummaries", "dailyServiceSummaries", "dailyTransactionSummaries", "_processedEvents"]) {
      assert.equal(count(index.db, fpath(c)), 0, `${c} written for a delete that was part of a wipe`);
    }
  });

  test("a delete after the wipe's window is counted as usual", async () => {
    index.reset();
    const start = Date.now() - 10 * 60 * 1000;
    index.db.seed("facilities", F, { name: "Ukuli", lastWipe: { startedAt: ts(new Date(start).toISOString()), finishedAt: ts(new Date(start + 1000).toISOString()) } });
    await index.exported.updateDailySalesSummary.run(deleteEvent("after", new Date().toISOString()));
    await index.exported.updateDailyTransactionSummary.run(txDelete("after-t", new Date().toISOString()));
    assert.equal(index.db.read(fpath("dailySummaries"), "2026-12-01").saleCount, -1);
    assert.equal(index.db.read(fpath("dailyTransactionSummaries"), "2026-12-01").totalExpense, -5);
  });

  test("the summary triggers do not count deletes under a facility that no longer exists", async () => {
    index.reset();
    await index.exported.updateDailySalesSummary.run(deleteEvent("d6", new Date().toISOString()));
    assert.deepEqual([...index.db.docs.keys()], []);
  });

  test("a create is counted without looking at the facility (the check is on the delete branch only)", async () => {
    index.reset();
    // No facility document: had the create branch checked it, this would skip.
    await index.exported.updateDailySalesSummary.run({
      id: "c1", time: new Date().toISOString(), params: { facilityId: F, saleId: "S9" },
      data: { before: { exists: false, data: () => undefined }, after: { exists: true, data: () => ({ ...SALE }) } },
    });
    // BE1c-2b: the day's Insights breakdown (breakdown_{day}) sits beside it.
    assert.deepEqual(index.db.all(fpath("dailySummaries")).sort(), ["2026-12-01", "breakdown_2026-12-01"]);
  });
});

// BE1c-3: the trial keys and the owner's trial end outlive a facility (owner
// decision): deleting a facility, or wiping it, never gives a second trial.
describe("BE1c-3: deletion keeps the trial limit", () => {
  const KEY = "e".repeat(64);
  const END = ts("2026-10-19T20:59:59.000Z");
  function seedTrial() {
    index.reset();
    seedFacility(index.db, { sales: 1 });
    index.db.docs.delete("users/helper");
    index.db.seed("trialKeys", KEY, { kind: "email", uid: "owner", exception: false });
    index.db.seed("ownerTrials", "owner", { trialEndsAt: END });
  }

  for (const [name, uid] of [["deleteOwnFacility", "owner"], ["deleteFacility", "pa"], ["wipeFacilityData", "owner"]]) {
    test(`${name} leaves trialKeys and ownerTrials as they were`, async () => {
      seedTrial();
      index.db.seed("platform_admins", "pa", {});
      assert.equal((await call(name, uid)).done, true);
      assert.deepEqual(index.db.read("trialKeys", KEY), { kind: "email", uid: "owner", exception: false });
      assert.equal(index.db.read("ownerTrials", "owner").trialEndsAt.toMillis(), END.toMillis());
    });
  }

  test("a facility added after deleting one gets the owner's ended trial, not a new one", async () => {
    seedTrial();
    await call("deleteOwnFacility", "owner");
    const entry = await index.exported.addFacility.run({ data: { name: "Again", type: "Agrovet" }, ...as("owner") });
    assert.equal(index.db.read("facilities", entry.facilityId).trialExpiresAt.toMillis(), END.toMillis());
  });
});
