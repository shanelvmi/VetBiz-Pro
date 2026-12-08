import 'package:cloud_firestore/cloud_firestore.dart';

import '../data/collections.dart';
import '../data/facility_counters.dart';
import '../models/facility_counts.dart';

/// BE1c-2a: a facility's counts from the counters the server keeps
/// (functions/counters.js): one document read, whatever the number of
/// products or clients.
///
/// A counter the server has not built yet (a facility with no product or
/// client change since the triggers were deployed, or just after a wipe)
/// has no rebuiltAt: then, and only then, the count comes from the documents
/// themselves, as before BE1c-2a. The first change builds it; the owner can
/// build every facility's at once (rebuildFacilityCounters, RUNBOOK2).
class FacilityCountersService {
  FacilityCountersService({FirebaseFirestore? firestore}) : _db = firestore ?? FirebaseFirestore.instance;

  final FirebaseFirestore _db;

  DocumentReference<Map<String, dynamic>> _facility(String facilityId) =>
      _db.collection(Collections.facilities).doc(facilityId);

  DocumentReference<Map<String, dynamic>> _counter(String facilityId, String id) =>
      _facility(facilityId).collection(Collections.counters).doc(id);

  /// Total, sellable and low-stock products.
  Future<ProductCounts> productCounts(String facilityId) async {
    final doc = await _counter(facilityId, CounterDocs.productStats).get();
    final built = ProductCounts.fromCounter(doc.data());
    if (built != null) return built;
    final all = await _facility(facilityId).collection(Collections.products).get();
    return ProductCounts.fromProducts(all.docs.map((d) => d.data()));
  }

  /// Products whose expiry is before [now]. Expiry moves with the clock, so
  /// no counter can hold it: one count() of the expired ones only (billed per
  /// 1,000 matched, not per product in the catalogue).
  Future<int> expiredProducts(String facilityId, DateTime now) async {
    final agg = await _facility(facilityId)
        .collection(Collections.products)
        .where('expiry', isLessThan: Timestamp.fromDate(now))
        .count()
        .get();
    return agg.count ?? 0;
  }

  /// The client counts, live: one listener on one document (a read, then one
  /// per change). Null while the server has not built it: then
  /// [countClients].
  Stream<ClientCounts?> builtClientCounts(String facilityId) => _counter(facilityId, CounterDocs.clientStats)
      .snapshots()
      .map((snap) => ClientCounts.fromCounter(snap.data()));

  /// Counted from every client: only while the counter is not built.
  Future<ClientCounts> countClients(String facilityId) async {
    final all = await _facility(facilityId).collection(Collections.clients).get();
    return ClientCounts.fromClients(all.docs.map((d) => d.data()));
  }
}
