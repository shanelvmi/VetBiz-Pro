// BE1c-2a: the facility counters, app side.
//   - CounterRules counts one product / one client as the server does (the
//     fixture functions/test/counters.test.js reads too);
//   - a built counter and a count of the documents agree;
//   - (ClientProvider's figures: be1c2a_client_counts_test.dart.)
import 'dart:convert';
import 'dart:io';
import 'helpers/test_clock.dart';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:vetbiz_pro/data/collections.dart';
import 'package:vetbiz_pro/models/facility_counts.dart';
import 'package:vetbiz_pro/services/facility_counters_service.dart';

import 'helpers/counter_seed.dart';
import 'helpers/counting_firestore.dart';
import 'helpers/fake_firestore.dart';

final _cases = jsonDecode(File('test/fixtures/counter_cases.json').readAsStringSync()) as Map<String, dynamic>;
List<Map<String, dynamic>> _list(String key) => (_cases[key] as List).cast<Map<String, dynamic>>();

void main() {
  group('one product, one client: the app counts as the server does', () {
    for (final p in _list('products')) {
      test('product: ${p['label']}', () {
        final f = CounterRules.product((p['data'] as Map).cast<String, dynamic>());
        expect((f.sellable ? 1 : 0, f.lowStock ? 1 : 0), (p['sellable'], p['lowStock']));
      });
    }
    for (final c in _list('clients')) {
      test('client: ${c['label']}', () {
        final counts = ClientCounts.fromClients([(c['data'] as Map).cast<String, dynamic>()]);
        expect(counts.types, (c['types'] as Map).cast<String, int>());
      });
    }
  });

  test('a counter the server has not built (no rebuiltAt) is not trusted', () {
    expect(ProductCounts.fromCounter(null), isNull);
    expect(ProductCounts.fromCounter({'total': 4}), isNull);
    expect(ClientCounts.fromCounter({'total': 4, 'types': {'Vet': 4}}), isNull);
    final built = ClientCounts.fromCounter({'total': 4, 'types': {'Vet': 3, 'Farmer': 0}, 'rebuiltAt': testTimestampNow()})!;
    expect(built.total, 4);
    expect(built.types, {'Vet': 3}, reason: 'a type counted down to 0 is not shown');
    expect(ProductCounts.fromCounter({'total': -1, 'rebuiltAt': testTimestampNow()})!.total, 0, reason: 'never negative');
  });

  test('the most active type and its share, as the Clients card showed it', () {
    const counts = ClientCounts(total: 10, types: {'Vet': 4, 'Farmer': 6, 'Other': 1});
    expect(counts.mostActive, (type: 'Farmer', percent: 60.0));
    expect(const ClientCounts(total: 4, types: {'Vet': 2, 'Farmer': 2}).mostActive!.type, 'Farmer',
        reason: 'a tie: the first A to Z');
    expect(ClientCounts.empty.mostActive, isNull);
  });

  test('products: the built counter and a count of the products agree; one read once built', () async {
    final db = CountingFirestore();
    for (final (i, p) in _list('products').indexed) {
      await facilityCollection(db.inner, Collections.products).doc('p$i').set({
        ...(p['data'] as Map).cast<String, dynamic>(),
        'expiry': Timestamp.fromDate(i.isEven ? DateTime(2000) : DateTime(2100)),
      });
    }
    final service = FacilityCountersService(firestore: db);
    final counted = await service.productCounts(testFacilityId);
    final expected = (
      _list('products').length,
      _list('products').where((p) => p['sellable'] == 1).length,
      _list('products').where((p) => p['lowStock'] == 1).length,
    );
    expect((counted.total, counted.sellable, counted.lowStock), expected);
    expect(await service.expiredProducts(testFacilityId, DateTime(2026, 12, 8)), (_list('products').length + 1) ~/ 2);

    await seedProductCounter(db.inner);
    db.resetCounts();
    final built = await service.productCounts(testFacilityId);
    expect((built.total, built.sellable, built.lowStock), expected);
    expect(db.reads, 1, reason: 'one counter document, not every product');
  });
}
