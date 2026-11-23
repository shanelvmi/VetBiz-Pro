// PAGE2b: the PC/tablet Clients list is A to Z by nameLower, so a name typed
// in lower case sorts with the others; pages, Next and Previous unchanged.
// A facility with any client lacking nameLower (saved before it existed; no
// backfill) keeps the order by name, so no client drops out of the list.
import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:vetbiz_pro/config/app_limits.dart';
import 'package:vetbiz_pro/data/collections.dart';
import 'package:provider/provider.dart';
import 'package:vetbiz_pro/models/client.dart';
import 'package:vetbiz_pro/providers/client_provider.dart';
import 'package:vetbiz_pro/screens/clients/clients_screen.dart';

import 'helpers/counting_firestore.dart';
import 'helpers/fake_firestore.dart';
import 'helpers/page1_harness.dart';
import 'helpers/phone_list_harness.dart';
import 'helpers/screen_size_matrix.dart';
import 'helpers/test_clock.dart';

const _page = AppLimits.pageSize + 1;

/// 30 names, A to Z case-insensitively, alternating upper and lower case:
/// "Name 00", "name 01", "Name 02"... ; [legacy] ids are stored without
/// nameLower and phoneKey, as before those fields existed.
Future<void> _seed(FirebaseFirestore fs, {Set<int> legacy = const {}}) async {
  final clients = facilityCollection(fs, Collections.clients);
  for (var i = 0; i < 30; i++) {
    final n = i.toString().padLeft(2, '0');
    final name = '${i.isEven ? 'Name' : 'name'} $n';
    final phone = '07130000$n';
    await clients.doc('c$n').set({
      'name': name,
      'phone': phone,
      if (!legacy.contains(i)) ...Client.searchIndexFields(name, phone),
      'address': 'Arusha',
      'types': ['Farmer'],
      'status': 'Active',
      'balance': 0,
      'createdAt': Timestamp.fromDate(testNow.subtract(Duration(minutes: 30 - i))),
    });
  }
}

Future<CountingFirestore> _open(WidgetTester tester,
    {Set<int> legacy = const {}, Size size = const Size(1600, 900), MatrixLook look = MatrixLook.light, double textScale = 1}) async {
  final store = CountingFirestore();
  await tester.runAsync(() => _seed(store.inner, legacy: legacy));
  await pumpPh5(tester, (fs) => ClientsScreen(firestore: fs),
      size: size, pushed: true, firestore: store, look: look, textScale: textScale);
  return store;
}

/// The names of the page on screen, in its order (the list builds only the
/// rows in view, and the Last added card shows the newest above it).
List<String> _shown(WidgetTester tester) => Provider.of<ClientProvider>(tester.element(find.byType(ClientsScreen)), listen: false)
    .clientsListController
    .items
    .map((c) => c.name)
    .toList();

/// The page's first rows as drawn: the screen shows the same order.
List<String> _drawn(WidgetTester tester) => find
    .descendant(of: find.byType(ClientsScreen), matching: find.byType(Text))
    .evaluate()
    .map((e) => (e.widget as Text).data)
    .whereType<String>()
    .where((t) => RegExp(r'^[Nn]ame \d\d$').hasMatch(t))
    .skip(1) // the Last added card
    .toList();

List<String> _expected(int from, int to) =>
    [for (var i = from; i < to; i++) '${i.isEven ? 'Name' : 'name'} ${i.toString().padLeft(2, '0')}'];

void main() {
  ph5TestWidgets('mixed case sorts case-insensitively; Next and Previous keep the order', (tester) async {
    final db = await _open(tester);
    expect(_shown(tester), _expected(0, 25), reason: '"name 01" between "Name 00" and "Name 02"');
    db.resetCounts();
    await page1Next(tester);
    expect(db.reads, lessThanOrEqualTo(_page), reason: 'Next: one page, no second check');
    expect(page1Range(tester), 'Showing 26 to 30');
    expect(_shown(tester), _expected(25, 30));
    expect(page1NextEnabled(tester), isFalse);
    db.resetCounts();
    await page1Previous(tester);
    expect(db.reads, 0);
    expect(_shown(tester), _expected(0, 25));
  });

  ph5TestWidgets('a client without nameLower: the list keeps the order by name and loses no one', (tester) async {
    await _open(tester, legacy: {7});
    await page1PageSize(tester, 50);
    expect(page1Range(tester), 'Showing 1 to 30', reason: 'all 30, including name 07');
    expect(_shown(tester), contains('name 07'));
    // Order by name (case-sensitive), as before PAGE2b: capitals first.
    final shown = _shown(tester);
    expect(shown.indexOf('Name 28'), lessThan(shown.indexOf('name 01')));
  });

  for (final width in [768.0, 1200.0, 1920.0]) {
    for (final (look, scale) in [(MatrixLook.light, 1.0), (MatrixLook.light, 1.3), (MatrixLook.kiswahili, 1.3)]) {
      ph5TestWidgets('A to Z at $width, ${look.name} $scale: case-insensitive, no overflow', (tester) async {
        await _open(tester, size: Size(width, 1000), look: look, textScale: scale);
        expect(tester.takeException(), isNull);
        expect(_shown(tester), _expected(0, 25));
        expect(_drawn(tester).take(3).toList(), _expected(0, 3), reason: 'drawn in the same order');
      });
    }
  }
}
