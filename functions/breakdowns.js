"use strict";

// ---------------------------------------------------------------------------
// INSIGHTS BREAKDOWNS (BE1c-2b). Insights' Top products and Services by type
// used to read every sale and service of the last 30 days (about 10,000
// documents a month at 100,000 sales a year). The day summaries hold totals
// only, so each day now also has a breakdown by name:
//
//   facilities/{f}/dailySummaries/breakdown_{day}
//     { saleCount, products: { "k<name>": { r, q, n } }, other: { r, q, n }, capped, date, facilityId, rebuiltAt? }
//   facilities/{f}/dailyServiceSummaries/breakdown_{day}
//     { serviceCount, serviceTypes: { "k<name>": { c, r } }, other: { c, r }, capped, date, facilityId, rebuiltAt? }
//
// r revenue, q quantity, n sale items, c services. The day is the East
// Africa day (dayKeyEAT), as for the day summaries.
//
// WHY A SIBLING DOCUMENT, NOT NEW FIELDS ON THE DAY SUMMARY. The dashboard
// listens to the day summaries; a breakdown inside them would be sent again
// to every open dashboard on every sale. Same collection, so the existing
// read rule ({summaryId}) covers it and no rule changes. Every reader of the
// day summaries asks for ids between two "YYYY-MM-DD" keys, and "breakdown_"
// sorts after every digit, so none of them sees these documents.
//
// THE SAME NAMES AS INSIGHTS. A sale item is grouped by its stored name, 'Unknown'
// when it has none, and earns quantity x unitPrice - discount
// (insights_screen.dart); a service by its stored name, 'Other' when it has
// none or an empty one, earning totalAmount (serviceBreakdownOf). A key is the
// name with "k" in front: Firestore refuses an empty field name and one like
// "__x__", and a product can be called either.
//
// CAPPED. At most MAX_ENTRIES names a day, each key at most MAX_KEY_BYTES:
// about 1000 x (301 + 40) bytes = 341 KB at worst, under 500 KB, far under
// the 1 MiB limit, at any number of products. A name past the cap goes into
// `other` and the day is marked `capped` for good (until a rebuild): the app
// then reads that one day raw, so what Insights shows never depends on it.
//
// COUNTED ONCE. Written in the same transaction (and under the same marker)
// as the day summary, from the document read in that transaction, so an
// edit, delete or restore subtracts and adds exactly once. A day rebuilt by
// rebuildInsightsDays skips the events at or before its rebuiltAt (the
// counters' rule, counters.countedByRebuild).
//
// OLD DAYS. A day summarised before this existed has no breakdown, or one
// holding only the later changes. Its saleCount (serviceCount) then differs
// from the day summary's, and the app reads that day raw: the numbers stay
// those of the raw reading, and the rebuild makes the day cheap.
// ---------------------------------------------------------------------------

const { countedByRebuild } = require("./counters");

const PREFIX = "breakdown_";
const MAX_ENTRIES = 1000;
const MAX_KEY_BYTES = 300;
// ProductMovement.unknownName and ServiceSlice.otherKey in the app.
const UNKNOWN_PRODUCT = "Unknown";
const OTHER_SERVICE = "Other";

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const entryKey = (name) => `k${name}`;

// What one record adds, by name: { name: { r, q, n } } or { name: { c, r } }.
function saleFacts(sale) {
  const out = {};
  const items = sale && Array.isArray(sale.items) ? sale.items : [];
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const name = typeof item.name === "string" ? item.name : UNKNOWN_PRODUCT;
    const q = num(item.quantity);
    const e = out[name] || (out[name] = { r: 0, q: 0, n: 0 });
    e.r += q * num(item.unitPrice) - num(item.discount);
    e.q += q;
    e.n += 1;
  }
  return out;
}

function serviceFacts(service) {
  if (!service) return {};
  const name = typeof service.name === "string" && service.name ? service.name : OTHER_SERVICE;
  return { [name]: { c: 1, r: num(service.totalAmount) } };
}

// The two kinds: where they live, what counts, and how a record is read.
const KINDS = {
  sales: {
    summaries: "dailySummaries",
    live: "sales",
    archive: "archived_sales",
    dateField: "timestamp",
    count: "saleCount",
    map: "products",
    fields: ["r", "q", "n"],
    facts: saleFacts,
  },
  services: {
    summaries: "dailyServiceSummaries",
    live: "services",
    archive: "archived_services",
    dateField: "serviceDate",
    count: "serviceCount",
    map: "serviceTypes",
    fields: ["c", "r"],
    facts: serviceFacts,
  },
};

const zeros = (spec) => Object.fromEntries(spec.fields.map((f) => [f, 0]));

// A copy of [current] (null: an empty day) to change. rebuiltAt is kept as
// it is (a Timestamp).
function startDoc(kind, current, day, facilityId) {
  const spec = KINDS[kind];
  const map = {};
  const old = current && current[spec.map] && typeof current[spec.map] === "object" ? current[spec.map] : {};
  for (const [k, v] of Object.entries(old)) map[k] = { ...zeros(spec), ...v };
  const doc = {
    [spec.count]: num(current && current[spec.count]),
    [spec.map]: map,
    other: { ...zeros(spec), ...((current && current.other) || {}) },
    capped: Boolean(current && current.capped),
    date: day,
    facilityId,
  };
  if (current && current.rebuiltAt) doc.rebuiltAt = current.rebuiltAt;
  return doc;
}

// Adds (sign 1) or takes away (sign -1) one record's facts. A name already
// there is changed in place; a new one gets an entry if it fits, else goes
// to `other` and caps the day. An entry left with no items or services is
// removed, so a day keeps only the names it really has.
function applyFacts(kind, doc, facts, sign) {
  const spec = KINDS[kind];
  const map = doc[spec.map];
  doc[spec.count] += sign;
  const presence = spec.fields.includes("n") ? "n" : "c";
  for (const [name, f] of Object.entries(facts)) {
    const key = entryKey(name);
    let target = map[key];
    if (!target) {
      if (Object.keys(map).length < MAX_ENTRIES && Buffer.byteLength(key, "utf8") <= MAX_KEY_BYTES + 1) {
        target = map[key] = zeros(spec);
      } else {
        target = doc.other;
        doc.capped = true;
      }
    }
    for (const field of spec.fields) target[field] += sign * f[field];
    if (target !== doc.other && target[presence] === 0) delete map[key];
  }
  return doc;
}

const sameFacts = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// The breakdown documents one change of a record writes, as { day: doc }:
// empty when the change moves nothing a breakdown holds (a payment on a
// sale). [current] holds each day's document as read in the transaction
// (null when there is none); [eventTime] skips a day rebuilt after it.
function planChange(kind, { before, after, beforeDay, afterDay, current, event, facilityId }) {
  const spec = KINDS[kind];
  const was = before && beforeDay ? spec.facts(before) : null;
  const now = after && afterDay ? spec.facts(after) : null;
  if (was && now && beforeDay === afterDay && sameFacts(was, now)) return {};
  const docs = {};
  const docFor = (day) => {
    if (!docs[day]) docs[day] = startDoc(kind, current[day] || null, day, facilityId);
    return docs[day];
  };
  const rebuiltAfter = (day) => current[day] && current[day].rebuiltAt && countedByRebuild(event, current[day].rebuiltAt);
  if (was && !rebuiltAfter(beforeDay)) applyFacts(kind, docFor(beforeDay), was, -1);
  if (now && !rebuiltAfter(afterDay)) applyFacts(kind, docFor(afterDay), now, 1);
  return docs;
}

// A whole day from its records (the rebuild).
function wholeDay(kind, records, day, facilityId) {
  const doc = startDoc(kind, null, day, facilityId);
  for (const r of records) applyFacts(kind, doc, KINDS[kind].facts(r), 1);
  return doc;
}

// The day's breakdown document id.
const docId = (day) => `${PREFIX}${day}`;

// "YYYY-MM-DD" -> [first, after-last] milliseconds of that East Africa day.
const EAT_OFFSET_MS = 3 * 60 * 60 * 1000;
function dayBoundsEAT(day) {
  const start = Date.parse(`${day}T00:00:00.000Z`) - EAT_OFFSET_MS;
  return [start, start + 24 * 60 * 60 * 1000];
}

// The days from [from] to [to] (inclusive, "YYYY-MM-DD"), or null when either
// is not a real day, they are reversed, or there are more than [max].
function dayRange(from, to, max) {
  const valid = (d) => {
    if (typeof d !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
    const t = Date.parse(`${d}T00:00:00Z`);
    return Number.isFinite(t) && new Date(t).toISOString().startsWith(d);
  };
  if (!valid(from) || !valid(to) || from > to) return null;
  const days = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); ; t += 24 * 60 * 60 * 1000) {
    const d = new Date(t).toISOString().slice(0, 10);
    if (d > to) break;
    days.push(d);
    if (days.length > max) return null;
  }
  return days;
}

module.exports = {
  PREFIX,
  MAX_ENTRIES,
  MAX_KEY_BYTES,
  KINDS,
  saleFacts,
  serviceFacts,
  applyFacts,
  planChange,
  wholeDay,
  docId,
  dayBoundsEAT,
  dayRange,
  entryKey,
};
