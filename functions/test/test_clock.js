"use strict";

// BE1c-3b: the one clock of the functions tests. Until this, the tests built
// their events from fixed times (2026-12-08T08:00Z) while the code under test
// read the real clock (isTooOld drops an event older than 6 hours by
// Date.now()), so the suite was green on the day it was written and red two
// days later. Now every test file installs this first: Date.now() and
// new Date() (no argument) read one known instant for the whole file, and the
// file builds its event times, trial days and expiries from it. Time moves
// only when a test moves it (advance, set), as a slow commit or a later day.
//
// node:test's mock timers, Date only (setTimeout and setImmediate stay real:
// the fake Firestore and the test runner need them). A Date made before
// install, or with an argument, is an ordinary Date; instanceof still holds.
// test/clock_guard.test.js fails for a test file that doesn't install it.

const { mock } = require("node:test");

/// 12:00 EAT, Tuesday 8 December 2026: the shared Insights fixture's `now`
/// (test/fixtures/insights_cases.json), so its days and these agree.
const TEST_NOW = Date.parse("2026-12-08T09:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/// Fixes the clock at [at] (ms since the epoch; default TEST_NOW) for the
/// rest of the file. Call it at the top of the file, before anything reads
/// the time (a constant built from Date.now() at load time included).
function installTestClock(at = TEST_NOW) {
  mock.timers.enable({ apis: ["Date"], now: at });
  return testClock;
}

const testClock = {
  /// The clock's time, in ms.
  now: () => Date.now(),
  /// The clock's time moved by [ms], as an ISO string (an event's `time`).
  iso: (ms = 0) => new Date(Date.now() + ms).toISOString(),
  /// The clock's time moved by [ms], as a Date.
  at: (ms = 0) => new Date(Date.now() + ms),
  /// Moves the clock on by [ms].
  advance: (ms) => mock.timers.tick(ms),
  /// Puts the clock at [ms] (back to TEST_NOW by default).
  set: (ms = TEST_NOW) => mock.timers.setTime(ms),
};

/// Makes every batch [db] commits take [ms] of the clock while [fn] runs, as
/// a real wipe or sweep takes time. With the clock fixed, a wipe would start
/// and finish at the same instant and have no "during" for a late event.
async function commitsTake(db, ms, fn) {
  const before = db.failCommit;
  db.failCommit = () => testClock.advance(ms);
  try {
    return await fn();
  } finally {
    db.failCommit = before;
  }
}

module.exports = { installTestClock, testClock, commitsTake, TEST_NOW, HOUR, DAY };
