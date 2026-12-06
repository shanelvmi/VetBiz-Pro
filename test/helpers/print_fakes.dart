import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pdf/pdf.dart';
import 'package:printing/printing.dart';
import 'package:vetbiz_pro/utils/printer_support.dart';
import 'package:vetbiz_pro/utils/receipt_printing.dart';

import 'screen_size_matrix.dart';

// UX1c: what the Print tests use in place of the system print dialog and
// the Bluetooth printer (neither can run in a test).

/// One opening of the (fake) system print dialog.
class DialogCall {
  final LayoutCallback onLayout;
  final String name;
  final PdfPageFormat format;
  DialogCall(this.onLayout, this.name, this.format);
}

/// The fake system dialog (ReceiptPrinting.debugLayoutPdf): records each
/// call; answers [result] (false: the person cancelled) or throws [error].
class FakePrintDialog {
  final calls = <DialogCall>[];
  bool result = true;
  Object? error;

  void install() {
    ReceiptPrinting.debugLayoutPdf = (onLayout, name, format) async {
      calls.add(DialogCall(onLayout, name, format));
      if (error != null) throw error!;
      return result;
    };
  }
}

const _bluetoothChannel = MethodChannel('groons.web.app/print');

/// For each test: a fresh [FakePrintDialog], and print_bluetooth_thermal
/// answering "not connected" (on Windows, where these tests run, it says so
/// itself; elsewhere through its channel). Undone after each test, with
/// PrinterSupport.debugOverride.
FakePrintDialog Function() usePrintFakes() {
  late FakePrintDialog dialog;
  setUp(() {
    dialog = FakePrintDialog()..install();
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(_bluetoothChannel, (call) async => call.method == 'connectionstatus' ? false : null);
  });
  tearDown(() {
    ReceiptPrinting.debugLayoutPdf = null;
    PrinterSupport.debugOverride = null;
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger.setMockMethodCallHandler(_bluetoothChannel, null);
  });
  return () => dialog;
}

/// The PDF the dialog would print: its onLayout, run for real.
Future<Uint8List> pdfBytesOf(WidgetTester tester, DialogCall call) async =>
    (await tester.runAsync(() async => await call.onLayout(call.format)))!;

/// Every Print button's icon (the receipt previews' action bar and side
/// panel, Transactions).
Finder printButtonIcon() => find.byWidgetPredicate((w) => w is Icon && (w.icon == Icons.print || w.icon == Icons.print_outlined));

/// Scrolls [button] into view and taps it.
Future<void> tapPrint(WidgetTester tester, Finder button) async {
  await tester.ensureVisible(button);
  await tester.pump();
  await tester.tap(button);
}

// The windows and looks every Print button is tried at: 768 is below 900
// (the receipt previews' action bar), 1200 and 1920 show their side panel
// and the format choice; 360 is a phone.
const printWideSizes = [Size(1200, 800), Size(1920, 1080)];
const printSizes = [Size(360, 780), Size(768, 1024), ...printWideSizes];
const printLooks = [(MatrixLook.light, 1.0), (MatrixLook.light, 1.3), (MatrixLook.kiswahili, 1.3)];
