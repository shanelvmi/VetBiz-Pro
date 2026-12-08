import 'dart:convert';
import 'dart:typed_data';
import 'package:flutter/material.dart';
import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:provider/provider.dart';
import 'package:cloud_firestore/cloud_firestore.dart';
import '../../config/app_limits.dart';
import 'package:share_plus/share_plus.dart';
import 'package:intl/intl.dart';
import 'package:excel/excel.dart' as xl;

import '../../providers/facility_provider.dart';
import '../../utils/web_download.dart';
import '../../utils/export_texts.dart';
import '../../data/collections.dart';
import '../../data/fields.dart';
import '../../config/money.dart';
import '../../l10n/l10n.dart';
import '../../config/app_ranges.dart';
import '../../data/data_keys.dart';
import '../../config/app_info.dart';
import '../../theme/app_text.dart';
import '../../theme/app_dimens.dart';
import '../../theme/theme_context.dart';
import '../../theme/app_breakpoints.dart';
import '../../ui/feedback/app_feedback.dart';
import '../../theme/app_layout.dart';
import '../../widgets/shell/page_header.dart';
import '../../theme/polish_metrics.dart';
import '../../ui/polish/page_card.dart';
import '../../ui/polish/page_layout.dart';
import '../../ui/polish/section_label.dart';
import '../../widgets/phone_form/sheet_or_dialog.dart';
import '../../data/payment_status.dart';
import '../../utils/app_clock.dart';

/// One logical table of data - a title (shown as its own line in CSV,
/// its own sheet/tab name in xlsx), a header row, and the data rows
/// themselves. Both output formats are rendered from this same shared
/// shape, so the actual data-fetching logic below (already carefully
/// verified against each collection's real field names) exists in
/// exactly one place, not duplicated once per format.
class _ExportSection {
  // Short and fixed - Excel sheet names are capped at 31 characters and
  // forbid a handful of symbols, so this can never be a dynamically
  // built string (e.g. one containing a record count that could grow
  // past that limit).
  final String sheetName;
  // The descriptive line shown above the header row in both formats -
  // this is where a record count like "(12 active, 3 archived)" goes,
  // free of Excel's sheet-naming restrictions.
  final String subtitle;
  final List<String> headers;
  final List<List<dynamic>> rows; // String, num, DateTime, or null
  const _ExportSection({
    required this.sheetName,
    required this.subtitle,
    required this.headers,
    required this.rows,
  });
}

class ExportDataScreen extends StatefulWidget {
  // Null: the app's own Firestore. Tests pass a fake one (PH8a seam; no
  // behaviour change).
  final FirebaseFirestore? firestore;

  const ExportDataScreen({super.key, this.firestore});

  @override
  State<ExportDataScreen> createState() => _ExportDataScreenState();
}

class _ExportDataScreenState extends State<ExportDataScreen> {
  FirebaseFirestore get _db => widget.firestore ?? FirebaseFirestore.instance;

  // The English names are the values: compared, used in the file name and
  // the share text. _dataTypeLabel and _dataTypeHint are what is shown.
  static const List<String> _dataTypes = [
    'Sales & Transactions',
    'Service Records',
    'Product Inventory Catalog',
    'Client Directory & Balances',
    'Debtors / Outstanding Balances',
    'Payments Ledger',
    'Activity Log',
  ];

  String _dataTypeLabel(String type) => switch (type) {
        'Sales & Transactions' => context.l10n.export_salesTransactions,
        'Service Records' => context.l10n.common_serviceRecords,
        'Product Inventory Catalog' => context.l10n.export_productCatalog,
        'Client Directory & Balances' => context.l10n.export_clientDirectory,
        'Debtors / Outstanding Balances' => context.l10n.export_debtors,
        'Payments Ledger' => context.l10n.export_paymentsLedger,
        'Activity Log' => context.l10n.export_activityLog,
        _ => type,
      };

  String _dataTypeHint(String type) => switch (type) {
        'Sales & Transactions' => context.l10n.export_salesTransactionsHint,
        'Service Records' => context.l10n.export_serviceRecordsHint,
        'Product Inventory Catalog' => context.l10n.export_productCatalogHint,
        'Client Directory & Balances' => context.l10n.export_clientDirectoryHint,
        'Debtors / Outstanding Balances' => context.l10n.export_debtorsHint,
        'Payments Ledger' => context.l10n.export_paymentsLedgerHint,
        'Activity Log' => context.l10n.export_activityLogHint,
        _ => '',
      };

  // These two are point-in-time snapshots, not something with a
  // meaningful "date it happened" - the date range filter doesn't apply.
  static const Set<String> _snapshotTypes = {
    'Product Inventory Catalog',
    'Debtors / Outstanding Balances',
  };

  String _selectedDataType = 'Sales & Transactions';
  // Starts empty rather than defaulting to a silently-picked range -
  // Generate stays disabled until the user explicitly chooses
  // something, even if that choice is All Time. See _hasChosenDateRange
  // below and the Generate button's onPressed logic.
  DateTimeRange? _selectedDateRange;
  bool _hasChosenDateRange = false;

  // xlsx is the default - real business software (QuickBooks, Xero,
  // Stripe) defaults exports to a real spreadsheet format; CSV remains
  // available for anyone who specifically wants plain, universal text.
  String _selectedFormat = 'xlsx';

  bool _isExporting = false;

  String _csvField(dynamic value) {
    if (value is DateTime) return DateFormat(DataKeys.exportTimestamp).format(value);
    final text = (value ?? '').toString();
    if (text.contains(',') || text.contains('"') || text.contains('\n')) {
      return '"${text.replaceAll('"', '""')}"';
    }
    return text;
  }

  String _csvRow(List<dynamic> values) => values.map(_csvField).join(',');

  DateTime? _asDate(dynamic value) =>
      value is Timestamp ? value.toDate() : null;

  /// Plain text - each section's title as its own line, then a header
  /// row, then data rows, with a blank line between sections. CSV has
  /// no notion of more than one table, so this is the closest it gets
  /// to the multi-sheet structure xlsx supports natively.
  String _renderCsv(List<_ExportSection> sections, String? dateRangeLabel) {
    final buffer = StringBuffer();
    if (dateRangeLabel != null) {
      buffer.writeln(ExportTexts.exportPeriod(dateRangeLabel));
      buffer.writeln();
    }
    for (var i = 0; i < sections.length; i++) {
      final section = sections[i];
      buffer.writeln(section.subtitle);
      buffer.writeln(_csvRow(section.headers));
      for (final row in section.rows) {
        buffer.writeln(_csvRow(row));
      }
      if (i < sections.length - 1) buffer.writeln();
    }
    return buffer.toString();
  }

  xl.CellValue _toCellValue(dynamic value) {
    if (value == null) return xl.TextCellValue('');
    if (value is DateTime) {
      return xl.DateTimeCellValue(
          year: value.year, month: value.month, day: value.day, hour: value.hour, minute: value.minute);
    }
    if (value is int) return xl.IntCellValue(value);
    if (value is double) return xl.DoubleCellValue(value);
    if (value is num) return xl.DoubleCellValue(value.toDouble());
    return xl.TextCellValue(value.toString());
  }

  /// A rough estimate of how wide a cell's content would print - used
  /// only to size columns sensibly, not for the actual cell value.
  int _cellDisplayLength(dynamic value) {
    if (value == null) return 0;
    if (value is DateTime) return 16; // "yyyy-MM-dd HH:mm" length
    if (value is num) return Money.plain(value).length;
    return value.toString().length;
  }

  /// Sizes each column to fit its longest value (header or data),
  /// clamped to a sane range - wide enough to read without truncation,
  /// capped so one unusually long outlier doesn't blow out the whole
  /// sheet. Excel's default width leaves most text truncated until a
  /// person manually widens every column themselves.
  void _autoSizeColumns(xl.Sheet sheet, _ExportSection section) {
    for (var c = 0; c < section.headers.length; c++) {
      var maxLen = section.headers[c].length;
      for (final row in section.rows) {
        if (c < row.length) {
          final len = _cellDisplayLength(row[c]);
          if (len > maxLen) maxLen = len;
        }
      }
      final width = (maxLen + 2).clamp(10, 40).toDouble();
      sheet.setColumnWidth(c, width);
    }
  }

  /// A real workbook - one sheet per section (so "Sales" and
  /// "Transactions" become two clean tabs instead of one file awkwardly
  /// stacking two tables with blank lines), bolded header row, and a
  /// merged title row up top stating the selected date range - all
  /// things CSV has no way to represent at all.
  Uint8List _renderXlsx(List<_ExportSection> sections, String? dateRangeLabel) {
    final workbook = xl.Excel.createExcel();
    final defaultSheetName = workbook.getDefaultSheet();

    final headerStyle = xl.CellStyle(bold: true, horizontalAlign: xl.HorizontalAlign.Center);
    final titleStyle = xl.CellStyle(bold: true, horizontalAlign: xl.HorizontalAlign.Center);
    // Matches this app's own money-formatting convention (thousand
    // separators, whole numbers) rather than leaving amounts as plain,
    // unformatted digits once opened in Excel.
    // A named constant rather than a custom-format constructor call -
    // NumFormat.standard_3 is Excel's built-in format ID 3, which the
    // OOXML spec defines as "#,##0" (thousand separators, no decimals),
    // matching this app's own money-formatting convention.
    final numberStyle = xl.CellStyle(numberFormat: xl.NumFormat.standard_3);

    for (final section in sections) {
      // The very first section reuses the workbook's own default sheet
      // (renamed to match) rather than leaving an unwanted empty
      // "Sheet1" tab alongside it.
      if (section == sections.first && defaultSheetName != null) {
        workbook.rename(defaultSheetName, section.sheetName);
      }
      final sheet = workbook[section.sheetName];
      _autoSizeColumns(sheet, section);

      // Every title row spans the full width of the table it sits
      // above, not just column A - a real column count of at least 1
      // even for a table with a single column, so merge is always
      // well-defined.
      final lastColumn = (section.headers.length - 1).clamp(0, section.headers.length);

      var rowIndex = 0;
      if (dateRangeLabel != null) {
        final start = xl.CellIndex.indexByColumnRow(columnIndex: 0, rowIndex: rowIndex);
        final end = xl.CellIndex.indexByColumnRow(columnIndex: lastColumn, rowIndex: rowIndex);
        sheet.cell(start).value = xl.TextCellValue(ExportTexts.exportPeriod(dateRangeLabel));
        sheet.cell(start).cellStyle = titleStyle;
        sheet.merge(start, end);
        rowIndex++;
        rowIndex++; // blank spacer row
      }

      final subtitleStart = xl.CellIndex.indexByColumnRow(columnIndex: 0, rowIndex: rowIndex);
      final subtitleEnd = xl.CellIndex.indexByColumnRow(columnIndex: lastColumn, rowIndex: rowIndex);
      sheet.cell(subtitleStart).value = xl.TextCellValue(section.subtitle);
      sheet.cell(subtitleStart).cellStyle = titleStyle;
      sheet.merge(subtitleStart, subtitleEnd);
      rowIndex++;

      for (var c = 0; c < section.headers.length; c++) {
        final cell = sheet.cell(xl.CellIndex.indexByColumnRow(columnIndex: c, rowIndex: rowIndex));
        cell.value = xl.TextCellValue(section.headers[c]);
        cell.cellStyle = headerStyle;
      }
      rowIndex++;

      for (final row in section.rows) {
        for (var c = 0; c < row.length; c++) {
          final cell = sheet.cell(xl.CellIndex.indexByColumnRow(columnIndex: c, rowIndex: rowIndex));
          cell.value = _toCellValue(row[c]);
          if (row[c] is num) {
            cell.cellStyle = numberStyle;
          }
        }
        rowIndex++;
      }
    }

    final bytes = workbook.encode();
    if (bytes == null) throw Exception('Could not generate the spreadsheet.');
    return Uint8List.fromList(bytes);
  }

  Future<void> _triggerExportPipeline() async {
    setState(() => _isExporting = true);
    Uint8List? bytes;
    String? fileName;

    try {
      final facilityId =
          Provider.of<FacilityProvider>(context, listen: false).selectedFacilityId;

      if (facilityId == null || facilityId.isEmpty) {
        throw Exception('No facility selected.');
      }

      final List<_ExportSection> sections;
      switch (_selectedDataType) {
        case 'Service Records':
          sections = await _buildServicesData(facilityId);
          break;
        case 'Product Inventory Catalog':
          sections = await _buildProductsData(facilityId);
          break;
        case 'Client Directory & Balances':
          sections = await _buildClientsData(facilityId);
          break;
        case 'Debtors / Outstanding Balances':
          sections = await _buildDebtorsData(facilityId);
          break;
        case 'Payments Ledger':
          sections = await _buildPaymentsData(facilityId);
          break;
        case 'Activity Log':
          sections = await _buildActivityLogData(facilityId);
          break;
        default:
          sections = await _buildSalesAndTransactionsData(facilityId);
      }

      final totalRows = sections.fold<int>(0, (total, s) => total + s.rows.length);
      if (totalRows == 0) {
        throw Exception('No records found for this selection. Try a different date range or category.');
      }

      final isSnapshot = _snapshotTypes.contains(_selectedDataType);
      final dateRangeLabel = isSnapshot
          ? null
          : _selectedDateRange == null
              ? ExportTexts.allRecords
              : ExportTexts.dateRange(DateFormat(DataKeys.isoDay).format(_selectedDateRange!.start),
                  DateFormat(DataKeys.isoDay).format(_selectedDateRange!.end));

      final baseName = _selectedDataType.replaceAll(RegExp(r'[^A-Za-z0-9]+'), '_');
      final timestamp = DateFormat(DataKeys.exportFileStamp).format(AppClock.now());

      if (_selectedFormat == 'xlsx') {
        bytes = _renderXlsx(sections, dateRangeLabel);
        fileName = '${baseName}_$timestamp.xlsx';
      } else {
        bytes = Uint8List.fromList(utf8.encode(_renderCsv(sections, dateRangeLabel)));
        fileName = '${baseName}_$timestamp.csv';
      }

      if (!mounted) return;

      final mimeType = _selectedFormat == 'xlsx'
          ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
          : 'text/csv';

      // The Web Share API is a mobile pattern - genuinely useful there,
      // but well known to be unreliable for files on desktop browsers
      // even though the API exists. Deciding this upfront, rather than
      // trying it first and falling back on failure, avoids making the
      // user wait out a doomed attempt before the fast download path
      // ever runs.
      final isDesktopWeb = kIsWeb && context.screenWidth >= AppBreakpoints.medium;

      if (isDesktopWeb) {
        downloadFileWeb(bytes, fileName, mimeType: mimeType);
        AppFeedback.success(L10n.current.export_done(_dataTypeLabel(_selectedDataType)));
        return;
      }

      final xfile = XFile.fromData(bytes, name: fileName, mimeType: mimeType);

      await Share.shareXFiles([xfile], text: ExportTexts.shareText(AppInfo.name, _selectedDataType));

      AppFeedback.success(L10n.current.export_done(_dataTypeLabel(_selectedDataType)));
    } catch (e, st) {
      if (!mounted) return;
      // Confirmed on the receipt screens: desktop browsers' well-known
      // unreliable support for file-sharing through the Web Share API
      // - not worth showing as a scary error when there's a reliable
      // fallback that still gets the file onto the user's device.
      if (kIsWeb && bytes != null && fileName != null) {
        final mimeType = _selectedFormat == 'xlsx'
            ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
            : 'text/csv';
        downloadFileWeb(bytes, fileName, mimeType: mimeType);
        return;
      }
      AppFeedback.error(L10n.current.export_failed(_dataTypeLabel(_selectedDataType)), error: e, stackTrace: st);
    } finally {
      if (mounted) setState(() => _isExporting = false);
    }
  }

  /// Fetch a collection with an optional date-range filter on [dateField],
  /// used for both a live collection and its archive counterpart -
  /// callers merge the two so archived records are never silently missing
  /// from an export.
  Future<List<Map<String, dynamic>>> _fetchWithRange({
    required String facilityId,
    required String collection,
    required String dateField,
  }) async {
    Query query = _db
        .collection(Collections.facilities)
        .doc(facilityId)
        .collection(collection);

    if (_selectedDateRange != null) {
      query = query
          .where(dateField,
              isGreaterThanOrEqualTo: Timestamp.fromDate(_selectedDateRange!.start))
          .where(dateField,
              isLessThanOrEqualTo: Timestamp.fromDate(
                  _selectedDateRange!.end.add(AppRanges.day)));
    }

    final snapshot = await query.get();
    return snapshot.docs.map((doc) {
      final data = Map<String, dynamic>.from(doc.data() as Map);
      data['id'] = doc.id;
      return data;
    }).toList();
  }

  /// Sales (live + archived, merged and sorted) followed by a Transactions
  /// section - two separate sheets/tabs in xlsx, two stacked tables in CSV.
  Future<List<_ExportSection>> _buildSalesAndTransactionsData(String facilityId) async {
    final liveSales =
        await _fetchWithRange(facilityId: facilityId, collection: Collections.sales, dateField: 'timestamp');
    final archivedSales = await _fetchWithRange(
        facilityId: facilityId, collection: Collections.archivedSales, dateField: 'timestamp');

    final allSales = [...liveSales, ...archivedSales];
    allSales.sort((a, b) {
      final da = _asDate(a['timestamp']) ?? DateTime(0);
      final db = _asDate(b['timestamp']) ?? DateTime(0);
      return db.compareTo(da);
    });

    final saleRows = allSales.map((data) {
      final totalAmount = (data['totalAmount'] as num?)?.toDouble() ?? 0.0;
      final totalPaid = (data['totalPaid'] as num?)?.toDouble() ?? 0.0;
      final status = PaymentStatus.of(totalPaid, totalAmount);
      return [
        _asDate(data['timestamp']),
        data['clientName'] ?? ExportTexts.walkInClient,
        totalAmount,
        totalPaid,
        status,
        data['totalProfit'] ?? 0,
      ];
    }).toList();

    final transactions =
        await _fetchWithRange(facilityId: facilityId, collection: Collections.transactions, dateField: 'date');
    transactions.sort((a, b) {
      final da = _asDate(a['date']) ?? DateTime(0);
      final db = _asDate(b['date']) ?? DateTime(0);
      return db.compareTo(da);
    });

    final transactionRows = transactions.map((data) {
      return [
        _asDate(data['date']),
        data['type'] ?? '',
        data['category'] ?? '',
        data['description'] ?? '',
        data['amount'] ?? 0,
        data['recordedBy'] ?? '',
      ];
    }).toList();

    return [
      _ExportSection(
        sheetName: ExportTexts.salesSheet,
        subtitle: ExportTexts.salesSubtitle(liveSales.length, archivedSales.length),
        headers: ExportTexts.salesHeaders,
        rows: saleRows,
      ),
      _ExportSection(
        sheetName: ExportTexts.transactionsSheet,
        subtitle: ExportTexts.transactionsSubtitle,
        headers: ExportTexts.transactionsHeaders,
        rows: transactionRows,
      ),
    ];
  }

  /// Services (live + archived, merged and sorted by serviceDate).
  Future<List<_ExportSection>> _buildServicesData(String facilityId) async {
    final liveServices = await _fetchWithRange(
        facilityId: facilityId, collection: Collections.services, dateField: 'serviceDate');
    final archivedServices = await _fetchWithRange(
        facilityId: facilityId, collection: Collections.archivedServices, dateField: 'serviceDate');

    final allServices = [...liveServices, ...archivedServices];
    allServices.sort((a, b) {
      final da = _asDate(a['serviceDate']) ?? DateTime(0);
      final db = _asDate(b['serviceDate']) ?? DateTime(0);
      return db.compareTo(da);
    });

    final rows = allServices.map((data) {
      final totalAmount = (data['totalAmount'] as num?)?.toDouble() ?? 0.0;
      final totalPaid = (data['totalPaid'] as num?)?.toDouble() ?? 0.0;
      final status = PaymentStatus.of(totalPaid, totalAmount);
      return [
        _asDate(data['serviceDate']),
        data['clientName'] ?? ExportTexts.notAvailable,
        data['name'] ?? '',
        (data['category'] as String?)?.isNotEmpty == true ? data['category'] : ExportTexts.otherCategory,
        data['providedByName'] ?? ExportTexts.notAvailable,
        totalAmount,
        totalPaid,
        status,
      ];
    }).toList();

    return [
      _ExportSection(
        sheetName: ExportTexts.servicesSheet,
        subtitle: ExportTexts.servicesSubtitle(liveServices.length, archivedServices.length),
        headers: ExportTexts.servicesHeaders,
        rows: rows,
      ),
    ];
  }

  /// Inventory is a current snapshot - no date range applies.
  /// One row per batch (its own batch number, quantities, buy price, and
  /// expiry) - a product with three batches produces three rows, not one
  /// blended row. Products with no batch records yet (created before
  /// batch tracking existed) fall back to a single row using their own
  /// aggregate fields, same as before this existed.
  Future<List<_ExportSection>> _buildProductsData(String facilityId) async {
    final snapshot = await _db
        .collection(Collections.facilities)
        .doc(facilityId)
        .collection(Collections.products)
        .orderBy('name')
        .get();

    // Every product's batches fetched concurrently, not one query per
    // product waited on before starting the next - for a catalog of
    // any real size this is the difference between a quick export and
    // a genuinely slow one.
    final batchSnapshots = await Future.wait(
      snapshot.docs.map((doc) => doc.reference.collection(Collections.batches).get()),
    );

    final rows = <List<dynamic>>[];

    for (var i = 0; i < snapshot.docs.length; i++) {
      final doc = snapshot.docs[i];
      final data = doc.data();
      final name = data['name'] ?? '';
      final category = data['category'] ?? '';
      final type = data['type'] ?? '';
      final sellPrice = data['sellPrice'] ?? 0;

      final batchesSnap = batchSnapshots[i];

      if (batchesSnap.docs.isEmpty) {
        rows.add([
          name, category, type,
          data['batchNo'] ?? '',
          data['stockQty'] ?? 0,
          data['sellableQty'] ?? 0,
          data['buyPrice'] ?? 0,
          sellPrice,
          _asDate(data['expiry']),
        ]);
        continue;
      }

      for (final batchDoc in batchesSnap.docs) {
        final batchData = batchDoc.data();
        rows.add([
          name, category, type,
          batchData['batchNo'] ?? '',
          batchData['stockQty'] ?? 0,
          batchData['sellableQty'] ?? 0,
          batchData['buyPrice'] ?? 0,
          sellPrice,
          _asDate(batchData['expiry']),
        ]);
      }
    }

    return [
      _ExportSection(
        sheetName: ExportTexts.productsSheet,
        subtitle: ExportTexts.productsSubtitle(rows.length),
        headers: ExportTexts.productsHeaders,
        rows: rows,
      ),
    ];
  }

  Future<List<_ExportSection>> _buildClientsData(String facilityId) async {
    // BE1c-2a: an export is the one place every client is read (asked for,
    // by a tap). In pages of AppLimits.ledgerQueryCap, A to Z as before, so no
    // single answer is the whole collection; the rows are the same.
    final query = _db.collection(Collections.facilities).doc(facilityId).collection(Collections.clients).orderBy('name');
    final docs = <QueryDocumentSnapshot<Map<String, dynamic>>>[];
    for (;;) {
      final page = await (docs.isEmpty ? query : query.startAfterDocument(docs.last)).limit(AppLimits.ledgerQueryCap).get();
      docs.addAll(page.docs);
      if (page.docs.length < AppLimits.ledgerQueryCap) break;
    }

    final rows = docs.map((doc) {
      final data = doc.data();
      return [
        data['name'] ?? '',
        data['type'] ?? '',
        data['phone'] ?? '',
        data['address'] ?? '',
        data['balance'] ?? 0,
      ];
    }).toList();

    return [
      _ExportSection(
        sheetName: ExportTexts.clientsSheet,
        subtitle: ExportTexts.clientsSubtitle(rows.length),
        headers: ExportTexts.clientsHeaders,
        rows: rows,
      ),
    ];
  }

  /// Every currently outstanding debt, itemized - a snapshot of "who owes
  /// what right now", not filtered by date.
  Future<List<_ExportSection>> _buildDebtorsData(String facilityId) async {
    final snapshot = await _db
        .collection(Collections.facilities)
        .doc(facilityId)
        .collection(Collections.debts)
        .orderBy('timestamp', descending: true)
        .get();

    final rows = snapshot.docs.map((doc) {
      final data = doc.data();
      return [
        data['clientName'] ?? ExportTexts.unknownClient,
        data['clientPhone'] ?? '',
        data['source'] ?? '',
        data['amountOwed'] ?? 0,
        _asDate(data['timestamp']),
        _asDate(data[Fields.updatedAt]),
      ];
    }).toList();

    return [
      _ExportSection(
        sheetName: ExportTexts.debtorsSheet,
        subtitle: ExportTexts.debtorsSubtitle(rows.length),
        headers: ExportTexts.debtorsHeaders,
        rows: rows,
      ),
    ];
  }

  /// Every payment collected - sale payments, service payments, debt
  /// repayments, plus Other Income transactions, merged - same sources as
  /// the in-app Payments screen.
  Future<List<_ExportSection>> _buildPaymentsData(String facilityId) async {
    final payments = await _fetchWithRange(
        facilityId: facilityId, collection: Collections.payments, dateField: 'timestamp');

    final rows = payments
        .map((data) => {
              'date': _asDate(data['timestamp']),
              'type': ExportTexts.paymentTypeBySource[data['source']] ?? ExportTexts.paymentTypeFallback,
              'client': data['clientName'] ?? '',
              'amount': data['amount'] ?? 0,
            })
        .toList();

    final transactions =
        await _fetchWithRange(facilityId: facilityId, collection: Collections.transactions, dateField: 'date');
    for (final data in transactions) {
      final type = ((data['type'] as String?) ?? '').toLowerCase();
      if (type != 'other income') continue;
      rows.add({
        'date': _asDate(data['date']),
        'type': ExportTexts.otherIncomeType,
        'client': data['description'] ?? '',
        'amount': data['amount'] ?? 0,
      });
    }

    rows.sort((a, b) {
      final da = a['date'] as DateTime? ?? DateTime(0);
      final db = b['date'] as DateTime? ?? DateTime(0);
      return db.compareTo(da);
    });

    return [
      _ExportSection(
        sheetName: ExportTexts.paymentsSheet,
        subtitle: ExportTexts.paymentsSubtitle(rows.length),
        headers: ExportTexts.paymentsHeaders,
        rows: rows.map((r) => [r['date'], r['type'], r['client'], r['amount']]).toList(),
      ),
    ];
  }

  Future<List<_ExportSection>> _buildActivityLogData(String facilityId) async {
    final logs = await _fetchWithRange(
        facilityId: facilityId, collection: Collections.activityLogs, dateField: 'timestamp');
    logs.sort((a, b) {
      final da = _asDate(a['timestamp']) ?? DateTime(0);
      final db = _asDate(b['timestamp']) ?? DateTime(0);
      return db.compareTo(da);
    });

    final rows = logs.map((data) {
      return [
        _asDate(data['timestamp']),
        data['userName'] ?? '',
        data['actionType'] ?? '',
        data['description'] ?? '',
      ];
    }).toList();

    return [
      _ExportSection(
        sheetName: ExportTexts.activitySheet,
        subtitle: ExportTexts.activitySubtitle(rows.length),
        headers: ExportTexts.activityHeaders,
        rows: rows,
      ),
    ];
  }

  Future<void> _pickDateRange() async {
    final now = AppClock.now();
    final today = DateTime(now.year, now.month, now.day);

    Future<void> apply(DateTimeRange? range) async {
      Navigator.pop(context);
      setState(() {
        _selectedDateRange = range;
        _hasChosenDateRange = true;
      });
    }

    Future<void> pickCustomRange() async {
      Navigator.pop(context);

      final DateTime? start = await showDatePicker(
        context: context,
        firstDate: DateTime(2020),
        lastDate: now,
        initialDate: now,
        helpText: context.l10n.export_selectStart,
      );
      if (start == null || !mounted) return;

      final DateTime? end = await showDatePicker(
        context: context,
        firstDate: start,
        lastDate: now,
        initialDate: now.isBefore(start) ? start : now,
        helpText: context.l10n.export_selectEnd,
      );
      if (end == null || !mounted) return;

      setState(() {
        _selectedDateRange = DateTimeRange(start: start, end: end);
        _hasChosenDateRange = true;
      });
    }

    // The presets and Custom range, the same in the dialog and the phone's sheet.
    List<Widget> rangeTiles(BuildContext context) {
      Widget presetTile(String label, DateTimeRange? Function() rangeBuilder, {IconData? icon}) {
        return ListTile(
          leading: icon != null ? Icon(icon, color: context.colors.primary, size: AppIconSize.i20) : null,
          title: Text(label),
          hoverColor: context.colors.accent.withValues(alpha: AppAlpha.a10),
          onTap: () => apply(rangeBuilder()),
        );
      }

      return [
        presetTile(context.l10n.export_last7, () => DateTimeRange(
            start: today.subtract(AppRanges.exportLast7DaysBack), end: today)),
        presetTile(context.l10n.export_last30, () => DateTimeRange(
            start: today.subtract(AppRanges.exportLast30DaysBack), end: today)),
        presetTile(context.l10n.payments_thisMonth, () => DateTimeRange(
            start: DateTime(today.year, today.month, 1), end: today)),
        presetTile(context.l10n.export_lastMonth, () {
          final lastMonth = DateTime(today.year, today.month - 1, 1);
          final lastDayOfLastMonth = DateTime(today.year, today.month, 0);
          return DateTimeRange(start: lastMonth, end: lastDayOfLastMonth);
        }),
        presetTile(context.l10n.export_thisYear, () => DateTimeRange(
            start: DateTime(today.year, 1, 1), end: today)),
        presetTile(context.l10n.export_allTime, () => null),
        const Divider(height: 16),
        ListTile(
          leading: Icon(Icons.edit_calendar_outlined, color: context.colors.primary, size: AppIconSize.i20),
          title: Text(context.l10n.export_customRange),
          hoverColor: context.colors.accent.withValues(alpha: AppAlpha.a10),
          onTap: pickCustomRange,
        ),
      ];
    }

    // PH8a: a sheet on a phone (showSheetOrDialog); elsewhere today's dialog.
    if (AppLayout.isPhone(context)) {
      await showSheetOrDialog<void>(
        context,
        title: Text(context.l10n.export_dateRange),
        body: (context, _) => Column(mainAxisSize: MainAxisSize.min, children: rangeTiles(context)),
        actions: (context, _) => [
          TextButton(onPressed: () => Navigator.pop(context), child: Text(context.l10n.common_cancel)),
        ],
      );
      return;
    }

    await showDialog<void>(
      context: context,
      builder: (context) {
        return AlertDialog(
          title: Text(context.l10n.export_dateRange),
          contentPadding: const EdgeInsets.symmetric(vertical: AppSpacing.s12),
          content: SizedBox(
            width: 320,
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: rangeTiles(context),
            ),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(context),
              child: Text(context.l10n.common_cancel, style: TextStyle(color: context.colors.primary)),
            ),
          ],
        );
      },
    );
  }

  @override
  Widget build(BuildContext context) {
    const double cardElevation = 2.0;
    final isSnapshot = _snapshotTypes.contains(_selectedDataType);

    String dateRangeText = isSnapshot
        ? context.l10n.export_notApplicable
        : !_hasChosenDateRange
            ? context.l10n.export_pickRange
            : _selectedDateRange == null
                ? context.l10n.export_allRecords
                : context.l10n.export_rangeLine(DateFormat(DataKeys.isoDay).format(_selectedDateRange!.start), DateFormat(DataKeys.isoDay).format(_selectedDateRange!.end));

    if (!AppLayout.isPhone(context)) return _buildWide(context);

    return Scaffold(
      backgroundColor: context.colors.background,
      appBar: !AppLayout.isPhone(context)
          ? PageHeader(title: context.l10n.export_title)
          : AppBar(
        centerTitle: true,
        title: Text(context.l10n.export_title, style: const TextStyle(fontWeight: AppFontWeight.semibold, fontSize: AppFontSize.f20)),
        backgroundColor: context.colors.brandSurface,
        foregroundColor: context.colors.onBrandSurface,
        elevation: AppElevation.e0,
      ),
      body: Center(
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 700),
          child: ListView(
        padding: const EdgeInsets.all(AppSpacing.s16),
        children: [
          _buildSectionTitle(context.l10n.export_step1),
          const SizedBox(height: AppSpacing.s6),
          Card(
            elevation: cardElevation,
            margin: EdgeInsets.zero,
            child: RadioGroup<String>(
              groupValue: _selectedDataType,
              onChanged: (value) {
                if (value != null) setState(() => _selectedDataType = value);
              },
              child: Column(
                children: [
                  for (int i = 0; i < _dataTypes.length; i++) ...[
                    if (i > 0) Divider(height: 1, color: context.colors.divider, indent: 56),
                    _buildRadioTile(_dataTypes[i]),
                  ],
                ],
              ),
            ),
          ),
          const SizedBox(height: AppSpacing.s20),

          _buildSectionTitle(context.l10n.export_step2),
          const SizedBox(height: AppSpacing.s6),
          Card(
            elevation: cardElevation,
            margin: EdgeInsets.zero,
            child: ListTile(
              leading: Icon(Icons.calendar_today_outlined, color: context.colors.primary),
              title: Text(context.l10n.export_scope, style: const TextStyle(fontWeight: AppFontWeight.medium, fontSize: AppFontSize.f15)),
              subtitle: Text(dateRangeText),
              trailing: isSnapshot
                  ? null
                  : TextButton(
                      onPressed: _pickDateRange,
                      style: ButtonStyle(
                        foregroundColor: WidgetStateProperty.resolveWith<Color>((states) {
                          if (states.contains(WidgetState.hovered)) return context.colors.accent;
                          return context.colors.primary;
                        }),
                      ),
                      child: Text(context.l10n.export_modify, style: const TextStyle(fontWeight: AppFontWeight.bold)),
                    ),
            ),
          ),
          const SizedBox(height: AppSpacing.s20),

          _buildSectionTitle(context.l10n.export_step3),
          const SizedBox(height: AppSpacing.s6),
          Card(
            elevation: cardElevation,
            margin: EdgeInsets.zero,
            child: RadioGroup<String>(
              groupValue: _selectedFormat,
              onChanged: (val) {
                if (val != null) setState(() => _selectedFormat = val);
              },
              child: Column(
                children: [
                  _buildFormatTile(
                    value: 'xlsx',
                    title: context.l10n.export_xlsx,
                    subtitle: context.l10n.export_xlsxHint,
                  ),
                  Divider(height: 1, color: context.colors.divider, indent: 56),
                  _buildFormatTile(
                    value: 'csv',
                    title: context.l10n.export_csv,
                    subtitle: context.l10n.export_csvHint,
                  ),
                ],
              ),
            ),
          ),
          const SizedBox(height: AppSpacing.s32),

          if (!isSnapshot && !_hasChosenDateRange) ...[
            Padding(
              padding: const EdgeInsets.only(bottom: AppSpacing.s8, left: AppSpacing.s4),
              child: Text(
                context.l10n.export_pickRangeFirst,
                style: TextStyle(fontSize: AppFontSize.f12_5, color: context.colors.textSoft),
              ),
            ),
          ],
          SizedBox(
            height: 48,
            child: ElevatedButton(
              onPressed: _isExporting
                  ? null
                  : () {
                      if (!isSnapshot && !_hasChosenDateRange) {
                        AppFeedback.warning(L10n.current.export_pickRangeWarning);
                        return;
                      }
                      _triggerExportPipeline();
                    },
              style: ButtonStyle(
                backgroundColor: WidgetStateProperty.resolveWith<Color>((states) {
                  if (states.contains(WidgetState.hovered)) return context.colors.accent;
                  return context.colors.primary;
                }),
                foregroundColor: WidgetStateProperty.all(context.colors.onPrimary),
                shape: WidgetStateProperty.all(RoundedRectangleBorder(borderRadius: BorderRadius.circular(AppRadius.r12))),
                elevation: WidgetStateProperty.all(1),
              ),
              child: _isExporting
                  ? SizedBox(
                      width: 24, height: 24,
                      child: CircularProgressIndicator(strokeWidth: 2.5, color: context.colors.onPrimary),
                    )
                  : Text(context.l10n.export_generate,
                      style: const TextStyle(fontSize: AppFontSize.f15, fontWeight: AppFontWeight.bold, letterSpacing: 0.5)),
            ),
          ),
        ],
          ),
        ),
      ),
    );
  }

  /// UX6: PC and tablet, the card template: one card with the date range and
  /// the file format, then one card per data set with its Export button at
  /// the right. A button chooses its data set and runs the same export as
  /// Generate & Export did (the same range check first). The phone keeps
  /// its three steps.
  Widget _buildWide(BuildContext context) {
    final rangeText = !_hasChosenDateRange
        ? context.l10n.export_pickRange
        : _selectedDateRange == null
            ? context.l10n.export_allRecords
            : context.l10n.export_rangeLine(DateFormat(DataKeys.isoDay).format(_selectedDateRange!.start),
                DateFormat(DataKeys.isoDay).format(_selectedDateRange!.end));

    void export(String type) {
      setState(() => _selectedDataType = type);
      if (!_snapshotTypes.contains(type) && !_hasChosenDateRange) {
        AppFeedback.warning(L10n.current.export_pickRangeWarning);
        return;
      }
      _triggerExportPipeline();
    }

    return Scaffold(
      backgroundColor: context.colors.background,
      appBar: PageHeader(title: context.l10n.export_title),
      body: PageCardList(
        children: [
          // UX7: two columns from 900 of the content (the options left, the
          // data sets right), stacked below it.
          PageColumns(
            left: [
          PageCard(
            title: context.l10n.export_groupOptions,
            padding: null,
            child: Column(
              children: [
                ListTile(
                  leading: Icon(Icons.calendar_today_outlined, color: context.colors.primary),
                  title: Text(context.l10n.export_scope, style: const TextStyle(fontWeight: AppFontWeight.medium)),
                  subtitle: Text(rangeText),
                  trailing: TextButton(
                    key: const ValueKey('export-modify-range'),
                    onPressed: _pickDateRange,
                    style: TextButton.styleFrom(minimumSize: const Size(0, AppSizes.minTapTarget)),
                    child: Text(context.l10n.export_modify, style: const TextStyle(fontWeight: AppFontWeight.bold)),
                  ),
                ),
                Divider(height: PolishMetrics.hairline, color: context.colors.divider),
                RadioGroup<String>(
                  groupValue: _selectedFormat,
                  onChanged: (val) {
                    if (val != null) setState(() => _selectedFormat = val);
                  },
                  child: Column(
                    children: [
                      _buildFormatTile(value: 'xlsx', title: context.l10n.export_xlsx, subtitle: context.l10n.export_xlsxHint),
                      _buildFormatTile(value: 'csv', title: context.l10n.export_csv, subtitle: context.l10n.export_csvHint),
                    ],
                  ),
                ),
              ],
            ),
          ),
            ],
            right: [
              Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
SectionLabel(
            context.l10n.export_groupDatasets,
            padding: const EdgeInsets.only(top: PolishMetrics.sectionLabelPaddingTop, bottom: PolishMetrics.sectionLabelPaddingBottom),
          ),
for (final (i, type) in _dataTypes.indexed) ...[
            if (i > 0) const SizedBox(height: PolishMetrics.gapInGroup),
            PageCard(
              key: ValueKey('export-card-$type'),
              child: Row(
                children: [
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(_dataTypeLabel(type), style: const TextStyle(fontWeight: AppFontWeight.semibold, fontSize: AppFontSize.f15)),
                        const SizedBox(height: AppSpacing.s2),
                        Text(_dataTypeHint(type), style: TextStyle(fontSize: AppFontSize.f13, color: context.colors.textSecondary)),
                        // A snapshot ignores the date range: said where it applies.
                        if (_snapshotTypes.contains(type))
                          Text(context.l10n.export_notApplicable, style: TextStyle(fontSize: AppFontSize.f12, color: context.colors.textMuted)),
                      ],
                    ),
                  ),
                  const SizedBox(width: AppSpacing.s12),
                  OutlinedButton.icon(
                    key: ValueKey('export-action-$type'),
                    onPressed: _isExporting ? null : () => export(type),
                    icon: _isExporting && _selectedDataType == type
                        ? const SizedBox(width: AppSpacing.s16, height: AppSpacing.s16, child: CircularProgressIndicator(strokeWidth: PolishMetrics.spinnerStroke))
                        : const Icon(Icons.download_outlined, size: AppIconSize.i18),
                    label: Text(context.l10n.common_export),
                    style: OutlinedButton.styleFrom(minimumSize: const Size(0, AppSizes.minTapTarget)),
                  ),
                ],
              ),
            ),
          ],
                ],
              ),
            ],
          ),
        ],
      ),
    );
  }

  // Its RadioGroup (the selected data type) is around the Step 1 card.
  Widget _buildRadioTile(String title) {
    return RadioListTile<String>(
      title: Text(_dataTypeLabel(title), style: const TextStyle(fontWeight: AppFontWeight.medium, fontSize: AppFontSize.f15)),
      subtitle: Text(_dataTypeHint(title), style: const TextStyle(fontSize: AppFontSize.f13)),
      value: title,
      activeColor: context.colors.primary,
      contentPadding: const EdgeInsets.symmetric(horizontal: AppSpacing.s16, vertical: AppSpacing.s4),
    );
  }

  // Its RadioGroup (the selected format) is around the Step 3 card.
  Widget _buildFormatTile({required String value, required String title, required String subtitle}) {
    return RadioListTile<String>(
      title: Text(title, style: const TextStyle(fontWeight: AppFontWeight.medium, fontSize: AppFontSize.f15)),
      subtitle: Text(subtitle, style: const TextStyle(fontSize: AppFontSize.f13)),
      value: value,
      activeColor: context.colors.primary,
      contentPadding: const EdgeInsets.symmetric(horizontal: AppSpacing.s16, vertical: AppSpacing.s4),
    );
  }

  Widget _buildSectionTitle(String title) {
    return Padding(
      padding: const EdgeInsets.only(left: AppSpacing.s4, bottom: AppSpacing.s4),
      child: Text(
        title.toUpperCase(),
        style: TextStyle(
          fontWeight: AppFontWeight.bold,
          // PH8a: 12 on a phone, the smallest text there.
          fontSize: AppLayout.isPhone(context) ? AppFontSize.f12 : AppFontSize.f11,
          color: context.colors.primary.withValues(alpha: AppAlpha.a70),
          letterSpacing: 1.1,
        ),
      ),
    );
  }
}
