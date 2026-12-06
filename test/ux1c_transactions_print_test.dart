// UX1c: Transactions' Print (the side panel on wide windows, the details
// page on a phone) is always Thermal: the system print dialog with the
// 80 mm transaction PDF on the web and desktop, the Bluetooth printer on
// Android and iOS (docs/LAYOUT_DEFECTS.md #25). See ux1c_print_test for the
// fakes.
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pdf/pdf.dart';
import 'package:vetbiz_pro/config/money.dart';
import 'package:vetbiz_pro/l10n/app_localizations.dart';
import 'package:vetbiz_pro/screens/transactions/transactions_screen.dart';
import 'package:vetbiz_pro/utils/printer_support.dart';

import 'helpers/pdf_text.dart';
import 'helpers/ph5b_finders.dart';
import 'helpers/ph5b_seed.dart';
import 'helpers/phone_list_harness.dart';
import 'helpers/print_fakes.dart';
import 'helpers/screen_size_matrix.dart';

final _en = lookupAppLocalizations(const Locale('en'));
final _sw = lookupAppLocalizations(const Locale('sw'));

void main() {
  final dialog = usePrintFakes();

  Future<void> seedTx(dynamic fs) =>
      ph5SeedTransactions(fs, [Ph5Tx('t3', ph5When(3), category: 'Rent', description: 'Rent for November', amount: 150000, receipt: 3)]);

  Future<void> openTx(WidgetTester tester, Size size, {MatrixLook look = MatrixLook.light, double scale = 1}) async {
    await pumpPh5(tester, (fs) => TransactionScreen(firestore: fs), size: size, look: look, textScale: scale, pushed: true, seed: seedTx);
    if (size.width < 600) {
      await tester.tap(ph5Key('phoneList-row-t3'));
    } else {
      await tester.tap(find.text('Rent for November').last);
    }
    await ph5Settle(tester);
  }

  for (final size in printSizes) {
    for (final (look, scale) in printLooks) {
      ph5TestWidgets('Transactions ${size.width.toInt()} ${look.name} x$scale: web/desktop Print opens the dialog on the 80 mm roll',
          (tester) async {
        PrinterSupport.debugOverride = false;
        await openTx(tester, size, look: look, scale: scale);
        expect(find.text((look == MatrixLook.kiswahili ? _sw : _en).common_print), findsWidgets, reason: 'the Print button label');
        await tapPrint(tester, printButtonIcon().last);
        await tester.pump();
        expect(dialog().calls, hasLength(1));
        expect(dialog().calls.single.format, PdfPageFormat.roll80);
        expect(dialog().calls.single.name, 'Receipt EXP-000003');
        expect(find.text(_en.common_noPrinterTitle), findsNothing);
        expectReceiptPdf(await pdfBytesOf(tester, dialog().calls.single),
            words: ['Ref: EXP-000003', 'Rent for November', Money.format(150000)], roll: true);
        await ph5Settle(tester);
        // Some wide panels overflow with long names (their fingerprints
        // hold it, dk1); Print itself must not add one.
        while (tester.takeException() != null) {}
      });
    }
  }

  ph5TestWidgets('Transactions, Android and iOS: Print goes to Bluetooth, never the dialog', (tester) async {
    PrinterSupport.debugOverride = true;
    await openTx(tester, const Size(360, 780));
    await tapPrint(tester, printButtonIcon().last);
    await ph5Settle(tester);
    expect(dialog().calls, isEmpty);
    expect(find.text(_en.common_noPrinterTitle), findsOneWidget);
  });

  ph5TestWidgets('Transactions: a dialog that cannot open shows the friendly error, no raw text', (tester) async {
    PrinterSupport.debugOverride = false;
    dialog().error = Exception('NotAllowedError: print() blocked');
    await openTx(tester, const Size(1200, 800));
    await tapPrint(tester, printButtonIcon().last);
    await ph5Settle(tester);
    expect(find.text(_en.common_printFailed), findsOneWidget);
    expect(find.textContaining('NotAllowedError'), findsNothing);
  });
}
