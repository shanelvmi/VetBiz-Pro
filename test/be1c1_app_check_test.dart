import 'dart:io';

import 'package:flutter_test/flutter_test.dart';

// BE1c-1: App Check, "monitor first, enforce later" (BACKEND_AUDIT finding 7,
// docs/APP_CHECK.md). The app sends App Check tokens when it can; nothing is
// refused until the owner turns enforcement on in the console. Starting App
// Check must never stop the app from starting or a person from registering.
//
// Where it is wired in, read as source text (like be1b4_callable_region_test):
//   - main.dart starts it right after Firebase.initializeApp, before the first
//     Auth call (SessionPolicy) and the first Firestore call (UpdatesStore);
//   - registration runs on a second Firebase app (AuthService._secondaryApp),
//     and App Check is per app, so that app gets the same activation when it
//     is created - otherwise enforcement would refuse every new sign-up;
//   - the package is the version that matches the installed FlutterFire set.

const _pending2 = 'pending BE1c-1 (2)';
const _pending3 = 'pending BE1c-1 (3)';
const _pending4 = 'pending BE1c-1 (4)';

String _read(String path) => File(path).readAsStringSync();

void main() {
  group('wiring', () {
    test('firebase_app_check 0.2.2+7, the release that matches firebase_core 2.32', () {
      expect(_read('pubspec.yaml'), contains('firebase_app_check: 0.2.2+7'));
      final lock = _read('pubspec.lock');
      final entry = RegExp(r'\n  firebase_app_check:\n(?:    .*\n)*?    version: "([^"]+)"').firstMatch(lock);
      expect(entry?.group(1), '0.2.2+7');
    }, skip: _pending2);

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
      final src = _read('lib/services/auth_service.dart');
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
