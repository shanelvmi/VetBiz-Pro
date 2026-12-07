import 'dart:async';

import 'package:cloud_functions/cloud_functions.dart';

import '../config/app_limits.dart';
import '../config/app_timeouts.dart';
import 'membership_service.dart' show kMembershipFunctionsRegion;

/// The three server jobs that remove a facility's data, by callable name.
enum FacilityDeletionJob {
  /// Wipe All Business Data (Manage Account): the records go, the facility,
  /// its team, its subscription record and its activity log stay.
  wipe('wipeFacilityData'),

  /// A facility admin deleting a facility they created (Facilities screen).
  deleteOwn('deleteOwnFacility'),

  /// A Platform Admin deleting any facility (operator console).
  deleteAny('deleteFacility');

  const FacilityDeletionJob(this.callable);
  final String callable;
}

/// A wipe or delete that stopped with a failure. Nothing was reported as done;
/// [removed] records went before it stopped, and running the same job again
/// carries on from there (the server keeps the facility flagged).
class FacilityDeletionFailed implements Exception {
  const FacilityDeletionFailed({required this.removed, required this.step, required this.code});

  final int removed;
  final String step;
  final String code;

  @override
  String toString() => 'FacilityDeletionFailed(step: $step, code: $code, removed: $removed)';
}

/// Runs a wipe or a facility delete to the end (BE1b-3).
///
/// The server does about 40 seconds of work per call and answers
/// `{done, removed, failures}`, so a facility with hundreds of thousands of
/// records takes many calls. This keeps calling until `done` is true, reports
/// the running total through `onProgress`, and never returns normally unless
/// the server said done with no failure:
///
/// - a failure in the answer throws [FacilityDeletionFailed];
/// - `busy` (another call of the same job is still working, for example one
///   whose answer was lost) waits a moment and asks again;
/// - for a delete, `not-found` after the first call means an earlier call
///   already finished it (its answer was lost): that is done.
///
/// The callables run in africa-south1, next to the database, like the
/// membership ones ([kMembershipFunctionsRegion]).
class FacilityDeletionService {
  FacilityDeletionService({FirebaseFunctions? functions, Future<void> Function(Duration)? wait})
      : _functions = functions ?? FirebaseFunctions.instanceFor(region: kMembershipFunctionsRegion),
        _wait = wait ?? ((d) => Future<void>.delayed(d));

  final FirebaseFunctions _functions;
  final Future<void> Function(Duration) _wait;

  // One run per facility at a time on this device: a second tap while one is
  // going gets the same run, never a second loop of calls.
  static final Map<String, Future<int>> _running = {};

  /// Whether this device is running a wipe or delete of [facilityId] now.
  static bool isRunning(String facilityId) => _running.containsKey(facilityId);

  /// Runs [job] for [facilityId] until it is done; returns the number of
  /// records removed.
  Future<int> run(FacilityDeletionJob job, String facilityId, {void Function(int removed)? onProgress}) {
    final existing = _running[facilityId];
    if (existing != null) return existing;
    final future = _run(job, facilityId, onProgress);
    _running[facilityId] = future;
    return future.whenComplete(() => _running.remove(facilityId));
  }

  Future<int> _run(FacilityDeletionJob job, String facilityId, void Function(int removed)? onProgress) async {
    final callable = _functions.httpsCallable(
      job.callable,
      options: HttpsCallableOptions(timeout: AppTimeouts.facilityDeletionCall),
    );
    var removed = 0;
    for (var calls = 0; calls < AppLimits.facilityDeletionMaxCalls; calls++) {
      final Map<String, dynamic> answer;
      try {
        final result = await callable.call<dynamic>({'facilityId': facilityId});
        answer = result.data is Map ? Map<String, dynamic>.from(result.data as Map) : <String, dynamic>{};
      } on FirebaseFunctionsException catch (e) {
        if (calls > 0 && job != FacilityDeletionJob.wipe && e.code == 'not-found') return removed;
        rethrow;
      }

      removed = _total(answer['removed']);
      onProgress?.call(removed);

      final failures = answer['failures'];
      if (failures is List && failures.isNotEmpty) {
        final first = failures.first is Map ? Map<String, dynamic>.from(failures.first as Map) : const <String, dynamic>{};
        throw FacilityDeletionFailed(removed: removed, step: '${first['step'] ?? ''}', code: '${first['code'] ?? ''}');
      }
      if (answer['done'] == true) return removed;
      if (answer['busy'] == true) await _wait(AppTimeouts.facilityDeletionBusyRetry);
    }
    throw FacilityDeletionFailed(removed: removed, step: 'calls', code: 'too-many-calls');
  }

  static int _total(Object? removed) {
    if (removed is! Map) return 0;
    var total = 0;
    for (final v in removed.values) {
      if (v is num) total += v.toInt();
    }
    return total;
  }
}
