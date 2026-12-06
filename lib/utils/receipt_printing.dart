import 'package:flutter/foundation.dart';
import 'package:pdf/pdf.dart';
import 'package:printing/printing.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../data/receipt_format.dart';
import '../l10n/l10n.dart';
import '../ui/feedback/app_feedback.dart';
import 'printer_support.dart';

/// Opens the system print dialog with a PDF: Printing.layoutPdf, or a test's
/// fake ([ReceiptPrinting.debugLayoutPdf]).
typedef ReceiptLayoutPdf = Future<bool> Function(LayoutCallback onLayout, String name, PdfPageFormat format);

/// UX1c: the one way every Print button prints a receipt (the sale and
/// service receipt previews, Transactions).
///
/// - Thermal on Android and iOS ([PrinterSupport]): the Bluetooth receipt
///   printer, exactly as before ([printReceipt]'s `bluetooth`).
/// - Thermal on the web and on desktop, where there is no Bluetooth printing:
///   the system print dialog with the receipt as a PDF on an 80 mm roll, so
///   any installed printer works, a thermal receipt printer included, or
///   Save as PDF. Before UX1c this showed No printer or Print failed (#25).
/// - A4, everywhere: the system print dialog with the A4 PDF, as before.
class ReceiptPrinting {
  ReceiptPrinting._();

  /// Tests replace the system dialog with a fake; null uses the real one.
  @visibleForTesting
  static ReceiptLayoutPdf? debugLayoutPdf;

  static Future<bool> _systemDialog(LayoutCallback onLayout, String name, PdfPageFormat format) =>
      Printing.layoutPdf(onLayout: onLayout, name: name, format: format);

  /// Whether Print sends [format] to the Bluetooth printer.
  static bool usesBluetooth(ReceiptFormat format) => PrinterSupport.isSupported && format == ReceiptFormat.thermal;

  /// The paper the system dialog is given: the 80 mm roll for Thermal
  /// (its height fits the receipt), A4 for A4.
  static PdfPageFormat pageFormatFor(ReceiptFormat format) =>
      format == ReceiptFormat.a4 ? PdfPageFormat.a4 : PdfPageFormat.roll80;

  /// Prints a receipt in [format]. Call it straight from the Print button's
  /// tap, with nothing awaited before it: on the web the browser opens the
  /// print dialog only close to a tap, so the PDF is built inside the
  /// dialog's onLayout ([buildPdf]), not before.
  ///
  /// A closed or cancelled dialog shows nothing. A dialog that cannot open
  /// shows Couldn't print the receipt, with [failedHint] (where the screen
  /// offers Share / Save) and the error behind Details, never raw.
  static Future<void> printReceipt({
    required ReceiptFormat format,
    required String documentName,
    required Future<Uint8List> Function() buildPdf,
    required Future<void> Function() bluetooth,
    String? failedHint,
  }) async {
    if (usesBluetooth(format)) return bluetooth();
    try {
      await (debugLayoutPdf ?? _systemDialog)((_) => buildPdf(), documentName, pageFormatFor(format));
    } catch (e, st) {
      AppFeedback.error(L10n.current.common_printFailed, detail: failedHint, error: e, stackTrace: st);
    }
  }

  /// The format this device chose last on a receipt preview; Thermal when it
  /// never chose, or when the saved choice cannot be read.
  static Future<ReceiptFormat> loadFormat() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      return ReceiptFormat.fromKey(prefs.getString(ReceiptFormat.prefKey));
    } catch (e) {
      debugPrint('Receipt format not read: $e');
      return ReceiptFormat.defaultFormat;
    }
  }

  /// Remembers [format] on this device only.
  static Future<void> saveFormat(ReceiptFormat format) async {
    try {
      final prefs = await SharedPreferences.getInstance();
      await prefs.setString(ReceiptFormat.prefKey, format.key);
    } catch (e) {
      debugPrint('Receipt format not saved: $e');
    }
  }
}
