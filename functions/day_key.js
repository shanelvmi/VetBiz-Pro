"use strict";

// BE1b-2 (BACKEND_AUDIT finding 13). The day a record is filed under.
//
// The facilities are in Tanzania, and a working day there runs from 00:00 to
// 24:00 East Africa Time (Africa/Dar_es_Salaam, UTC+3, no daylight saving).
// Keys used to be the UTC date (toISOString), so anything between 00:00 and
// 03:00 EAT - a sale at 01:00 - landed on the day before, while the app reads
// by the local day. Every day key the server builds goes through here.
//
// The app builds the same key from the device's local date
// (lib/utils/summary_day_key.dart), which is EAT on a device in Tanzania.
// Both sides are tested against one table: test/fixtures/day_key_cases.json.
//
// A fixed offset, not a time-zone library: EAT has had no daylight saving
// since 1960, and trialExpiry already reckons in EAT the same way.

const EAT_OFFSET_MS = 3 * 60 * 60 * 1000;

/** "YYYY-MM-DD" of the East Africa day containing [when] (a Date or a Firestore Timestamp). */
function dayKeyEAT(when) {
  const date = when && typeof when.toDate === "function" ? when.toDate() : when;
  return new Date(date.getTime() + EAT_OFFSET_MS).toISOString().slice(0, 10);
}

module.exports = { dayKeyEAT, EAT_OFFSET_MS };
