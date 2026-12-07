/// BE1b-2 (BACKEND_AUDIT finding 13): the id of a day's summary document,
/// "YYYY-MM-DD", for the calendar day of [day] as given.
///
/// The server files every summary (dailySummaries, dailyCollections,
/// dailyServiceSummaries, dailyTransactionSummaries, and the 00:00 snapshots)
/// under the East Africa day, UTC+3 (functions/day_key.js, dayKeyEAT). The
/// app passes its own local dates here (today, yesterday, a range picked on
/// screen), and on a device in Tanzania local time IS East Africa Time, so
/// the two agree. Both sides are tested against one table of boundary cases,
/// test/fixtures/day_key_cases.json (test/be1b2_day_key_test.dart and
/// functions/test/triggers.test.js).
///
/// A device set to another time zone reads by its own calendar day, which can
/// be off by a few hours at each end of a range. That is out of scope: the
/// facilities are in Tanzania, and there is no time-zone setting.
String summaryDayKey(DateTime day) =>
    '${day.year.toString().padLeft(4, '0')}-${day.month.toString().padLeft(2, '0')}-${day.day.toString().padLeft(2, '0')}';
