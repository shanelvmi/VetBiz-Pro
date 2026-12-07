"use strict";

// BE1b-4: the five nightly schedules.
//   - Where and when: us-central1 (Cloud Scheduler is not offered in
//     africa-south1), fixed times in EAT, the retries and timeouts decided.
//   - The time budget of the sweeps: a big backlog is done over several
//     runs, never stopping inside a batch, and no facility waits for ever.
//   - Two runs at once do no harm (BACKEND_AUDIT section 2; a repeated
//     delivery, or a retry while a slow run is still going).
//   - recordDailySnapshots: a failure is counted once per run even when two
//     runs overlap, and a stock part left from an earlier write goes.

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { loadIndexWithFakes } = require("./fake_admin");
const { FakeTimestamp } = require("./fake_firestore");

class FakeAuth {}
const index = loadIndexWithFakes(FakeAuth);
const { exported } = index;
const db = () => index.db;
const read = (path) => {
  const i = path.lastIndexOf("/");
  return db().read(path.slice(0, i), path.slice(i + 1));
};
const quietly = async (fn) => {
  const [error, log] = [console.error, console.log];
  console.error = () => {};
  console.log = () => {};
  try {
    return await fn();
  } finally {
    console.error = error;
    console.log = log;
  }
};
// Each committed batch takes [msPerCommit] of the job's clock.
async function withSlowCommits(msPerCommit, fn) {
  const realNow = Date.now;
  let offset = 0;
  Date.now = () => realNow() + offset;
  db().failCommit = () => {
    offset += msPerCommit;
  };
  try {
    return await fn();
  } finally {
    Date.now = realNow;
    db().failCommit = null;
  }
}
const daysAgo = (n) => FakeTimestamp.fromDate(new Date(Date.now() - n * 24 * 3600 * 1000));
const RUN = { scheduleTime: "2026-03-01T21:00:00.000Z" }; // 00:00 EAT on the 2nd
const DAY = "2026-03-01";
// Skipped until the change each one checks is in (BE1b-4 (5), (6)).
const PENDING5 = { skip: "pending BE1b-4 (5)" };
const PENDING6 = { skip: "pending BE1b-4 (6)" };

describe("BE1b-4: where and when", PENDING5, () => {
  const expected = {
    archiveOldSales: { schedule: "0 2 * * *", timeout: 300, memory: 512, retries: 2 },
    archiveOldServices: { schedule: "20 2 * * *", timeout: 300, memory: 512, retries: 2 },
    purgeOldTrash: { schedule: "40 2 * * *", timeout: 300, memory: 512, retries: 2 },
    checkSubscriptionExpiry: { schedule: "30 0 * * *", timeout: 300, memory: undefined, retries: 2 },
    recordDailySnapshots: { schedule: "0,30 0-5 * * *", timeout: 540, memory: 512, retries: undefined },
  };
  for (const [name, want] of Object.entries(expected)) {
    test(`${name}: us-central1, ${want.schedule} EAT, ${want.timeout} s, retries ${want.retries ?? "none"}`, () => {
      const endpoint = exported[name].__endpoint;
      assert.equal(endpoint.platform, "gcfv2");
      assert.deepEqual(endpoint.region, ["us-central1"], "Cloud Scheduler is not offered in africa-south1");
      assert.equal(endpoint.scheduleTrigger.schedule, want.schedule);
      assert.equal(endpoint.scheduleTrigger.timeZone, "Africa/Dar_es_Salaam");
      assert.equal(endpoint.timeoutSeconds, want.timeout);
      if (want.memory) assert.equal(endpoint.availableMemoryMb, want.memory);
      else assert.equal(typeof endpoint.availableMemoryMb, "object", "memory left at the default");
      assert.equal(endpoint.scheduleTrigger.retryConfig.retryCount, want.retries);
    });
  }
});

describe("BE1b-4: the sweeps' time budget", PENDING5, () => {
  test("archiving: a big backlog over two runs, whole batches only, the next run starting where this one stopped", async () => {
    index.reset();
    for (const id of ["A", "B", "C"]) {
      db().seed("facilities", id, { name: id });
      for (let i = 0; i < 600; i++) {
        db().seed(`facilities/${id}/sales`, `s${i}`, { paymentStatus: "Paid", totalAmount: 1, totalPaid: 1, updatedAt: daysAgo(400) });
      }
    }
    const archived = (id) => db().all(`facilities/${id}/archived_sales`).length;
    // 70 s a batch: A takes 2 (140 s), B 2 more (280 s), past the 240 s budget.
    await withSlowCommits(70 * 1000, () => quietly(() => exported.archiveOldSales.run({})));
    assert.deepEqual([archived("A"), archived("B"), archived("C")], [600, 600, 0]);
    assert.equal(read("_jobs/archiveOldSales").resumeAt, "B", "stopped on B, between batches");
    await withSlowCommits(70 * 1000, () => quietly(() => exported.archiveOldSales.run({})));
    assert.deepEqual([archived("A"), archived("B"), archived("C")], [600, 600, 600]);
    assert.equal(read("_jobs/archiveOldSales").resumeAt, null, "a run that got through every facility clears the note");
  });

  test("archiving, small: one run does it all and leaves no note", async () => {
    index.reset();
    db().seed("facilities", "F1", { name: "F1" });
    db().seed("facilities/F1/services", "v1", { paymentStatus: "Paid", totalAmount: 1, totalPaid: 1, updatedAt: daysAgo(400) });
    await quietly(() => exported.archiveOldServices.run({}));
    assert.ok(read("facilities/F1/archived_services/v1"));
    assert.equal(read("_jobs/archiveOldServices"), undefined);
  });

  test("purgeOldTrash: out of time inside the third facility (between collections); the next run starts there, then goes round", async () => {
    index.reset();
    for (const id of ["A", "B", "C", "D"]) {
      db().seed("facilities", id, { name: id });
      db().seed(`facilities/${id}/trash_sales`, "t1", { deletedAt: daysAgo(40) });
      db().seed(`facilities/${id}/trash_sales`, "fresh", { deletedAt: daysAgo(1) });
    }
    await withSlowCommits(100 * 1000, () => quietly(() => exported.purgeOldTrash.run({})));
    assert.deepEqual(["A", "B", "C", "D"].map((id) => Boolean(read(`facilities/${id}/trash_sales/t1`))), [false, false, false, true]);
    assert.equal(read("_jobs/purgeOldTrash").resumeAt, "C", "C's batch was done, its other collections not yet");
    await withSlowCommits(100 * 1000, () => quietly(() => exported.purgeOldTrash.run({})));
    assert.equal(read("facilities/D/trash_sales/t1"), undefined);
    for (const id of ["A", "B", "C", "D"]) assert.ok(read(`facilities/${id}/trash_sales/fresh`), "recent trash stays");
    assert.equal(read("_jobs/purgeOldTrash").resumeAt, null);
  });
});

describe("BE1b-4: two runs at once do no harm", () => {
  for (const [job, live, archive] of [
    ["archiveOldSales", "sales", "archived_sales"],
    ["archiveOldServices", "services", "archived_services"],
  ]) {
    test(`${job}: the same records archived once, nothing lost`, async () => {
      index.reset();
      db().seed("facilities", "F1", { name: "F1" });
      for (let i = 0; i < 20; i++) {
        db().seed(`facilities/F1/${live}`, `paid${i}`, { paymentStatus: "Paid", totalAmount: 100, totalPaid: 100, updatedAt: daysAgo(400) });
      }
      db().seed(`facilities/F1/${live}`, "owes", { paymentStatus: "Partial", totalAmount: 100, totalPaid: 10, updatedAt: daysAgo(400) });
      await quietly(() => Promise.all([exported[job].run({}), exported[job].run({})]));
      assert.equal(db().all(`facilities/F1/${archive}`).length, 20);
      assert.deepEqual(db().all(`facilities/F1/${live}`), ["owes"]);
      assert.equal(read(`facilities/F1/${archive}/paid7`).totalPaid, 100);
    });
  }

  test("purgeOldTrash: old trash and markers gone once, recent ones kept", async () => {
    index.reset();
    db().seed("facilities", "F1", { name: "F1" });
    db().seed("facilities/F1/trash_products", "p1", { deletedAt: daysAgo(40) });
    db().seed("facilities/F1/products/p1/batches", "b1", { qty: 1 });
    db().seed("facilities/F1/trash_clients", "c1", { deletedAt: daysAgo(40) });
    db().seed("facilities/F1/trash_clients", "c2", { deletedAt: daysAgo(2) });
    db().seed("facilities/F1/_processedEvents", "old", { processedAt: daysAgo(10) });
    db().seed("facilities/F1/_processedEvents", "new", { processedAt: daysAgo(1) });
    await quietly(() => Promise.all([exported.purgeOldTrash.run({}), exported.purgeOldTrash.run({})]));
    assert.deepEqual(db().all("facilities/F1/trash_products"), []);
    assert.deepEqual(db().all("facilities/F1/products/p1/batches"), []);
    assert.deepEqual(db().all("facilities/F1/trash_clients"), ["c2"]);
    assert.deepEqual(db().all("facilities/F1/_processedEvents"), ["new"]);
  });

  test("checkSubscriptionExpiry: one notice with the right words; a renewed facility's notice removed", async () => {
    index.reset();
    const inDays = (n) => FakeTimestamp.fromDate(new Date(Date.now() + n * 24 * 3600 * 1000 + 60 * 1000));
    db().seed("facilities", "T", { name: "T", trialExpiresAt: inDays(3) });
    db().seed("facilities", "R", { name: "R", subscriptionExpiresAt: inDays(90) });
    db().seed("facilities/R/notifications", "subscription_expiring", { title: "Subscription Expiring Soon" });
    await quietly(() => Promise.all([exported.checkSubscriptionExpiry.run({}), exported.checkSubscriptionExpiry.run({})]));
    assert.deepEqual(db().all("facilities/T/notifications"), ["subscription_expiring"]);
    const notice = read("facilities/T/notifications/subscription_expiring");
    assert.equal(notice.title, "Trial Expiring Soon");
    assert.equal(notice.message, "Your trial expires in 3 days.");
    assert.deepEqual(db().all("facilities/R/notifications"), []);
  });

  test("recordDailySnapshots: the same snapshot, and a failure counted once for the run", PENDING6, async () => {
    index.reset();
    for (const id of ["A", "B"]) {
      db().seed("facilities", id, { name: id });
      db().seed(`facilities/${id}/products`, "P1", { stockQty: 2, sellableQty: 3, buyPrice: 100 });
      db().seed(`facilities/${id}/debts`, "D1", { amountOwed: 700 });
    }
    db().failReads = (path) => path === "facilities/B/products";
    await quietly(() => Promise.all([exported.recordDailySnapshots.run(RUN), exported.recordDailySnapshots.run(RUN)]));
    const snap = read(`facilities/A/dailySnapshots/${DAY}`);
    assert.equal(snap.totalProductValue, 500);
    assert.equal(snap.totalOutstanding, 700);
    assert.deepEqual(read(`facilities/A/dailyStockSnapshots/${DAY}`).sellableStock, { P1: 3 });
    const job = read("_jobs/recordDailySnapshots");
    assert.equal(job.attempts.B, 1, "two copies of the same run are one attempt");
    assert.equal(job.done.A, true, "neither run wiped the other's progress");
    // A delivery of that same run, later on: still one.
    await quietly(() => exported.recordDailySnapshots.run(RUN));
    assert.equal(read("_jobs/recordDailySnapshots").attempts.B, 1);
    // The next half-hourly run is a new attempt.
    await quietly(() => exported.recordDailySnapshots.run({ scheduleTime: "2026-03-01T21:30:00.000Z" }));
    assert.equal(read("_jobs/recordDailySnapshots").attempts.B, 2);
  });
});

describe("BE1b-4: recordDailySnapshots leaves no stale stock part", PENDING6, () => {
  test("rewritten with fewer parts, the extra parts go; rewritten as one document, every part goes", async () => {
    index.reset();
    db().seed("facilities", "BIG", { name: "Big" });
    const id = (i) => `prod${String(i).padStart(15, "0")}`;
    const seedProducts = (n) => {
      for (let i = 0; i < n; i++) db().seed("facilities/BIG/products", id(i), { stockQty: 1, sellableQty: 1, buyPrice: 1 });
    };
    const dropProductsFrom = (n) => {
      for (const p of db().all("facilities/BIG/products")) if (Number(p.slice(4)) >= n) db().docs.delete(`facilities/BIG/products/${p}`);
    };
    const stockIds = () => db().all("facilities/BIG/dailyStockSnapshots").sort();
    // Each rewrite is a later run on the same day that redoes this facility
    // (as a second copy of the job would): the day's progress is cleared.
    const rewrite = () => {
      db().docs.delete("_jobs/recordDailySnapshots");
      return quietly(() => exported.recordDailySnapshots.run(RUN));
    };

    seedProducts(36000);
    await rewrite();
    assert.deepEqual(stockIds(), [`${DAY}_p1`, `${DAY}_p2`, `${DAY}_p3`]);

    dropProductsFrom(30000);
    await rewrite();
    assert.deepEqual(stockIds(), [`${DAY}_p1`, `${DAY}_p2`], "_p3 from the bigger write is gone");
    for (const p of stockIds()) assert.equal(read(`facilities/BIG/dailyStockSnapshots/${p}`).partCount, 2);

    // Another day's parts and the app's own documents are not touched.
    db().seed("facilities/BIG/dailyStockSnapshots", "2026-02-28_p1", { day: "2026-02-28", part: 1, partCount: 1, sellableStock: {} });
    dropProductsFrom(100);
    await rewrite();
    assert.deepEqual(stockIds(), ["2026-02-28_p1", DAY]);
    assert.equal(Object.keys(read(`facilities/BIG/dailyStockSnapshots/${DAY}`).sellableStock).length, 100);
  });
});
