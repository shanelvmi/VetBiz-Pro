// PAGE2b: the phone's Clients hint says what its search finds. PAGE2c: the
// phone search finds a name or a phone number (as PC/tablet), so the hint is
// "Search by name or phone" (debtors_debtorSearchHint, the PC/tablet hint),
// no longer "Search by name" (clients_searchByNameHint, retired).
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:vetbiz_pro/data/collections.dart';
import 'package:vetbiz_pro/screens/clients/clients_screen.dart';
import 'package:vetbiz_pro/utils/client_duplicate_matcher.dart';

import 'helpers/fake_firestore.dart';
import 'helpers/ph5b_seed.dart';
import 'helpers/phone_list_harness.dart';
import 'helpers/screen_size_matrix.dart';
import 'helpers/test_clock.dart';

Future<void> _open(WidgetTester tester, {MatrixLook look = MatrixLook.light, double textScale = 1, Size size = const Size(390, 844)}) async {
  await pumpPh5(tester, (fs) => ClientsScreen(firestore: fs),
      size: size,
      pushed: true,
      look: look,
      textScale: textScale,
      seed: (fs) async {
        await ph5SeedClients(fs, [
          Ph5Client('c1', 'Asha Juma', testNow, phone: '0712 345 678'),
          Ph5Client('c2', 'Baraka Mushi', testNow, phone: '0754 111 222'),
        ]);
        // Every save writes phoneKey (Client.searchIndexFields); the shared
        // PH5 seed leaves it out (the PH6 saved-forms fixtures hold its rows).
        for (final (id, phone) in const [('c1', '0712 345 678'), ('c2', '0754 111 222')]) {
          await facilityCollection(fs, Collections.clients).doc(id).update({'phoneKey': ClientDuplicateMatcher.phoneKey(phone)});
        }
      });
  // The phone opens its search from the app bar.
  await tester.tap(find.byTooltip(look == MatrixLook.kiswahili ? 'Tafuta' : 'Search'));
  await ph5Settle(tester);
}

Finder get _field => find.descendant(of: find.byType(ClientsScreen), matching: find.byType(TextField)).first;

String? _hint(WidgetTester tester) => tester.widget<TextField>(_field).decoration?.hintText;

Future<void> _type(WidgetTester tester, String text) async {
  await tester.enterText(_field, text);
  await tester.pump(const Duration(seconds: 1));
  await ph5Settle(tester);
}

void main() {
  ph5TestWidgets('English: Search by name or phone', (tester) async {
    await _open(tester);
    expect(_hint(tester), 'Search by name or phone');
    expect(tester.takeException(), isNull);
  });

  ph5TestWidgets('English 1.3 at 360: Search by name or phone, no overflow', (tester) async {
    await _open(tester, textScale: 1.3, size: const Size(360, 780));
    expect(_hint(tester), 'Search by name or phone');
    expect(tester.takeException(), isNull);
  });

  ph5TestWidgets('Kiswahili 1.3 at 360: Tafuta kwa jina au simu', (tester) async {
    await _open(tester, look: MatrixLook.kiswahili, textScale: 1.3, size: const Size(360, 780));
    expect(_hint(tester), 'Tafuta kwa jina au simu');
    expect(tester.takeException(), isNull);
  });

  ph5TestWidgets('what the hint says is what it finds: a name, or the start of a phone number', (tester) async {
    await _open(tester);
    await _type(tester, 'ash');
    expect(find.text('Asha Juma'), findsWidgets);
    expect(find.text('Baraka Mushi'), findsNothing);
    for (final typed in ['0712', '712', '+255 712', '0712 345']) {
      await _type(tester, typed);
      expect(find.text('Asha Juma'), findsWidgets, reason: typed);
      expect(find.text('Baraka Mushi'), findsNothing, reason: typed);
    }
    await _type(tester, '0799');
    expect(find.text('Asha Juma'), findsNothing, reason: 'a wrong number finds nothing');
  });
}
