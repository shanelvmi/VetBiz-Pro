import 'dart:async';
import 'dart:math' as math;
import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:flutter/foundation.dart';
import '../data/activity_type.dart';
import '../models/client.dart';
import '../models/client_delete_refusal.dart';
import '../models/restore_outcome.dart';
import '../services/record_changes.dart';
import '../services/record_trash.dart';
import '../services/facility_counters_service.dart';
import '../models/facility_counts.dart';
import '../utils/activity_logger.dart';
import '../utils/client_duplicate_matcher.dart';
import '../utils/paginated_stream_loader.dart';
import '../services/cursor_paginated_list_controller.dart';
import '../data/collections.dart';
import '../data/fields.dart';
import '../config/app_limits.dart';
import '../config/app_ranges.dart';
import '../utils/app_clock.dart';

/// An existing client that looks like the one being saved - see
/// [ClientProvider.findSimilarClient].
class SimilarClientMatch {
  final Client client;

  /// True when the phone number matched; false when the name did.
  final bool matchedByPhone;

  const SimilarClientMatch(this.client, {required this.matchedByPhone});
}

// Two kinds of reading live here:
//
// - The facility's figures (BE1c-2a): counts from the server's counter
//   document, the Clients cards' two small queries, one client by id, and
//   the Dashboard's prefix search. Nothing here reads every client any more
//   (the unbounded listener that used to answer these is gone).
//
// - The paginated path (via PaginatedStreamLoader) is new, and is what
//   the main Clients browse screen actually uses - loading the first
//   ~100 clients instead of the entire collection at once, with search
//   and the type filter both running as direct Firestore queries rather
//   than filtering whatever's already been paginated in, so they find
//   the right client regardless of whether that client has been loaded
//   into the current page yet.
class ClientProvider with ChangeNotifier, PaginatedStreamLoader<Client> {
  final FirebaseFirestore _firestore;
  final Future<Map<String, String>> Function() _currentUserInfo;
  final String Function() _deletedBy;

  /// [firestore], [currentUserInfo] and [deletedBy] are for tests; the app
  /// uses the defaults.
  ClientProvider({
    FirebaseFirestore? firestore,
    Future<Map<String, String>> Function()? currentUserInfo,
    String Function()? deletedBy,
  })  : _firestore = firestore ?? FirebaseFirestore.instance,
        _counters = FacilityCountersService(firestore: firestore),
        _currentUserInfo = currentUserInfo ?? ActivityLogger.getCurrentUserInfo,
        _deletedBy = deletedBy ?? RecordTrash.signedInUser {
    clientsListController = CursorPaginatedListController<Client>(
      pageSize: AppLimits.pageSize,
      fetchPage: _fetchClientsListPage,
      countCreatedAfter: _countNewClients,
    );
    debtorsListController = CursorPaginatedListController<Client>(
      pageSize: AppLimits.pageSize,
      fetchPage: _fetchDebtorsListPage,
    );
    _recordChanges = RecordChanges.listen(
        {Collections.clients, Collections.sales, Collections.services}, _onRecordsChanged);
    _clientChanges = RecordChanges.listen({Collections.clients}, _afterClientWrite);
  }

  @override
  Client fromDoc(DocumentSnapshot doc) {
    return Client.fromMap(doc.id, doc.data() as Map<String, dynamic>);
  }

  // ==================== FIGURES (BE1c-2a) ====================
  //
  // Until BE1c-2a, facility activation listened to EVERY client of the
  // facility (10,000 clients = 10,000 reads a session on each device), for a
  // total, a "has any client" check, the Clients cards, the Dashboard search
  // and a phone number on the sale and service panels. Now: the counter the
  // server keeps (one document, live), two small queries for the Clients
  // cards, a server prefix search, and a point read per client shown.

  final FacilityCountersService _counters;

  ClientCounts? _counts;
  String? _countsFacilityId;
  StreamSubscription<ClientCounts?>? _countsSubscription;
  late final StreamSubscription<RecordChange> _recordChanges;
  late final StreamSubscription<RecordChange> _clientChanges;

  /// The facility's client counts; null until the first answer.
  ClientCounts? get counts => _counts;

  /// Every client of the facility, counted (0 until loaded).
  int get totalClients => _counts?.total ?? 0;

  bool get hasLoaded => _counts != null;

  /// Whether the server's counter answers for this facility; false while it
  /// has not built it (then counted from the clients, see
  /// FacilityCountersService).
  bool _countsBuilt = false;

  /// Watches the facility's client counts: one document, live. Already
  /// watching this facility (facility activation started it): nothing to do.
  void listenToClientCounts(String facilityId) {
    if (_countsSubscription != null && _countsFacilityId == facilityId) return;
    _countsFacilityId = facilityId;
    _countsSubscription?.cancel();
    _countsSubscription = null;
    _counts = null;
    _countsBuilt = false;
    _clientsById.clear();
    _knownClients.clear();
    if (facilityId.isEmpty) return;
    _countsSubscription = _counters.builtClientCounts(facilityId).listen((built) {
      if (_countsFacilityId != facilityId) return;
      if (built == null) {
        _countsBuilt = false;
        unawaited(_countFromClients(facilityId));
        return;
      }
      _countsBuilt = true;
      _setCounts(built);
    }, onError: (Object error) {
      debugPrint('Client counts listen error: $error');
      // Stop the loading state on an error too (as the whole list did).
      _counts ??= ClientCounts.empty;
      notifyListeners();
    });
  }

  Future<void> _countFromClients(String facilityId) async {
    try {
      final counted = await _counters.countClients(facilityId);
      if (_countsFacilityId != facilityId || _countsBuilt) return;
      _setCounts(counted);
    } catch (e) {
      debugPrint('Could not count the clients: $e');
      _counts ??= ClientCounts.empty;
      notifyListeners();
    }
  }

  void _setCounts(ClientCounts counts) {
    _counts = counts;
    if (_cardsWanted) unawaited(_loadCardExtras());
    notifyListeners();
  }

  /// After a write here: the server's counter follows on its own; counted
  /// from the clients, the count is taken again.
  void _afterClientWrite(String facilityId) {
    _clientsById.clear();
    _knownClients.clear();
    if (facilityId == _countsFacilityId && !_countsBuilt) unawaited(_countFromClients(facilityId));
  }

  /// Clear the facility's figures and lists (sign-out, facility change).
  void clear() {
    _countsSubscription?.cancel();
    _countsSubscription = null;
    _countsFacilityId = null;
    _counts = null;
    _countsBuilt = false;
    _cardsWanted = false;
    _newThisMonth = null;
    _lastAdded = null;
    _clientsById.clear();
    _knownClients.clear();
    // The list pages too: an open session would otherwise be reused as it
    // was when the screen opens again (its filters don't name the facility).
    clientsListController.disposeSession();
    debtorsListController.disposeSession();
    notifyListeners();
  }

  // The Clients cards' other two figures (only while the Clients screen
  // wants them): a count of this month's new clients and the newest client.
  // Two reads, taken again whenever the counts change.
  bool _cardsWanted = false;
  int? _newThisMonth;
  Client? _lastAdded;
  int? get newThisMonth => _newThisMonth;
  Client? get lastAdded => _lastAdded;

  /// The Clients cards are shown: their two figures load (done when the
  /// Future is), and follow the counts from then on.
  Future<void> loadCardExtras() {
    _cardsWanted = true;
    return _loadCardExtras();
  }

  Future<void> _loadCardExtras() async {
    final facilityId = _countsFacilityId;
    if (facilityId == null || facilityId.isEmpty) return;
    final clients = _firestore.collection(Collections.facilities).doc(facilityId).collection(Collections.clients);
    final now = AppClock.now();
    try {
      final results = await Future.wait<Object?>([
        clients
            .where(Fields.createdAt, isGreaterThanOrEqualTo: Timestamp.fromDate(DateTime(now.year, now.month)))
            .where(Fields.createdAt, isLessThan: Timestamp.fromDate(DateTime(now.year, now.month + 1)))
            .count()
            .get(),
        clients.orderBy(Fields.createdAt, descending: true).limit(AppLimits.single).get(),
      ]);
      if (facilityId != _countsFacilityId) return;
      _newThisMonth = (results[0] as AggregateQuerySnapshot).count ?? 0;
      final newest = (results[1] as QuerySnapshot<Map<String, dynamic>>).docs;
      _lastAdded = newest.isEmpty ? null : Client.fromMap(newest.first.id, newest.first.data());
      notifyListeners();
    } catch (e) {
      debugPrint('Could not load the Clients cards: $e');
    }
  }

  // One client, read when a panel shows it (the sale and service panels'
  // phone number). Kept for the session; dropped on a client write here.
  final Map<String, Future<Client?>> _clientsById = {};
  final Map<String, Client?> _knownClients = {};

  /// The client [id] of [facilityId]: one read the first time, then kept.
  /// Null when there is no such client (any more), or it could not be read
  /// (kept too, so a panel does not read again on every build).
  Future<Client?> clientById(String facilityId, String id) {
    final key = '$facilityId/$id';
    return _clientsById.putIfAbsent(key, () async {
      Client? client;
      try {
        final doc =
            await _firestore.collection(Collections.facilities).doc(facilityId).collection(Collections.clients).doc(id).get();
        final data = doc.data();
        client = data == null ? null : Client.fromMap(doc.id, data);
      } catch (e) {
        debugPrint('Could not read client $id: $e');
      }
      if (_clientsById.containsKey(key)) _knownClients[key] = client;
      return client;
    });
  }

  /// [clientById]'s answer when it has arrived: known false until then.
  ({bool known, Client? client}) knownClient(String facilityId, String id) {
    final key = '$facilityId/$id';
    return (known: _knownClients.containsKey(key), client: _knownClients[key]);
  }

  /// The Dashboard search (BE1c-2a, owner decision: a prefix search, as the
  /// Clients screen's): clients whose name starts with [query] (nameLower),
  /// or, for something that looks like a phone number, whose phone does
  /// (phoneKey). At most [limit]; existing single-field indexes.
  Future<List<Client>> searchClientsByNameOrPhone(String facilityId, String query, {required int limit}) async {
    final q = query.trim().toLowerCase();
    if (q.isEmpty || limit <= 0) return [];
    final phonePrefix = ClientDuplicateMatcher.phoneSearchPrefix(q);
    final field = phonePrefix != null ? 'phoneKey' : 'nameLower';
    final prefix = phonePrefix ?? q;
    final snapshot = await _firestore
        .collection(Collections.facilities)
        .doc(facilityId)
        .collection(Collections.clients)
        .where(field, isGreaterThanOrEqualTo: prefix)
        .where(field, isLessThan: '$prefix')
        .orderBy(field)
        .limit(limit)
        .get();
    return snapshot.docs.map((doc) => Client.fromMap(doc.id, doc.data())).toList();
  }

  // ==================== PAGINATED (Clients browse screen) ====================

  String? _pagedFacilityId;
  String? _activeTypeFilter; // null = no type filter ("All")

  /// Starts (or restarts) the paginated client list for browsing - the
  /// first page loads live via initStream(); loadMoreClients() below
  /// fetches additional pages as the user scrolls. Called again
  /// whenever the type filter changes, since that changes the
  /// underlying query itself, not just a local filter.
  void listenToClientsPaginated(String facilityId, {String? typeFilter}) {
    if (facilityId.isEmpty) return;
    _pagedFacilityId = facilityId;
    _activeTypeFilter = typeFilter;

    Query query = _firestore
        .collection(Collections.facilities)
        .doc(facilityId)
        .collection(Collections.clients)
        .orderBy('name');

    if (typeFilter != null) {
      query = query.where('types', arrayContains: typeFilter);
    }

    initStream(query: query, limit: AppLimits.clientsFirstPage);
  }

  /// Loads the next page of clients, using whichever query (with or
  /// without a type filter) is currently active.
  Future<void> loadMorePagedClients() async {
    if (_pagedFacilityId == null) return;

    Query query = _firestore
        .collection(Collections.facilities)
        .doc(_pagedFacilityId)
        .collection(Collections.clients)
        .orderBy('name');

    if (_activeTypeFilter != null) {
      query = query.where('types', arrayContains: _activeTypeFilter);
    }

    await loadMore(query: query, limit: AppLimits.clientsNextPage);
  }

  /// Direct, one-time search against Firestore itself - not a filter
  /// over whatever's currently paginated in, since that would only ever
  /// find matches among however many clients happen to be loaded so
  /// far. Requires nameLower to be present on the document - see the
  /// note on rebuildSearchIndex() below for what that means for clients
  /// created before this field existed.
  Future<List<Client>> searchClientsByName(String facilityId, String query) async {
    if (query.trim().isEmpty) return [];
    final q = query.trim().toLowerCase();

    final snapshot = await _firestore
        .collection(Collections.facilities)
        .doc(facilityId)
        .collection(Collections.clients)
        .orderBy('nameLower')
        .where('nameLower', isGreaterThanOrEqualTo: q)
        .where('nameLower', isLessThan: '$q\uf8ff')
        .limit(AppLimits.clientSearchResults)
        .get();

    return snapshot.docs.map((doc) => Client.fromMap(doc.id, doc.data())).toList();
  }

  /// One-time, admin-triggered backfill for clients created before
  /// nameLower and phoneKey existed - without this, a client who's never
  /// been opened and re-saved since those fields shipped simply won't have
  /// them on their document at all, and Firestore queries can't match a
  /// field that isn't there: they'd be missed by name search and by the
  /// duplicate check. This is NOT run automatically (that would mean
  /// re-downloading the entire collection on every app load, exactly what
  /// pagination is meant to avoid) - it's meant to be triggered once,
  /// deliberately, from Settings.
  Future<int> rebuildSearchIndex(String facilityId) async {
    final snapshot = await _firestore
        .collection(Collections.facilities)
        .doc(facilityId)
        .collection(Collections.clients)
        .get();

    // Firestore allows at most 500 writes per batch, and every older client
    // now needs one - so commit in chunks rather than one big batch.
    var batch = _firestore.batch();
    var inBatch = 0;
    var updated = 0;

    for (final doc in snapshot.docs) {
      final data = doc.data();
      final updates = <String, dynamic>{};

      if (data['nameLower'] == null) {
        final name = (data['name'] as String?) ?? '';
        updates['nameLower'] = name.toLowerCase();
      }
      // Written even when null (a phone too short to compare), so such a
      // client isn't picked up again on every run.
      if (!data.containsKey('phoneKey')) {
        updates['phoneKey'] = ClientDuplicateMatcher.phoneKey((data['phone'] as String?) ?? '');
      }
      if (updates.isEmpty) continue;

      batch.update(doc.reference, updates);
      updated++;
      inBatch++;
      if (inBatch >= 400) {
        await batch.commit();
        batch = _firestore.batch();
        inBatch = 0;
      }
    }

    if (inBatch > 0) await batch.commit();
    return updated;
  }

  // ==================== Clients browse screen: real cursor pagination ====================
  //
  // A third, separate mechanism, alongside the unbounded
  // listenToClients() above (Debtors' lookup needs) and the
  // PaginatedStreamLoader mixin's own paginated path (whose first page
  // is still a live listener - the exact instability this replaces).
  // Ordered by createdAt, not name - name is user-editable and isn't a
  // reliable, monotonic field for a stable cursor, the same reason
  // ServiceProvider's equivalent section uses serviceDate rather than
  // a field someone can freely edit after the fact.
  //
  // PAGE2 (owner decision): on PC/tablet (byName) the list is ordered by
  // name instead, A to Z, a cursor of (name, document id) and pages of
  // pageSize + 1 (CursorPage.fromDocs). An edited name can move a client
  // between pages while someone browses; accepted for a list people scan
  // alphabetically. The phone keeps the newest-first list above, unchanged.
  //
  // PAGE2b: A to Z orders by nameLower, so "alice" sorts with the A names
  // (by `name`, Firestore's order is case-sensitive: lower case after Z).
  // A query ordered by a field leaves out documents without it, and clients
  // saved before nameLower existed lack it (no backfill: owner decision). So
  // nobody is silently lost, the first page checks the facility once
  // (_allHaveNameLower) and, if any client lacks nameLower, keeps ordering by
  // `name` as before.

  /// searchTerm reuses the exact same nameLower prefix-match
  /// searchClientsByName already used - see SaleProvider's identical
  /// field for why a search term can't combine with the snapshot
  /// boundary in the same query (Firestore's one-range-filter-per-query
  /// limit), and why that's an accepted, deliberate trade-off here too.
  ({String searchTerm, String typeFilter, String statusFilter, bool byName}) _clientsListQuery =
      (searchTerm: '', typeFilter: 'All', statusFilter: 'All', byName: false);

  late final CursorPaginatedListController<Client> clientsListController;

  String? _clientsListFacilityId;

  /// [byName]: the PC/tablet list (PAGE2): A to Z, pageSize + 1 a page, and
  /// a search on name or phone; false: the phone's newest-first list.
  ({String searchTerm, String typeFilter, String statusFilter, bool byName}) updateClientsListFilters({
    required String facilityId,
    required String searchTerm,
    required String typeFilter,
    required String statusFilter,
    bool byName = false,
  }) {
    _clientsListFacilityId = facilityId;
    _clientsListQuery = (
      searchTerm: searchTerm.trim().toLowerCase(),
      typeFilter: typeFilter,
      statusFilter: statusFilter,
      byName: byName,
    );
    return _clientsListQuery;
  }

  Future<CursorPage<Client>> _fetchClientsListPage({
    required DateTime snapshotAt,
    required int pageSize,
    DocumentSnapshot<Map<String, dynamic>>? startAfterDocument,
  }) async {
    final facilityId = _clientsListFacilityId;
    if (facilityId == null) {
      return const CursorPage(items: [], lastDocument: null, hasMore: false);
    }

    final q = _clientsListQuery;
    final hasSearch = q.searchTerm.isNotEmpty;
    Query<Map<String, dynamic>> query =
        _firestore.collection(Collections.facilities).doc(facilityId).collection(Collections.clients);

    if (q.typeFilter != 'All') {
      query = query.where('types', arrayContains: q.typeFilter);
    }
    if (q.statusFilter != 'All') {
      query = query.where(Fields.status, isEqualTo: q.statusFilter);
    }

    if (q.byName) return _fetchClientsByName(query, q.searchTerm, pageSize, startAfterDocument);

    // PAGE2c: the phone searches a phone number too, the same way as
    // PC/tablet (ClientDuplicateMatcher.phoneSearchPrefix): one query either
    // way. Indexes: types / status + phoneKey + __name__ (docs/PAGE2_INDEXES.md).
    final phonePrefix = hasSearch ? ClientDuplicateMatcher.phoneSearchPrefix(q.searchTerm) : null;
    if (phonePrefix != null) {
      query = query
          .where('phoneKey', isGreaterThanOrEqualTo: phonePrefix)
          .where('phoneKey', isLessThan: '$phonePrefix\uf8ff')
          .orderBy('phoneKey')
          .orderBy(FieldPath.documentId);
    } else if (hasSearch) {
      query = query
          .where('nameLower', isGreaterThanOrEqualTo: q.searchTerm)
          .where('nameLower', isLessThan: '${q.searchTerm}\uf8ff')
          .orderBy('nameLower')
          .orderBy(FieldPath.documentId);
    } else {
      query = query
          .where(Fields.createdAt, isLessThanOrEqualTo: Timestamp.fromDate(snapshotAt))
          .orderBy(Fields.createdAt, descending: true)
          .orderBy(FieldPath.documentId, descending: true);
    }

    if (startAfterDocument != null) {
      query = query.startAfterDocument(startAfterDocument);
    }

    final snapshot = await query.limit(pageSize).get();
    return CursorPage(
      items: snapshot.docs.map((d) => Client.fromMap(d.id, d.data())).toList(),
      lastDocument: snapshot.docs.isNotEmpty ? snapshot.docs.last : null,
      hasMore: snapshot.docs.length >= pageSize,
    );
  }

  /// PAGE2: the PC/tablet page. A search that looks like a phone number
  /// (ClientDuplicateMatcher.phoneSearchPrefix, PAGE2c) is a prefix of
  /// phoneKey; anything else a prefix of nameLower (case-insensitive). Both
  /// fields are written on every save; a client older than them is found
  /// only after the backfill
  /// (rebuildSearchIndex; no screen opens its dialog yet, see
  /// docs/PAGE2_SEARCH_PROPOSAL.md). Indexes: docs/PAGE2_INDEXES.md.
  Future<CursorPage<Client>> _fetchClientsByName(
    Query<Map<String, dynamic>> filtered,
    String searchTerm,
    int pageSize,
    DocumentSnapshot<Map<String, dynamic>>? startAfterDocument,
  ) async {
    var query = filtered;
    final phonePrefix = ClientDuplicateMatcher.phoneSearchPrefix(searchTerm);
    if (phonePrefix != null) {
      query = query
          .where('phoneKey', isGreaterThanOrEqualTo: phonePrefix)
          .where('phoneKey', isLessThan: '$phonePrefix\uf8ff')
          .orderBy('phoneKey');
    } else if (searchTerm.isNotEmpty) {
      query = query
          .where('nameLower', isGreaterThanOrEqualTo: searchTerm)
          .where('nameLower', isLessThan: '$searchTerm\uf8ff')
          .orderBy('nameLower');
    } else {
      if (startAfterDocument == null) _byNameOrder = await _allHaveNameLower() ? 'nameLower' : 'name';
      query = query.orderBy(_byNameOrder);
    }
    // No explicit orderBy(documentId): Firestore already breaks ties by
    // __name__ ascending (the indexes end with it) and startAfterDocument
    // uses it, so the cursor is exact. (The test fake misorders an explicit
    // one after a string field: "Client 19" came before "Client 00".)
    if (startAfterDocument != null) query = query.startAfterDocument(startAfterDocument);
    final snapshot = await query.limit(pageSize + 1).get();
    return CursorPage.fromDocs(snapshot.docs, pageSize, (d) => Client.fromMap(d.id, d.data()));
  }

  /// The field the A to Z browse pages order by; set on its first page, so
  /// Next and Previous keep the cursor's own order.
  String _byNameOrder = 'name';

  /// Facilities whose every client had nameLower when checked. Once true it
  /// stays true for the session: every client write in the app adds it
  /// (Client.searchIndexFields, page2b_client_write_paths_test).
  final Set<String> _nameLowerComplete = {};

  /// PAGE2b: whether ordering by nameLower would keep every client of the
  /// facility: two counts of the whole collection (single-field indexes, a
  /// read each, at most once a session when true). A missing field fails
  /// `>= ''`, as it is left out of `orderBy`. Any error: false (order by
  /// `name`, which loses no one).
  Future<bool> _allHaveNameLower() async {
    final facilityId = _clientsListFacilityId;
    if (facilityId == null) return false;
    if (_nameLowerComplete.contains(facilityId)) return true;
    try {
      final clients = _firestore.collection(Collections.facilities).doc(facilityId).collection(Collections.clients);
      final counts = await Future.wait([
        clients.count().get(),
        clients.where('nameLower', isGreaterThanOrEqualTo: '').count().get(),
      ]);
      final complete = counts[0].count == counts[1].count;
      if (complete) _nameLowerComplete.add(facilityId);
      return complete;
    } catch (e) {
      debugPrint('A to Z: nameLower check failed, ordering by name: $e');
      return false;
    }
  }

  Future<int> _countNewClients({required DateTime after}) async {
    final facilityId = _clientsListFacilityId;
    if (facilityId == null) return 0;

    final q = _clientsListQuery;
    if (q.searchTerm.isNotEmpty) return 0;

    Query<Map<String, dynamic>> query = _firestore
        .collection(Collections.facilities)
        .doc(facilityId)
        .collection(Collections.clients)
        .where(Fields.createdAt, isGreaterThan: Timestamp.fromDate(after));
    if (q.typeFilter != 'All') {
      query = query.where('types', arrayContains: q.typeFilter);
    }
    if (q.statusFilter != 'All') {
      query = query.where(Fields.status, isEqualTo: q.statusFilter);
    }

    final agg = await query.count().get();
    return agg.count ?? 0;
  }

  // ==================== Debtors screen: clients where balance > 0 ====================
  //
  // A separate cursor session from clientsListController above - same
  // controller type, since this is still "browse one collection,
  // filtered and sorted," but a distinct instance so the Debtors and
  // Clients screens don't share (and clobber) each other's session
  // state if both happen to be relevant at once.
  //
  // debtOverdueDays is no longer a fixed constant here - it's a real,
  // per-facility, admin-configurable setting (FacilityProvider.
  // debtOverdueDays), passed in below by whoever calls
  // updateDebtorsListFilters. Individual debt records remain the
  // source of truth for the exact overdue amount; this and
  // oldestUnpaidDebtDate are only maintained summaries that let this
  // list-level filtering stay a real query instead of loading every
  // debt.

  late final CursorPaginatedListController<Client> debtorsListController;

  String? _debtorsListFacilityId;

  /// searchTerm: prefix match against nameLower, same trade-off as
  /// every other module this session - can't combine with the
  /// balance/oldestUnpaidDebtDate range in the same query, so an active
  /// search is a point-in-time lookup across all debtors, not bounded
  /// by the status/range filters. statusFilter is 'All' | 'Overdue' |
  /// 'Current'. overdueRangeFilter is 'All' | 'bucket1' | 'bucket2' |
  /// 'bucket3' - stable keys, not display text (debtors_screen.dart
  /// computes the actual shown label from these plus overdueDays,
  /// since the bucket boundaries scale with the facility's own
  /// threshold rather than staying fixed regardless of it) - only
  /// meaningful when statusFilter isn't already narrowing by itself,
  /// matching the existing screen's own
  /// filter combination logic. overdueDays is the facility's own
  /// configured threshold (FacilityProvider.debtOverdueDays) - part of
  /// the query signature, so a facility admin changing it correctly
  /// opens a fresh session rather than silently keeping stale results.
  ({String searchTerm, String statusFilter, String overdueRangeFilter, int overdueDays}) _debtorsListQuery = (
    searchTerm: '',
    statusFilter: 'All',
    overdueRangeFilter: 'All',
    overdueDays: 30,
  );

  ({String searchTerm, String statusFilter, String overdueRangeFilter, int overdueDays}) updateDebtorsListFilters({
    required String facilityId,
    required String searchTerm,
    required String statusFilter,
    required String overdueRangeFilter,
    required int overdueDays,
  }) {
    _debtorsListFacilityId = facilityId;
    _debtorsListQuery = (
      searchTerm: searchTerm.trim().toLowerCase(),
      statusFilter: statusFilter,
      overdueRangeFilter: overdueRangeFilter,
      overdueDays: overdueDays,
    );
    return _debtorsListQuery;
  }

  /// Bounds for the active status/range filter, in terms of
  /// oldestUnpaidDebtDate - null,null means "no overdue-based filter is
  /// active," which tells the fetch method to range on balance instead.
  (DateTime? olderThanOrEqual, DateTime? newerThan) _overdueDateBounds(
    ({String searchTerm, String statusFilter, String overdueRangeFilter, int overdueDays}) q,
    DateTime now,
  ) {
    if (q.statusFilter == 'Overdue') {
      return (now.subtract(Duration(days: q.overdueDays)), null);
    }
    if (q.statusFilter == 'Current') {
      return (null, now.subtract(Duration(days: q.overdueDays)));
    }
    switch (q.overdueRangeFilter) {
      case 'bucket1':
        return (now.subtract(AppRanges.day), now.subtract(Duration(days: q.overdueDays)));
      case 'bucket2':
        return (
          now.subtract(Duration(days: q.overdueDays + 1)),
          now.subtract(Duration(days: q.overdueDays * 2)),
        );
      case 'bucket3':
        return (now.subtract(Duration(days: q.overdueDays * 2)), null);
      default:
        return (null, null);
    }
  }

  Future<CursorPage<Client>> _fetchDebtorsListPage({
    required DateTime snapshotAt,
    required int pageSize,
    DocumentSnapshot<Map<String, dynamic>>? startAfterDocument,
  }) async {
    final facilityId = _debtorsListFacilityId;
    if (facilityId == null) {
      return const CursorPage(items: [], lastDocument: null, hasMore: false);
    }

    final q = _debtorsListQuery;
    final hasSearch = q.searchTerm.isNotEmpty;
    Query<Map<String, dynamic>> query =
        _firestore.collection(Collections.facilities).doc(facilityId).collection(Collections.clients);

    if (hasSearch) {
      query = query
          .where('nameLower', isGreaterThanOrEqualTo: q.searchTerm)
          .where('nameLower', isLessThan: '${q.searchTerm}\uf8ff')
          .orderBy('nameLower')
          .orderBy(FieldPath.documentId);
    } else {
      final (olderThanOrEqual, newerThan) = _overdueDateBounds(q, snapshotAt);
      if (olderThanOrEqual != null || newerThan != null) {
        // An overdue-based filter is active - range on
        // oldestUnpaidDebtDate instead of balance (Firestore allows
        // only one inequality field per query). Any client with an
        // actual unpaid debt has this field set, so this stays
        // implicitly scoped to real debtors without also needing
        // balance > 0 in the same query.
        if (olderThanOrEqual != null) {
          query = query.where('oldestUnpaidDebtDate', isLessThanOrEqualTo: Timestamp.fromDate(olderThanOrEqual));
        }
        if (newerThan != null) {
          query = query.where('oldestUnpaidDebtDate', isGreaterThan: Timestamp.fromDate(newerThan));
        }
        query = query
            .orderBy('oldestUnpaidDebtDate')
            .orderBy(FieldPath.documentId);
      } else {
        query = query
            .where('balance', isGreaterThan: 0)
            .orderBy('balance', descending: true)
            .orderBy(FieldPath.documentId, descending: true);
      }
    }

    if (startAfterDocument != null) {
      query = query.startAfterDocument(startAfterDocument);
    }

    final snapshot = await query.limit(pageSize).get();
    return CursorPage(
      items: snapshot.docs.map((d) => Client.fromMap(d.id, d.data())).toList(),
      lastDocument: snapshot.docs.isNotEmpty ? snapshot.docs.last : null,
      hasMore: snapshot.docs.length >= pageSize,
    );
  }

  /// Facility-wide totals for the Debtors metrics row - real Firestore
  /// aggregate queries, so these reflect every debtor, not just
  /// whichever page the list has loaded so far.
  Future<({int totalDebtors, double totalOwed, int overdueDebtors})> fetchDebtorsMetrics(
      String facilityId, {required int overdueDays}) async {
    final clientsRef = _firestore.collection(Collections.facilities).doc(facilityId).collection(Collections.clients);
    final debtorsQuery = clientsRef.where('balance', isGreaterThan: 0);

    final countAgg = await debtorsQuery.count().get();
    final sumAgg = await debtorsQuery.aggregate(sum('balance')).get();
    final overdueAgg = await clientsRef
        .where('oldestUnpaidDebtDate',
            isLessThanOrEqualTo: Timestamp.fromDate(AppClock.now().subtract(Duration(days: overdueDays))))
        .count()
        .get();

    return (
      totalDebtors: countAgg.count ?? 0,
      totalOwed: (sumAgg.getSum('balance') ?? 0).toDouble(),
      overdueDebtors: overdueAgg.count ?? 0,
    );
  }

  // ==================== WRITE / MUTATE ====================

  /// Looks for an existing client that is, in practice, the same person as
  /// the one about to be saved - same phone number (in any format) or a
  /// similar name. See [ClientDuplicateMatcher] for exactly what counts.
  ///
  /// Queries the database rather than the clients currently loaded in the
  /// app: the Clients list only ever holds a page or two at a time, so
  /// checking against it would miss most of the facility's clients.
  ///
  /// [excludeClientId] is the client being edited (so it doesn't match
  /// itself); [checkName]/[checkPhone] let an edit check only what changed.
  /// Phone is checked first, and wins if both match.
  Future<SimilarClientMatch?> findSimilarClient(
    String facilityId, {
    required String name,
    required String phone,
    String? excludeClientId,
    bool checkName = true,
    bool checkPhone = true,
  }) async {
    final clients = _firestore.collection(Collections.facilities).doc(facilityId).collection(Collections.clients);

    if (checkPhone) {
      final key = ClientDuplicateMatcher.phoneKey(phone);
      if (key != null) {
        // phoneKey finds every client saved or backfilled since it existed;
        // the variants query finds older ones typed in a common format.
        final snaps = await Future.wait([
          clients.where('phoneKey', isEqualTo: key).limit(AppLimits.duplicatePhoneCandidates).get(),
          clients.where('phone', whereIn: ClientDuplicateMatcher.phoneVariants(phone)).limit(AppLimits.duplicatePhoneCandidates).get(),
        ]);
        for (final snap in snaps) {
          for (final doc in snap.docs) {
            if (doc.id == excludeClientId) continue;
            final candidate = Client.fromMap(doc.id, doc.data());
            if (ClientDuplicateMatcher.phoneKey(candidate.phone) == key) {
              return SimilarClientMatch(candidate, matchedByPhone: true);
            }
          }
        }
      }
    }

    if (checkName) {
      // Candidates are clients whose name starts like any of the first three
      // words typed (first three letters of each) - that finds reordered
      // names and a typo late in a word. The exact "is this similar" test
      // then runs on those few, not on the whole collection.
      final words = ClientDuplicateMatcher.nameWords(name).take(3).toList();
      if (words.isNotEmpty) {
        final snaps = await Future.wait(words.map((word) {
          final prefix = word.length > 3 ? word.substring(0, 3) : word;
          return clients
              .where('nameLower', isGreaterThanOrEqualTo: prefix)
              .where('nameLower', isLessThan: '$prefix\uf8ff')
              .limit(AppLimits.duplicateNameCandidates)
              .get();
        }));
        final seen = <String>{};
        for (final snap in snaps) {
          for (final doc in snap.docs) {
            if (doc.id == excludeClientId || !seen.add(doc.id)) continue;
            final candidate = Client.fromMap(doc.id, doc.data());
            if (ClientDuplicateMatcher.areNamesSimilar(name, candidate.name)) {
              return SimilarClientMatch(candidate, matchedByPhone: false);
            }
          }
        }
      }
    }

    return null;
  }

  /// Add a new client (fully supports all fields from AddClientScreen)
  Future<String> addClient(
    String facilityId, {
    required String name,
    required String phone,
    required String address,
    List<String> types = const ['Farmer'],
    String? farmerSubType,
    List<String>? crops,
    List<String>? animalSpecies,
    String? businessName,
    String? vetPracticeType,
    String? notes,
  }) async {
    final clientsCollection = _firestore
        .collection(Collections.facilities)
        .doc(facilityId)
        .collection(Collections.clients);

    final docRef = await clientsCollection.add({
      'name': name,
      'phone': phone,
      ...Client.searchIndexFields(name, phone),
      'address': address,
      'balance': 0.0,
      'types': types,
      // Legacy single field kept for anything outside this app that
      // might still read it - best-effort, first selected type.
      'type': types.isNotEmpty ? types.first : '',
      'farmerSubType': farmerSubType,
      'crops': crops ?? [],
      'animalSpecies': animalSpecies ?? [],
      'businessName': businessName,
      'vetPracticeType': vetPracticeType,
      'notes': notes,
      Fields.createdAt: FieldValue.serverTimestamp(),
      Fields.updatedAt: FieldValue.serverTimestamp(),
    });
    _afterClientWrite(facilityId);

    return docRef.id;
  }

  /// Update client document
  Future<void> updateClient(String facilityId, Client client) async {
    final docRef = _firestore
        .collection(Collections.facilities)
        .doc(facilityId)
        .collection(Collections.clients)
        .doc(client.id);

    await docRef.update(client.toMap());
    _afterClientWrite(facilityId);
  }

  /// Moves a client to Trash (E3), in ONE transaction: the trash copy (the
  /// client as stored, plus deletedAt and deletedBy), the delete, and the
  /// activity entry. Refused with [ClientDeleteRefusedException], writing
  /// nothing, while the client still owes money: a balance above zero or
  /// any debts document for them (owner decision: the balance comes from
  /// the debts, so they must not go to Trash with the client). A second
  /// delete of a client already gone writes nothing.
  Future<void> deleteClient(String facilityId, String clientId) async {
    final facilityRef = _firestore.collection(Collections.facilities).doc(facilityId);
    final clientRef = facilityRef.collection(Collections.clients).doc(clientId);
    final userInfo = await _currentUserInfo();

    // A query cannot run in a transaction, so the debts are found here and
    // re-read inside it. A debt made after this query comes with a balance
    // increment in the same transaction (addSale, addService), and the
    // client read below sees that.
    final debtRefs = [
      for (final d in (await facilityRef.collection(Collections.debts).where('clientId', isEqualTo: clientId).get()).docs)
        d.reference,
    ];
    final logRef = facilityRef
        .collection(Collections.activityLogs)
        .doc('delete_client_${clientId}_${AppClock.now().millisecondsSinceEpoch}');

    // Thrown outside the transaction, so it reaches the screen as itself on
    // every platform (as RecordTrash does).
    ClientDeleteRefusedException? refusal;
    await _firestore.runTransaction((transaction) async {
      refusal = null;
      final data = (await transaction.get(clientRef)).data();
      if (data == null) return; // already deleted
      var hasDebt = false;
      var debtsOwed = 0.0;
      for (final ref in debtRefs) {
        final debt = (await transaction.get(ref)).data();
        if (debt == null) continue;
        hasDebt = true;
        debtsOwed += ((debt['amountOwed'] as num?) ?? 0).toDouble();
      }
      final balance = ((data['balance'] as num?) ?? 0).toDouble();
      if (balance > 0 || hasDebt) {
        refusal = ClientDeleteRefusedException(math.max(balance, debtsOwed));
        return;
      }

      transaction.set(facilityRef.collection(Collections.trashClients).doc(clientId), {
        ...data,
        'deletedAt': FieldValue.serverTimestamp(),
        'deletedBy': _deletedBy(),
      });
      transaction.delete(clientRef);
      ActivityLogger.logActivityIn(
        transaction,
        logRef,
        userId: userInfo[Fields.userId]!,
        userName: userInfo['userName'] ?? 'Unknown',
        actionType: ActivityType.trash.key,
        // Saved activity text: stays English.
        description: 'Deleted client ${data['name'] ?? clientId}',
      );
    });
    if (refusal != null) throw refusal!;
    RecordChanges.changed(facilityId, Collections.clients);
  }

  /// Starts the Clients and Debtors lists over after a client goes to Trash
  /// or comes back, or a sale or a service does (their balance changes): the
  /// pages are fetched once, so they would keep showing (or keep missing)
  /// them until a Refresh (BUG-1). The live list behind the pickers follows
  /// on its own.
  void _onRecordsChanged(String facilityId) {
    if (facilityId == _clientsListFacilityId) unawaited(clientsListController.refreshSession());
    if (facilityId == _debtorsListFacilityId) unawaited(debtorsListController.refreshSession());
  }

  /// Puts a client back from Trash (E3) exactly as stored, in one
  /// transaction with its activity entry. Balances and debts are not
  /// touched: the balance is the one the client had (never above zero, the
  /// delete refuses that) and comes from the debts. Already back (a second
  /// tap, a retry after a lost answer): writes nothing and returns
  /// [RestoreResult.alreadyRestored]. Not in Trash any more, or a client
  /// with the same id exists again: a StateError, nothing written.
  Future<RestoreResult> restoreClient(String clientId, String facilityId) =>
      restoreFromTrash(_firestore, clientId, facilityId, currentUserInfo: _currentUserInfo);

  /// [restoreClient], for TrashService, which has no ClientProvider.
  static Future<RestoreResult> restoreFromTrash(FirebaseFirestore firestore, String clientId, String facilityId,
      {required Future<Map<String, String>> Function() currentUserInfo}) async {
    final facilityRef = firestore.collection(Collections.facilities).doc(facilityId);
    final clientRef = facilityRef.collection(Collections.clients).doc(clientId);
    final trashRef = facilityRef.collection(Collections.trashClients).doc(clientId);
    final userInfo = await currentUserInfo();

    StateError? stop;
    final result = await firestore.runTransaction<RestoreResult?>((transaction) async {
      stop = null;
      final liveExists = (await transaction.get(clientRef)).exists;
      final data = (await transaction.get(trashRef)).data();
      if (data == null) {
        if (liveExists) return RestoreResult.alreadyRestored;
        stop = StateError('${Collections.trashClients}/$clientId is no longer in Trash');
        return null;
      }
      if (liveExists) {
        // Never overwrite a live client (a sale can re-create one as a
        // stub, RUNBOOK2 LATER 1): the trash copy stays.
        stop = StateError('${Collections.clients}/$clientId exists again');
        return null;
      }

      final restored = Map.of(data)..remove('deletedAt')..remove('deletedBy');
      // PAGE2b: a client trashed before nameLower and phoneKey existed comes
      // back with them (worked out from its own name and phone, which stay
      // as stored), so a restored client is never missing from search or A to Z.
      final name = data['name'];
      if (name is String) restored.addAll(Client.searchIndexFields(name, (data['phone'] as String?) ?? ''));
      transaction.set(clientRef, restored);
      transaction.delete(trashRef);
      final deletedAt = data['deletedAt'];
      ActivityLogger.logActivityIn(
        transaction,
        facilityRef
            .collection(Collections.activityLogs)
            .doc('restore_client_${clientId}_${deletedAt is Timestamp ? deletedAt.millisecondsSinceEpoch : 0}'),
        userId: userInfo[Fields.userId]!,
        userName: userInfo['userName'] ?? 'Unknown',
        actionType: ActivityType.trash.key,
        description: 'Restored ${data['name'] ?? Collections.clients}',
      );
      return RestoreResult.restored;
    });

    if (result == null) throw stop!;
    RecordChanges.changed(facilityId, Collections.clients);
    return result;
  }

  @override
  void dispose() {
    _countsSubscription?.cancel();
    _recordChanges.cancel();
    _clientChanges.cancel();
    super.dispose();
  }
}
