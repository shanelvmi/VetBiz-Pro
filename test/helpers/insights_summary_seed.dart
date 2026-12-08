// BE1c-2b: what the summary triggers write for Insights
// (functions/breakdowns.js), built from the sales and services a test has
// already put in its fake Firestore. The real documents are pinned by the
// shared fixture (test/fixtures/insights_cases.json, both sides); this is
// only for the tests that seed records:
//   - by default the breakdowns only. A day whose summary is missing (or
//     counts differently) then disagrees with its breakdown, so Insights reads
//     it raw, exactly as before, and nothing else a test shows changes (the
//     Business Pulse reads the day summaries);
//   - [daySummaries]: the day summaries' totals and counts too, so every day
//     is answered by the summaries (the read-count tests).
import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:vetbiz_pro/data/collections.dart';
import 'package:vetbiz_pro/data/insights_breakdown.dart';
import 'package:vetbiz_pro/utils/summary_day_key.dart';

import 'fake_firestore.dart' show testFacilityId;

Future<void> seedInsightsSummaries(FirebaseFirestore fs, {String facilityId = testFacilityId, bool daySummaries = false}) async {
  final f = fs.collection(Collections.facilities).doc(facilityId);
  num n(Object? v) => v is num ? v : 0;
  String? dayOf(Object? at) => at is Timestamp ? summaryDayKey(at.toDate()) : null;

  final sales = <String, Map<String, dynamic>>{};
  for (final doc in (await f.collection(Collections.sales).get()).docs) {
    final s = doc.data();
    final day = dayOf(s['timestamp']);
    if (day == null) continue;
    final b = sales.putIfAbsent(day, () => {'saleCount': 0, 'totalAmount': 0, 'products': <String, Map<String, num>>{}});
    b['saleCount'] += 1;
    b['totalAmount'] += n(s['totalAmount']);
    for (final item in s['items'] as List<dynamic>? ?? const []) {
      if (item is! Map) continue;
      final name = item['name'] is String ? item['name'] as String : 'Unknown';
      final e = (b['products'] as Map<String, Map<String, num>>)
          .putIfAbsent('${InsightsBreakdown.keyPrefix}$name', () => {'r': 0, 'q': 0, 'n': 0});
      e['r'] = e['r']! + n(item['quantity']) * n(item['unitPrice']) - n(item['discount']);
      e['q'] = e['q']! + n(item['quantity']);
      e['n'] = e['n']! + 1;
    }
  }
  final services = <String, Map<String, dynamic>>{};
  for (final doc in (await f.collection(Collections.services).get()).docs) {
    final s = doc.data();
    final day = dayOf(s['serviceDate']);
    if (day == null) continue;
    final b = services.putIfAbsent(day, () => {'serviceCount': 0, 'totalAmount': 0, 'serviceTypes': <String, Map<String, num>>{}});
    b['serviceCount'] += 1;
    b['totalAmount'] += n(s['totalAmount']);
    final name = s['name'] is String && (s['name'] as String).isNotEmpty ? s['name'] as String : 'Other';
    final e = (b['serviceTypes'] as Map<String, Map<String, num>>)
        .putIfAbsent('${InsightsBreakdown.keyPrefix}$name', () => {'c': 0, 'r': 0});
    e['c'] = e['c']! + 1;
    e['r'] = e['r']! + n(s['totalAmount']);
  }

  for (final (col, days, count, map) in [
    (Collections.dailySummaries, sales, 'saleCount', 'products'),
    (Collections.dailyServiceSummaries, services, 'serviceCount', 'serviceTypes'),
  ]) {
    for (final e in days.entries) {
      await f.collection(col).doc('${InsightsBreakdown.docPrefix}${e.key}').set({
        count: e.value[count],
        map: e.value[map],
        'other': const {},
        'capped': false,
        'date': e.key,
      });
      if (daySummaries) {
        await f.collection(col).doc(e.key).set({'totalAmount': e.value['totalAmount'], count: e.value[count]}, SetOptions(merge: true));
      }
    }
  }
}
