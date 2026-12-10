"use strict";

// BE1c-3: one free trial per person (BACKEND_AUDIT finding 7, second half).
//   - one trial per normalised email and per normalised phone number, kept
//     only as HMACs in trialKeys (server-only), written in the SAME
//     transaction as the facilities;
//   - a facility added later gets the owner's one trial end (ownerTrials);
//   - the console's manageTrialKeys (Platform Admin only).
// Run:  cd functions && npm test

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { installTestClock } = require("./test_clock");
installTestClock();
const fs = require("node:fs");
const path = require("node:path");
const { FakeDb, FakeTimestamp, FieldValue, HttpsError } = require("./fake_firestore");
const membership = require("../membership");
const trialKeys = require("../trial_keys");

const NOW = new Date("2026-10-05T10:00:00Z");
const SECRET = "test-secret";
const DAY = 24 * 60 * 60 * 1000;

class FakeAuth {
  async updateUser() {}
  async revokeRefreshTokens() {}
}

function setup({ secret = SECRET, clock } = {}) {
  const db = new FakeDb();
  const time = clock || { t: NOW.getTime() };
  db.clock = () => new Date(time.t);
  let n = 0;
  const deps = { db, FieldValue, Timestamp: FakeTimestamp, HttpsError, trialSecret: () => secret };
  const fns = membership.create({ ...deps, auth: new FakeAuth(), randomInt: (k) => (n++ * 7 + 3) % k, now: () => new Date(time.t) });
  const console_ = trialKeys.createConsole(deps);
  return { db, fns, console: console_, time };
}

const as = (uid, email) => ({ auth: { uid, token: { email: email || `${uid}@example.com` } }, ipHash: "a".repeat(64) });
const owner = (extra = {}) => ({ fullName: "Dr. Asha Mwita", phone: "0712 345 678", facilities: [{ name: "Ukuli", type: "Agrovet" }], ...extra });
const docsOf = (db, collection) =>
  [...db.docs.keys()].filter((k) => k.startsWith(`${collection}/`) && k.split("/").length === 2).map((k) => ({ id: k.split("/")[1], ...db.docs.get(k).data }));
const trialEnd = (db, uid) => db.read("facilities", db.read("users", uid).facilityIds[0]).trialExpiresAt.toDate().toISOString();

// Runs [fn] with console.log/warn/error captured.
async function quietly(fn) {
  const logged = [];
  const saved = [console.log, console.warn, console.error];
  console.log = console.warn = console.error = (...a) => logged.push(a.map(String).join(" "));
  try {
    return { result: await fn(), logged };
  } catch (error) {
    return { error, logged };
  } finally {
    [console.log, console.warn, console.error] = saved;
  }
}

const trialUsed = (r) => {
  assert.ok(r.error, "refused");
  assert.equal(r.error.code, "failed-precondition");
  assert.equal(r.error.message, trialKeys.TRIAL_USED_MESSAGE);
};

describe("normalising", () => {
  test("email: lower case; Gmail drops dots and a +tag, googlemail is gmail", () => {
    const n = trialKeys.normalizeEmail;
    assert.equal(n("  Asha.Mwita@Example.COM "), "asha.mwita@example.com");
    assert.equal(n("a.sha+vet@gmail.com"), "asha@gmail.com");
    assert.equal(n("ASHA@googlemail.com"), "asha@gmail.com");
    assert.equal(n("asha+x@yahoo.com"), "asha+x@yahoo.com", "only Gmail's rules are Gmail's");
    for (const bad of ["", "asha", "@x.com", "asha@", "+tag@gmail.com", null, 42]) assert.equal(n(bad), null, String(bad));
  });

  test("phone: the same key as the app's phoneKey, case by case (test/fixtures/phone_key_cases.json)", () => {
    const file = path.join(__dirname, "..", "..", "test", "fixtures", "phone_key_cases.json");
    const { cases } = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.ok(cases.length >= 10);
    for (const c of cases) assert.equal(trialKeys.phoneKey(c.phone), c.key, c.phone);
  });

  test("a key is an HMAC with the secret: another secret, another key; the value is not in it", () => {
    const a = trialKeys.trialKeyId("s1", "email", "asha@gmail.com");
    assert.match(a, /^[0-9a-f]{64}$/);
    assert.notEqual(a, trialKeys.trialKeyId("s2", "email", "asha@gmail.com"));
    assert.notEqual(a, trialKeys.trialKeyId("s1", "phone", "asha@gmail.com"), "kinds never collide");
  });
});

describe("registerOwner: one trial per email and per phone", () => {
  test("a registration stores two keys and the owner's trial end, and no email or phone in them", async () => {
    const { db, fns } = setup();
    await quietly(() => fns.registerOwner(owner(), as("o1", "asha@gmail.com")));
    const keys = docsOf(db, "trialKeys");
    assert.deepEqual(keys.map((k) => k.kind).sort(), ["email", "phone"]);
    for (const k of keys) {
      assert.equal(k.uid, "o1");
      assert.match(k.id, /^[0-9a-f]{64}$/);
      const text = JSON.stringify(k);
      for (const value of ["asha", "gmail", "712", "345"]) assert.ok(!text.includes(value), `${value} in ${text}`);
    }
    const ownerTrial = db.read("ownerTrials", "o1");
    assert.equal(ownerTrial.trialEndsAt.toDate().toISOString(), trialEnd(db, "o1"));
  });

  test("the same email on another account is refused: nothing created, the attempt listed without values", async () => {
    const { db, fns } = setup();
    await quietly(() => fns.registerOwner(owner(), as("o1", "asha@gmail.com")));
    // Deleted and registered again: a new uid, a Gmail spelling of the same box.
    const r = await quietly(() => fns.registerOwner(owner({ phone: "0755 000 111" }), as("o2", "A.Sha+again@googlemail.com")));
    trialUsed(r);
    assert.deepEqual(r.error.details, { reason: "trialUsed" });
    assert.equal(db.read("users", "o2"), undefined);
    assert.equal(docsOf(db, "facilities").length, 1);
    assert.equal(db.read("ownerTrials", "o2"), undefined);
    const attempts = docsOf(db, "trialAttempts");
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].email, true);
    assert.equal(attempts[0].phone, false);
    assert.deepEqual(Object.keys(attempts[0]).sort(), ["at", "email", "id", "phone"]);
  });

  test("the same phone, typed another way, with a new email is refused", async () => {
    const { db, fns } = setup();
    await quietly(() => fns.registerOwner(owner(), as("o1")));
    trialUsed(await quietly(() => fns.registerOwner(owner({ phone: "+255 712 345 678" }), as("o2"))));
    assert.equal(docsOf(db, "trialAttempts")[0].phone, true);
    assert.equal(docsOf(db, "users").length, 1);
  });

  test("a registration that fails uses nothing up, and the retry works", async () => {
    const { db, fns } = setup();
    // The commit itself fails (the facility write is refused): all or nothing.
    db.failWrites = (p) => p.startsWith("facilities/");
    const failed = await quietly(() => fns.registerOwner(owner(), as("o1")));
    assert.ok(failed.error);
    db.failWrites = null;
    assert.equal(docsOf(db, "trialKeys").length, 0);
    assert.equal(db.read("ownerTrials", "o1"), undefined);
    // The app removes the bare account and the person tries again: a new uid.
    const retry = await quietly(() => fns.registerOwner(owner(), as("o1b")));
    assert.ok(retry.result, String(retry.error));
    assert.ok(db.read("users", "o1b"));
  });

  test("the same uid again (profile removed, sign-in kept): allowed, with its first trial end", async () => {
    const clock = { t: NOW.getTime() };
    const { db, fns } = setup({ clock });
    await quietly(() => fns.registerOwner(owner(), as("o1")));
    const first = trialEnd(db, "o1");
    db.docs.delete("users/o1");
    clock.t += 40 * DAY;
    const again = await quietly(() => fns.registerOwner(owner(), as("o1")));
    assert.ok(again.result, String(again.error));
    assert.equal(db.read("facilities", again.result.facilities[0].facilityId).trialExpiresAt.toDate().toISOString(), first);
  });

  test("without the secret: refused as internal, nothing written", async () => {
    const { db, fns } = setup({ secret: "" });
    const r = await quietly(() => fns.registerOwner(owner(), as("o1")));
    assert.equal(r.error.code, "internal");
    assert.equal(docsOf(db, "users").length, 0);
    assert.equal(docsOf(db, "trialKeys").length, 0);
  });

  test("one log line a registration: the outcome and a keyed network tag, never the IP hash", async () => {
    const { fns } = setup();
    const ok = await quietly(() => fns.registerOwner(owner(), as("o1")));
    const refused = await quietly(() => fns.registerOwner(owner(), as("o2")));
    const lines = [...ok.logged, ...refused.logged].filter((l) => l.includes('"registerOwner"')).map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((l) => l.outcome), ["created", "trialUsed"]);
    for (const l of lines) {
      assert.match(l.ipTag, /^[0-9a-f]{12}$/);
      assert.ok(!JSON.stringify(l).includes("a".repeat(12)), "not the IP hash");
    }
    assert.deepEqual(lines[1].matched, ["phone"], "o2's own email, o1's phone");
  });
});

describe("addFacility: one trial per person", () => {
  async function registered(clock) {
    const w = setup({ clock });
    await quietly(() => w.fns.registerOwner(owner(), as("o1")));
    return w;
  }
  const added = (db, entry) => db.read("facilities", entry.facilityId).trialExpiresAt.toDate().toISOString();

  test("during the trial: the new facility gets the rest of it, not a fresh one", async () => {
    const clock = { t: NOW.getTime() };
    const { db, fns } = await registered(clock);
    clock.t += 5 * DAY;
    const entry = await fns.addFacility({ name: "Second", type: "Agrovet" }, as("o1"));
    assert.equal(added(db, entry), trialEnd(db, "o1"));
  });

  test("after the trial: the new facility's trial has already ended (it needs a subscription)", async () => {
    const clock = { t: NOW.getTime() };
    const { db, fns } = await registered(clock);
    clock.t += 30 * DAY;
    const entry = await fns.addFacility({ name: "Second", type: "Agrovet" }, as("o1"));
    assert.equal(added(db, entry), trialEnd(db, "o1"));
    assert.ok(Date.parse(added(db, entry)) < clock.t, "already past");
  });

  test("an owner from before BE1c-3 (no ownerTrials): the first added facility starts their one trial", async () => {
    const clock = { t: NOW.getTime() };
    const { db, fns } = setup({ clock });
    db.seed("users", "old", { role: "admin", status: "active", facilityIds: ["F0"], facilities: [{ facilityId: "F0", name: "Old" }] });
    const first = await fns.addFacility({ name: "A", type: "Agrovet" }, as("old"));
    clock.t += 2 * DAY;
    const second = await fns.addFacility({ name: "B", type: "Agrovet" }, as("old"));
    assert.equal(added(db, second), added(db, first));
    assert.equal(db.read("ownerTrials", "old").trialEndsAt.toDate().toISOString(), added(db, first));
  });

  test("refused for the facility limit: no ownerTrials written", async () => {
    const { db, fns } = setup();
    db.seed("platform_config", "settings", { maxFacilitiesPerAdmin: 1 });
    db.seed("users", "old", { role: "admin", status: "active", facilityIds: ["F0"], facilities: [] });
    await assert.rejects(fns.addFacility({ name: "A", type: "Agrovet" }, as("old")), (e) => e.code === "resource-exhausted");
    assert.equal(db.read("ownerTrials", "old"), undefined);
  });
});

describe("manageTrialKeys (the operator console)", () => {
  const pa = (data) => ({ data, auth: { uid: "pa" } });
  function world() {
    const w = setup();
    w.db.seed("platform_admins", "pa", {});
    w.db.seed("users", "someone", { role: "admin", status: "active" });
    return w;
  }

  test("refuses anyone but a Platform Admin, before reading anything else", async () => {
    const { db, console: c } = world();
    const reads = [];
    const realCollection = db.collection.bind(db);
    db.collection = (name) => {
      reads.push(name);
      return realCollection(name);
    };
    for (const action of ["attempts", "lookup", "grant", "clear"]) {
      await assert.rejects(c.manageTrialKeys({ data: { action, email: "a@b.co" } }), (e) => e.code === "unauthenticated");
      await assert.rejects(c.manageTrialKeys({ data: { action, email: "a@b.co" }, auth: { uid: "someone" } }), (e) => e.code === "permission-denied");
    }
    assert.deepEqual([...new Set(reads)], ["platform_admins"]);
  });

  test("lookup, grant (used once), clear", async () => {
    const { db, fns, console: c } = world();
    await quietly(() => fns.registerOwner(owner(), as("o1", "asha@gmail.com")));

    const found = await c.manageTrialKeys(pa({ action: "lookup", email: "ASHA@gmail.com", phone: "+255712345678" }));
    assert.equal(found.email.used, true);
    assert.equal(found.phone.used, true);
    assert.equal(found.email.exception, false);
    assert.ok(!JSON.stringify(found).includes("asha"));
    const unknown = await c.manageTrialKeys(pa({ action: "lookup", email: "nobody@example.com" }));
    assert.deepEqual(unknown, { email: { used: false, at: null, exception: false } });

    // An exception for the email AND the phone: one more trial, then used up.
    await c.manageTrialKeys(pa({ action: "grant", email: "asha@gmail.com" }));
    await c.manageTrialKeys(pa({ action: "grant", phone: "0712 345 678" }));
    assert.equal((await c.manageTrialKeys(pa({ action: "lookup", email: "asha@gmail.com" }))).email.exception, true);
    const second = await quietly(() => fns.registerOwner(owner(), as("o2", "asha@gmail.com")));
    assert.ok(second.result, String(second.error));
    const after = await c.manageTrialKeys(pa({ action: "lookup", email: "asha@gmail.com" }));
    assert.equal(after.email.exception, false, "used up");
    trialUsed(await quietly(() => fns.registerOwner(owner(), as("o3", "asha@gmail.com"))));

    // Clear: forgotten, so the next one is allowed.
    await c.manageTrialKeys(pa({ action: "clear", email: "asha@gmail.com" }));
    await c.manageTrialKeys(pa({ action: "clear", phone: "0712345678" }));
    assert.equal(docsOf(db, "trialKeys").length, 0);
    const fourth = await quietly(() => fns.registerOwner(owner(), as("o4", "asha@gmail.com")));
    assert.ok(fourth.result, String(fourth.error));
  });

  test("an exception on one key does not lift the other", async () => {
    const { fns, console: c } = world();
    await quietly(() => fns.registerOwner(owner(), as("o1")));
    await c.manageTrialKeys(pa({ action: "grant", email: "o1@example.com" }));
    const r = await quietly(() => fns.registerOwner(owner(), as("o2", "o1@example.com")));
    trialUsed(r);
    assert.equal((await c.manageTrialKeys(pa({ action: "lookup", email: "o1@example.com" }))).email.exception, true, "not used by a refusal");
  });

  test("attempts: newest first, at most 50, only which kind matched", async () => {
    const clock = { t: NOW.getTime() };
    const w = setup({ clock });
    w.db.seed("platform_admins", "pa", {});
    await quietly(() => w.fns.registerOwner(owner(), as("o1")));
    clock.t += 1000;
    await quietly(() => w.fns.registerOwner(owner({ phone: "0755 000 111" }), as("o2", "o1@example.com")));
    clock.t += 1000;
    await quietly(() => w.fns.registerOwner(owner(), as("o3")));
    const { attempts } = await w.console.manageTrialKeys(pa({ action: "attempts" }));
    assert.deepEqual(attempts.map((a) => [a.email, a.phone]), [[false, true], [true, false]]);
    for (const a of attempts) assert.deepEqual(Object.keys(a).sort(), ["at", "email", "phone"]);
    for (let i = 0; i < 60; i++) w.db.seed("trialAttempts", `x${i}`, { at: FakeTimestamp.fromDate(new Date(0)), email: true, phone: false });
    assert.equal((await w.console.manageTrialKeys(pa({ action: "attempts" }))).attempts.length, trialKeys.ATTEMPTS_SHOWN);
  });

  test("bad input is refused; grant and clear take one value; no secret: internal", async () => {
    const { console: c } = world();
    for (const data of [{ action: "nope" }, { action: "lookup" }, { action: "lookup", email: "not an email" }, { action: "lookup", phone: "12" },
      { action: "grant", email: "a@b.co", phone: "0712345678" }, { action: "clear" }]) {
      await assert.rejects(c.manageTrialKeys(pa(data)), (e) => e.code === "invalid-argument", JSON.stringify(data));
    }
    const noSecret = setup({ secret: "" });
    noSecret.db.seed("platform_admins", "pa", {});
    const r = await quietly(() => noSecret.console.manageTrialKeys(pa({ action: "lookup", email: "a@b.co" })));
    assert.equal(r.error.code, "internal");
  });
});
