"use strict";

// BE1b-4: platformRemoveUser and revokeAllSessions through index.js, as
// deployed (2nd gen, africa-south1), checks and all. Every check they had as
// 1st-gen callables is pinned here, in the order it runs, so the move to 2nd
// gen can't weaken or reorder one:
//   revokeAllSessions: signed in; revokes the CALLER's own tokens, nobody else's.
//   platformRemoveUser: signed in -> userId a string -> caller is a Platform
//   Admin -> target not a Platform Admin (BE1c-3: now before the no-profile
//   branch, finding 14) -> (profile gone: Auth cleanup only) -> target
//   deactivated. Then the profile, then the Auth account.

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { installTestClock } = require("./test_clock");
installTestClock();
const { loadIndexWithFakes } = require("./fake_admin");

// Records what was asked of Auth. A missing account's delete fails, as the
// real one does (auth/user-not-found); `fail` makes every call fail.
class FakeAuth {
  constructor() {
    this.revoked = [];
    this.deleted = [];
    this.accounts = new Set(["admin", "target", "other"]);
    this.fail = false;
  }
  async revokeRefreshTokens(uid) {
    if (this.fail) throw new Error("fake: auth down");
    this.revoked.push(uid);
  }
  async deleteUser(uid) {
    if (this.fail) throw new Error("fake: auth down");
    if (!this.accounts.has(uid)) throw Object.assign(new Error("no user"), { code: "auth/user-not-found" });
    this.accounts.delete(uid);
    this.deleted.push(uid);
  }
}

const index = loadIndexWithFakes(FakeAuth);
const { exported } = index;
const db = () => index.db;
const auth = () => index.auth;
const as = (uid) => (uid ? { auth: { uid, token: { email: `${uid}@example.com` } } } : {});
const call = (name, uid, data) => exported[name].run({ data, ...as(uid) });
const refused = (code) => (e) => e.code === code;

function seed({ targetStatus = "deactivated", targetIsPlatformAdmin = false } = {}) {
  index.reset();
  db().seed("platform_admins", "admin", { email: "admin@example.com" });
  db().seed("users", "admin", { role: "admin", status: "active" });
  db().seed("users", "other", { role: "admin", status: "active" });
  db().seed("users", "target", { role: "assistant", status: targetStatus });
  if (targetIsPlatformAdmin) db().seed("platform_admins", "target", { email: "target@example.com" });
}

describe("BE1b-4: revokeAllSessions", () => {
  test("refuses a caller who is not signed in", async () => {
    seed();
    await assert.rejects(call("revokeAllSessions", null, {}), refused("unauthenticated"));
    assert.deepEqual(auth().revoked, []);
  });

  test("revokes the caller's own sessions only, whatever the data names", async () => {
    seed();
    const r = await call("revokeAllSessions", "other", { userId: "target", uid: "target" });
    assert.deepEqual(r, { success: true });
    assert.deepEqual(auth().revoked, ["other"]);
  });

  test("an Auth failure answers internal with a fixed message", async () => {
    seed();
    auth().fail = true;
    const errors = console.error;
    console.error = () => {};
    try {
      await assert.rejects(call("revokeAllSessions", "other", {}), (e) => e.code === "internal" && e.message === "Could not revoke sessions.");
    } finally {
      console.error = errors;
    }
  });
});

describe("BE1b-4: platformRemoveUser", () => {
  test("refuses a caller who is not signed in", async () => {
    seed();
    await assert.rejects(call("platformRemoveUser", null, { userId: "target" }), refused("unauthenticated"));
    assert.ok(db().read("users", "target"));
  });

  test("userId is checked before who the caller is: missing or not a string", async () => {
    seed();
    for (const data of [{}, { userId: "" }, { userId: 42 }, null]) {
      await assert.rejects(call("platformRemoveUser", "other", data), refused("invalid-argument"), JSON.stringify(data));
    }
  });

  test("a caller who is not a Platform Admin is refused before anything about the target is read", async () => {
    // Even for a target that is itself a Platform Admin, or active, or has no
    // profile: the answer is permission-denied, and nothing is removed.
    for (const options of [{}, { targetStatus: "active" }, { targetIsPlatformAdmin: true }]) {
      seed(options);
      await assert.rejects(call("platformRemoveUser", "other", { userId: "target" }), refused("permission-denied"));
      assert.ok(db().read("users", "target"));
      assert.deepEqual(auth().deleted, []);
    }
    seed();
    await assert.rejects(call("platformRemoveUser", "other", { userId: "ghost" }), refused("permission-denied"));
    assert.deepEqual(auth().deleted, []);
  });

  test("a profile already gone: only the Auth account is cleaned up", async () => {
    seed();
    auth().accounts.add("ghost");
    assert.deepEqual(await call("platformRemoveUser", "admin", { userId: "ghost" }), { success: true });
    assert.deepEqual(auth().deleted, ["ghost"]);
    // Gone from Auth too: still success.
    assert.deepEqual(await call("platformRemoveUser", "admin", { userId: "ghost" }), { success: true });
  });

  // BE1c-3 (finding 14): with no profile, the target was deleted from Auth
  // before anyone asked whether it was a Platform Admin.
  test("no profile, but a Platform Admin: refused, the account untouched", async () => {
    seed();
    db().seed("platform_admins", "ghost", { email: "ghost@example.com" });
    auth().accounts.add("ghost");
    await assert.rejects(
      call("platformRemoveUser", "admin", { userId: "ghost" }),
      (e) => e.code === "failed-precondition" && e.message === "A Platform Admin's own account can't be removed this way."
    );
    assert.deepEqual(auth().deleted, []);
    assert.ok(auth().accounts.has("ghost"));
    assert.ok(db().read("platform_admins", "ghost"));
  });

  test("a Platform Admin with a profile: the same refusal, before the status is looked at", async () => {
    seed({ targetIsPlatformAdmin: true, targetStatus: "active" });
    await assert.rejects(
      call("platformRemoveUser", "admin", { userId: "target" }),
      (e) => e.code === "failed-precondition" && e.message === "A Platform Admin's own account can't be removed this way."
    );
  });

  // BE1c-3 (finding 18): the raw error text went back to the app.
  test("the profile can't be deleted: logged, a fixed internal message, the Auth account kept", async () => {
    seed();
    db().failWrites = (path) => path === "users/target";
    const logged = [];
    const errors = console.error;
    console.error = (...args) => logged.push(args.map(String).join(" "));
    try {
      await assert.rejects(
        call("platformRemoveUser", "admin", { userId: "target" }),
        (e) => e.code === "internal" && e.message === "Could not remove this user." && !/fake|refused/.test(e.message)
      );
    } finally {
      console.error = errors;
      db().failWrites = null;
    }
    assert.ok(logged.some((l) => l.includes("target") && l.includes("fake: write refused")), "the real error is logged");
    assert.ok(db().read("users", "target"));
    assert.deepEqual(auth().deleted, []);
  });

  test("a Platform Admin's account can't be removed, even deactivated", async () => {
    seed({ targetIsPlatformAdmin: true });
    await assert.rejects(call("platformRemoveUser", "admin", { userId: "target" }), refused("failed-precondition"));
    assert.ok(db().read("users", "target"));
    assert.deepEqual(auth().deleted, []);
  });

  test("an account that is not deactivated is refused", async () => {
    for (const targetStatus of ["active", "pending", undefined]) {
      seed({ targetStatus });
      if (targetStatus === undefined) db().seed("users", "target", { role: "assistant" });
      await assert.rejects(call("platformRemoveUser", "admin", { userId: "target" }), refused("failed-precondition"), String(targetStatus));
      assert.ok(db().read("users", "target"));
      assert.deepEqual(auth().deleted, []);
    }
  });

  test("a deactivated account: the profile and the Auth account are removed", async () => {
    seed();
    assert.deepEqual(await call("platformRemoveUser", "admin", { userId: "target" }), { success: true });
    assert.equal(db().read("users", "target"), undefined);
    assert.deepEqual(auth().deleted, ["target"]);
    assert.ok(db().read("users", "other"), "nobody else is touched");
  });

  test("an Auth failure after the profile is gone is logged, not reported", async () => {
    seed();
    auth().fail = true;
    const errors = console.error;
    console.error = () => {};
    try {
      assert.deepEqual(await call("platformRemoveUser", "admin", { userId: "target" }), { success: true });
    } finally {
      console.error = errors;
    }
    assert.equal(db().read("users", "target"), undefined);
  });
});
