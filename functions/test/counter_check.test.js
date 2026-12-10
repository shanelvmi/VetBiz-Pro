"use strict";

// BE1c-2b: the nightly counter check inside recordDailySnapshots, and
// getCounterCheck for the console. What is pinned:
//   - a counter that disagrees with the real figures is found, logged as ONE
//     structured line (once, however often the job runs that day) and kept in
//     the job document; the counter itself is never changed;
//   - counters that agree, counters never built, and a product counter that
//     changed while the pages were read are not reported;
//   - a facility that fails does not stop the others being checked;
//   - the check costs three point reads a facility (nothing else is read);
//   - getCounterCheck answers a Platform Admin only.

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { installTestClock } = require("./test_clock");
installTestClock();
const { loadIndexWithFakes } = require("./fake_admin");
const { FakeTimestamp } = require("./fake_firestore");
const c = require("../counters");

class FakeAuth {}
const index = loadIndexWithFakes(FakeAuth);
const { exported } = index;
const db = () => index.db;
const RUN = { scheduleTime: "2026-12-07T21:00:00.000Z" }; // 00:00 EAT on the 8th
const DAY = "2026-12-07";
const BUILT = FakeTimestamp.fromDate(new Date("2026-12-01T00:00:00Z"));
const job = () => db().read("_jobs", "recordDailySnapshots");

function seed(f, { products = { total: 2, sellable: 1, lowStock: 2 }, clients = { total: 1, types: { Other: 1 } } } = {}) {
  db().seed("facilities", f, { name: f });
  db().seed(`facilities/${f}/products`, "P1", { stockQty: 2, sellableQty: 3, buyPrice: 100 });
  db().seed(`facilities/${f}/products`, "P2", { stockQty: 1, sellableQty: 0, buyPrice: 50 });
  db().seed(`facilities/${f}/clients`, "C1", { name: "Juma" });
  if (products) db().seed(`facilities/${f}/counters`, c.PRODUCT_STATS, { ...products, rebuiltAt: BUILT });
  if (clients) db().seed(`facilities/${f}/counters`, c.CLIENT_STATS, { ...clients, rebuiltAt: BUILT });
}

// Runs the job with console.error caught; returns the lines.
async function run(event = RUN) {
  const lines = [];
  const errors = console.error;
  console.error = (...args) => lines.push(args.join(" "));
  try {
    await exported.recordDailySnapshots.run(event);
  } finally {
    console.error = errors;
  }
  return lines;
}

describe("BE1c-2b: the nightly counter check", () => {
  test("counters that agree: nothing reported", async () => {
    index.reset();
    seed("F1");
    assert.deepEqual(await run(), []);
    assert.equal(job().counterCheck, undefined);
    assert.equal(job().done.F1, true);
  });

  test("a wrong counter is reported once, as one structured line, and left as it is", async () => {
    index.reset();
    seed("F1", { products: { total: 5, sellable: 1, lowStock: 2 }, clients: { total: 4, types: { Other: 4 } } });
    const lines = await run();
    assert.equal(lines.length, 1);
    const line = JSON.parse(lines[0]);
    assert.deepEqual(line, {
      message: "counter check: mismatch",
      job: "recordDailySnapshots",
      day: DAY,
      facilityId: "F1",
      products: { counter: { total: 5, sellable: 1, lowStock: 2 }, counted: { total: 2, sellable: 1, lowStock: 2 } },
      clients: { counter: { total: 4 }, counted: { total: 1 } },
    });
    assert.deepEqual(job().counterCheck.F1, { products: line.products, clients: line.clients });
    assert.equal(db().read("facilities/F1/counters", c.PRODUCT_STATS).total, 5, "never repaired");
    assert.equal(db().read("facilities/F1/counters", c.CLIENT_STATS).total, 4, "never repaired");
    // The half-hourly runs after it: the facility is done, so no second line.
    assert.deepEqual(await run({ scheduleTime: "2026-12-07T21:30:00.000Z" }), []);
  });

  test("a counter never built, or one that changed while the products were read, is not reported", async () => {
    index.reset();
    seed("F1", { products: null, clients: { total: 9, types: {} } });
    db().seed("facilities/F1/counters", c.CLIENT_STATS, { total: 9 }); // no rebuiltAt: never built
    assert.deepEqual(await run(), []);

    index.reset();
    seed("F2", { products: { total: 7, sellable: 0, lowStock: 0 } });
    // A sale at midnight: the counter moves between the two reads.
    const products = db().collection("facilities/F2/products");
    const get = products.constructor.prototype.get;
    let moved = false;
    products.constructor.prototype.get = async function () {
      if (!moved && this.name === "facilities/F2/products") {
        moved = true;
        db().seed("facilities/F2/counters", c.PRODUCT_STATS, { total: 8, sellable: 0, lowStock: 0, rebuiltAt: BUILT });
      }
      return get.call(this);
    };
    try {
      assert.deepEqual(await run(), []);
    } finally {
      products.constructor.prototype.get = get;
    }
  });

  test("a facility that fails does not stop the others being checked", async () => {
    index.reset();
    seed("A");
    seed("B", { products: { total: 3, sellable: 1, lowStock: 2 } });
    db().failReads = (name) => name === "facilities/A/products";
    const lines = await run();
    db().failReads = null;
    const reported = lines.filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
    assert.deepEqual(reported.map((l) => l.facilityId), ["B"]);
    assert.ok(lines.some((l) => l.includes("facility A")), "A's failure is logged as before");
    assert.equal(job().done.A, undefined);
    assert.equal(job().done.B, true);
  });

  test("the check adds three point reads a facility, no query", async () => {
    index.reset();
    seed("F1");
    const reads = [];
    const docGet = Object.getPrototypeOf(db().collection("x").doc("y")).get;
    const proto = Object.getPrototypeOf(db().collection("x").doc("y"));
    proto.get = async function () {
      reads.push(this.path);
      return docGet.call(this);
    };
    try {
      await run();
    } finally {
      proto.get = docGet;
    }
    assert.deepEqual(reads.filter((p) => p.includes("/counters/")).sort(), [
      "facilities/F1/counters/clientStats",
      "facilities/F1/counters/productStats",
      "facilities/F1/counters/productStats",
    ]);
  });
});

describe("BE1c-2b: getCounterCheck", () => {
  const call = (uid, data) => exported.getCounterCheck.run({ data, ...(uid ? { auth: { uid, token: {} } } : {}) });

  test("tells a Platform Admin what last night found", async () => {
    index.reset();
    db().seed("platform_admins", "pa", { email: "pa@example.com" });
    assert.deepEqual(await call("pa", { facilityId: "F1" }), { day: null, checked: false, mismatch: null });
    seed("F1", { clients: { total: 4, types: {} } });
    seed("F2");
    await run();
    assert.deepEqual(await call("pa", { facilityId: "F1" }), {
      day: DAY,
      checked: true,
      mismatch: { clients: { counter: { total: 4 }, counted: { total: 1 } } },
    });
    assert.deepEqual(await call("pa", { facilityId: "F2" }), { day: DAY, checked: true, mismatch: null });
  });

  test("refuses anyone else", async () => {
    index.reset();
    db().seed("users", "owner", { role: "admin", status: "active", facilityIds: ["F1"] });
    await assert.rejects(call(null, { facilityId: "F1" }), (e) => e.code === "unauthenticated");
    await assert.rejects(call("owner", { facilityId: "F1" }), (e) => e.code === "permission-denied");
    db().seed("platform_admins", "pa", { email: "pa@example.com" });
    await assert.rejects(call("pa", {}), (e) => e.code === "invalid-argument");
  });
});
