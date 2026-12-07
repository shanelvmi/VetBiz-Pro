import 'dart:async';
import 'dart:io';

import 'package:firebase_app_check/firebase_app_check.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:vetbiz_pro/config/app_check_config.dart';
import 'package:vetbiz_pro/config/app_timeouts.dart';
import 'package:vetbiz_pro/services/app_check_service.dart';

// BE1c-1: App Check, "monitor first, enforce later" (BACKEND_AUDIT finding 7,
// docs/APP_CHECK.md). The app sends App Check tokens when it can; nothing is
// refused until the owner turns enforcement on in the console. Starting App
// Check must never stop the app from starting or a person from registering.
//
// The service is tested through an injected activator, so no test touches the
// real plugin. Where it is wired in is read as source text (like
// be1b4_callable_region_test):
//   - main.dart starts it right after Firebase.initializeApp, before the first
//     Auth call (SessionPolicy) and the first Firestore call (UpdatesStore);
//   - registration runs on a second Firebase app (AuthService._secondaryApp),
//     and App Check is per app, so that app gets the same activation when it
//     is created - otherwise enforcement would refuse every new sign-up;
//   - the package is the version that matches the installed FlutterFire set.

const _pending3 = 'pending BE1c-1 (3)';
const _pending4 = 'pending BE1c-1 (4)';

String _read(String path) => File(path).readAsStringSync();

/// Records each activation; [answer] decides how it ends.
class _Recorder {
  _Recorder([this.answer]);
  final Future<void> Function()? answer;
  final calls = <(String, AppCheckProviders)>[];
  final lines = <String>[];

  Future<void> activate(String appName, AppCheckProviders providers) {
    calls.add((appName, providers));
    return answer?.call() ?? Future.value();
  }

  AppCheckService service(AppCheckPlatform platform, {bool debugBuild = false, String webSiteKey = '', Duration? timeout}) =>
      AppCheckService(
        activator: activate,
        platform: platform,
        debugBuild: debugBuild,
        webSiteKey: webSiteKey,
        timeout: timeout,
        log: lines.add,
      );
}

void main() {
  group('providers', () {
    test('web: reCAPTCHA v3 with the site key from --dart-define', () async {
      final r = _Recorder();
      expect(await r.service(AppCheckPlatform.web, webSiteKey: 'site-key').start(), AppCheckOutcome.active);
      expect(r.calls.single.$2.webSiteKey, 'site-key');
      expect(r.lines, isEmpty);
    });

    test('web with no key (the default): off, the plugin is never called, one line logged', () async {
      expect(AppCheckConfig.webSiteKey, isEmpty, reason: 'no key is typed into the code');
      final r = _Recorder();
      expect(await r.service(AppCheckPlatform.web).start(), AppCheckOutcome.offNoWebKey);
      expect(r.calls, isEmpty);
      expect(r.lines, hasLength(1));
    });

    test('Android: Play Integrity in release, the debug provider in debug builds', () async {
      final release = _Recorder();
      await release.service(AppCheckPlatform.android).start();
      expect(release.calls.single.$2.android, AndroidProvider.playIntegrity);
      final debug = _Recorder();
      await debug.service(AppCheckPlatform.android, debugBuild: true).start();
      expect(debug.calls.single.$2.android, AndroidProvider.debug);
    });

    test('iOS: DeviceCheck in release (App Attest later), the debug provider in debug builds', () async {
      final release = _Recorder();
      await release.service(AppCheckPlatform.ios).start();
      expect(release.calls.single.$2.apple, AppleProvider.deviceCheck);
      final debug = _Recorder();
      await debug.service(AppCheckPlatform.ios, debugBuild: true).start();
      expect(debug.calls.single.$2.apple, AppleProvider.debug);
    });

    test('desktop: no provider, off, the plugin is never called', () async {
      final r = _Recorder();
      expect(await r.service(AppCheckPlatform.unsupported).start(), AppCheckOutcome.offUnsupportedPlatform);
      expect(r.calls, isEmpty);
      expect(r.lines, hasLength(1));
    });
  });

  group('start-up never fails because of App Check', () {
    test('an activation that fails: start() returns, one line logged', () async {
      final r = _Recorder(() => Future.error(StateError('plugin missing')));
      expect(await r.service(AppCheckPlatform.android).start(), AppCheckOutcome.failed);
      expect(r.lines, hasLength(1));
    });

    test('an activator that throws at once: start() returns', () async {
      final r = _Recorder(() => throw StateError('no such app'));
      expect(await r.service(AppCheckPlatform.ios).start(), AppCheckOutcome.failed);
      expect(r.lines, hasLength(1));
    });

    test('an activation that never ends: start() gives up after its timeout', () async {
      final r = _Recorder(() => Completer<void>().future);
      final watch = Stopwatch()..start();
      expect(
        await r.service(AppCheckPlatform.android, timeout: const Duration(milliseconds: 50)).start(),
        AppCheckOutcome.timedOut,
      );
      expect(watch.elapsed, lessThan(AppTimeouts.appCheckActivate));
      expect(r.lines, hasLength(1));
    });

    test('a failure that arrives after the timeout is not an uncaught error', () async {
      final late = Completer<void>();
      final r = _Recorder(() => late.future);
      expect(
        await r.service(AppCheckPlatform.android, timeout: const Duration(milliseconds: 10)).start(),
        AppCheckOutcome.timedOut,
      );
      late.completeError(StateError('too late'));
      await Future<void>.delayed(Duration.zero);
    });

    test('the real service waits at most AppTimeouts.appCheckActivate (3 s)', () {
      expect(AppTimeouts.appCheckActivate, const Duration(seconds: 3));
    });
  });

  group('the registration app', () {
    test('gets the same providers as the default app, under its own name', () async {
      final r = _Recorder();
      final service = r.service(AppCheckPlatform.android);
      await service.start();
      await service.start(appName: 'SecondaryApp');
      expect(r.calls.map((c) => c.$1), ['[DEFAULT]', 'SecondaryApp']);
      expect(r.calls[1].$2, r.calls[0].$2);
    });

    test('a failing activation there still returns, so registration goes on', () async {
      final r = _Recorder(() => Future.error(StateError('plugin missing')));
      expect(
        await r.service(AppCheckPlatform.web, webSiteKey: 'k').start(appName: 'SecondaryApp'),
        AppCheckOutcome.failed,
      );
    });
  });

  group('wiring', () {
    test('firebase_app_check 0.2.2+7, the release that matches firebase_core 2.32', () {
      expect(_read('pubspec.yaml'), contains('firebase_app_check: 0.2.2+7'));
      final lock = _read('pubspec.lock');
      final entry = RegExp(r'\n  firebase_app_check:\r?\n(?:    .*\r?\n)*?    version: "([^"]+)"').firstMatch(lock);
      expect(entry?.group(1), '0.2.2+7');
    });

    test('main.dart starts App Check after initializeApp, before the first Auth and Firestore call', () {
      final src = _read('lib/main.dart');
      const start = 'await AppCheckService.instance.start();';
      expect(start.allMatches(src).length, 1);
      final at = src.indexOf(start);
      expect(at, greaterThan(src.indexOf('await Firebase.initializeApp(')));
      expect(at, lessThan(src.indexOf('SessionPolicy.forThisPlatform().applyAtStart()')));
      expect(at, lessThan(src.indexOf('UpdatesStore.instance.start()')));
    }, skip: _pending3);

    test('the registration app gets the same activation, once, when it is created', () {
      final src = _read('lib/services/auth_service.dart').replaceAll('\r\n', '\n');
      const activation = 'await AppCheckService.instance.start(appName: app.name);';
      expect(activation.allMatches(src).length, 1);
      final body = src.substring(src.indexOf('Future<FirebaseApp> _secondaryApp() async {'));
      final method = body.substring(0, body.indexOf('\n  }\n'));
      // Only in the branch that creates the app: the one already made was
      // activated then, and a second activate is not needed.
      final created = method.substring(method.indexOf("Firebase.initializeApp(name: 'SecondaryApp'"));
      expect(created, contains(activation));
      expect(method.substring(0, method.indexOf('} catch')), isNot(contains('AppCheckService')));
    }, skip: _pending4);
  });
}
