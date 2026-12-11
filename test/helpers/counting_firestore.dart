// ignore_for_file: subtype_of_sealed_class
// PH4: the fake Firestore with counters, to measure what a screen costs.
// Every get() and snapshots() through it is counted: [listeners] is how many
// live listeners are open now, [reads] the documents billed (each document a
// get returns, every document of a listener's first answer, then each
// changed document).
import 'dart:async';
import 'test_clock.dart';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:fake_cloud_firestore/fake_cloud_firestore.dart';

class CountingFirestore implements FirebaseFirestore {
  CountingFirestore([FakeFirebaseFirestore? inner]) : inner = inner ?? FakeFirebaseFirestore(clock: testFirestoreClock);

  final FakeFirebaseFirestore inner;
  int listeners = 0;
  int reads = 0;
  int gets = 0;
  int listens = 0;

  /// PH5a: while set, every query get fails (a list's error state).
  bool failGets = false;

  /// PAGE1b: while set, a query (get or count) filtered on actionType fails
  /// with failed-precondition, as Firestore does while its composite index is
  /// not deployed or still building. Counted in [gets], never in [reads].
  bool failActionTypeQueries = false;

  /// PAGE1b: while set, every count() fails with another error (unavailable):
  /// the numbers cannot be read.
  bool failCounts = false;

  /// PH5a: while set, every query get waits for it (a list's loading state).
  Completer<void>? holdGets;

  /// PH5b: while set, every query listener's answers wait for it (a live list's
  /// loading state).
  Completer<void>? holdListens;

  /// PH6: while set, a new query listener answers with an error (a live
  /// list's error state).
  bool failListens = false;

  /// PH7b: while set, a document get fails (View Reports' error state).
  bool failDocGets = false;

  /// UX8: while set, every document get waits for it (Business Pulse loading
  /// after the charts have drawn).
  Completer<void>? holdDocGets;

  void resetCounts() {
    reads = 0;
    gets = 0;
    listens = 0;
  }

  @override
  CollectionReference<Map<String, dynamic>> collection(String path) => _Collection(this, inner.collection(path));

  @override
  DocumentReference<Map<String, dynamic>> doc(String path) => _Doc(this, inner.doc(path));

  Future<QuerySnapshot<Map<String, dynamic>>> _get(Query<Map<String, dynamic>> q) async {
    gets++;
    await holdGets?.future;
    if (failGets) throw FirebaseException(plugin: 'cloud_firestore', code: 'unavailable');
    final snap = await q.get();
    reads += snap.docs.length;
    return snap;
  }

  Stream<S> _listen<S>(Stream<S> Function() open, int Function(S snap, bool first) billed, {bool query = false}) {
    late StreamSubscription<S> sub;
    late StreamController<S> controller;
    var first = true;
    controller = StreamController<S>(
      onListen: () {
        listens++;
        listeners++;
        if (query && failListens) {
          sub = const Stream<Never>.empty().listen(null);
          controller.addError(FirebaseException(plugin: 'cloud_firestore', code: 'unavailable'));
          return;
        }
        sub = open().listen((s) {
          void deliver() {
            reads += billed(s, first);
            first = false;
            controller.add(s);
          }

          final hold = query ? holdListens : null;
          hold == null || hold.isCompleted ? deliver() : hold.future.then((_) => deliver());
        }, onError: controller.addError);
      },
      onCancel: () async {
        listeners--;
        await sub.cancel();
      },
    );
    return controller.stream;
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _Query implements Query<Map<String, dynamic>> {
  _Query(this.db, this.q, [this.byActionType = false]);

  final CountingFirestore db;
  final Query<Map<String, dynamic>> q;

  // PAGE1b: this query filters on actionType (the category indexes).
  final bool byActionType;

  @override
  Query<Map<String, dynamic>> where(Object field,
          {Object? isEqualTo,
          Object? isNotEqualTo,
          Object? isLessThan,
          Object? isLessThanOrEqualTo,
          Object? isGreaterThan,
          Object? isGreaterThanOrEqualTo,
          Object? arrayContains,
          Iterable<Object?>? arrayContainsAny,
          Iterable<Object?>? whereIn,
          Iterable<Object?>? whereNotIn,
          bool? isNull}) =>
      _Query(
          db,
          q.where(field,
              isEqualTo: isEqualTo,
              isNotEqualTo: isNotEqualTo,
              isLessThan: isLessThan,
              isLessThanOrEqualTo: isLessThanOrEqualTo,
              isGreaterThan: isGreaterThan,
              isGreaterThanOrEqualTo: isGreaterThanOrEqualTo,
              arrayContains: arrayContains,
              arrayContainsAny: arrayContainsAny,
              whereIn: whereIn,
              whereNotIn: whereNotIn,
              isNull: isNull),
          byActionType || field == 'actionType');

  @override
  Query<Map<String, dynamic>> orderBy(Object field, {bool descending = false}) =>
      _Query(db, q.orderBy(field, descending: descending), byActionType);

  @override
  Query<Map<String, dynamic>> limit(int limit) => _Query(db, q.limit(limit), byActionType);

  // PH7b: Past Reports pages with a cursor and counts with an aggregate (one
  // get, billed as one read).
  @override
  Query<Map<String, dynamic>> startAfterDocument(DocumentSnapshot documentSnapshot) =>
      _Query(db, q.startAfterDocument(documentSnapshot), byActionType);

  @override
  AggregateQuery count() {
    db.gets++;
    // PAGE1b: a missing index fails the query; a refused query bills nothing.
    if (byActionType && db.failActionTypeQueries) return _FailingCount(_missingIndex());
    if (db.failCounts) return _FailingCount(FirebaseException(plugin: 'cloud_firestore', code: 'unavailable'));
    db.reads++;
    return q.count();
  }

  // PAGE1: a sum/count aggregate (Payments' range totals), billed as one
  // read like count().
  @override
  AggregateQuery aggregate(AggregateField aggregateField1,
      [AggregateField? aggregateField2, AggregateField? aggregateField3, AggregateField? aggregateField4,
      AggregateField? aggregateField5, AggregateField? aggregateField6, AggregateField? aggregateField7,
      AggregateField? aggregateField8, AggregateField? aggregateField9, AggregateField? aggregateField10,
      AggregateField? aggregateField11, AggregateField? aggregateField12, AggregateField? aggregateField13,
      AggregateField? aggregateField14, AggregateField? aggregateField15, AggregateField? aggregateField16,
      AggregateField? aggregateField17, AggregateField? aggregateField18, AggregateField? aggregateField19,
      AggregateField? aggregateField20, AggregateField? aggregateField21, AggregateField? aggregateField22,
      AggregateField? aggregateField23, AggregateField? aggregateField24, AggregateField? aggregateField25,
      AggregateField? aggregateField26, AggregateField? aggregateField27, AggregateField? aggregateField28,
      AggregateField? aggregateField29, AggregateField? aggregateField30]) {
    db.gets++;
    db.reads++;
    return q.aggregate(aggregateField1, aggregateField2);
  }

  @override
  Future<QuerySnapshot<Map<String, dynamic>>> get([GetOptions? options]) async {
    if (byActionType && db.failActionTypeQueries) {
      db.gets++;
      throw _missingIndex();
    }
    return db._get(q);
  }

  @override
  Stream<QuerySnapshot<Map<String, dynamic>>> snapshots(
          {bool includeMetadataChanges = false, ListenSource source = ListenSource.defaultSource}) =>
      db._listen(() => q.snapshots(), (s, first) => first ? s.docs.length : s.docChanges.length, query: true);

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _Collection extends _Query implements CollectionReference<Map<String, dynamic>> {
  _Collection(CountingFirestore db, this.c) : super(db, c);

  final CollectionReference<Map<String, dynamic>> c;

  @override
  DocumentReference<Map<String, dynamic>> doc([String? path]) => _Doc(db, c.doc(path));

  @override
  Future<DocumentReference<Map<String, dynamic>>> add(Map<String, dynamic> data) => c.add(data);

  @override
  String get id => c.id;

  @override
  String get path => c.path;
}

class _Doc implements DocumentReference<Map<String, dynamic>> {
  _Doc(this.db, this.d);

  final CountingFirestore db;
  final DocumentReference<Map<String, dynamic>> d;

  @override
  CollectionReference<Map<String, dynamic>> collection(String path) => _Collection(db, d.collection(path));

  @override
  Future<DocumentSnapshot<Map<String, dynamic>>> get([GetOptions? options]) async {
    db.gets++;
    if (db.failDocGets) throw FirebaseException(plugin: 'cloud_firestore', code: 'unavailable');
    await db.holdDocGets?.future;
    final snap = await d.get();
    db.reads++;
    return snap;
  }

  @override
  Stream<DocumentSnapshot<Map<String, dynamic>>> snapshots(
          {bool includeMetadataChanges = false, ListenSource source = ListenSource.defaultSource}) =>
      db._listen(() => d.snapshots(), (_, __) => 1);

  @override
  Future<void> set(Map<String, dynamic> data, [SetOptions? options]) => d.set(data, options);

  @override
  String get id => d.id;

  @override
  String get path => d.path;

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

// PAGE1b: what Firestore throws for a query whose composite index is missing
// or still building.
FirebaseException _missingIndex() => FirebaseException(
    plugin: 'cloud_firestore', code: 'failed-precondition', message: 'The query requires an index.');

class _FailingCount implements AggregateQuery {
  _FailingCount(this.error);

  final FirebaseException error;

  @override
  Future<AggregateQuerySnapshot> get({AggregateSource source = AggregateSource.server}) async => throw error;

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}
