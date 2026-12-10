"use strict";

// The membership functions and the app have to agree on THREE things, and a
// mismatch fails quietly - registration just gets slow, or errors with a
// vague "not found":
//
//   1. which functions exist,
//   2. which region they run in (next to the database - africa-south1 - so the
//      several database round trips each makes stay local), and
//   3. that every place the app calls them uses that region.
//
// This is what went wrong before: the functions ran in us-central1, the
// database is in africa-south1, and every call crossed continents.
//
// Reads the real index.js and the real Dart source; needs no emulator.

const { test } = require("node:test");
const assert = require("node:assert");
const { installTestClock } = require("./test_clock");
installTestClock();
const fs = require("node:fs");
const path = require("node:path");

process.env.GCLOUD_PROJECT = process.env.GCLOUD_PROJECT || "demo-endpoints-test";
const exported = require("../index.js");

const LIB = path.join(__dirname, "..", "..", "lib");
const membershipDart = fs.readFileSync(path.join(LIB, "services", "membership_service.dart"), "utf8");

const calledByApp = [...membershipDart.matchAll(/_call\('(\w+)'/g)].map((m) => m[1]);
const appRegion = (membershipDart.match(/kMembershipFunctionsRegion\s*=\s*'([^']+)'/) || [])[1];

function dartFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? dartFiles(p) : p.endsWith(".dart") ? [p] : [];
  });
}

test("the app asks for functions, and says which region", () => {
  assert.ok(calledByApp.length >= 8, `expected the app to call the 8 membership functions, found ${calledByApp.length}`);
  assert.ok(appRegion, "kMembershipFunctionsRegion is missing from membership_service.dart");
});

test("every function the app calls exists on the server, as a 2nd-gen callable in the SAME region", () => {
  for (const name of calledByApp) {
    const fn = exported[name];
    assert.ok(fn, `the app calls "${name}", but index.js doesn't export it`);
    const endpoint = fn.__endpoint;
    assert.strictEqual(endpoint.platform, "gcfv2", `${name} must be 2nd gen (africa-south1 has no 1st gen)`);
    assert.ok(endpoint.callableTrigger, `${name} must be a callable`);
    assert.deepStrictEqual(endpoint.region, [appRegion], `${name} runs in ${JSON.stringify(endpoint.region)}, the app calls ${appRegion}`);
  }
});

test("nothing in the app calls a membership function without the region", () => {
  const offenders = [];
  for (const file of dartFiles(LIB)) {
    const src = fs.readFileSync(file, "utf8");
    // The default FirebaseFunctions.instance is us-central1.
    for (const name of calledByApp) {
      if (src.includes(`FirebaseFunctions.instance.httpsCallable('${name}')`)) offenders.push(`${path.relative(LIB, file)} -> ${name}`);
    }
    // And any instanceFor(...) that doesn't pass a region.
    for (const m of src.matchAll(/FirebaseFunctions\.instanceFor\(([^)]*)\)/g)) {
      if (!/region\s*:/.test(m[1])) offenders.push(`${path.relative(LIB, file)} -> instanceFor(${m[1].trim()}) has no region`);
    }
  }
  assert.deepStrictEqual(offenders, [], "these would call the wrong region:\n  " + offenders.join("\n  "));
});

// BE1b-3: wipe and the two deletes moved to 2nd gen in africa-south1, with
// the same names (the us-central1 copies stay deployed until apps update).
// BE1b-4: the last two 1st-gen callables moved the same way, so no function
// in index.js is 1st gen any more.
const ACCOUNT_CALLABLES = { platformRemoveUser: "platform_admin/user_detail_screen.dart", revokeAllSessions: "settings/manage_account_screen.dart" };

test("platformRemoveUser and revokeAllSessions are 2nd-gen callables in the app's region", () => {
  for (const name of Object.keys(ACCOUNT_CALLABLES)) {
    const endpoint = exported[name].__endpoint;
    assert.strictEqual(endpoint.platform, "gcfv2", `${name} must be 2nd gen`);
    assert.ok(endpoint.callableTrigger, `${name} must be a callable`);
    assert.deepStrictEqual(endpoint.region, [appRegion], `${name} runs in ${JSON.stringify(endpoint.region)}, the app calls ${appRegion}`);
  }
});

test("the app calls platformRemoveUser and revokeAllSessions in the region, from their screens", () => {
  for (const [name, screen] of Object.entries(ACCOUNT_CALLABLES)) {
    const src = fs.readFileSync(path.join(LIB, "screens", ...screen.split("/")), "utf8");
    assert.ok(
      src.includes(`FirebaseFunctions.instanceFor(region: kMembershipFunctionsRegion).httpsCallable('${name}')`),
      `${screen} must call ${name} through instanceFor(region: kMembershipFunctionsRegion)`
    );
  }
});

test("no function is 1st gen, and the app never uses the default (us-central1) instance", () => {
  const v1 = Object.entries(exported).filter(([, fn]) => fn.__endpoint && fn.__endpoint.platform !== "gcfv2").map(([n]) => n);
  assert.deepStrictEqual(v1, [], "1st-gen functions left in index.js");
  const offenders = dartFiles(LIB).filter((f) => /FirebaseFunctions\.instance\b(?!For)/.test(fs.readFileSync(f, "utf8")));
  assert.deepStrictEqual(offenders.map((f) => path.relative(LIB, f)), [], "these call us-central1 through FirebaseFunctions.instance");
});

const DELETION_CALLABLES = ["wipeFacilityData", "deleteFacility", "deleteOwnFacility"];

test("wipe and delete are 2nd-gen callables in the app's region, with a long timeout", () => {
  for (const name of DELETION_CALLABLES) {
    const endpoint = exported[name].__endpoint;
    assert.strictEqual(endpoint.platform, "gcfv2", `${name} must be 2nd gen`);
    assert.ok(endpoint.callableTrigger, `${name} must be a callable`);
    assert.deepStrictEqual(endpoint.region, [appRegion], `${name} runs in ${JSON.stringify(endpoint.region)}, the app calls ${appRegion}`);
    assert.ok(endpoint.timeoutSeconds >= 120, `${name}: timeout ${endpoint.timeoutSeconds}`);
  }
});

test("the app calls wipe and delete only through FacilityDeletionService, in the region", () => {
  const service = fs.readFileSync(path.join(LIB, "services", "facility_deletion_service.dart"), "utf8");
  assert.ok(/instanceFor\(region:\s*kMembershipFunctionsRegion\)/.test(service), "facility_deletion_service.dart must use kMembershipFunctionsRegion");
  const offenders = [];
  for (const file of dartFiles(LIB)) {
    const src = fs.readFileSync(file, "utf8");
    if (file.endsWith("facility_deletion_service.dart")) continue;
    for (const name of DELETION_CALLABLES) if (src.includes(`httpsCallable('${name}')`)) offenders.push(`${path.relative(LIB, file)} -> ${name}`);
  }
  assert.deepStrictEqual(offenders, [], "call these through FacilityDeletionService:\n  " + offenders.join("\n  "));
});

// E4b2 (callables_review.md W1, W2): two leftovers from before the membership
// functions, never called by the app. sendAssistantCredentials checked nothing
// (anyone could make the project's Gmail send mail to any address);
// removeAssistant deleted an Auth account with no permission check when the
// profile was missing. Deleted, and must stay deleted.
test("the unsafe leftovers are not exported: sendAssistantCredentials, removeAssistant", () => {
  for (const name of ["sendAssistantCredentials", "removeAssistant"]) {
    assert.strictEqual(exported[name], undefined, `index.js still exports ${name}`);
  }
});

// E4b2 (W5): the operator console's deactivate / reactivate wrote `status`
// itself, which left the person's sign-in on. It must ask the server.
test("the operator console does not write a user's status itself: platformSetUserStatus", () => {
  const screen = fs.readFileSync(path.join(LIB, "screens", "platform_admin", "user_detail_screen.dart"), "utf8");
  assert.ok(!/\.update\(\{[^}]*Fields\.status\s*:/s.test(screen), "user_detail_screen.dart still writes Fields.status");
  assert.ok(screen.includes(".platformSetUserStatus("), "user_detail_screen.dart does not call platformSetUserStatus");
  assert.ok(calledByApp.includes("platformSetUserStatus"), "membership_service.dart does not call platformSetUserStatus");
});

// ---------------------------------------------------------------------------
// Constants the app and the server both know (Phase 2 spec, section 6). Read
// from the real Dart source as text, like the region above.

const { helpers } = require("../membership.js");
const membershipJs = fs.readFileSync(path.join(__dirname, "..", "membership.js"), "utf8");
const readDart = (...parts) => fs.readFileSync(path.join(LIB, ...parts), "utf8");

// The stored keys of a Dart enum written as `name('key'),`.
const enumKeys = (src, enumName) => {
  const body = (src.match(new RegExp(String.raw`enum ${enumName}\s*\{([\s\S]*?);`)) || [])[1] || "";
  return [...body.matchAll(/\w+\('([^']+)'\)/g)].map((m) => m[1]).sort();
};

test("invite code length and alphabet match AppRules", () => {
  const rules = readDart("config", "app_rules.dart");
  const appLength = Number((rules.match(/inviteCodeLength\s*=\s*(\d+)/) || [])[1]);
  const appAlphabet = (rules.match(/inviteAlphabet\s*=\s*'([^']+)'/) || [])[1];
  assert.strictEqual(appLength, helpers.INVITE_CODE_LENGTH, "AppRules.inviteCodeLength differs from INVITE_CODE_LENGTH");
  assert.strictEqual(appAlphabet, helpers.INVITE_ALPHABET, "AppRules.inviteAlphabet differs from INVITE_ALPHABET");
});

test("UserRole keys are the roles the server writes", () => {
  const appRoles = enumKeys(readDart("data", "user_role.dart"), "UserRole");
  const serverRoles = [...new Set([...membershipJs.matchAll(/\brole:\s*"([a-z_]+)"/g)].map((m) => m[1]))].sort();
  assert.ok(serverRoles.length > 0, "found no role writes in membership.js");
  assert.deepStrictEqual(appRoles, serverRoles);
});

test("UserStatus keys are the statuses the server writes or moves between", () => {
  const appStatuses = enumKeys(readDart("data", "user_status.dart"), "UserStatus");
  const written = [...membershipJs.matchAll(/\bstatus:\s*"([a-z_]+)"/g)].map((m) => m[1]);
  const transitions = [...membershipJs.matchAll(/\b(?:from|to):\s*"([a-z_]+)"/g)].map((m) => m[1]);
  const serverStatuses = [...new Set([...written, ...transitions])].sort();
  assert.ok(serverStatuses.length > 0, "found no status writes in membership.js");
  assert.deepStrictEqual(appStatuses, serverStatuses);
});

test("MembershipHistoryAction matches STATUS_ACTIONS: requests and stored history keys", () => {
  // Both sides read as text; each must parse, or the comparison would pass
  // on two empty lists and hide the drift it is here to catch.
  const block = mustFind(membershipJs, /const STATUS_ACTIONS = \{([\s\S]*?)\n\};/, "membership.js");
  const server = [...block.matchAll(/(\w+):\s*\{[^}]*\bhistory:\s*"([a-z_]+)"/g)].map((m) => `${m[1]} -> ${m[2]}`).sort();
  assert.ok(server.length > 0, "could not read any action from STATUS_ACTIONS in membership.js");

  const dart = readDart("data", "membership_history_action.dart");
  const body = mustFind(dart, /enum MembershipHistoryAction\s*\{([\s\S]*?);/, "membership_history_action.dart");
  const app = [...body.matchAll(/\w+\('([^']+)',\s*'([^']+)'\)/g)].map((m) => `${m[1]} -> ${m[2]}`).sort();
  assert.ok(app.length > 0, "could not read any value of MembershipHistoryAction");

  assert.deepStrictEqual(app, server);
});

// ---------------------------------------------------------------------------
// Business numbers the app shares with the server and the rules (Phase 2,
// step 2C). Both sides are read as text. Each value MUST be found: a test
// that passes because a pattern stopped matching would hide exactly the
// drift it is here to catch, so a missing value fails with what was looked for.

const indexJs = fs.readFileSync(path.join(__dirname, "..", "index.js"), "utf8");
const rulesText = fs.readFileSync(path.join(__dirname, "..", "..", "firestore.rules"), "utf8");
const appRules = readDart("config", "app_rules.dart");
const appRanges = readDart("config", "app_ranges.dart");

// The first capture group of `re` in `src`, or a failed assertion naming the
// file and the pattern.
function mustFind(src, re, where) {
  const m = src.match(re);
  assert.ok(m && m[1] !== undefined, `could not find ${re} in ${where} - was it renamed or moved?`);
  return m[1];
}

// "48 * 60 * 60 * 1000" -> 172800000 (digits and * only, so no eval).
function product(expr, where) {
  assert.ok(/^[\d\s*]+$/.test(expr), `${where}: expected a product of numbers, found "${expr}"`);
  return expr.split("*").reduce((acc, n) => acc * Number(n.trim()), 1);
}

test("grace period: AppRules = firestore.rules isSubscriptionLocked = functions/index.js", () => {
  const app = Number(mustFind(appRules, /gracePeriodDays\s*=\s*(\d+)\s*;/, "lib/config/app_rules.dart"));
  const fnBody = mustFind(rulesText, /function isSubscriptionLocked\([^)]*\)\s*\{([\s\S]*?)\n\s*\}/, "firestore.rules");
  const ruleValues = [...fnBody.matchAll(/duration\.value\(\s*(\d+)\s*,\s*'d'\s*\)/g)].map((m) => Number(m[1]));
  assert.ok(ruleValues.length > 0, "found no duration.value(N, 'd') inside isSubscriptionLocked in firestore.rules");
  const server = Number(mustFind(indexJs, /const kGracePeriodDays\s*=\s*(\d+)\s*;/, "functions/index.js"));
  for (const r of ruleValues) {
    assert.strictEqual(r, app, `grace period differs: app ${app} days, firestore.rules ${r} days`);
  }
  assert.strictEqual(server, app, `grace period differs: app ${app} days, functions/index.js ${server} days`);
});

test("invite validity: AppRules.inviteValidity = membership.js INVITE_VALIDITY_MS", () => {
  const appHours = Number(mustFind(appRules, /inviteValidity\s*=\s*Duration\(\s*hours:\s*(\d+)\s*\)/, "lib/config/app_rules.dart"));
  const serverMs = product(mustFind(membershipJs, /const INVITE_VALIDITY_MS\s*=\s*([\d\s*]+);/, "functions/membership.js"), "INVITE_VALIDITY_MS");
  assert.strictEqual(appHours * 60 * 60 * 1000, serverMs,
    `invite validity differs: app ${appHours} h (${appHours * 3600000} ms), server ${serverMs} ms (${serverMs / 3600000} h)`);
});

test("trash retention: AppRules = functions/index.js TRASH_RETENTION_DAYS", () => {
  const app = Number(mustFind(appRules, /trashRetentionDays\s*=\s*(\d+)\s*;/, "lib/config/app_rules.dart"));
  const server = Number(mustFind(indexJs, /const TRASH_RETENTION_DAYS\s*=\s*(\d+)\s*;/, "functions/index.js"));
  assert.strictEqual(app, server, `trash retention differs: app ${app} days, server ${server} days`);
});

test("subscription attention window: AppRules = functions/index.js kAttentionThresholdDays", () => {
  const app = Number(mustFind(appRules, /subscriptionAttentionDays\s*=\s*(\d+)\s*;/, "lib/config/app_rules.dart"));
  const server = Number(mustFind(indexJs, /const kAttentionThresholdDays\s*=\s*(\d+)\s*;/, "functions/index.js"));
  assert.strictEqual(app, server, `attention window differs: app ${app} days, server ${server} days`);
});

test("archive cutoff: AppRanges.archiveCutoffDays = functions/index.js ARCHIVE_AFTER_DAYS", () => {
  const app = Number(mustFind(appRanges, /archiveCutoffDays\s*=\s*(\d+)\s*;/, "lib/config/app_ranges.dart"));
  const server = Number(mustFind(indexJs, /const ARCHIVE_AFTER_DAYS\s*=\s*(\d+)\s*;/, "functions/index.js"));
  assert.strictEqual(app, server, `archive cutoff differs: app ${app} days, server ${server} days`);
});

test("facility limit fallback: AppRules = membership.js DEFAULT_MAX_FACILITIES", () => {
  const app = Number(mustFind(appRules, /defaultMaxFacilitiesPerAdmin\s*=\s*(\d+)\s*;/, "lib/config/app_rules.dart"));
  const server = Number(mustFind(membershipJs, /const DEFAULT_MAX_FACILITIES\s*=\s*(\d+)\s*;/, "functions/membership.js"));
  assert.strictEqual(app, server, `facility limit fallback differs: app ${app}, server ${server}`);
});

test("trial length fallback: AppRules = membership.js DEFAULT_TRIAL_DAYS", () => {
  const app = Number(mustFind(appRules, /defaultTrialDays\s*=\s*(\d+)\s*;/, "lib/config/app_rules.dart"));
  const server = Number(mustFind(membershipJs, /const DEFAULT_TRIAL_DAYS\s*=\s*(\d+)\s*;/, "functions/membership.js"));
  assert.strictEqual(app, server, `trial length fallback differs: app ${app} days, server ${server} days`);
});
