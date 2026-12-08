// BE1c-2a: the Facilities screen's reads do not grow with a facility's data.
// Before, opening it read every product of every facility before anything
// showed (PAGING_AUDIT "Facilities counts -> BE1"). Now the list reads each
// facility's own document, and the metric cards of the facility looked at
// read its product counter (one document), a count() of its expired
// products and this month's daily summaries.
import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:vetbiz_pro/data/collections.dart';
import 'package:vetbiz_pro/screens/facilities/facility_screen.dart';

import 'helpers/counter_seed.dart';
import 'helpers/counting_firestore.dart';
import 'helpers/fake_storage.dart';
import 'helpers/ph8b_facilities.dart';
import 'helpers/ph8b_team.dart';
import 'helpers/phone_list_harness.dart';

/// [count] products in each of two facilities (the one shown and another):
/// every third on an empty shelf, every fifth expired.
Future<void> _seedProducts(FirebaseFirestore fs, String facilityId, int count) async {
  final products = fs.collection(Collections.facilities).doc(facilityId).collection(Collections.products);
  for (var i = 0; i < count; i++) {
    await products.doc('p$i').set({
      'name': 'Product $i',
      'stockQty': 50,
      'sellableQty': i % 3 == 0 ? 0 : 20,
      'expiry': Timestamp.fromDate(i % 5 == 0 ? DateTime(2000) : DateTime(2100)),
    });
  }
  await seedProductCounter(fs, facilityId: facilityId);
}

Future<(int, int, int)> _open(WidgetTester tester, int count) async {
  // Measured once the shown facility's cards have their figures.
  final db = CountingFirestore();
  await pumpPh5(tester, (fs) => FacilityScreen(firestore: fs, auth: Ph8bAuth(), storage: FakeStorage()),
      size: const Size(1200, 800), pushed: true, firestore: db, seed: (_) async {
    // Seeded beside the counting (the harness's seed would count its reads).
    await ph8bSeedFacilities(db.inner);
    await _seedProducts(db.inner, 'facility1', count);
    await _seedProducts(db.inner, ph8bClinicId, count);
  });
  await ph5SettleUntil(tester, () => find.text('$count').evaluate().isNotEmpty, what: 'the Total products card');
  // The screen's known overflows in the square test font (recorded in
  // ph8b_wide_unchanged_test's fingerprints) are not this test's subject.
  while (tester.takeException() != null) {}
  return (db.listeners, db.gets, db.reads);
}

void main() {
  ph5TestWidgets('opening Facilities reads the same for 50 and 5,000 products a facility', (tester) async {
    final small = await _open(tester, 50);
    // The figures are the real ones (cards: total, sellable, low stock, expired).
    for (final n in ['50', '33', '17', '10']) {
      expect(find.text(n), findsWidgets, reason: 'the card showing $n');
    }
    await tester.pumpWidget(const SizedBox());
    final large = await _open(tester, 5000);
    for (final n in ['5000', '3333', '1667', '1000']) {
      expect(find.text(n), findsWidgets, reason: 'the card showing $n');
    }
    // ignore: avoid_print
    print('BE1c-2a Facilities open (listeners, gets, reads): 50 products $small, 5,000 products $large');
    expect(large, small, reason: 'flat: before BE1c-2a this read every product of every facility');
  });
}
