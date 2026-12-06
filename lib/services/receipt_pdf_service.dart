import 'dart:typed_data';

import 'package:pdf/pdf.dart';
import 'package:pdf/widgets.dart' as pw;
import 'package:printing/printing.dart';

import '../models/sale.dart';
import '../models/service.dart';
import '../models/transaction.dart';
import '../config/money.dart';
import '../config/app_rules.dart';
import '../config/payment_methods.dart';
import '../config/app_date_format.dart';
import '../config/app_info.dart';
import '../theme/app_text.dart';
import '../theme/app_dimens.dart';
import '../utils/facility_display.dart';
import '../utils/app_clock.dart';

/// Builds a genuine A4 PDF receipt for a Sale or a Service - a real,
/// correctly-sized printable document, not a screenshot of the on-screen
/// thermal-style preview stretched wider. Matches the same style/helper
/// conventions already established in DailyReportPdfService, so both PDF
/// features in this app look and feel consistent with each other.
///
/// Deliberately text-only in the header (no logo) - same precedent as
/// DailyReportPdfService, which doesn't fetch a logo image either.
/// Fetching a network image reliably into a PDF (across web and mobile)
/// is a separate piece of complexity this doesn't take on.
class ReceiptPdfService {
  static final _fullDate = AppDateFormat.dateLongFull;
  static final _dateTime = AppDateFormat.dateNoPadTime12Short;

  static final _deepGreen = PdfColor.fromInt(0xFF2F5D62);
  static final _amber = PdfColor.fromInt(0xFFE0A32E);
  static final _red = PdfColor.fromInt(0xFFC62828);
  static final _green = PdfColor.fromInt(0xFF2E7D32);
  static final _grey = PdfColor.fromInt(0xFF616161);
  static final _lightGrey = PdfColor.fromInt(0xFFE0E0E0);
  static final _redPillBg = PdfColor.fromInt(0x1FC62828);
  static final _greenPillBg = PdfColor.fromInt(0x1F2E7D32);

  /// Opens the OS's native print/share preview for a Sale receipt.
  static Future<void> printOrDownloadSale(
    Sale sale, {
    required String facilityName,
    String? facilityPhone,
    String? facilityEmail,
    String? facilityAddress,
    String? facilityTagline,
    String? facilityTin,
  }) async {
    final doc = await _buildSaleDocument(
      sale,
      facilityName: facilityName,
      facilityPhone: facilityPhone,
      facilityEmail: facilityEmail,
      facilityAddress: facilityAddress,
      facilityTagline: facilityTagline,
      facilityTin: facilityTin,
    );
    await Printing.layoutPdf(
      onLayout: (format) => doc.save(),
      name: 'receipt-${sale.receiptNumber ?? sale.id}.pdf',
    );
  }

  /// Opens the OS's native print/share preview for a Service receipt.
  static Future<void> printOrDownloadService(
    Service service, {
    required String facilityName,
    String? facilityPhone,
    String? facilityEmail,
    String? facilityAddress,
    String? facilityTagline,
    String? facilityTin,
  }) async {
    final doc = await _buildServiceDocument(
      service,
      facilityName: facilityName,
      facilityPhone: facilityPhone,
      facilityEmail: facilityEmail,
      facilityAddress: facilityAddress,
      facilityTagline: facilityTagline,
      facilityTin: facilityTin,
    );
    await Printing.layoutPdf(
      onLayout: (format) => doc.save(),
      name: 'receipt-${service.receiptNumber ?? service.id}.pdf',
    );
  }

  /// Returns the raw PDF bytes for a Sale receipt - for showing an
  /// in-app preview (via PdfPreview) before any print/share action,
  /// rather than only being usable through printOrDownloadSale's
  /// straight-to-OS-dialog flow.
  static Future<Uint8List> buildSaleBytes(
    Sale sale, {
    required String facilityName,
    String? facilityPhone,
    String? facilityEmail,
    String? facilityAddress,
    String? facilityTagline,
    String? facilityTin,
  }) async {
    final doc = await _buildSaleDocument(
      sale,
      facilityName: facilityName,
      facilityPhone: facilityPhone,
      facilityEmail: facilityEmail,
      facilityAddress: facilityAddress,
      facilityTagline: facilityTagline,
      facilityTin: facilityTin,
    );
    return doc.save();
  }

  /// Same as buildSaleBytes, for a Service receipt.
  static Future<Uint8List> buildServiceBytes(
    Service service, {
    required String facilityName,
    String? facilityPhone,
    String? facilityEmail,
    String? facilityAddress,
    String? facilityTagline,
    String? facilityTin,
  }) async {
    final doc = await _buildServiceDocument(
      service,
      facilityName: facilityName,
      facilityPhone: facilityPhone,
      facilityEmail: facilityEmail,
      facilityAddress: facilityAddress,
      facilityTagline: facilityTagline,
      facilityTin: facilityTin,
    );
    return doc.save();
  }

  /// The sale receipt for a facility as FacilityProvider.selectedFacility
  /// holds it: the one place a preview turns the facility into the receipt's
  /// header (FN1 tests). A4 by default; [roll] gives the 80 mm roll (UX1c).
  static Future<Uint8List> saleBytesFor(Sale sale, Map<String, dynamic>? facility, {bool roll = false}) {
    if (roll) return _saleRollDocument(sale, _FacilityHeader.of(facility)).save();
    return buildSaleBytes(
      sale,
      facilityName: FacilityDisplay.name(facility?['name'], fallback: 'Facility'),
      facilityPhone: facility?['phone'],
      facilityEmail: facility?['email'],
      facilityAddress: facility?['address'],
      facilityTagline: facility?['tagline'],
      facilityTin: facility?['tin'],
    );
  }

  /// Same as saleBytesFor, for a Service receipt.
  static Future<Uint8List> serviceBytesFor(Service service, Map<String, dynamic>? facility, {bool roll = false}) {
    if (roll) return _serviceRollDocument(service, _FacilityHeader.of(facility)).save();
    return buildServiceBytes(
      service,
      facilityName: FacilityDisplay.name(facility?['name'], fallback: 'Facility'),
      facilityPhone: facility?['phone'],
      facilityEmail: facility?['email'],
      facilityAddress: facility?['address'],
      facilityTagline: facility?['tagline'],
      facilityTin: facility?['tin'],
    );
  }

  /// UX1c: a transaction (expense or other income) on the 80 mm roll, with
  /// the content of the Bluetooth transaction receipt
  /// (ReceiptPrinterService.printTransactionReceipt), line for line. There is
  /// no A4 transaction receipt.
  static Future<Uint8List> transactionRollBytes(TransactionModel transaction) =>
      _transactionRollDocument(transaction).save();

  /// The number a receipt is known by: its receipt number, or the start of
  /// its id for a record saved before numbering. Shown as Receipt # and used
  /// to name the print job.
  static String receiptRef(int? receiptNumber, String id) =>
      receiptNumber?.toString() ?? id.substring(0, id.length < AppRules.fallbackReceiptIdLength ? id.length : AppRules.fallbackReceiptIdLength);

  /// A transaction's reference (EXP-000012, OI-000003), as the Bluetooth
  /// receipt prints it; null before numbering.
  static String? transactionRef(TransactionModel transaction) {
    final prefix = _isExpense(transaction) ? 'EXP' : 'OI';
    return transaction.receiptNumber != null ? '$prefix-${transaction.receiptNumber.toString().padLeft(6, '0')}' : null;
  }

  static bool _isExpense(TransactionModel transaction) => transaction.type.toLowerCase() == 'expense';

  // ---------- What a receipt says (shared by A4 and the 80 mm roll) ----------

  static List<(String, String)> _saleDetails(Sale sale) => [
        ('Receipt #', receiptRef(sale.receiptNumber, sale.id)),
        ('Date', _dateTime.format(sale.timestamp)),
        ('Customer', sale.clientName ?? 'Walk-in'),
        ('Payment Method', PaymentMethod.shownKey(sale.paymentMethod ?? PaymentMethod.onCredit)),
      ];

  static List<List<String>> _saleRows(Sale sale) => sale.items
      .map((item) => [
            item.category.isNotEmpty ? '${item.name}\n${item.category}' : item.name,
            '${item.quantity}',
            Money.unitPricePlain(item.unitPrice),
            Money.plain(item.quantity * item.unitPrice - item.discount),
          ])
      .toList();

  static _Totals _saleTotals(Sale sale) {
    final discountTotal = sale.items.fold(0.0, (sum, i) => sum + i.discount);
    return _Totals(
      subtotal: sale.totalAmount + discountTotal,
      discount: discountTotal,
      total: sale.totalAmount,
      paid: sale.totalPaid,
    );
  }

  static DateTime _serviceDate(Service service) => service.serviceDate ?? AppClock.now();

  static List<(String, String)> _serviceDetails(Service service) => [
        ('Receipt #', receiptRef(service.receiptNumber, service.id)),
        ('Date', _dateTime.format(_serviceDate(service))),
        ('Customer', service.clientName ?? 'Walk-in'),
        ('Provided By', service.providedByName ?? 'N/A'),
        ('Payment Method', PaymentMethod.shownKey(service.paymentMethod ?? PaymentMethod.onCredit)),
      ];

  static List<List<String>> _serviceRows(Service service) {
    final itemsUsedTotal = service.itemsUsed.fold(0.0, (sum, item) {
      final p = item['price'];
      return sum + (p is num ? p.toDouble() : 0.0);
    });
    final serviceFeePortion = service.totalAmount - itemsUsedTotal;
    return [
      [service.name, '1', Money.plain(serviceFeePortion), Money.plain(serviceFeePortion)],
      for (final item in service.itemsUsed)
        [
          (item['itemName'] ?? '').toString(),
          '1',
          Money.plain((item['price'] is num) ? (item['price'] as num).toDouble() : 0.0),
          Money.plain((item['price'] is num) ? (item['price'] as num).toDouble() : 0.0),
        ],
    ];
  }

  static _Totals _serviceTotals(Service service) =>
      _Totals(subtotal: service.totalAmount, discount: 0, total: service.totalAmount, paid: service.totalPaid);

  // ---------- Sale document ----------

  static Future<pw.Document> _buildSaleDocument(
    Sale sale, {
    required String facilityName,
    String? facilityPhone,
    String? facilityEmail,
    String? facilityAddress,
    String? facilityTagline,
    String? facilityTin,
  }) async {
    final doc = pw.Document();
    final totals = _saleTotals(sale);

    doc.addPage(
      pw.MultiPage(
        pageFormat: PdfPageFormat.a4,
        margin: const pw.EdgeInsets.fromLTRB(AppSpacing.s32, AppSpacing.s28, AppSpacing.s32, AppSpacing.s28),
        header: (context) => _pageHeader('Sale Receipt', facilityName, sale.timestamp, context.pageNumber, context.pagesCount),
        footer: (context) => _pageFooter(context.pageNumber, context.pagesCount),
        build: (context) => [
          _facilityHeaderBlock(
            facilityName: facilityName,
            facilityPhone: facilityPhone,
            facilityEmail: facilityEmail,
            facilityAddress: facilityAddress,
            facilityTagline: facilityTagline,
            facilityTin: facilityTin,
          ),
          pw.SizedBox(height: AppSpacing.s16),
          _metaSection([for (final (label, value) in _saleDetails(sale)) _kvPair(label, value)]),
          pw.SizedBox(height: AppSpacing.s14),
          _itemsTable(_saleRows(sale)),
          pw.SizedBox(height: AppSpacing.s12),
          _totalsBlock(totals),
          pw.SizedBox(height: AppSpacing.s20),
          _thankYouBlock(),
        ],
      ),
    );

    return doc;
  }

  // ---------- Service document ----------

  static Future<pw.Document> _buildServiceDocument(
    Service service, {
    required String facilityName,
    String? facilityPhone,
    String? facilityEmail,
    String? facilityAddress,
    String? facilityTagline,
    String? facilityTin,
  }) async {
    final doc = pw.Document();
    final totals = _serviceTotals(service);

    doc.addPage(
      pw.MultiPage(
        pageFormat: PdfPageFormat.a4,
        margin: const pw.EdgeInsets.fromLTRB(AppSpacing.s32, AppSpacing.s28, AppSpacing.s32, AppSpacing.s28),
        header: (context) => _pageHeader('Service Receipt', facilityName, _serviceDate(service), context.pageNumber, context.pagesCount),
        footer: (context) => _pageFooter(context.pageNumber, context.pagesCount),
        build: (context) => [
          _facilityHeaderBlock(
            facilityName: facilityName,
            facilityPhone: facilityPhone,
            facilityEmail: facilityEmail,
            facilityAddress: facilityAddress,
            facilityTagline: facilityTagline,
            facilityTin: facilityTin,
          ),
          pw.SizedBox(height: AppSpacing.s16),
          _metaSection([for (final (label, value) in _serviceDetails(service)) _kvPair(label, value)]),
          pw.SizedBox(height: AppSpacing.s14),
          _itemsTable(_serviceRows(service)),
          pw.SizedBox(height: AppSpacing.s12),
          _totalsBlock(totals),
          pw.SizedBox(height: AppSpacing.s20),
          _thankYouBlock(),
        ],
      ),
    );

    return doc;
  }

  // ---------- The 80 mm roll (UX1c) ----------
  //
  // The A4 receipt's fields and wording in one column, for a thermal receipt
  // printer chosen in the system print dialog (web and desktop; Android and
  // iOS print Thermal over Bluetooth). PdfPageFormat.roll80 has no height:
  // one page as long as the receipt, as a roll is cut. No fills (a thermal
  // head prints them as grey dots): rules and bold carry the structure.

  static pw.Document _rollDocument(List<pw.Widget> children) {
    final doc = pw.Document();
    doc.addPage(pw.Page(
      pageFormat: PdfPageFormat.roll80,
      build: (context) => pw.Column(
        mainAxisSize: pw.MainAxisSize.min,
        crossAxisAlignment: pw.CrossAxisAlignment.stretch,
        children: children,
      ),
    ));
    return doc;
  }

  static pw.Document _saleRollDocument(Sale sale, _FacilityHeader facility) => _rollDocument([
        ..._rollFacilityHeader('Sale Receipt', facility),
        _rollRule(),
        for (final (label, value) in _saleDetails(sale)) _rollKv(label, value),
        _rollRule(),
        ..._rollItems(_saleRows(sale)),
        _rollRule(),
        ..._rollTotals(_saleTotals(sale)),
        _rollRule(),
        _thankYouBlock(),
      ]);

  static pw.Document _serviceRollDocument(Service service, _FacilityHeader facility) => _rollDocument([
        ..._rollFacilityHeader('Service Receipt', facility),
        _rollRule(),
        for (final (label, value) in _serviceDetails(service)) _rollKv(label, value),
        _rollRule(),
        ..._rollItems(_serviceRows(service)),
        _rollRule(),
        ..._rollTotals(_serviceTotals(service)),
        _rollRule(),
        _thankYouBlock(),
      ]);

  static pw.Document _transactionRollDocument(TransactionModel transaction) {
    final reference = transactionRef(transaction);
    final bold = pw.TextStyle(fontSize: AppFontSize.f10, fontWeight: pw.FontWeight.bold);
    const plain = pw.TextStyle(fontSize: AppFontSize.f10);
    return _rollDocument([
      pw.Text(AppInfo.name,
          textAlign: pw.TextAlign.center, style: pw.TextStyle(fontSize: AppFontSize.f14, fontWeight: pw.FontWeight.bold, color: _deepGreen)),
      pw.Text('Transaction Receipt', textAlign: pw.TextAlign.center, style: plain),
      _rollRule(),
      if (reference != null) pw.Text('Ref: $reference', style: bold),
      pw.Text(transaction.description.isEmpty ? transaction.type : transaction.description, style: bold),
      if (transaction.category.isNotEmpty) pw.Text('Category: ${transaction.category}', style: plain),
      pw.Text('Date: ${transaction.date.toLocal().toString().split('.').first}', style: plain),
      pw.Text('Recorded by: ${transaction.recordedBy}', style: plain),
      if (transaction.paymentMethod != null) pw.Text('Payment Method: ${PaymentMethod.shownKey(transaction.paymentMethod!)}', style: plain),
      _rollRule(),
      _rollRow(_isExpense(transaction) ? 'Expense' : 'Other Income', Money.format(transaction.amount), bold: true),
      _rollRule(),
      pw.Text('Thank you for your business!', textAlign: pw.TextAlign.center, style: plain),
    ]);
  }

  static List<pw.Widget> _rollFacilityHeader(String kind, _FacilityHeader f) => [
        pw.Center(
          child: pw.RichText(
            text: pw.TextSpan(
              children: [
                pw.TextSpan(text: 'VetBiz ', style: pw.TextStyle(fontSize: AppFontSize.f12, fontWeight: pw.FontWeight.bold, color: _deepGreen)),
                pw.TextSpan(text: 'Pro', style: pw.TextStyle(fontSize: AppFontSize.f12, fontWeight: pw.FontWeight.bold, color: _amber)),
              ],
            ),
          ),
        ),
        pw.Text(kind, textAlign: pw.TextAlign.center, style: pw.TextStyle(fontSize: AppFontSize.f9, color: _grey)),
        pw.SizedBox(height: AppSpacing.s6),
        pw.Text(f.name,
            textAlign: pw.TextAlign.center, style: pw.TextStyle(fontSize: AppFontSize.f14, fontWeight: pw.FontWeight.bold, color: _deepGreen)),
        if (f.tagline != null && f.tagline!.isNotEmpty)
          pw.Text(f.tagline!, textAlign: pw.TextAlign.center, style: pw.TextStyle(fontSize: AppFontSize.f9, color: _grey)),
        for (final line in f.contactLines)
          pw.Text(line, textAlign: pw.TextAlign.center, style: const pw.TextStyle(fontSize: AppFontSize.f9, color: PdfColors.grey700)),
      ];

  static pw.Widget _rollRule() => pw.Divider(height: AppSpacing.s12, thickness: 0.75, color: PdfColors.grey500);

  static pw.Widget _rollRow(String left, String right, {bool bold = false, PdfColor? color, double fontSize = AppFontSize.f10}) {
    final style = pw.TextStyle(fontSize: fontSize, fontWeight: bold ? pw.FontWeight.bold : pw.FontWeight.normal, color: color);
    return pw.Padding(
      padding: const pw.EdgeInsets.symmetric(vertical: AppSpacing.s2),
      child: pw.Row(
        crossAxisAlignment: pw.CrossAxisAlignment.start,
        children: [
          pw.Text(left, style: style),
          pw.SizedBox(width: AppSpacing.s8),
          pw.Expanded(child: pw.Text(right, textAlign: pw.TextAlign.right, style: style)),
        ],
      ),
    );
  }

  static pw.Widget _rollKv(String label, String value) {
    return pw.Padding(
      padding: const pw.EdgeInsets.symmetric(vertical: AppSpacing.s2),
      child: pw.Row(
        crossAxisAlignment: pw.CrossAxisAlignment.start,
        children: [
          pw.Text(label, style: pw.TextStyle(fontSize: AppFontSize.f9, color: _grey)),
          pw.SizedBox(width: AppSpacing.s8),
          pw.Expanded(
            child: pw.Text(value, textAlign: pw.TextAlign.right, style: pw.TextStyle(fontSize: AppFontSize.f9, fontWeight: pw.FontWeight.bold)),
          ),
        ],
      ),
    );
  }

  // The A4 table's four columns, stacked: the name (and a sale item's
  // category) on its own line, then "Qty x Unit Price" and the Amount.
  static List<pw.Widget> _rollItems(List<List<String>> rows) => [
        _rollRow('Item / Service', 'Amount', bold: true, fontSize: AppFontSize.f9),
        pw.Text('Qty x Unit Price', style: pw.TextStyle(fontSize: AppFontSize.f9, color: _grey)),
        for (final row in rows) ...[
          pw.SizedBox(height: AppSpacing.s4),
          pw.Text(row[0], style: const pw.TextStyle(fontSize: AppFontSize.f10)),
          _rollRow('${row[1]} x ${row[2]}', row[3]),
        ],
      ];

  static List<pw.Widget> _rollTotals(_Totals t) => [
        if (t.discount > 0) ...[
          _rollRow('Subtotal', Money.format(t.subtotal)),
          _rollRow('Discount', Money.format(-t.discount)),
        ],
        _rollRow('TOTAL', Money.format(t.total), bold: true, fontSize: AppFontSize.f11),
        _rollRow('Paid', Money.format(t.paid)),
        if (t.balance > 0) _rollRow('Balance', Money.format(t.balance), bold: true, color: _red),
        pw.SizedBox(height: AppSpacing.s4),
        pw.Text(t.statusText,
            textAlign: pw.TextAlign.right, style: pw.TextStyle(fontSize: AppFontSize.f10, fontWeight: pw.FontWeight.bold, color: t.statusColor)),
      ];

  // ---------- Shared building blocks ----------

  static pw.Widget _pageHeader(String kind, String facilityName, DateTime date, int pageNumber, int pagesCount) {
    return pw.Container(
      padding: const pw.EdgeInsets.only(bottom: AppSpacing.s8),
      decoration: const pw.BoxDecoration(border: pw.Border(bottom: pw.BorderSide(color: PdfColors.grey300, width: 0.75))),
      child: pw.Row(
        mainAxisAlignment: pw.MainAxisAlignment.spaceBetween,
        children: [
          pw.Text('${AppInfo.name} - $kind', style: pw.TextStyle(fontSize: AppFontSize.f9, color: _grey, fontWeight: pw.FontWeight.bold)),
          pw.Text('$facilityName - ${_fullDate.format(date)}  |  Page $pageNumber of $pagesCount',
              style: pw.TextStyle(fontSize: AppFontSize.f9, color: _grey)),
        ],
      ),
    );
  }

  static pw.Widget _pageFooter(int pageNumber, int pagesCount) {
    return pw.Container(
      padding: const pw.EdgeInsets.only(top: AppSpacing.s6),
      decoration: const pw.BoxDecoration(border: pw.Border(top: pw.BorderSide(color: PdfColors.grey300, width: 0.75))),
      child: pw.Text('Generated by ${AppInfo.name}', style: pw.TextStyle(fontSize: AppFontSize.f9, color: PdfColors.grey500)),
    );
  }

  static pw.Widget _facilityHeaderBlock({
    required String facilityName,
    String? facilityPhone,
    String? facilityEmail,
    String? facilityAddress,
    String? facilityTagline,
    String? facilityTin,
  }) {
    final contactLines = <String>[
      if (facilityPhone != null && facilityPhone.isNotEmpty) facilityPhone,
      if (facilityEmail != null && facilityEmail.isNotEmpty) facilityEmail,
      if (facilityAddress != null && facilityAddress.isNotEmpty) facilityAddress,
      if (facilityTin != null && facilityTin.isNotEmpty) 'TIN: $facilityTin',
    ];

    return pw.Center(
      child: pw.Column(
        children: [
          pw.RichText(
            text: pw.TextSpan(
              children: [
                pw.TextSpan(text: 'VetBiz ', style: pw.TextStyle(fontSize: AppFontSize.f14, fontWeight: pw.FontWeight.bold, color: _deepGreen)),
                pw.TextSpan(text: 'Pro', style: pw.TextStyle(fontSize: AppFontSize.f14, fontWeight: pw.FontWeight.bold, color: _amber)),
              ],
            ),
          ),
          pw.SizedBox(height: AppSpacing.s8),
          pw.Text(facilityName, style: pw.TextStyle(fontSize: AppFontSize.f20, fontWeight: pw.FontWeight.bold, color: _deepGreen)),
          if (facilityTagline != null && facilityTagline.isNotEmpty) ...[
            pw.SizedBox(height: AppSpacing.s2),
            pw.Text(facilityTagline, style: pw.TextStyle(fontSize: AppFontSize.f10, color: _grey)),
          ],
          if (contactLines.isNotEmpty) ...[
            pw.SizedBox(height: AppSpacing.s6),
            pw.Text(contactLines.join('   |   '), style: const pw.TextStyle(fontSize: AppFontSize.f9, color: PdfColors.grey700)),
          ],
        ],
      ),
    );
  }

  static pw.Widget _kvPair(String label, String value) {
    return pw.Padding(
      padding: const pw.EdgeInsets.symmetric(vertical: AppSpacing.s2),
      child: pw.Row(
        children: [
          pw.SizedBox(width: 100, child: pw.Text(label, style: pw.TextStyle(fontSize: AppFontSize.f10_5, color: _grey))),
          pw.Text(value, style: pw.TextStyle(fontSize: AppFontSize.f10_5, fontWeight: pw.FontWeight.bold)),
        ],
      ),
    );
  }

  static pw.Widget _metaSection(List<pw.Widget> rows) {
    return pw.Container(
      padding: const pw.EdgeInsets.symmetric(vertical: AppSpacing.s8),
      decoration: const pw.BoxDecoration(border: pw.Border(top: pw.BorderSide(color: PdfColors.grey300, width: 0.75))),
      child: pw.Column(crossAxisAlignment: pw.CrossAxisAlignment.start, children: rows),
    );
  }

  static pw.Widget _itemsTable(List<List<String>> rows) {
    return pw.Table(
      border: pw.TableBorder.all(color: PdfColors.grey300, width: 0.5),
      columnWidths: const {0: pw.FlexColumnWidth(4), 1: pw.FlexColumnWidth(1), 2: pw.FlexColumnWidth(2), 3: pw.FlexColumnWidth(2)},
      children: [
        pw.TableRow(
          decoration: pw.BoxDecoration(color: _deepGreen),
          children: ['Item / Service', 'Qty', 'Unit Price', 'Amount']
              .asMap()
              .entries
              .map((e) => pw.Padding(
                    padding: const pw.EdgeInsets.symmetric(horizontal: AppSpacing.s6, vertical: AppSpacing.s6),
                    child: pw.Text(e.value,
                        textAlign: e.key == 0 ? pw.TextAlign.left : pw.TextAlign.right,
                        style: pw.TextStyle(fontSize: AppFontSize.f10, fontWeight: pw.FontWeight.bold, color: PdfColors.white)),
                  ))
              .toList(),
        ),
        for (final row in rows)
          pw.TableRow(
            children: row
                .asMap()
                .entries
                .map((e) => pw.Padding(
                      padding: const pw.EdgeInsets.symmetric(horizontal: AppSpacing.s6, vertical: AppSpacing.s4),
                      child: pw.Text(e.value,
                          textAlign: e.key == 0 ? pw.TextAlign.left : pw.TextAlign.right,
                          style: pw.TextStyle(fontSize: AppFontSize.f10, color: e.key == 0 ? PdfColors.grey700 : PdfColors.black)),
                    ))
                .toList(),
          ),
      ],
    );
  }

  static pw.Widget _totalsBlock(_Totals t) {
    pw.Widget row(String label, String value, {bool bold = false, PdfColor? color}) {
      return pw.Padding(
        padding: const pw.EdgeInsets.symmetric(vertical: AppSpacing.s2),
        child: pw.Row(
          mainAxisAlignment: pw.MainAxisAlignment.spaceBetween,
          children: [
            pw.Text(label, style: pw.TextStyle(fontSize: AppFontSize.f10, fontWeight: bold ? pw.FontWeight.bold : pw.FontWeight.normal, color: color)),
            pw.Text(value, style: pw.TextStyle(fontSize: AppFontSize.f10, fontWeight: bold ? pw.FontWeight.bold : pw.FontWeight.normal, color: color)),
          ],
        ),
      );
    }

    return pw.Container(
      alignment: pw.Alignment.centerRight,
      child: pw.SizedBox(
        width: 260,
        child: pw.Column(
          crossAxisAlignment: pw.CrossAxisAlignment.stretch,
          children: [
            if (t.discount > 0) ...[
              row('Subtotal', Money.format(t.subtotal)),
              row('Discount', Money.format(-t.discount)),
            ],
            pw.Container(
              margin: const pw.EdgeInsets.symmetric(vertical: AppSpacing.s4),
              padding: const pw.EdgeInsets.symmetric(horizontal: AppSpacing.s8, vertical: AppSpacing.s6),
              color: _lightGrey,
              child: row('TOTAL', Money.format(t.total), bold: true),
            ),
            row('Paid', Money.format(t.paid)),
            if (t.balance > 0) row('Balance', Money.format(t.balance), bold: true, color: _red),
            pw.SizedBox(height: AppSpacing.s6),
            pw.Align(
              alignment: pw.Alignment.centerRight,
              child: pw.Container(
                padding: const pw.EdgeInsets.symmetric(horizontal: AppSpacing.s8, vertical: AppSpacing.s3),
                decoration: pw.BoxDecoration(color: t.statusColor == _red ? _redPillBg : _greenPillBg),
                child: pw.Text(t.statusText, style: pw.TextStyle(fontSize: AppFontSize.f10, fontWeight: pw.FontWeight.bold, color: t.statusColor)),
              ),
            ),
          ],
        ),
      ),
    );
  }

  static pw.Widget _thankYouBlock() {
    return pw.Center(
      child: pw.Column(
        children: [
          pw.Text('Thank you for choosing us.', style: pw.TextStyle(fontSize: AppFontSize.f11, fontStyle: pw.FontStyle.italic, color: _grey)),
          pw.SizedBox(height: AppSpacing.s4),
          pw.Text('Powered by ${AppInfo.name}', style: pw.TextStyle(fontSize: AppFontSize.f9, color: PdfColors.grey500)),
        ],
      ),
    );
  }
}

/// The facility lines at the top of a roll receipt, as FacilityProvider
/// holds them (the same fields as the A4 header).
class _FacilityHeader {
  final String name;
  final String? tagline;
  final List<String> contactLines;

  const _FacilityHeader(this.name, this.tagline, this.contactLines);

  factory _FacilityHeader.of(Map<String, dynamic>? facility) {
    String? field(String key) {
      final v = facility?[key];
      return v is String && v.isNotEmpty ? v : null;
    }

    final phone = field('phone'), email = field('email'), address = field('address'), tin = field('tin');
    return _FacilityHeader(
      FacilityDisplay.name(facility?['name'], fallback: 'Facility'),
      field('tagline'),
      [if (phone != null) phone, if (email != null) email, if (address != null) address, if (tin != null) 'TIN: $tin'],
    );
  }
}

/// A receipt's totals and its payment status, the same on A4 and the roll.
class _Totals {
  final double subtotal;
  final double discount;
  final double total;
  final double paid;

  const _Totals({required this.subtotal, required this.discount, required this.total, required this.paid});

  double get balance => total - paid;
  String get statusText => balance > 0 ? (paid > 0 ? 'Partially Paid' : 'Balance Due') : 'Paid in Full';
  PdfColor get statusColor => balance > 0 ? ReceiptPdfService._red : ReceiptPdfService._green;
}
