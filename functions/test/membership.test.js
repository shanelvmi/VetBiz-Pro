"use strict";

// Unit tests for membership.js against a fake database (see fake_firestore.js).
// Run:  cd functions && npm test

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { installTestClock } = require("./test_clock");
installTestClock();
const { FakeDb, FakeTimestamp, FieldValue, HttpsError } = require("./fake_firestore");
const membership = require("../membership");

const NOW = new Date("2026-10-05T10:00:00Z");
const hoursFromNow = (h) => new Date(NOW.getTime() + h * 60 * 60 * 1000);

// Firebase Auth, recording what C2 does to each account: disabled[uid] is the
// last value set, revoked lists every revokeRefreshTokens call.
class FakeAuth {
  constructor() {
    this.disabled = {};
    this.revoked = [];
    this.missing = new Set();
  }
  async updateUser(uid, props) {
    if (this.missing.has(uid)) throw Object.assign(new Error("no user record"), { code: "auth/user-not-found" });
    this.disabled[uid] = props.disabled;
  }
  async revokeRefreshTokens(uid) {
    this.revoked.push(uid);
  }
}

// [sequence]: forces the random numbers, to provoke a code collision.
function setup(sequence) {
  const db = new FakeDb();
  const auth = new FakeAuth();
  db.clock = () => NOW;
  let counter = 0;
  let i = 0;
  const randomInt = sequence
    ? (n) => (i < sequence.length ? sequence[i++] % n : 2)
    : (n) => (counter++ * 7 + 3) % n;
  const fns = membership.create({
    db,
    auth,
    FieldValue,
    Timestamp: FakeTimestamp,
    HttpsError,
    randomInt,
    now: () => NOW,
    // BE1c-3: registerOwner hashes the email and phone with it.
    trialSecret: () => "test-secret",
  });
  return { db, fns, auth };
}

const as = (uid, email) => ({ auth: { uid, token: { email: email || `${uid}@example.com` } } });

// A profile's copy of a facility: no code since E4b (b3).
const entry = (id, name, type) => ({ facilityId: id, name, type });
const F1 = entry("F1", "Ukuli", "Agrovet");
const F2 = entry("F2", "Other Vet", "Vet Clinic");

// Two separate businesses: F1 (owner, a Co-admin, an Assistant) and F2 (its
// own owner), plus a Platform Admin.
function seedWorld(db) {
  db.seed("facilities", "F1", { name: "Ukuli", type: "Agrovet", code: "AAAA1111", createdBy: "owner" });
  db.seed("facilities", "F2", { name: "Other Vet", type: "Vet Clinic", code: "BBBB2222", createdBy: "outsider" });
  db.seed("users", "owner", { role: "admin", status: "active", facilityIds: ["F1"], facilities: [F1] });
  db.seed("users", "coadmin", {
    role: "admin",
    previousRole: "assistant",
    status: "active",
    facilityIds: ["F1"],
    facilities: [F1],
  });
  db.seed("users", "assistant", { role: "assistant", status: "active", facilityIds: ["F1"], facilities: [F1] });
  db.seed("users", "outsider", { role: "admin", status: "active", facilityIds: ["F2"], facilities: [F2] });
  db.seed("users", "pa", { role: "admin", status: "active", facilityIds: [], facilities: [] });
  db.seed("platform_admins", "pa", {});
}

function seedInvite(db, code, overrides = {}) {
  db.seed("inviteCodes", code, {
    facilityId: "F1",
    facilityName: "Ukuli",
    facilityType: "Agrovet",
    createdByUserId: "owner",
    expiresAt: new FakeTimestamp(hoursFromNow(24)),
    usedAt: null,
    usedByEmail: null,
    ...overrides,
  });
}

async function rejects(promise, code) {
  await assert.rejects(promise, (e) => {
    assert.equal(e.code, code, `expected "${code}" but got "${e.code}": ${e.message}`);
    return true;
  });
}

const validOwner = (extra = {}) => ({
  fullName: "Dr. Asha Mwita",
  phone: "0712 345 678",
  facilities: [{ name: "Ukuli", type: "Agrovet" }],
  ...extra,
});

// ======================================================================
describe("helpers", () => {
  const { normalizeInviteCode, trialExpiry, inviteProblem } = membership.helpers;

  test("an invite code is the same however it's typed", () => {
    assert.equal(normalizeInviteCode("jk7 2p4"), "JK72P4");
    assert.equal(normalizeInviteCode("JK7-2P4"), "JK72P4");
    assert.equal(normalizeInviteCode("jk72p4"), "JK72P4");
    assert.equal(normalizeInviteCode("JK72P"), null);
    assert.equal(normalizeInviteCode("JK72P44"), null);
    assert.equal(normalizeInviteCode(123456), null);
    assert.equal(normalizeInviteCode(undefined), null);
  });

  test("a trial ends at the end of the day, East Africa Time", () => {
    // 10:00 UTC = 13:00 EAT on 5 Oct; 14 days on is 19 Oct; its last second is 20:59:59 UTC.
    assert.equal(trialExpiry(NOW, 14).toISOString(), "2026-10-19T20:59:59.000Z");
    // 22:30 UTC is already 01:30 on 6 Oct in Tanzania - so the day counted from is the 6th.
    assert.equal(trialExpiry(new Date("2026-10-05T22:30:00Z"), 14).toISOString(), "2026-10-20T20:59:59.000Z");
  });

  test("invite problems", () => {
    const ok = { facilityId: "F1", usedAt: null, expiresAt: new FakeTimestamp(hoursFromNow(1)) };
    assert.equal(inviteProblem(ok, NOW), null);
    assert.equal(inviteProblem(undefined, NOW), "missing");
    assert.equal(inviteProblem({ ...ok, usedAt: new FakeTimestamp(NOW) }, NOW), "used");
    assert.equal(inviteProblem({ ...ok, expiresAt: new FakeTimestamp(hoursFromNow(-1)) }, NOW), "expired");
    assert.equal(inviteProblem({ ...ok, facilityId: "" }, NOW), "broken");
    assert.equal(inviteProblem({ ...ok, expiresAt: null }, NOW), "expired");
  });
});

// ======================================================================
describe("checkInviteCode (callable by anyone)", () => {
  test("a good code returns the facility's name and type - and NEVER its id", async () => {
    const { db, fns } = setup();
    seedInvite(db, "JK72P4");
    const result = await fns.checkInviteCode({ code: "jk7-2p4" }); // no sign-in
    assert.deepEqual(result, { valid: true, facilityName: "Ukuli", facilityType: "Agrovet" });
    assert.equal(JSON.stringify(result).includes("F1"), false);
  });

  test("unknown, used, expired and malformed codes all give the same plain answer", async () => {
    const { db, fns } = setup();
    seedInvite(db, "USED22", { usedAt: new FakeTimestamp(NOW) });
    seedInvite(db, "OLD222", { expiresAt: new FakeTimestamp(hoursFromNow(-2)) });
    for (const code of ["NOPE22", "USED22", "OLD222", "abc", "", undefined, 5]) {
      assert.deepEqual(await fns.checkInviteCode({ code }), { valid: false }, `code: ${code}`);
    }
    assert.deepEqual(await fns.checkInviteCode(undefined), { valid: false });
  });
});

// ======================================================================
describe("registerOwner", () => {
  test("creates the profile and the facility together", async () => {
    const { db, fns } = setup();
    const result = await fns.registerOwner(validOwner(), as("newowner", "asha@example.com"));

    assert.equal(result.facilities.length, 1);
    const f = result.facilities[0];
    assert.equal(f.name, "Ukuli");
    assert.equal(f.type, "Agrovet");
    // E4b (b3): the profile's copy has no code; the code is on the facility.
    assert.deepEqual(Object.keys(f).sort(), ["facilityId", "name", "type"]);

    const user = db.read("users", "newowner");
    assert.equal(user.role, "admin");
    assert.equal(user.status, "active");
    assert.equal(user.email, "asha@example.com");
    assert.equal(user.fullName, "Dr. Asha Mwita");
    assert.deepEqual(user.facilityIds, [f.facilityId]);
    assert.deepEqual(user.facilities, [f]);

    const facility = db.read("facilities", f.facilityId);
    assert.equal(facility.createdBy, "newowner");
    assert.match(facility.code, /^[A-Z0-9]{8}$/);
    // 14 days by default, to the end of that day in Tanzania.
    assert.equal(facility.trialExpiresAt.toDate().toISOString(), "2026-10-19T20:59:59.000Z");
  });

  test("the trial length and facility limit come from the platform settings", async () => {
    const { db, fns } = setup();
    db.seed("platform_config", "settings", { trialDays: 30, maxFacilitiesPerAdmin: 2 });
    const r = await fns.registerOwner(validOwner(), as("o1"));
    assert.equal(db.read("facilities", r.facilities[0].facilityId).trialExpiresAt.toDate().toISOString(), "2026-11-04T20:59:59.000Z");

    const three = validOwner({ facilities: [1, 2, 3].map((n) => ({ name: `F${n}`, type: "Agrovet" })) });
    await rejects(fns.registerOwner(three, as("o2")), "failed-precondition");
    assert.equal(db.read("users", "o2"), undefined);
  });

  test("whatever the app claims about role, status, facilities or trial is ignored", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    const result = await fns.registerOwner(
      validOwner({
        role: "platformAdmin",
        status: "active",
        facilityIds: ["F1"], // someone else's facility
        trialExpiresAt: "2099-01-01",
        createdBy: "owner",
        uid: "owner",
      }),
      as("attacker")
    );
    const user = db.read("users", "attacker");
    assert.equal(user.role, "admin");
    assert.equal(user.uid, "attacker");
    assert.equal(user.facilityIds.includes("F1"), false);
    assert.equal(user.facilityIds.length, 1);
    const facility = db.read("facilities", result.facilities[0].facilityId);
    assert.equal(facility.createdBy, "attacker");
    assert.equal(facility.trialExpiresAt.toDate().toISOString(), "2026-10-19T20:59:59.000Z");
  });

  test("a profile is created ONCE - calling again creates nothing more", async () => {
    const { db, fns } = setup();
    await fns.registerOwner(validOwner(), as("o1"));
    const before = db.all("facilities").length;
    await rejects(fns.registerOwner(validOwner(), as("o1")), "already-exists");
    assert.equal(db.all("facilities").length, before);
  });

  test("several facilities in one registration, up to the limit", async () => {
    const { db, fns } = setup();
    const r = await fns.registerOwner(
      validOwner({ facilities: [{ name: "A", type: "Agrovet" }, { name: "B", type: "Other" }] }),
      as("o1")
    );
    assert.equal(r.facilities.length, 2);
    assert.equal(db.read("users", "o1").facilityIds.length, 2);
    assert.notEqual(r.facilities[0].facilityId, r.facilities[1].facilityId);
  });

  test("must be signed in", async () => {
    const { fns } = setup();
    await rejects(fns.registerOwner(validOwner(), {}), "unauthenticated");
    await rejects(fns.registerOwner(validOwner(), undefined), "unauthenticated");
  });

  test("bad input is refused, and nothing is created", async () => {
    const { db, fns } = setup();
    const bad = [
      validOwner({ fullName: "A" }),
      validOwner({ fullName: "" }),
      validOwner({ phone: "123" }),
      validOwner({ phone: "07x2 abc 999" }),
      validOwner({ facilities: [] }),
      validOwner({ facilities: undefined }),
      validOwner({ facilities: [{ name: "", type: "Agrovet" }] }),
      validOwner({ facilities: [{ name: "Ukuli", type: "Pharmacy" }] }),
      validOwner({ facilities: [{ name: "Ukuli", type: "Agrovet" }, { name: "X", type: "Nope" }] }),
    ];
    for (const data of bad) await rejects(fns.registerOwner(data, as("o1")), "invalid-argument");
    assert.equal(db.all("users").length, 0);
    assert.equal(db.all("facilities").length, 0);
  });

  test("an avatar link is kept only if it's https", async () => {
    const { db, fns } = setup();
    await fns.registerOwner(validOwner({ avatarUrl: "https://firebasestorage.example/a.jpg" }), as("o1"));
    assert.equal(db.read("users", "o1").avatarUrl, "https://firebasestorage.example/a.jpg");
    // A second owner: their own phone (BE1c-3: one trial per phone number).
    await fns.registerOwner(validOwner({ avatarUrl: "javascript:alert(1)", phone: "0755 111 999" }), as("o2"));
    assert.equal(db.read("users", "o2").avatarUrl, "");
  });
});

// ======================================================================
describe("joinWithInvite", () => {
  const join = (extra = {}) => ({ code: "JK7-2P4", fullName: "Neema Joseph", phone: "0755 111 222", ...extra });

  test("creates a PENDING assistant in the invited facility and uses up the code", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    seedInvite(db, "JK72P4");
    const result = await fns.joinWithInvite(join(), as("newbie", "neema@example.com"));
    assert.deepEqual(result, { facilityName: "Ukuli", facilityType: "Agrovet" });

    const user = db.read("users", "newbie");
    assert.equal(user.role, "assistant");
    assert.equal(user.status, "pending");
    assert.deepEqual(user.facilityIds, ["F1"]);
    assert.deepEqual(user.facilities, [F1]);

    const invite = db.read("inviteCodes", "JK72P4");
    assert.notEqual(invite.usedAt, null);
    assert.equal(invite.usedByEmail, "neema@example.com");
    assert.equal(invite.usedByUid, "newbie");
  });

  test("the person can NOT choose their own role, status or facility", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    seedInvite(db, "JK72P4");
    await fns.joinWithInvite(
      join({ role: "admin", status: "active", facilityIds: ["F2"], facilities: [F2] }),
      as("newbie")
    );
    const user = db.read("users", "newbie");
    assert.equal(user.role, "assistant");
    assert.equal(user.status, "pending");
    assert.deepEqual(user.facilityIds, ["F1"]);
  });

  test("a code can be used ONCE", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    seedInvite(db, "JK72P4");
    await fns.joinWithInvite(join(), as("first"));
    await rejects(fns.joinWithInvite(join(), as("second")), "failed-precondition");
    assert.equal(db.read("users", "second"), undefined);
  });

  test("two people redeeming the same code at the same moment: exactly ONE gets in", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    seedInvite(db, "JK72P4");
    const results = await Promise.allSettled([
      fns.joinWithInvite(join({ fullName: "Anna Said" }), as("u1")),
      fns.joinWithInvite(join({ fullName: "Brian Ali" }), as("u2")),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(results.find((r) => r.status === "rejected").reason.code, "failed-precondition");
    assert.equal([db.read("users", "u1"), db.read("users", "u2")].filter(Boolean).length, 1);
  });

  test("unknown, expired and malformed codes are refused with one message", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    seedInvite(db, "OLD222", { expiresAt: new FakeTimestamp(hoursFromNow(-1)) });
    for (const code of ["NOPE22", "OLD222", "abc", "", undefined]) {
      await assert.rejects(fns.joinWithInvite(join({ code }), as("newbie")), (e) => {
        assert.equal(e.code, "failed-precondition");
        assert.equal(e.message, "Invalid, expired, or already-used invite code");
        return true;
      });
    }
    assert.equal(db.read("users", "newbie"), undefined);
  });

  test("an account that already has a profile can't use up a code", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    seedInvite(db, "JK72P4");
    await rejects(fns.joinWithInvite(join(), as("assistant")), "already-exists");
    assert.equal(db.read("inviteCodes", "JK72P4").usedAt, null);
  });

  test("a code for a facility that no longer exists is refused", async () => {
    const { db, fns } = setup();
    seedInvite(db, "JK72P4", { facilityId: "GONE" });
    await rejects(fns.joinWithInvite(join(), as("newbie")), "failed-precondition");
    assert.equal(db.read("users", "newbie"), undefined);
  });

  test("must be signed in; bad name or phone refused", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    seedInvite(db, "JK72P4");
    await rejects(fns.joinWithInvite(join(), {}), "unauthenticated");
    await rejects(fns.joinWithInvite(join({ fullName: "" }), as("newbie")), "invalid-argument");
    await rejects(fns.joinWithInvite(join({ phone: "12" }), as("newbie")), "invalid-argument");
    assert.equal(db.read("inviteCodes", "JK72P4").usedAt, null); // nothing consumed
  });
});

// ======================================================================
describe("addFacility", () => {
  test("an admin adds a facility: created, owned by them, added to BOTH of their lists", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    const e = await fns.addFacility({ name: "Ukuli Clinic", type: "Vet Clinic" }, as("owner"));
    const facility = db.read("facilities", e.facilityId);
    assert.equal(facility.createdBy, "owner");
    assert.equal(facility.trialExpiresAt.toDate().toISOString(), "2026-10-19T20:59:59.000Z");
    const user = db.read("users", "owner");
    assert.deepEqual(user.facilityIds, ["F1", e.facilityId]);
    assert.equal(user.facilities.length, 2);
    assert.deepEqual(user.facilities[1], e);
  });

  test("the facility limit is enforced", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    db.seed("platform_config", "settings", { maxFacilitiesPerAdmin: 2 });
    await fns.addFacility({ name: "Second", type: "Agrovet" }, as("owner")); // 1 -> 2
    await rejects(fns.addFacility({ name: "Third", type: "Agrovet" }, as("owner")), "resource-exhausted");
    assert.equal(db.read("users", "owner").facilityIds.length, 2);
  });

  test("two quick taps can't both slip under the limit", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    db.seed("platform_config", "settings", { maxFacilitiesPerAdmin: 2 });
    const results = await Promise.allSettled([
      fns.addFacility({ name: "A", type: "Agrovet" }, as("owner")),
      fns.addFacility({ name: "B", type: "Agrovet" }, as("owner")),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(db.read("users", "owner").facilityIds.length, 2);
  });

  test("a Co-admin can add one (their membership counts towards the limit)", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    const e = await fns.addFacility({ name: "Mine", type: "Other" }, as("coadmin"));
    assert.deepEqual(db.read("users", "coadmin").facilityIds, ["F1", e.facilityId]);
  });

  test("assistants, deactivated admins and strangers can't", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    db.seed("users", "gone", { role: "admin", status: "deactivated", facilityIds: ["F1"], facilities: [F1] });
    const call = (uid) => fns.addFacility({ name: "X", type: "Agrovet" }, as(uid));
    await rejects(call("assistant"), "permission-denied");
    await rejects(call("gone"), "permission-denied");
    await rejects(call("nobody"), "permission-denied");
    await rejects(fns.addFacility({ name: "X", type: "Agrovet" }, {}), "unauthenticated");
    assert.equal(db.all("facilities").length, 2);
  });

  test("bad input is refused", async () => {
    const { fns, db } = setup();
    seedWorld(db);
    await rejects(fns.addFacility({ name: "", type: "Agrovet" }, as("owner")), "invalid-argument");
    await rejects(fns.addFacility({ name: "X", type: "Pharmacy" }, as("owner")), "invalid-argument");
  });
});

// ======================================================================
describe("createInviteCode", () => {
  test("an admin creates a code for their own facility", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    const { code, expiresAt } = await fns.createInviteCode({ facilityId: "F1" }, as("owner"));
    assert.match(code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);
    assert.equal(expiresAt, hoursFromNow(48).toISOString());
    const invite = db.read("inviteCodes", code);
    assert.equal(invite.facilityId, "F1");
    assert.equal(invite.facilityName, "Ukuli");
    assert.equal(invite.facilityType, "Agrovet");
    assert.equal(invite.createdByUserId, "owner");
    assert.equal(invite.usedAt, null);
  });

  test("a new code replaces the earlier UNUSED one - but never touches a used one", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    seedInvite(db, "OLDONE", {});
    seedInvite(db, "USEDAL", { usedAt: new FakeTimestamp(NOW), usedByEmail: "x@y.z" });
    seedInvite(db, "OTHERF", { facilityId: "F2" });
    const { code } = await fns.createInviteCode({ facilityId: "F1" }, as("owner"));
    assert.equal(db.read("inviteCodes", "OLDONE"), undefined, "the earlier unused code is revoked");
    assert.notEqual(db.read("inviteCodes", "USEDAL"), undefined, "a used code is kept (it's the record)");
    assert.notEqual(db.read("inviteCodes", "OTHERF"), undefined, "another facility's code is untouched");
    assert.notEqual(db.read("inviteCodes", code), undefined);
  });

  test("if the first random code is already taken, another is tried", async () => {
    // 6 x index 0 = "AAAAAA", then 6 x index 1 = "BBBBBB".
    const { db, fns } = setup([0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1]);
    seedWorld(db);
    seedInvite(db, "AAAAAA", { facilityId: "F2" });
    const { code } = await fns.createInviteCode({ facilityId: "F1" }, as("owner"));
    assert.equal(code, "BBBBBB");
    assert.equal(db.read("inviteCodes", "AAAAAA").facilityId, "F2", "the other facility's code is NOT overwritten");
  });

  test("a Co-admin and a Platform Admin can; nobody else can", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    await fns.createInviteCode({ facilityId: "F1" }, as("coadmin"));
    await fns.createInviteCode({ facilityId: "F1" }, as("pa"));
    await rejects(fns.createInviteCode({ facilityId: "F1" }, as("assistant")), "permission-denied");
    await rejects(fns.createInviteCode({ facilityId: "F1" }, as("outsider")), "permission-denied"); // another business's admin
    await rejects(fns.createInviteCode({ facilityId: "F2" }, as("owner")), "permission-denied");
    await rejects(fns.createInviteCode({ facilityId: "F1" }, as("nobody")), "permission-denied");
    await rejects(fns.createInviteCode({ facilityId: "F1" }, {}), "unauthenticated");
  });

  test("a facility that doesn't exist, or a bad id", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    db.seed("users", "owner", { role: "admin", status: "active", facilityIds: ["F1", "GONE"], facilities: [] });
    await rejects(fns.createInviteCode({ facilityId: "GONE" }, as("owner")), "not-found");
    await rejects(fns.createInviteCode({ facilityId: "" }, as("owner")), "invalid-argument");
    await rejects(fns.createInviteCode({ facilityId: "a/b" }, as("owner")), "invalid-argument");
  });
});

// ======================================================================
describe("reassignAssistant / removeAssistantFromFacility", () => {
  test("an admin of both facilities moves an assistant, with fresh facility details", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    db.seed("users", "owner", { role: "admin", status: "active", facilityIds: ["F1", "F2"], facilities: [F1, F2] });
    await fns.reassignAssistant({ assistantUid: "assistant", newFacilityId: "F2" }, as("owner"));
    const a = db.read("users", "assistant");
    assert.deepEqual(a.facilityIds, ["F2"]);
    assert.deepEqual(a.facilities, [F2]);
  });

  test("can't move someone into a facility you don't administer", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    await rejects(fns.reassignAssistant({ assistantUid: "assistant", newFacilityId: "F2" }, as("owner")), "permission-denied");
    assert.deepEqual(db.read("users", "assistant").facilityIds, ["F1"]);
  });

  test("can't touch an assistant who isn't in one of your facilities", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    db.seed("users", "owner2", { role: "admin", status: "active", facilityIds: ["F2"], facilities: [F2] });
    await rejects(fns.reassignAssistant({ assistantUid: "assistant", newFacilityId: "F2" }, as("owner2")), "permission-denied");
    await rejects(fns.removeAssistantFromFacility({ assistantUid: "assistant", facilityId: "F1" }, as("outsider")), "permission-denied");
  });

  test("only assistants can be reassigned or removed this way - not a Co-admin or the owner", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    await rejects(fns.reassignAssistant({ assistantUid: "coadmin", newFacilityId: "F1" }, as("owner")), "failed-precondition");
    await rejects(fns.removeAssistantFromFacility({ assistantUid: "coadmin", facilityId: "F1" }, as("owner")), "failed-precondition");
    await rejects(fns.removeAssistantFromFacility({ assistantUid: "owner", facilityId: "F1" }, as("coadmin")), "failed-precondition");
  });

  test("an assistant can't reassign or remove anyone", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    db.seed("users", "assistant2", { role: "assistant", status: "active", facilityIds: ["F1"], facilities: [F1] });
    await rejects(fns.removeAssistantFromFacility({ assistantUid: "assistant2", facilityId: "F1" }, as("assistant")), "permission-denied");
    await rejects(fns.reassignAssistant({ assistantUid: "assistant2", newFacilityId: "F1" }, as("assistant")), "permission-denied");
  });

  test("remove takes the facility out of BOTH lists", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    await fns.removeAssistantFromFacility({ assistantUid: "assistant", facilityId: "F1" }, as("owner"));
    const a = db.read("users", "assistant");
    assert.deepEqual(a.facilityIds, []);
    assert.deepEqual(a.facilities, []);
  });

  test("remove: the assistant must actually be in that facility", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    db.seed("users", "owner", { role: "admin", status: "active", facilityIds: ["F1", "F2"], facilities: [F1, F2] });
    await rejects(fns.removeAssistantFromFacility({ assistantUid: "assistant", facilityId: "F2" }, as("owner")), "permission-denied");
  });
});

// ======================================================================
describe("keeping each member's copy of a facility's name in step", () => {
  test("a rename reaches the owner, the Co-admin and the assistants - and nobody else", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    db.seed("facilities", "F1", { name: "Ukuli Renamed", type: "Vet Clinic", code: "AAAA1111", createdBy: "owner" });
    const r = await fns.syncFacilityDetails({ facilityId: "F1" }, as("owner"));
    assert.equal(r.updated, 3);
    for (const uid of ["owner", "coadmin", "assistant"]) {
      assert.equal(db.read("users", uid).facilities[0].name, "Ukuli Renamed", uid);
      assert.equal(db.read("users", uid).facilities[0].type, "Vet Clinic", uid);
      assert.ok(!("code" in db.read("users", uid).facilities[0]), `${uid}: no code is copied (E4b)`);
    }
    assert.equal(db.read("users", "outsider").facilities[0].name, "Other Vet");
  });

  test("nothing to change, nothing written", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    assert.deepEqual(await fns.syncFacilityDetails({ facilityId: "F1" }, as("owner")), { updated: 0 });
  });

  test("a big facility is updated in batches of at most 400", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    for (let i = 0; i < 450; i++) {
      db.seed("users", `staff${i}`, { role: "assistant", status: "active", facilityIds: ["F1"], facilities: [F1] });
    }
    db.seed("facilities", "F1", { name: "Renamed", type: "Agrovet", code: "AAAA1111", createdBy: "owner" });

    const sizes = [];
    const original = db.batch.bind(db);
    db.batch = () => {
      const b = original();
      let n = 0;
      const count = (f) => (...args) => {
        n++;
        return f(...args);
      };
      return { set: count(b.set), update: count(b.update), delete: count(b.delete), commit: async () => (sizes.push(n), b.commit()) };
    };

    const r = await fns.propagateFacilityDetails("F1");
    assert.equal(r.updated, 453); // 450 + owner + coadmin + assistant
    assert.ok(sizes.every((s) => s <= 400), `batch sizes: ${sizes}`);
    assert.equal(db.read("users", "staff449").facilities[0].name, "Renamed");
  });

  test("only an admin of the facility (or a Platform Admin) can ask for it", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    await fns.syncFacilityDetails({ facilityId: "F1" }, as("pa"));
    await rejects(fns.syncFacilityDetails({ facilityId: "F1" }, as("assistant")), "permission-denied");
    await rejects(fns.syncFacilityDetails({ facilityId: "F1" }, as("outsider")), "permission-denied");
    await rejects(fns.syncFacilityDetails({ facilityId: "F1" }, {}), "unauthenticated");
  });

  test("a facility that's gone updates nobody", async () => {
    const { fns } = setup();
    assert.deepEqual(await fns.propagateFacilityDetails("GONE"), { updated: 0 });
  });
});

// ======================================================================
// NOTIFICATIONS - written the moment things happen.
//
// The bell used to blink for a newly registered assistant from a live watcher
// of its own, while the Notifications list stayed empty: nothing ever wrote a
// notification. Nor was a new owner told their trial had started.
// ======================================================================

const notificationsOf = (db, facilityId) => {
  const path = `facilities/${facilityId}/notifications`;
  return db.all(path).map((id) => db.read(path, id));
};

describe("notifications", () => {
  test("the free trial is NOT written as a stored notice - the app shows a live row instead", async () => {
    // A stored one was written once, for admins only, for new accounts only: every
    // existing account and every assistant still had a blinking bell with no
    // message, and a stored copy would only duplicate the live row.
    const { db, fns } = setup();
    const r = await fns.registerOwner(
      validOwner({ facilities: [{ name: "Ukuli", type: "Agrovet" }, { name: "Mjini Vet", type: "Vet Clinic" }] }),
      as("o1")
    );
    for (const f of r.facilities) assert.equal(notificationsOf(db, f.facilityId).length, 0, `${f.name} has no stored notice`);

    const w = setup();
    seedWorld(w.db);
    const added = await w.fns.addFacility({ name: "Ukuli Clinic", type: "Vet Clinic" }, as("owner"));
    assert.equal(notificationsOf(w.db, added.facilityId).length, 0);
    // ...but the trial itself is still there, for the app to build the row from.
    assert.ok(w.db.read("facilities", added.facilityId).trialExpiresAt, "the facility carries its trial end date");
  });

  test("a new assistant waiting for approval is announced to the facility's admins", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    seedInvite(db, "JK72P4");
    await fns.joinWithInvite(
      { code: "JK7-2P4", fullName: "Neema Joseph", phone: "0755 111 222" },
      as("newbie", "neema@example.com")
    );
    const list = notificationsOf(db, "F1");
    assert.equal(list.length, 1);
    const n = list[0];
    assert.equal(n.type, "assistantPending");
    assert.equal(n.audience, "admins");
    assert.equal(n.title, "New assistant waiting for approval");
    assert.ok(n.message.includes("Neema Joseph"));
    assert.ok(n.message.includes("Team Members"), "says where to act");
    assert.equal(n.relatedEntityType, "assistant");
    assert.equal(n.relatedEntityId, "newbie");
    // Not in anyone else's facility.
    assert.equal(notificationsOf(db, "F2").length, 0);
  });

  test("a refused registration writes no notice", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    await rejects(fns.joinWithInvite({ code: "ZZZ-999", fullName: "Neema Joseph", phone: "0755 111 222" }, as("newbie")), "failed-precondition");
    assert.equal(notificationsOf(db, "F1").length, 0);
  });

  test("a notice that can't be written never undoes the registration it's about", async () => {
    const b = setup();
    seedWorld(b.db);
    seedInvite(b.db, "JK72P4");
    b.db.failWrites = (path) => path.includes("/notifications/");
    await b.fns.joinWithInvite({ code: "JK7-2P4", fullName: "Neema Joseph", phone: "0755 111 222" }, as("newbie"));
    assert.equal(b.db.read("users", "newbie").status, "pending");
    assert.notEqual(b.db.read("inviteCodes", "JK72P4").usedAt, null);
  });
});

// ======================================================================
// JOIN ANOTHER FACILITY WHEN YOU HAVE NONE
//
// A removed assistant used to be stuck: removal leaves their status alone (and
// is only offered for deactivated assistants), so they came back "deactivated"
// - and their old admin couldn't reactivate them, being no longer able to see
// them. They had to register again under a new email.
// ======================================================================

describe("joinFacilityWithInvite", () => {
  const removed = (extra = {}) => ({
    uid: "removed",
    fullName: "Baraka Ali",
    email: "baraka@example.com",
    phone: "0766 000 111",
    avatarUrl: "https://example.com/b.jpg",
    role: "assistant",
    status: "deactivated",
    facilityIds: [],
    facilities: [],
    ...extra,
  });
  const ask = (code = "JK7-2P4") => ({ code });

  test("a removed assistant joins another facility: pending, in THAT facility, code used up, admins told", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    db.seed("users", "removed", removed());
    seedInvite(db, "JK72P4", { facilityId: "F2", facilityName: "Other Vet", facilityType: "Vet Clinic" });

    const result = await fns.joinFacilityWithInvite(ask(), as("removed", "baraka@example.com"));
    assert.deepEqual(result, { facilityName: "Other Vet", facilityType: "Vet Clinic" });

    const user = db.read("users", "removed");
    assert.equal(user.role, "assistant");
    assert.equal(user.status, "pending", "the new facility's admin decides - not automatically active, and no longer deactivated");
    assert.deepEqual(user.facilityIds, ["F2"]);
    assert.deepEqual(user.facilities, [F2]);

    const invite = db.read("inviteCodes", "JK72P4");
    assert.notEqual(invite.usedAt, null);
    assert.equal(invite.usedByUid, "removed");
    assert.equal(invite.usedByEmail, "baraka@example.com");

    const [n] = notificationsOf(db, "F2");
    assert.equal(n.type, "assistantPending");
    assert.equal(n.audience, "admins");
    assert.ok(n.message.includes("Baraka Ali"));
    assert.ok(n.message.includes("asked to join"), "says they were already registered");
    assert.equal(notificationsOf(db, "F1").length, 0);
  });

  test("they keep their name, phone, photo and email", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    db.seed("users", "removed", removed());
    seedInvite(db, "JK72P4");
    await fns.joinFacilityWithInvite(ask(), as("removed", "baraka@example.com"));
    const user = db.read("users", "removed");
    assert.equal(user.fullName, "Baraka Ali");
    assert.equal(user.phone, "0766 000 111");
    assert.equal(user.avatarUrl, "https://example.com/b.jpg");
    assert.equal(user.email, "baraka@example.com");
  });

  test("it works however the removal left their status (deactivated, active or pending)", async () => {
    for (const status of ["deactivated", "active", "pending"]) {
      const { db, fns } = setup();
      seedWorld(db);
      db.seed("users", "removed", removed({ status }));
      seedInvite(db, "JK72P4");
      await fns.joinFacilityWithInvite(ask(), as("removed"));
      assert.equal(db.read("users", "removed").status, "pending", `from ${status}`);
    }
  });

  test("someone still IN a facility can't use it - moving them is an admin's decision (reassign)", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    seedInvite(db, "JK72P4", { facilityId: "F2" });
    await rejects(fns.joinFacilityWithInvite(ask(), as("assistant")), "failed-precondition");
    assert.deepEqual(db.read("users", "assistant").facilityIds, ["F1"], "unchanged");
    assert.equal(db.read("inviteCodes", "JK72P4").usedAt, null, "and the code is not used up");
  });

  test("only an ASSISTANT can: an admin is refused", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    seedInvite(db, "JK72P4");
    // The Platform Admin has no facility of their own - the case most likely to slip through.
    await rejects(fns.joinFacilityWithInvite(ask(), as("pa")), "permission-denied");
    assert.deepEqual(db.read("users", "pa").facilityIds, []);
  });

  test("an account with no profile is told to register, and uses up nothing", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    seedInvite(db, "JK72P4");
    await rejects(fns.joinFacilityWithInvite(ask(), as("nobody")), "failed-precondition");
    assert.equal(db.read("inviteCodes", "JK72P4").usedAt, null);
  });

  test("unknown, used, expired and malformed codes all give the same plain answer", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    db.seed("users", "removed", removed());
    seedInvite(db, "USED11", { usedAt: new FakeTimestamp(hoursFromNow(-1)) });
    seedInvite(db, "OLD222", { expiresAt: new FakeTimestamp(hoursFromNow(-1)) });
    const messages = new Set();
    for (const code of ["NOPE99", "USED11", "OLD222", "", "!!", null]) {
      // Six wrong codes from one caller would hit the P1 limit on the sixth; the
      // limit has its own tests, so the count is cleared between attempts here.
      db.docs.delete("inviteAttempts/uid_removed");
      await assert.rejects(fns.joinFacilityWithInvite({ code }, as("removed")), (e) => {
        assert.equal(e.code, "failed-precondition");
        messages.add(e.message);
        return true;
      });
    }
    assert.equal(messages.size, 1, "one message, so a code can't be probed");
    assert.equal(db.read("users", "removed").status, "deactivated", "nothing changed");
  });

  test("a code for a facility that no longer exists is refused", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    db.seed("users", "removed", removed());
    seedInvite(db, "JK72P4", { facilityId: "GONE" });
    await rejects(fns.joinFacilityWithInvite(ask(), as("removed")), "failed-precondition");
  });

  test("two removed assistants redeeming the same code at the same moment: exactly ONE gets in", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    db.seed("users", "r1", removed({ uid: "r1" }));
    db.seed("users", "r2", removed({ uid: "r2" }));
    seedInvite(db, "JK72P4");
    const results = await Promise.allSettled([
      fns.joinFacilityWithInvite(ask(), as("r1")),
      fns.joinFacilityWithInvite(ask(), as("r2")),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(results.filter((r) => r.status === "rejected").length, 1);
    assert.equal(notificationsOf(db, "F1").length, 1, "and the admins are told once");
  });

  test("must be signed in", async () => {
    const { fns } = setup();
    await rejects(fns.joinFacilityWithInvite(ask(), {}), "unauthenticated");
  });
});

// ======================================================================
// APPROVE / REJECT / DEACTIVATE / REACTIVATE
//
// Used to be plain writes from the app that kept only the LAST change - so
// nothing could say when someone was approved, or by whom, once anything else
// had happened to them. Now each change is stamped by the server and added to
// a history; a change that no longer makes sense is refused; and REJECT takes
// the person out of the facility so they can join elsewhere with an invite.
// ======================================================================

describe("setAssistantStatus", () => {
  const act = (assistantUid, action) => ({ assistantUid, action });

  function world() {
    const w = setup();
    seedWorld(w.db);
    w.db.seed("users", "owner", { role: "admin", status: "active", fullName: "Asha Owner", facilityIds: ["F1"], facilities: [F1] });
    w.db.seed("users", "pend", { role: "assistant", status: "pending", fullName: "Pat Pending", facilityIds: ["F1"], facilities: [F1] });
    w.db.seed("users", "deact", { role: "assistant", status: "deactivated", fullName: "Dee Deactivated", facilityIds: ["F1"], facilities: [F1] });
    return w;
  }

  test("approve: pending -> active, stamped with who and when, and recorded in the history", async () => {
    const { db, fns } = world();
    const result = await fns.setAssistantStatus(act("pend", "approve"), as("owner", "asha@example.com"));
    assert.deepEqual(result, { success: true, status: "active" });

    const u = db.read("users", "pend");
    assert.equal(u.status, "active");
    assert.ok(u.approvedAt instanceof FakeTimestamp, "approvedAt is the server's timestamp");
    assert.equal(u.approvedBy, "Asha Owner");
    assert.equal(u.approvedByUid, "owner");
    // what the Platform Admin's screen already reads
    assert.equal(u.statusChangedBy, "asha@example.com");
    assert.equal(u.statusChangedByRole, "Facility Admin");
    assert.ok(u.statusChangedAt instanceof FakeTimestamp);
    assert.equal(u.statusHistory.length, 1);
    assert.equal(u.statusHistory[0].action, "approved");
    assert.equal(u.statusHistory[0].by, "Asha Owner");
    assert.equal(u.statusHistory[0].facility, "Ukuli");
    assert.equal(u.statusHistory[0].at.toDate().toISOString(), NOW.toISOString());
  });

  test("a Co-admin can approve too", async () => {
    const { db, fns } = world();
    await fns.setAssistantStatus(act("pend", "approve"), as("coadmin"));
    assert.equal(db.read("users", "pend").status, "active");
  });

  test("reject: out of the facility, marked rejected, with a note of which facility and who", async () => {
    const { db, fns } = world();
    const result = await fns.setAssistantStatus(act("pend", "reject"), as("owner"));
    assert.deepEqual(result, { success: true, status: "rejected" });

    const u = db.read("users", "pend");
    assert.equal(u.status, "rejected");
    assert.deepEqual(u.facilityIds, [], "no facility - so sign-in sends them to the invite-code screen, not 'waiting for approval'");
    assert.deepEqual(u.facilities, []);
    assert.equal(u.lastRejection.facilityName, "Ukuli");
    assert.equal(u.lastRejection.facilityId, "F1");
    assert.equal(u.lastRejection.by, "Asha Owner");
    assert.ok(u.rejectedAt instanceof FakeTimestamp);
    assert.equal(u.statusHistory[0].action, "rejected");
    // Their identity is untouched - it's their account, and they can use it again.
    assert.equal(u.fullName, "Pat Pending");
    assert.equal(u.role, "assistant");
  });

  test("a rejected person can join again with an invite code - pending, in the new facility, the old note gone", async () => {
    const { db, fns } = world();
    await fns.setAssistantStatus(act("pend", "reject"), as("owner"));
    seedInvite(db, "JK72P4", { facilityId: "F2", facilityName: "Other Vet", facilityType: "Vet Clinic" });

    await fns.joinFacilityWithInvite({ code: "JK7-2P4" }, as("pend", "pat@example.com"));
    const u = db.read("users", "pend");
    assert.equal(u.status, "pending");
    assert.deepEqual(u.facilityIds, ["F2"]);
    assert.equal(u.lastRejection, null, "so a later removal doesn't replay an old rejection");
    assert.equal(u.statusHistory[0].action, "rejected", "the history is kept");
  });

  test("reject and approve only apply to someone WAITING; a stale tap is refused with a plain reason", async () => {
    const { db, fns } = world();
    await fns.setAssistantStatus(act("pend", "approve"), as("owner"));
    await assert.rejects(fns.setAssistantStatus(act("pend", "approve"), as("owner")), (e) => {
      assert.equal(e.code, "failed-precondition");
      assert.match(e.message, /already been approved/);
      return true;
    });
    await assert.rejects(fns.setAssistantStatus(act("pend", "reject"), as("owner")), (e) => {
      assert.equal(e.code, "failed-precondition");
      return true;
    });
    assert.equal(db.read("users", "pend").status, "active", "unchanged by the refused attempts");
    assert.equal(db.read("users", "pend").statusHistory.length, 1, "and no history entry added for them");
    await assert.rejects(fns.setAssistantStatus(act("deact", "approve"), as("owner")), /reactivate them instead/);
  });

  test("deactivate and reactivate, each stamped", async () => {
    const { db, fns } = world();
    await fns.setAssistantStatus(act("assistant", "deactivate"), as("owner"));
    let u = db.read("users", "assistant");
    assert.equal(u.status, "deactivated");
    assert.ok(u.deactivatedAt instanceof FakeTimestamp);
    assert.equal(u.deactivatedBy, "Asha Owner");

    await fns.setAssistantStatus(act("assistant", "reactivate"), as("owner"));
    u = db.read("users", "assistant");
    assert.equal(u.status, "active");
    assert.ok(u.reactivatedAt instanceof FakeTimestamp);
    assert.deepEqual(u.statusHistory.map((h) => h.action), ["deactivated", "reactivated"], "in the order it happened");

    await assert.rejects(fns.setAssistantStatus(act("assistant", "reactivate"), as("owner")), /already active/);
    await assert.rejects(fns.setAssistantStatus(act("pend", "deactivate"), as("owner")), /hasn't been approved yet/);
    await assert.rejects(fns.setAssistantStatus(act("deact", "deactivate"), as("owner")), /already deactivated/);
  });

  test("approving one person's history doesn't touch another's, and the history is kept to the latest 30", async () => {
    const { db, fns } = world();
    const old = Array.from({ length: 40 }, (_, i) => ({ action: "approved", at: new FakeTimestamp(NOW), by: `x${i}`, facility: "Ukuli" }));
    db.seed("users", "busy", { role: "assistant", status: "active", fullName: "Busy", facilityIds: ["F1"], facilities: [F1], statusHistory: old });
    await fns.setAssistantStatus(act("busy", "deactivate"), as("owner"));
    const h = db.read("users", "busy").statusHistory;
    assert.equal(h.length, 30);
    assert.equal(h[h.length - 1].action, "deactivated", "newest last");
    assert.equal(h[0].by, "x11", "oldest dropped");
    assert.equal(db.read("users", "assistant").statusHistory, undefined);
  });

  test("only an ADMIN of the assistant's facility can: not an assistant, not another business's admin", async () => {
    const { db, fns } = world();
    await rejects(fns.setAssistantStatus(act("pend", "approve"), as("assistant")), "permission-denied");
    await rejects(fns.setAssistantStatus(act("pend", "approve"), as("outsider")), "permission-denied");
    await rejects(fns.setAssistantStatus(act("pend", "reject"), as("outsider")), "permission-denied");
    await rejects(fns.setAssistantStatus(act("pend", "approve"), as("pa")), "permission-denied");
    assert.equal(db.read("users", "pend").status, "pending");
    assert.deepEqual(db.read("users", "pend").facilityIds, ["F1"]);
  });

  test("a deactivated admin can't", async () => {
    const { db, fns } = world();
    db.seed("users", "owner", { role: "admin", status: "deactivated", facilityIds: ["F1"], facilities: [F1] });
    await rejects(fns.setAssistantStatus(act("pend", "approve"), as("owner")), "permission-denied");
  });

  test("it only works on ASSISTANTS - not the owner, a Co-admin, or someone who doesn't exist", async () => {
    const { fns } = world();
    await rejects(fns.setAssistantStatus(act("coadmin", "deactivate"), as("owner")), "failed-precondition");
    await rejects(fns.setAssistantStatus(act("owner", "deactivate"), as("coadmin")), "failed-precondition");
    await rejects(fns.setAssistantStatus(act("ghost", "approve"), as("owner")), "failed-precondition");
  });

  test("an unknown action, a missing id, and no sign-in are all refused", async () => {
    const { fns } = world();
    await rejects(fns.setAssistantStatus(act("pend", "promote"), as("owner")), "invalid-argument");
    await rejects(fns.setAssistantStatus(act("pend", "constructor"), as("owner")), "invalid-argument");
    await rejects(fns.setAssistantStatus(act("pend", undefined), as("owner")), "invalid-argument");
    await rejects(fns.setAssistantStatus({ action: "approve" }, as("owner")), "invalid-argument");
    await rejects(fns.setAssistantStatus(act("pend", "approve"), {}), "unauthenticated");
  });
});

// ======================================================================
// THE "WAITING FOR APPROVAL" NOTICE GOES WHEN THE DECISION IS MADE
//
// It used to sit there saying "waiting" about someone already approved or
// rejected: nothing connected the decision back to the notice.
// ======================================================================

describe("the waiting-for-approval notice is cleared by the decision", () => {
  const act = (assistantUid, action) => ({ assistantUid, action });
  const waiting = (db, facilityId, uid) =>
    notificationsOf(db, facilityId).filter((n) => n.type === "assistantPending" && n.relatedEntityId === uid);

  // Everyone arrives the real way - registering with an invite - so the notice
  // is the genuine one the app would show.
  async function register(w, uid, code, name) {
    seedInvite(w.db, code);
    await w.fns.joinWithInvite({ code, fullName: name, phone: "0755 111 222" }, as(uid, `${uid}@example.com`));
  }
  function world() {
    const w = setup();
    seedWorld(w.db);
    w.db.seed("users", "owner", { role: "admin", status: "active", fullName: "Asha Owner", facilityIds: ["F1"], facilities: [F1] });
    return w;
  }

  test("approving someone clears their notice", async () => {
    const w = world();
    await register(w, "newbie", "JK72P4", "Neema Joseph");
    assert.equal(waiting(w.db, "F1", "newbie").length, 1, "the notice exists to begin with");
    await w.fns.setAssistantStatus(act("newbie", "approve"), as("owner"));
    assert.equal(waiting(w.db, "F1", "newbie").length, 0);
    assert.equal(w.db.read("users", "newbie").status, "active");
  });

  test("rejecting someone clears their notice too", async () => {
    const w = world();
    await register(w, "newbie", "JK72P4", "Neema Joseph");
    await w.fns.setAssistantStatus(act("newbie", "reject"), as("owner"));
    assert.equal(waiting(w.db, "F1", "newbie").length, 0);
    assert.equal(w.db.read("users", "newbie").status, "rejected");
  });

  test("it clears only THAT person's notice - not another waiting assistant's, other kinds, or another facility's", async () => {
    const w = world();
    await register(w, "newbie", "JK72P4", "Neema Joseph");
    await register(w, "newbie2", "KM83Q5", "Baraka Ali");
    // an owner's trial notice, and a notice about the same person in a DIFFERENT facility
    w.db.seed("facilities/F1/notifications", "trial1", { type: "trialStarted", audience: "admins", relatedEntityId: "F1" });
    w.db.seed("facilities/F2/notifications", "other1", { type: "assistantPending", audience: "admins", relatedEntityId: "newbie" });
    // a DIFFERENT kind of notice about the very same person: not this one's business
    w.db.seed("facilities/F1/notifications", "about1", { type: "general", audience: "admins", relatedEntityId: "newbie" });

    await w.fns.setAssistantStatus(act("newbie", "approve"), as("owner"));

    assert.equal(waiting(w.db, "F1", "newbie").length, 0, "the decided one is gone");
    assert.equal(waiting(w.db, "F1", "newbie2").length, 1, "the other person is still waiting, and still shown");
    assert.equal(notificationsOf(w.db, "F1").filter((n) => n.type === "trialStarted").length, 1, "other kinds untouched");
    assert.equal(waiting(w.db, "F2", "newbie").length, 1, "another facility's notices untouched");
    assert.equal(notificationsOf(w.db, "F1").filter((n) => n.type === "general").length, 1, "another kind of notice about the same person untouched");
  });

  test("a refused decision clears nothing", async () => {
    const w = world();
    await register(w, "newbie", "JK72P4", "Neema Joseph");
    w.db.seed("users", "deact", { role: "assistant", status: "deactivated", fullName: "Dee", facilityIds: ["F1"], facilities: [F1] });
    await rejects(w.fns.setAssistantStatus(act("deact", "approve"), as("owner")), "failed-precondition");
    await rejects(w.fns.setAssistantStatus(act("newbie", "approve"), as("outsider")), "permission-denied");
    assert.equal(waiting(w.db, "F1", "newbie").length, 1, "still waiting - nothing was decided");
  });

  test("deactivating or reactivating someone else doesn't touch a waiting person's notice", async () => {
    const w = world();
    await register(w, "newbie", "JK72P4", "Neema Joseph");
    await w.fns.setAssistantStatus(act("assistant", "deactivate"), as("owner"));
    await w.fns.setAssistantStatus(act("assistant", "reactivate"), as("owner"));
    assert.equal(waiting(w.db, "F1", "newbie").length, 1);
  });

  test("removing or moving someone clears the notice in the facility they LEFT", async () => {
    const w = world();
    // the owner runs both facilities, so can move people between them
    w.db.seed("users", "owner", { role: "admin", status: "active", fullName: "Asha", facilityIds: ["F1", "F2"], facilities: [F1, F2] });
    w.db.seed("users", "gone", { role: "assistant", status: "deactivated", fullName: "Gone", facilityIds: ["F1"], facilities: [F1] });
    w.db.seed("facilities/F1/notifications", "n1", { type: "assistantPending", audience: "admins", relatedEntityId: "gone" });
    w.db.seed("facilities/F1/notifications", "n2", { type: "assistantPending", audience: "admins", relatedEntityId: "assistant" });

    await w.fns.removeAssistantFromFacility({ assistantUid: "gone", facilityId: "F1" }, as("owner"));
    assert.equal(waiting(w.db, "F1", "gone").length, 0);

    await w.fns.reassignAssistant({ assistantUid: "assistant", newFacilityId: "F2" }, as("owner"));
    assert.equal(waiting(w.db, "F1", "assistant").length, 0, "moved out of F1, so F1 isn't waiting on them");
  });

  test("a notice that can't be cleared never fails the decision", async () => {
    const w = world();
    await register(w, "newbie", "JK72P4", "Neema Joseph");
    w.db.failWrites = (path) => path.includes("/notifications/");
    const result = await w.fns.setAssistantStatus(act("newbie", "approve"), as("owner"));
    assert.deepEqual(result, { success: true, status: "active" });
    assert.equal(w.db.read("users", "newbie").status, "active", "approved regardless");
    assert.equal(waiting(w.db, "F1", "newbie").length, 1, "the notice is simply left, not a reason to refuse");
  });

  test("someone who registers again after a rejection gets a fresh notice, and the old one stayed gone", async () => {
    const w = world();
    await register(w, "newbie", "JK72P4", "Neema Joseph");
    await w.fns.setAssistantStatus(act("newbie", "reject"), as("owner"));
    assert.equal(waiting(w.db, "F1", "newbie").length, 0);

    seedInvite(w.db, "ZX94R6");
    await w.fns.joinFacilityWithInvite({ code: "ZX94R6" }, as("newbie", "newbie@example.com"));
    assert.equal(waiting(w.db, "F1", "newbie").length, 1, "exactly one - for the new request");
  });
});

// ======================================================================
// E4b (b3): the facility code no longer rides on profiles. Profiles are read
// by other admins; the code stays on the facility document.
// ======================================================================

describe("E4b (b3): no profile carries the facility code", () => {
  const noCode = (list, who) => {
    assert.ok(Array.isArray(list) && list.length > 0, `${who}: has facilities`);
    for (const f of list) assert.deepEqual(Object.keys(f).sort(), ["facilityId", "name", "type"], who);
  };

  test("addFacility: the profile's copy and the answer have no code; the facility has one", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    const added = await fns.addFacility({ name: "Ukuli Clinic", type: "Vet Clinic" }, as("owner"));
    noCode([added], "answer");
    noCode(db.read("users", "owner").facilities, "owner");
    assert.match(db.read("facilities", added.facilityId).code, /^[A-Z0-9]{8}$/);
  });

  test("joinWithInvite, joinFacilityWithInvite and reassignAssistant copy no code", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    seedInvite(db, "JK72P4");
    await fns.joinWithInvite({ code: "JK7-2P4", fullName: "Neema Joseph", phone: "0755 111 222" }, as("newbie"));
    noCode(db.read("users", "newbie").facilities, "joinWithInvite");

    db.seed("users", "removed", { role: "assistant", status: "deactivated", fullName: "Baraka", facilityIds: [], facilities: [] });
    seedInvite(db, "PQ34RS");
    await fns.joinFacilityWithInvite({ code: "PQ34RS" }, as("removed"));
    noCode(db.read("users", "removed").facilities, "joinFacilityWithInvite");

    db.seed("facilities", "F3", { name: "Ukuli Two", type: "Vet Clinic", code: "CCCC3333", createdBy: "owner" });
    db.seed("users", "owner", { role: "admin", status: "active", facilityIds: ["F1", "F3"], facilities: [F1] });
    await fns.reassignAssistant({ assistantUid: "assistant", newFacilityId: "F3" }, as("owner"));
    noCode(db.read("users", "assistant").facilities, "reassignAssistant");
  });
});

// ======================================================================
// E4b (C2): the rules never check status, so a deactivated assistant's token
// still worked. Deactivated with no active membership left: the Auth account
// is disabled and its refresh tokens revoked; reactivating turns it back on.
// Removed from their last facility (E4b2, owner's change): only the sessions
// are revoked, the account stays enabled, so they can sign in and join
// another facility with an invite code. An ID token already issued stays
// valid until it expires (up to an hour).
// ======================================================================

describe("E4b (C2): sign-in follows active membership", () => {
  const deactivate = { assistantUid: "assistant", action: "deactivate" };

  test("deactivated: the account is disabled and its sessions revoked", async () => {
    const { db, fns, auth } = setup();
    seedWorld(db);
    const r = await fns.setAssistantStatus(deactivate, as("owner"));
    assert.equal(db.read("users", "assistant").status, "deactivated");
    assert.equal(auth.disabled.assistant, true);
    assert.deepEqual(auth.revoked, ["assistant"]);
    assert.equal(r.signIn, "disabled");
  });

  test("removed from their only facility: NOT disabled, sessions revoked, can still join with an invite", async () => {
    const { db, fns, auth } = setup();
    seedWorld(db);
    const r = await fns.removeAssistantFromFacility({ assistantUid: "assistant", facilityId: "F1" }, as("owner"));
    assert.deepEqual(db.read("users", "assistant").facilityIds, []);
    assert.ok(!("assistant" in auth.disabled), "the account must not be disabled");
    assert.deepEqual(auth.revoked, ["assistant"]);
    assert.equal(r.signIn, "revoked");

    seedInvite(db, "NEWJ8B");
    const joined = await fns.joinFacilityWithInvite({ code: "NEWJ8B" }, as("assistant"));
    assert.equal(joined.facilityName, "Ukuli");
    assert.equal(db.read("users", "assistant").status, "pending");
    assert.ok(!("assistant" in auth.disabled), "joining does not touch the account either");
  });

  test("removed from one of two facilities while active: keeps access", async () => {
    const { db, fns, auth } = setup();
    seedWorld(db);
    db.seed("users", "assistant", { role: "assistant", status: "active", facilityIds: ["F1", "F2"], facilities: [F1, F2] });
    const r = await fns.removeAssistantFromFacility({ assistantUid: "assistant", facilityId: "F1" }, as("owner"));
    assert.deepEqual(db.read("users", "assistant").facilityIds, ["F2"]);
    assert.ok(!("assistant" in auth.disabled), "the account is not touched");
    assert.deepEqual(auth.revoked, []);
    assert.equal(r.signIn, "unchanged");
  });

  test("removed from one of two while deactivated: sessions revoked, the account not touched by the removal", async () => {
    const { db, fns, auth } = setup();
    seedWorld(db);
    db.seed("users", "assistant", { role: "assistant", status: "deactivated", facilityIds: ["F1", "F2"], facilities: [F1, F2] });
    const r = await fns.removeAssistantFromFacility({ assistantUid: "assistant", facilityId: "F1" }, as("owner"));
    assert.ok(!("assistant" in auth.disabled), "removal never disables (the deactivation already did)");
    assert.deepEqual(auth.revoked, ["assistant"]);
    assert.equal(r.signIn, "revoked");
  });

  test("removal: a failed revoke does not undo the removal, and is reported", async () => {
    const { db, fns, auth } = setup();
    seedWorld(db);
    auth.revokeRefreshTokens = async () => {
      throw Object.assign(new Error("backend down"), { code: "auth/internal-error" });
    };
    const original = console.error;
    console.error = () => {};
    try {
      const r = await fns.removeAssistantFromFacility({ assistantUid: "assistant", facilityId: "F1" }, as("owner"));
      assert.deepEqual(db.read("users", "assistant").facilityIds, []);
      assert.equal(r.signIn, "failed");
    } finally {
      console.error = original;
    }
  });

  test("reactivated: the account is enabled again, nothing revoked", async () => {
    const { db, fns, auth } = setup();
    seedWorld(db);
    await fns.setAssistantStatus(deactivate, as("owner"));
    auth.revoked = [];
    const r = await fns.setAssistantStatus({ assistantUid: "assistant", action: "reactivate" }, as("owner"));
    assert.equal(db.read("users", "assistant").status, "active");
    assert.equal(auth.disabled.assistant, false);
    assert.deepEqual(auth.revoked, []);
    assert.equal(r.signIn, "enabled");
  });

  test("approve and reject leave the account alone", async () => {
    const { db, fns, auth } = setup();
    seedWorld(db);
    db.seed("users", "p1", { role: "assistant", status: "pending", facilityIds: ["F1"], facilities: [F1] });
    db.seed("users", "p2", { role: "assistant", status: "pending", facilityIds: ["F1"], facilities: [F1] });
    await fns.setAssistantStatus({ assistantUid: "p1", action: "approve" }, as("owner"));
    await fns.setAssistantStatus({ assistantUid: "p2", action: "reject" }, as("owner"));
    assert.deepEqual(auth.disabled, {});
    assert.deepEqual(auth.revoked, []);
  });

  test("a refused change touches no account", async () => {
    const { db, fns, auth } = setup();
    seedWorld(db);
    await rejects(fns.setAssistantStatus(deactivate, as("outsider")), "permission-denied");
    await rejects(fns.removeAssistantFromFacility({ assistantUid: "assistant", facilityId: "F1" }, as("assistant")), "permission-denied");
    assert.deepEqual(auth.disabled, {});
    assert.deepEqual(auth.revoked, []);
  });

  test("no Auth account: the status still changes", async () => {
    const { db, fns, auth } = setup();
    seedWorld(db);
    auth.missing.add("assistant");
    const r = await fns.setAssistantStatus(deactivate, as("owner"));
    assert.equal(db.read("users", "assistant").status, "deactivated");
    assert.equal(r.signIn, "unchanged");
  });

  test("an Auth failure does not undo the change, and is reported", async () => {
    const { db, fns, auth } = setup();
    seedWorld(db);
    auth.updateUser = async () => {
      throw Object.assign(new Error("backend down"), { code: "auth/internal-error" });
    };
    const original = console.error;
    console.error = () => {};
    try {
      const r = await fns.setAssistantStatus(deactivate, as("owner"));
      assert.equal(db.read("users", "assistant").status, "deactivated");
      assert.equal(r.signIn, "failed");
    } finally {
      console.error = original;
    }
  });

  test("membership.create refuses to run without Auth", () => {
    assert.throws(() =>
      membership.create({ db: new FakeDb(), FieldValue, Timestamp: FakeTimestamp, HttpsError, randomInt: () => 0 })
    );
  });
});

// ======================================================================
// E4b2 (callables_review.md W3, W4): the facility-wide deletes in index.js,
// loaded for real with firebase-admin replaced by the fakes (fake_admin.js).
// Both are irreversible, so both need an ACTIVE admin (isActiveAdmin): a
// deactivated admin still listed in the facility could wipe it before.
// Wiping needs the facility's creator or a Platform Admin; a Co-admin can't.
//
// BE1b-3: the same cases, unchanged, against the 2nd-gen callables, which
// take one request ({ data, auth }) instead of (data, context), and answer
// { done, removed, failures } instead of { success: true }. A refusal must
// leave the facility's records in place.
// ======================================================================
const v2 = (data, ctx) => ({ data, ...ctx });
const seedSale = (db) => db.seed("facilities/F1/sales", "S1", { totalAmount: 100 });
const saleLeft = (db) => db.read("facilities/F1/sales", "S1") !== undefined;

const { loadIndexWithFakes } = require("./fake_admin");

describe("E4b2 (W3): wipeFacilityData", () => {
  const index = loadIndexWithFakes(FakeAuth);
  const wipe = (uid) => index.exported.wipeFacilityData.run(v2({ facilityId: "F1" }, as(uid)));
  const fresh = () => {
    index.reset();
    seedWorld(index.db);
    seedSale(index.db);
    return index.db;
  };

  test("the creator, an active admin, wipes the facility's records", async () => {
    const db = fresh();
    const r = await wipe("owner");
    assert.equal(r.done, true);
    assert.deepEqual(r.failures, []);
    assert.equal(saleLeft(db), false);
  });

  test("a Platform Admin may, without being a member", async () => {
    const db = fresh();
    assert.equal((await wipe("pa")).done, true);
    assert.equal(saleLeft(db), false);
  });

  test("a deactivated admin is refused, even the creator", async () => {
    const db = fresh();
    db.seed("users", "owner", { role: "admin", status: "deactivated", facilityIds: ["F1"], facilities: [F1] });
    await rejects(wipe("owner"), "permission-denied");
    assert.equal(saleLeft(db), true);
  });

  test("a Co-admin is refused: only the creator or a Platform Admin", async () => {
    const db = fresh();
    await rejects(wipe("coadmin"), "permission-denied");
    assert.equal(saleLeft(db), true);
  });

  test("a non-member and an assistant are refused", async () => {
    const db = fresh();
    await rejects(wipe("outsider"), "permission-denied");
    await rejects(wipe("assistant"), "permission-denied");
    assert.equal(saleLeft(db), true);
  });

  test("no sign-in, or no facility id, is refused", async () => {
    fresh();
    await rejects(index.exported.wipeFacilityData.run(v2({ facilityId: "F1" }, {})), "unauthenticated");
    await rejects(index.exported.wipeFacilityData.run(v2({}, as("owner"))), "invalid-argument");
  });
});

describe("E4b2 (W4): deleteOwnFacility", () => {
  const index = loadIndexWithFakes(FakeAuth);
  const del = (uid) => index.exported.deleteOwnFacility.run(v2({ facilityId: "F1" }, as(uid)));
  // No assistant left in F1, so only the caller's own checks decide.
  const fresh = () => {
    index.reset();
    seedWorld(index.db);
    seedSale(index.db);
    index.db.docs.delete("users/assistant");
    return index.db;
  };

  test("the creator, an active admin, deletes it", async () => {
    const db = fresh();
    const r = await del("owner");
    assert.equal(r.done, true);
    assert.ok(index.recursivelyDeleted.includes("facilities/F1"));
    assert.equal(db.read("facilities", "F1"), undefined);
  });

  test("a deactivated creator is refused", async () => {
    const db = fresh();
    db.seed("users", "owner", { role: "admin", status: "deactivated", facilityIds: ["F1"], facilities: [F1] });
    await rejects(del("owner"), "permission-denied");
    assert.deepEqual(index.recursivelyDeleted, []);
    assert.equal(saleLeft(db), true);
  });

  test("someone who is not the creator is refused, as before", async () => {
    const db = fresh();
    await rejects(del("coadmin"), "permission-denied");
    assert.deepEqual(index.recursivelyDeleted, []);
    assert.equal(saleLeft(db), true);
  });
});

// ======================================================================
// E4b2 (W5): a Platform Admin's deactivate / reactivate. It used to be a
// status write from the operator console, which left sign-in on. Now the
// server sets the status and switches sign-in the same way as C2.
// ======================================================================

describe("E4b2 (W5): platformSetUserStatus", () => {
  const set = (fns, uid, status, caller = "pa") => fns.platformSetUserStatus({ userId: uid, status }, as(caller));

  test("deactivate: status stamped as the Platform Admin's, account disabled, sessions revoked", async () => {
    const { db, fns, auth } = setup();
    seedWorld(db);
    const r = await set(fns, "assistant", "deactivated");
    const u = db.read("users", "assistant");
    assert.equal(u.status, "deactivated");
    assert.equal(u.statusChangedBy, "pa@example.com");
    assert.equal(u.statusChangedByRole, "Platform Admin");
    assert.ok(u.statusChangedAt, "stamped");
    assert.equal(auth.disabled.assistant, true);
    assert.deepEqual(auth.revoked, ["assistant"]);
    assert.deepEqual(r, { success: true, status: "deactivated", signIn: "disabled" });
  });

  test("reactivate: active again, account enabled, nothing revoked", async () => {
    const { db, fns, auth } = setup();
    seedWorld(db);
    await set(fns, "owner", "deactivated");
    auth.revoked = [];
    const r = await set(fns, "owner", "active");
    assert.equal(db.read("users", "owner").status, "active");
    assert.equal(auth.disabled.owner, false);
    assert.deepEqual(auth.revoked, []);
    assert.equal(r.signIn, "enabled");
  });

  test("only a Platform Admin: an admin, an assistant and no sign-in are refused, nothing changes", async () => {
    const { db, fns, auth } = setup();
    seedWorld(db);
    await rejects(set(fns, "assistant", "deactivated", "owner"), "permission-denied");
    await rejects(set(fns, "owner", "deactivated", "assistant"), "permission-denied");
    await rejects(fns.platformSetUserStatus({ userId: "assistant", status: "deactivated" }, {}), "unauthenticated");
    assert.equal(db.read("users", "assistant").status, "active");
    assert.deepEqual(auth.disabled, {});
  });

  test("a Platform Admin's own account can't be changed this way", async () => {
    const { db, fns, auth } = setup();
    seedWorld(db);
    db.seed("platform_admins", "pa2", {});
    db.seed("users", "pa2", { role: "admin", status: "active", facilityIds: [], facilities: [] });
    await rejects(set(fns, "pa2", "deactivated"), "failed-precondition");
    assert.equal(db.read("users", "pa2").status, "active");
    assert.deepEqual(auth.disabled, {});
  });

  test("only active or deactivated; a missing user is not found", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    for (const status of ["pending", "rejected", "", undefined, 1]) {
      await rejects(set(fns, "assistant", status), "invalid-argument");
    }
    await rejects(fns.platformSetUserStatus({ status: "active" }, as("pa")), "invalid-argument");
    await rejects(set(fns, "nobody", "deactivated"), "not-found");
    assert.equal(db.read("users", "assistant").status, "active");
  });

  test("an Auth failure does not undo the status, and is reported", async () => {
    const { db, fns, auth } = setup();
    seedWorld(db);
    auth.updateUser = async () => {
      throw Object.assign(new Error("backend down"), { code: "auth/internal-error" });
    };
    const original = console.error;
    console.error = () => {};
    try {
      const r = await set(fns, "assistant", "deactivated");
      assert.equal(db.read("users", "assistant").status, "deactivated");
      assert.equal(r.signIn, "failed");
    } finally {
      console.error = original;
    }
  });
});

// ======================================================================
// P1: invite-code rate limiting. Every callable that takes an invite code
// (checkInviteCode, joinWithInvite, joinFacilityWithInvite) counts the
// caller's FAILED codes in a server-only document (inviteAttempts/{key}):
// the uid when signed in, otherwise a hash of the IP (never the raw IP).
// After 5 failures within 15 minutes the caller is refused with
// resource-exhausted, before the code is even looked up, so the refusal
// says nothing about the code. A success clears the count.
// ======================================================================
describe("P1: invite-code rate limiting", () => {
  const MINUTE = 60 * 1000;

  function limited() {
    const db = new FakeDb();
    const clock = { t: NOW.getTime() };
    db.clock = () => new Date(clock.t);
    const fns = membership.create({
      db,
      auth: new FakeAuth(),
      FieldValue,
      Timestamp: FakeTimestamp,
      HttpsError,
      randomInt: (n) => 3 % n,
      now: () => new Date(clock.t),
    });
    seedWorld(db);
    seedInvite(db, "JK72P4", { expiresAt: new FakeTimestamp(hoursFromNow(47)) });
    return { db, fns, clock };
  }
  const anon = (ip) => ({ ipHash: membership.helpers.hashIp(ip) });
  const fail = (fns, ctx) => fns.checkInviteCode({ code: "NOPE22" }, ctx);

  test("5 failures, then the 6th attempt is refused, even with the right code", async () => {
    const { fns } = limited();
    for (let i = 0; i < 5; i++) assert.deepEqual(await fail(fns, as("u1")), { valid: false });
    await rejects(fail(fns, as("u1")), "resource-exhausted");
    await rejects(fns.checkInviteCode({ code: "JK72P4" }, as("u1")), "resource-exhausted");
  });

  test("the refusal carries a plain message", async () => {
    const { fns } = limited();
    for (let i = 0; i < 5; i++) await fail(fns, as("u1"));
    await assert.rejects(fail(fns, as("u1")), (e) => /Too many wrong invite codes/.test(e.message));
  });

  test("a success clears the count", async () => {
    const { db, fns } = limited();
    for (let i = 0; i < 4; i++) await fail(fns, as("u1"));
    assert.equal((await fns.checkInviteCode({ code: "JK72P4" }, as("u1"))).valid, true);
    assert.equal(db.read("inviteAttempts", "uid_u1"), undefined);
    for (let i = 0; i < 5; i++) assert.deepEqual(await fail(fns, as("u1")), { valid: false });
    await rejects(fail(fns, as("u1")), "resource-exhausted");
  });

  test("the window expires: 15 minutes after the first failure the caller may try again", async () => {
    const { fns, clock } = limited();
    for (let i = 0; i < 5; i++) await fail(fns, as("u1"));
    clock.t += 14 * MINUTE;
    await rejects(fail(fns, as("u1")), "resource-exhausted");
    clock.t += 1 * MINUTE;
    assert.deepEqual(await fail(fns, as("u1")), { valid: false });
  });

  test("two different callers do not affect each other (uids and IPs)", async () => {
    const { fns } = limited();
    for (let i = 0; i < 5; i++) await fail(fns, as("u1"));
    for (let i = 0; i < 5; i++) await fail(fns, anon("10.0.0.1"));
    await rejects(fail(fns, as("u1")), "resource-exhausted");
    await rejects(fail(fns, anon("10.0.0.1")), "resource-exhausted");
    assert.deepEqual(await fail(fns, as("u2")), { valid: false });
    assert.deepEqual(await fail(fns, anon("10.0.0.2")), { valid: false });
  });

  test("a different callable for the same caller shares the count", async () => {
    const { db, fns } = limited();
    db.seed("users", "removed", { role: "assistant", status: "deactivated", facilityIds: [], facilities: [] });
    for (let i = 0; i < 3; i++) await fail(fns, as("removed"));
    await rejects(fns.joinFacilityWithInvite({ code: "NOPE22" }, as("removed")), "failed-precondition");
    await rejects(fns.joinWithInvite({ code: "NOPE22", fullName: "Neema", phone: "0755 111 222" }, as("removed")), "already-exists");
    await rejects(fns.joinFacilityWithInvite({ code: "NOPE22" }, as("removed")), "failed-precondition");
    await rejects(fns.joinFacilityWithInvite({ code: "JK72P4" }, as("removed")), "resource-exhausted");
    assert.equal(db.read("users", "removed").facilityIds.length, 0, "refused before anything was written");
  });

  test("joinWithInvite counts a wrong code, and a successful join clears the count", async () => {
    const { db, fns } = limited();
    const join = (code) => fns.joinWithInvite({ code, fullName: "Neema Joseph", phone: "0755 111 222" }, as("newbie"));
    for (let i = 0; i < 4; i++) await rejects(join("NOPE22"), "failed-precondition");
    assert.equal(db.read("inviteAttempts", "uid_newbie").failures, 4);
    await join("JK72P4");
    assert.equal(db.read("inviteAttempts", "uid_newbie"), undefined);
  });

  test("other refusals (not a code problem) are not counted", async () => {
    const { db, fns } = limited();
    for (let i = 0; i < 6; i++) {
      await rejects(fns.joinFacilityWithInvite({ code: "JK72P4" }, as("assistant")), "failed-precondition");
    }
    assert.equal(db.read("inviteAttempts", "uid_assistant"), undefined);
  });

  test("the IP is stored only as a hash", async () => {
    const { db, fns } = limited();
    await fail(fns, anon("196.249.1.2"));
    const ids = db.all("inviteAttempts");
    assert.equal(ids.length, 1);
    assert.equal(JSON.stringify([ids, db.read("inviteAttempts", ids[0])]).includes("196.249"), false);
    assert.match(membership.helpers.hashIp("196.249.1.2"), /^[0-9a-f]{64}$/);
    assert.equal(membership.helpers.hashIp(undefined), null);
  });

  test("index.js passes a hash of rawRequest.ip to checkInviteCode", async () => {
    const index = loadIndexWithFakes(FakeAuth);
    index.reset();
    const call = () => index.exported.checkInviteCode.run({ data: { code: "NOPE22" }, rawRequest: { ip: "41.59.0.9" } });
    for (let i = 0; i < 5; i++) assert.deepEqual(await call(), { valid: false });
    await rejects(call(), "resource-exhausted");
    const ids = index.db.all("inviteAttempts");
    assert.deepEqual(ids, [`ip_${membership.helpers.hashIp("41.59.0.9")}`]);
  });
});

// ======================================================================
// RW2b2: "Other" carries the owner's own words for the facility type
// (typeDetail), stored next to type. Every other type ignores it.
const RW2B2 = {};

describe("RW2b2: cleanTypeDetail", RW2B2, () => {
  const clean = (type, value) => membership.helpers.cleanTypeDetail(type, value, (m) => new HttpsError("invalid-argument", m));
  const refused = (type, value) =>
    assert.throws(() => clean(type, value), (e) => e.code === "invalid-argument", `${JSON.stringify(value)} should be refused`);

  test("a valid detail is kept, trimmed", () => {
    assert.equal(clean("Other", "Pet shop & feeds"), "Pet shop & feeds");
    assert.equal(clean("Other", "  Dairy co-op, St. Mary's 2  "), "Dairy co-op, St. Mary's 2");
    assert.equal(clean("Other", "Duka la mifugo"), "Duka la mifugo");
    assert.equal(clean("Other", "ab"), "ab");
    assert.equal(clean("Other", "a".repeat(40)), "a".repeat(40));
  });

  test("too short, too long and bad characters are refused", () => {
    for (const v of ["", "   ", "a", " a ", "a".repeat(41), "Pet/shop", "<b>x</b>", "Shop!", "x\ny", 7, true, {}]) refused("Other", v);
  });

  test("absent with Other stores nothing (older apps send no detail)", () => {
    assert.equal(clean("Other", undefined), null);
    assert.equal(clean("Other", null), null);
  });

  test("present but the type is not Other: ignored, even when it would be invalid", () => {
    for (const type of ["Agrovet", "Vet Clinic", "Vet Hospital", "Ambulatory Vet"]) {
      assert.equal(clean(type, "Pet shop"), null, type);
      assert.equal(clean(type, "!"), null, type);
    }
  });
});

describe("RW2b2: typeDetail is stored and returned", RW2B2, () => {
  const other = (typeDetail) => ({ name: "Mwanza Pets", type: "Other", typeDetail });

  test("registerOwner stores it on the facility and on the profile's copy", async () => {
    const { db, fns } = setup();
    const r = await fns.registerOwner(validOwner({ facilities: [other("  Pet shop "), { name: "Ukuli", type: "Agrovet", typeDetail: "Ignored" }] }), as("o1"));
    const [pets, agro] = r.facilities;
    assert.deepEqual(Object.keys(pets).sort(), ["facilityId", "name", "type", "typeDetail"]);
    assert.equal(pets.typeDetail, "Pet shop");
    assert.equal(db.read("facilities", pets.facilityId).typeDetail, "Pet shop");
    assert.deepEqual(Object.keys(agro).sort(), ["facilityId", "name", "type"]);
    assert.equal("typeDetail" in db.read("facilities", agro.facilityId), false);
    assert.deepEqual(db.read("users", "o1").facilities, r.facilities);
  });

  test("registerOwner refuses a bad detail and creates nothing", async () => {
    const { db, fns } = setup();
    await rejects(fns.registerOwner(validOwner({ facilities: [other("x")] }), as("o1")), "invalid-argument");
    await rejects(fns.registerOwner(validOwner({ facilities: [other("Pets <3")] }), as("o1")), "invalid-argument");
    assert.equal(db.read("users", "o1"), undefined);
    assert.equal(db.all("facilities").length, 0);
  });

  test("addFacility stores it; another type ignores it", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    const e = await fns.addFacility(other("Mobile clinic"), as("owner"));
    assert.equal(e.typeDetail, "Mobile clinic");
    assert.equal(db.read("facilities", e.facilityId).typeDetail, "Mobile clinic");
    assert.deepEqual(db.read("users", "owner").facilities[1], e);
    const v = await fns.addFacility({ name: "Vet", type: "Vet Clinic", typeDetail: "Nope" }, as("owner"));
    assert.equal("typeDetail" in v, false);
    assert.equal("typeDetail" in db.read("facilities", v.facilityId), false);
    await rejects(fns.addFacility(other("a".repeat(41)), as("owner")), "invalid-argument");
  });

  test("an unknown type is still refused, with or without a detail", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    await rejects(fns.addFacility({ name: "X", type: "Pharmacy", typeDetail: "Pharmacy" }, as("owner")), "invalid-argument");
    await rejects(fns.registerOwner(validOwner({ facilities: [{ name: "X", type: "Ambulatory services" }] }), as("o1")), "invalid-argument");
  });

  test("the invite carries it: checkInviteCode and both redeem results return it", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    db.seed("facilities", "F1", { name: "Ukuli", type: "Other", typeDetail: "Pet shop", code: "AAAA1111", createdBy: "owner" });
    const { code } = await fns.createInviteCode({ facilityId: "F1" }, as("owner"));
    assert.equal(db.read("inviteCodes", code).facilityTypeDetail, "Pet shop");
    assert.deepEqual(await fns.checkInviteCode({ code }), {
      valid: true, facilityName: "Ukuli", facilityType: "Other", facilityTypeDetail: "Pet shop",
    });
    const joined = await fns.joinWithInvite({ code, fullName: "Ms. Neema", phone: "0712 345 678" }, as("newbie"));
    assert.deepEqual(joined, { facilityName: "Ukuli", facilityType: "Other", facilityTypeDetail: "Pet shop" });
    assert.equal(db.read("users", "newbie").facilities[0].typeDetail, "Pet shop");

    seedInvite(db, "RJ22P4", { facilityType: "Other", facilityTypeDetail: "Pet shop" });
    db.seed("users", "loner", { role: "assistant", status: "deactivated", facilityIds: [], facilities: [] });
    const rejoined = await fns.joinFacilityWithInvite({ code: "RJ22P4" }, as("loner"));
    assert.deepEqual(rejoined, { facilityName: "Ukuli", facilityType: "Other", facilityTypeDetail: "Pet shop" });
  });

  test("facilities without typeDetail still work exactly as before", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    db.seed("facilities", "F1", { name: "Ukuli", type: "Ambulatory Vet", code: "AAAA1111", createdBy: "owner" });
    const { code } = await fns.createInviteCode({ facilityId: "F1" }, as("owner"));
    assert.equal("facilityTypeDetail" in db.read("inviteCodes", code), false);
    assert.deepEqual(await fns.checkInviteCode({ code }), { valid: true, facilityName: "Ukuli", facilityType: "Ambulatory Vet" });
    const r = await fns.syncFacilityDetails({ facilityId: "F1" }, as("owner"));
    assert.equal(r.updated, 3);
    assert.deepEqual(db.read("users", "owner").facilities[0], entry("F1", "Ukuli", "Ambulatory Vet"));
  });

  test("an edit's detail reaches every member's copy; changing away from Other removes it", async () => {
    const { db, fns } = setup();
    seedWorld(db);
    db.seed("facilities", "F1", { name: "Ukuli", type: "Other", typeDetail: "Pet shop", code: "AAAA1111", createdBy: "owner" });
    assert.equal((await fns.syncFacilityDetails({ facilityId: "F1" }, as("owner"))).updated, 3);
    for (const uid of ["owner", "coadmin", "assistant"]) assert.equal(db.read("users", uid).facilities[0].typeDetail, "Pet shop", uid);
    db.seed("facilities", "F1", { name: "Ukuli", type: "Other", typeDetail: "Pet clinic", code: "AAAA1111", createdBy: "owner" });
    assert.equal((await fns.syncFacilityDetails({ facilityId: "F1" }, as("owner"))).updated, 3);
    assert.equal(db.read("users", "owner").facilities[0].typeDetail, "Pet clinic");
    db.seed("facilities", "F1", { name: "Ukuli", type: "Agrovet", code: "AAAA1111", createdBy: "owner" });
    assert.equal((await fns.syncFacilityDetails({ facilityId: "F1" }, as("owner"))).updated, 3);
    assert.deepEqual(db.read("users", "owner").facilities[0], F1);
  });
});
