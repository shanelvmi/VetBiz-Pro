import 'package:flutter/material.dart';
import 'package:provider/provider.dart';
import 'package:cloud_functions/cloud_functions.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:cloud_firestore/cloud_firestore.dart';
import '../../services/auth_service.dart';
import '../../services/facility_deletion_service.dart';
import '../../services/membership_service.dart' show kMembershipFunctionsRegion;
import '../../widgets/deletion_progress_dialog.dart';
import '../../providers/facility_provider.dart';
import '../../providers/sale_provider.dart';
import '../../providers/product_provider.dart';
import '../../providers/client_provider.dart';
import '../../providers/service_provider.dart';
import '../../providers/transaction_provider.dart';
import '../../providers/debt_provider.dart';
import '../../providers/user_role_provider.dart';
import '../../utils/activity_logger.dart';
import '../../utils/force_logout.dart';
import '../../data/collections.dart';
import '../../data/fields.dart';
import '../../data/activity_type.dart';
import '../../config/app_limits.dart';
import '../../theme/app_text.dart';
import '../../theme/app_dimens.dart';
import '../../theme/theme_context.dart';
import '../../ui/feedback/app_feedback.dart';
import '../../l10n/l10n.dart';
import '../../widgets/password_field_guard.dart';
import '../../theme/app_layout.dart';
import '../../widgets/shell/page_header.dart';
import '../../theme/polish_metrics.dart';
import '../../ui/polish/page_card.dart';
import '../../widgets/phone_form/sheet_or_dialog.dart';

class ManageAccountScreen extends StatefulWidget {
  // Null: the app's own Firebase. Tests pass fakes (PH8a seams; no
  // behaviour change).
  final FirebaseFirestore? firestore;
  final FirebaseAuth? auth;

  const ManageAccountScreen({super.key, this.firestore, this.auth});

  @override
  State<ManageAccountScreen> createState() => _ManageAccountScreenState();
}

class _ManageAccountScreenState extends State<ManageAccountScreen> {
  FirebaseFirestore get _db => widget.firestore ?? FirebaseFirestore.instance;
  FirebaseAuth get _auth => widget.auth ?? FirebaseAuth.instance;

  // The words to type before a wipe or a deactivation. They stay English in
  // every language: the sentence around them is translated, the word is what
  // is compared.
  static const _eraseWord = 'ERASE';
  static const _deactivateWord = 'DEACTIVATE';

  Color get dangerColor => context.colors.dangerAccent;

  // Comfortably wide on desktop, but never wider than the actual screen
  // on a phone - AlertDialog otherwise defaults to a fairly narrow,
  // cramped width regardless of how much room is available. Used by
  // every dialog in this file for a consistent feel across all of them,
  // and across screen sizes.
  double _dialogWidth(BuildContext context) {
    final screenWidth = MediaQuery.of(context).size.width;
    return screenWidth > 700 ? 440.0 : screenWidth * 0.88;
  }

  // Same amber-on-hover shift used throughout the rest of the app
  // (Platform Admin's dialogs, for one) - applied here too so hovering
  // any action button anywhere in this file feels identical to hovering
  // one anywhere else in the app, not just consistent within this
  // screen alone.
  ButtonStyle _actionButtonStyle(Color baseColor) {
    return ButtonStyle(
      backgroundColor: WidgetStateProperty.resolveWith<Color>((states) {
        if (states.contains(WidgetState.hovered)) return context.colors.accent;
        return baseColor;
      }),
      foregroundColor: WidgetStateProperty.all(context.colors.onPrimary),
    );
  }

  // PH8a: how this page asks: a sheet on a phone (showSheetOrDialog), today's
  // dialog elsewhere. Every action pops with Navigator.pop(dialogContext, ...),
  // which closes either. UX8: never the page's context: on PC/tablet the
  // dialog sits on the root navigator while this page lives in the shell's
  // content navigator, so Navigator.pop(context) missed the dialog. [dismissible] false: only the buttons close it.
  Future<T?> _ask<T>({
    required String title,
    required Widget body,
    required List<Widget> Function(BuildContext dialogContext) actions,
    bool dismissible = true,
  }) {
    final heading = Text(title, style: TextStyle(color: context.colors.primary, fontWeight: AppFontWeight.bold));
    if (AppLayout.isPhone(context)) {
      return showSheetOrDialog<T>(context,
          title: heading, body: (_, __) => body, actions: (ctx, __) => actions(ctx), dismissible: dismissible);
    }
    return showDialog<T>(
      context: context,
      barrierDismissible: dismissible,
      builder: (dialogContext) => AlertDialog(
        backgroundColor: context.colors.raisedSurface,
        title: heading,
        content: SizedBox(width: _dialogWidth(context), child: body),
        actions: actions(dialogContext),
      ),
    );
  }

  final _deleteEmailController = TextEditingController();
  final _deletePasswordController = TextEditingController();

  bool _isDeleting = false;
  bool _isWipingData = false;
  bool _isLoggingOutAll = false;

  // Both null while still being checked - not assumed safe in the
  // meantime, since a brief "enabled" flash that then suddenly
  // disables would be more confusing than a moment of "not yet
  // available" while these two quick reads complete.
  bool? _isPlatformAdminAccount;
  bool? _hasOwnedFacility;

  @override
  void initState() {
    super.initState();
    _checkDeleteEligibility();
  }

  // Determines upfront whether Delete Account should even be tappable,
  // rather than letting someone tap it and only then finding out it's
  // blocked:
  // - A Platform Admin never deletes their own account via this
  //   self-service path, whether or not they've also added themselves
  //   to a regular facility - the same protection Firestore's own
  //   rules already give a Platform Admin's account against
  //   deactivation extends here too.
  // - A regular Admin who still owns any facility (created by them,
  //   not just one they belong to) needs to delete those first, via
  //   View Facilities - deleting the account underneath them would
  //   leave those facilities orphaned, with real subscriptions and
  //   real staff, and nobody left who could ever manage or delete
  //   them again.
  Future<void> _checkDeleteEligibility() async {
    final uid = _auth.currentUser?.uid;
    if (uid == null) return;

    final platformAdminDoc = await _db.collection(Collections.platformAdmins).doc(uid).get();
    final ownedFacilities =
        await _db.collection(Collections.facilities).where('createdBy', isEqualTo: uid).limit(AppLimits.single).get();

    if (!mounted) return;
    setState(() {
      _isPlatformAdminAccount = platformAdminDoc.exists;
      _hasOwnedFacility = ownedFacilities.docs.isNotEmpty;
    });
  }

  @override
  void dispose() {
    _deleteEmailController.dispose();
    _deletePasswordController.dispose();
    super.dispose();
  }

  // 🔹 Log out of all active devices
  void _logoutOfAllDevices() async {
    // Read before the awaits: this device must still be logged out after
    // the other sessions are revoked.
    final authService = Provider.of<AuthService>(context, listen: false);

    final confirm = await _ask<bool>(
      title: context.l10n.account_logoutAllTitle,
      body: Text(context.l10n.account_logoutAllBody),
      actions: (dialogContext) => [
          TextButton(
            onPressed: () => Navigator.pop(dialogContext, false),
            child: Text(context.l10n.common_cancel, style: TextStyle(color: context.colors.primary)),
          ),
          ElevatedButton(
            onPressed: () => Navigator.pop(dialogContext, true),
            style: _actionButtonStyle(context.colors.primary),
            child: Text(context.l10n.account_logoutEverywhere),
          ),
      ],
    );

    if (confirm != true) return;

    setState(() => _isLoggingOutAll = true);

    try {
      final callable = FirebaseFunctions.instanceFor(region: kMembershipFunctionsRegion).httpsCallable('revokeAllSessions');
      await callable.call();

      // "Log out everywhere" should include this device too - otherwise
      // this session would keep working until its cached token naturally
      // expires, which doesn't match what the button says it does.
      await authService.logout();

      if (!mounted) return;
      // Through the one sign-out path, which keeps AppEntryPoint as the base
      // route (it shows the login and hears the next sign-in). The old
      // pushNamedAndRemoveUntil to the login route (removing every route) removed it, so a
      // second sign-in in the same session hung (force_logout.dart).
      await forceLogoutAndShowLogin();
    } catch (e, st) {
      // FriendlyError shows a Functions error's own message, as before.
      AppFeedback.error(L10n.current.account_logoutAllFailed, error: e, stackTrace: st);
    } finally {
      if (mounted) setState(() => _isLoggingOutAll = false);
    }
  }

  // 🔹 Wipe all transactional business data
  void _wipeAllData() async {
    final facilityName = Provider.of<FacilityProvider>(context, listen: false)
            .selectedFacility?['name'] ??
        context.l10n.account_thisFacility;

    final confirm = await _ask<bool>(
      title: context.l10n.account_wipeTitle,
      body: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              // Its own prominent line, not buried mid-paragraph - the
              // one detail that matters most before confirming this,
              // especially for someone with more than one facility.
              Text(context.l10n.account_wipeFacility(facilityName),
                  style: TextStyle(color: dangerColor, fontWeight: AppFontWeight.bold, fontSize: AppFontSize.f15)),
              const SizedBox(height: AppSpacing.s10),
              Text(context.l10n.account_wipeBody),
            ],
          ),
      actions: (dialogContext) => [
          TextButton(
            onPressed: () => Navigator.pop(dialogContext, false),
            child: Text(context.l10n.common_cancel, style: TextStyle(color: context.colors.primary)),
          ),
          ElevatedButton(
            onPressed: () => Navigator.pop(dialogContext, true),
            style: _actionButtonStyle(dangerColor),
            child: Text(context.l10n.account_wipe),
          ),
      ],
    );

    if (confirm != true || !mounted) return;

    final controller = TextEditingController();
    final doubleCheck = await _ask<String>(
      title: context.l10n.account_confirmTitle,
      body: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(context.l10n.account_typeErase(_eraseWord)),
              const SizedBox(height: AppSpacing.s12),
              TextField(
                controller: controller,
                autofocus: true,
                decoration: InputDecoration(
                  focusedBorder: UnderlineInputBorder(borderSide: BorderSide(color: context.colors.primary)),
                  hintText: _eraseWord,
                ),
              ),
            ],
            ),
      actions: (dialogContext) => [
            TextButton(
              onPressed: () => Navigator.pop(dialogContext, ''),
              child: Text(context.l10n.common_cancel, style: TextStyle(color: context.colors.primary)),
            ),
            ElevatedButton(
              onPressed: () => Navigator.pop(dialogContext, controller.text.trim()),
              style: _actionButtonStyle(context.colors.primary),
              child: Text(context.l10n.common_confirm),
            ),
      ],
    );

    if (doubleCheck != _eraseWord || !mounted) return;

    setState(() => _isWipingData = true);

    try {
      final facilityId =
          Provider.of<FacilityProvider>(context, listen: false).selectedFacilityId;

      if (facilityId == null || facilityId.isEmpty) {
        throw Exception('No facility selected.');
      }

      // BE1b-3: the server wipes in pieces; this calls it until it says done,
      // showing the running total. Success only on done with no failure.
      await runWithDeletionProgress<int>(
        context,
        title: context.l10n.account_wipeAll,
        label: (n) => L10n.current.deletion_progress(n),
        note: context.l10n.deletion_keepOpen,
        work: (onProgress) => FacilityDeletionService().run(FacilityDeletionJob.wipe, facilityId, onProgress: onProgress),
      );

      if (!mounted) return;

      // Clear every provider's in-memory cache so the UI doesn't keep
      // showing data that no longer exists server-side.
      Provider.of<SaleProvider>(context, listen: false).clear();
      Provider.of<ProductProvider>(context, listen: false).clear();
      Provider.of<ClientProvider>(context, listen: false).clear();
      Provider.of<ServiceProvider>(context, listen: false).clear();
      Provider.of<TransactionProvider>(context, listen: false).clear();
      Provider.of<DebtProvider>(context, listen: false).clear();

      // The activity line ("Facility data wiped by ...") is written by the
      // server when the wipe finishes (BE1b-3), not here.
      AppFeedback.success(L10n.current.account_wiped);
    } on FacilityDeletionFailed catch (e, st) {
      // Stopped partway: nothing is claimed as done, and starting the wipe
      // again carries on where it stopped.
      AppFeedback.error(L10n.current.account_wipeFailed,
          detail: L10n.current.deletion_stoppedPartway(e.removed), error: e, stackTrace: st);
    } catch (e, st) {
      // FriendlyError shows a Functions error's own message, as before.
      AppFeedback.error(L10n.current.account_wipeFailed, error: e, stackTrace: st);
    } finally {
      if (mounted) setState(() => _isWipingData = false);
    }
  }

  // 🔹 Deactivate account
  void _deactivateAccount() async {
    final authService = Provider.of<AuthService>(context, listen: false);

    final currentUid = _auth.currentUser?.uid;
    if (currentUid != null) {
      final platformAdminDoc =
          await _db.collection(Collections.platformAdmins).doc(currentUid).get();
      if (platformAdminDoc.exists) {
        if (!mounted) return;
        await _ask<void>(
          title: context.l10n.account_cannotDeactivateTitle,
          body: Text(context.l10n.account_cannotDeactivateBody),
          actions: (dialogContext) => [
              ElevatedButton(
                onPressed: () => Navigator.pop(dialogContext),
                style: _actionButtonStyle(context.colors.primary),
                child: Text(context.l10n.common_ok),
              ),
          ],
        );
        return;
      }
    }

    if (!mounted) return;
    final confirm = await _ask<bool>(
      title: context.l10n.account_deactivateTitle,
      body: Text(context.l10n.account_deactivateBody),
      actions: (dialogContext) => [
          TextButton(
            onPressed: () => Navigator.pop(dialogContext, false),
            child: Text(context.l10n.common_cancel, style: TextStyle(color: context.colors.primary)),
          ),
          ElevatedButton(
            onPressed: () => Navigator.pop(dialogContext, true),
            style: _actionButtonStyle(context.colors.primary),
            child: Text(context.l10n.team_deactivate),
          ),
      ],
    );

    if (confirm != true || !mounted) return;

    // Second layer, matching the weight given to Wipe Data - deactivation
    // is reversible, but it still ends your current session immediately,
    // so a single tap was too little friction for something grouped with
    // the other Danger Zone actions.
    final controller = TextEditingController();
    final doubleCheck = await _ask<String>(
      title: context.l10n.account_confirmDeactivation,
      body: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(context.l10n.account_typeToConfirm(_deactivateWord)),
              const SizedBox(height: AppSpacing.s12),
              TextField(
                controller: controller,
                autofocus: true,
                decoration: InputDecoration(
                  focusedBorder: UnderlineInputBorder(borderSide: BorderSide(color: context.colors.primary)),
                  hintText: _deactivateWord,
                ),
              ),
            ],
            ),
      actions: (dialogContext) => [
            TextButton(
              onPressed: () => Navigator.pop(dialogContext, ''),
              child: Text(context.l10n.common_cancel, style: TextStyle(color: context.colors.primary)),
            ),
            ElevatedButton(
              onPressed: () => Navigator.pop(dialogContext, controller.text.trim()),
              style: _actionButtonStyle(context.colors.primary),
              child: Text(context.l10n.common_confirm),
            ),
      ],
    );

    if (doubleCheck != _deactivateWord || !mounted) return;

    try {
      final facilityId = Provider.of<FacilityProvider>(context, listen: false).selectedFacilityId;
      if (facilityId != null) {
        final userInfo = await ActivityLogger.getCurrentUserInfo();
        await ActivityLogger.logActivity(
          facilityId: facilityId,
          userId: userInfo[Fields.userId]!,
          userName: userInfo['userName'],
          actionType: ActivityType.account.key,
          description: 'Deactivated their own account',
        );
      }

      await authService.deactivateAccount();
      if (!mounted) return;

      await forceLogoutAndShowLogin(
        message: L10n.current.account_deactivated,
      );
    } catch (e, st) {
      AppFeedback.error(L10n.current.account_deactivateFailed, error: e, stackTrace: st);
    }
  }

  // 🔹 Delete account permanently
  void _deleteAccount() async {
    // Re-derived directly here rather than trusted from the tile's own
    // disabled state - account deletion is irreversible, so this
    // refuses to even show the confirmation dialog if blocked, not
    // just rely on onTap having been null.
    final isPlatformAdminAccount = _isPlatformAdminAccount == true;
    final blockedByOwnedFacilities =
        Provider.of<UserRoleProvider>(context, listen: false).isAdmin && _hasOwnedFacility == true;
    if (isPlatformAdminAccount || blockedByOwnedFacilities) return;

    _ask(
      title: context.l10n.account_deleteTitle,
      dismissible: false,
      body: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(context.l10n.account_deleteWarning),
            const SizedBox(height: AppSpacing.s12),
            TextField(
              controller: _deleteEmailController,
              decoration: InputDecoration(
                labelText: context.l10n.common_email,
                prefixIcon: const Icon(Icons.email),
              ),
            ),
            const SizedBox(height: AppSpacing.s8),
            TextField(
              controller: _deletePasswordController,
              autocorrect: false,
              enableSuggestions: false,
              decoration: InputDecoration(
                labelText: context.l10n.common_password,
                prefixIcon: const Icon(Icons.lock),
              ),
              obscureText: true,
            ),
          ],
          ),
      actions: (dialogContext) => [
          TextButton(
            onPressed: () {
              _deleteEmailController.clear();
              _deletePasswordController.clear();
              Navigator.pop(dialogContext);
            },
            child: Text(context.l10n.common_cancel, style: TextStyle(color: context.colors.primary)),
          ),
          ElevatedButton(
            style: _actionButtonStyle(dangerColor),
            onPressed: _isDeleting
                ? null
                : () async {
                    setState(() => _isDeleting = true);
                    final authService =
                        Provider.of<AuthService>(context, listen: false);
                    try {
                      final facilityId = Provider.of<FacilityProvider>(context, listen: false).selectedFacilityId;
                      if (facilityId != null) {
                        final userInfo = await ActivityLogger.getCurrentUserInfo();
                        await ActivityLogger.logActivity(
                          facilityId: facilityId,
                          userId: userInfo[Fields.userId]!,
                          userName: userInfo['userName'],
                          actionType: ActivityType.account.key,
                          description: 'Deleted their own account',
                        );
                      }

                      await authService.deleteAccount(
                        email: _deleteEmailController.text.trim(),
                        password: _deletePasswordController.text.trim(),
                      );
                      if (!mounted) return;
                      if (dialogContext.mounted) Navigator.pop(dialogContext);
                      AppFeedback.info(L10n.current.account_deleted);
                    } catch (e, st) {
                      // A refused password does not stay in the field (P1b).
                      if (PasswordFieldGuard.rejectedAttempt(e)) _deletePasswordController.clear();
                      AppFeedback.error(L10n.current.account_deleteFailed, error: e, stackTrace: st);
                    } finally {
                      setState(() => _isDeleting = false);
                    }
                  },
            child: _isDeleting
                ? SizedBox(
                    width: 20,
                    height: 20,
                    child: CircularProgressIndicator(
                      strokeWidth: 2,
                      color: context.colors.surface,
                    ),
                  )
                : Text(context.l10n.account_deleteTitle),
          ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    bool inputDisabled = _isWipingData || _isLoggingOutAll;

    final userRoleProvider = Provider.of<UserRoleProvider>(context);
    final stillCheckingDeleteEligibility = _isPlatformAdminAccount == null || _hasOwnedFacility == null;
    final isPlatformAdminAccount = _isPlatformAdminAccount == true;
    final blockedByOwnedFacilities = userRoleProvider.isAdmin && _hasOwnedFacility == true;
    final deleteAccountBlocked = stillCheckingDeleteEligibility || isPlatformAdminAccount || blockedByOwnedFacilities;

    final String deleteAccountSubtitle;
    if (stillCheckingDeleteEligibility) {
      deleteAccountSubtitle = context.l10n.account_checking;
    } else if (isPlatformAdminAccount) {
      deleteAccountSubtitle = context.l10n.account_platformAdminNoDelete;
    } else if (blockedByOwnedFacilities) {
      deleteAccountSubtitle = context.l10n.account_deleteOwnedFirst;
    } else {
      deleteAccountSubtitle = context.l10n.account_deleteHint;
    }

    // The four actions, one ListTile each: the phone shows each in its own
    // card inside the Danger Zone box (as before); PC and tablet group them
    // by purpose in the card template (UX6). Same callbacks, same gates.
    final logoutAllTile = ListTile(
      leading: Icon(Icons.devices_other, color: context.colors.primary),
      title: Text(context.l10n.account_logoutAll),
      subtitle: Text(context.l10n.account_logoutAllHint),
      onTap: inputDisabled ? null : _logoutOfAllDevices,
      trailing: _isLoggingOutAll
          ? SizedBox(
              width: 20,
              height: 20,
              child: CircularProgressIndicator(
                strokeWidth: 2,
                color: context.colors.primary,
              ),
            )
          : null,
    );
    final wipeTile = ListTile(
      leading: _isWipingData
          ? SizedBox(
              width: 24,
              height: 24,
              child: CircularProgressIndicator(strokeWidth: 2, color: dangerColor),
            )
          : Icon(Icons.phonelink_erase, color: context.colors.primary),
      title: Text(context.l10n.account_wipeAll),
      subtitle: Text(
          _isWipingData
              ? context.l10n.account_wipeInProgress
              : context.l10n.account_wipeHint),
      onTap: inputDisabled ? null : _wipeAllData,
    );
    final deactivateTile = ListTile(
      leading: const Icon(Icons.pause_circle_outline),
      title: Text(context.l10n.account_deactivateTitle),
      subtitle: Text(context.l10n.account_deactivateHint),
      onTap: inputDisabled ? null : _deactivateAccount,
    );
    final deleteTile = ListTile(
      enabled: !(inputDisabled || deleteAccountBlocked),
      leading: const Icon(Icons.delete_forever),
      title: Text(context.l10n.account_deleteTitle),
      subtitle: Text(deleteAccountSubtitle),
      onTap: (inputDisabled || deleteAccountBlocked) ? null : _deleteAccount,
    );
    final isAdmin = Provider.of<UserRoleProvider>(context).isAdmin;

    // UX6: PC and tablet, the card template, grouped by purpose: sign-in,
    // the business data (admins), then the Danger Zone (deactivate, delete).
    if (!AppLayout.isPhone(context)) {
      return Scaffold(
        backgroundColor: context.colors.background,
        appBar: PageHeader(title: context.l10n.account_title),
        body: PageCardList(
          children: [
            PageCard(key: const ValueKey('account-card-signin'), title: context.l10n.account_groupSignIn, padding: null, child: logoutAllTile),
            if (isAdmin)
              PageCard(key: const ValueKey('account-card-data'), title: context.l10n.account_groupBusinessData, padding: null, child: wipeTile),
            PageCard(
              key: const ValueKey('account-card-danger'),
              title: context.l10n.account_dangerZone,
              padding: null,
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Padding(
                    padding: const EdgeInsets.fromLTRB(PolishMetrics.cardPadding, AppSpacing.s12, PolishMetrics.cardPadding, AppSpacing.s4),
                    child: Text(context.l10n.account_dangerHint, style: TextStyle(fontSize: AppFontSize.f12, color: context.colors.textSecondary)),
                  ),
                  deactivateTile,
                  Divider(height: PolishMetrics.hairline, color: context.colors.divider),
                  deleteTile,
                ],
              ),
            ),
          ],
        ),
      );
    }

    return Scaffold(
      backgroundColor: context.colors.background,
      appBar: AppBar(
        title: Text(context.l10n.account_title),
        backgroundColor: context.colors.primary,
        foregroundColor: context.colors.onPrimary,
        centerTitle: true,
      ),
      body: Center(
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 700),
          child: ListView(
        padding: const EdgeInsets.all(AppSpacing.s16),
        children: [
          Container(
            padding: const EdgeInsets.all(AppSpacing.s14),
            decoration: BoxDecoration(
              border: Border.all(color: dangerColor, width: 1.5),
              borderRadius: BorderRadius.circular(AppRadius.r12),
              color: dangerColor.withValues(alpha: AppAlpha.a05),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    Icon(Icons.warning_amber_rounded, color: dangerColor, size: AppIconSize.i20),
                    const SizedBox(width: AppSpacing.s8),
                    Text(
                      context.l10n.account_dangerZone,
                      style: TextStyle(color: dangerColor, fontWeight: AppFontWeight.bold, fontSize: AppFontSize.f15),
                    ),
                  ],
                ),
                const SizedBox(height: AppSpacing.s4),
                Text(
                  context.l10n.account_dangerHint,
                  style: TextStyle(fontSize: AppFontSize.f12, color: context.colors.textSoft),
                ),
                const SizedBox(height: AppSpacing.s12),
                Card(
            elevation: AppElevation.e2,
            child: logoutAllTile,
          ),
          const SizedBox(height: AppSpacing.s12),
          if (isAdmin)
          Card(
            elevation: AppElevation.e2,
            child: wipeTile,
          ),
          const SizedBox(height: AppSpacing.s12),
          Card(
            elevation: AppElevation.e2,
            child: deactivateTile,
          ),
          const SizedBox(height: AppSpacing.s12),
          Card(
            elevation: AppElevation.e2,
            child: deleteTile,
          ),
              ],
            ),
          ),
        ],
          ),
        ),
      ),
    );
  }
}
