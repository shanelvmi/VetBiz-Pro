import 'dart:io';

import 'package:flutter_test/flutter_test.dart';

import 'package:vetbiz_pro/services/membership_service.dart' show kMembershipFunctionsRegion;

// BE1b-4: platformRemoveUser and revokeAllSessions moved to 2nd gen in
// africa-south1 (next to the database). The app must call them there: the
// default FirebaseFunctions.instance is us-central1, where only the old 1st-gen
// copies are, and those are deleted once installed apps have updated. Read as
// source text, like functions/test/endpoints.test.js does from the server side.

String _read(String path) => File(path).readAsStringSync();

void main() {
  test('the callables region is africa-south1', () {
    expect(kMembershipFunctionsRegion, 'africa-south1');
  });

  test('Log out of all devices calls revokeAllSessions in the region', () {
    final src = _read('lib/screens/settings/manage_account_screen.dart');
    expect(src, contains("FirebaseFunctions.instanceFor(region: kMembershipFunctionsRegion).httpsCallable('revokeAllSessions')"));
    expect(src, isNot(contains("FirebaseFunctions.instance.httpsCallable('revokeAllSessions')")));
  });

  test('Remove user (operator console) calls platformRemoveUser in the region, with the same data', () {
    final src = _read('lib/screens/platform_admin/user_detail_screen.dart');
    expect(src, contains("FirebaseFunctions.instanceFor(region: kMembershipFunctionsRegion).httpsCallable('platformRemoveUser')"));
    expect(src, contains("callable.call({'userId': widget.userId})"));
    expect(src, isNot(contains("FirebaseFunctions.instance.httpsCallable('platformRemoveUser')")));
  });

  test('nothing in lib/ calls a function through the default (us-central1) instance', () {
    final offenders = <String>[];
    for (final entity in Directory('lib').listSync(recursive: true)) {
      if (entity is! File || !entity.path.endsWith('.dart')) continue;
      if (RegExp(r'FirebaseFunctions\.instance\b(?!For)').hasMatch(entity.readAsStringSync())) offenders.add(entity.path);
    }
    expect(offenders, isEmpty);
  });
}
