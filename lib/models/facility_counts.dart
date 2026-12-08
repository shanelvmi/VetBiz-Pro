import '../constants/client_options.dart';
import '../data/facility_counters.dart';
import 'product.dart';

/// A stored count, never below 0 (a counter is never expected to go below, but
/// a screen must not show a negative number if one did).
int _count(Object? v) => v is num && v > 0 ? v.toInt() : 0;

/// BE1c-2a: what one product and one client add to the facility counters.
/// The server keeps the same counts (functions/counters.js); both are tested
/// against test/fixtures/counter_cases.json, so they cannot drift apart.
class CounterRules {
  CounterRules._();

  static double _num(Object? v) => v is num ? v.toDouble() : 0.0;

  /// Sellable: sellableQty > 0. Low stock: either quantity at or below the
  /// product's minimum (the Facilities screen's and Stock Alerts' meaning).
  static ({bool sellable, bool lowStock}) product(Map<String, dynamic> data) {
    final stockQty = _num(data['stockQty']);
    final sellableQty = _num(data['sellableQty']);
    final raw = data['lowStockThreshold'] ?? data['minStockLevel'];
    final min = raw is num ? raw.toInt() : Product.defaultLowStockThreshold;
    return (sellable: sellableQty > 0, lowStock: stockQty <= min || sellableQty <= min);
  }

  /// A client's types as Client.fromMap reads them, none counted as Other
  /// (the Clients cards). Empty names are left out (the server can't store
  /// them as a key).
  static List<String> clientTypes(Map<String, dynamic> data) {
    List<String> types;
    final list = data['types'];
    final legacy = data['type'];
    if (list != null) {
      types = list is List ? list.whereType<String>().toList() : <String>[];
    } else if (legacy is String && legacy.isNotEmpty) {
      types = [legacy];
    } else {
      types = [];
    }
    if (types.isEmpty) return const [kClientTypeOther];
    return types.where((t) => t.isNotEmpty).toList();
  }
}

/// The Facilities screen's product cards: one counter document, or (before
/// the server has built it) counted from the products themselves.
class ProductCounts {
  const ProductCounts({required this.total, required this.sellable, required this.lowStock});

  final int total;
  final int sellable;
  final int lowStock;

  static const empty = ProductCounts(total: 0, sellable: 0, lowStock: 0);

  /// Null when the document is missing or the server has not built it yet.
  static ProductCounts? fromCounter(Map<String, dynamic>? data) {
    if (data == null || data[CounterFields.rebuiltAt] == null) return null;
    return ProductCounts(
      total: _count(data[CounterFields.total]),
      sellable: _count(data[CounterFields.sellable]),
      lowStock: _count(data[CounterFields.lowStock]),
    );
  }

  static ProductCounts fromProducts(Iterable<Map<String, dynamic>> products) {
    var total = 0, sellable = 0, low = 0;
    for (final p in products) {
      final f = CounterRules.product(p);
      total++;
      if (f.sellable) sellable++;
      if (f.lowStock) low++;
    }
    return ProductCounts(total: total, sellable: sellable, lowStock: low);
  }
}

/// The client figures the Dashboard and the Clients cards show.
class ClientCounts {
  const ClientCounts({required this.total, required this.types});

  final int total;

  /// Stored type -> clients of that type (a client with none counts as Other).
  final Map<String, int> types;

  static const empty = ClientCounts(total: 0, types: {});

  /// Null when the document is missing or the server has not built it yet.
  static ClientCounts? fromCounter(Map<String, dynamic>? data) {
    if (data == null || data[CounterFields.rebuiltAt] == null) return null;
    final raw = data[CounterFields.types];
    return ClientCounts(
      total: _count(data[CounterFields.total]),
      types: {
        if (raw is Map)
          for (final e in raw.entries)
            if (e.key is String && e.value is num && (e.value as num) > 0) e.key as String: (e.value as num).toInt(),
      },
    );
  }

  static ClientCounts fromClients(Iterable<Map<String, dynamic>> clients) {
    var total = 0;
    final types = <String, int>{};
    for (final c in clients) {
      total++;
      for (final t in CounterRules.clientTypes(c)) {
        types[t] = (types[t] ?? 0) + 1;
      }
    }
    return ClientCounts(total: total, types: types);
  }

  /// The type most clients have and its share of all clients, as a percent;
  /// null with no clients. On a tie, the first in A to Z order.
  ({String type, double percent})? get mostActive {
    if (total == 0 || types.isEmpty) return null;
    final names = types.keys.toList()..sort();
    var top = names.first;
    for (final t in names) {
      if (types[t]! > types[top]!) top = t;
    }
    return (type: top, percent: types[top]! / total * 100);
  }
}
