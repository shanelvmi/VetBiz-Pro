"use strict";

// Loads the real index.js with firebase-admin replaced by the fakes, so the
// older callables written there (wipeFacilityData, deleteOwnFacility, ...) are
// tested as deployed, checks and all, with no emulator.
//
// index.js reads admin.firestore() and admin.auth() once, when it loads, so
// there is ONE fake database and ONE fake Auth for the whole file: reset()
// empties both before each test.

const Module = require("node:module");
const fs = require("node:fs");
const path = require("node:path");
const { FakeDb, FakeTimestamp, FieldValue, AggregateField, FieldPath } = require("./fake_firestore");

let loaded = null;

// BE1c-1: a separate copy of index.js with its source changed by [transform]
// (for example a constant flipped), compiled as index.js so its own requires
// resolve. Not cached: the usual copy above is untouched.
function compileIndex(transform) {
  const file = require.resolve("../index.js");
  const copy = new Module(file, module);
  copy.filename = file;
  copy.paths = Module._nodeModulePaths(path.dirname(file));
  copy._compile(transform(fs.readFileSync(file, "utf8")), file);
  return copy.exports;
}

function loadIndexWithFakes(FakeAuth, { transform } = {}) {
  if (loaded && !transform) return loaded;
  const db = new FakeDb();
  const auth = new FakeAuth();
  // What each call deleted, in order: "facilities/F1/sales", "facilities/F1".
  const recursivelyDeleted = [];
  // BE1b-3: it really deletes (FakeDb.recursiveDelete), and still records.
  const deleteBelow = db.recursiveDelete.bind(db);
  db.recursiveDelete = async (ref) => {
    recursivelyDeleted.push(ref.path || ref.name);
    await deleteBelow(ref);
  };

  // Storage: a set of file names. A missing file's delete fails with 404,
  // as the real one does; failStorage makes any Storage call fail.
  const storage = { files: new Set(), fail: false };
  const bucket = {
    file: (name) => ({
      delete: async () => {
        if (storage.fail) throw Object.assign(new Error("fake: storage down"), { code: 503 });
        if (!storage.files.has(name)) throw Object.assign(new Error("No such object"), { code: 404 });
        storage.files.delete(name);
      },
    }),
    deleteFiles: async ({ prefix }) => {
      if (storage.fail) throw Object.assign(new Error("fake: storage down"), { code: 503 });
      for (const f of [...storage.files]) if (f.startsWith(prefix)) storage.files.delete(f);
    },
  };

  const firestore = Object.assign(() => db, { FieldValue, Timestamp: FakeTimestamp, AggregateField, FieldPath });
  const fakeAdmin = {
    initializeApp() {},
    firestore,
    auth: () => auth,
    storage: () => ({ bucket: () => bucket }),
  };

  process.env.GCLOUD_PROJECT = process.env.GCLOUD_PROJECT || "demo-fake-admin-test";
  const originalLoad = Module._load;
  Module._load = function (request, ...rest) {
    if (request === "firebase-admin") return fakeAdmin;
    return originalLoad.call(this, request, ...rest);
  };
  let exported;
  try {
    exported = transform ? compileIndex(transform) : require("../index.js");
  } finally {
    Module._load = originalLoad;
  }

  const fakes = {
    exported,
    db,
    auth,
    recursivelyDeleted,
    storage,
    reset() {
      db.docs = new Map();
      db.failWrites = null;
      db.failReads = null;
      db.failCommit = null;
      db.clock = () => new Date();
      storage.files.clear();
      storage.fail = false;
      recursivelyDeleted.length = 0;
      Object.assign(auth, new FakeAuth());
    },
  };
  if (!transform) loaded = fakes;
  return fakes;
}

module.exports = { loadIndexWithFakes };
