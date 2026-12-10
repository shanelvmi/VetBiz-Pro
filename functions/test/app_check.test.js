"use strict";

// BE1c-1: App Check on the 16 callables, "monitor first, enforce later"
// (BACKEND_AUDIT finding 7, docs/APP_CHECK.md).
//   - As shipped (APP_CHECK_ENFORCE false): every callable still runs for a
//     call that carries no App Check token.
//   - With the constant flipped to true (a separate copy of index.js, never
//     deployed): a call without a token is refused before any handler runs;
//     a call with one goes through.
//
// The calls go through each function's real HTTP handler (token checks and
// all), not .run(), which skips them. Offline: the framework's emulator mode
// (skipTokenVerification) decodes tokens without asking Google, so a test
// can sign a caller in with an unsigned token. Set before anything loads
// firebase-functions, which reads it once.
process.env.FIREBASE_DEBUG_MODE = "true";
process.env.FIREBASE_DEBUG_FEATURES = JSON.stringify({ skipTokenVerification: true });

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { installTestClock } = require("./test_clock");
installTestClock();
const fs = require("node:fs");
const path = require("node:path");
const { loadIndexWithFakes } = require("./fake_admin");

class FakeAuth {
  async revokeRefreshTokens() {}
  async deleteUser() {}
  async updateUser() {}
}

const CALLABLES = [
  "checkInviteCode", "registerOwner", "joinWithInvite", "joinFacilityWithInvite", "addFacility",
  "createInviteCode", "reassignAssistant", "removeAssistantFromFacility", "setAssistantStatus",
  "platformSetUserStatus", "syncFacilityDetails", "revokeAllSessions", "platformRemoveUser",
  "wipeFacilityData", "deleteFacility", "deleteOwnFacility", "rebuildFacilityCounters",
  "rebuildInsightsDays", "getCounterCheck", "manageTrialKeys",
];

const SHIPPED = "const APP_CHECK_ENFORCE = false;";

// An unsigned JWT, which emulator mode decodes without checking.
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const unsignedToken = (sub) => `${b64({ alg: "none" })}.${b64({ sub })}.`;

function fakeRequest({ uid, appCheck, data = {} } = {}) {
  const headers = { "content-type": "application/json" };
  if (uid) headers.authorization = `Bearer ${unsignedToken(uid)}`;
  if (appCheck) headers["x-firebase-appcheck"] = unsignedToken(appCheck);
  return {
    method: "POST",
    url: "/",
    ip: "203.0.113.7",
    headers,
    body: { data },
    header(name) {
      return headers[name.toLowerCase()];
    },
    get(name) {
      return headers[name.toLowerCase()];
    },
  };
}

// Calls the function's HTTP handler and resolves with { status, body }.
function callHttp(fn, req) {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(k, v) {
        this.headers[k.toLowerCase()] = v;
      },
      getHeader(k) {
        return this.headers[k.toLowerCase()];
      },
      set(k, v) {
        this.setHeader(k, v);
        return this;
      },
      status(code) {
        this.statusCode = code;
        return this;
      },
      send(body) {
        resolve({ status: this.statusCode, body });
        return this;
      },
      json(body) {
        return this.send(body);
      },
      end() {
        resolve({ status: this.statusCode, body: undefined });
      },
      write() {
        return true;
      },
      on() {},
    };
    fn(req, res);
  });
}

// The framework's own refusal for a missing token, before the handler.
const refusedByAppCheck = (r) =>
  r.status === 401 && r.body && r.body.error && r.body.error.status === "UNAUTHENTICATED" && r.body.error.message === "Unauthenticated";

// The framework logs every call's token state; quiet during the calls, and
// what it logged kept in [lines]. Caught at the streams: its logger keeps its
// own copy of console from when it loaded.
async function quietly(fn, lines = []) {
  const saved = [process.stdout.write, process.stderr.write];
  const keep = (chunk) => {
    lines.push(...String(chunk).split("\n").filter(Boolean));
    return true;
  };
  process.stdout.write = process.stderr.write = keep;
  try {
    return await fn();
  } finally {
    [process.stdout.write, process.stderr.write] = saved;
  }
}

describe("App Check as shipped (monitor: enforcement off)", () => {
  const index = loadIndexWithFakes(FakeAuth);

  test("the switch ships off, written once", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "index.js"), "utf8");
    assert.equal(src.split(SHIPPED).length - 1, 1);
    assert.match(src, /const CALLABLE_OPTIONS = \{ region: MEMBERSHIP_REGION, enforceAppCheck: APP_CHECK_ENFORCE, consumeAppCheckToken: false \};/);
  });

  test("every onCall in index.js takes its options from the one shared object", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "index.js"), "utf8");
    const uses = [...src.matchAll(/onCall\(([A-Z_]+|\{[^}]*\})/g)].map((m) => m[1]);
    assert.ok(uses.length > 0);
    for (const used of uses) assert.ok(["CALLABLE_OPTIONS", "DELETION_OPTIONS", "TRIAL_KEY_OPTIONS"].includes(used), `onCall(${used}`);
    // BE1c-3: the trial-key callables add only their secret.
    assert.match(src, /const TRIAL_KEY_OPTIONS = \{ \.\.\.CALLABLE_OPTIONS, secrets: \[TRIAL_KEY_SECRET\] \};/);
    assert.match(src, /const DELETION_OPTIONS = \{ \.\.\.CALLABLE_OPTIONS,/);
  });

  test("these are all 20 callables", () => {
    const callables = Object.keys(index.exported).filter((n) => index.exported[n].__endpoint && index.exported[n].__endpoint.callableTrigger);
    assert.deepEqual([...callables].sort(), [...CALLABLES].sort());
  });

  for (const name of CALLABLES) {
    test(`${name} runs with no App Check token`, async () => {
      index.reset();
      const r = await quietly(() => callHttp(index.exported[name], fakeRequest({ uid: "nobody" })));
      // The function's own answer: a result, or one of its own checks.
      assert.ok(!refusedByAppCheck(r) && r.status !== 401, JSON.stringify(r));
    });
  }

  test("checkInviteCode, signed out and with no token, reaches its own checks", async () => {
    index.reset();
    const r = await quietly(() => callHttp(index.exported.checkInviteCode, fakeRequest()));
    assert.ok(!refusedByAppCheck(r), JSON.stringify(r));
  });
});

describe("the token count needs no code of ours (docs/APP_CHECK.md, Logs Explorer)", () => {
  const index = loadIndexWithFakes(FakeAuth);
  const verification = (lines) =>
    lines.map((l) => { try { return JSON.parse(l); } catch (_) { return null; } })
      .find((e) => e && e["logging.googleapis.com/labels"] && e["logging.googleapis.com/labels"]["firebase-log-type"] === "callable-request-verification");

  test("each call logs one callable-request-verification line with verifications.app", async () => {
    index.reset();
    const without = [];
    await quietly(() => callHttp(index.exported.revokeAllSessions, fakeRequest({ uid: "nobody" })), without);
    assert.equal(verification(without).verifications.app, "MISSING");
    const withToken = [];
    await quietly(() => callHttp(index.exported.revokeAllSessions, fakeRequest({ uid: "nobody", appCheck: "1:123:web:abc" })), withToken);
    assert.equal(verification(withToken).verifications.app, "VALID");
  });
});

describe("App Check with APP_CHECK_ENFORCE flipped to true (tested, never deployed)", () => {
  const flipped = loadIndexWithFakes(FakeAuth, {
    transform: (src) => {
      assert.ok(src.includes(SHIPPED));
      return src.replace(SHIPPED, "const APP_CHECK_ENFORCE = true;");
    },
  });

  for (const name of CALLABLES) {
    test(`${name} refuses a call with no App Check token, even signed in`, async () => {
      flipped.reset();
      const r = await quietly(() => callHttp(flipped.exported[name], fakeRequest({ uid: "nobody" })));
      assert.ok(refusedByAppCheck(r), JSON.stringify(r));
    });
  }

  test("a call with a token goes through to the function's own checks", async () => {
    flipped.reset();
    const r = await quietly(() =>
      callHttp(flipped.exported.revokeAllSessions, fakeRequest({ uid: "nobody", appCheck: "1:123:web:abc" })),
    );
    assert.equal(r.status, 200, JSON.stringify(r));
  });
});
