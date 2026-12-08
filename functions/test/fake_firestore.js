"use strict";

// A small in-memory stand-in for Firestore - just enough of its behaviour for
// the membership functions: documents, equality / array-contains queries,
// batches, create() that refuses to overwrite, FieldValue sentinels, and
// TRANSACTIONS WITH CONFLICT DETECTION (a transaction whose reads were
// changed by someone else before it commits is run again, as in production).
// That last part is what lets the tests prove an invite can't be redeemed twice
// by two people at the same moment.
//
// BE1b-3 added what the resumable deletes and the paged daily jobs need: a
// real limit(), orderBy() and startAfter(), sum() aggregations,
// listCollections(), recursiveDelete(), update() with "a.b" paths,
// FieldValue.delete(), batches that commit all or nothing, and switches that
// make reads or commits fail.

class FakeTimestamp {
  constructor(date) {
    this._date = date;
  }
  static fromDate(date) {
    return new FakeTimestamp(date);
  }
  toDate() {
    return this._date;
  }
  toMillis() {
    return this._date.getTime();
  }
}

const FieldValue = {
  serverTimestamp: () => ({ __sentinel: "serverTimestamp" }),
  arrayUnion: (...items) => ({ __sentinel: "arrayUnion", items }),
  // BE1b-2: the summary triggers add with increment().
  increment: (n) => ({ __sentinel: "increment", n }),
  // BE1b-3: the deletion jobs clear deletionState.
  delete: () => ({ __sentinel: "delete" }),
};

// BE1b-3: recordDailySnapshots totals debts with a sum() aggregation.
const AggregateField = {
  sum: (field) => ({ __aggregate: "sum", field }),
  count: () => ({ __aggregate: "count" }),
};

// Ordering by document id, as Firestore does when no orderBy is given.
const FieldPath = { documentId: () => "__name__" };

class HttpsError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    // BE1c-3: what the app reads to tell one refusal from another.
    if (details !== undefined) this.details = details;
  }
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function resolveOne(out, key, value, now, deep = false) {
  if (deep && isPlainMap(value)) {
    // BE1c-2a: set() deep-merges a nested map (and resolves the sentinels
    // inside it), as Firestore does; update() replaces it.
    out[key] = resolve(isPlainMap(out[key]) ? out[key] : {}, value, now, false, true);
  } else if (value && value.__sentinel === "delete") {
    delete out[key];
  } else if (value && value.__sentinel === "serverTimestamp") {
    out[key] = new FakeTimestamp(now());
  } else if (value && value.__sentinel === "arrayUnion") {
    const list = Array.isArray(out[key]) ? [...out[key]] : [];
    for (const item of value.items) if (!list.some((x) => same(x, item))) list.push(item);
    out[key] = list;
  } else if (value && value.__sentinel === "increment") {
    out[key] = (typeof out[key] === "number" ? out[key] : 0) + value.n;
  } else {
    out[key] = clone(value);
  }
}

// [dotted]: update() reads "a.b.c" as a path into nested maps (BE1b-3: the
// deletion jobs count per collection that way); set() takes it as it is.
function resolve(existing, patch, now, dotted = false, deep = false) {
  const out = clone(existing || {});
  for (const [key, value] of Object.entries(patch)) {
    if (dotted && key.includes(".")) {
      const parts = key.split(".");
      let node = out;
      for (const part of parts.slice(0, -1)) {
        if (!node[part] || typeof node[part] !== "object" || node[part] instanceof FakeTimestamp) node[part] = {};
        node = node[part];
      }
      resolveOne(node, parts[parts.length - 1], value, now);
    } else {
      resolveOne(out, key, value, now, deep);
    }
  }
  return out;
}

function isPlainMap(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof FakeTimestamp) && !v.__sentinel;
}

class FakeDb {
  constructor() {
    this.docs = new Map(); // "collection/id" -> { data, version }
    this.nextId = 1;
    this.clock = () => new Date();
    this.failWrites = null; // (path) => boolean
    this.failReads = null; // (collection path) => boolean
    this.failCommit = null; // (number of writes) => throws to refuse a batch
  }

  seed(collection, id, data) {
    this.docs.set(`${collection}/${id}`, { data: clone(data), version: 1 });
  }

  read(collection, id) {
    const entry = this.docs.get(`${collection}/${id}`);
    return entry ? entry.data : undefined;
  }

  // Direct children only: "facilities" must not list the documents inside
  // "facilities/F1/notifications".
  all(collection) {
    const prefix = `${collection}/`;
    return [...this.docs.keys()]
      .filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).includes("/"))
      .map((k) => k.slice(prefix.length));
  }

  collection(name) {
    return new FakeCollection(this, name);
  }

  // BE1b-3: what the Admin SDK's recursiveDelete does - the document or
  // collection at [ref] and everything below it.
  async recursiveDelete(ref) {
    const path = ref.path;
    for (const k of [...this.docs.keys()]) if (k === path || k.startsWith(`${path}/`)) this.docs.delete(k);
  }

  // All or nothing, like a real commit (BE1b-3: a failed chunk of a wipe
  // must neither delete part of it nor count it).
  batch() {
    const ops = [];
    return {
      set: (ref, data, opts) => ops.push(() => ref._setSync(data, opts)),
      create: (ref, data) => ops.push(() => ref._createSync(data)),
      update: (ref, patch) => ops.push(() => ref._updateSync(patch)),
      delete: (ref) => ops.push(() => ref._deleteSync()),
      commit: async () => {
        if (this.failCommit) this.failCommit(ops.length);
        const backup = new Map(this.docs);
        try {
          for (const op of ops) op();
        } catch (error) {
          this.docs = backup;
          throw error;
        }
      },
    };
  }

  // Optimistic concurrency, like the real thing: remember the version of every
  // document read; at commit, if any has changed, throw the work away and run
  // the function again.
  async runTransaction(fn) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const reads = new Map();
      const writes = [];
      const tx = {
        get: async (ref) => {
          const snap = await ref.get();
          reads.set(ref.path, this.docs.has(ref.path) ? this.docs.get(ref.path).version : 0);
          return snap;
        },
        set: (ref, data, opts) => writes.push(() => ref._setSync(data, opts)),
        create: (ref, data) => writes.push(() => ref._createSync(data)),
        update: (ref, patch) => writes.push(() => ref._updateSync(patch)),
        delete: (ref) => writes.push(() => ref._deleteSync()),
      };
      const result = await fn(tx);
      const stale = [...reads].some(([path, v]) => (this.docs.has(path) ? this.docs.get(path).version : 0) !== v);
      if (stale) continue;
      // The check above and ALL the writes below happen in one go, with
      // nothing able to run in between - a real commit is atomic. (An earlier
      // version awaited between writes, which let a second transaction slip in
      // after the first had written some of its changes but not all.)
      // And all or nothing (BE1b-2): if one write fails (create() on a
      // document that exists, a write refused by failWrites), none of them
      // stays, as in a real commit. The writes are synchronous, so the
      // restore below can't lose another caller's write.
      const backup = new Map(this.docs);
      try {
        for (const w of writes) w();
      } catch (error) {
        this.docs = backup;
        throw error;
      }
      return result;
    }
    throw new Error("transaction kept conflicting");
  }
}

class FakeCollection {
  constructor(db, name) {
    this.db = db;
    this.name = name;
    this.path = name;
    this.id = name.slice(name.lastIndexOf("/") + 1);
    this.filters = [];
    this.order = null; // { field, dir }
    this.max = null;
    this.after = null;
  }
  _copy(changes) {
    const q = new FakeCollection(this.db, this.name);
    Object.assign(q, { filters: this.filters, order: this.order, max: this.max, after: this.after }, changes);
    return q;
  }
  doc(id) {
    return new FakeDocRef(this.db, this.name, id || `auto${this.db.nextId++}`);
  }
  async add(data) {
    const ref = this.doc();
    await ref.set(data);
    return ref;
  }
  where(field, op, value) {
    return this._copy({ filters: [...this.filters, { field, op, value }] });
  }
  orderBy(field, dir = "asc") {
    return this._copy({ order: { field, dir } });
  }
  // BE1b-3: a real limit (it used to return every match), so the chunked
  // deletes and paged reads are tested as they run.
  limit(n) {
    return this._copy({ max: n });
  }
  // BE1c-2a: a projection. The fake keeps every field (the code under test
  // reads only the ones it asked for).
  select() {
    return this._copy({});
  }
  // A document snapshot: continue after it, in the query's order.
  startAfter(snapshot) {
    return this._copy({ after: snapshot });
  }
  count() {
    return {
      get: async () => {
        const { size } = await this._copy({ max: null }).get();
        return { data: () => ({ count: size }) };
      },
    };
  }
  aggregate(spec) {
    return {
      get: async () => {
        const { docs } = await this._copy({ max: null }).get();
        const out = {};
        for (const [key, a] of Object.entries(spec)) {
          if (a.__aggregate === "count") out[key] = docs.length;
          // sum() skips values that aren't numbers, as Firestore does.
          else out[key] = docs.reduce((t, d) => (typeof d.data()[a.field] === "number" ? t + d.data()[a.field] : t), 0);
        }
        return { data: () => out };
      },
    };
  }
  async get() {
    if (this.db.failReads && this.db.failReads(this.name)) throw new Error("fake: read refused");
    let ids = this.db.all(this.name).filter((id) => {
      const data = this.db.read(this.name, id);
      return this.filters.every(({ field, op, value }) => {
        const v = data[field];
        if (op === "==") return value === null ? v === null : v === value;
        if (op === "array-contains") return Array.isArray(v) && v.includes(value);
        if (op === "<") return v !== undefined && comparable(v) < comparable(value);
        // BE1c-2b: rebuildInsightsDays reads one day by a range.
        if (op === ">=") return v !== undefined && comparable(v) >= comparable(value);
        if (op === "<=") return v !== undefined && comparable(v) <= comparable(value);
        throw new Error(`fake: unsupported operator ${op}`);
      });
    });
    const field = this.order ? this.order.field : "__name__";
    const sign = this.order && this.order.dir === "desc" ? -1 : 1;
    const valueOf = (data, id) => (field === "__name__" ? id : comparable(data[field]));
    const cmpKeys = (a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0) * sign || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);
    const keyOf = (id) => [valueOf(this.db.read(this.name, id), id), id];
    // Like Firestore, ordering on a field leaves out documents without it.
    if (field !== "__name__") ids = ids.filter((id) => this.db.read(this.name, id)[field] !== undefined);
    ids.sort((a, b) => cmpKeys(keyOf(a), keyOf(b)));
    if (this.after) {
      const afterKey = [valueOf(this.after.data() || {}, this.after.id), this.after.id];
      ids = ids.filter((id) => cmpKeys(keyOf(id), afterKey) > 0);
    }
    if (this.max != null) ids = ids.slice(0, this.max);
    const docs = ids.map((id) => new FakeDocRef(this.db, this.name, id).snapshot());
    return { docs, empty: docs.length === 0, size: docs.length, forEach: (fn) => docs.forEach(fn) };
  }
}

class FakeDocRef {
  constructor(db, collection, id) {
    this.db = db;
    this.parent = collection;
    this.id = id;
    this.path = `${collection}/${id}`;
  }
  // A document's own subcollection, e.g. facilities/F1/notifications.
  collection(name) {
    return new FakeCollection(this.db, `${this.path}/${name}`);
  }
  // BE1b-3: the subcollections that hold any document at any depth, as
  // Firestore lists them (a collection exists while something is under it).
  async listCollections() {
    const prefix = `${this.path}/`;
    const names = new Set();
    for (const k of this.db.docs.keys()) if (k.startsWith(prefix)) names.add(k.slice(prefix.length).split("/")[0]);
    return [...names].sort().map((n) => this.collection(n));
  }
  snapshot() {
    const data = this.db.read(this.parent, this.id);
    const ref = this;
    return { id: this.id, ref, exists: data !== undefined, data: () => (data === undefined ? undefined : clone(data)) };
  }
  async get() {
    return this.snapshot();
  }
  _write(data) {
    // Lets a test make particular writes fail, to prove something that must
    // be best-effort really is.
    if (this.db.failWrites && this.db.failWrites(this.path)) throw new Error("fake: write refused");
    const prev = this.db.docs.get(this.path);
    this.db.docs.set(this.path, { data, version: (prev ? prev.version : 0) + 1 });
  }
  // The synchronous halves are what a transaction commits with (all or
  // nothing, see runTransaction); the async ones are the public API.
  _setSync(data, opts) {
    const prev = this.db.docs.get(this.path);
    const base = opts && opts.merge && prev ? prev.data : {};
    this._write(resolve(base, data, this.db.clock, false, true));
  }
  _createSync(data) {
    if (this.db.docs.has(this.path)) {
      throw Object.assign(new Error("ALREADY_EXISTS"), { code: 6 });
    }
    this._write(resolve({}, data, this.db.clock));
  }
  _updateSync(patch) {
    const prev = this.db.docs.get(this.path);
    if (!prev) throw Object.assign(new Error("NOT_FOUND"), { code: 5 });
    this._write(resolve(prev.data, patch, this.db.clock, true));
  }
  _deleteSync() {
    if (this.db.failWrites && this.db.failWrites(this.path)) throw new Error("fake: write refused");
    this.db.docs.delete(this.path);
  }
  async set(data, opts) {
    this._setSync(data, opts);
  }
  async create(data) {
    this._createSync(data);
  }
  async update(patch) {
    this._updateSync(patch);
  }
  async delete() {
    this._deleteSync();
  }
}

// Timestamps compare by their moment; anything else as itself.
function comparable(v) {
  return v instanceof FakeTimestamp ? v.toDate().getTime() : v;
}

// Deep copy that keeps FakeTimestamp instances usable (JSON would flatten them).
function clone(value) {
  if (value instanceof FakeTimestamp) return new FakeTimestamp(new Date(value._date.getTime()));
  if (Array.isArray(value)) return value.map(clone);
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = clone(v);
    return out;
  }
  return value;
}

module.exports = { FakeDb, FakeTimestamp, FieldValue, HttpsError, AggregateField, FieldPath };
