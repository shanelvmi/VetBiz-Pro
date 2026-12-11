// BE1c-2a: what the server's triggers keep (functions/counters.js), for tests
// that run without Cloud Functions: the facility's counters, built from the
// clients and products seeded, with rebuiltAt set (a built counter).
import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:vetbiz_pro/data/collections.dart';
import 'package:vetbiz_pro/data/facility_counters.dart';
import 'package:vetbiz_pro/models/facility_counts.dart';
import 'test_clock.dart';

import 'fake_firestore.dart';

DocumentReference<Map<String, dynamic>> _counter(FirebaseFirestore fs, String facilityId, String id) =>
    fs.collection(Collections.facilities).doc(facilityId).collection(Collections.counters).doc(id);

/// clientStats as the server would build it from the clients there now.
Future<void> seedClientCounter(FirebaseFirestore fs, {String facilityId = testFacilityId}) async {
  final all = await fs.collection(Collections.facilities).doc(facilityId).collection(Collections.clients).get();
  final counts = ClientCounts.fromClients(all.docs.map((d) => d.data()));
  await _counter(fs, facilityId, CounterDocs.clientStats).set({
    CounterFields.total: counts.total,
    CounterFields.types: counts.types,
    CounterFields.rebuiltAt: testTimestampNow(),
  });
}

/// productStats as the server would build it from the products there now.
Future<void> seedProductCounter(FirebaseFirestore fs, {String facilityId = testFacilityId}) async {
  final all = await fs.collection(Collections.facilities).doc(facilityId).collection(Collections.products).get();
  final counts = ProductCounts.fromProducts(all.docs.map((d) => d.data()));
  await _counter(fs, facilityId, CounterDocs.productStats).set({
    CounterFields.total: counts.total,
    CounterFields.sellable: counts.sellable,
    CounterFields.lowStock: counts.lowStock,
    CounterFields.rebuiltAt: testTimestampNow(),
  });
}
