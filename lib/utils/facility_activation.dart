import 'package:flutter/material.dart';
import 'package:provider/provider.dart';

import '../providers/facility_provider.dart';
import '../providers/product_provider.dart';
import '../providers/sale_provider.dart';
import '../providers/client_provider.dart';
import '../providers/service_provider.dart';
import '../providers/transaction_provider.dart';
import '../providers/debt_provider.dart';
import '../providers/subscription_provider.dart';
import '../providers/user_role_provider.dart';
import 'provider_reset.dart';
import 'navigator_key.dart';
import '../screens/dashboard/dashboard_screen.dart';
import '../config/app_timeouts.dart';
import '../services/active_facility_memory.dart';
import '../l10n/l10n.dart';
import '../theme/app_motion.dart';
import '../data/fields.dart';
import '../widgets/vetbiz_loading_indicator.dart';
import '../models/facility_entry.dart';
import '../ui/feedback/app_feedback.dart';
import 'facility_display.dart';

/// The screen a facility opens on. Tests put a stand-in here (REFRESH-1): the
/// real DashboardScreen needs the whole signed-in app around it.
@visibleForTesting
Widget Function() dashboardScreenBuilder = () => const DashboardScreen(key: ValueKey('dashboard'));

/// The one place that turns "here's a facility" into "you're now looking
/// at its Dashboard" - resets every provider, wires up every real-time
/// listener for the chosen facility, and navigates. Used directly from
/// the main login path (main.dart) for the common single-facility case,
/// and from the facility picker for the rarer multi-facility case - both
/// go through this exact same logic, so there's only one place that can
/// ever get this sequence wrong, not two slightly-different copies of it.
Future<void> activateFacilityAndGoToDashboard({
  required BuildContext context,
  required Map<String, dynamic> facility,
  String? role,
  // RELOAD1: the facility a reload in the same session comes back to
  // (AppEntryPoint); its id is already remembered.
  bool resume = false,
}) async {
  debugPrint('[NAV] activateFacilityAndGoToDashboard starting for facility=${facility[Fields.facilityId]} role=$role');
  if (!context.mounted) {
    debugPrint('[NAV] activateFacilityAndGoToDashboard: context not mounted - aborting');
    return;
  }

  final facilityProvider = context.read<FacilityProvider>();
  final productProvider = context.read<ProductProvider>();
  final saleProvider = context.read<SaleProvider>();
  final clientProvider = context.read<ClientProvider>();
  final serviceProvider = context.read<ServiceProvider>();
  final transactionProvider = context.read<TransactionProvider>();
  final debtProvider = context.read<DebtProvider>();
  final subscriptionProvider = context.read<SubscriptionProvider>();

  // Clear all previous data first - one shared, complete list (see
  // provider_reset.dart), so this can never miss resetting something
  // like UserRoleProvider or SubscriptionProvider.
  resetAllUserProviders(context);
  debugPrint('[NAV] Previous user\'s providers cleared, wiring up facility=${facility[Fields.facilityId]}');

  facilityProvider.setFacility(
    id: facility[Fields.facilityId],
    name: facility['facilityName'],
    type: facility['facilityType'],
    typeDetail: facility['facilityTypeDetail'],
  );
  facilityProvider.listenToFacility(facility[Fields.facilityId]);

  // RELOAD1: every way in (the only facility, the picker, a switch, System
  // Refresh, registration) passes here, so a reload reopens this one. The id
  // only, in the session's own store. A resumed reload's id is already there.
  // (HUB1: the phone's tab is no longer remembered; the hub has no tabs.)
  if (!resume) {
    if (facility[Fields.facilityId] case final String id) ActiveFacilityMemory.remember(id);
  }

  // PH4b: on a phone the products are a live listener from here on, so the
  // home's Needs attention strip hears a sale's stock change without
  // Products or Stock Store being opened first (they used to be one get,
  // live only once one of those screens had opened). Its first answer reads
  // what the get read; afterwards only changed products.
  // PAGE2: tablets and computers too (they kept one get, and opening Products
  // or Stock Store then started the listener, reading every product a second
  // time). One listener a session is the shared catalogue Products, Stock
  // Store, Stock Alerts and Add Sale all read; their listenToProducts finds
  // it open and does nothing. resetAllUserProviders above (and on every
  // sign-out) cancels it through ProductProvider.clear.
  productProvider.listenToProducts(facility[Fields.facilityId]);
  saleProvider.init(facility[Fields.facilityId]);
  // BE1c-2a: the facility's client counts (one document), not every client.
  clientProvider.listenToClientCounts(facility[Fields.facilityId]);
  serviceProvider.listenToServices(facility[Fields.facilityId]);
  transactionProvider.listenToTransactions(facility[Fields.facilityId]);
  debtProvider.listenToDebts(facility[Fields.facilityId]);
  subscriptionProvider.listenToFacility(facility[Fields.facilityId]);
  context.read<UserRoleProvider>().listenToCurrentUser();

  // Pushes rather than replaces - AppEntryPoint must stay alive
  // underneath Dashboard in the navigation stack, not be destroyed by
  // this. On the very first navigation after sign-in, AppEntryPoint is
  // still the only route in the stack - pushReplacementNamed here would
  // replace AppEntryPoint itself (since it's "the current route"),
  // permanently removing the one thing that reacts to auth state for
  // the rest of the session. force_logout.dart's popUntil((route) =>
  // route.isFirst) depends on AppEntryPoint genuinely being that first
  // route - pushing (not replacing) is what keeps that true.
  final navState = navigatorKey.currentState;
  if (navState == null) {
    debugPrint('[NAV] activateFacilityAndGoToDashboard: navigatorKey.currentState is null - cannot navigate');
    return;
  }

  // A fixed delay, not a frame callback - addPostFrameCallback ties
  // to the browser's own paint-frame scheduling on web, which can be
  // throttled or simply never fire if nothing visually needs to
  // change, leaving this navigation waiting indefinitely until some
  // external event (like the browser's own back/forward buttons)
  // forces a repaint. A timer-based delay fires regardless of that.
  // 300ms also safely clears AppEntryPoint's own 220ms
  // AnimatedSwitcher transition between its login/deciding states -
  // pushing a new route while that's still mid-flight was a
  // plausible separate source of the same symptom.
  await Future.delayed(AppTimeouts.dashboardNavDelay);

  debugPrint('[NAV] Navigating to /dashboard for facility=${facility[Fields.facilityId]} role=$role');
  final loader = _DashboardEntryLoader(facilityName: facility['facilityName'] as String?);
  // PH3 root fix: AppEntryPoint SHOWS the dashboard as the one signed-in
  // route (SignedInHomeHost), so Back on it has nothing to pop and leaves the
  // app as the platform does, instead of uncovering the decision screen
  // while still signed in. AppEntryPoint stays the base route, alive (the
  // comment above still holds); every route above it is removed, as before.
  final show = showSignedInHome;
  if (show != null) {
    show(loader);
    try {
      navState.popUntil((route) => route.isFirst);
      debugPrint('[NAV] Dashboard shown as the signed-in home');
    } catch (e, st) {
      debugPrint('[NAV] popUntil after showing the dashboard failed: $e\n$st');
    }
    return;
  }
  try {
    // pushAndRemoveUntil against a custom route (rather than
    // pushNamedAndRemoveUntil against the static named one) - this is
    // what actually allows a custom transition animation; the plain
    // named route always used Flutter's default page transition
    // regardless of what's passed here. A gentle fade with a subtle
    // scale-up (curved, not linear) reads as a deliberate, polished
    // context switch rather than an abrupt cut - especially relevant
    // here since this operation also removes every route above the
    // first one in the same step, not just pushing on top of what's
    // already there.
    //
    // DashboardScreen doesn't read the arguments the previous version
    // of this call passed (it pulls role/facility state from providers,
    // already wired up above) - dropped here since there's nothing to
    // carry over.
    navState.pushAndRemoveUntil(
      PageRouteBuilder(
        pageBuilder: (context, animation, secondaryAnimation) =>
            loader,
        transitionDuration: AppMotion.slower,
        reverseTransitionDuration: AppMotion.slower,
        transitionsBuilder: (context, animation, secondaryAnimation, child) {
          final curved = CurvedAnimation(parent: animation, curve: Curves.easeOutCubic);
          return FadeTransition(
            opacity: curved,
            child: ScaleTransition(
              scale: Tween<double>(begin: 0.96, end: 1.0).animate(curved),
              child: child,
            ),
          );
        },
      ),
      (route) => route.isFirst,
    );
    debugPrint('[NAV] pushAndRemoveUntil(DashboardScreen) call completed');
  } catch (e, st) {
    debugPrint('[NAV] Navigation to /dashboard failed: $e\n$st');
  }
}

/// Shown for a brief, bounded moment right as a facility's Dashboard
/// opens - not an indefinite loading block, just enough of a grace
/// period for the real-time listeners started just above (products,
/// sales, clients, services, transactions, debts) to receive their
/// first snapshot before the real Dashboard is revealed. Without this,
/// a facility that's genuinely full of data could flash misleadingly
/// empty or zero-value sections for a moment, since those providers'
/// lists start empty until their first snapshot arrives - on a slow
/// connection, or for a facility with a lot to load, that gap could be
/// noticeable rather than instant. Proceeds to the real Dashboard
/// regardless once the grace period passes, whether or not every
/// listener has reported back yet - an unusually slow connection should
/// never leave someone stuck here longer than this.
class _DashboardEntryLoader extends StatefulWidget {
  // Null: no name stored; the text then says "your facility".
  final String? facilityName;
  const _DashboardEntryLoader({this.facilityName});

  @override
  State<_DashboardEntryLoader> createState() => _DashboardEntryLoaderState();
}

class _DashboardEntryLoaderState extends State<_DashboardEntryLoader> {
  bool _ready = false;

  @override
  void initState() {
    super.initState();
    Future.delayed(AppTimeouts.dashboardEntryGrace, () {
      if (mounted) setState(() => _ready = true);
    });
  }

  @override
  Widget build(BuildContext context) {
    return AnimatedSwitcher(
      duration: AppMotion.slow,
      switchInCurve: Curves.easeOut,
      transitionBuilder: (child, animation) => FadeTransition(opacity: animation, child: child),
      child: _ready
          ? dashboardScreenBuilder()
          // UI1: the brand loading page, its caption naming the facility.
          : VetBizLoadingPage(
              key: const ValueKey('loading'),
              title: context.l10n.facilities_settingUp(widget.facilityName ?? context.l10n.facilities_yourFacility),
            ),
    );
  }
}

/// HUB4b: the phone profile's Switch facility: the facility picker's own
/// activation (RELOAD1 remembers it, every provider is reset and listens
/// again, the new facility's Home is shown), then a short message.
Future<void> switchFacilityFromProfile(BuildContext context, FacilityEntry facility, {String? role}) async {
  await activateFacilityAndGoToDashboard(context: context, facility: facility.toMap(), role: role);
  AppFeedback.success(L10n.current.profile_switchedTo(
    FacilityDisplay.name(facility.name, fallback: L10n.current.facilities_yourFacility),
  ));
}
