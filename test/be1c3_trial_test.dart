// BE1c-3: one free trial per person.
//   - The app's phoneKey and the server's (functions/trial_keys.js) give the
//     same key for every case of test/fixtures/phone_key_cases.json.
//   - registerOwner's refusal (details.reason trialUsed) reaches the person as
//     the ARB sentence, in their language, on the register screen.
//   - A facility added after the owner's trial (its trialExpiresAt already
//     past, as addFacility now writes it) takes the existing ended-trial path:
//     grace, then read-only, the banner and the notice; no new state.
//   - The operator console's Free Trial Limit card: never shows a value it
//     wasn't given, asks before Clear, every button at least 44 px high.
import 'dart:convert';
import 'dart:io';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:cloud_functions/cloud_functions.dart';
import 'package:fake_cloud_firestore/fake_cloud_firestore.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:vetbiz_pro/l10n/l10n.dart';
import 'package:vetbiz_pro/providers/subscription_provider.dart';
import 'package:vetbiz_pro/screens/dashboard/subscription_banner.dart';
import 'package:vetbiz_pro/screens/platform_admin/trial_limit_card.dart';
import 'package:vetbiz_pro/services/membership_service.dart';
import 'package:vetbiz_pro/theme/app_palette.dart';
import 'package:vetbiz_pro/theme/app_theme.dart';
import 'package:vetbiz_pro/utils/client_duplicate_matcher.dart';

import 'helpers/register_harness.dart';
import 'helpers/test_clock.dart';

FirebaseFunctionsException _trialUsed() => FirebaseFunctionsException(
      code: 'failed-precondition',
      message: 'This email or phone number has already had a free trial. Contact support to continue.',
      details: {'reason': 'trialUsed'},
    );

/// The console's calls, recorded; answers as the server does.
class _FakeTrialService implements MembershipService {
  final calls = <String>[];
  Map<String, dynamic> lookup = {
    'email': {'used': true, 'at': '2026-10-05T10:00:00.000Z', 'exception': false},
  };

  @override
  Future<Map<String, dynamic>> manageTrialKeys(String action, {String? email, String? phone}) async {
    calls.add('$action ${email ?? ''}${phone ?? ''}'.trim());
    switch (action) {
      case 'lookup':
        return lookup;
      case 'attempts':
        return {
          'attempts': [
            {'at': '2026-12-08T07:00:00.000Z', 'email': true, 'phone': false},
            {'at': '2026-12-07T07:00:00.000Z', 'email': true, 'phone': true},
          ],
        };
      default:
        return {'ok': true};
    }
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

void main() {
  test('phoneKey: the shared fixture, case by case (the server checks the same file)', () {
    final table = jsonDecode(File('test/fixtures/phone_key_cases.json').readAsStringSync()) as Map<String, dynamic>;
    final cases = (table['cases'] as List).cast<Map<String, dynamic>>();
    expect(cases.length, greaterThanOrEqualTo(10));
    for (final c in cases) {
      expect(ClientDuplicateMatcher.phoneKey(c['phone'] as String), c['key'], reason: c['phone'] as String);
    }
  });

  group('the refusal', () {
    test('trialUsed: the ARB sentence, English and Kiswahili; other refusals unchanged', () {
      expect(MembershipService.errorMessage(_trialUsed()), registerEn.register_trialUsed);
      L10n.setLocale(const Locale('sw'));
      addTearDown(() => L10n.setLocale(const Locale('en')));
      expect(MembershipService.errorMessage(_trialUsed()), registerSw.register_trialUsed);
      expect(registerSw.register_trialUsed, isNot(registerEn.register_trialUsed));
      // The facility limit is also failed-precondition: still the server's text.
      final limit = FirebaseFunctionsException(code: 'failed-precondition', message: 'You can register up to 6 facilities.');
      expect(MembershipService.errorMessage(limit), 'You can register up to 6 facilities.');
    });

    testWidgets('the register screen shows it after Create account', (tester) async {
      final auth = FakeRegisterAuth(failWith: _trialUsed());
      await pumpRegister(tester, auth: auth);
      await fillOwnerSteps(tester);
      await tickConsent(tester);
      await tapText(tester, registerEn.register_createAccount);
      expect(auth.ownerCalls, hasLength(1));
      expect(find.text(registerEn.register_trialUsed), findsOneWidget);
      expect(tester.takeException(), isNull);
      await finishRegister(tester);
    });
  });

  group('a facility added after the owner\'s trial: no trial, needs a subscription', () {
    Future<SubscriptionProvider> facility(Duration trialEndFromNow) async {
      final fs = FakeFirebaseFirestore(clock: testFirestoreClock);
      // As addFacility writes it: created now, with the owner's trial end.
      await fs.collection('facilities').doc('F9').set({
        'name': 'Second',
        'type': 'Agrovet',
        'createdAt': Timestamp.fromDate(testNow),
        'trialExpiresAt': Timestamp.fromDate(testNow.add(trialEndFromNow)),
      });
      final sub = SubscriptionProvider(firestore: fs)..listenToFacility('F9');
      await Future<void>.delayed(Duration.zero);
      return sub;
    }

    SubscriptionBannerState? banner(SubscriptionProvider s) =>
        subscriptionBannerFor(status: s.status, daysRemaining: s.daysRemaining, inCalmTrial: s.isInCalmTrial);

    test('ended long ago: read-only, the locked banner, "Trial Ended" read-only notice', () async {
      final s = await facility(const Duration(days: -30));
      expect(s.status, SubscriptionStatus.locked);
      expect(s.isReadOnly, isTrue);
      expect(banner(s), const SubscriptionBannerState(SubscriptionBannerKind.locked));
      expect(s.attentionNoticeShown?.title, registerEn.subscription_trialEndedTitle);
      expect(s.attentionNoticeShown?.message, registerEn.subscription_trialEndedReadOnly);
    });

    test('ended yesterday: the grace days, as any ended trial', () async {
      final s = await facility(const Duration(days: -1));
      expect(s.status, SubscriptionStatus.grace);
      expect(s.isReadOnly, isFalse);
      expect(banner(s), const SubscriptionBannerState(SubscriptionBannerKind.grace));
      expect(s.attentionNoticeShown?.message, registerEn.subscription_trialEndedGrace);
    });

    test('still running: the rest of the owner\'s trial, counted down as usual', () async {
      final s = await facility(const Duration(days: 9));
      expect(s.status, SubscriptionStatus.trial);
      expect(s.daysRemaining, 9);
      expect(banner(s)?.kind, SubscriptionBannerKind.calmTrial);
    });
  });

  group('operator console: Free Trial Limit', () {
    Future<_FakeTrialService> pump(WidgetTester tester) async {
      final service = _FakeTrialService();
      await tester.pumpWidget(MaterialApp(
          theme: AppTheme.build(AppColorTheme.pasture, Brightness.light),
          home: Scaffold(body: SingleChildScrollView(child: TrialLimitCard(service: service)))));
      return service;
    }

    testWidgets('look up an email: what the server said, nothing else', (tester) async {
      final service = await pump(tester);
      await tester.enterText(find.byKey(const ValueKey('trial-limit-input')), 'asha@gmail.com');
      await tester.tap(find.text('Look up'));
      await tester.pumpAndSettle();
      expect(service.calls, ['lookup asha@gmail.com']);
      expect(find.textContaining('This email has had a free trial'), findsOneWidget);
    });

    testWidgets('a phone number is sent as a phone; grant; clear asks first', (tester) async {
      final service = await pump(tester);
      await tester.enterText(find.byKey(const ValueKey('trial-limit-input')), '0712 345 678');
      await tester.tap(find.text('Grant exception'));
      await tester.pumpAndSettle();
      expect(service.calls.last, 'grant 0712 345 678');
      await tester.tap(find.text('Clear'));
      await tester.pumpAndSettle();
      expect(find.text('Clear this email or phone number?'), findsOneWidget);
      await tester.tap(find.text('Cancel'));
      await tester.pumpAndSettle();
      expect(service.calls, ['grant 0712 345 678'], reason: 'cancelled: nothing cleared');
      await tester.tap(find.text('Clear'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Clear').last);
      await tester.pumpAndSettle();
      expect(service.calls.last, 'clear 0712 345 678');
    });

    testWidgets('trial attempts: when, and which kind matched', (tester) async {
      await pump(tester);
      await tester.tap(find.text('Trial attempts'));
      await tester.pumpAndSettle();
      expect(find.textContaining(': email matched'), findsOneWidget);
      expect(find.textContaining(': email and phone matched'), findsOneWidget);
    });

    testWidgets('every button is at least 44 px high; nothing typed: nothing sent', (tester) async {
      final service = await pump(tester);
      for (final label in ['Look up', 'Grant exception', 'Clear', 'Trial attempts']) {
        final button = find.ancestor(of: find.text(label), matching: find.byWidgetPredicate((w) => w is ButtonStyleButton));
        expect(tester.getSize(button.first).height, greaterThanOrEqualTo(44), reason: label);
      }
      await tester.tap(find.text('Look up'));
      await tester.pumpAndSettle();
      expect(service.calls, isEmpty);
    });
  });
}
