"use strict";

// BE1b-3: the daily jobs on big facilities.
//   - recordDailySnapshots (BACKEND_AUDIT finding 3): one facility that fails
//     never stops the others; products read in pages; the stock map never
//     passes the 1 MiB document limit; a later run carries on what is left.
//   - archiveOldSales / archiveOldServices (finding 8): the archivable records
//     are found even when the oldest 300 still owe money.

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { loadIndexWithFakes } = require("./fake_admin");
const { FakeTimestamp } = require("./fake_firestore");

// Skipped until the jobs change (next commit).
const pendingJobs = { skip: "BE1b-3: the daily jobs change in the next commit" };

class FakeAuth {}
const index = loadIndexWithFakes(FakeAuth);
const { exported } = index;
const db = () => index.db;
const read = (path) => {
  const i = path.lastIndexOf("/");
  return db().read(path.slice(0, i), path.slice(i + 1));
};

const RUN = { scheduleTime: "2026-03-01T21:00:00.000Z" }; // 00:00 EAT on the 2nd
const DAY = "2026-03-01";

function seedSmall(id) {
  db().seed("facilities", id, { name: id });
  db().seed(`facilities/${id}/products`, "P1", { stockQty: 2, sellableQty: 3, buyPrice: 100 });
  db().seed(`facilities/${id}/products`, "P2", { stockQty: "1", sellableQty: 0, buyPrice: 50 });
  db().seed(`facilities/${id}/debts`, "D1", { amountOwed: 700 });
  db().seed(`facilities/${id}/debts`, "D2", { amountOwed: 300 });
  db().seed(`facilities/${id}/clients`, "C1", { name: "Juma" });
}

describe("BE1b-3: recordDailySnapshots", pendingJobs, () => {
  test("a small facility gets exactly what it got before", async () => {
    index.reset();
    seedSmall("F1");
    await exported.recordDailySnapshots.run(RUN);
    const snap = read(`facilities/F1/dailySnapshots/${DAY}`);
    assert.equal(snap.totalProductValue, 5 * 100 + 1 * 50);
    assert.equal(snap.totalOutstanding, 1000);
    assert.equal(snap.totalClients, 1);
    assert.deepEqual(read(`facilities/F1/dailyStockSnapshots/${DAY}`).sellableStock, { P1: 3, P2: 0 });
    assert.deepEqual(db().all("facilities/F1/dailyStockSnapshots"), [DAY], "no part documents for a small facility");
  });

  test("a facility that fails does not stop the others; it is retried, at most 3 times", async () => {
    index.reset();
    for (const id of ["A", "B", "C"]) seedSmall(id);
    db().failReads = (path) => path === "facilities/B/products";
    const errors = console.error;
    console.error = () => {};
    try {
      await exported.recordDailySnapshots.run(RUN);
      assert.ok(read(`facilities/A/dailySnapshots/${DAY}`));
      assert.ok(read(`facilities/C/dailySnapshots/${DAY}`), "the facility after the failing one still gets its snapshot");
      assert.equal(read(`facilities/B/dailySnapshots/${DAY}`), undefined);
      assert.equal(read("_jobs/recordDailySnapshots").complete, false);
      // The next runs retry B only; after the third failure the day is closed.
      db().docs.delete(`facilities/A/dailySnapshots/${DAY}`);
      await exported.recordDailySnapshots.run({ scheduleTime: "2026-03-01T21:30:00.000Z" });
      await exported.recordDailySnapshots.run({ scheduleTime: "2026-03-01T22:00:00.000Z" });
      assert.equal(read(`facilities/A/dailySnapshots/${DAY}`), undefined, "A was done; it is not recorded again");
      const job = read("_jobs/recordDailySnapshots");
      assert.equal(job.attempts.B, 3);
      assert.equal(job.complete, true);
      // B recovers the next day.
      db().failReads = null;
      await exported.recordDailySnapshots.run({ scheduleTime: "2026-03-02T21:00:00.000Z" });
      assert.ok(read("facilities/B/dailySnapshots/2026-03-02"));
    } finally {
      console.error = errors;
    }
  });

  test("a run carries on what an earlier run left (out of time), and a complete day is not redone", async () => {
    index.reset();
    for (const id of ["A", "B"]) seedSmall(id);
    db().seed("_jobs", "recordDailySnapshots", { day: DAY, done: { A: true }, attempts: {}, complete: false });
    await exported.recordDailySnapshots.run({ scheduleTime: "2026-03-01T21:30:00.000Z" });
    assert.equal(read(`facilities/A/dailySnapshots/${DAY}`), undefined, "A was already done");
    assert.ok(read(`facilities/B/dailySnapshots/${DAY}`));
    assert.equal(read("_jobs/recordDailySnapshots").complete, true);
    db().docs.delete(`facilities/B/dailySnapshots/${DAY}`);
    await exported.recordDailySnapshots.run({ scheduleTime: "2026-03-01T22:00:00.000Z" });
    assert.equal(read(`facilities/B/dailySnapshots/${DAY}`), undefined);
  });

  test("40,000 products: read in pages, totals right, the stock map split so no document passes 1 MiB", async () => {
    index.reset();
    db().seed("facilities", "BIG", { name: "Big" });
    const N = 40000;
    for (let i = 0; i < N; i++) {
      db().seed("facilities/BIG/products", `prod${String(i).padStart(15, "0")}`, { stockQty: 1, sellableQty: i % 7, buyPrice: 2 });
    }
    // Say the app wrote nothing for today yet, but an earlier run left a
    // whole-map document: it must go, so the app falls back to its own
    // computed opening rather than reading part of the stock.
    db().seed("facilities/BIG/dailyStockSnapshots", DAY, { sellableStock: { stale: 1 } });
    await exported.recordDailySnapshots.run(RUN);

    let expectedValue = 0;
    for (let i = 0; i < N; i++) expectedValue += (1 + (i % 7)) * 2;
    assert.equal(read(`facilities/BIG/dailySnapshots/${DAY}`).totalProductValue, expectedValue);

    const ids = db().all("facilities/BIG/dailyStockSnapshots").sort();
    assert.ok(!ids.includes(DAY), "no whole-map document above the size limit");
    assert.ok(ids.length >= 2, `expected several parts, got ${ids.length}`);
    const merged = {};
    for (const id of ids) {
      const part = read(`facilities/BIG/dailyStockSnapshots/${id}`);
      assert.ok(Buffer.byteLength(JSON.stringify(part)) < 1024 * 1024, `${id} is over 1 MiB`);
      assert.equal(part.partCount, ids.length);
      assert.equal(part.day, DAY);
      Object.assign(merged, part.sellableStock);
    }
    assert.equal(Object.keys(merged).length, N, "every product is in exactly one part");
    assert.equal(merged[`prod${String(13).padStart(15, "0")}`], 13 % 7);
  });

  test("the job runs every 30 minutes until 05:30 EAT, with a long timeout", () => {
    const endpoint = exported.recordDailySnapshots.__endpoint;
    assert.equal(endpoint.scheduleTrigger.schedule, "0,30 0-5 * * *");
    assert.equal(endpoint.scheduleTrigger.timeZone, "Africa/Dar_es_Salaam");
    assert.equal(endpoint.timeoutSeconds, 540);
  });
});

// ---------------------------------------------------------------------------

const old = FakeTimestamp.fromDate(new Date(Date.now() - 400 * 24 * 3600 * 1000));
const older = (days) => FakeTimestamp.fromDate(new Date(Date.now() - (400 + days) * 24 * 3600 * 1000));

describe("BE1b-3: archiving finds archivable records past the ones that owe money", pendingJobs, () => {
  for (const [job, live, archive] of [
    ["archiveOldSales", "sales", "archived_sales"],
    ["archiveOldServices", "services", "archived_services"],
  ]) {
    test(`${job}: 350 old records that owe money, older than 20 paid ones: the paid ones are archived`, async () => {
      index.reset();
      db().seed("facilities", "F1", { name: "F1" });
      for (let i = 0; i < 350; i++) {
        db().seed(`facilities/F1/${live}`, `owe${i}`, { paymentStatus: "Partial", totalAmount: 100, totalPaid: 10, updatedAt: older(100 + i) });
      }
      for (let i = 0; i < 20; i++) {
        db().seed(`facilities/F1/${live}`, `paid${i}`, { paymentStatus: "Paid", totalAmount: 100, totalPaid: 100, updatedAt: old });
      }
      db().seed(`facilities/F1/${live}`, "recent", { paymentStatus: "Paid", totalAmount: 1, totalPaid: 1, updatedAt: FakeTimestamp.fromDate(new Date()) });
      // A record marked Paid whose amounts say otherwise stays (the amounts
      // are still checked), and doesn't hold the others up.
      db().seed(`facilities/F1/${live}`, "odd", { paymentStatus: "Paid", totalAmount: 100, totalPaid: 50, updatedAt: older(500) });
      await exported[job].run({});
      assert.equal(db().all(`facilities/F1/${archive}`).length, 20);
      assert.equal(db().all(`facilities/F1/${live}`).length, 350 + 2);
      assert.ok(read(`facilities/F1/${live}/recent`), "a recent record stays");
      assert.ok(read(`facilities/F1/${live}/odd`));
      assert.deepEqual(read(`facilities/F1/${archive}/paid0`), { paymentStatus: "Paid", totalAmount: 100, totalPaid: 100, updatedAt: old });
    });
  }

  test("one facility that fails does not stop the others", async () => {
    index.reset();
    for (const id of ["A", "B"]) {
      db().seed("facilities", id, { name: id });
      db().seed(`facilities/${id}/sales`, "S1", { paymentStatus: "Paid", totalAmount: 1, totalPaid: 1, updatedAt: old });
    }
    db().failReads = (path) => path === "facilities/A/sales";
    const errors = console.error;
    console.error = () => {};
    try {
      await exported.archiveOldSales.run({});
    } finally {
      console.error = errors;
    }
    assert.ok(read("facilities/B/archived_sales/S1"));
  });
});
