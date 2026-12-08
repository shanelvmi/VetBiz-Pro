// BE1c-2b: Insights from the day summaries and their breakdowns
// (InsightsSummaryLoader) instead of every sale and service of the month.
//   - The shared fixture (test/fixtures/insights_cases.json): the documents
//     the functions test pins, seeded beside the records; the charts from the
//     summaries equal the charts read raw the old way (the reference below is
//     the code Insights ran before), with every day answered by the summaries,
//     and with an old day (no breakdown) and a capped day read raw.
//   - Equal revenue: by name (the one order that changed; see PAGING_AUDIT).
//   - The screen's reads do not grow with the number of sales: 50 and 5,000.
import 'dart:convert';
import 'dart:io';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:vetbiz_pro/config/app_ranges.dart';
import 'package:vetbiz_pro/data/collections.dart';
import 'package:vetbiz_pro/screens/dashboard/insights_screen.dart';
import 'package:vetbiz_pro/services/insights_data_loader.dart';
import 'package:vetbiz_pro/services/insights_summary_loader.dart';
import 'package:vetbiz_pro/services/service_breakdown.dart';

import 'helpers/counting_firestore.dart';
import 'helpers/fake_firestore.dart';
import 'helpers/insights_summary_seed.dart';
import 'helpers/phone_list_harness.dart';
import 'helpers/test_clock.dart';

final _cases = jsonDecode(File('test/fixtures/insights_cases.json').readAsStringSync()) as Map<String, dynamic>;
final _now = DateTime.parse(_cases['now'] as String).toLocal();

CollectionReference<Map<String, dynamic>> _col(FirebaseFirestore fs, String name) =>
    fs.collection(Collections.facilities).doc(testFacilityId).collection(name);

/// The fixture's records and summary documents. [oldAndCapped]: the
/// fixture's old days lose their breakdowns, its capped days are marked and
/// emptied (so only a raw read can give their figures).
Future<void> _seedFixture(FirebaseFirestore fs, {required bool oldAndCapped}) async {
  for (final r in (_cases['sales'] as List).cast<Map<String, dynamic>>()) {
    await _col(fs, Collections.sales).doc(r['id'] as String).set({
      'timestamp': Timestamp.fromDate(DateTime.parse(r['at'] as String)),
      'totalAmount': r['totalAmount'],
      'items': r['items'],
    });
  }
  for (final r in (_cases['services'] as List).cast<Map<String, dynamic>>()) {
    await _col(fs, Collections.services).doc(r['id'] as String).set({
      if (r.containsKey('name')) 'name': r['name'],
      'totalAmount': r['totalAmount'],
      'serviceDate': Timestamp.fromDate(DateTime.parse(r['at'] as String)),
    });
  }
  for (final e in (_cases['expected'] as Map<String, dynamic>).entries) {
    final [col, id] = e.key.split('/');
    await _col(fs, col).doc(id).set(e.value as Map<String, dynamic>);
  }
  if (!oldAndCapped) return;
  for (final col in [Collections.dailySummaries, Collections.dailyServiceSummaries]) {
    for (final day in (_cases['oldDays'] as List).cast<String>()) {
      await _col(fs, col).doc('breakdown_$day').delete();
    }
    for (final day in (_cases['cappedDays'] as List).cast<String>()) {
      await _col(fs, col).doc('breakdown_$day').update({'capped': true, 'products': {}, 'serviceTypes': {}});
    }
  }
}

/// What Insights computed before BE1c-2b, from the raw 30-day reads (the
/// code of _loadInsights as it was), for comparison.
Future<({List<double> trend, List<MapEntry<String, double>> top, List<ServiceSlice> services})> _rawReference(
    FirebaseFirestore fs, DateTime now) async {
  final loader = InsightsDataLoader(firestore: fs);
  final salesDocs = await loader.sales(testFacilityId, now: now, days: AppRanges.month.inDays);
  final servicesDocs = await loader.services(testFacilityId, now: now, days: AppRanges.month.inDays);
  final trendStart = DateTime(now.year, now.month, now.day).subtract(AppRanges.insightsTrendBack);
  final dailyTotals = List<double>.filled(14, 0.0);
  final productRevenue = <String, double>{};
  for (final data in salesDocs) {
    final t = data['timestamp'];
    final timestamp = t is Timestamp ? t.toDate() : null;
    if (timestamp != null) {
      final i = DateTime(timestamp.year, timestamp.month, timestamp.day).difference(trendStart).inDays;
      if (i >= 0 && i < 14) dailyTotals[i] += (data['totalAmount'] as num?)?.toDouble() ?? 0.0;
    }
    for (final item in data['items'] as List<dynamic>? ?? []) {
      if (item is! Map) continue;
      final name = (item['name'] as String?) ?? 'Unknown';
      final qty = (item['quantity'] as num?)?.toDouble() ?? 0.0;
      final unitPrice = (item['unitPrice'] as num?)?.toDouble() ?? 0.0;
      final discount = (item['discount'] as num?)?.toDouble() ?? 0.0;
      productRevenue[name] = (productRevenue[name] ?? 0) + (qty * unitPrice) - discount;
    }
  }
  final sorted = productRevenue.entries.toList()..sort((a, b) => b.value.compareTo(a.value));
  return (trend: dailyTotals, top: sorted.take(5).toList(), services: serviceBreakdownOf(servicesDocs));
}

String _pairs(List<MapEntry<String, double>> l) => [for (final e in l) '${e.key}=${e.value}'].join(', ');

void main() {
  group('the shared fixture: summaries give the raw reading\'s figures', () {
    for (final oldAndCapped in [false, true]) {
      test(oldAndCapped ? 'an old day and a capped day are read raw, that day only' : 'every day from the summaries, no raw read',
          () async {
        final fs = CountingFirestore(newFakeFirestore());
        await _seedFixture(fs.inner, oldAndCapped: oldAndCapped);
        final raw = await _rawReference(fs.inner, _now);
        fs.resetCounts();
        final charts = await InsightsSummaryLoader(firestore: fs).load(testFacilityId, now: _now);
        expect(charts.dailyTotals, raw.trend);
        expect(_pairs(charts.topProducts), _pairs(raw.top));
        expect(charts.services, raw.services);
        // Old day: both kinds; capped day: both kinds.
        expect(charts.rawDays, oldAndCapped ? 4 : 0);
        expect(fs.gets, 4 + charts.rawDays, reason: 'four range reads, then one per raw day');
        // Sanity: the fixture gives a full chart (five products, a tail).
        expect(charts.topProducts, hasLength(5));
        expect(charts.services.last.tail, isTrue);
      });
    }
  });

  test('equal revenue: by name', () async {
    final fs = newFakeFirestore();
    final at = Timestamp.fromDate(_now.subtract(const Duration(days: 1)));
    for (final (id, name) in [('a', 'Zinc'), ('b', 'Albendazole'), ('c', 'Multivitamin')]) {
      await _col(fs, Collections.sales).doc(id).set({
        'timestamp': at,
        'totalAmount': 1000,
        'items': [
          {'name': name, 'quantity': 1, 'unitPrice': 1000, 'discount': 0},
        ],
      });
    }
    await seedInsightsSummaries(fs, daySummaries: true);
    final charts = await InsightsSummaryLoader(firestore: fs).load(testFacilityId, now: _now);
    expect([for (final e in charts.topProducts) e.key], ['Albendazole', 'Multivitamin', 'Zinc']);
    expect(charts.rawDays, 0);
  });

  group('the screen\'s reads do not grow with the number of sales', () {
    setUp(InsightsScreen.forgetLastPulse);

    Future<({int screen, int rawBefore})> reads(WidgetTester tester, int sales) async {
      final fs = CountingFirestore(newFakeFirestore());
      var rawBefore = 0;
      await pumpPh5(tester, (f) => InsightsScreen(firestore: f), firestore: fs, pushed: true, size: const Size(1200, 800),
          seed: (_) async {
        final today = DateTime(testNow.year, testNow.month, testNow.day);
        for (var i = 0; i < sales; i++) {
          final at = Timestamp.fromDate(today.subtract(Duration(days: i % 30)).add(const Duration(hours: 9)));
          await _col(fs.inner, Collections.sales).doc('s$i').set({
            'timestamp': at,
            'totalAmount': 1000 + i % 7,
            'items': [
              {'name': 'Product ${i % 40}', 'quantity': 1, 'unitPrice': 1000 + i % 7, 'discount': 0},
            ],
          });
          if (i % 5 == 0) {
            await _col(fs.inner, Collections.services).doc('v$i').set({'name': 'Service ${i % 6}', 'totalAmount': 2000, 'serviceDate': at});
          }
        }
        await seedInsightsSummaries(fs.inner, daySummaries: true);
        // What the old raw reading cost on this seed.
        fs.resetCounts();
        final loader = InsightsDataLoader(firestore: fs);
        await loader.sales(testFacilityId, now: testNow, days: AppRanges.month.inDays);
        await loader.services(testFacilityId, now: testNow, days: AppRanges.month.inDays);
        rawBefore = fs.reads;
        fs.resetCounts();
      });
      await ph5SettleUntil(tester, () => find.byKey(const ValueKey('pulse-content')).evaluate().isNotEmpty);
      await tester.pumpAndSettle();
      return (screen: fs.reads, rawBefore: rawBefore);
    }

    ph5TestWidgets('50 sales and 5,000 sales cost the same', (tester) async {
      final small = await reads(tester, 50);
      final large = await reads(tester, 5000);
      expect(small.rawBefore, 50 + 10, reason: 'before: every sale and service of the window');
      expect(large.rawBefore, 5000 + 1000);
      expect(large.screen, small.screen);
      // Measured (PAGING_AUDIT): the whole screen, Business Pulse and the
      // providers included; 30 days of sales summaries and breakdowns, 6 of
      // services. Before, the charts alone read every sale and service.
      expect(large.screen, 92);
      expect(large.screen, lessThan(large.rawBefore));
    });
  }, skip: 'pendingBE1c2b: the screen reads the summaries from the next commit');
}
