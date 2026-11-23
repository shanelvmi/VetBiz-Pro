// PAGE2b: the phone's Clients search matches the start of the name only
// (unchanged), so its hint says so: "Search by name" (clients_searchByNameHint),
// not "Search by name, phone, address...".
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:vetbiz_pro/screens/clients/clients_screen.dart';

import 'helpers/ph5b_seed.dart';
import 'helpers/phone_list_harness.dart';
import 'helpers/screen_size_matrix.dart';
import 'helpers/test_clock.dart';

Future<void> _open(WidgetTester tester, {MatrixLook look = MatrixLook.light, double textScale = 1}) async {
  await pumpPh5(tester, (fs) => ClientsScreen(firestore: fs),
      size: const Size(390, 844),
      pushed: true,
      look: look,
      textScale: textScale,
      seed: (fs) => ph5SeedClients(fs, [Ph5Client('c1', 'Asha Juma', testNow, phone: '0712345678')]));
  // The phone opens its search from the app bar.
  await tester.tap(find.byTooltip(look == MatrixLook.kiswahili ? 'Tafuta' : 'Search'));
  await ph5Settle(tester);
}

String? _hint(WidgetTester tester) => tester
    .widget<TextField>(find.descendant(of: find.byType(ClientsScreen), matching: find.byType(TextField)).first)
    .decoration
    ?.hintText;

void main() {
  ph5TestWidgets('English: Search by name', (tester) async {
    await _open(tester);
    expect(_hint(tester), 'Search by name');
  });

  ph5TestWidgets('Kiswahili 1.3: Tafuta kwa jina', (tester) async {
    await _open(tester, look: MatrixLook.kiswahili, textScale: 1.3);
    expect(_hint(tester), 'Tafuta kwa jina');
    expect(tester.takeException(), isNull);
  });

  ph5TestWidgets('what the hint says is what it finds: a name, not a phone number', (tester) async {
    await _open(tester);
    final field = find.descendant(of: find.byType(ClientsScreen), matching: find.byType(TextField)).first;
    await tester.enterText(field, 'ash');
    await tester.pump(const Duration(seconds: 1));
    await ph5Settle(tester);
    expect(find.text('Asha Juma'), findsWidgets);
    await tester.enterText(field, '0712');
    await tester.pump(const Duration(seconds: 1));
    await ph5Settle(tester);
    expect(find.text('Asha Juma'), findsNothing, reason: 'the phone search (unchanged) does not match phone numbers');
  });
}
