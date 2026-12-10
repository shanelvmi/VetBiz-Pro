"use strict";

// BE1c-3b: no functions test depends on the real date. On 2026-12-10 the
// suite gave 340/349: tests built events from fixed times while the code
// read the real clock (the 6-hour event window), so they passed only on the
// day they were written. Every test file now installs the shared clock
// (test_clock.js) before it reads the time; this file fails for one that
// doesn't, so a new file cannot bring the real clock back silently.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { installTestClock } = require("./test_clock");
installTestClock();
const fs = require("node:fs");
const path = require("node:path");

const DIR = __dirname;

/// Test files that may skip the shared clock, each with why. Empty: every
/// file installs it (it costs nothing, and the code under test reads the
/// clock in places a file's author may not expect, e.g. isTooOld). An entry
/// needs a reason that the file and everything it loads never read the time.
const ALLOWED = {};

// Built from pieces so this file's own text does not match.
const INSTALL = new RegExp(["^\\s*(const \\w+ = )?", "installTestClock", "\\("].join(""));
const REAL_CLOCK = new RegExp(["Date", "\\.now\\(", "|new ", "Date\\(\\)", "|\\b", "Date\\(\\)"].join(""));

const testFiles = () => fs.readdirSync(DIR).filter((f) => f.endsWith(".test.js")).sort();

test("every test file installs the shared clock before it reads the time", () => {
  const missing = [];
  const late = [];
  for (const file of testFiles()) {
    if (ALLOWED[file]) continue;
    const lines = fs.readFileSync(path.join(DIR, file), "utf8").split(/\r?\n/);
    const code = (l) => !/^\s*\/\//.test(l);
    const install = lines.findIndex((l) => code(l) && INSTALL.test(l));
    if (install < 0) {
      missing.push(file);
      continue;
    }
    const firstRead = lines.findIndex((l) => code(l) && REAL_CLOCK.test(l));
    if (firstRead >= 0 && firstRead < install) late.push(`${file}:${firstRead + 1}`);
  }
  assert.deepEqual(missing, [], "add installTestClock() from ./test_clock at the top (see test_clock.js)");
  assert.deepEqual(late, [], "the time is read before installTestClock()");
});

test("every test file is in npm test (a file left out never runs)", () => {
  const script = JSON.parse(fs.readFileSync(path.join(DIR, "..", "package.json"), "utf8")).scripts.test;
  const listed = new Set(script.split(/\s+/).filter((w) => w.startsWith("test/")).map((w) => w.slice("test/".length)));
  assert.deepEqual(testFiles().filter((f) => !listed.has(f)), []);
});

test("the allow-list names real files, each with a reason", () => {
  for (const [file, why] of Object.entries(ALLOWED)) {
    assert.ok(fs.existsSync(path.join(DIR, file)), file);
    assert.ok(typeof why === "string" && why.length > 20, `${file}: say why`);
  }
});

test("the guard catches a file that reads the real clock without the helper", () => {
  // The two patterns, on lines as a test would write them.
  assert.ok(REAL_CLOCK.test("const t = " + "Date" + ".now() - 1;"));
  assert.ok(REAL_CLOCK.test("const d = new " + "Date" + "();"));
  assert.ok(!REAL_CLOCK.test("const d = new Date(iso);"));
  assert.ok(INSTALL.test("const testClock = " + "installTestClock" + "();"));
  assert.ok(INSTALL.test("installTestClock" + "(Date.parse(cases.now));"));
});
