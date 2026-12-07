import 'dart:async';

import 'package:cloud_functions/cloud_functions.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:vetbiz_pro/config/app_limits.dart';
import 'package:vetbiz_pro/config/app_timeouts.dart';
import 'package:vetbiz_pro/services/facility_deletion_service.dart';
import 'package:vetbiz_pro/theme/app_palette.dart';
import 'package:vetbiz_pro/theme/app_theme.dart';
import 'package:vetbiz_pro/widgets/deletion_progress_dialog.dart';

// BE1b-3: the app side of a wipe or a facility delete. The server does about
// 40 s of work per call and answers {done, removed, failures}; the app keeps
// calling until done, shows the running total, never says success unless the
// server said done with no failure, and can't start the same job twice.

/// Answers each call with the next scripted answer (a Map, or an exception to
/// throw); a Completer answer lets a test hold a call open.
class _ScriptedFunctions extends Fake implements FirebaseFunctions {
  _ScriptedFunctions(this.script);
  final List<Object> script;
  final calls = <(String, Object?, Duration?)>[];

  @override
  HttpsCallable httpsCallable(String name, {HttpsCallableOptions? options}) => _Callable(this, name, options);
}

class _Callable extends Fake implements HttpsCallable {
  _Callable(this.owner, this.name, this.options);
  final _ScriptedFunctions owner;
  final String name;
  final HttpsCallableOptions? options;

  @override
  Future<HttpsCallableResult<T>> call<T>([dynamic parameters]) async {
    owner.calls.add((name, parameters, options?.timeout));
    if (owner.script.isEmpty) throw StateError('no answer scripted for call ${owner.calls.length}');
    var next = owner.script.removeAt(0);
    if (next is Completer<Map<String, dynamic>>) next = await next.future;
    if (next is Exception) throw next;
    return _Result<T>(next as T);
  }
}

class _Result<T> extends Fake implements HttpsCallableResult<T> {
  _Result(this.data);
  @override
  final T data;
}

Map<String, dynamic> answer({bool done = false, Map<String, int> removed = const {}, List<Map<String, String>> failures = const [], bool busy = false}) =>
    {'done': done, 'removed': removed, 'failures': failures, if (busy) 'busy': true};

void main() {
  group('FacilityDeletionService', () {
    test('calls until done, in pieces, reporting the running total', () async {
      final fns = _ScriptedFunctions([
        answer(removed: {'sales': 400}),
        answer(removed: {'sales': 800, 'products': 50}),
        answer(done: true, removed: {'sales': 900, 'products': 50, 'dailySummaries': 3}),
      ]);
      final progress = <int>[];
      final removed = await FacilityDeletionService(functions: fns).run(FacilityDeletionJob.wipe, 'F1', onProgress: progress.add);
      expect(removed, 953);
      expect(progress, [400, 850, 953]);
      expect(fns.calls.map((c) => '${c.$1} ${c.$2}'), List.filled(3, 'wipeFacilityData {facilityId: F1}'));
      expect(fns.calls.every((c) => c.$3 == AppTimeouts.facilityDeletionCall), isTrue, reason: 'a long call timeout');
    });

    test('each job calls its own function', () async {
      for (final job in FacilityDeletionJob.values) {
        final fns = _ScriptedFunctions([answer(done: true)]);
        await FacilityDeletionService(functions: fns).run(job, 'F1');
        expect(fns.calls.single.$1, job.callable);
      }
      expect(FacilityDeletionJob.values.map((j) => j.callable), ['wipeFacilityData', 'deleteOwnFacility', 'deleteFacility']);
    });

    test('a failure in the answer is thrown, with how far it got; nothing more is called', () async {
      final fns = _ScriptedFunctions([
        answer(removed: {'sales': 400}),
        answer(removed: {'sales': 600}, failures: [{'step': 'sales', 'code': '14'}]),
        answer(done: true),
      ]);
      await expectLater(
        FacilityDeletionService(functions: fns).run(FacilityDeletionJob.deleteOwn, 'F1'),
        throwsA(isA<FacilityDeletionFailed>()
            .having((e) => e.removed, 'removed', 600)
            .having((e) => e.step, 'step', 'sales')
            .having((e) => e.code, 'code', '14')),
      );
      expect(fns.calls, hasLength(2));
    });

    test('busy (another call still working) waits, then asks again', () async {
      final waits = <Duration>[];
      final fns = _ScriptedFunctions([answer(busy: true, removed: {'sales': 10}), answer(done: true, removed: {'sales': 20})]);
      final removed = await FacilityDeletionService(functions: fns, wait: (d) async => waits.add(d)).run(FacilityDeletionJob.wipe, 'F1');
      expect(removed, 20);
      expect(waits, [AppTimeouts.facilityDeletionBusyRetry]);
    });

    test('a delete answered not-found after the first call is finished (an earlier answer was lost)', () async {
      final fns = _ScriptedFunctions([
        answer(removed: {'sales': 5}),
        FirebaseFunctionsException(code: 'not-found', message: 'This facility no longer exists.'),
      ]);
      expect(await FacilityDeletionService(functions: fns).run(FacilityDeletionJob.deleteAny, 'F1'), 5);
    });

    test('not-found on the first call, or for a wipe, is an error, not success', () async {
      final notFound = FirebaseFunctionsException(code: 'not-found', message: 'Facility not found.');
      await expectLater(FacilityDeletionService(functions: _ScriptedFunctions([notFound])).run(FacilityDeletionJob.deleteOwn, 'F1'),
          throwsA(isA<FirebaseFunctionsException>()));
      await expectLater(
          FacilityDeletionService(functions: _ScriptedFunctions([answer(removed: {'sales': 1}), notFound])).run(FacilityDeletionJob.wipe, 'F1'),
          throwsA(isA<FirebaseFunctionsException>()));
    });

    test('a refusal (permission-denied) is passed on as it is', () async {
      final fns = _ScriptedFunctions([FirebaseFunctionsException(code: 'permission-denied', message: 'Only an admin can wipe business data.')]);
      await expectLater(FacilityDeletionService(functions: fns).run(FacilityDeletionJob.wipe, 'F1'),
          throwsA(isA<FirebaseFunctionsException>().having((e) => e.code, 'code', 'permission-denied')));
    });

    test('no double submit: a second run of the same facility while one runs gets the same run', () async {
      final hold = Completer<Map<String, dynamic>>();
      final fns = _ScriptedFunctions([hold, answer(done: true, removed: {'sales': 9})]);
      final service = FacilityDeletionService(functions: fns);
      final first = service.run(FacilityDeletionJob.wipe, 'F1');
      final second = FacilityDeletionService(functions: fns).run(FacilityDeletionJob.wipe, 'F1');
      expect(FacilityDeletionService.isRunning('F1'), isTrue);
      hold.complete(answer(removed: {'sales': 4}));
      expect(await first, 9);
      expect(await second, 9);
      expect(fns.calls, hasLength(2), reason: 'one series of calls, not two');
      expect(FacilityDeletionService.isRunning('F1'), isFalse);
    });

    test('an answer that never says done gives up after the call limit, as a failure', () async {
      final fns = _ScriptedFunctions(List.generate(AppLimits.facilityDeletionMaxCalls, (_) => answer(removed: {'sales': 1})));
      await expectLater(FacilityDeletionService(functions: fns).run(FacilityDeletionJob.wipe, 'F1'),
          throwsA(isA<FacilityDeletionFailed>().having((e) => e.code, 'code', 'too-many-calls')));
    });
  });

  group('runWithDeletionProgress', () {
    Future<BuildContext> pumpHost(WidgetTester tester) async {
      late BuildContext ctx;
      await tester.pumpWidget(MaterialApp(
        theme: AppTheme.build(AppColorTheme.pasture, Brightness.light),
        home: Scaffold(body: Builder(builder: (c) {
          ctx = c;
          return const SizedBox.shrink();
        })),
      ));
      return ctx;
    }

    testWidgets('shows the running total while it works, and closes when done', (tester) async {
      final ctx = await pumpHost(tester);
      final step = StreamController<int>();
      final done = Completer<int>();
      final result = runWithDeletionProgress<int>(
        ctx,
        title: 'Wiping',
        label: (n) => '$n removed',
        note: 'Keep it open',
        work: (onProgress) async {
          step.stream.listen(onProgress);
          return done.future;
        },
      );
      await tester.pump();
      expect(find.text('Wiping'), findsOneWidget);
      expect(find.text('0 removed'), findsOneWidget);
      expect(find.text('Keep it open'), findsOneWidget);
      step.add(400);
      await tester.pump();
      expect(find.text('400 removed'), findsOneWidget);
      // It can't be dismissed by tapping outside or Back.
      await tester.tapAt(const Offset(5, 5));
      await tester.pump();
      expect(find.byType(DeletionProgressDialog), findsOneWidget);
      done.complete(400);
      expect(await result, 400);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 300));
      expect(find.byType(DeletionProgressDialog), findsNothing);
      await step.close();
    });

    testWidgets('a failure closes it too, and is passed on', (tester) async {
      final ctx = await pumpHost(tester);
      final result = runWithDeletionProgress<int>(ctx,
          title: 'Wiping', label: (n) => '$n removed', work: (_) async => throw const FacilityDeletionFailed(removed: 3, step: 'sales', code: '14'));
      await expectLater(result, throwsA(isA<FacilityDeletionFailed>()));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 300));
      expect(find.byType(DeletionProgressDialog), findsNothing);
    });
  });
}
