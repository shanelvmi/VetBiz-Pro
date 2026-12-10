"use strict";

// BE1c-2a: the facility counters (functions/counters.js) through index.js as
// deployed: updateProductCounters, updateClientCounters and the owner's
// rebuildFacilityCounters. What is pinned:
//   - one product / client counts exactly as the app counts it (shared
//     fixture, test/fixtures/counter_cases.json, also read by the Dart test);
//   - after adds, edits, deletes, a wipe and a restore, the counter equals a
//     count of the real documents;
//   - a repeated delivery counts once (the _processedEvents marker);
//   - a counter never built is built whole, and an event the build already
//     includes is not counted again, in any order;
//   - the rebuild callable is for a signed-in Platform Admin only.

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { installTestClock, HOUR } = require("./test_clock");
const testClock = installTestClock();
const fs = require("node:fs");
const path = require("node:path");
const { loadIndexWithFakes } = require("./fake_admin");
const { FakeTimestamp } = require("./fake_firestore");
const c = require("../counters");

class FakeAuth {}
const index = loadIndexWithFakes(FakeAuth);
const { exported } = index;
const db = () => index.db;

const cases = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "test", "fixtures", "counter_cases.json"), "utf8"));
const F = "F1";
const col = (kind) => `facilities/${F}/${kind}`;
const stats = (id) => db().read(`facilities/${F}/counters`, id);
const counts = (id) => {
  const s = stats(id);
  if (!s) return s;
  const out = { ...s };
  delete out.rebuiltAt;
  return out;
};
const snap = (data) => ({ exists: data != null, data: () => (data == null ? undefined : JSON.parse(JSON.stringify(data))) });

// BE1c-3b: an hour before the shared clock (inside the 6-hour event window),
// not a fixed date: with a fixed date the suite failed from 2026-12-09 on.
let clock = testClock.now() - HOUR;
// Each write happens a millisecond after the last; its event carries that time.
function tick() {
  clock += 1;
  db().clock = () => new Date(clock);
  return new Date(clock).toISOString();
}

let nextEvent = 1;
// Writes [data] (null: deletes) to kind/id and returns the event the trigger gets.
function write(kind, id, data) {
  const before = db().read(col(kind), id) || null;
  const time = tick();
  if (data == null) db().docs.delete(`${col(kind)}/${id}`);
  else db().seed(col(kind), id, data);
  return { id: `ev${nextEvent++}`, time, params: { facilityId: F, [kind === "products" ? "productId" : "clientId"]: id }, data: { before: snap(before), after: snap(data) } };
}

const trigger = { products: "updateProductCounters", clients: "updateClientCounters" };
const deliver = (kind, event) => exported[trigger[kind]].run(event);
async function change(kind, id, data) {
  const ev = write(kind, id, data);
  await deliver(kind, ev);
  return ev;
}

// What the counters must say: counted from the documents themselves.
function truth(kind) {
  const docs = db().all(col(kind)).map((id) => ({ data: () => db().read(col(kind), id) }));
  return c.KINDS[kind].totals(docs);
}

function fresh() {
  index.reset();
  db().seed("facilities", F, { name: "Test Vet", createdBy: "owner" });
}

describe("BE1c-2a: one product, one client, as the app counts them", () => {
  for (const p of cases.products) {
    test(`product: ${p.label}`, () => {
      assert.deepEqual(c.productFacts(p.data), { total: 1, sellable: p.sellable, lowStock: p.lowStock });
    });
  }
  for (const k of cases.clients) {
    test(`client: ${k.label}`, () => {
      assert.deepEqual(c.clientFacts(k.data), { total: 1, types: k.types });
    });
  }
  test("an event time keeps its microseconds", () => {
    assert.equal(c.isoMicros("2026-12-08T10:00:00.123456Z"), 1796724000123456n);
    assert.equal(c.isoMicros("2026-12-08T10:00:00Z"), 1796724000000000n);
    assert.equal(c.isoMicros("not a time"), null);
    assert.equal(c.timestampMicros({ seconds: 1796724000, nanoseconds: 123456789 }), 1796724000123456n);
  });
});

describe("BE1c-2a: the counters follow the documents", () => {
  test("the first change builds the counter from every document, then each change adds its difference", async () => {
    fresh();
    // Before the trigger existed: three products, nothing counted.
    db().seed(col("products"), "old1", cases.products[0].data);
    db().seed(col("products"), "old2", cases.products[1].data);
    db().seed(col("products"), "old3", cases.products[2].data);
    await change("products", "P1", cases.products[3].data);
    assert.deepEqual(counts(c.PRODUCT_STATS), truth("products"));
    assert.equal(counts(c.PRODUCT_STATS).total, 4);
    assert.ok(stats(c.PRODUCT_STATS).rebuiltAt instanceof FakeTimestamp);

    for (const [i, p] of cases.products.entries()) await change("products", `N${i}`, p.data);
    await change("products", "N0", { stockQty: 1, sellableQty: 0 }); // edit: now low, not sellable
    await change("products", "N1", null); // deleted (to the trash)
    await change("products", "old1", { ...cases.products[0].data, name: "renamed" }); // nothing counted changes
    assert.deepEqual(counts(c.PRODUCT_STATS), truth("products"));
  });

  test("clients: types follow edits, the legacy type, and deletes", async () => {
    fresh();
    for (const [i, k] of cases.clients.entries()) await change("clients", `C${i}`, k.data);
    assert.deepEqual(counts(c.CLIENT_STATS), truth("clients"));
    await change("clients", "C0", { types: ["Vet"] });
    await change("clients", "C3", { types: ["Farmer", "Retailer"] });
    await change("clients", "C7", null);
    const after = counts(c.CLIENT_STATS);
    assert.deepEqual(after.total, truth("clients").total);
    // A type whose count fell to 0 may stay as 0; every other number is exact.
    for (const [t, n] of Object.entries(truth("clients").types)) assert.equal(after.types[t], n, t);
    for (const [t, n] of Object.entries(after.types)) assert.equal(truth("clients").types[t] || 0, n, t);
  });

  test("a repeated delivery is counted once", async () => {
    fresh();
    await change("clients", "A", { types: ["Farmer"] });
    const ev = await change("clients", "B", { types: ["Farmer"] });
    await deliver("clients", ev);
    await deliver("clients", ev);
    assert.equal(counts(c.CLIENT_STATS).total, 2);
    assert.equal(counts(c.CLIENT_STATS).types.Farmer, 2);
  });

  test("an event the build already counted is skipped, whatever order the events arrive in", async () => {
    fresh();
    // Two products are added; their events are late. A third arrives first
    // and builds the counter, which already holds all three.
    const late1 = write("products", "P1", cases.products[0].data);
    const late2 = write("products", "P2", cases.products[1].data);
    await change("products", "P3", cases.products[2].data);
    await deliver("products", late2);
    await deliver("products", late1);
    assert.deepEqual(counts(c.PRODUCT_STATS), truth("products"));
    assert.equal(counts(c.PRODUCT_STATS).total, 3);
  });

  test("the owner's rebuild repairs a wrong counter, and events before it are not counted again", async () => {
    fresh();
    db().seed("platform_admins", "pa", { email: "pa@example.com" });
    await change("products", "P1", cases.products[0].data);
    const late = write("products", "P2", cases.products[1].data);
    db().seed(`facilities/${F}/counters`, c.PRODUCT_STATS, { total: 99, sellable: 0, lowStock: 7, rebuiltAt: FakeTimestamp.fromDate(new Date(0)) });
    tick();
    const result = await exported.rebuildFacilityCounters.run({ data: { facilityId: F }, auth: { uid: "pa", token: {} } });
    assert.deepEqual(result.products, truth("products"));
    assert.deepEqual(result.clients, { total: 0, types: {} });
    await deliver("products", late);
    assert.deepEqual(counts(c.PRODUCT_STATS), truth("products"));
    await change("products", "P3", cases.products[2].data);
    assert.deepEqual(counts(c.PRODUCT_STATS), truth("products"));
  });

  test("a wipe: the deletes during it are not counted; the counter is rebuilt from what is left after", async () => {
    fresh();
    await change("products", "P1", cases.products[0].data);
    await change("products", "P2", cases.products[1].data);
    db().seed("facilities", F, { name: "Test Vet", createdBy: "owner", deletionState: { kind: "wipe" } });
    const del = write("products", "P1", null);
    await deliver("products", del);
    assert.equal(counts(c.PRODUCT_STATS).total, 2, "not counted while the wipe runs");
    // The wipe ends: products and counters are gone (WIPE_REMOVES).
    db().docs.delete(`${col("products")}/P2`);
    db().docs.delete(`facilities/${F}/counters/${c.PRODUCT_STATS}`);
    db().seed("facilities", F, { name: "Test Vet", createdBy: "owner" });
    // Restoring from the trash is a create like any other.
    await change("products", "R1", cases.products[4].data);
    assert.deepEqual(counts(c.PRODUCT_STATS), truth("products"));
    assert.equal(counts(c.PRODUCT_STATS).total, 1);
  });

  test("the receipt counters beside them are left alone", async () => {
    fresh();
    db().seed(`facilities/${F}/counters`, "receipts", { value: 41 });
    await change("clients", "A", { types: ["Vet"] });
    assert.deepEqual(db().read(`facilities/${F}/counters`, "receipts"), { value: 41 });
  });
});

describe("BE1c-2a: rebuildFacilityCounters is for a Platform Admin", () => {
  const call = (uid, data) => exported.rebuildFacilityCounters.run({ data, ...(uid ? { auth: { uid, token: {} } } : {}) });
  const refused = (code) => (e) => e.code === code;

  test("refuses a caller who is not signed in", async () => {
    fresh();
    await assert.rejects(call(null, { facilityId: F }), refused("unauthenticated"));
  });
  test("refuses the facility's own admin", async () => {
    fresh();
    db().seed("users", "owner", { role: "admin", status: "active", facilityIds: [F] });
    await assert.rejects(call("owner", { facilityId: F }), refused("permission-denied"));
    assert.equal(stats(c.PRODUCT_STATS), undefined);
  });
  test("refuses a call without a facility", async () => {
    fresh();
    db().seed("platform_admins", "pa", { email: "pa@example.com" });
    await assert.rejects(call("pa", {}), refused("invalid-argument"));
  });
  test("refuses a facility that does not exist, or is being wiped", async () => {
    fresh();
    db().seed("platform_admins", "pa", { email: "pa@example.com" });
    await assert.rejects(call("pa", { facilityId: "nope" }), refused("not-found"));
    db().seed("facilities", F, { name: "Test Vet", deletionState: { kind: "wipe" } });
    await assert.rejects(call("pa", { facilityId: F }), refused("failed-precondition"));
  });
});
