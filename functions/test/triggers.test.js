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
const { installTestClock } = require("./test_clock");
installTestClock();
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

test("no day key in index.js is built from the UTC date any more", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "index.js"), "utf8");
  assert.deepStrictEqual(src.match(/toISOString\(\)\s*\.slice\(0,\s*10\)/g), null);
});

// ---------------------------------------------------------------------------
// dailySummaries (sales).

const SALE = { totalAmount: 1000, totalPaid: 600, totalProfit: 300, realizedProfit: 180, unrealizedProfit: 120, timestamp: ts("2026-03-01T22:00:00.000Z") };
const salesParams = { facilityId: "F1", saleId: "S1" };
const saleDay = "facilities/F1/dailySummaries/2026-03-02"; // 01:00 EAT on the 2nd

test("sales: one delivery adds the sale once, filed by the East Africa day", async () => {
  fresh();
  await exported.updateDailySalesSummary.run(written("e1", salesParams, null, SALE));
  assert.deepStrictEqual(doc(saleDay), {
    totalAmount: 1000, totalPaid: 600, totalProfit: 300, totalRealizedProfit: 180, totalUnrealizedProfit: 120,
    saleCount: 1, facilityId: "F1", date: "2026-03-02",
  });
  assert.strictEqual(doc("facilities/F1/dailySummaries/2026-03-01"), undefined, "the UTC day must not be used");
  assert.deepStrictEqual(markers(), ["e1"]);
});

test("sales: the same event delivered twice gives the same totals", async () => {
  fresh();
  const e = written("e1", salesParams, null, SALE);
  await exported.updateDailySalesSummary.run(e);
  const once = doc(saleDay);
  assert.strictEqual(once.saleCount, 1);
  await exported.updateDailySalesSummary.run(written("e1", salesParams, null, SALE, e.time));
  assert.deepStrictEqual(doc(saleDay), once);
});

test("sales: a different event on the same sale counts normally (an update moves the figures)", async () => {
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

test("sales: a sale moved to another day leaves one, joins the other, in one go", async () => {
  fresh();
  await exported.updateDailySalesSummary.run(written("e1", salesParams, null, SALE));
  const moved = { ...SALE, timestamp: ts("2026-03-05T08:00:00.000Z") };
  await exported.updateDailySalesSummary.run(written("e2", salesParams, SALE, moved));
  assert.strictEqual(doc(saleDay).saleCount, 0);
  assert.strictEqual(doc(saleDay).totalAmount, 0);
  assert.strictEqual(doc("facilities/F1/dailySummaries/2026-03-05").saleCount, 1);
});

test("sales: a failed handler leaves no marker and no half change; the retry counts once", async () => {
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

test("sales: an archived sale (copy in archived_sales) is not reversed, twice or once", async () => {
  fresh();
  await exported.updateDailySalesSummary.run(written("e1", salesParams, null, SALE));
  db.seed("facilities/F1/archived_sales", "S1", SALE);
  await exported.updateDailySalesSummary.run(written("e2", salesParams, SALE, null));
  await exported.updateDailySalesSummary.run(written("e2", salesParams, SALE, null));
  assert.strictEqual(doc(saleDay).saleCount, 1);
});

test("sales: a real delete reverses once", async () => {
  fresh();
  db.seed("facilities", "F1", { name: "Kliniki" }); // a delete counts only in a facility that exists (BE1b-3)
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

test("collections: one payment once, by the East Africa day; a repeat changes nothing", async () => {
  fresh();
  const e = created("p1", payParams, PAYMENT);
  await exported.updateDailyCollections.run(e);
  assert.deepStrictEqual(doc(payDay), { totalCollected: 2500, paymentCount: 1, facilityId: "F1", date: "2026-03-02" });
  await exported.updateDailyCollections.run(created("p1", payParams, PAYMENT, e.time));
  assert.deepStrictEqual(doc(payDay), { totalCollected: 2500, paymentCount: 1, facilityId: "F1", date: "2026-03-02" });
});

test("collections: a second payment (another event) counts; a failed one leaves no marker and counts once on retry", async () => {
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

// ---------------------------------------------------------------------------
// dailyServiceSummaries.

const SERVICE = { totalAmount: 4000, totalServiceProfit: 1500, unrealizedServiceProfit: 500, serviceDate: ts("2026-03-01T23:00:00.000Z") };
const svcParams = { facilityId: "F1", serviceId: "V1" };
const svcDay = "facilities/F1/dailyServiceSummaries/2026-03-02";

test("services: once per event, by the East Africa day", async () => {
  fresh();
  const e = written("v1", svcParams, null, SERVICE);
  await exported.updateDailyServiceSummary.run(e);
  await exported.updateDailyServiceSummary.run(written("v1", svcParams, null, SERVICE, e.time));
  assert.deepStrictEqual(doc(svcDay), {
    totalAmount: 4000, totalServiceProfit: 1500, totalUnrealizedServiceProfit: 500, serviceCount: 1, facilityId: "F1", date: "2026-03-02",
  });
});

test("services: an update is a new event and counts; a failed one leaves no marker", async () => {
  fresh();
  await exported.updateDailyServiceSummary.run(written("v1", svcParams, null, SERVICE));
  const paid = { ...SERVICE, unrealizedServiceProfit: 0 };
  db.failWrites = (p) => p.includes("dailyServiceSummaries");
  await assert.rejects(exported.updateDailyServiceSummary.run(written("v2", svcParams, SERVICE, paid)));
  assert.deepStrictEqual(markers(), ["v1"]);
  db.failWrites = null;
  await exported.updateDailyServiceSummary.run(written("v2", svcParams, SERVICE, paid));
  await exported.updateDailyServiceSummary.run(written("v2", svcParams, SERVICE, paid));
  assert.strictEqual(doc(svcDay).totalUnrealizedServiceProfit, 0);
  assert.strictEqual(doc(svcDay).serviceCount, 1);
  assert.strictEqual(doc(svcDay).totalAmount, 4000);
});

test("services: archived is left alone, a real delete reverses once", async () => {
  fresh();
  db.seed("facilities", "F1", { name: "Kliniki" });
  await exported.updateDailyServiceSummary.run(written("v1", svcParams, null, SERVICE));
  db.seed("facilities/F1/archived_services", "V1", SERVICE);
  await exported.updateDailyServiceSummary.run(written("v2", svcParams, SERVICE, null));
  assert.strictEqual(doc(svcDay).serviceCount, 1);
  db.docs.delete("facilities/F1/archived_services/V1");
  await exported.updateDailyServiceSummary.run(written("v3", svcParams, SERVICE, null));
  await exported.updateDailyServiceSummary.run(written("v3", svcParams, SERVICE, null));
  assert.strictEqual(doc(svcDay).serviceCount, 0);
});

// ---------------------------------------------------------------------------
// dailyTransactionSummaries.

const EXPENSE = { type: "Expense", amount: 700, date: ts("2026-03-01T22:15:00.000Z") };
const txParams = { facilityId: "F1", transactionId: "T1" };
const txDay = "facilities/F1/dailyTransactionSummaries/2026-03-02";

test("transactions: once per event, by the East Africa day", async () => {
  fresh();
  const e = written("t1", txParams, null, EXPENSE);
  await exported.updateDailyTransactionSummary.run(e);
  await exported.updateDailyTransactionSummary.run(written("t1", txParams, null, EXPENSE, e.time));
  assert.deepStrictEqual(doc(txDay), { totalExpense: 700, facilityId: "F1", date: "2026-03-02" });
});

test("transactions: a type change moves the amount once; a failed one leaves no marker", async () => {
  fresh();
  await exported.updateDailyTransactionSummary.run(written("t1", txParams, null, EXPENSE));
  const income = { ...EXPENSE, type: "Other Income" };
  db.failWrites = (p) => p.includes("dailyTransactionSummaries");
  await assert.rejects(exported.updateDailyTransactionSummary.run(written("t2", txParams, EXPENSE, income)));
  assert.deepStrictEqual(markers(), ["t1"]);
  db.failWrites = null;
  await exported.updateDailyTransactionSummary.run(written("t2", txParams, EXPENSE, income));
  await exported.updateDailyTransactionSummary.run(written("t2", txParams, EXPENSE, income));
  assert.strictEqual(doc(txDay).totalExpense, 0);
  assert.strictEqual(doc(txDay).totalOtherIncome, 700);
});

test("transactions: a type that counts nowhere writes nothing, not even a marker", async () => {
  fresh();
  await exported.updateDailyTransactionSummary.run(written("t1", txParams, null, { ...EXPENSE, type: "Transfer" }));
  assert.strictEqual(doc(txDay), undefined);
  assert.deepStrictEqual(markers(), []);
});

// ---------------------------------------------------------------------------
// Retry, and the end condition that stops a poison event looping.

const SUMMARY_TRIGGERS = ["updateDailySalesSummary", "updateDailyCollections", "updateDailyServiceSummary", "updateDailyTransactionSummary"];
const NOTIFY_TRIGGERS = ["notifyOnPaymentReceived", "notifyOnServiceRecorded", "notifyOnNewClient", "notifyOnProductStatusChange"];

test("retry is on for the four summary and four notification triggers", () => {
  for (const name of [...SUMMARY_TRIGGERS, ...NOTIFY_TRIGGERS]) {
    assert.strictEqual(exported[name].__endpoint.eventTrigger.retry, true, `${name}: retry`);
  }
  // Pinned anyway in BACKEND_AUDIT section 6: the deploy tool already puts these here.
  assert.strictEqual(exported.syncFacilityDetailsOnWrite.__endpoint.eventTrigger.retry, false, "syncFacilityDetailsOnWrite is unchanged");
});

test("an event older than the retry limit is dropped, not handled (a poison event stops)", async () => {
  fresh();
  const old = new Date(Date.now() - 7 * 3600 * 1000).toISOString();
  await exported.updateDailySalesSummary.run(written("old", salesParams, null, SALE, old));
  await exported.notifyOnNewClient.run(created("oldc", { facilityId: "F1", clientId: "C9" }, { name: "Asha" }, old));
  assert.strictEqual(doc(saleDay), undefined);
  assert.deepStrictEqual(markers(), []);
  assert.deepStrictEqual(notifications(), []);
});

// ---------------------------------------------------------------------------
// Notifications: one per event.

const stripTime = (n) => {
  const { createdAt, ...rest } = n;
  assert.ok(createdAt, "createdAt is set");
  return rest;
};

test("payment notification: same content, one document for a repeated event", async () => {
  fresh();
  db.seed("facilities/F1/clients", "C1", { name: "Juma" });
  const e = created("evP", payParams, PAYMENT);
  await exported.notifyOnPaymentReceived.run(e);
  await exported.notifyOnPaymentReceived.run(created("evP", payParams, PAYMENT, e.time));
  const list = notifications();
  assert.strictEqual(list.length, 1);
  assert.deepStrictEqual(stripTime(list[0]), {
    id: "paymentReceived_evP", type: "paymentReceived", title: "Payment Received", message: "From Juma · Tsh 2,500",
    relatedEntityType: "payment", relatedEntityId: "P1",
  });
});

test("service notification: one per event", async () => {
  fresh();
  const s = { clientName: "Neema", name: "Vaccination" };
  await exported.notifyOnServiceRecorded.run(created("evS", svcParams, s));
  await exported.notifyOnServiceRecorded.run(created("evS", svcParams, s));
  const list = notifications();
  assert.strictEqual(list.length, 1);
  assert.deepStrictEqual(stripTime(list[0]), {
    id: "serviceRecorded_evS", type: "serviceRecorded", title: "Service Recorded", message: "Client: Neema · Vaccination",
    relatedEntityType: "service", relatedEntityId: "V1",
  });
});

test("new-client notification: one per event; a second client is a second notification", async () => {
  fresh();
  const c = { name: "Asha", phone: "0712" };
  await exported.notifyOnNewClient.run(created("evC", { facilityId: "F1", clientId: "C1" }, c));
  await exported.notifyOnNewClient.run(created("evC", { facilityId: "F1", clientId: "C1" }, c));
  await exported.notifyOnNewClient.run(created("evC2", { facilityId: "F1", clientId: "C2" }, { name: "Baraka" }));
  const list = notifications().sort((a, b) => a.id.localeCompare(b.id));
  assert.strictEqual(list.length, 2);
  assert.deepStrictEqual(stripTime(list[0]), {
    id: "newClient_evC", type: "newClient", title: "New Client Added", message: "Asha · 0712", relatedEntityType: "client", relatedEntityId: "C1",
  });
  assert.strictEqual(list[1].message, "Baraka");
});

test("product notifications: status and restock, each once for a repeated event", async () => {
  fresh();
  const before = { name: "Dewormer", stockQty: 20, sellableQty: 10 };
  const after = { name: "Dewormer", stockQty: 3, sellableQty: 1 }; // low stock, and the shelf needs 2 from the store
  const params = { facilityId: "F1", productId: "PR1" };
  const e = written("evR", params, before, after);
  await exported.notifyOnProductStatusChange.run(e);
  await exported.notifyOnProductStatusChange.run(written("evR", params, before, after, e.time));
  const list = notifications().sort((a, b) => a.id.localeCompare(b.id));
  assert.deepStrictEqual(list.map((n) => n.id), ["lowStock_evR", "restockShelf_evR"]);
  assert.deepStrictEqual(stripTime(list[0]), {
    id: "lowStock_evR", type: "lowStock", title: "Low Stock", message: "Dewormer - Shelf: 1 · Store: 3", relatedEntityType: "product", relatedEntityId: "PR1",
  });
  assert.deepStrictEqual(stripTime(list[1]), {
    id: "restockShelf_evR", type: "restockShelf", title: "Restock Shelf", message: "Dewormer - 1 on shelf · 3 in store", relatedEntityType: "product", relatedEntityId: "PR1",
  });
});

// ---------------------------------------------------------------------------
// Old markers go with the daily trash purge.

test("purgeOldTrash removes markers older than the keep period and keeps recent ones", async () => {
  fresh();
  db.seed("facilities", "F1", { name: "Kliniki" });
  const oldTime = new Date(Date.now() - 8 * 24 * 3600 * 1000);
  db.seed("facilities/F1/_processedEvents", "old", { processedAt: FakeTimestamp.fromDate(oldTime) });
  db.seed("facilities/F1/_processedEvents", "new", { processedAt: FakeTimestamp.fromDate(new Date()) });
  await exported.purgeOldTrash.run({});
  assert.deepStrictEqual(markers(), ["new"]);
});

// ---------------------------------------------------------------------------
// recordDailySnapshots keeps its meaning: the snapshot taken at 00:00 EAT is
// the balance at the END of the East Africa day that just ended, and is filed
// under that day (which is what the UTC date gave by luck, and what the app's
// "yesterday" reads expect).

test("recordDailySnapshots files the 00:00 EAT run under the day that just ended", async () => {
  fresh();
  db.seed("facilities", "F1", { name: "Kliniki" });
  await exported.recordDailySnapshots.run({ scheduleTime: "2026-03-01T21:00:00.000Z" });
  assert.ok(doc("facilities/F1/dailySnapshots/2026-03-01"), "filed under the day that ended");
  assert.ok(doc("facilities/F1/dailyStockSnapshots/2026-03-01"));
  assert.strictEqual(doc("facilities/F1/dailySnapshots/2026-03-02"), undefined);
});

test("recordDailySnapshots, run late (02:30 EAT), still files under the day that ended", async () => {
  fresh();
  db.seed("facilities", "F1", { name: "Kliniki" });
  await exported.recordDailySnapshots.run({ scheduleTime: "2026-03-01T23:30:00.000Z" });
  assert.ok(doc("facilities/F1/dailySnapshots/2026-03-01"));
});

// ---------------------------------------------------------------------------
// Whatever day it was filed under: proves the double count on its own, apart
// from the change of day.
const sumAll = (collection, field) =>
  db.all(`facilities/F1/${collection}`).reduce((t, id) => t + (db.read(`facilities/F1/${collection}`, id)[field] || 0), 0);

test("each summary: a repeated event is not counted twice (any day)", async () => {
  fresh();
  const cases = [
    ["updateDailySalesSummary", () => written("a", salesParams, null, SALE, "2026-03-02T05:00:00.000Z"), "dailySummaries", "saleCount"],
    ["updateDailyCollections", () => created("b", payParams, PAYMENT, "2026-03-02T05:00:00.000Z"), "dailyCollections", "paymentCount"],
    ["updateDailyServiceSummary", () => written("c", svcParams, null, SERVICE, "2026-03-02T05:00:00.000Z"), "dailyServiceSummaries", "serviceCount"],
    ["updateDailyTransactionSummary", () => written("d", txParams, null, EXPENSE, "2026-03-02T05:00:00.000Z"), "dailyTransactionSummaries", "totalExpense"],
  ];
  // The age limit is measured from the event's time; these run now.
  for (const [name, make, collection, field] of cases) {
    const e = make();
    e.time = now();
    await exported[name].run(e);
    const single = sumAll(collection, field);
    assert.ok(single > 0, `${name}: counted once`);
    await exported[name].run({ ...make(), time: e.time });
    assert.strictEqual(sumAll(collection, field), single, `${name}: counted again on a repeat`);
  }
});
