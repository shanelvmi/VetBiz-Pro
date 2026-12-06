// UX1c: Print on the web and desktop opens the system print dialog with the
// receipt as a PDF (the 80 mm roll for Thermal, A4 for A4); Android and iOS
// keep the Bluetooth printer for Thermal (docs/LAYOUT_DEFECTS.md #25).
// The real dialog and a real printer cannot run here: ReceiptPrinting's
// debugLayoutPdf stands for Printing.layoutPdf, and PrinterSupport's
// debugOverride for the platform (false: web and desktop; true: Android
// and iOS). Every Print button: the sale and service receipt previews
// (action bar below 900, side panel from 900) and Transactions
// (ux1c_transactions_print_test).
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pdf/pdf.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:vetbiz_pro/data/receipt_format.dart';
import 'package:vetbiz_pro/l10n/app_localizations.dart';
import 'package:vetbiz_pro/ui/feedback/app_feedback.dart';
import 'package:vetbiz_pro/utils/printer_support.dart';
import 'package:vetbiz_pro/utils/receipt_printing.dart';

import 'helpers/print_fakes.dart';

final _en = lookupAppLocalizations(const Locale('en'));

void main() {
  final dialog = usePrintFakes();

  group('ReceiptPrinting', () {
    test('Bluetooth only for Thermal on Android and iOS; the roll for Thermal, A4 for A4', () {
      PrinterSupport.debugOverride = true;
      expect(ReceiptPrinting.usesBluetooth(ReceiptFormat.thermal), isTrue);
      expect(ReceiptPrinting.usesBluetooth(ReceiptFormat.a4), isFalse, reason: 'A4 on a phone: the system dialog, as before UX1c');
      PrinterSupport.debugOverride = false;
      expect(ReceiptPrinting.usesBluetooth(ReceiptFormat.thermal), isFalse);
      expect(ReceiptPrinting.usesBluetooth(ReceiptFormat.a4), isFalse);
      expect(ReceiptPrinting.pageFormatFor(ReceiptFormat.thermal), PdfPageFormat.roll80);
      expect(ReceiptPrinting.pageFormatFor(ReceiptFormat.a4), PdfPageFormat.a4);
    });

    Future<void> pumpMessenger(WidgetTester tester) =>
        tester.pumpWidget(MaterialApp(scaffoldMessengerKey: AppFeedback.messengerKey, home: const Scaffold()));

    Future<int> printOnce(WidgetTester tester, ReceiptFormat format, {String? hint}) async {
      var bluetooth = 0;
      await ReceiptPrinting.printReceipt(
        format: format,
        documentName: 'Receipt 1042',
        buildPdf: () async => Uint8List.fromList('%PDF-1.4'.codeUnits),
        bluetooth: () async => bluetooth++,
        failedHint: hint,
      );
      await tester.pump();
      return bluetooth;
    }

    for (final (platform, override) in [('web and desktop', false), ('Android and iOS', true)]) {
      for (final format in ReceiptFormat.values) {
        final toDialog = !(override && format == ReceiptFormat.thermal);
        testWidgets('$platform, ${format.key}: ${toDialog ? 'the system dialog once' : 'Bluetooth, never the dialog'}', (tester) async {
          PrinterSupport.debugOverride = override;
          await pumpMessenger(tester);
          final bluetooth = await printOnce(tester, format);
          expect(dialog().calls, hasLength(toDialog ? 1 : 0));
          expect(bluetooth, toDialog ? 0 : 1);
          if (toDialog) {
            expect(dialog().calls.single.name, 'Receipt 1042');
            expect(dialog().calls.single.format, format == ReceiptFormat.a4 ? PdfPageFormat.a4 : PdfPageFormat.roll80);
          }
        });
      }
    }

    testWidgets('a cancelled dialog shows nothing', (tester) async {
      PrinterSupport.debugOverride = false;
      dialog().result = false;
      await pumpMessenger(tester);
      await printOnce(tester, ReceiptFormat.thermal, hint: _en.receipt_printDialogHint);
      expect(dialog().calls, hasLength(1));
      expect(find.byType(SnackBar), findsNothing);
      expect(find.text(_en.common_printFailed), findsNothing);
    });

    testWidgets('a dialog that cannot open: the friendly error and the Share / Save hint, no raw text', (tester) async {
      PrinterSupport.debugOverride = false;
      dialog().error = StateError('pop-up blocked by the browser');
      await pumpMessenger(tester);
      await printOnce(tester, ReceiptFormat.thermal, hint: _en.receipt_printDialogHint);
      await tester.pump(const Duration(milliseconds: 500));
      expect(find.text(_en.common_printFailed), findsOneWidget);
      expect(find.text(_en.receipt_printDialogHint), findsOneWidget);
      expect(find.textContaining('pop-up blocked'), findsNothing);
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(seconds: 30));
    });

    test('the format is saved on the device; never chosen or unknown gives Thermal', () async {
      SharedPreferences.setMockInitialValues({});
      expect(await ReceiptPrinting.loadFormat(), ReceiptFormat.thermal);
      await ReceiptPrinting.saveFormat(ReceiptFormat.a4);
      expect((await SharedPreferences.getInstance()).getString('receipt_format'), 'a4');
      expect(await ReceiptPrinting.loadFormat(), ReceiptFormat.a4);
      SharedPreferences.setMockInitialValues({'receipt_format': 'letter'});
      expect(await ReceiptPrinting.loadFormat(), ReceiptFormat.thermal);
    });
  });
}
