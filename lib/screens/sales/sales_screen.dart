import 'dart:async';
import 'package:flutter/material.dart';
import 'package:cloud_firestore/cloud_firestore.dart' show FirebaseFirestore;
import 'package:intl/intl.dart';
import 'package:provider/provider.dart';
import '../../models/sale.dart';
import '../../providers/sale_provider.dart';
import '../../providers/facility_provider.dart';
import '../../providers/user_role_provider.dart';
import '../../providers/client_provider.dart';
import '../../models/client.dart';
import '../../services/sales_summary_service.dart';
import '../../services/cursor_paginated_list_controller.dart';
import '../../widgets/firestore_error_view.dart';
import '../../widgets/details_layout.dart';
import '../../widgets/list_page_bar.dart';
import '../../widgets/shell/page_header.dart';
import '../../widgets/toolbar_layout.dart';
import 'add_sale_screen.dart';
import 'receipt_preview_screen.dart';
import 'sales_archive_screen.dart';
import '../../utils/subscription_guard.dart';
import '../../config/money.dart';
import '../../config/app_timeouts.dart';
import '../../config/app_ranges.dart';
import '../../config/app_date_format.dart';
import '../../theme/app_text.dart';
import '../../theme/app_dimens.dart';
import '../../theme/theme_context.dart';
import '../../theme/app_breakpoints.dart';
import '../../theme/app_layout.dart';
import '../../widgets/phone_list/phone_filter_sheet.dart';
import '../../widgets/phone_list/phone_list_scaffold.dart';
import '../../widgets/phone_list/phone_quick_chips.dart';
import '../../widgets/phone_list/phone_summary_sheet.dart';
import '../../widgets/phone_list/record_tile.dart';
import '../../theme/polish_metrics.dart';
import '../../ui/polish/app_status.dart';
import '../../ui/polish/flat_stat_card.dart';
import '../../ui/feedback/app_feedback.dart';
import '../../ui/feedback/restore_feedback.dart';
import '../../l10n/l10n.dart';
import '../../data/payment_status.dart';
import '../../utils/app_clock.dart';

class SalesScreen extends StatefulWidget {
  /// Null: the app's own Firestore. Tests pass an in-memory one (PH3).
  final FirebaseFirestore? firestore;

  const SalesScreen({super.key, this.firestore});

  @override
  State<SalesScreen> createState() => _SalesScreenState();
}

class _SalesScreenState extends State<SalesScreen> {


  String _searchQuery = '';
  String _filterStatus = 'All';
  String _dateFilter = 'Last 30 days';
  String _sellerFilter = 'All';
  final TextEditingController _searchController = TextEditingController();

  // Which sale is shown in the details panel (null = panel hidden,
  // table takes full width). Pagination state (page size, current
  // page) now lives entirely in salesListController below, not here.
  Sale? _selectedSale;

  // Summary card totals - deliberately NOT derived from whatever sales
  // happen to be loaded in the paginated list below. Those only ever
  // reflect "however far the user has scrolled/paged", which isn't a
  // meaningful number to headline. This instead reads the precomputed
  // daily summaries for a fixed, statable period (Last 30 Days), so the
  // figure means something concrete regardless of pagination or archiving.
  late final SalesSummaryService _summaryService = SalesSummaryService(firestore: widget.firestore);
  String? _facilityId;
  Map<String, double>? _rangeSummary;
  bool _isSummaryLoading = false;

  // Auto-refreshes the summary shortly after a new sale appears in the
  // live list below, instead of leaving it to go stale until the user
  // manually hits Refresh or navigates away and back.
  SaleProvider? _saleProvider;
  int _lastKnownSaleCount = 0;
  Timer? _pendingSummaryRefresh;
  // Periodically checks (never a live listener) whether new sales have
  // landed since the current browsing session's snapshot moment, to
  // drive the "N new sales available - Refresh" banner.
  Timer? _newRecordsCheckTimer;
  Timer? _searchDebounce;

  @override
  void initState() {
    super.initState();
    final facilityId =
        Provider.of<FacilityProvider>(context, listen: false).selectedFacilityId;
    if (facilityId != null && facilityId.isNotEmpty) {
      _facilityId = facilityId;
      _saleProvider = Provider.of<SaleProvider>(context, listen: false);
      _saleProvider!.init(facilityId);
      _lastKnownSaleCount = _saleProvider!.sales.length;
      _saleProvider!.addListener(_onSalesChanged);
      _loadRangeSummary();
      _openSalesListSession();
      _newRecordsCheckTimer = Timer.periodic(
        AppTimeouts.newRecordsPoll,
        (_) => _saleProvider?.salesListController.checkForNewRecords(),
      );
    }
  }

  /// Records the toolbar's current filters onto SaleProvider, then
  /// (re)opens the browsing session for them - a no-op if the
  /// signature hasn't actually changed and a session's already open,
  /// same as any other call site of this.
  void _openSalesListSession({bool forceRefresh = false}) {
    final provider = _saleProvider;
    if (provider == null) return;
    final signature = provider.updateSalesListFilters(
      searchTerm: _searchQuery,
      statusFilter: _filterStatus,
      sellerFilter: _sellerFilter,
      dateFilter: _dateFilter,
    );
    provider.salesListController.openSession(signature, forceRefresh: forceRefresh);
  }

  void _onSalesChanged() {
    if (!mounted || _saleProvider == null) return;
    final currentCount = _saleProvider!.sales.length;
    if (currentCount == _lastKnownSaleCount) return;
    _lastKnownSaleCount = currentCount;

    // The summary card reads a precomputed daily aggregate, written by
    // a Cloud Function shortly after each sale write - not the instant
    // the sale document itself is created. _loadRangeSummary itself now
    // retries until that aggregate actually reflects this change (or
    // gives up after a few attempts), rather than a single, fixed-delay
    // guess that silently stayed stale whenever the function ran a
    // little slower than expected.
    _pendingSummaryRefresh?.cancel();
    _pendingSummaryRefresh = Timer(AppTimeouts.salesSummaryRefresh, () {
      if (mounted) _loadRangeSummary();
    });
  }

  Future<void> _loadRangeSummary() async {
    final facilityId = _facilityId;
    if (facilityId == null) return;

    setState(() => _isSummaryLoading = true);

    final now = AppClock.now();
    final start = now.subtract(AppRanges.defaultListRange);
    final previousCollected = _rangeSummary?['totalCollected'];

    // Retries a few times, spaced further apart each time, until the
    // fetched total actually differs from what it was before this
    // change - the Cloud Function's own latency is unpredictable (cold
    // starts especially), so a single fixed-delay attempt either fires
    // too early and silently keeps showing a stale total, or has to
    // guess a delay long enough to cover the worst case every time.
    // Retrying instead adapts to however long this specific write
    // actually takes, and gives up cleanly after a few tries rather
    // than retrying forever.
    const retryDelays = AppTimeouts.salesSummaryRetryDelays;

    for (var attempt = 0; attempt < retryDelays.length; attempt++) {
      if (retryDelays[attempt] > Duration.zero) {
        await Future.delayed(retryDelays[attempt]);
        if (!mounted) return;
      }

      try {
        final results = await Future.wait([
          _summaryService.getRangeTotals(
            facilityId: facilityId,
            start: start,
            end: now,
          ),
          _summaryService.getTotalCollected(
            facilityId: facilityId,
            start: start,
            end: now,
          ),
        ]);

        final totals = results[0] as Map<String, double>;
        final collected = results[1] as double;

        if (!mounted) return;
        setState(() {
          _rangeSummary = {...totals, 'totalCollected': collected};
          _isSummaryLoading = false;
        });

        // Changed from before this refresh started (or this is the
        // very first load, with nothing to compare against) - done,
        // no need to keep retrying.
        if (previousCollected == null || collected != previousCollected) return;
      } catch (e) {
        debugPrint('Error loading range summary: $e');
        if (mounted) setState(() => _isSummaryLoading = false);
        return;
      }
    }
  }

  @override
  void dispose() {
    _pendingSummaryRefresh?.cancel();
    _newRecordsCheckTimer?.cancel();
    _searchDebounce?.cancel();
    _saleProvider?.removeListener(_onSalesChanged);
    _searchController.dispose();
    super.dispose();
  }

  String _getPaymentStatus(double paid, double total) {
    return PaymentStatus.of(paid, total);
  }

  /// POL4 (owner rule 3): the one status style, the dot and the word, in
  /// the state paymentAppStatus gives (before: a coloured pill).
  Widget _statusDot(String status) => StatusDot(status: paymentAppStatus(status), label: context.l10n.paymentStatusLabel(status));

  @override
  Widget build(BuildContext context) {
    final saleProvider = Provider.of<SaleProvider>(context);
    final dateFormatter = AppDateFormat.dateTime24;
    final dateOnlyFormatter = AppDateFormat.date;
    final timeOnlyFormatter = AppDateFormat.time12;

    // A low-stakes dropdown convenience only, not part of search or
    // filter correctness (which is now a real query, further below) -
    // drawn from whichever sales this older, separate mechanism
    // happens to have live/loaded, same honest limitation the search
    // box used to have entirely. A full facility-staff query would be
    // a more complete source, but a bigger, separate change.
    final availableSellers = saleProvider.sales.map((s) => s.soldByName).toSet().toList()..sort();

    // PH5a: phones get the standard phone list; everything below is the
    // tablet and computer layout, unchanged.
    if (AppLayout.isPhone(context)) return _buildPhone(saleProvider, availableSellers);

    return Scaffold(
      backgroundColor: context.colors.background,
      appBar: _buildAppBar(),
      // LAY6c (owner mockups, as LAY6a): the details inline from 900 of the
      // width this list is given, a slide-over below it (DetailsLayout, auto).
      body: DetailsLayout(
        mode: DetailsMode.auto,
        detailsWidth: 380,
        label: context.l10n.sales_details,
        onClose: () => setState(() => _selectedSale = null),
        details: _selectedSale == null
            ? null
            : _buildSaleDetailsPanel(_selectedSale!, dateOnlyFormatter, timeOnlyFormatter),
        // LAY6c (as Debtors): the header (figures, Archive, toolbar) takes at most
        // 35 % of the list's height and scrolls inside it when taller.
        list: LayoutBuilder(builder: (context, box) => Column(
              children: [
                ConstrainedBox(
                  constraints: BoxConstraints(maxHeight: box.maxHeight * DetailsLayoutMetrics.headerMaxShare),
                  child: SingleChildScrollView(
                    child: Column(children: [
                Padding(
                  padding: const EdgeInsets.fromLTRB(AppSpacing.s16, AppSpacing.s16, AppSpacing.s16, 0),
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.center,
                    children: [
                      Expanded(child: _buildMetricsRow()),
                      const SizedBox(width: AppSpacing.s12),
                      _buildArchiveButton(),
                    ],
                  ),
                ),
                Padding(
                  padding: const EdgeInsets.fromLTRB(AppSpacing.s16, AppSpacing.s12, AppSpacing.s16, 0),
                  child: _buildFiltersToolbar(availableSellers),
                ),
                    ]),
                  ),
                ),
                Expanded(
                  child: ListenableBuilder(
                    listenable: saleProvider.salesListController,
                    builder: (context, _) {
                      final controller = saleProvider.salesListController;
                      final pageSales = controller.items;
                      return Column(
                        children: [
                          if (controller.newRecordsAvailable > 0) _buildNewRecordsBanner(controller),
                          Expanded(
                            child: controller.error != null && pageSales.isEmpty
                                ? Center(child: FirestoreErrorView(error: controller.error))
                                : controller.isLoading && pageSales.isEmpty
                                ? const Center(child: CircularProgressIndicator())
                                : pageSales.isEmpty
                                    ? Center(
                                        child: Column(
                                          mainAxisAlignment: MainAxisAlignment.center,
                                          children: [
                                            Icon(Icons.shopping_cart_outlined, size: AppIconSize.i64, color: context.colors.textDisabled),
                                            const SizedBox(height: AppSpacing.s16),
                                            Text(
                                              _searchQuery.isEmpty ? context.l10n.sales_empty : context.l10n.sales_emptyFiltered,
                                              style: TextStyle(fontSize: AppFontSize.f18, color: context.colors.textMuted),
                                            ),
                                          ],
                                        ),
                                      )
                                    : _buildSalesTable(pageSales, dateFormatter),
                          ),
                          // LAY6c (#2): the shared page bar; it wraps on a narrow list.
                          ListPageBar(
                            emptyText: context.l10n.sales_none,
                            itemCount: controller.items.length,
                            pageSize: controller.pageSize,
                            currentPage: controller.currentPage,
                            hasPreviousPage: controller.hasPreviousPage,
                            hasNextPage: controller.hasNextPage,
                            isLoading: controller.isLoading,
                            onPageSize: controller.setPageSize,
                            onPrevious: controller.goToPreviousPage,
                            onNext: controller.goToNextPage,
                          ),
                        ],
                      );
                    },
                  ),
                ),
              ],
            )),
      ),
    );
  }

  // ==================== METRICS ROW ====================

  Widget _buildMetricsRow() {
    final summary = _rangeSummary;
    // Only the very first load (before any data has ever arrived) is
    // worth a loading indicator - a background refresh after a new
    // sale still has the previous numbers to show, and flashing a
    // spinner over already-visible values on every refresh would be
    // more jarring than just quietly updating them once they land.
    final isFirstLoadPending = summary == null && _isSummaryLoading;

    final count = summary?['saleCount']?.toInt() ?? 0;
    final total = summary?['totalAmount'] ?? 0.0;
    // "Of the sales made this period, how much is still unpaid as of
    // now" - this one legitimately stays tied to the sale's own record.
    final paidOnPeriodSales = summary?['totalPaid'] ?? 0.0;
    final pending = total - paidOnPeriodSales;

    // POL4 (owner rule 4): flat cards, no coloured icon tile, no shadow.
    // UX2 (owner, 2026-11-21): Sales shows sales figures only. Collected
    // (dailyCollections: every payments document, so services and other
    // income too) is not a Sales figure and left the cards; the three left
    // come from dailySummaries, written from sales alone. The phone's
    // summary sheet has none either (UX2b).
    final metrics = [
      (context.l10n.reports_totalSales, '$count'),
      (context.l10n.reports_colRevenue, Money.format(total)),
      (context.l10n.sales_pending, Money.format(pending)),
    ];
    final cards = [
      for (final m in metrics)
        FlatStatCard(label: m.$1, value: m.$2, hint: context.l10n.services_last30, loading: isFirstLoadPending),
    ];

    return LayoutBuilder(
      builder: (context, constraints) {
        final perRow = constraints.maxWidth < AppBreakpoints.compact ? 2 : cards.length;
        return Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            for (var i = 0; i < cards.length; i += perRow) ...[
              if (i > 0) const SizedBox(height: PolishMetrics.gapInGroup),
              Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  for (var j = i; j < i + perRow; j++) ...[
                    if (j > i) const SizedBox(width: PolishMetrics.gapInGroup),
                    // An odd last row keeps the card width of the others.
                    Expanded(child: j < cards.length ? cards[j] : const SizedBox.shrink()),
                  ],
                ],
              ),
            ],
          ],
        );
      },
    );
  }

  Widget _buildArchiveButton() {
    return OutlinedButton.icon(
      onPressed: () {
        Navigator.push(context, MaterialPageRoute(builder: (_) => const SalesArchiveScreen()));
      },
      icon: const Icon(Icons.archive_outlined, size: AppIconSize.i16),
      label: Text(context.l10n.services_archive),
      style: OutlinedButton.styleFrom(
        padding: const EdgeInsets.symmetric(horizontal: AppSpacing.s14, vertical: AppSpacing.s12),
        side: BorderSide(color: context.colors.textHint.withValues(alpha: AppAlpha.a30)),
      ),
    );
  }

  // ==================== FILTERS TOOLBAR ====================

  static const List<String> _dateFilterOptions = ['All time', 'Today', 'Last 7 days', 'Last 30 days', 'This month'];
  static const List<String> _statusFilterOptions = ['All', ...PaymentStatus.values];

  // The options are the values: the sales list compares them. This is
  // only what the dropdown shows.
  String _dateFilterLabel(String value) => switch (value) {
        'All time' => context.l10n.clients_allTime,
        'Today' => context.l10n.common_today,
        'Last 7 days' => context.l10n.services_last7,
        'Last 30 days' => context.l10n.services_last30,
        'This month' => context.l10n.services_thisMonth,
        _ => value,
      };

  Widget _buildFiltersToolbar(List<String> availableSellers) {
    final border = OutlineInputBorder(
      borderRadius: BorderRadius.circular(AppRadius.r10),
      borderSide: BorderSide(color: context.colors.textHint.withValues(alpha: AppAlpha.a30)),
    );
    final hasActiveFilters =
        _searchQuery.isNotEmpty || _filterStatus != 'All' || _dateFilter != 'Last 30 days' || _sellerFilter != 'All';

    // LAY6c (#1, #3): search and filters on one line while they fit, else the
    // search on its own line and the filters under it (ToolbarLayout).
    return ToolbarLayout(
      search: TextField(
            controller: _searchController,
            decoration: InputDecoration(
              hintText: context.l10n.sales_searchHint,
              hintStyle: const TextStyle(fontSize: AppFontSize.f13),
              prefixIcon: const Icon(Icons.search, size: AppIconSize.i20),
              filled: true,
              fillColor: context.colors.surface,
              isDense: true,
              contentPadding: const EdgeInsets.symmetric(vertical: AppSpacing.s12, horizontal: AppSpacing.s12),
              border: border,
              enabledBorder: border,
              suffixIcon: _searchController.text.isEmpty
                  ? null
                  : IconButton(
                      icon: const Icon(Icons.clear, size: AppIconSize.i18),
                      onPressed: _clearSearch,
                    ),
            ),
            onChanged: _onSearchChanged,
          ),
      filters: [
        _toolbarDropdown<String>(
          value: _dateFilter,
          items: _dateFilterOptions,
          label: context.l10n.common_date,
          display: _dateFilterLabel,
          onChanged: (val) {
            setState(() => _dateFilter = val);
            _openSalesListSession();
          },
        ),
        _toolbarDropdown<String>(
          value: _filterStatus,
          items: _statusFilterOptions,
          label: context.l10n.sales_paymentStatus,
          display: (v) => v == 'All' ? context.l10n.common_all : context.l10n.paymentStatusLabel(v),
          onChanged: (val) {
            setState(() => _filterStatus = val);
            _openSalesListSession();
          },
        ),
        _toolbarDropdown<String>(
          value: _sellerFilter,
          items: ['All', ...availableSellers],
          label: context.l10n.sales_seller,
          display: (v) => v == 'All' ? context.l10n.common_all : v,
          onChanged: (val) {
            setState(() => _sellerFilter = val);
            _openSalesListSession();
          },
        ),
        if (hasActiveFilters)
          TextButton(
            onPressed: () {
              _searchDebounce?.cancel();
              _searchController.clear();
              setState(() {
                _searchQuery = '';
                _filterStatus = 'All';
                _dateFilter = 'Last 30 days';
                _sellerFilter = 'All';
              });
              _openSalesListSession();
            },
            child: Text(context.l10n.common_reset),
          ),
      ],
    );
  }

  Widget _toolbarDropdown<T>({
    required T value,
    required List<T> items,
    required String label,
    required ValueChanged<T> onChanged,
    // What an item shows; the dropdown still holds and returns the item.
    String Function(T value)? display,
  }) {
    // LAY6c (as Debtors): as wide as its label, never wider than the toolbar
    // (the label then ends in an ellipsis: Kiswahili, large text).
    return IntrinsicWidth(child: Container(
      padding: const EdgeInsets.symmetric(horizontal: AppSpacing.s10),
      height: 44,
      decoration: BoxDecoration(
        color: context.colors.surface,
        borderRadius: BorderRadius.circular(AppRadius.r10),
        border: Border.all(color: context.colors.textHint.withValues(alpha: AppAlpha.a30)),
      ),
      child: DropdownButtonHideUnderline(
        child: DropdownButton<T>(
          value: value,
          isExpanded: true,
          selectedItemBuilder: (context) => [
            for (final v in items)
              Align(
                alignment: AlignmentDirectional.centerStart,
                child: Text(context.l10n.common_filterValue(label, display?.call(v) ?? '$v'),
                    maxLines: 1, overflow: TextOverflow.ellipsis),
              ),
          ],
          icon: Icon(Icons.arrow_drop_down, size: AppIconSize.i18, color: context.colors.primary),
          style: TextStyle(color: context.colors.textPrimary, fontSize: AppFontSize.f13),
          items: items.map((v) => DropdownMenuItem(value: v, child: Text(context.l10n.common_filterValue(label, display?.call(v) ?? '$v')))).toList(),
          onChanged: (val) {
            if (val != null) onChanged(val);
          },
        ),
      ),
    ));
  }

  PreferredSizeWidget _buildAppBar() {
    // UX1a: the shared PC/tablet header (title left, actions right). It
    // keeps LAY6c's rule: no back arrow when opened from the shell's sidebar;
    // POL4's hairline, no shadow.
    return PageHeader(
      title: context.l10n.sales_title,
      subtitle: context.l10n.sales_subtitle,
      actions: [
        IconButton(
          icon: const Icon(Icons.refresh),
          tooltip: context.l10n.common_refresh,
          onPressed: _loadRangeSummary,
        ),
        Padding(
          padding: const EdgeInsets.only(right: AppSpacing.s12),
          child: ElevatedButton.icon(
            onPressed: _recordSale,
            icon: const Icon(Icons.add, size: AppIconSize.i18),
            label: Text(context.l10n.sales_recordSale),
            style: ElevatedButton.styleFrom(
              backgroundColor: context.colors.primary,
              foregroundColor: context.colors.background,
              padding: const EdgeInsets.symmetric(horizontal: AppSpacing.s16, vertical: AppSpacing.s10),
              shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(AppRadius.r8)),
            ),
          ),
        ),
      ],
    );
  }

  /// Record Sale, from the app bar and the phone's empty list: through the
  /// locked-facility guard, then the list starts over.
  void _recordSale() => navigateOrShowLockedDialog(
        context,
        const AddSaleScreen(),
        onNavigate: () async {
          await showAddSaleScreen(context);
          if (mounted) _openSalesListSession(forceRefresh: true);
        },
      );

  void _onSearchChanged(String val) {
    setState(() => _searchQuery = val.trim());
    _searchDebounce?.cancel();
    _searchDebounce = Timer(AppTimeouts.searchDebounce, _openSalesListSession);
  }

  void _clearSearch() {
    _searchDebounce?.cancel();
    setState(() => _searchQuery = '');
    _searchController.clear();
    _openSalesListSession();
  }

  Widget _buildNewRecordsBanner(CursorPaginatedListController<Sale> controller) {
    return Container(
      width: double.infinity,
      color: context.colors.primary.withValues(alpha: AppAlpha.a10),
      padding: const EdgeInsets.symmetric(horizontal: AppSpacing.s16, vertical: AppSpacing.s8),
      child: Row(
        children: [
          Icon(Icons.fiber_new, size: AppIconSize.i18, color: context.colors.primary),
          const SizedBox(width: AppSpacing.s8),
          Expanded(
            child: Text(
              context.l10n.sales_newRecords(controller.newRecordsAvailable),
              style: TextStyle(fontSize: AppFontSize.f13, color: context.colors.primary),
            ),
          ),
          TextButton(
            onPressed: () => controller.refreshSession(),
            child: Text(context.l10n.common_refresh),
          ),
        ],
      ),
    );
  }

  // ==================== TABLE ====================

  String _invoiceNo(Sale sale) => 'SL-${(sale.receiptNumber ?? 0).toString().padLeft(6, '0')}';

  Widget _buildSalesTable(List<Sale> sales, DateFormat dateFormatter) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Container(
          padding: const EdgeInsets.symmetric(horizontal: AppSpacing.s16, vertical: AppSpacing.s12),
          decoration: BoxDecoration(border: Border(bottom: BorderSide(color: context.colors.textHint.withValues(alpha: AppAlpha.a20)))),
          child: Row(
            children: [
              _headerCell(context.l10n.common_date, flex: 3),
              _headerCell(context.l10n.sales_invoiceNo, flex: 2),
              _headerCell(context.l10n.clients_client, flex: 2),
              _headerCell(context.l10n.reports_colItems, flex: 3),
              _headerCell(context.l10n.common_amount, flex: 2),
              _headerCell(context.l10n.sales_paymentStatus, flex: 2),
              _headerCell(context.l10n.sales_seller, flex: 2),
              _headerCell('', flex: 1),
            ],
          ),
        ),
        Expanded(
          child: ListView.separated(
            itemCount: sales.length,
            separatorBuilder: (context, index) => Divider(height: 1, color: context.colors.textHint.withValues(alpha: AppAlpha.a10)),
            itemBuilder: (context, index) => _buildSaleRow(sales[index], dateFormatter),
          ),
        ),
      ],
    );
  }

  Widget _headerCell(String label, {required int flex}) {
    return Expanded(
      flex: flex,
      child: Text(label, style: TextStyle(fontSize: AppFontSize.f12, fontWeight: AppFontWeight.semibold, color: context.colors.textMuted)),
    );
  }

  Widget _buildSaleRow(Sale sale, DateFormat dateFormatter) {
    final status = _getPaymentStatus(sale.totalPaid, sale.totalAmount);
    final isSelected = _selectedSale?.id == sale.id;
    final firstItem = sale.items.isNotEmpty ? sale.items.first : null;

    return InkWell(
      onTap: () => setState(() => _selectedSale = sale),
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: AppSpacing.s16, vertical: AppSpacing.s12),
        color: isSelected ? context.colors.primary.withValues(alpha: AppAlpha.a05) : null,
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Expanded(
              flex: 3,
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(dateFormatter.format(sale.timestamp).split(',').first, style: const TextStyle(fontSize: AppFontSize.f13)),
                  Text(AppDateFormat.time12.format(sale.timestamp),
                      style: TextStyle(fontSize: AppFontSize.f11_5, color: context.colors.textHint)),
                ],
              ),
            ),
            Expanded(
              flex: 2,
              child: Text(
                _invoiceNo(sale),
                style: TextStyle(fontSize: AppFontSize.f13, color: context.colors.primary, fontWeight: AppFontWeight.semibold),
              ),
            ),
            Expanded(
              flex: 2,
              child: Text(sale.clientName ?? context.l10n.common_walkIn, style: const TextStyle(fontSize: AppFontSize.f13), maxLines: 1, overflow: TextOverflow.ellipsis),
            ),
            Expanded(
              flex: 3,
              child: firstItem == null
                  ? const Text('-', style: TextStyle(fontSize: AppFontSize.f13))
                  : Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(context.l10n.sales_firstItem(firstItem.name, '${firstItem.quantity}'),
                            style: const TextStyle(fontSize: AppFontSize.f13), maxLines: 1, overflow: TextOverflow.ellipsis),
                        Text(context.l10n.sales_itemCount(sale.items.length),
                            style: TextStyle(fontSize: AppFontSize.f11_5, color: context.colors.textHint)),
                      ],
                    ),
            ),
            Expanded(
              flex: 2,
              child: Text(Money.format(sale.totalAmount), style: const TextStyle(fontSize: AppFontSize.f13, fontWeight: AppFontWeight.semibold)),
            ),
            Expanded(
              flex: 2,
              child: Align(alignment: AlignmentDirectional.centerStart, child: _statusDot(status)),
            ),
            Expanded(
              flex: 2,
              child: Text(sale.soldByName, style: const TextStyle(fontSize: AppFontSize.f13), maxLines: 1, overflow: TextOverflow.ellipsis),
            ),
            Expanded(
              flex: 1,
              child: PopupMenuButton<String>(
                icon: Icon(Icons.more_vert, size: AppIconSize.i18, color: context.colors.textMuted),
                onSelected: (value) {
                  if (value == 'view') {
                    setState(() => _selectedSale = sale);
                  } else if (value == 'delete') {
                    _confirmDeleteSale(sale);
                  }
                },
                itemBuilder: (context) => [
                  PopupMenuItem(value: 'view', child: Text(context.l10n.common_viewDetails)),
                  if (Provider.of<UserRoleProvider>(context, listen: false).isAdmin)
                    PopupMenuItem(value: 'delete', child: Text(context.l10n.common_delete, style: TextStyle(color: context.colors.dangerSoft))),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }

  // ==================== PAGINATION ====================

  // ==================== PHONE (PH5a) ====================

  // docs/design/phone_list_pattern.md: the same filters, session, summary,
  // details and actions as the layout above, as the standard phone list.
  // No floating button: the bar's raised "+" records a sale (R2).

  String _statusLabel(String v) => v == 'All' ? context.l10n.common_all : context.l10n.paymentStatusLabel(v);

  String _sellerLabel(String v) => v == 'All' ? context.l10n.common_all : v;

  void _setFilters({String? date, String? status, String? seller}) {
    setState(() {
      _dateFilter = date ?? _dateFilter;
      _filterStatus = status ?? _filterStatus;
      _sellerFilter = seller ?? _sellerFilter;
    });
    _openSalesListSession();
  }

  Future<void> _openFilterSheet(List<String> availableSellers) async {
    final l10n = context.l10n;
    final applied = await showPhoneFilterSheet(context, fields: {
      'date': PhoneFilterField(
          title: l10n.common_date, options: _dateFilterOptions, label: _dateFilterLabel, defaultValue: 'Last 30 days'),
      'status': PhoneFilterField(
          title: l10n.sales_paymentStatus, options: _statusFilterOptions, label: _statusLabel, defaultValue: 'All'),
      'seller': PhoneFilterField(
          title: l10n.sales_seller, options: ['All', ...availableSellers], label: _sellerLabel, defaultValue: 'All'),
    }, values: {
      'date': _dateFilter,
      'status': _filterStatus,
      'seller': _sellerFilter,
    });
    if (applied == null || !mounted) return;
    _setFilters(date: applied['date'], status: applied['status'], seller: applied['seller']);
  }

  /// The cards' figures (_buildMetricsRow), for the line and the sheet.
  ({int count, double total, double pending}) _summaryFigures() {
    final s = _rangeSummary ?? const {};
    final total = s['totalAmount'] ?? 0.0;
    return (
      count: (s['saleCount'] ?? 0).toInt(),
      total: total,
      pending: total - (s['totalPaid'] ?? 0.0),
    );
  }

  void _showSummary() {
    final l10n = context.l10n;
    final f = _summaryFigures();
    showPhoneSummarySheet(context, period: l10n.services_last30, rows: [
      (l10n.reports_totalSales, '${f.count}'),
      (l10n.reports_colRevenue, Money.format(f.total)),
      // UX2b (owner): no Collected here either (every payment, not only sales).
      (l10n.sales_pending, Money.format(f.pending)),
    ]);
  }

  /// Pull to refresh (R8): the list starts over and the summary reloads.
  Future<void> _refresh() async {
    _openSalesListSession(forceRefresh: true);
    await _loadRangeSummary();
  }

  Future<void> _openDetailsPage(Sale sale) {
    return Navigator.of(context).push(MaterialPageRoute<void>(
      builder: (pageContext) => Scaffold(
        key: const ValueKey('phoneList-details'),
        appBar: AppBar(title: Text(context.l10n.sales_details)),
        body: _buildSaleDetailsPanel(sale, AppDateFormat.date, AppDateFormat.time12,
            onDeleted: () => Navigator.of(pageContext).pop()),
      ),
    ));
  }

  Widget _saleTile(Sale sale, {required bool grouped}) {
    final l10n = context.l10n;
    final client = sale.clientName ?? l10n.common_walkIn;
    final amount = Money.format(sale.totalAmount);
    final status = l10n.paymentStatusLabel(_getPaymentStatus(sale.totalPaid, sale.totalAmount));
    return RecordTile(
      title: client,
      amount: amount,
      details: [
        _invoiceNo(sale),
        // Search results are not grouped by day, so they give the date too.
        grouped ? AppDateFormat.time24.format(sale.timestamp) : AppDateFormat.dateShortTime24.format(sale.timestamp),
      ],
      status: RecordStatus.state(status, paymentAppStatus(_getPaymentStatus(sale.totalPaid, sale.totalAmount))),
      initialsOf: sale.clientName,
      icon: Icons.person_outline,
      colorSeed: client,
      semanticsLabel: l10n.phoneList_rowSemantics(client, amount, status, AppDateFormat.dateShortTime24.format(sale.timestamp)),
      onTap: () => _openDetailsPage(sale),
    );
  }

  Widget _buildPhone(SaleProvider saleProvider, List<String> availableSellers) {
    final l10n = context.l10n;
    final controller = saleProvider.salesListController;
    final f = _summaryFigures();
    final filtered = _searchQuery.isNotEmpty || _filterStatus != 'All' || _dateFilter != 'Last 30 days' || _sellerFilter != 'All';
    return ListenableBuilder(
      listenable: controller,
      builder: (context, _) => PhoneListScaffold<Sale>(
        title: l10n.sales_title,
        menu: [
          PhoneListMenuItem(
            label: l10n.services_archive,
            icon: Icons.archive_outlined,
            onSelected: () => Navigator.push(context, MaterialPageRoute(builder: (_) => const SalesArchiveScreen())),
          ),
        ],
        searchController: _searchController,
        searchHint: l10n.sales_searchHint,
        onSearchChanged: _onSearchChanged,
        onSearchClosed: _clearSearch,
        quickChips: PhoneQuickChips(
          key: const ValueKey('phoneList-quickChips'),
          values: const ['All', ...PaymentStatus.quickChipOrder],
          selected: _filterStatus,
          label: _statusLabel,
          onSelected: (v) => _setFilters(status: v),
        ),
        filtersActive: _filterStatus != 'All' || _dateFilter != 'Last 30 days' || _sellerFilter != 'All',
        onFilter: () => _openFilterSheet(availableSellers),
        appliedFilters: [
          if (_dateFilter != 'Last 30 days')
            PhoneAppliedFilter(l10n.common_filterValue(l10n.common_date, _dateFilterLabel(_dateFilter)),
                () => _setFilters(date: 'Last 30 days')),
          if (_sellerFilter != 'All')
            PhoneAppliedFilter(l10n.common_filterValue(l10n.sales_seller, _sellerFilter), () => _setFilters(seller: 'All')),
        ],
        summaryLine: _rangeSummary == null
            ? null
            : l10n.phoneList_salesSummaryLine(f.count, l10n.services_last30, Money.format(f.total)),
        onSummary: _showSummary,
        summaryPending: _rangeSummary == null && _isSummaryLoading,
        banner: controller.newRecordsAvailable > 0 ? _buildNewRecordsBanner(controller) : null,
        items: controller.loadedItems,
        idOf: (s) => s.id,
        dateOf: (s) => s.timestamp,
        amountOf: (s) => s.totalAmount,
        grouped: _searchQuery.isEmpty,
        tileBuilder: (context, s, {required grouped}) => _saleTile(s, grouped: grouped),
        loading: controller.isLoading,
        error: controller.error,
        onRetry: controller.refreshSession,
        emptyIcon: Icons.shopping_cart_outlined,
        emptyText: filtered ? l10n.sales_emptyFiltered : l10n.sales_empty,
        // HUB1: the bar's "+" is gone, so Sales has its own button (PH5a R2).
        fab: PhoneListAction(label: l10n.sales_recordSale, icon: Icons.add, onPressed: _recordSale),
        emptyAction: PhoneListAction(label: l10n.sales_recordSale, icon: Icons.add, onPressed: _recordSale),
        hasMore: controller.hasNextPage,
        loadingMore: controller.isLoading && controller.loadedItems.isNotEmpty,
        onLoadMore: controller.goToNextPage,
        onRefresh: _refresh,
      ),
    );
  }

  // ==================== SALE DETAILS PANEL ====================

  /// [onDeleted]: the phone's details page closes itself once the sale is in
  /// Trash (PH5a R7), before Undo is offered.
  Future<void> _confirmDeleteSale(Sale sale, {VoidCallback? onDeleted}) async {
    // Read before the dialog: a confirmed delete must still go through.
    final saleProvider = Provider.of<SaleProvider>(context, listen: false);
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(context.l10n.sales_deleteThisTitle),
        content: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: AppSizes.dialogSm),
          // The upfront payment stays counted while the sale is in Trash
          // (owner condition 3), so the dialog says so when there is one.
          child: Text(sale.totalPaid > 0
              ? context.l10n.sales_deleteToTrashBodyPaid(_invoiceNo(sale), Money.format(sale.totalPaid))
              : context.l10n.sales_deleteToTrashBody(_invoiceNo(sale))),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: Text(context.l10n.common_cancel)),
          TextButton(
            onPressed: () => Navigator.pop(ctx, true),
            child: Text(context.l10n.common_delete, style: TextStyle(color: context.colors.dangerSoft)),
          ),
        ],
      ),
    );
    if (confirmed != true) return;

    try {
      final facilityId = _facilityId;
      if (facilityId == null) return;
      await saleProvider.deleteSale(sale.id, facilityId);
      if (!mounted) return;
      if (_selectedSale?.id == sale.id) setState(() => _selectedSale = null);
      onDeleted?.call();
      // Undo is the Trash restore, which takes the stock again and
      // re-creates the debt and the balance (E2, delete_restore.md).
      // The provider and the facility were read before: Undo may run after
      // this screen is gone. The list starts over by itself after the delete
      // and after the restore (RecordChanges, BUG-1).
      RestoreFeedback.offerUndo(
        TrashedRecord.sale,
        restore: () => saleProvider.restoreSale(sale.id, facilityId),
      );
    } catch (e, st) {
      AppFeedback.error(L10n.current.sales_deleteFailed, error: e, stackTrace: st);
    }
  }

  /// BE1c-2a: the client a details panel shows (its phone), read once
  /// (ClientProvider.clientById) instead of looked up in every client held in
  /// memory; the panel draws again when it arrives.
  Client? _panelClient(String? clientId) {
    final facilityId = _facilityId;
    if (clientId == null || facilityId == null) return null;
    final provider = Provider.of<ClientProvider>(context, listen: false);
    final known = provider.knownClient(facilityId, clientId);
    if (!known.known) {
      unawaited(provider.clientById(facilityId, clientId).then((_) {
        if (mounted) setState(() {});
      }));
    }
    return known.client;
  }

  /// The side panel; with [onDeleted], the body of the phone's details page
  /// (PH5a R7): the same content without the title and close row (the
  /// page's app bar has them).
  Widget _buildSaleDetailsPanel(Sale sale, DateFormat dateOnlyFormatter, DateFormat timeOnlyFormatter,
      {VoidCallback? onDeleted}) {
    final status = _getPaymentStatus(sale.totalPaid, sale.totalAmount);
    final subtotal = sale.items.fold<double>(0, (sum, i) => sum + i.unitPrice * i.quantity);
    final totalDiscount = sale.items.fold<double>(0, (sum, i) => sum + i.discount);
    final balance = sale.totalAmount - sale.totalPaid;
    final client = _panelClient(sale.clientId);

    return Container(
      color: context.colors.surface,
      child: SingleChildScrollView(
        padding: const EdgeInsets.all(AppSpacing.s20),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            if (onDeleted == null)
            Row(
              mainAxisAlignment: MainAxisAlignment.spaceBetween,
              children: [
                // LAY6c: the title wraps beside the close button at large text.
                Expanded(child: Text(context.l10n.sales_details, style: const TextStyle(fontWeight: AppFontWeight.bold, fontSize: AppFontSize.f16))),
                IconButton(
                  icon: const Icon(Icons.close, size: AppIconSize.i20),
                  onPressed: () => setState(() => _selectedSale = null),
                ),
              ],
            ),
            const SizedBox(height: AppSpacing.s8),
            Row(
              mainAxisAlignment: MainAxisAlignment.spaceBetween,
              children: [
                // LAY6c: the number wraps beside its status at every width (it did
                // on a phone only; the phone is unchanged).
                Flexible(child: Text(_invoiceNo(sale), style: const TextStyle(fontWeight: AppFontWeight.bold, fontSize: AppFontSize.f18))),
                _statusDot(status),
              ],
            ),
            Text('${dateOnlyFormatter.format(sale.timestamp)}, ${timeOnlyFormatter.format(sale.timestamp)}',
                style: TextStyle(fontSize: AppFontSize.f12_5, color: context.colors.textMuted)),
            const SizedBox(height: AppSpacing.s20),
            Row(
              mainAxisAlignment: MainAxisAlignment.spaceBetween,
              children: [
                Text(context.l10n.reports_colItems, style: const TextStyle(fontWeight: AppFontWeight.bold, fontSize: AppFontSize.f13_5)),
                Text(context.l10n.sales_itemCount(sale.items.length),
                    style: TextStyle(fontSize: AppFontSize.f12, color: context.colors.textMuted)),
              ],
            ),
            const SizedBox(height: AppSpacing.s10),
            ...sale.items.map((item) => Padding(
                  padding: const EdgeInsets.only(bottom: AppSpacing.s8),
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(item.name, style: const TextStyle(fontSize: AppFontSize.f13_5, fontWeight: AppFontWeight.semibold)),
                            Text(context.l10n.sales_quantityTimes('${item.quantity}'), style: TextStyle(fontSize: AppFontSize.f12, color: context.colors.textMuted)),
                          ],
                        ),
                      ),
                      Column(
                        crossAxisAlignment: CrossAxisAlignment.end,
                        children: [
                          Text(Money.format(item.unitPrice * item.quantity), style: const TextStyle(fontSize: AppFontSize.f13_5)),
                          Text(Money.format(item.unitPrice * item.quantity),
                              style: TextStyle(fontSize: AppFontSize.f12, color: context.colors.textHint)),
                        ],
                      ),
                    ],
                  ),
                )),
            const Divider(height: 24),
            _totalsRow(context.l10n.sales_subtotal, Money.format(subtotal)),
            _totalsRow(context.l10n.sales_discount, Money.format(totalDiscount)),
            _totalsRow(context.l10n.sales_totalAmount, Money.format(sale.totalAmount), bold: true, color: context.colors.primary),
            const SizedBox(height: AppSpacing.s10),
            _totalsRow(context.l10n.sales_paid, Money.format(sale.totalPaid), color: context.colors.success),
            _totalsRow(context.l10n.sales_balance, Money.format(balance), bold: true),
            const Divider(height: 24),
            _detailField(Icons.person_outline, context.l10n.clients_client, sale.clientName ?? context.l10n.common_walkIn, subtitle: client?.phone),
            _detailField(Icons.badge_outlined, context.l10n.sales_seller, sale.soldByName),
            _detailField(Icons.payment_outlined, context.l10n.payments_method,
                sale.paymentMethod != null ? context.l10n.paymentMethodLabel(sale.paymentMethod!) : context.l10n.team_notRecorded),
            _detailField(Icons.edit_note_outlined, context.l10n.common_notes, (sale.notes?.isNotEmpty == true) ? sale.notes! : '-'),
            const SizedBox(height: AppSpacing.s20),
            Row(
              children: [
                Expanded(
                  child: OutlinedButton.icon(
                    onPressed: () {
                      Navigator.push(context, MaterialPageRoute(builder: (_) => ReceiptPreviewScreen(sale: sale)));
                    },
                    icon: const Icon(Icons.print_outlined, size: AppIconSize.i16),
                    label: Text(context.l10n.common_print),
                  ),
                ),
                const SizedBox(width: AppSpacing.s8),
                Expanded(
                  child: OutlinedButton.icon(
                    onPressed: () {
                      Navigator.push(context, MaterialPageRoute(builder: (_) => ReceiptPreviewScreen(sale: sale)));
                    },
                    icon: const Icon(Icons.share_outlined, size: AppIconSize.i16),
                    label: Text(context.l10n.common_share),
                  ),
                ),
                if (Provider.of<UserRoleProvider>(context).isAdmin) ...[
                  const SizedBox(width: AppSpacing.s8),
                  Expanded(
                    child: OutlinedButton.icon(
                      onPressed: () => _confirmDeleteSale(sale, onDeleted: onDeleted),
                      icon: Icon(Icons.delete_outline, size: AppIconSize.i16, color: context.colors.dangerSoft),
                      label: Text(context.l10n.common_delete, style: TextStyle(color: context.colors.dangerSoft)),
                      style: OutlinedButton.styleFrom(side: BorderSide(color: context.colors.danger.withValues(alpha: AppAlpha.a50))),
                    ),
                  ),
                ],
              ],
            ),
          ],
        ),
      ),
    );
  }

  /// On a phone (the details page, PH5a R7) the left text of a label and
  /// value row may wrap instead of pushing the value off the page; the
  /// side panel on wider windows is unchanged.
  Widget _totalsRow(String label, String value, {bool bold = false, Color? color}) {
    return Padding(
      padding: const EdgeInsets.only(bottom: AppSpacing.s6),
      child: Row(
        mainAxisAlignment: MainAxisAlignment.spaceBetween,
        children: [
          // LAY6c (#4): the label wraps beside a long amount at every width (it did
          // on a phone only; the phone is unchanged).
          Flexible(child: Text(label, style: TextStyle(fontSize: AppFontSize.f13, color: context.colors.textMuted))),
          Text(
            value,
            style: TextStyle(
              fontSize: AppFontSize.f13_5,
              fontWeight: bold ? AppFontWeight.bold : AppFontWeight.regular,
              color: color,
            ),
          ),
        ],
      ),
    );
  }

  Widget _detailField(IconData icon, String label, String value, {String? subtitle}) {
    return Padding(
      padding: const EdgeInsets.only(bottom: AppSpacing.s14),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Icon(icon, size: AppIconSize.i18, color: context.colors.textMuted),
          const SizedBox(width: AppSpacing.s10),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(label,
                    style: TextStyle(
                        // At least 12 on a phone (S3; the details page, PH5a R7).
                        fontSize: AppLayout.isPhone(context) ? PhoneListMetrics.detailLabel : AppFontSize.f11_5,
                        color: context.colors.textMuted)),
                Text(value, style: const TextStyle(fontSize: AppFontSize.f13_5, fontWeight: AppFontWeight.semibold)),
                if (subtitle != null && subtitle.isNotEmpty)
                  Text(subtitle, style: TextStyle(fontSize: AppFontSize.f12, color: context.colors.textMuted)),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

