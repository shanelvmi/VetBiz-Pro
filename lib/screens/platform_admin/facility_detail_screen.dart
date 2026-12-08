import 'package:flutter/material.dart';
import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:cloud_functions/cloud_functions.dart';
import '../../services/facility_deletion_service.dart';
import '../../services/membership_service.dart' show kMembershipFunctionsRegion;
import '../../widgets/deletion_progress_dialog.dart';

import '../../utils/subscription_status_utils.dart';
import '../../constants/subscription_plans.dart';
import '../../data/collections.dart';
import '../../data/fields.dart';
import '../../config/money.dart';
import '../../config/app_limits.dart';
import '../../config/app_date_format.dart';
import '../../theme/app_text.dart';
import '../../theme/app_dimens.dart';
import '../../theme/theme_context.dart';
import '../../ui/feedback/app_feedback.dart';
import '../../utils/app_clock.dart';
import '../../utils/summary_day_key.dart';
import '../../config/app_ranges.dart';

class FacilityDetailScreen extends StatefulWidget {
  final String facilityId;
  const FacilityDetailScreen({super.key, required this.facilityId});

  @override
  State<FacilityDetailScreen> createState() => _FacilityDetailScreenState();
}

class _FacilityDetailScreenState extends State<FacilityDetailScreen> {

  ButtonStyle get _accentButtonStyle => ButtonStyle(
        backgroundColor: WidgetStateProperty.resolveWith<Color>((states) {
          if (states.contains(WidgetState.hovered)) return context.colors.accent;
          return context.colors.primary;
        }),
        foregroundColor: WidgetStateProperty.all(context.colors.onPrimary),
      );

  /// Manual override - for payments collected outside the normal
  /// submission flow (cash handed to you directly, a bank transfer you
  /// can already see cleared, etc.), for correcting a mistake, or for
  /// granting a facility free access for a custom number of days. Writes
  /// straight onto the facility document, same fields the normal
  /// approval flow writes - nothing else in the app needs to know this
  /// didn't go through a submission.
  Future<void> _manualOverride(BuildContext context, Map<String, dynamic> facilityData) async {
    final plans = await loadSubscriptionPlans();
    if (!context.mounted) return;
    SubscriptionPlan selectedPlan = plans[2];
    bool isFree = false;
    final freeDaysController = TextEditingController(text: '30');

    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) => StatefulBuilder(
        builder: (context, setDialogState) => AlertDialog(
          title: const Text('Manual Subscription Update'),
          content: SingleChildScrollView(
            child: RadioGroup<String>(
              groupValue: isFree ? 'free' : selectedPlan.id,
              // A plan id picks that plan; 'free' switches to free days.
              onChanged: (value) {
                if (value == null) return;
                setDialogState(() {
                  if (value == 'free') {
                    isFree = true;
                  } else {
                    isFree = false;
                    selectedPlan = plans.firstWhere((p) => p.id == value);
                  }
                });
              },
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  const Text('Use this for payments collected outside the app, or to grant free access.'),
                  const SizedBox(height: AppSpacing.s12),
                  ...plans.map((plan) {
                    return RadioListTile<String>(
                      contentPadding: EdgeInsets.zero,
                      title: Text('${plan.label} - ${Money.format(plan.priceTsh)}'),
                      value: plan.id,
                      activeColor: context.colors.primary,
                    );
                  }),
                  RadioListTile<String>(
                    contentPadding: EdgeInsets.zero,
                    title: const Text('Free (custom number of days)'),
                    value: 'free',
                    activeColor: context.colors.primary,
                  ),
                  if (isFree)
                    Padding(
                      padding: const EdgeInsets.only(left: AppSpacing.s32, top: AppSpacing.s4, bottom: AppSpacing.s4),
                      child: TextField(
                        controller: freeDaysController,
                        keyboardType: TextInputType.number,
                        cursorColor: context.colors.primary,
                        decoration: const InputDecoration(
                          labelText: 'Number of free days',
                          isDense: true,
                          border: OutlineInputBorder(),
                        ),
                      ),
                    ),
                  if (!isFree && selectedPlan.priceTsh <= 0)
                    Padding(
                      padding: const EdgeInsets.only(top: AppSpacing.s8),
                      child: Text(
                        'Pricing for this plan is not available right now.',
                        style: TextStyle(fontSize: AppFontSize.f12_5, color: context.colors.textSoft),
                      ),
                    ),
                ],
              ),
            ),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(context, false),
              style: TextButton.styleFrom(foregroundColor: context.colors.primary),
              child: const Text('Cancel'),
            ),
            ElevatedButton(
              onPressed: (!isFree && selectedPlan.priceTsh <= 0) ? null : () => Navigator.pop(context, true),
              style: _accentButtonStyle,
              child: const Text('Apply'),
            ),
          ],
        ),
      ),
    );

    if (confirmed != true) return;

    int durationDays;
    double priceForRecord;
    String planIdForRecord;
    String planLabelForRecord;

    if (isFree) {
      durationDays = int.tryParse(freeDaysController.text.trim()) ?? 0;
      if (durationDays <= 0) {
        AppFeedback.warning('Enter a valid number of days');
        return;
      }
      priceForRecord = 0;
      planIdForRecord = 'free';
      planLabelForRecord = 'Free ($durationDays days)';
    } else {
      durationDays = selectedPlan.durationDays;
      priceForRecord = selectedPlan.priceTsh;
      planIdForRecord = selectedPlan.id;
      planLabelForRecord = selectedPlan.label;
    }

    final currentExpires = facilityData['subscriptionExpiresAt'];
    final currentExpiresDate = currentExpires is Timestamp ? currentExpires.toDate() : null;
    final now = AppClock.now();
    final base = (currentExpiresDate != null && currentExpiresDate.isAfter(now)) ? currentExpiresDate : now;
    final newExpiryDate = base.add(Duration(days: durationDays));
    // Always the end of that day, not the exact time-of-day this
    // manual update happened to be applied at - same rule as the
    // automated approval flows, so a manually-granted period behaves
    // identically to one that came through normal payment review.
    final newExpiry =
        DateTime(newExpiryDate.year, newExpiryDate.month, newExpiryDate.day, 23, 59, 59);

    final admin = FirebaseAuth.instance.currentUser;

    await FirebaseFirestore.instance.collection(Collections.facilities).doc(widget.facilityId).set({
      'subscriptionPlan': planIdForRecord,
      'subscriptionExpiresAt': Timestamp.fromDate(newExpiry),
      'lastPaymentAt': FieldValue.serverTimestamp(),
      // 0 for free grants, so "Revenue This Month" on the Overview tab
      // never gets inflated by a facility that didn't actually pay.
      'lastPaymentAmount': priceForRecord,
      'lastManualOverrideBy': admin?.email ?? admin?.uid ?? 'Unknown',
    }, SetOptions(merge: true));

    AppFeedback.success('Updated ($planLabelForRecord) - now runs until ${AppDateFormat.date.format(newExpiry)}');
  }

  bool _isDeleting = false;
  bool _isRebuilding = false;

  /// BE1c-2a: counts this facility's products and clients again on the
  /// server (rebuildFacilityCounters, Platform Admin only) - the counters
  /// the Facilities screen, the Dashboard and the Clients cards read. A
  /// repair for a counter that looks wrong; counting is otherwise automatic.
  Future<void> _rebuildCounters() async {
    setState(() => _isRebuilding = true);
    try {
      final result = await FirebaseFunctions.instanceFor(region: kMembershipFunctionsRegion)
          .httpsCallable('rebuildFacilityCounters')
          .call({'facilityId': widget.facilityId});
      final data = Map<String, dynamic>.from(result.data as Map);
      final products = Map<String, dynamic>.from(data['products'] as Map);
      final clients = Map<String, dynamic>.from(data['clients'] as Map);
      AppFeedback.success('Counters rebuilt: ${products['total']} products, ${clients['total']} clients');
    } catch (e, st) {
      AppFeedback.error("Couldn't rebuild the counters", error: e, stackTrace: st);
    } finally {
      if (mounted) setState(() => _isRebuilding = false);
    }
  }

  bool _isRebuildingInsights = false;
  bool _isCheckingCounters = false;

  /// BE1c-2b: counts this facility's Insights breakdowns again for Insights'
  /// window, the last 30 days (rebuildInsightsDays, Platform Admin only). A
  /// day the breakdowns can't answer (summarised before them) is read raw
  /// by the app, so this changes no figure: it makes those days cheap again.
  Future<void> _rebuildInsights() async {
    setState(() => _isRebuildingInsights = true);
    try {
      final now = AppClock.now();
      final today = DateTime(now.year, now.month, now.day);
      final result = await FirebaseFunctions.instanceFor(region: kMembershipFunctionsRegion)
          .httpsCallable('rebuildInsightsDays')
          .call({
        'facilityId': widget.facilityId,
        'from': summaryDayKey(today.subtract(AppRanges.day * (AppRanges.month.inDays - 1))),
        'to': summaryDayKey(today),
      });
      final days = (Map<String, dynamic>.from(result.data as Map)['days'] as List).length;
      AppFeedback.success('Insights rebuilt: $days days');
    } catch (e, st) {
      AppFeedback.error("Couldn't rebuild the Insights days", error: e, stackTrace: st);
    } finally {
      if (mounted) setState(() => _isRebuildingInsights = false);
    }
  }

  /// BE1c-2b: what last night's counter check (recordDailySnapshots) found
  /// for this facility (getCounterCheck: the job document is server-only).
  /// A mismatch is only reported; Rebuild counters repairs it.
  Future<void> _showCounterCheck() async {
    setState(() => _isCheckingCounters = true);
    try {
      final result = await FirebaseFunctions.instanceFor(region: kMembershipFunctionsRegion)
          .httpsCallable('getCounterCheck')
          .call({'facilityId': widget.facilityId});
      final data = Map<String, dynamic>.from(result.data as Map);
      final day = data['day'] ?? 'never';
      final mismatch = data['mismatch'] as Map?;
      if (data['checked'] != true) {
        AppFeedback.info('Counter check (night of $day): not checked yet');
      } else if (mismatch == null) {
        AppFeedback.success('Counter check (night of $day): the counters agree');
      } else {
        final parts = [
          for (final kind in ['products', 'clients'])
            if (mismatch[kind] is Map) '$kind counter ${(mismatch[kind] as Map)['counter']}, counted ${(mismatch[kind] as Map)['counted']}',
        ];
        AppFeedback.warning('Counter check (night of $day): mismatch', detail: parts.join('; '));
      }
    } catch (e, st) {
      AppFeedback.error("Couldn't read the counter check", error: e, stackTrace: st);
    } finally {
      if (mounted) setState(() => _isCheckingCounters = false);
    }
  }

  /// Permanently deletes this facility - every business record, and the
  /// facility itself, plus removing it from every user (admin or
  /// assistant) who currently has it. Requires typing the facility's
  /// exact name to confirm, not just a generic word, so there's no
  /// ambiguity about which facility is actually being deleted when a
  /// Platform Admin is working across many of them.
  Future<void> _deleteFacility(BuildContext context, String facilityName) async {
    final controller = TextEditingController();

    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => StatefulBuilder(
        builder: (dialogContext, setDialogState) {
          final matches = controller.text.trim() == facilityName;
          return AlertDialog(
            title: const Text('Delete Facility'),
            content: SingleChildScrollView(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  const Text(
                    'This permanently deletes every sale, product, client, service, '
                    'transaction, and record for this facility, and removes it from '
                    'every admin or assistant currently assigned to it. This cannot '
                    'be undone.',
                  ),
                  const SizedBox(height: AppSpacing.s16),
                  Text('Type "$facilityName" to confirm:', style: const TextStyle(fontWeight: AppFontWeight.bold)),
                  const SizedBox(height: AppSpacing.s8),
                  TextField(
                    controller: controller,
                    autofocus: true,
                    onChanged: (_) => setDialogState(() {}),
                    decoration: InputDecoration(
                      hintText: facilityName,
                      focusedBorder: UnderlineInputBorder(borderSide: BorderSide(color: context.colors.dangerAccent)),
                    ),
                  ),
                ],
              ),
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.pop(dialogContext, false),
                style: TextButton.styleFrom(foregroundColor: context.colors.primary),
                child: const Text('Cancel'),
              ),
              ElevatedButton(
                onPressed: matches ? () => Navigator.pop(dialogContext, true) : null,
                style: ElevatedButton.styleFrom(backgroundColor: context.colors.dangerAccent, foregroundColor: context.colors.onPrimary),
                child: const Text('Delete Permanently'),
              ),
            ],
          );
        },
      ),
    );

    if (confirmed != true) return;
    if (!context.mounted) return;

    setState(() => _isDeleting = true);

    try {
      // BE1b-3: the server deletes in pieces (africa-south1); this calls it
      // until it says done, showing the running total. The operator console
      // stays English (spec 2.8).
      await runWithDeletionProgress<int>(
        context,
        title: 'Deleting $facilityName',
        label: (n) => n == 1 ? '1 record removed so far...' : '$n records removed so far...',
        note: 'Keep this page open until it finishes. If it stops, delete again and it carries on where it stopped.',
        work: (onProgress) => FacilityDeletionService().run(FacilityDeletionJob.deleteAny, widget.facilityId, onProgress: onProgress),
      );

      AppFeedback.success('$facilityName has been deleted');
      if (context.mounted) Navigator.pop(context);
    } on FacilityDeletionFailed catch (e, st) {
      if (context.mounted) {
        setState(() => _isDeleting = false);
        AppFeedback.error("Couldn't delete the facility",
            detail: 'Stopped partway: ${e.removed} records were removed (failed at ${e.step}, ${e.code}). '
                'Delete again to carry on where it stopped.',
            error: e,
            stackTrace: st);
      }
    } on FirebaseFunctionsException catch (e, st) {
      if (context.mounted) {
        setState(() => _isDeleting = false);
        // FriendlyError shows the server's own message (written for people)
        // as the second line, as this used to show it on its own.
        AppFeedback.error("Couldn't delete the facility", error: e, stackTrace: st);
      }
    } catch (e, st) {
      if (context.mounted) {
        setState(() => _isDeleting = false);
        AppFeedback.error("Couldn't delete the facility", error: e, stackTrace: st);
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(
        title: const Text('Facility Details'),
        centerTitle: true,
        backgroundColor: context.colors.brandSurface,
        foregroundColor: context.colors.onBrandSurface,
      ),
      body: StreamBuilder<DocumentSnapshot>(
        stream: FirebaseFirestore.instance.collection(Collections.facilities).doc(widget.facilityId).snapshots(),
        builder: (context, snapshot) {
          if (snapshot.connectionState == ConnectionState.waiting) {
            return const Center(child: CircularProgressIndicator());
          }
          if (!snapshot.hasData || !snapshot.data!.exists) {
            return const Center(child: Text('Facility not found.'));
          }

          final data = snapshot.data!.data() as Map<String, dynamic>;
          final expiresAtField = data['subscriptionExpiresAt'];
          final expiresAt = expiresAtField is Timestamp ? expiresAtField.toDate() : null;
          final trialExpiresAtField = data['trialExpiresAt'];
          final trialExpiresAt = trialExpiresAtField is Timestamp ? trialExpiresAtField.toDate() : null;
          final status = computeSubscriptionStatus(expiresAt, trialExpiresAt);
          final createdAtField = data[Fields.createdAt];
          final createdAt = createdAtField is Timestamp ? createdAtField.toDate() : null;

          return Center(
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 700),
              child: ListView(
                padding: const EdgeInsets.all(AppSpacing.s16),
                children: [
                  Text(data['name'] ?? 'Unnamed facility', style: const TextStyle(fontSize: AppFontSize.f20, fontWeight: AppFontWeight.bold)),
                  Text(data['type'] ?? '', style: TextStyle(color: context.colors.textMuted)),
                  if (data['createdBy'] != null)
                    FutureBuilder<DocumentSnapshot>(
                      future: FirebaseFirestore.instance.collection(Collections.users).doc(data['createdBy'] as String).get(),
                      builder: (context, ownerSnap) {
                        final ownerData = ownerSnap.data?.data() as Map<String, dynamic>?;
                        final ownerName = ownerData?['fullName'] as String?;
                        if (ownerName == null || ownerName.isEmpty) return const SizedBox.shrink();
                        return Text('Owner: $ownerName', style: TextStyle(color: context.colors.textMuted));
                      },
                    ),
                  const SizedBox(height: AppSpacing.s16),
                  Card(
                    child: Padding(
                      padding: const EdgeInsets.all(AppSpacing.s14),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text('Status: ${subscriptionStatusLabel(status)}',
                              style: const TextStyle(fontWeight: AppFontWeight.bold)),
                          if (expiresAt != null)
                            Text('Expires: ${AppDateFormat.date.format(expiresAt)}'),
                          if (createdAt != null)
                            Text('Signed up: ${AppDateFormat.date.format(createdAt)}',
                                style: const TextStyle(fontSize: AppFontSize.f12)),
                          if (data['lastPaymentAmount'] != null)
                            Text('Last payment: ${Money.format(data['lastPaymentAmount'])}'),
                        ],
                      ),
                    ),
                  ),
                  const SizedBox(height: AppSpacing.s12),
                  ElevatedButton.icon(
                    onPressed: () => _manualOverride(context, data),
                    icon: const Icon(Icons.edit_calendar),
                    label: const Text('Manual Subscription Update'),
                    style: _accentButtonStyle,
                  ),
                  const SizedBox(height: AppSpacing.s24),
                  const Text('Payment History', style: TextStyle(fontWeight: AppFontWeight.bold, fontSize: AppFontSize.f15)),
                  const SizedBox(height: AppSpacing.s8),
                  StreamBuilder<QuerySnapshot>(
                    stream: FirebaseFirestore.instance
                        .collection(Collections.facilities)
                        .doc(widget.facilityId)
                        .collection(Collections.paymentSubmissions)
                        .orderBy('submittedAt', descending: true)
                        .limit(AppLimits.facilityPaymentHistory)
                        .snapshots(),
                    builder: (context, subSnapshot) {
                      final subDocs = subSnapshot.data?.docs ?? [];
                      if (subDocs.isEmpty) {
                        return Text('No submissions yet.', style: TextStyle(color: context.colors.textMuted));
                      }
                      return Column(
                        children: subDocs.map((doc) {
                          final subData = doc.data() as Map<String, dynamic>;
                          final submittedAt = subData['submittedAt'] is Timestamp
                              ? (subData['submittedAt'] as Timestamp).toDate()
                              : null;
                          return Card(
                            margin: const EdgeInsets.only(bottom: AppSpacing.s6),
                            child: ListTile(
                              dense: true,
                              title: Text('${subData['planLabel'] ?? ''} - ${Money.formatStored(subData['amount'] ?? 0)}'),
                              subtitle: Text(
                                '${subData['method'] ?? ''}'
                                '${submittedAt != null ? ' - ${AppDateFormat.date.format(submittedAt)}' : ''}',
                                style: const TextStyle(fontSize: AppFontSize.f12),
                              ),
                              trailing: Text(
                                (subData[Fields.status] as String? ?? '').toUpperCase(),
                                style: const TextStyle(fontSize: AppFontSize.f11, fontWeight: AppFontWeight.bold),
                              ),
                            ),
                          );
                        }).toList(),
                      );
                    },
                  ),
                  const SizedBox(height: AppSpacing.s24),
                  const Text('Counters', style: TextStyle(fontWeight: AppFontWeight.bold, fontSize: AppFontSize.f15)),
                  const SizedBox(height: AppSpacing.s8),
                  Text(
                    'The product and client counts the facility\'s screens read. Kept automatically; rebuild them only if they look wrong.',
                    style: TextStyle(color: context.colors.textMuted, fontSize: AppFontSize.f12_5),
                  ),
                  const SizedBox(height: AppSpacing.s12),
                  // BE1c-2b: beside it, last night's check and the Insights
                  // days' rebuild.
                  Wrap(
                    spacing: AppSpacing.s8,
                    runSpacing: AppSpacing.s8,
                    children: [
                      OutlinedButton.icon(
                        key: const ValueKey('platform-rebuildCounters'),
                        onPressed: _isRebuilding ? null : _rebuildCounters,
                        icon: const Icon(Icons.calculate_outlined),
                        label: Text(_isRebuilding ? 'Rebuilding...' : 'Rebuild counters'),
                      ),
                      OutlinedButton.icon(
                        key: const ValueKey('platform-counterCheck'),
                        onPressed: _isCheckingCounters ? null : _showCounterCheck,
                        icon: const Icon(Icons.fact_check_outlined),
                        label: Text(_isCheckingCounters ? 'Reading...' : 'Last counter check'),
                      ),
                      OutlinedButton.icon(
                        key: const ValueKey('platform-rebuildInsights'),
                        onPressed: _isRebuildingInsights ? null : _rebuildInsights,
                        icon: const Icon(Icons.insights_outlined),
                        label: Text(_isRebuildingInsights ? 'Rebuilding...' : 'Rebuild Insights (30 days)'),
                      ),
                    ],
                  ),
                  const SizedBox(height: AppSpacing.s32),
                  Divider(color: context.colors.dangerAccent),
                  const SizedBox(height: AppSpacing.s8),
                  Text('Danger Zone', style: TextStyle(fontWeight: AppFontWeight.bold, fontSize: AppFontSize.f15, color: context.colors.dangerAccent)),
                  const SizedBox(height: AppSpacing.s8),
                  Text(
                    'Permanently deletes this facility and every record in it - sales, products, clients, and more. This cannot be undone.',
                    style: TextStyle(color: context.colors.textMuted, fontSize: AppFontSize.f12_5),
                  ),
                  const SizedBox(height: AppSpacing.s12),
                  OutlinedButton.icon(
                    onPressed: _isDeleting ? null : () => _deleteFacility(context, data['name'] ?? 'this facility'),
                    icon: _isDeleting
                        ? SizedBox(
                            width: 16,
                            height: 16,
                            child: CircularProgressIndicator(strokeWidth: 2, color: context.colors.dangerAccent),
                          )
                        : Icon(Icons.delete_forever, color: context.colors.dangerAccent),
                    label: Text(_isDeleting ? 'Deleting...' : 'Delete Facility'),
                    style: OutlinedButton.styleFrom(
                      foregroundColor: context.colors.dangerAccent,
                      side: BorderSide(color: context.colors.dangerAccent),
                    ),
                  ),
                ],
              ),
            ),
          );
        },
      ),
    );
  }
}
