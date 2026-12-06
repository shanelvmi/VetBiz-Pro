import 'dart:typed_data';
import 'dart:ui' as ui;
import 'package:flutter/material.dart';
import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/rendering.dart';
import 'package:provider/provider.dart';
import 'package:share_plus/share_plus.dart';
import 'package:printing/printing.dart';

import '../../models/sale.dart';
import '../../providers/facility_provider.dart';
import '../../services/receipt_printer_service.dart';
import '../../theme/app_layout.dart';
import '../../widgets/shell/page_header.dart';
import '../../services/receipt_pdf_service.dart';
import '../settings/printer_settings_screen.dart';
import '../../utils/web_download.dart';
import '../../utils/receipt_printing.dart';
import '../../data/receipt_format.dart';
// The receipt's brand green and amber are fixed colours, not the theme's:
// the preview matches the printed receipt (PdfPalette.brand, .amber).
import '../../theme/app_palette.dart';
import '../../theme/pdf_palette.dart';
import '../../config/money.dart';
import '../../config/app_rules.dart';
import '../../config/payment_methods.dart';
import '../../config/app_date_format.dart';
import '../../config/app_info.dart';
import '../../theme/app_text.dart';
import '../../theme/app_dimens.dart';
import '../../theme/theme_context.dart';
import '../../theme/app_breakpoints.dart';
import '../../ui/feedback/app_feedback.dart';
import '../../utils/receipt_texts.dart';
import '../../utils/facility_display.dart';
import '../../l10n/l10n.dart';
import '../../widgets/printable_theme.dart';
import '../../data/payment_status.dart';
import '../../theme/polish_metrics.dart';
import '../../ui/polish/app_status.dart';

/// Shows the receipt as it will actually look before doing anything with
/// it - a real preview, not a blind print. From here it can be shared or
/// saved as an image (works everywhere, no hardware needed - the native
/// share sheet's own "Save Image"/"Save to Files" option covers saving),
/// or sent to a connected Bluetooth printer.
class ReceiptPreviewScreen extends StatefulWidget {
  final Sale sale;
  const ReceiptPreviewScreen({super.key, required this.sale});

  @override
  State<ReceiptPreviewScreen> createState() => _ReceiptPreviewScreenState();
}

class _ReceiptPreviewScreenState extends State<ReceiptPreviewScreen> {
  final GlobalKey _receiptKey = GlobalKey();

  bool _isSharing = false;
  bool _isPrinting = false;
  String _selectedFormat = ReceiptFormat.defaultFormat.key;
  // UX1c: the format this device chose last is read after the first frame;
  // a choice made before it arrives wins.
  bool _formatChosen = false;

  @override
  void initState() {
    super.initState();
    ReceiptPrinting.loadFormat().then((format) {
      if (mounted && !_formatChosen && format.key != _selectedFormat) setState(() => _selectedFormat = format.key);
    });
    // Pre-cache the logo (if any) as soon as this screen opens, so it's
    // guaranteed to already be loaded into Flutter's image cache by the
    // time the user taps Share - capturing the receipt while a
    // NetworkImage is still loading would produce a blank gap where the
    // logo should be, since the capture is a synchronous snapshot of
    // whatever's rendered at that exact moment.
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      final facilityProvider = Provider.of<FacilityProvider>(context, listen: false);
      final logoUrl = facilityProvider.selectedFacility?['logoUrl'];
      if (logoUrl != null && logoUrl.isNotEmpty) {
        precacheImage(NetworkImage(logoUrl), context);
      }
    });
  }

  Future<Uint8List?> _captureReceiptImage() async {
    final boundary =
        _receiptKey.currentContext?.findRenderObject() as RenderRepaintBoundary?;
    if (boundary == null) return null;

    // Higher pixel ratio than the default so the shared/saved image is
    // sharp and legible, not a blurry screenshot.
    final image = await boundary.toImage(pixelRatio: 3.0);
    final byteData = await image.toByteData(format: ui.ImageByteFormat.png);
    return byteData?.buffer.asUint8List();
  }

  Future<void> _shareOrSave() async {
    if (_selectedFormat == 'a4') {
      await _shareOrPrintA4Pdf();
      return;
    }
    setState(() => _isSharing = true);
    Uint8List? bytes;
    try {
      bytes = await _captureReceiptImage();
      if (bytes == null) throw Exception('Could not capture the receipt image.');

      final xfile = XFile.fromData(
        bytes,
        name: 'receipt_${widget.sale.id}.png',
        mimeType: 'image/png',
      );

      debugPrint('Receipt captured: ${bytes.length} bytes. Opening share sheet...');
      await Share.shareXFiles([xfile], text: ReceiptTexts.shareText);
      debugPrint('Share sheet closed normally.');
    } catch (e, stack) {
      if (!mounted) return;
      // Confirmed via testing: this is desktop browsers' well-known
      // unreliable support for file-sharing through the Web Share API
      // (the API exists, but sharing files specifically often just
      // fails there, unlike on mobile) - not a benign cancellation, and
      // not something worth showing as a scary error when there's a
      // reliable fallback that still gets the file onto the user's
      // device.
      if (kIsWeb && bytes != null) {
        downloadFileWeb(bytes, 'receipt_${widget.sale.id}.png');
        return;
      }
      debugPrint('Share receipt failed: ${e.runtimeType} - $e\n$stack');
      // The raw error used to be shown as selectable text for 10 s; it is
      // now behind Details (owner's rule: no inline raw error text).
      AppFeedback.error(L10n.current.receipt_shareFailed, error: e, stackTrace: stack);
    } finally {
      if (mounted) setState(() => _isSharing = false);
    }
  }

  // UX1c: every platform prints through ReceiptPrinting: Thermal on Android
  // and iOS goes to the Bluetooth printer (_printBluetooth, unchanged); A4,
  // and Thermal on the web and desktop, open the system print dialog with
  // the receipt PDF (A4 or the 80 mm roll). Nothing is awaited before it:
  // the web opens the dialog only close to the tap.
  Future<void> _print() async {
    final sale = widget.sale;
    final facility = Provider.of<FacilityProvider>(context, listen: false).selectedFacility;
    final format = ReceiptFormat.fromKey(_selectedFormat);
    final usesDialog = !ReceiptPrinting.usesBluetooth(format);
    if (usesDialog) setState(() => _isPrinting = true);
    try {
      await ReceiptPrinting.printReceipt(
        format: format,
        documentName: ReceiptTexts.printJobName(ReceiptPdfService.receiptRef(sale.receiptNumber, sale.id)),
        buildPdf: () => ReceiptPdfService.saleBytesFor(sale, facility, roll: format == ReceiptFormat.thermal),
        bluetooth: _printBluetooth,
        failedHint: L10n.current.receipt_printDialogHint,
      );
    } finally {
      if (usesDialog && mounted) setState(() => _isPrinting = false);
    }
  }

  Future<void> _printBluetooth() async {
    setState(() => _isPrinting = true);
    final printerService = ReceiptPrinterService();

    try {
      final connected = await printerService.isConnected;

      if (!connected) {
        if (!mounted) return;
        final goToSettings = await showDialog<bool>(
          context: context,
          builder: (context) => AlertDialog(
            title: Text(context.l10n.common_noPrinterTitle),
            content: Text(context.l10n.common_noPrinterBody),
            actions: [
              TextButton(onPressed: () => Navigator.pop(context, false), child: Text(context.l10n.common_cancel)),
              ElevatedButton(
                onPressed: () => Navigator.pop(context, true),
                child: Text(context.l10n.common_goToPrinterSettings),
              ),
            ],
          ),
        );
        if (goToSettings == true && mounted) {
          Navigator.push(
            context,
            MaterialPageRoute(builder: (_) => const PrinterSettingsScreen()),
          );
        }
        return;
      }

      final success = await printerService.printSaleReceipt(widget.sale);
      if (success) {
        AppFeedback.success(L10n.current.common_receiptSentToPrinter);
      } else {
        AppFeedback.error(L10n.current.common_printFailed, detail: L10n.current.common_printFailedDetail);
      }
    } catch (e, st) {
      AppFeedback.error(L10n.current.common_printFailed, error: e, stackTrace: st);
    } finally {
      if (mounted) setState(() => _isPrinting = false);
    }
  }

  // Generates the A4 PDF and opens the OS's native print/share preview -
  // used by _shareOrSave, since Printing.layoutPdf's own preview already
  // offers both actions, unlike the thermal path where print and share are
  // genuinely different mechanisms (Bluetooth vs a captured image). Print
  // goes through ReceiptPrinting since UX1c.
  Future<void> _shareOrPrintA4Pdf() async {
    setState(() {
      _isSharing = true;
      _isPrinting = true;
    });
    try {
      final facility = Provider.of<FacilityProvider>(context, listen: false).selectedFacility;
      await ReceiptPdfService.printOrDownloadSale(
        widget.sale,
        facilityName: FacilityDisplay.name(facility?['name'], fallback: 'Facility'),
        facilityPhone: facility?['phone'],
        facilityEmail: facility?['email'],
        facilityAddress: facility?['address'],
        facilityTagline: facility?['tagline'],
        facilityTin: facility?['tin'],
      );
    } catch (e, st) {
      AppFeedback.error(L10n.current.receipt_pdfFailed, error: e, stackTrace: st);
    } finally {
      if (mounted) {
        setState(() {
          _isSharing = false;
          _isPrinting = false;
        });
      }
    }
  }

  // statusText is the receipt's own English wording (ReceiptTexts); the
  // side panel is on-screen text, so it shows the translated label.
  String _statusLabel(String statusText) => switch (statusText) {
        ReceiptTexts.partiallyPaid => context.l10n.receipt_statusPartiallyPaid,
        ReceiptTexts.balanceDue => context.l10n.receipt_statusBalanceDue,
        ReceiptTexts.paidInFull => context.l10n.receipt_statusPaidInFull,
        _ => statusText,
      };

  @override
  Widget build(BuildContext context) {
    final sale = widget.sale;
    final balance = sale.totalAmount - sale.totalPaid;
    final facilityProvider = Provider.of<FacilityProvider>(context, listen: false);
    final facility = facilityProvider.selectedFacility;
    final facilityName = FacilityDisplay.name(facility?['name'], fallback: 'Facility');
    final logoUrl = facility?['logoUrl'];
    final facilityPhone = facility?['phone'];
    final facilityEmail = facility?['email'];
    final facilityAddress = facility?['address'];
    final facilityTagline = facility?['tagline'];
    final facilityTin = facility?['tin'];
    final statusText = balance > 0
        ? (sale.totalPaid > 0 ? ReceiptTexts.partiallyPaid : ReceiptTexts.balanceDue)
        : ReceiptTexts.paidInFull;

    return Scaffold(
      backgroundColor: context.colors.surfaceMuted,
      // UX1b: PC and tablet: the shared page header (title left, the back
      // arrow: pushed above Sales/Services); the phone keeps its bar.
      appBar: !AppLayout.isPhone(context)
          ? PageHeader(title: context.l10n.receipt_previewTitle)
          : AppBar(
              title: Text(context.l10n.receipt_previewTitle),
              centerTitle: true,
              backgroundColor: context.colors.brandSurface,
              foregroundColor: context.colors.onBrandSurface,
            ),
      body: LayoutBuilder(
        builder: (context, constraints) {
          final isWide = constraints.maxWidth >= AppBreakpoints.medium;
          final thermalReceipt = Center(
            child: SingleChildScrollView(
              padding: const EdgeInsets.all(AppSpacing.s24),
              // Scaled down to fit a phone (PH2b S7): the 400 px receipt and
              // its padding are wider than 360. Outside the RepaintBoundary,
              // so a shared or printed image is still captured at 400 px.
              child: FittedBox(
                fit: BoxFit.scaleDown,
                child: RepaintBoundary(
                  key: _receiptKey,
                  child: PrintableTheme(
                    builder: (context) => _buildReceiptCard(
                      context: context,
                      sale: sale,
                      balance: balance,
                      facilityName: facilityName,
                      logoUrl: logoUrl,
                      facilityPhone: facilityPhone,
                      facilityEmail: facilityEmail,
                      facilityAddress: facilityAddress,
                      facilityTagline: facilityTagline,
                      facilityTin: facilityTin,
                      statusText: statusText,
                    ),
                  ),
                ),
              ),
            ),
          );

          // A4 shows a real in-app PDF preview (what you'll actually get)
          // before any print/share action, matching how the thermal
          // receipt is already previewed on screen before those same
          // buttons do anything - built-in actions on PdfPreview itself
          // are turned off, so the existing Share/Print buttons stay the
          // one consistent way to trigger them, for both formats.
          final receipt = _selectedFormat == 'a4'
              ? Padding(
                  padding: const EdgeInsets.all(AppSpacing.s24),
                  child: PrintableTheme(
                    builder: (_) => PdfPreview(
                      build: (format) => ReceiptPdfService.saleBytesFor(sale, facility),
                      allowPrinting: false,
                      allowSharing: false,
                      canChangePageFormat: false,
                      canChangeOrientation: false,
                      canDebug: false,
                      useActions: false,
                    ),
                  ),
                )
              : thermalReceipt;

          if (!isWide) {
            // Narrow screens: just the receipt, full width, with the
            // action buttons pinned below - the format sidebar and
            // details panel are desktop-only conveniences, not
            // essential to actually viewing or sharing the receipt.
            return Column(
              children: [
                Expanded(child: receipt),
                _buildActionBar(),
              ],
            );
          }

          return Row(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              _buildFormatSidebar(),
              Expanded(
                child: Column(
                  children: [
                    Expanded(child: receipt),
                  ],
                ),
              ),
              _buildDetailsSidebar(
                sale: sale,
                balance: balance,
                facilityName: facilityName,
                statusText: statusText,
              ),
            ],
          );
        },
      ),
    );
  }

  // The left-hand format picker - only "Receipt (Thermal)" actually
  // changes the receipt's rendering today (a wider "A4 Format" layout
  // isn't built yet, so it's shown but inert rather than silently
  // pretending to do something it doesn't).
  Widget _buildFormatSidebar() {
    Widget miniLine(double widthFraction, {bool dark = false}) {
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: AppSpacing.s2),
        child: FractionallySizedBox(
          widthFactor: widthFraction,
          alignment: Alignment.centerLeft,
          child: Container(height: 2.5, color: dark ? context.colors.textHint : context.colors.border),
        ),
      );
    }

    Widget miniReceiptPreview({required bool selected, required bool isThermal}) {
      return Container(
        width: isThermal ? 68 : 98,
        height: 100,
        padding: const EdgeInsets.symmetric(horizontal: AppSpacing.s8, vertical: AppSpacing.s8),
        decoration: BoxDecoration(
          color: context.colors.surface,
          border: Border.all(color: context.colors.textHint.withValues(alpha: AppAlpha.a20)),
        ),
        child: Column(
          mainAxisAlignment: MainAxisAlignment.start,
          children: [
            Icon(Icons.storefront_outlined, size: AppIconSize.i12, color: selected ? context.colors.primary : context.colors.textDisabled),
            const SizedBox(height: AppSpacing.s4),
            miniLine(0.8, dark: true),
            const SizedBox(height: AppSpacing.s4),
            miniLine(1.0),
            miniLine(0.6),
            miniLine(0.9),
            const SizedBox(height: AppSpacing.s4),
            miniLine(1.0),
            miniLine(1.0),
            miniLine(0.7),
            const SizedBox(height: AppSpacing.s4),
            miniLine(0.8, dark: true),
          ],
        ),
      );
    }

    Widget thumbnail({required String formatKey, required bool isThermal, required String label}) {
      final selected = _selectedFormat == formatKey;
      return Padding(
        padding: const EdgeInsets.only(bottom: AppSpacing.s16),
        child: InkWell(
          onTap: () {
            setState(() {
              _selectedFormat = formatKey;
              _formatChosen = true;
            });
            ReceiptPrinting.saveFormat(ReceiptFormat.fromKey(formatKey));
          },
          borderRadius: BorderRadius.circular(AppRadius.r8),
          child: Column(
            children: [
              Container(
                width: 98,
                height: 115,
                decoration: BoxDecoration(
                  color: context.colors.surfaceMuted,
                  borderRadius: BorderRadius.circular(AppRadius.r8),
                  border: Border.all(color: selected ? context.colors.primary : context.colors.textHint.withValues(alpha: AppAlpha.a30), width: selected ? 2 : 1),
                ),
                alignment: Alignment.center,
                child: ClipRRect(
                  borderRadius: BorderRadius.circular(AppRadius.r4),
                  child: miniReceiptPreview(selected: selected, isThermal: isThermal),
                ),
              ),
              const SizedBox(height: AppSpacing.s6),
              Text(label, style: TextStyle(fontSize: AppFontSize.f11_5, color: selected ? context.colors.primary : context.colors.textMuted, fontWeight: selected ? AppFontWeight.semibold : AppFontWeight.regular)),
            ],
          ),
        ),
      );
    }

    return Container(
      width: 148,
      padding: const EdgeInsets.symmetric(vertical: AppSpacing.s20, horizontal: AppSpacing.s20),
      child: Column(
        children: [
          thumbnail(formatKey: 'thermal', isThermal: true, label: context.l10n.receipt_formatThermal),
          thumbnail(formatKey: 'a4', isThermal: false, label: context.l10n.receipt_formatA4),
        ],
      ),
    );
  }

  Widget _buildReceiptCard({
    required BuildContext context,
    required Sale sale,
    required double balance,
    required String facilityName,
    required String? logoUrl,
    required String? facilityPhone,
    required String? facilityEmail,
    required String? facilityAddress,
    required String? facilityTagline,
    required String? facilityTin,
    required String statusText,
  }) {
    final statusColor = balance > 0 ? context.colors.danger : context.colors.success;

    Widget divider() => Padding(
          padding: const EdgeInsets.symmetric(vertical: AppSpacing.s12),
          child: Divider(height: 1, color: context.colors.textHint.withValues(alpha: AppAlpha.a30)),
        );

    Widget contactRow(IconData icon, String text) {
      return Padding(
        padding: const EdgeInsets.only(top: AppSpacing.s3),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(icon, size: AppIconSize.i12, color: context.colors.textMuted),
            const SizedBox(width: AppSpacing.s4),
            Text(text, style: TextStyle(fontSize: AppFontSize.f11_5, color: context.colors.textSoft)),
          ],
        ),
      );
    }

    Widget infoLine(String label1, String value1, {String? label2, String? value2}) {
      return Padding(
        padding: const EdgeInsets.only(bottom: AppSpacing.s3),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Expanded(
              flex: 3,
              child: RichText(
                text: TextSpan(
                  style: TextStyle(fontSize: AppFontSize.f12, color: context.colors.textPrimary),
                  children: [
                    TextSpan(text: '$label1: ', style: const TextStyle(fontWeight: AppFontWeight.semibold)),
                    TextSpan(text: value1),
                  ],
                ),
              ),
            ),
            if (label2 != null && value2 != null)
              Expanded(
                flex: 2,
                child: Text('$label2: $value2', textAlign: TextAlign.right, style: TextStyle(fontSize: AppFontSize.f12, color: context.colors.textPrimary)),
              ),
          ],
        ),
      );
    }

    Widget itemsTableHeader() {
      return Container(
        padding: const EdgeInsets.symmetric(horizontal: AppSpacing.s10, vertical: AppSpacing.s8),
        decoration: BoxDecoration(color: context.colors.primary, borderRadius: BorderRadius.circular(AppRadius.r4)),
        child: Row(
          children: [
            Expanded(flex: 4, child: Text(ReceiptTexts.colItemService, style: TextStyle(color: context.colors.onPrimary, fontSize: AppFontSize.f11_5, fontWeight: AppFontWeight.semibold))),
            Expanded(flex: 1, child: Text(ReceiptTexts.colQty, style: TextStyle(color: context.colors.onPrimary, fontSize: AppFontSize.f11_5, fontWeight: AppFontWeight.semibold))),
            Expanded(flex: 2, child: Text(ReceiptTexts.colUnitPrice, textAlign: TextAlign.right, style: TextStyle(color: context.colors.onPrimary, fontSize: AppFontSize.f11_5, fontWeight: AppFontWeight.semibold))),
            Expanded(flex: 2, child: Text(ReceiptTexts.colAmount, textAlign: TextAlign.right, style: TextStyle(color: context.colors.onPrimary, fontSize: AppFontSize.f11_5, fontWeight: AppFontWeight.semibold))),
          ],
        ),
      );
    }

    Widget itemRow(SaleItem item) {
      final lineTotal = item.quantity * item.unitPrice - item.discount;
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: AppSpacing.s8),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Expanded(
              flex: 4,
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(item.name, style: const TextStyle(fontSize: AppFontSize.f12_5, fontWeight: AppFontWeight.semibold)),
                  if (item.category.isNotEmpty)
                    Text(item.category, style: TextStyle(fontSize: AppFontSize.f10_5, color: context.colors.textMuted)),
                ],
              ),
            ),
            Expanded(flex: 1, child: Text('${item.quantity}', style: const TextStyle(fontSize: AppFontSize.f12_5))),
            Expanded(flex: 2, child: Text(Money.unitPricePlain(item.unitPrice), textAlign: TextAlign.right, style: const TextStyle(fontSize: AppFontSize.f12_5))),
            Expanded(flex: 2, child: Text(Money.plain(lineTotal), textAlign: TextAlign.right, style: const TextStyle(fontSize: AppFontSize.f12_5, fontWeight: AppFontWeight.semibold))),
          ],
        ),
      );
    }

    Widget totalsRow(String label, String value, {bool bold = false, Color? color}) {
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: AppSpacing.s2),
        child: Row(
          mainAxisAlignment: MainAxisAlignment.spaceBetween,
          children: [
            Text(label, style: TextStyle(fontSize: AppFontSize.f12_5, fontWeight: bold ? AppFontWeight.bold : AppFontWeight.regular, color: color)),
            Text(value, style: TextStyle(fontSize: AppFontSize.f12_5, fontWeight: bold ? AppFontWeight.bold : AppFontWeight.regular, color: color)),
          ],
        ),
      );
    }

    return ClipPath(
      clipper: _TornEdgeClipper(),
      child: Container(
        width: 400,
        color: context.colors.surface,
        padding: const EdgeInsets.fromLTRB(AppSpacing.s24, AppSpacing.s28, AppSpacing.s24, AppSpacing.s28),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          mainAxisSize: MainAxisSize.min,
          children: [
            // ---- Header ----
            Center(
              child: Column(
                children: [
                  if (logoUrl != null && logoUrl.isNotEmpty) ...[
                    SizedBox(
                      width: 44,
                      height: 44,
                      child: Image.network(
                        logoUrl,
                        fit: BoxFit.contain,
                        errorBuilder: (context, error, stackTrace) => const SizedBox.shrink(),
                      ),
                    ),
                    const SizedBox(height: AppSpacing.s6),
                  ],
                  RichText(
                    text: const TextSpan(
                      style: TextStyle(fontSize: AppFontSize.f16, fontWeight: AppFontWeight.bold),
                      children: [
                        TextSpan(text: ReceiptTexts.brandFirst, style: TextStyle(color: AppPalette.primary)),
                        TextSpan(text: ReceiptTexts.brandSecond, style: TextStyle(color: ReceiptPalette.amber)),
                      ],
                    ),
                  ),
                  const SizedBox(height: AppSpacing.s8),
                  Text(
                    facilityName,
                    style: const TextStyle(fontSize: AppFontSize.f19, fontWeight: AppFontWeight.bold, color: AppPalette.primary),
                    textAlign: TextAlign.center,
                  ),
                  if (facilityTagline != null && facilityTagline.isNotEmpty)
                    Padding(
                      padding: const EdgeInsets.only(top: AppSpacing.s2),
                      child: Text(facilityTagline, style: TextStyle(fontSize: AppFontSize.f11_5, color: context.colors.textMuted), textAlign: TextAlign.center),
                    ),
                  if (facilityPhone != null && facilityPhone.isNotEmpty) contactRow(Icons.phone, facilityPhone),
                  if (facilityEmail != null && facilityEmail.isNotEmpty) contactRow(Icons.email_outlined, facilityEmail),
                  if (facilityAddress != null && facilityAddress.isNotEmpty) contactRow(Icons.location_on_outlined, facilityAddress),
                  if (facilityTin != null && facilityTin.isNotEmpty) contactRow(Icons.badge_outlined, ReceiptTexts.tin(facilityTin)),
                ],
              ),
            ),
            divider(),
            // ---- Receipt meta ----
            infoLine(ReceiptTexts.receiptNo, sale.receiptNumber?.toString() ?? sale.id.substring(0, sale.id.length < AppRules.fallbackReceiptIdLength ? sale.id.length : AppRules.fallbackReceiptIdLength),
                label2: ReceiptTexts.date, value2: AppDateFormat.dateTime24.format(sale.timestamp)),
            infoLine(ReceiptTexts.customer, sale.clientName ?? ReceiptTexts.walkIn),
            infoLine(ReceiptTexts.paymentMethod, PaymentMethod.shownKey(sale.paymentMethod ?? PaymentMethod.onCredit)),
            const SizedBox(height: AppSpacing.s10),
            // ---- Items table ----
            itemsTableHeader(),
            for (final item in sale.items) itemRow(item),
            divider(),
            // ---- Totals ----
            totalsRow(ReceiptTexts.subtotal, Money.plain(sale.totalAmount + sale.items.fold(0.0, (sum, i) => sum + i.discount))),
            totalsRow(ReceiptTexts.discount, Money.plain(sale.items.fold(0.0, (sum, i) => sum + i.discount))),
            const SizedBox(height: AppSpacing.s8),
            Container(
              padding: const EdgeInsets.symmetric(horizontal: AppSpacing.s10, vertical: AppSpacing.s8),
              color: context.colors.primary.withValues(alpha: AppAlpha.a10),
              child: totalsRow(ReceiptTexts.total, Money.format(sale.totalAmount), bold: true),
            ),
            const SizedBox(height: AppSpacing.s8),
            totalsRow(ReceiptTexts.paid, Money.plain(sale.totalPaid)),
            totalsRow(ReceiptTexts.balance, Money.plain(balance), bold: balance > 0, color: balance > 0 ? context.colors.danger : null),
            const SizedBox(height: AppSpacing.s10),
            Row(
              children: [
                Icon(Icons.credit_card, size: AppIconSize.i16, color: context.colors.textSoft),
                const SizedBox(width: AppSpacing.s6),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(ReceiptTexts.paymentMethod, style: TextStyle(fontSize: AppFontSize.f10_5, color: context.colors.textMuted)),
                      Text(PaymentMethod.shownKey(sale.paymentMethod ?? PaymentMethod.onCredit), style: const TextStyle(fontSize: AppFontSize.f12_5, fontWeight: AppFontWeight.semibold)),
                    ],
                  ),
                ),
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: AppSpacing.s8, vertical: AppSpacing.s3),
                  decoration: BoxDecoration(color: statusColor.withValues(alpha: AppAlpha.a10), borderRadius: BorderRadius.circular(AppRadius.r20)),
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Icon(Icons.check_circle, size: AppIconSize.i12, color: statusColor),
                      const SizedBox(width: AppSpacing.s4),
                      Text(_statusLabel(statusText), style: TextStyle(fontSize: AppFontSize.f10_5, fontWeight: AppFontWeight.semibold, color: statusColor)),
                    ],
                  ),
                ),
              ],
            ),
            const SizedBox(height: AppSpacing.s22),
            Center(
              child: Text(ReceiptTexts.thankYou,
                  style: TextStyle(fontSize: AppFontSize.f13, fontStyle: FontStyle.italic, color: context.colors.textSoft)),
            ),
            const SizedBox(height: AppSpacing.s10),
            Center(
              child: RichText(
                text: const TextSpan(
                  style: TextStyle(fontSize: AppFontSize.f13, fontWeight: AppFontWeight.bold),
                  children: [
                    TextSpan(text: ReceiptTexts.brandFirst, style: TextStyle(color: AppPalette.primary)),
                    TextSpan(text: ReceiptTexts.brandSecond, style: TextStyle(color: ReceiptPalette.amber)),
                  ],
                ),
              ),
            ),
            const SizedBox(height: AppSpacing.s2),
            Center(
              child: Text(ReceiptTexts.poweredBy(AppInfo.name), style: TextStyle(fontSize: AppFontSize.f9, color: context.colors.textHint)),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildActionBar() {
    return Container(
      padding: const EdgeInsets.all(AppSpacing.s16),
      color: context.colors.surface,
      child: Center(
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 480),
          child: Row(
            children: [
              Expanded(
                child: OutlinedButton.icon(
                  onPressed: _isSharing ? null : _shareOrSave,
                  icon: _isSharing
                      ? const SizedBox(width: AppSpacing.s16, height: 16, child: CircularProgressIndicator(strokeWidth: 2))
                      : const Icon(Icons.share),
                  label: Text(context.l10n.receipt_shareSave),
                  style: OutlinedButton.styleFrom(foregroundColor: context.colors.primary),
                ),
              ),
              const SizedBox(width: AppSpacing.s12),
              Expanded(
                child: ElevatedButton.icon(
                  onPressed: _isPrinting ? null : _print,
                  icon: _isPrinting
                      ? SizedBox(width: AppSpacing.s16, height: 16, child: CircularProgressIndicator(strokeWidth: 2, color: context.colors.onPrimary))
                      : const Icon(Icons.print),
                  label: Text(context.l10n.common_print),
                  style: ElevatedButton.styleFrom(backgroundColor: context.colors.primary, foregroundColor: context.colors.onPrimary),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  // The right-hand "Receipt Details" panel, matching the mockup: an
  // icon-labeled summary above, then Quick Actions (Share/Print) below,
  // reusing the exact same _shareOrSave/_print logic the bottom action
  // bar (narrow-screen fallback) also uses.
  Widget _buildDetailsSidebar({
    required Sale sale,
    required double balance,
    required String facilityName,
    required String statusText,
  }) {
    Widget field(IconData icon, String label, String value) {
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: AppSpacing.s8),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Icon(icon, size: AppIconSize.i18, color: context.colors.primary),
            const SizedBox(width: AppSpacing.s10),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(label, style: TextStyle(fontSize: AppFontSize.f11_5, color: context.colors.textMuted)),
                  const SizedBox(height: AppSpacing.s2),
                  Text(value, style: const TextStyle(fontSize: AppFontSize.f13_5, fontWeight: AppFontWeight.semibold), maxLines: 2, overflow: TextOverflow.ellipsis),
                ],
              ),
            ),
          ],
        ),
      );
    }

    return Container(
      width: 340,
      margin: const EdgeInsets.fromLTRB(0, AppSpacing.s20, AppSpacing.s20, AppSpacing.s20),
      padding: const EdgeInsets.all(AppSpacing.s18),
      decoration: BoxDecoration(
        color: context.colors.surface,
        borderRadius: BorderRadius.circular(AppRadius.r14),
        // POL4 (owner rule 4): the details panel beside the receipt is a flat
        // card with a hairline (its shadow was allowlisted as the receipt
        // paper's, but the paper has none). The receipt itself is unchanged.
        border: Border.all(color: context.colors.border, width: PolishMetrics.hairline),
      ),
      child: SingleChildScrollView(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                // POL4: no tinted tile behind the icon (decorative).
                Icon(Icons.receipt_long_outlined, size: AppIconSize.i18, color: context.colors.textSecondary),
                const SizedBox(width: AppSpacing.s8),
                Expanded(child: Text(context.l10n.receipt_details, style: const TextStyle(fontSize: AppFontSize.f16, fontWeight: AppFontWeight.bold))),
                // POL4 (owner rule 3): the dot and the word; a part payment is
                // warning, as in the lists (it was drawn red here).
                StatusDot(
                  status: paymentAppStatus(PaymentStatus.of(sale.totalPaid, sale.totalAmount)),
                  label: _statusLabel(statusText),
                ),
              ],
            ),
            const SizedBox(height: AppSpacing.s8),
            const Divider(height: 20),
            if (sale.receiptNumber != null) field(Icons.tag, context.l10n.receipt_number, '${sale.receiptNumber}'),
            field(
              Icons.storefront_outlined,
              context.l10n.common_facility,
              facilityName,
            ),
            field(Icons.person_outline, context.l10n.receipt_customer, sale.clientName ?? context.l10n.common_walkIn),
            field(Icons.calendar_today_outlined, context.l10n.payments_colDateTime, AppDateFormat.dateTime24.format(sale.timestamp)),
            field(Icons.payment_outlined, context.l10n.payments_method,
                context.l10n.paymentMethodLabel(sale.paymentMethod ?? PaymentMethod.onCredit)),
            const Divider(height: 28),
            Row(
              children: [
                Icon(Icons.bolt, size: AppIconSize.i16, color: context.colors.primary),
                const SizedBox(width: AppSpacing.s6),
                // #26 (UX2): the heading wraps in a narrow panel (Kiswahili at 1.3).
                Flexible(child: Text(context.l10n.receipt_quickActions, style: const TextStyle(fontSize: AppFontSize.f13_5, fontWeight: AppFontWeight.bold))),
              ],
            ),
            const SizedBox(height: AppSpacing.s12),
            Row(
              children: [
                Expanded(
                  child: OutlinedButton.icon(
                    onPressed: _isSharing ? null : _shareOrSave,
                    icon: _isSharing
                        ? const SizedBox(width: AppSpacing.s14, height: 14, child: CircularProgressIndicator(strokeWidth: 2))
                        : const Icon(Icons.share_outlined, size: AppIconSize.i16),
                    label: Text(context.l10n.common_share, style: const TextStyle(fontSize: AppFontSize.f12_5)),
                    style: OutlinedButton.styleFrom(
                      foregroundColor: context.colors.primary,
                      backgroundColor: context.colors.primary.withValues(alpha: AppAlpha.a10),
                      side: BorderSide.none,
                      padding: const EdgeInsets.symmetric(vertical: AppSpacing.s10),
                    ),
                  ),
                ),
                const SizedBox(width: AppSpacing.s8),
                Expanded(
                  child: ElevatedButton.icon(
                    onPressed: _isPrinting ? null : _print,
                    icon: _isPrinting
                        ? SizedBox(width: AppSpacing.s14, height: 14, child: CircularProgressIndicator(strokeWidth: 2, color: context.colors.onPrimary))
                        : const Icon(Icons.print_outlined, size: AppIconSize.i16),
                    label: Text(context.l10n.common_printReceipt, style: const TextStyle(fontSize: AppFontSize.f12_5)),
                    style: ElevatedButton.styleFrom(
                      backgroundColor: context.colors.primary,
                      foregroundColor: context.colors.onPrimary,
                      padding: const EdgeInsets.symmetric(vertical: AppSpacing.s10),
                    ),
                  ),
                ),
              ],
            ),
            const SizedBox(height: AppSpacing.s16),
            Container(
              padding: const EdgeInsets.all(AppSpacing.s12),
              decoration: BoxDecoration(color: context.colors.surfaceMuted, borderRadius: BorderRadius.circular(AppRadius.r10)),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Icon(Icons.info_outline, size: AppIconSize.i16, color: context.colors.infoNote),
                  const SizedBox(width: AppSpacing.s8),
                  Expanded(
                    child: Text(
                      context.l10n.receipt_infoNote,
                      style: TextStyle(fontSize: AppFontSize.f11, color: context.colors.infoNoteText, height: 1.4),
                    ),
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

// Draws a zigzag ("torn paper") edge along the top and bottom of the
// receipt, matching how a real thermal-printer receipt tears off -
// purely decorative, doesn't affect hit-testing or the receipt's
// actual content area.
class _TornEdgeClipper extends CustomClipper<Path> {
  static const double toothWidth = 12;
  static const double toothDepth = 6;

  @override
  Path getClip(Size size) {
    final path = Path();
    path.moveTo(0, toothDepth);
    var x = 0.0;
    var goingDown = false;
    while (x < size.width) {
      final nextX = (x + toothWidth).clamp(0, size.width).toDouble();
      path.lineTo(nextX, goingDown ? toothDepth * 2 : 0);
      goingDown = !goingDown;
      x = nextX;
    }
    path.lineTo(size.width, size.height - toothDepth);
    x = size.width;
    goingDown = false;
    while (x > 0) {
      final nextX = (x - toothWidth).clamp(0, size.width).toDouble();
      path.lineTo(nextX, size.height - (goingDown ? toothDepth * 2 : 0));
      goingDown = !goingDown;
      x = nextX;
    }
    path.close();
    return path;
  }

  @override
  bool shouldReclip(covariant CustomClipper<Path> oldClipper) => false;
}
