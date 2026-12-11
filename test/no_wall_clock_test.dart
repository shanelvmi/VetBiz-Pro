// HUB3 (7): no test reads the real date. Since 2026-11-10 tests that built
// their dates from the real clock (or from fixed dates the code compared with
// its own real "today") failed by the calendar alone. Tests take their dates
// from test/helpers/test_clock.dart (a fixed moment, which AppClock can be
// made to read); that helper is the only file under test/ allowed to read
// the real clock.
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';

/// The only files allowed to read the real clock, with why.
const _allowed = {
  // The fixed test moment and the one wallClock() for non-date uses.
  'test/helpers/test_clock.dart',
};

// Built from pieces so this file does not match itself.
// BE1c-3b: also Firestore's Timestamp "now" (the real clock in its type) and a
// fake Firestore built without a clock (its server time is the real clock).
final _realClock = RegExp([
  'DateTime', r'\.now\(', '|', 'DateTime', r'\.timestamp\(', '|',
  r'\bTimestamp', r'\.now\(', '|', 'FakeFirebase', r'Firestore\(\)',
].join());

void main() {
  test('no real-clock read (DateTime.now) under test/ outside the clock helper', () {
    final offenders = <String>[];
    for (final file in Directory('test').listSync(recursive: true).whereType<File>()) {
      final path = file.path.replaceAll(r'\', '/');
      if (!path.endsWith('.dart') || _allowed.contains(path)) continue;
      final lines = file.readAsLinesSync();
      for (var i = 0; i < lines.length; i++) {
        if (_realClock.hasMatch(lines[i])) offenders.add('$path:${i + 1}: ${lines[i].trim()}');
      }
    }
    expect(offenders, isEmpty,
        reason: 'read dates from test/helpers/test_clock.dart (testNow, fixTestClock, wallClock, testTimestampNow, testFirestoreClock)');
  });

  test('the allowed helper exists and is the only exception', () {
    for (final path in _allowed) {
      expect(File(path).existsSync(), isTrue, reason: path);
    }
    expect(_allowed, hasLength(1));
  });

  test('BE1c-3b: each real-clock read is caught, the test clock is not', () {
    for (final line in [
      'final t = ${'DateTime'}.now();',
      "'at': ${'Timestamp'}.now(),",
      'final db = ${'FakeFirebase'}Firestore();',
    ]) {
      expect(_realClock.hasMatch(line), isTrue, reason: line);
    }
    for (final line in [
      "'at': testTimestampNow(),",
      'final db = ${'FakeFirebase'}Firestore(clock: testFirestoreClock);',
      'Timestamp.fromDate(testNow)',
    ]) {
      expect(_realClock.hasMatch(line), isFalse, reason: line);
    }
  });
}
