import 'package:cloud_firestore/cloud_firestore.dart';

import '../config/app_ranges.dart';
import '../data/collections.dart';
import '../data/insights_breakdown.dart';
import '../utils/app_clock.dart';
import '../utils/summary_day_key.dart';
import 'insights_data_loader.dart';
import 'service_breakdown.dart';

/// BE1c-2b: what Insights' three charts show, worked out exactly as it was
/// from the raw sales and services, but read from the day summaries.
class InsightsCharts {
  /// The trend's first day; [dailyTotals] has one total a day from it.
  final DateTime trendStart;
  final List<double> dailyTotals;

  /// The top products by revenue (stored item name, revenue), largest first.
  final List<MapEntry<String, double>> topProducts;

  /// The services by type, as serviceBreakdownOf gives them.
  final List<ServiceSlice> services;

  /// How many days had to be read raw (the summaries could not answer them).
  final int rawDays;

  const InsightsCharts(
      {required this.trendStart, required this.dailyTotals, required this.topProducts, required this.services, required this.rawDays});
}

/// BE1c-2b: Insights' charts without reading every sale and service of the
/// month. Four range reads of at most one document a day each (the day
/// summaries and their breakdowns, functions/breakdowns.js), whatever the
/// number of sales:
///   - the trend from each day summary's totalAmount;
///   - Top products and Services by type from the breakdowns, by name.
/// A day whose breakdown does not agree with its summary (saleCount /
/// serviceCount), or that is capped, is read raw, that day only, so the
/// figures are always those of the raw reading: a day summarised before the
/// breakdowns existed, a day with more than the cap of names. The window is
/// the one Insights read raw: 30 days back with no end (a record dated ahead
/// counts), kept for the session per facility, as InsightsDataLoader was.
class InsightsSummaryLoader {
  final FirebaseFirestore? _injected;
  final Map<String, Future<InsightsCharts>> _cache = {};

  // [firestore] is for tests (the counting fake).
  InsightsSummaryLoader({FirebaseFirestore? firestore}) : _injected = firestore;

  /// The app's one loader.
  static final InsightsSummaryLoader shared = InsightsSummaryLoader();

  FirebaseFirestore get _db => _injected ?? FirebaseFirestore.instance;

  /// How many products the chart shows.
  static const int topCount = 5;

  Future<InsightsCharts> load(String facilityId, {DateTime? now}) {
    final at = now ?? AppClock.now();
    final start = InsightsDataLoader.windowStart(now: at, days: AppRanges.month.inDays);
    final key = '$facilityId|${start.toIso8601String()}';
    final cached = _cache[key];
    if (cached != null) return cached;
    final future = _load(facilityId, at, start);
    _cache[key] = future;
    future.catchError((Object _) {
      _cache.remove(key);
      return InsightsCharts(trendStart: start, dailyTotals: const [], topProducts: const [], services: const [], rawDays: 0);
    });
    return future;
  }

  /// Signing out forgets what was read.
  void clear() => _cache.clear();

  CollectionReference<Map<String, dynamic>> _col(String facilityId, String name) =>
      _db.collection(Collections.facilities).doc(facilityId).collection(name);

  /// The documents of [name] from [first] on, by id.
  Future<Map<String, Map<String, dynamic>>> _range(String facilityId, String name, String first, String last) async {
    final snap = await _col(facilityId, name)
        .where(FieldPath.documentId, isGreaterThanOrEqualTo: first)
        .where(FieldPath.documentId, isLessThanOrEqualTo: last)
        .get();
    return {for (final d in snap.docs) d.id: d.data()};
  }

  /// The days of [summaries] and [breakdowns] (from [startKey] on) that must
  /// be read raw: the two disagree on the count, or the breakdown is capped.
  static Set<String> _rawDays(Map<String, Map<String, dynamic>> summaries, Map<String, Map<String, dynamic>> breakdowns,
      String countField) {
    num count(Map<String, dynamic>? d) => (d?[countField] as num?) ?? 0;
    return {
      for (final day in {...summaries.keys, ...breakdowns.keys})
        if (count(summaries[day]) != count(breakdowns[day]) || breakdowns[day]?[InsightsBreakdown.capped] == true) day,
    };
  }

  /// One day's records, raw: [field] from the day's first moment to the next.
  Future<List<Map<String, dynamic>>> _rawDay(String facilityId, String name, String field, String day) async {
    final from = DateTime.parse(day);
    final snap = await _col(facilityId, name)
        .where(field, isGreaterThanOrEqualTo: Timestamp.fromDate(from))
        .where(field, isLessThan: Timestamp.fromDate(DateTime(from.year, from.month, from.day + 1)))
        .get();
    return [for (final d in snap.docs) d.data()];
  }

  Future<InsightsCharts> _load(String facilityId, DateTime now, DateTime start) async {
    final startKey = summaryDayKey(start);
    String b(String day) => '${InsightsBreakdown.docPrefix}$day';
    final reads = await Future.wait([
      _range(facilityId, Collections.dailySummaries, startKey, InsightsBreakdown.lastDayKey),
      _range(facilityId, Collections.dailySummaries, b(startKey), b(InsightsBreakdown.lastDayKey)),
      _range(facilityId, Collections.dailyServiceSummaries, startKey, InsightsBreakdown.lastDayKey),
      _range(facilityId, Collections.dailyServiceSummaries, b(startKey), b(InsightsBreakdown.lastDayKey)),
    ]);
    Map<String, Map<String, dynamic>> byDay(Map<String, Map<String, dynamic>> docs) =>
        {for (final e in docs.entries) e.key.substring(InsightsBreakdown.docPrefix.length): e.value};
    final saleDays = reads[0];
    final saleBreakdowns = byDay(reads[1]);
    final serviceDays = reads[2];
    final serviceBreakdowns = byDay(reads[3]);
    final rawSaleDays = _rawDays(saleDays, saleBreakdowns, InsightsBreakdown.saleCount);
    final rawServiceDays = _rawDays(serviceDays, serviceBreakdowns, InsightsBreakdown.serviceCount);
    final raw = await Future.wait([
      for (final day in rawSaleDays) _rawDay(facilityId, Collections.sales, 'timestamp', day),
      for (final day in rawServiceDays) _rawDay(facilityId, Collections.services, 'serviceDate', day),
    ]);
    final rawSales = raw.take(rawSaleDays.length).expand((d) => d).toList();
    final rawServices = raw.skip(rawSaleDays.length).expand((d) => d).toList();

    // The trend: Insights' 14 days, a raw day from its records.
    final today = DateTime(now.year, now.month, now.day);
    final trendStart = today.subtract(AppRanges.insightsTrendBack);
    final trendDays = AppRanges.insightsTrendBack.inDays + 1;
    final dailyTotals = List<double>.filled(trendDays, 0);
    for (final e in saleDays.entries) {
      if (rawSaleDays.contains(e.key)) continue;
      final i = DateTime.parse(e.key).difference(trendStart).inDays;
      if (i >= 0 && i < trendDays) dailyTotals[i] += (e.value['totalAmount'] as num?)?.toDouble() ?? 0;
    }
    for (final sale in rawSales) {
      final at = sale['timestamp'];
      if (at is! Timestamp) continue;
      final when = at.toDate();
      final i = DateTime(when.year, when.month, when.day).difference(trendStart).inDays;
      if (i >= 0 && i < trendDays) dailyTotals[i] += (sale['totalAmount'] as num?)?.toDouble() ?? 0;
    }

    // Top products: revenue and items by stored name (Insights' grouping).
    final revenue = <String, double>{};
    final items = <String, num>{};
    void addProduct(String name, double r, num n) {
      revenue[name] = (revenue[name] ?? 0) + r;
      items[name] = (items[name] ?? 0) + n;
    }

    for (final e in saleBreakdowns.entries) {
      if (rawSaleDays.contains(e.key)) continue;
      final products = e.value[InsightsBreakdown.products];
      if (products is! Map) continue;
      for (final p in products.entries) {
        final v = p.value;
        if (v is! Map) continue;
        addProduct((p.key as String).substring(InsightsBreakdown.keyPrefix.length),
            (v[InsightsBreakdown.revenue] as num?)?.toDouble() ?? 0, (v[InsightsBreakdown.items] as num?) ?? 0);
      }
    }
    for (final sale in rawSales) {
      for (final item in sale['items'] as List<dynamic>? ?? const []) {
        if (item is! Map) continue;
        final qty = (item['quantity'] as num?)?.toDouble() ?? 0.0;
        final unitPrice = (item['unitPrice'] as num?)?.toDouble() ?? 0.0;
        final discount = (item['discount'] as num?)?.toDouble() ?? 0.0;
        addProduct((item['name'] as String?) ?? ProductMovement.unknownName, qty * unitPrice - discount, 1);
      }
    }
    // Largest revenue first; a tie by name (it fell to the order the sales
    // were read in before, which a summary does not keep).
    final topProducts = [
      for (final name in revenue.keys)
        if (items[name] != 0) MapEntry(name, revenue[name]!),
    ]..sort((x, y) => x.value != y.value ? y.value.compareTo(x.value) : x.key.compareTo(y.key));

    // Services by type, the same way.
    final counts = <String, int>{};
    final serviceRevenue = <String, double>{};
    for (final e in serviceBreakdowns.entries) {
      if (rawServiceDays.contains(e.key)) continue;
      final types = e.value[InsightsBreakdown.serviceTypes];
      if (types is! Map) continue;
      for (final t in types.entries) {
        final v = t.value;
        if (v is! Map) continue;
        final name = (t.key as String).substring(InsightsBreakdown.keyPrefix.length);
        counts[name] = (counts[name] ?? 0) + ((v[InsightsBreakdown.services] as num?)?.toInt() ?? 0);
        serviceRevenue[name] = (serviceRevenue[name] ?? 0) + ((v[InsightsBreakdown.revenue] as num?)?.toDouble() ?? 0);
      }
    }
    for (final s in serviceBreakdownOf(rawServices, top: rawServices.length)) {
      counts[s.key] = (counts[s.key] ?? 0) + s.count;
      serviceRevenue[s.key] = (serviceRevenue[s.key] ?? 0) + s.revenue;
    }

    return InsightsCharts(
      trendStart: trendStart,
      dailyTotals: dailyTotals,
      topProducts: topProducts.take(topCount).toList(),
      services: serviceSlicesOf(counts, serviceRevenue),
      rawDays: rawSaleDays.length + rawServiceDays.length,
    );
  }
}
