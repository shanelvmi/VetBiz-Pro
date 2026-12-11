// PH8a (3): Subscription. Recorded from the code before PH8a: the screen and
// its history page at 768x1024, 1024x768 and 1200x800 (the ph8a- names in
// test/fixtures/ph5a_wide_fingerprints.json), and the payment claim it saves
// for fixed inputs (test/fixtures/ph8a_saved_forms.json, "subscription").
// After PH8a the wide screens still match, and the claim saved on a wide
// window and on a phone is the same.
import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:fake_cloud_firestore/fake_cloud_firestore.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:vetbiz_pro/config/money.dart';
import 'package:vetbiz_pro/data/collections.dart';
import 'package:vetbiz_pro/screens/subscription/subscription_history_screen.dart';
import 'package:vetbiz_pro/screens/subscription/subscription_screen.dart';
import 'helpers/test_clock.dart';

import 'helpers/fake_firestore.dart';
import 'helpers/ph8a_saved.dart';
import 'helpers/phone_list_harness.dart';
import 'helpers/tree_fingerprint.dart';
import 'ph8a_seams_test.dart' show Ph8Auth;

String _errors(WidgetTester tester) {
  final out = StringBuffer();
  for (var e = tester.takeException(); e != null; e = tester.takeException()) {
    out.writeln('ERROR ${e.toString().split('\n').first}');
  }
  return out.toString();
}

void _expect(WidgetTester tester, String name, Finder root) =>
    expectSameFingerprint(name, '${_errors(tester)}${treeFingerprint(tester, root.first)}');

/// The prices, three past claims (approved, rejected with a reason, and [pending] when
/// asked) on fixed days, and the person's name.
Future<void> seedSubscription(FirebaseFirestore fs, {bool pending = false}) async {
  await fs.collection(Collections.users).doc(testUserId).set({'fullName': 'Asha Mushi'}, SetOptions(merge: true));
  await fs.collection(Collections.platformConfig).doc('settings').set(
      {'dailyPriceTsh': 1500, 'weeklyPriceTsh': 9000, 'monthlyPriceTsh': 30000, 'yearlyPriceTsh': 300000});
  final claims = facilityCollection(fs, Collections.paymentSubmissions);
  Map<String, Object?> claim(String status, int day, {String? note}) => {
        'planId': 'monthly',
        'planLabel': 'Monthly',
        'amount': 30000,
        'method': 'M-Pesa',
        'reference': 'REF$day',
        'status': status,
        'submittedAt': Timestamp.fromDate(DateTime(2026, 10, day, 9, 30)),
        'submittedByName': 'Asha Mushi',
        if (note != null) 'reviewNote': note,
      };
  await claims.doc('s1').set(claim('approved', 1));
  await claims.doc('s2').set(claim('rejected', 5, note: 'The reference does not match any payment'));
  if (pending) await claims.doc('s3').set(claim('pending', 9));
}

/// The ids [seedSubscription] gives its claims.
const seededClaimIds = {'s1', 's2', 's3'};

/// The claims saved, oldest first, without the seeded ones.
///
/// PAGE1b: the seeded ones are left out by their exact ids. It used to drop
/// every id starting with 's', but a saved claim's id is a random auto-id:
/// about 1 run in 62 the new claim's id starts with 's' and it was dropped,
/// so the test read no claim although the screen had saved it ('the claim
/// saved at 1200' at the end of PAGE1, 'at 390' at the end of PAGE1b: both
/// 'Actual: []' after the reference had cleared). Not a timing problem.
Future<List<Map<String, dynamic>>> savedClaims(WidgetTester tester, FirebaseFirestore fs) async =>
    (await tester.runAsync(() async {
      final docs = (await facilityCollection(fs, Collections.paymentSubmissions).get()).docs;
      return [for (final d in docs) if (!seededClaimIds.contains(d.id)) d.data()];
    }))!;

void main() {
  for (final size in ph5WideSizes) {
    final at = '${size.width.toInt()}x${size.height.toInt()}';
    final modal = size.width >= 900;

    for (final pending in [false, true]) {
      final name = 'ph8a-subscription${pending ? '-pending' : ''}-$at';
      ph5TestWidgets('$name: as before PH8a', (tester) async {
        await pumpPh5(tester, (fs) => SubscriptionScreen(isModal: modal, firestore: fs, auth: Ph8Auth()),
            size: size, pushed: !modal, seed: (fs) => seedSubscription(fs, pending: pending));
        _expect(tester, name, find.byType(SubscriptionScreen));
      });
    }

    ph5TestWidgets('ph8a-subscription-history-$at: as before PH8a', (tester) async {
      await pumpPh5(
          tester,
          (fs) => SubscriptionHistoryScreen(facilityId: testFacilityId, primaryColor: const Color(0xFF2F5D62), firestore: fs),
          size: size,
          pushed: true,
          seed: seedSubscription);
      _expect(tester, 'ph8a-subscription-history-$at', find.byType(SubscriptionHistoryScreen));
    });
  }

  for (final size in const [Size(1200, 800), Size(390, 844)]) {
    ph5TestWidgets('the claim saved at ${size.width.toInt()} is the one saved before PH8a', (tester) async {
      final app = await pumpPh5(tester, (fs) => SubscriptionScreen(firestore: fs, auth: Ph8Auth()),
          size: size, pushed: true, seed: seedSubscription);
      final reference = find.byType(TextField).first;
      await tester.ensureVisible(reference);
      await tester.enterText(reference, '  MP26110312345  ');
      await tester.pump();
      final submit = find.text('Submit Payment for Review');
      // FIN1 (the flake at 390): the prices arrive, and the claim is written
      // (the screen clears the reference only after the add succeeded), in
      // real time; wait for each instead of a fixed budget of it.
      // STAB1, the cause of that flake: the button was there before the
      // seeded prices; when they came after ensureVisible the plans' lines
      // moved the button, the tap missed (a warning only) and no claim was
      // written. Wait for the seeded prices (the defaults are 0), then put
      // the button in view, then tap.
      await ph5SettleUntil(tester, () => find.text(Money.format(300000)).evaluate().isNotEmpty,
          what: 'the seeded yearly price');
      await ph5SettleUntil(tester, () => submit.evaluate().isNotEmpty, what: 'the Submit button');
      await tester.ensureVisible(submit.last);
      await tester.pump();
      await tester.tap(submit.last);
      await ph5SettleUntil(tester, () => tester.widget<TextField>(reference).controller!.text.isEmpty,
          what: 'the claim saved (the reference cleared)');
      while (tester.takeException() != null) {}
      expectSameSaved('subscription', await savedClaims(tester, app.fs));
    });
  }

  // PAGE1b: a saved claim whose auto-id starts with 's' is still read.
  testWidgets('savedClaims leaves out only the seeded claims, whatever the new id', (tester) async {
    final fs = FakeFirebaseFirestore(clock: testFirestoreClock);
    await tester.runAsync(() async {
      await seedSubscription(fs, pending: true);
      final claims = facilityCollection(fs, Collections.paymentSubmissions);
      await claims.doc('sQ3xYz0aBcDeFgHiJkLm').set({'reference': 'starts with s'});
      await claims.doc('Ab3xYz0aBcDeFgHiJkLm').set({'reference': 'starts with A'});
    });
    final kept = [for (final c in await savedClaims(tester, fs)) c['reference']];
    expect(kept, unorderedEquals(['starts with s', 'starts with A']));
  });
}
