// BE1b-2 (BACKEND_AUDIT finding 13): the app and the server must name a
// day's summary document the same way. The server files by the East Africa
// day (functions/day_key.js); the app passes its local dates, which are EAT
// on a device in Tanzania. Both are tested against ONE table,
// test/fixtures/day_key_cases.json: functions/test/triggers.test.js checks
// the server's key from the UTC instant, this file checks the app's key from
// the wall clock a Tanzanian device shows at that instant.

import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:vetbiz_pro/utils/summary_day_key.dart';

void main() {
  final table = jsonDecode(File('test/fixtures/day_key_cases.json').readAsStringSync()) as Map<String, dynamic>;
  final cases = (table['cases'] as List).cast<Map<String, dynamic>>();

  test('the shared table has the boundary cases', () {
    expect(cases.length, greaterThanOrEqualTo(5));
  });

  for (final c in cases) {
    test('${c['label']}: the app files it under ${c['key']}, as the server does', () {
      // What the device shows (no zone suffix: a local DateTime).
      final wallClock = DateTime.parse(c['eat'] as String);
      expect(summaryDayKey(wallClock), c['key']);

      // The table's own column: the wall clock is the UTC instant plus 3 h.
      final eat = DateTime.parse(c['utc'] as String).add(const Duration(hours: 3));
      expect([eat.year, eat.month, eat.day, eat.hour, eat.minute],
          [wallClock.year, wallClock.month, wallClock.day, wallClock.hour, wallClock.minute]);
    });
  }

  // Eight copies of this formatter used to live in the screens and services
  // that read summaries; a new copy could drift from the server's key.
  test('summary ids are built only by summaryDayKey', () {
    const pattern = "padLeft(4, '0')";
    // group_by_day.dart: a list's day headers, an in-memory key, not a
    // summary document id.
    const allowed = {'lib/utils/summary_day_key.dart', 'lib/widgets/phone_list/group_by_day.dart'};
    final offenders = Directory('lib')
        .listSync(recursive: true)
        .whereType<File>()
        .where((f) => f.path.endsWith('.dart'))
        .where((f) => !allowed.contains(f.path.replaceAll(r'\', '/')))
        .where((f) => f.readAsStringSync().contains(pattern))
        .map((f) => f.path)
        .toList();
    expect(offenders, isEmpty);
  });
}
