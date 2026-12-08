"use strict";

// ---------------------------------------------------------------------------
// FACILITY COUNTERS (BE1c-2a, PAGING_AUDIT "Facilities counts -> BE1"). The
// Facilities screen read every product of every facility to show four
// numbers, and the app held every client in memory to show a total. These
// two documents hold those numbers, so a screen reads one document instead:
//
//   facilities/{f}/counters/productStats  { total, sellable, lowStock, rebuiltAt }
//   facilities/{f}/counters/clientStats   { total, types: { <type>: n }, rebuiltAt }
//
// `counters` is already the server-written, member-readable collection of
// the receipt numbers (firestore.rules: the app can only touch a `value`
// field there), so no rule changes. Kept by the triggers in index.js, each
// change counted once (applyOncePerEvent's marker), in the same transaction
// as the marker.
//
// EXACT, NOT APPROXIMATE. The definitions below are the app's own, written
// out again (the Dart side is quoted next to each), and a test in
// functions/test/counters.test.js runs the same products and clients through
// both meanings.
//
// REBUILD. A counter with no rebuiltAt (never built, or wiped: a wipe deletes
// `counters`) is built by counting the collection inside the transaction,
// which includes the change that triggered it, and stamps rebuiltAt with the
// commit time. Any event at or before rebuiltAt is then already in the count
// and is skipped, so a change is never counted twice, whatever order the
// events arrive in. The same build runs for the owner's
// rebuildFacilityCounters callable.
// ---------------------------------------------------------------------------

const COUNTERS = "counters";
const PRODUCT_STATS = "productStats";
const CLIENT_STATS = "clientStats";

// Product.defaultLowStockThreshold (lib/models/product.dart).
const DEFAULT_LOW_STOCK_THRESHOLD = 5;
// kClientTypeOther (lib/constants/client_options.dart).
const CLIENT_TYPE_OTHER = "Other";

// Dart: (data['x'] as num?)?.toDouble() ?? 0.0
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

// What one product adds to productStats. Same as the Facilities screen's
// cards (facility_screen.dart, _fetchFacilityExtras before BE1c-2a):
//   sellable: sellableQty > 0
//   low:      stockQty <= min || sellableQty <= min, where
//             min = ((lowStockThreshold ?? minStockLevel) as num?)?.toInt() ?? 5
function productFacts(data) {
  if (!data) return { total: 0, sellable: 0, lowStock: 0 };
  const stockQty = num(data.stockQty);
  const sellableQty = num(data.sellableQty);
  const raw = data.lowStockThreshold ?? data.minStockLevel;
  const min = typeof raw === "number" && Number.isFinite(raw) ? Math.trunc(raw) : DEFAULT_LOW_STOCK_THRESHOLD;
  return {
    total: 1,
    sellable: sellableQty > 0 ? 1 : 0,
    lowStock: stockQty <= min || sellableQty <= min ? 1 : 0,
  };
}

// A client's types as the app reads them (Client.fromMap): the `types` list,
// else the legacy single `type`, else none; the Clients cards count none as
// Other (clients_screen.dart _metrics). A type listed twice counts twice, as
// there. An empty type can't be a map key in Firestore and is left out.
function clientTypes(data) {
  let types = [];
  if (data.types != null) {
    types = Array.isArray(data.types) ? data.types.filter((t) => typeof t === "string") : [];
  } else if (typeof data.type === "string" && data.type) {
    types = [data.type];
  }
  return types.length ? types : [CLIENT_TYPE_OTHER];
}

function clientFacts(data) {
  if (!data) return { total: 0, types: {} };
  const types = {};
  for (const t of clientTypes(data)) if (t) types[t] = (types[t] || 0) + 1;
  return { total: 1, types };
}

// after - before, only what changed. Null when nothing did.
function productDelta(before, after) {
  const b = productFacts(before);
  const a = productFacts(after);
  const out = {};
  for (const k of ["total", "sellable", "lowStock"]) if (a[k] !== b[k]) out[k] = a[k] - b[k];
  return Object.keys(out).length ? out : null;
}

function clientDelta(before, after) {
  const b = clientFacts(before);
  const a = clientFacts(after);
  const out = {};
  if (a.total !== b.total) out.total = a.total - b.total;
  const types = {};
  for (const t of new Set([...Object.keys(a.types), ...Object.keys(b.types)])) {
    const d = (a.types[t] || 0) - (b.types[t] || 0);
    if (d !== 0) types[t] = d;
  }
  if (Object.keys(types).length) out.types = types;
  return Object.keys(out).length ? out : null;
}

// The delta as increments, for set(merge): a nested map merges key by key,
// so a type name needs no escaping (update()'s "types.x" paths would).
function asIncrements(delta, increment) {
  const out = {};
  for (const [k, v] of Object.entries(delta)) {
    out[k] = typeof v === "number" ? increment(v) : asIncrements(v, increment);
  }
  return out;
}

// Whole counts from every document of the collection (the rebuild).
function productTotals(docs) {
  const out = { total: 0, sellable: 0, lowStock: 0 };
  for (const d of docs) {
    const f = productFacts(d.data());
    out.total += f.total;
    out.sellable += f.sellable;
    out.lowStock += f.lowStock;
  }
  return out;
}

function clientTotals(docs) {
  const out = { total: 0, types: {} };
  for (const d of docs) {
    const f = clientFacts(d.data());
    out.total += f.total;
    for (const [t, n] of Object.entries(f.types)) out.types[t] = (out.types[t] || 0) + n;
  }
  return out;
}

// The two counters: where each lives, which fields a rebuild reads, and how
// a change and a whole collection count.
const KINDS = {
  products: { statsId: PRODUCT_STATS, fields: ["stockQty", "sellableQty", "lowStockThreshold", "minStockLevel"], delta: productDelta, totals: productTotals },
  clients: { statsId: CLIENT_STATS, fields: ["types", "type"], delta: clientDelta, totals: clientTotals },
};

// ---------------------------------------------------------------- time

// Microseconds since the epoch, as a BigInt: Firestore commit times have
// microseconds, more than a JS Date holds. A Timestamp (seconds and
// nanoseconds; the test fake has only toMillis), or null.
function timestampMicros(t) {
  if (t && typeof t.seconds === "number" && typeof t.nanoseconds === "number") {
    return BigInt(t.seconds) * 1000000n + BigInt(Math.floor(t.nanoseconds / 1000));
  }
  if (t && typeof t.toMillis === "function") return BigInt(t.toMillis()) * 1000n;
  return null;
}

// An event's time ("2026-12-08T10:00:00.123456Z"), or null.
function isoMicros(iso) {
  const m = /^([^.]+?)(?:\.(\d+))?Z$/.exec(String(iso || ""));
  if (!m) return null;
  const ms = Date.parse(`${m[1]}Z`);
  if (!Number.isFinite(ms)) return null;
  return BigInt(ms) * 1000n + BigInt((m[2] || "").padEnd(6, "0").slice(0, 6));
}

// True when the rebuild at [rebuiltAt] already counted the change of
// [event] (a Firestore event's time is the commit time of its write). An
// unreadable time is not skipped.
function countedByRebuild(event, rebuiltAt) {
  const at = isoMicros(event && event.time);
  const built = timestampMicros(rebuiltAt);
  return at !== null && built !== null && at <= built;
}

// ---------------------------------------------------------------- the check

// BE1c-2b: the nightly check (recordDailySnapshots). The job already reads
// every product (in pages) and counts the clients (count()), so the real
// figures cost nothing more; the counters are three point reads: the product
// counter before and after the pages, the client counter once.
// Returns null when nothing disagrees, else { products?, clients? }, each
// { counter, counted }. Not compared (so never reported):
//   - a counter not built yet (no rebuiltAt), or one that could not be read;
//   - the product counter when it changed while the pages were read (a sale
//     at midnight): its figures and the pages' are from different moments.
// A change whose trigger has not run yet can still show as a mismatch for
// one night; the owner rebuilds when it is there two nights running.
const PRODUCT_FIELDS = ["total", "sellable", "lowStock"];
const builtData = (read) => (read && read.exists && read.data && read.data.rebuiltAt ? read.data : null);
const pick = (data, fields) => Object.fromEntries(fields.map((f) => [f, num(data[f])]));

function checkCounters({ productStatsBefore, productStatsAfter, productsCounted, clientStats, clientsCounted }) {
  const out = {};
  const before = builtData(productStatsBefore);
  const after = builtData(productStatsAfter);
  if (before && after) {
    const was = pick(before, PRODUCT_FIELDS);
    const is = pick(after, PRODUCT_FIELDS);
    const counted = pick(productsCounted, PRODUCT_FIELDS);
    if (JSON.stringify(was) === JSON.stringify(is) && JSON.stringify(is) !== JSON.stringify(counted)) {
      out.products = { counter: is, counted };
    }
  }
  const clients = builtData(clientStats);
  if (clients && num(clients.total) !== clientsCounted) {
    out.clients = { counter: { total: num(clients.total) }, counted: { total: clientsCounted } };
  }
  return Object.keys(out).length ? out : null;
}

module.exports = {
  checkCounters,
  COUNTERS,
  PRODUCT_STATS,
  CLIENT_STATS,
  KINDS,
  productFacts,
  clientFacts,
  productDelta,
  clientDelta,
  asIncrements,
  countedByRebuild,
  isoMicros,
  timestampMicros,
};
