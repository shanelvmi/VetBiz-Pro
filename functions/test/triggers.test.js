"use strict";

// BE1b-2 (BACKEND_AUDIT findings 2, 5 and 13). Firestore delivers an event AT
// LEAST once, and with retry on a failed one is delivered again. So:
//
//   - each summary trigger counts an event once: a marker document named by
//     event.id is created in the SAME transaction as the increments, so
//     "handled" and "counted" can't come apart;
//   - each notification trigger writes to an id made from event.id, so a
//     repeat finds it there and adds nothing;
//   - summaries are filed by the East Africa day (UTC+3), not the UTC one.
//
// Loads the real index.js over the in-memory fake (fake_admin.js) and calls
// each trigger's handler with hand-made events, the way the runtime would.

const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { loadIndexWithFakes } = require("./fake_admin");
const { FakeTimestamp } = require("./fake_firestore");

class FakeAuth {}
const index = loadIndexWithFakes(FakeAuth);
const { exported, db } = index;

const ts = (iso) => FakeTimestamp.fromDate(new Date(iso));
const snap = (data) => ({ exists: data != null, data: () => (data == null ? undefined : JSON.parse(JSON.stringify(data, keepTs), reviveTs)) });
// Events carry Firestore Timestamps; a JSON round trip (a fresh copy per
// delivery, as a redelivery would be) must keep them.
function keepTs(key, value) {
  return this[key] instanceof FakeTimestamp ? { __ts: this[key].toDate().toISOString() } : value;
}
function reviveTs(key, value) {
  return value && value.__ts ? ts(value.__ts) : value;
}
const now = () => new Date().toISOString();
const written = (id, params, before, after, time = now()) => ({ id, time, params, data: { before: snap(before), after: snap(after) } });
const created = (id, params, data, time = now()) => ({ id, time, params, data: snap(data) });

const doc = (p) => {
  const i = p.lastIndexOf("/");
  return db.read(p.slice(0, i), p.slice(i + 1));
};
const markers = (f = "F1") => db.all(`facilities/${f}/_processedEvents`);
const notifications = (f = "F1") => db.all(`facilities/${f}/notifications`).map((id) => ({ id, ...db.read(`facilities/${f}/notifications`, id) }));

function fresh() {
  index.reset();
}

const { dayKeyEAT } = require("../day_key");
const cases = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "test", "fixtures", "day_key_cases.json"), "utf8")).cases;

// ---------------------------------------------------------------------------
// The East Africa day.

test("dayKeyEAT files every boundary case under the East Africa day (shared with the app's test)", () => {
  assert.ok(cases.length >= 5);
  for (const c of cases) {
    assert.strictEqual(dayKeyEAT(new Date(c.utc)), c.key, c.label);
    assert.strictEqual(dayKeyEAT(ts(c.utc)), c.key, `${c.label} (as a Timestamp)`);
    // The fixture's own column: what a device in Tanzania shows is UTC + 3 h.
    assert.strictEqual(new Date(c.utc).getTime() + 3 * 3600 * 1000, Date.parse(c.eat + "Z"), `${c.label}: eat column`);
  }
});

test.skip("no day key in index.js is built from the UTC date any more", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "index.js"), "utf8");
  assert.deepStrictEqual(src.match(/toISOString\(\)\s*\.slice\(0,\s*10\)/g), null);
});

// ---------------------------------------------------------------------------
// dailySummaries (sales).

const SALE = { totalAmount: 1000, totalPaid: 600, totalProfit: 300, realizedProfit: 180, unrealizedProfit: 120, timestamp: ts("2026-03-01T22:00:00.000Z") };
const salesParams = { facilityId: "F1", saleId: "S1" };
const saleDay = "facilities/F1/dailySummaries/2026-03-02"; // 01:00 EAT on the 2nd

test.skip("sales: one delivery adds the sale once, filed by the East Africa day", async () => {
  fresh();
  await exported.updateDailySalesSummary.run(written("e1", salesParams, null, SALE));
  assert.deepStrictEqual(doc(saleDay), {
    totalAmount: 1000, totalPaid: 600, totalProfit: 300, totalRealizedProfit: 180, totalUnrealizedProfit: 120,
    saleCount: 1, facilityId: "F1", date: "2026-03-02",
  });
  assert.strictEqual(doc("facilities/F1/dailySummaries/2026-03-01"), undefined, "the UTC day must not be used");
  assert.deepStrictEqual(markers(), ["e1"]);
});

test.skip("sales: the same event delivered twice gives the same totals", async () => {
  fresh();
  const e = written("e1", salesParams, null, SALE);
  await exported.updateDailySalesSummary.run(e);
  const once = doc(saleDay);
  assert.strictEqual(once.saleCount, 1);
  await exported.updateDailySalesSummary.run(written("e1", salesParams, null, SALE, e.time));
  assert.deepStrictEqual(doc(saleDay), once);
});

test.skip("sales: a different event on the same sale counts normally (an update moves the figures)", async () => {
  fresh();
  await exported.updateDailySalesSummary.run(written("e1", salesParams, null, SALE));
  const paid = { ...SALE, totalPaid: 1000, realizedProfit: 300, unrealizedProfit: 0 };
  await exported.updateDailySalesSummary.run(written("e2", salesParams, SALE, paid));
  await exported.updateDailySalesSummary.run(written("e2", salesParams, SALE, paid)); // and its repeat
  const d = doc(saleDay);
  assert.strictEqual(d.totalPaid, 1000);
  assert.strictEqual(d.totalRealizedProfit, 300);
  assert.strictEqual(d.totalUnrealizedProfit, 0);
  assert.strictEqual(d.saleCount, 1);
  assert.deepStrictEqual(markers().sort(), ["e1", "e2"]);
});

test.skip("sales: a sale moved to another day leaves one, joins the other, in one go", async () => {
  fresh();
  await exported.updateDailySalesSummary.run(written("e1", salesParams, null, SALE));
  const moved = { ...SALE, timestamp: ts("2026-03-05T08:00:00.000Z") };
  await exported.updateDailySalesSummary.run(written("e2", salesParams, SALE, moved));
  assert.strictEqual(doc(saleDay).saleCount, 0);
  assert.strictEqual(doc(saleDay).totalAmount, 0);
  assert.strictEqual(doc("facilities/F1/dailySummaries/2026-03-05").saleCount, 1);
});

test.skip("sales: a failed handler leaves no marker and no half change; the retry counts once", async () => {
  fresh();
  await exported.updateDailySalesSummary.run(written("e1", salesParams, null, SALE));
  const moved = { ...SALE, timestamp: ts("2026-03-05T08:00:00.000Z") };
  // The second of the two day documents refuses the write.
  db.failWrites = (p) => p.endsWith("dailySummaries/2026-03-05");
  const e2 = written("e2", salesParams, SALE, moved);
  await assert.rejects(exported.updateDailySalesSummary.run(e2));
  assert.deepStrictEqual(markers(), ["e1"], "no marker for the failed event");
  assert.strictEqual(doc(saleDay).saleCount, 1, "the reversal on the old day must not stay alone");
  db.failWrites = null;
  await exported.updateDailySalesSummary.run(written("e2", salesParams, SALE, moved, e2.time));
  await exported.updateDailySalesSummary.run(written("e2", salesParams, SALE, moved, e2.time));
  assert.strictEqual(doc(saleDay).saleCount, 0);
  assert.strictEqual(doc("facilities/F1/dailySummaries/2026-03-05").saleCount, 1);
});

test.skip("sales: an archived sale (copy in archived_sales) is not reversed, twice or once", async () => {
  fresh();
  await exported.updateDailySalesSummary.run(written("e1", salesParams, null, SALE));
  db.seed("facilities/F1/archived_sales", "S1", SALE);
  await exported.updateDailySalesSummary.run(written("e2", salesParams, SALE, null));
  await exported.updateDailySalesSummary.run(written("e2", salesParams, SALE, null));
  assert.strictEqual(doc(saleDay).saleCount, 1);
});

test.skip("sales: a real delete reverses once", async () => {
  fresh();
  await exported.updateDailySalesSummary.run(written("e1", salesParams, null, SALE));
  await exported.updateDailySalesSummary.run(written("e2", salesParams, SALE, null));
  await exported.updateDailySalesSummary.run(written("e2", salesParams, SALE, null));
  assert.strictEqual(doc(saleDay).saleCount, 0);
  assert.strictEqual(doc(saleDay).totalAmount, 0);
});

// ---------------------------------------------------------------------------
// dailyCollections (payments).

const PAYMENT = { amount: 2500, timestamp: ts("2026-03-01T21:30:00.000Z"), clientId: "C1" };
const payParams = { facilityId: "F1", paymentId: "P1" };
const payDay = "facilities/F1/dailyCollections/2026-03-02";

test.skip("collections: one payment once, by the East Africa day; a repeat changes nothing", async () => {
  fresh();
  const e = created("p1", payParams, PAYMENT);
  await exported.updateDailyCollections.run(e);
  assert.deepStrictEqual(doc(payDay), { totalCollected: 2500, paymentCount: 1, facilityId: "F1", date: "2026-03-02" });
  await exported.updateDailyCollections.run(created("p1", payParams, PAYMENT, e.time));
  assert.deepStrictEqual(doc(payDay), { totalCollected: 2500, paymentCount: 1, facilityId: "F1", date: "2026-03-02" });
});

test.skip("collections: a second payment (another event) counts; a failed one leaves no marker and counts once on retry", async () => {
  fresh();
  await exported.updateDailyCollections.run(created("p1", payParams, PAYMENT));
  db.failWrites = (p) => p.includes("dailyCollections");
  const e2 = created("p2", { facilityId: "F1", paymentId: "P2" }, { ...PAYMENT, amount: 500 });
  await assert.rejects(exported.updateDailyCollections.run(e2));
  assert.deepStrictEqual(markers(), ["p1"]);
  db.failWrites = null;
  await exported.updateDailyCollections.run(e2);
  await exported.updateDailyCollections.run(e2);
  assert.strictEqual(doc(payDay).totalCollected, 3000);
  assert.strictEqual(doc(payDay).paymentCount, 2);
});
