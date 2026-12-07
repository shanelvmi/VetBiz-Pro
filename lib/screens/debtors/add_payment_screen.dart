import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:provider/provider.dart';

import '../../models/client.dart';
import '../../models/sale.dart';
import '../../models/service.dart';
import '../../providers/facility_provider.dart';
import '../../providers/service_provider.dart';
import '../../services/auth_service.dart';
import '../../utils/activity_logger.dart';
import '../../utils/thousands_input_formatter.dart';
import '../../widgets/payment_method_selector.dart';
import '../../data/collections.dart';
import '../../data/fields.dart';
import '../../data/activity_type.dart';
import '../../config/money.dart';
import '../../config/app_limits.dart';
import '../../theme/app_text.dart';
import '../../theme/app_dimens.dart';
import '../../theme/theme_context.dart';
import '../../ui/feedback/app_feedback.dart';
import '../../l10n/l10n.dart';
import '../../widgets/app_sheet.dart';
import '../../utils/subscription_guard.dart';
import '../../theme/app_layout.dart';
import '../../widgets/field_message_slot.dart';
import '../../widgets/phone_form/form_action_bar.dart';
import '../../widgets/phone_form/phone_discard_scope.dart';
import '../../widgets/phone_form/picker_sheet.dart';
import '../../utils/app_clock.dart';

class AddPaymentScreen extends StatefulWidget {
  final Client? preselectedClient;
  final String? debtDocId;
  final double? amountOwed;
  final String? facilityId;
  final bool isModal;
  // Only used when preselectedClient is null - lets the person recording
  // a payment pick which debtor it's for, scoped to clients who actually
  // have an outstanding balance (not every client in the system).
  final List<Client>? debtorClients;
  // Each debtor's total outstanding debt, keyed by clientId - shown
  // alongside their name in the picker so it's clear at a glance how
  // much each debtor owes while choosing who to record a payment for.
  final Map<String, double>? debtorBalances;
  // The debtor's total outstanding debt, shown in red beside their name at
  // the top. Passed by callers that pre-select a debtor and already know it;
  // in the pick-a-debtor flow it's looked up from [debtorBalances] for
  // whoever gets chosen. Unset for a payment against one specific debt,
  // which shows that debt's own "Amount owed" line instead.
  final double? totalOwed;

  /// Null: the app's own Firestore. Tests pass an in-memory one (PH2a).
  final FirebaseFirestore? firestore;

  const AddPaymentScreen({
    super.key,
    this.preselectedClient,
    this.debtDocId,
    this.amountOwed,
    this.facilityId,
    this.isModal = false,
    this.debtorClients,
    this.debtorBalances,
    this.totalOwed,
    this.firestore,
  });

  @override
  State<AddPaymentScreen> createState() => _AddPaymentScreenState();
}

class _AddPaymentScreenState extends State<AddPaymentScreen> {
  // Null widget.firestore: the app's own Firestore (PH2a seam).
  FirebaseFirestore get _db => widget.firestore ?? FirebaseFirestore.instance;

  bool _isSaving = false;
  Client? selectedClient;
  // The picker's own text box, captured so validation can see what was typed.
  TextEditingController? _debtorText;
  // True once Record has been pressed - from then on an empty or un-picked
  // debtor field is flagged too, not just a name nobody has.
  bool _attemptedSave = false;
  double amount = 0.0;
  String? paymentMethod;
  final _formKey = GlobalKey<FormState>();
  // The amount as typed (PH6: the discard check reads it).
  final TextEditingController _amountController = TextEditingController();

  bool get _isPhone => AppLayout.isPhone(context);

  /// PH6: something entered that leaving would lose.
  bool get _isDirty =>
      selectedClient?.id != widget.preselectedClient?.id || _amountController.text.isNotEmpty || paymentMethod != null;

  @override
  void initState() {
    super.initState();
    selectedClient = widget.preselectedClient;
  }

  @override
  void dispose() {
    _amountController.dispose();
    super.dispose();
  }

  /// The debtor's label, as the suggestion list shows it.
  String _debtorLabel(Client c) {
    final balance = widget.debtorBalances?[c.id];
    if (balance == null) return c.name;
    return '${Money.format(balance)} — ${c.name}';
  }

  /// PH6, a phone: the debtors as a picker sheet (search by name or phone).
  Future<void> _pickDebtorPhone(FormFieldState<Client> fieldState) async {
    final picked = await showPickerSheet<Client>(
      context,
      title: context.l10n.debtors_debtor,
      searchHint: context.l10n.debtors_debtorSearchHint,
      matches: (o, q) => o.value.phone.contains(q),
      options: [for (final c in widget.debtorClients!) PickerOption(c, _debtorLabel(c))],
    );
    if (picked == null || !mounted) return;
    setState(() => selectedClient = picked);
    fieldState.didChange(picked);
  }

  // Same matching the suggestion list uses: name contains it, or phone does.
  bool _hasDebtorMatching(String query) {
    final needle = query.trim().toLowerCase();
    return (widget.debtorClients ?? const <Client>[])
        .any((c) => c.name.toLowerCase().contains(needle) || c.phone.contains(needle));
  }

  /// What's wrong with the debtor field right now, in plain words - or null.
  ///
  /// This used to be a single "Select a debtor" no matter what had happened:
  /// nothing typed, a name that doesn't exist, or a real name that was typed
  /// but never picked from the list. Now each says what it is. While still
  /// typing only the clearest case is flagged (nobody by that name); after
  /// Record has been pressed ([afterSave]) an empty or un-picked field counts
  /// too.
  String? _debtorError(String rawText, {required bool afterSave}) {
    if (selectedClient != null) return null;
    final typed = rawText.trim();
    if (typed.isEmpty) return afterSave ? context.l10n.debtors_errChooseDebtor : null;
    if (typed.length >= 2 && !_hasDebtorMatching(typed)) return context.l10n.debtors_errNoMatch(typed);
    if (!afterSave) return null;
    if (typed.length < 2) return context.l10n.debtors_errTooShort;
    return context.l10n.debtors_errPickSuggestion;
  }

  // "Client: Juma Hassan  ·  Total owed: Tsh 150,000" - the amount in red so
  // it's the first thing noticed.
  Widget _buildClientHeader() {
    final client = selectedClient!;
    final owed = widget.totalOwed ?? widget.debtorBalances?[client.id];
    // Only when this person was picked from the list - a debtor that was
    // pre-selected by the screen that opened this isn't ours to swap.
    final canChange = widget.preselectedClient == null &&
        widget.debtorClients != null &&
        widget.debtorClients!.isNotEmpty;

    return Row(
      children: [
        Expanded(
          child: Text.rich(
            TextSpan(
              style: TextStyle(fontSize: AppFontSize.f16, color: context.colors.textPrimary),
              children: [
                TextSpan(text: context.l10n.debtors_clientLabel(client.name), style: const TextStyle(fontWeight: AppFontWeight.bold)),
                if (owed != null) ...[
                  TextSpan(text: '  ·  ${context.l10n.debtors_totalOwedLabel} ', style: TextStyle(fontSize: AppFontSize.f14, color: context.colors.textSoft)),
                  TextSpan(
                    text: Money.format(owed),
                    style: TextStyle(fontWeight: AppFontWeight.bold, color: context.colors.dangerAccent),
                  ),
                ],
              ],
            ),
          ),
        ),
        if (canChange)
          TextButton(
            onPressed: () => setState(() {
              selectedClient = null;
              _attemptedSave = false;
            }),
            child: Text(context.l10n.common_change),
          ),
      ],
    );
  }

  Future<void> _savePayment() async {
    if (_isSaving) return; // guards against a double-tap firing two saves at once
    if (!_attemptedSave) setState(() => _attemptedSave = true);
    if (!_formKey.currentState!.validate()) return;
    _formKey.currentState!.save();

    if (paymentMethod == null) {
      AppFeedback.warning(L10n.current.debtors_selectPaymentMethod);
      return;
    }

    setState(() => _isSaving = true);

    try {
      final facilityProvider =
          Provider.of<FacilityProvider>(context, listen: false);
      final authService = Provider.of<AuthService>(context, listen: false);
      final serviceProvider =
          Provider.of<ServiceProvider>(context, listen: false);

      final facilityId = widget.facilityId ?? facilityProvider.selectedFacility?['id'];
      if (facilityId == null) {
        AppFeedback.warning(L10n.current.common_noFacility);
        return;
      }

      final user = authService.getCurrentUser();
      if (user == null) {
        AppFeedback.warning(L10n.current.debtors_signInAgain);
        return;
      }

      if (selectedClient == null) {
        AppFeedback.warning(L10n.current.debtors_selectClient);
        return;
      }

      final debtRef = widget.debtDocId != null
          ? _db
              .collection(Collections.facilities)
              .doc(facilityId)
              .collection(Collections.debts)
              .doc(widget.debtDocId)
          : null;

      String? saleId;
      String? serviceId;
      Sale? sale;
      Service? service;

      if (debtRef != null) {
        final debtSnap = await debtRef.get();
        if (debtSnap.exists) {
          final data = debtSnap.data()!;
          saleId = data['saleId'] as String?;
          serviceId = data['serviceId'] as String?;
        }
      }

      if (saleId != null) {
        final saleSnap = await _db
            .collection(Collections.facilities)
            .doc(facilityId)
            .collection(Collections.sales)
            .doc(saleId)
            .get();
        if (saleSnap.exists && saleSnap.data() != null) {
          sale = Sale.fromFirestore(saleSnap.data()!, saleSnap.id);
        }
      }

      if (serviceId != null) {
        final serviceSnap = await _db
            .collection(Collections.facilities)
            .doc(facilityId)
            .collection(Collections.services)
            .doc(serviceId)
            .get();
        if (serviceSnap.exists && serviceSnap.data() != null) {
          service = Service.fromFirestore(serviceSnap.data()!, serviceSnap.id);
        }
      }

      final clientRef = _db
          .collection(Collections.facilities)
          .doc(facilityId)
          .collection(Collections.clients)
          .doc(selectedClient!.id);

      // Read what's needed to maintain oldestUnpaidDebtDate before the
      // batch below - only relevant if this payment fully settles the
      // specific debt being paid, and only actually changes anything if
      // that debt was the one holding the client's recorded oldest
      // date (some other, older debt may still remain untouched).
      DateTime? newOldestUnpaidDebtDate;
      var oldestUnpaidDebtDateChanged = false;
      if (debtRef != null) {
        final remainingCheck = (widget.amountOwed ?? 0) - amount;
        if (remainingCheck <= 0) {
          final clientDoc = await clientRef.get();
          final rawOldest = clientDoc.data()?['oldestUnpaidDebtDate'];
          final currentOldest = rawOldest is Timestamp ? rawOldest.toDate() : null;
          if (currentOldest != null) {
            final thisDebtDoc = await debtRef.get();
            final rawThis = thisDebtDoc.data()?['timestamp'];
            final thisDebtTimestamp = rawThis is Timestamp ? rawThis.toDate() : null;
            if (thisDebtTimestamp != null && thisDebtTimestamp.isAtSameMomentAs(currentOldest)) {
              final remainingSnap = await _db
                  .collection(Collections.facilities)
                  .doc(facilityId)
                  .collection(Collections.debts)
                  .where('clientId', isEqualTo: selectedClient!.id)
                  .orderBy('timestamp')
                  .limit(AppLimits.moreThanOneCheck)
                  .get();
              final remainingDocs = remainingSnap.docs.where((d) => d.id != debtRef.id).toList();
              final nextTs = remainingDocs.isEmpty ? null : remainingDocs.first.data()['timestamp'];
              newOldestUnpaidDebtDate = nextTs is Timestamp ? nextTs.toDate() : null;
              oldestUnpaidDebtDateChanged = true;
            }
          }
        }
      }

      final batch = _db.batch();

      final paymentRef = _db
          .collection(Collections.facilities)
          .doc(facilityId)
          .collection(Collections.payments)
          .doc();

      final List<Map<String, dynamic>> items = [];
      if (sale != null) {
        items.addAll(sale.items.map((i) => {
              ...i.toMap(),
              'serviceName': service?.name ?? 'N/A',
              'category': service?.category ?? 'N/A',
            }));
      } else if (service != null) {
        items.add({
          'serviceName': service.name,
          'category': service.category,
          'totalAmount': service.totalAmount,
          'totalPaid': service.totalPaid,
        });
      }

      batch.set(paymentRef, {
        'clientId': selectedClient!.id,
        // Stored directly on the payment document too - previously
        // missing here, which meant this entry could only ever be
        // matched by clientId, not shown or searched by name. That
        // specifically caused a real bug: the Payments screen, when
        // opened from a debtor's card, pre-fills its search box with
        // the client's name, and a payment missing this field would
        // silently fail that text match even though its clientId was
        // correct - so a later repayment could disappear from view
        // entirely while an earlier one (saved before this field was
        // added) still showed.
        'clientName': selectedClient!.name,
        'clientNameLower': selectedClient!.name.toLowerCase(),
        'debtId': widget.debtDocId,
        'saleId': sale?.id,
        'serviceId': service?.id,
        'items': items,
        'amount': amount,
        'timestamp': FieldValue.serverTimestamp(),
        'paidById': user.uid,
        'source': 'debt_repayment',
        'paymentMethod': paymentMethod,
      });

      // BE1b-1: the payment's id goes on the client, in the same batch. The
      // rules lower a client's balance (and a debt) for a non-admin only
      // with a payment created in this write, and this is how they find it
      // (firestore.rules isBalanceDownOnlyByPayment).
      batch.update(clientRef, {
        'balance': FieldValue.increment(-amount),
        'lastPaymentId': paymentRef.id,
      });
      if (oldestUnpaidDebtDateChanged) {
        batch.set(
          clientRef,
          {
            'oldestUnpaidDebtDate':
                newOldestUnpaidDebtDate != null ? Timestamp.fromDate(newOldestUnpaidDebtDate) : null,
          },
          SetOptions(merge: true),
        );
      }

      if (debtRef != null) {
        final remaining = (widget.amountOwed ?? 0) - amount;
        if (remaining <= 0) {
          batch.delete(debtRef);
        } else {
          batch.update(debtRef, {'amountOwed': remaining});
        }
      }

      if (sale != null) {
        final updatedSale = sale.applyPayment(amount);
        final saleRef = _db
            .collection(Collections.facilities)
            .doc(facilityId)
            .collection(Collections.sales)
            .doc(updatedSale.id);
        batch.update(saleRef, updatedSale.toMap());
      }

      if (service != null) {
        final updatedService = service.copyWith(
          totalPaid: service.totalPaid + amount,
          updatedAt: AppClock.now(),
        );
        final serviceRef = _db
            .collection(Collections.facilities)
            .doc(facilityId)
            .collection(Collections.services)
            .doc(updatedService.id);
        batch.update(serviceRef, updatedService.toMap());

        // ✅ Live update totalServiceProfit in ServiceProvider
        serviceProvider.updateLocalService(updatedService);
      }

      await batch.commit();

      final userInfo = await ActivityLogger.getCurrentUserInfo();
      await ActivityLogger.logActivity(
        facilityId: facilityId,
        userId: userInfo[Fields.userId]!,
        userName: userInfo['userName'],
        actionType: ActivityType.debtors.key,
        description: 'Recorded payment of ${Money.saved(amount)} from ${selectedClient!.name}',
      );

      if (!mounted) return;
      AppFeedback.success(L10n.current.debtors_paymentRecorded(Money.format(amount), selectedClient!.name));
      if (mounted) Navigator.pop(context, true);
    } catch (e, st) {
      AppFeedback.error(L10n.current.debtors_paymentSaveFailed, error: e, stackTrace: st);
    } finally {
      if (mounted) setState(() => _isSaving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final scaffold = Scaffold(
      backgroundColor: context.colors.background,
      appBar: PreferredSize(
        preferredSize: const Size.fromHeight(64),
        child: Container(
          color: context.colors.brandSurface,
          padding: const EdgeInsets.symmetric(horizontal: AppSpacing.s20),
          child: SafeArea(
            bottom: false,
            child: Row(
              children: [
                Icon(Icons.payments_outlined, color: context.colors.onBrandSurface, size: AppIconSize.i22),
                const SizedBox(width: AppSpacing.s12),
                Expanded(
                  child: Text(context.l10n.debtors_recordPayment,
                      style: TextStyle(color: context.colors.onBrandSurface, fontWeight: AppFontWeight.bold, fontSize: AppFontSize.f18)),
                ),
                if (widget.isModal)
                  IconButton(
                    icon: Icon(Icons.close, color: context.colors.onBrandSurface),
                    tooltip: context.l10n.common_close,
                    onPressed: () => Navigator.of(context).pop(),
                  )
                else
                  BackButton(color: context.colors.onBrandSurface),
              ],
            ),
          ),
        ),
      ),
      body: Padding(
        padding: const EdgeInsets.all(AppSpacing.s16),
        child: Form(
          key: _formKey,
          child: ListView(
            children: [
              if (selectedClient != null)
                _buildClientHeader()
              else if (widget.debtorClients != null && widget.debtorClients!.isNotEmpty)
                FormField<Client>(
                  validator: (_) => _debtorError(_debtorText?.text ?? '', afterSave: true),
                  builder: (fieldState) {
                    return Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        // PH6, a phone: a field that opens the debtors as a
                        // sheet; its message replaces the helper in its line.
                        if (_isPhone)
                          TextField(
                            readOnly: true,
                            onTap: () => _pickDebtorPhone(fieldState),
                            style: const TextStyle(fontSize: PhoneFormMetrics.body),
                            decoration: InputDecoration(
                              labelText: context.l10n.debtors_debtor,
                              hintText: context.l10n.debtors_debtorSearchHint,
                              // The helper, or the message in its place, in a
                              // line as tall as the longest (G5).
                              helper: FieldMessageSlot(
                                message: fieldState.errorText ?? context.l10n.debtors_debtorHelper,
                                reserve: [
                                  context.l10n.debtors_debtorHelper,
                                  context.l10n.debtors_errChooseDebtor,
                                ],
                                style: TextStyle(
                                  fontSize: PhoneFormMetrics.error,
                                  color: fieldState.errorText == null ? context.colors.textMuted : context.colors.danger,
                                ),
                              ),
                              enabledBorder: OutlineInputBorder(
                                borderSide: BorderSide(
                                    color: fieldState.errorText == null ? context.colors.border : context.colors.danger),
                              ),
                              suffixIcon: const Icon(Icons.expand_more),
                            ),
                          )
                        else
                        Autocomplete<Client>(
                          displayStringForOption: (c) {
                            final balance = widget.debtorBalances?[c.id];
                            if (balance == null) return c.name;
                            return '${Money.format(balance)} \u2014 ${c.name}';
                          },
                          optionsBuilder: (textEditingValue) {
                            final q = textEditingValue.text.trim().toLowerCase();
                            if (q.length < 2) return const Iterable<Client>.empty();
                            return widget.debtorClients!.where(
                                (c) => c.name.toLowerCase().contains(q) || c.phone.contains(q));
                          },
                          onSelected: (client) {
                            setState(() => selectedClient = client);
                            fieldState.didChange(client);
                          },
                          fieldViewBuilder: (context, controller, focusNode, onFieldSubmitted) {
                            _debtorText = controller;
                            // Listens to the text so "no debtor found" appears
                            // as soon as it's true, not only after Record.
                            return ValueListenableBuilder<TextEditingValue>(
                              valueListenable: controller,
                              builder: (context, value, _) {
                                return TextField(
                                  controller: controller,
                                  focusNode: focusNode,
                                  decoration: InputDecoration(
                                    labelText: context.l10n.debtors_debtor,
                                    hintText: context.l10n.debtors_debtorSearchHint,
                                    // Why a name might be missing: only people
                                    // who owe something are in this list.
                                    helperText: context.l10n.debtors_debtorHelper,
                                    border: const OutlineInputBorder(),
                                    errorText: _debtorError(value.text, afterSave: _attemptedSave),
                                    errorMaxLines: 2,
                                  ),
                                );
                              },
                            );
                          },
                        ),
                      ],
                    );
                  },
                ),
              const SizedBox(height: AppSpacing.s16),
              if (widget.amountOwed != null)
                Text(
                  context.l10n.debtors_amountOwed(Money.format(widget.amountOwed!)),
                  style: TextStyle(fontSize: AppFontSize.f14, color: context.colors.dangerAccent),
                ),
              const SizedBox(height: AppSpacing.s12),
              TextFormField(
                controller: _amountController,
                decoration: InputDecoration(
                  labelText: context.l10n.debtors_paymentAmount,
                  border: const OutlineInputBorder(),
                  // PH6, a phone: the line under the field is kept, so a
                  // message does not move the form.
                  helperText: _isPhone ? ' ' : null,
                ),
                textInputAction: _isPhone ? TextInputAction.done : null,
                keyboardType: TextInputType.number,
                inputFormatters: [FilteringTextInputFormatter.digitsOnly, ThousandsSeparatorInputFormatter()],
                validator: (val) {
                  if (val == null || val.trim().isEmpty) return context.l10n.debtors_errEnterAmount;
                  final parsed = parseThousands(val);
                  if (parsed <= 0) return context.l10n.debtors_errValidAmount;
                  if (widget.amountOwed != null && parsed > widget.amountOwed!) {
                    return context.l10n.debtors_errMoreThanOwed;
                  }
                  final selectedBalance = (selectedClient != null && widget.debtorBalances != null)
                      ? widget.debtorBalances![selectedClient!.id]
                      : null;
                  if (widget.amountOwed == null && selectedBalance != null && parsed > selectedBalance) {
                    return context.l10n.debtors_errMoreThanTotal;
                  }
                  return null;
                },
                onSaved: (val) => amount = parseThousands(val ?? ''),
              ),
              const SizedBox(height: AppSpacing.s20),
              PaymentMethodSelector(
                value: paymentMethod,
                activeColor: context.colors.primary,
                onChanged: (method) => setState(() => paymentMethod = method),
              ),
            ],
          ),
        ),
      ),
      bottomNavigationBar: _isPhone
          ? FormActionBar(
              primaryLabel: context.l10n.debtors_savePayment,
              primaryIcon: Icons.payments_outlined,
              onPrimary: _savePayment,
              busy: _isSaving,
              secondaryLabel: context.l10n.common_cancel,
              onSecondary: () => Navigator.of(context).maybePop(),
            )
          : _buildFooter(),
    );
    // PH6, a phone: leaving after typing asks; a tap outside a field closes
    // the keyboard. Elsewhere today's form.
    if (!_isPhone) return scaffold;
    return PhoneDiscardScope(kind: 'payment', isDirty: () => _isDirty, child: closeKeyboardOnTapOutside(context, scaffold));
  }

  Widget _buildFooter() {
    return Container(
      padding: EdgeInsets.fromLTRB(
          AppSpacing.s20, AppSpacing.s14, AppSpacing.s20, AppSpacing.s14 + MediaQuery.of(context).padding.bottom),
      decoration: BoxDecoration(
        color: context.colors.surface,
        border: Border(top: BorderSide(color: context.colors.textHint.withValues(alpha: AppAlpha.a15))),
      ),
      child: Row(
        mainAxisAlignment: MainAxisAlignment.spaceBetween,
        children: [
          OutlinedButton.icon(
            icon: const Icon(Icons.close, size: AppIconSize.i16),
            label: Text(context.l10n.common_cancel),
            style: OutlinedButton.styleFrom(
              foregroundColor: context.colors.textPrimary,
              side: BorderSide(color: context.colors.textHint.withValues(alpha: AppAlpha.a40)),
              padding: const EdgeInsets.symmetric(horizontal: AppSpacing.s20, vertical: AppSpacing.s12),
              shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(AppRadius.r10)),
            ),
            onPressed: _isSaving ? null : () => Navigator.of(context).pop(),
          ),
          ElevatedButton(
            onPressed: _isSaving ? null : _savePayment,
            style: ElevatedButton.styleFrom(
              backgroundColor: context.colors.primary,
              foregroundColor: context.colors.onPrimary,
              disabledBackgroundColor: context.colors.primary.withValues(alpha: AppAlpha.a50),
              padding: const EdgeInsets.symmetric(horizontal: AppSpacing.s22, vertical: AppSpacing.s12),
              shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(AppRadius.r10)),
            ),
            child: _isSaving
                ? SizedBox(
                    width: 18,
                    height: 18,
                    child: CircularProgressIndicator(strokeWidth: 2, color: context.colors.onPrimary),
                  )
                : Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      const Icon(Icons.payments_outlined, size: AppIconSize.i16),
                      const SizedBox(width: AppSpacing.s8),
                      Text(context.l10n.debtors_savePayment),
                    ],
                  ),
          ),
        ],
      ),
    );
  }
}

/// Shows AddPaymentScreen as a centered dialog on wide/desktop screens,
/// or a full-screen push on narrow ones - same modal-on-desktop pattern
/// as every other Add/Edit screen in the app. Returns the same bool?
/// result AddPaymentScreen itself pops with, so callers can tell
/// whether a payment was actually recorded.
Future<bool?> showAddPaymentScreen(
  BuildContext context, {
  Client? preselectedClient,
  String? debtDocId,
  double? amountOwed,
  String? facilityId,
  List<Client>? debtorClients,
  Map<String, double>? debtorBalances,
  double? totalOwed,
}) async {
  // Through the locked-facility guard (PH6 finding a): every entry point,
  // at every width, gets the friendly locked message and no form.
  bool? result;
  await navigateOrShowLockedDialog(
    context,
    const AddPaymentScreen(),
    onNavigate: () async => result = await showAdaptiveForm<bool>(
      context,
      barrierLabel: context.l10n.debtors_recordPayment,
      builder: (isModal) => AddPaymentScreen(
        preselectedClient: preselectedClient,
        debtDocId: debtDocId,
        amountOwed: amountOwed,
        facilityId: facilityId,
        debtorClients: debtorClients,
        debtorBalances: debtorBalances,
        totalOwed: totalOwed,
        isModal: isModal,
      ),
    ),
  );
  return result;
}
