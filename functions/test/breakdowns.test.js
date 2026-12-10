"use strict";

// BE1c-2b: the Insights breakdowns (functions/breakdowns.js) through index.js
// as deployed. What is pinned:
//   - the shared fixture (test/fixtures/insights_cases.json), run through the
//     triggers with edits, deletes, restores and a repeated delivery on the
//     way, gives exactly the documents in its `expected` (which the app's
//     parity test reads), and each day's breakdown agrees with a count of its
//     final records and with its day summary;
//   - an archived record is not subtracted; a delete during a wipe is not
//     counted, and a wipe leaves no breakdown;
//   - a day is capped at MAX_ENTRIES names and MAX_KEY_BYTES a name, and a
//     capped document stays far under 500 KB;
//   - rebuildInsightsDays repairs a day, skips the events before it, and is
//     for a signed-in Platform Admin only.
// BE1C2B_RECORD=1 writes `expected` from this run (only when the seed changes).

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { installTestClock, commitsTake } = require("./test_clock");
const fs = require("node:fs");
const path = require("node:path");
const { loadIndexWithFakes } = require("./fake_admin");
const { FakeTimestamp } = require("./fake_firestore");
const b = require("../breakdowns");

class FakeAuth {}
const index = loadIndexWithFakes(FakeAuth);
const { exported } = index;
const db = () => index.db;
const F = "F1";
const FIXTURE = path.join(__dirname, "..", "..", "test", "fixtures", "insights_cases.json");
const cases = JSON.parse(fs.readFileSync(FIXTURE, "utf8"));
// BE1c-3b: the shared clock at the fixture's `now` (the same instant as
// test_clock.js's TEST_NOW); every event time below is built from it.
const testClock = installTestClock(Date.parse(cases.now));
const ts = (iso) => FakeTimestamp.fromDate(new Date(iso));

const KIND = {
  sales: { col: "sales", trigger: "updateDailySalesSummary", param: "saleId", record: (r) => ({ totalAmount: r.totalAmount, timestamp: ts(r.at), items: r.items }) },
  services: {
    col: "services",
    trigger: "updateDailyServiceSummary",
    param: "serviceId",
    record: (r) => ({ ...(r.name === undefined ? {} : { name: r.name }), totalAmount: r.totalAmount, serviceDate: ts(r.at) }),
  },
};
const byId = (kind, id) => KIND[kind].record(cases[kind].find((r) => r.id === id));

let clock = testClock.now();
function tick() {
  clock += 1;
  db().clock = () => new Date(clock);
  return new Date(clock).toISOString();
}
let nextEvent = 1;
const snap = (d) => ({ exists: d != null, data: () => (d == null ? undefined : { ...d }) });
function write(kind, id, data) {
  const c = `facilities/${F}/${KIND[kind].col}`;
  const before = db().read(c, id) || null;
  const time = tick();
  if (data == null) db().docs.delete(`${c}/${id}`);
  else db().seed(c, id, data);
  return { id: `ev${nextEvent++}`, time, params: { facilityId: F, [KIND[kind].param]: id }, data: { before: snap(before), after: snap(data) } };
}
const deliver = (kind, ev) => exported[KIND[kind].trigger].run(ev);
async function change(kind, id, data) {
  const ev = write(kind, id, data);
  await deliver(kind, ev);
  return ev;
}

function fresh() {
  index.reset();
  db().seed("facilities", F, { name: "Test Vet", createdBy: "owner" });
}
const breakdown = (kind, day) => db().read(`facilities/${F}/${b.KINDS[kind].summaries}`, b.docId(day));

// Every summary document, as plain JSON: { "dailySummaries/2026-12-08": {...} }.
function summaries() {
  const out = {};
  for (const col of ["dailySummaries", "dailyServiceSummaries"]) {
    for (const id of db().all(`facilities/${F}/${col}`).sort()) {
      const data = { ...db().read(`facilities/${F}/${col}`, id) };
      delete data.rebuiltAt;
      out[`${col}/${id}`] = JSON.parse(JSON.stringify(data));
    }
  }
  return out;
}

async function runFixture() {
  fresh();
  for (const kind of ["sales", "services"]) for (const r of cases[kind]) await change(kind, r.id, KIND[kind].record(r));
  // On the way: an edit and its undo, a move to another day and back (that
  // event delivered twice), a delete to the trash and the restore, a record
  // made and deleted, and a payment (nothing a breakdown holds).
  const s01 = byId("sales", "s01");
  await change("sales", "s01", { ...s01, items: [{ name: "Something else", quantity: 9, unitPrice: 1 }] });
  await change("sales", "s01", s01);
  await change("sales", "s03", { ...byId("sales", "s03"), timestamp: ts("2026-11-30T09:00:00.000Z") });
  await deliver("sales", await change("sales", "s03", byId("sales", "s03")));
  await change("sales", "s06", null);
  await change("sales", "s06", byId("sales", "s06"));
  await change("sales", "tmp", { totalAmount: 5, timestamp: ts("2026-12-08T08:00:00Z"), items: [{ name: "Gone", quantity: 1, unitPrice: 5 }] });
  await change("sales", "tmp", null);
  await change("sales", "s02", { ...byId("sales", "s02"), totalPaid: 4500 });
  await change("sales", "s02", byId("sales", "s02"));
  await change("services", "v03", { ...byId("services", "v03"), name: "Renamed" });
  await change("services", "v03", byId("services", "v03"));
  await change("services", "v02", null);
  await change("services", "v02", byId("services", "v02"));
}

describe("BE1c-2b: the shared fixture through the triggers", () => {
  test("gives the documents the app's parity test reads", async () => {
    await runFixture();
    const got = summaries();
    if (process.env.BE1C2B_RECORD) {
      // The seed as it is written, then one document a line.
      const raw = fs.readFileSync(FIXTURE, "utf8");
      const lines = Object.entries(got).map(([k, v]) => `    ${JSON.stringify(k)}: ${JSON.stringify(v)}`);
      fs.writeFileSync(FIXTURE, `${raw.slice(0, raw.indexOf('"expected":'))}"expected": {\n${lines.join(",\n")}\n  }\n}\n`);
      return;
    }
    assert.deepEqual(got, cases.expected);
  });

  test("each day's breakdown is a count of its records, and agrees with its day summary", async () => {
    await runFixture();
    for (const [kind, spec] of Object.entries(b.KINDS)) {
      const recordsByDay = {};
      for (const r of cases[kind]) (recordsByDay[r.at.slice(0, 10)] ||= []).push(KIND[kind].record(r));
      for (const [day, records] of Object.entries(recordsByDay)) {
        const got = { ...breakdown(kind, day) };
        assert.deepEqual(got, b.wholeDay(kind, records, day, F), `${kind} ${day}`);
        assert.equal(got[spec.count], db().read(`facilities/${F}/${spec.summaries}`, day)[spec.count], `${kind} ${day} count`);
      }
    }
    assert.equal(breakdown("sales", "2026-12-08").products.kGone, undefined, "a name with nothing left is removed");
  });
});

describe("BE1c-2b: archive, wipe, caps", () => {
  test("an archived sale is not subtracted", async () => {
    fresh();
    await change("sales", "s07", byId("sales", "s07"));
    const before = breakdown("sales", "2026-11-25");
    db().seed(`facilities/${F}/archived_sales`, "s07", byId("sales", "s07"));
    await change("sales", "s07", null);
    assert.deepEqual(breakdown("sales", "2026-11-25"), before);
  });

  test("a wipe leaves no breakdown, and a delete during it is not counted", async () => {
    fresh();
    db().seed("users", "owner", { role: "admin", status: "active", facilityIds: [F] });
    await change("sales", "s01", byId("sales", "s01"));
    await change("services", "v01", byId("services", "v01"));
    const late = write("sales", "s01", null);
    // Each batch takes a second, as a real wipe takes time: "during" it exists.
    const r = await commitsTake(db(), 1000, () => exported.wipeFacilityData.run({ data: { facilityId: F }, auth: { uid: "owner", token: {} } }));
    assert.equal(r.done, true);
    const { lastWipe } = db().read("facilities", F);
    late.time = new Date(lastWipe.finishedAt.toMillis() - 1).toISOString();
    await deliver("sales", late);
    assert.deepEqual(db().all(`facilities/${F}/dailySummaries`), []);
    assert.deepEqual(db().all(`facilities/${F}/dailyServiceSummaries`), []);
  });

  test("past MAX_ENTRIES names, or a name past MAX_KEY_BYTES, the day is capped; a known name still counts", () => {
    const doc = b.wholeDay("sales", [], "2026-12-08", F);
    for (let i = 0; i < b.MAX_ENTRIES; i++) b.applyFacts("sales", doc, { [`p${i}`]: { r: 1, q: 1, n: 1 } }, 1);
    assert.equal(doc.capped, false);
    b.applyFacts("sales", doc, { extra: { r: 5, q: 2, n: 1 } }, 1);
    b.applyFacts("sales", doc, { p0: { r: 1, q: 1, n: 1 } }, 1);
    assert.equal(doc.capped, true);
    assert.deepEqual(doc.other, { r: 5, q: 2, n: 1 });
    assert.deepEqual(doc.products.kp0, { r: 2, q: 2, n: 2 });
    const long = b.wholeDay("services", [{ name: "x".repeat(b.MAX_KEY_BYTES + 1), totalAmount: 7 }], "2026-12-08", F);
    assert.equal(long.capped, true);
    assert.deepEqual(long.serviceTypes, {});
    assert.deepEqual(long.other, { c: 1, r: 7 });
  });

  test("a full day of the longest names stays under 500 KB (Firestore's own sizes)", () => {
    const doc = b.wholeDay("sales", [], "2026-12-08", F);
    for (let i = 0; i < b.MAX_ENTRIES + 50; i++) {
      const name = `${i}`.padEnd(b.MAX_KEY_BYTES, "x"); // the longest that fits: "k" + 300 bytes
      b.applyFacts("sales", doc, { [name]: { r: 1e9, q: 1e6, n: 1 } }, 1);
    }
    // A string is its UTF-8 bytes + 1, a number 8, a map the sum of its keys
    // (bytes + 1) and values; plus the document name and 32 bytes.
    const size = (v) =>
      typeof v === "string" ? Buffer.byteLength(v) + 1 : typeof v === "number" ? 8 : typeof v === "boolean" ? 1
        : Object.entries(v).reduce((n, [k, x]) => n + Buffer.byteLength(k) + 1 + size(x), 0);
    const bytes = size(doc) + Buffer.byteLength(`facilities/${F}/dailySummaries/${b.docId("2026-12-08")}`) + 32;
    assert.equal(Object.keys(doc.products).length, b.MAX_ENTRIES);
    assert.ok(bytes < 500 * 1000, `${bytes} bytes`);
  });
});

describe("BE1c-2b: rebuildInsightsDays", () => {
  const call = (uid, data) => exported.rebuildInsightsDays.run({ data, ...(uid ? { auth: { uid, token: {} } } : {}) });
  const refused = (code) => (e) => e.code === code;

  test("an old day (summarised before breakdowns) disagrees with its summary until rebuilt; events before the rebuild are skipped", async () => {
    fresh();
    db().seed("platform_admins", "pa", { email: "pa@example.com" });
    await change("sales", "s09", byId("sales", "s09"));
    await change("sales", "s10", byId("sales", "s10"));
    db().docs.delete(`facilities/${F}/dailySummaries/${b.docId("2026-11-20")}`); // as if before BE1c-2b
    const late = write("sales", "s10", null);
    db().seed(`facilities/${F}/archived_sales`, "old", { ...byId("sales", "s09"), items: [{ name: "Archived", quantity: 1, unitPrice: 3 }] });
    await change("services", "v07", byId("services", "v07"));
    assert.equal(breakdown("sales", "2026-11-20"), undefined);
    tick();
    const r = await call("pa", { facilityId: F, from: "2026-11-20", to: "2026-11-21" });
    assert.deepEqual(r.days, [
      { day: "2026-11-20", sales: { count: 2, capped: false }, services: { count: 1, capped: false } },
      { day: "2026-11-21", sales: { count: 0, capped: false }, services: { count: 0, capped: false } },
    ]);
    assert.ok(breakdown("sales", "2026-11-20").rebuiltAt instanceof FakeTimestamp);
    await deliver("sales", late); // committed before the rebuild: already in it
    assert.deepEqual(Object.keys(breakdown("sales", "2026-11-20").products).sort(), ["kArchived", "kChanjo ya Newcastle"]);
    await change("sales", "s11", { ...byId("sales", "s11"), timestamp: ts("2026-11-20T12:00:00.000Z") });
    assert.equal(breakdown("sales", "2026-11-20").saleCount, 3);
  });

  test("refuses a caller who is not signed in, or not a Platform Admin", async () => {
    fresh();
    db().seed("users", "owner", { role: "admin", status: "active", facilityIds: [F] });
    await assert.rejects(call(null, { facilityId: F, from: "2026-12-01", to: "2026-12-01" }), refused("unauthenticated"));
    await assert.rejects(call("owner", { facilityId: F, from: "2026-12-01", to: "2026-12-01" }), refused("permission-denied"));
    assert.deepEqual(db().all(`facilities/${F}/dailySummaries`), []);
  });

  test("refuses a bad range, a missing facility, and one being wiped", async () => {
    fresh();
    db().seed("platform_admins", "pa", { email: "pa@example.com" });
    for (const [from, to] of [["2026-12-02", "2026-12-01"], ["2026-11-01", "2026-12-02"], ["2026-02-30", "2026-03-01"], ["yesterday", "2026-12-01"], [undefined, undefined]]) {
      await assert.rejects(call("pa", { facilityId: F, from, to }), refused("invalid-argument"), `${from}..${to}`);
    }
    await assert.rejects(call("pa", { from: "2026-12-01", to: "2026-12-01" }), refused("invalid-argument"));
    await assert.rejects(call("pa", { facilityId: "nope", from: "2026-12-01", to: "2026-12-01" }), refused("not-found"));
    db().seed("facilities", F, { name: "Test Vet", deletionState: { kind: "wipe" } });
    await assert.rejects(call("pa", { facilityId: F, from: "2026-12-01", to: "2026-12-01" }), refused("failed-precondition"));
    assert.equal(b.dayRange("2026-11-08", "2026-12-08", 31).length, 31);
  });
});
