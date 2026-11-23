// PAGE2b: Add Sale on PC/tablet. The inline product and client suggestion
// lists used to put a coloured Container (its BoxDecoration) between their
// Material and the ListTiles, which trips Flutter's ListTile debug assertion
// (ink and hover would paint under the colour, so they never showed). The
// colour and border now belong to the Material itself.
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:vetbiz_pro/l10n/app_localizations.dart';
import 'package:vetbiz_pro/screens/products/products_screen.dart';
import 'package:vetbiz_pro/screens/sales/add_sale_screen.dart';
import 'package:vetbiz_pro/data/collections.dart';
import 'package:vetbiz_pro/models/client.dart';

import 'helpers/counting_firestore.dart';
import 'helpers/fake_firestore.dart';
import 'helpers/ph7a_seed.dart';
import 'helpers/phone_list_harness.dart';

Future<void> _openAddSale(WidgetTester tester, Size size, {bool seedClient = false}) async {
  final db = CountingFirestore();
  await tester.runAsync(() async {
    await ph7SeedProducts(db.inner, null);
    if (seedClient) {
      await facilityCollection(db.inner, Collections.clients).doc('alice').set(
          Client(id: 'alice', name: 'Alice Mushi', phone: '0712345678', address: 'Arusha').toMap());
    }
  });
  // Products first, as page2_catalogue_test: the shared catalogue facility
  // activation starts is what the suggestions read.
  final app = await pumpPh5(tester, (fs) => ProductsScreen(firestore: fs), size: size, pushed: true, firestore: db);
  app.navigator.currentState!.push(MaterialPageRoute<void>(builder: (_) => AddSaleScreen(firestore: app.fs)));
  await ph5Settle(tester);
}

void main() {
  for (final width in [768.0, 1200.0, 1920.0]) {
    ph5TestWidgets('product suggestions at $width: no assertion, rows are tappable ListTiles', (tester) async {
      await _openAddSale(tester, Size(width, 1000));
      final hint = AppLocalizations.of(tester.element(find.byType(AddSaleScreen)))!.sales_productSearchHint;
      final field = find.descendant(of: find.byType(AddSaleScreen), matching: find.widgetWithText(TextField, hint));
      expect(field, findsOneWidget);
      await tester.tap(field);
      await tester.enterText(field, 'vit');
      await tester.pump();
      await tester.pump();
      final error = tester.takeException();
      expect(error, isNull);
      final tile = find.widgetWithText(ListTile, 'Vitamin B12');
      expect(tile, findsWidgets);
      expect(tester.getSize(tile.first).height, greaterThanOrEqualTo(44));
    });
  }

  for (final width in [768.0, 1920.0]) {
    ph5TestWidgets('client suggestions at $width: no assertion', (tester) async {
      await _openAddSale(tester, Size(width, 1000), seedClient: true);
      final hint = AppLocalizations.of(tester.element(find.byType(AddSaleScreen)))!.services_clientSearchHint;
      final field = find.descendant(of: find.byType(AddSaleScreen), matching: find.widgetWithText(TextField, hint));
      expect(field, findsOneWidget);
      await tester.tap(field);
      await tester.enterText(field, 'ali');
      await tester.pump(const Duration(seconds: 1));
      await ph5Settle(tester);
      expect(tester.takeException(), isNull);
      final tile = find.widgetWithText(ListTile, 'Alice Mushi');
      expect(tile, findsOneWidget);
      expect(tester.getSize(tile).height, greaterThanOrEqualTo(44));
    });
  }
}
