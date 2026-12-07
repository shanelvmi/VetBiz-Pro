/// Network timeouts, retry delays, debounces and polling intervals.
///
/// Not animation (that is AppMotion) and not business date ranges (that is
/// AppRanges). Each value is today's, confirmed at the line named. Step 2C
/// classifies the remaining `Duration(` uses and adds them here.
class AppTimeouts {
  AppTimeouts._();

  // Signing in and deciding the first screen (main.dart).

  /// Outer bound on deciding the first screen after sign-in.
  static const Duration decideFirstScreen = Duration(seconds: 30);

  /// How long a live card (the dashboard's Recent Activity) waits for its
  /// first answer before it says it couldn't load and offers Retry, instead
  /// of spinning for ever (DASH-1).
  static const Duration liveCardFirstAnswer = Duration(seconds: 15);

  /// Reading the user's profile.
  static const Duration profileRead = Duration(seconds: 15);

  /// Re-reading a profile that wasn't there yet, and the pause before it.
  static const Duration profileRecheck = Duration(seconds: 10);
  static const Duration profileRecheckDelay = Duration(milliseconds: 700);

  /// Checking for a platform admin record.
  static const Duration platformAdminRead = Duration(seconds: 10);

  /// Waiting for registration to finish writing the facility lists.
  static const Duration facilityListRetry = Duration(seconds: 10);
  static const Duration facilityListRetryDelay = Duration(milliseconds: 800);

  /// Back-off step after an "unavailable" read (multiplied by the attempt).
  static const Duration unavailableRetryStep = Duration(milliseconds: 500);

  /// How often the signed-in user is re-checked, in case the auth stream
  /// misses a change on web.
  static const Duration authPoll = Duration(seconds: 2);

  /// The loading screen offers a way out after this long.
  static const Duration startupRecoveryOffer = Duration(seconds: 8);

  /// RV1: the longest a screen shows its skeleton after its first frame
  /// before it reveals what it has (docs/design/screen_reveal.md).
  static const Duration revealGate = Duration(milliseconds: 1200);

  /// RV2b: how long a list's first screenful of images may hold its reveal
  /// after the rows answered; never past [revealGate] (RevealImage).
  static const Duration revealImageGrace = Duration(milliseconds: 300);

  /// UX8: how long a list waits for the server to confirm its first rows
  /// before showing the cached ones (offline). Before then: its skeleton,
  /// never the few cached rows that the server answer then replaces
  /// (holdCacheUntilServer).
  static const Duration cacheFallback = Duration(seconds: 3);

  /// RV2b: at most this many images (the first visible rows) hold a reveal.
  static const int revealImageGraceSlots = 8;

  /// Login button safety net: re-enabled if nothing happened by then
  /// (login_screen.dart).
  static const Duration loginSafetyNet = Duration(seconds: 6);

  /// How long a password stays readable after its eye is opened, before it
  /// hides itself again (P1b: an unattended screen must not show it).
  static const int passwordRevealSeconds = 10;
  static const Duration passwordReveal = Duration(seconds: passwordRevealSeconds);

  // Loading data.

  /// The user's role (user_role_provider.dart).
  static const Duration roleLoad = Duration(seconds: 10);

  /// A facility (facility_provider.dart; also the Select Facility screen until FIN1 removed it).
  static const Duration facilityLoad = Duration(seconds: 15);

  /// Signing out (force_logout.dart).
  static const Duration signOut = Duration(seconds: 10);

  /// At start, how long the session policy waits for FirebaseAuth to restore
  /// a user before it reads currentUser (session_policy.dart, AUTH-1).
  static const Duration sessionRestore = Duration(seconds: 5);

  /// The team list shows a fallback after this (manage_assistants_screen.dart).
  static const Duration teamLoadFallback = Duration(seconds: 8);

  /// Uploading a payment proof (subscription_screen.dart).
  static const Duration proofUpload = Duration(seconds: 25);

  /// Waits before each try to read the sales summary after a sale is saved
  /// (sales_screen.dart): the write can take a moment to land.
  static const List<Duration> salesSummaryRetryDelays = [
    Duration.zero,
    Duration(seconds: 2),
    Duration(seconds: 3),
    Duration(seconds: 5),
  ];

  // Polling and live ticks.

  /// Checking for records added by someone else (sales, services, clients,
  /// debtors, payments screens).
  static const Duration newRecordsPoll = Duration(seconds: 45);

  /// How often the dashboard re-checks that the session is still valid.
  static const Duration sessionCheck = Duration(minutes: 10);

  /// The dashboard's live clock.
  static const Duration clockTick = Duration(seconds: 1);

  /// How often the notifications screen drops notices that have expired.
  static const Duration noticeExpiryTick = Duration(minutes: 1);

  /// Presence: how often this device says "online", and how recent that
  /// must be to count as online (presence_heartbeat.dart).
  static const Duration presenceHeartbeat = Duration(minutes: 2);
  static const Duration presenceOnlineWindow = Duration(minutes: 5);

  /// The login page's Updates (AN2): how long each slide stays before the
  /// next fades in, and how long a new one carries the New chip.
  static const Duration updatesAdvance = Duration(seconds: 7);
  static const Duration updatesNewFor = Duration(hours: 48);

  /// G6: the support contact (the footer's icons, the Help dialog) is read
  /// again after this long; until then the copy in memory is used as it is.
  static const Duration supportContactFresh = Duration(minutes: 15);

  // Sessions.

  /// A platform admin is signed out after this long without activity, with
  /// a warning shortly before (platform_admin_home_screen.dart).
  static const Duration platformAdminInactivity = Duration(minutes: 15);
  static const Duration platformAdminInactivityWarning = Duration(minutes: 1);

  /// "Remind me later" on the dashboard's subscription notice.
  static const Duration subscriptionNoticeSnooze = Duration(hours: 2);

  /// UX8b: the wide subscription banner fades out on its own after this long
  /// without a hover or a tap (ShellBannerHost).
  static const Duration shellBannerIdle = Duration(seconds: 10);

  // Refreshing a screen's summary after a change. Two values on purpose
  // (decided by the owner, Phase 2 open questions).

  /// Sales summary (sales_screen.dart).
  static const Duration salesSummaryRefresh = Duration(seconds: 2);

  /// Services summary (services_screen.dart).
  static const Duration servicesSummaryRefresh = Duration(milliseconds: 500);

  // Debounces (wait for a pause in typing).

  /// List search boxes (sales, services, clients, debtors, payments).
  static const Duration searchDebounce = Duration(milliseconds: 400);

  /// PAGE2: the PC/tablet search boxes moved onto server pages or the shared
  /// catalogue (Clients, Products, Stock Store).
  static const Duration pagedSearchDebounce = Duration(milliseconds: 300);

  /// Client search inside the sale and service forms.
  static const Duration clientPickerDebounce = Duration(milliseconds: 300);

  /// Looking up which facility an invite code leads to (main.dart).
  static const Duration inviteCodeLookupDebounce = Duration(milliseconds: 450);

  /// Looking up a facility while registering (register_screen.dart).
  static const Duration facilityLookupDebounce = Duration(milliseconds: 500);

  /// Pause before opening the Dashboard after picking a facility
  /// (facility_activation.dart): must clear AppEntryPoint's 220 ms
  /// switcher, see the comment there.
  static const Duration dashboardNavDelay = Duration(milliseconds: 300);

  /// How long the "Setting up..." screen gives the facility's listeners
  /// before the Dashboard shows (facility_activation.dart).
  static const Duration dashboardEntryGrace = Duration(milliseconds: 900);

  /// Pause after closing the product form before opening the existing
  /// product's form from the duplicate-name hint
  /// (add_edit_product_screen.dart), so the closing dialog's 220 ms
  /// transition has finished first.
  static const Duration productFormReopenDelay = Duration(milliseconds: 300);

  /// Hover time before a tooltip shows (summary_card.dart trend pill).
  static const Duration tooltipDelay = Duration(milliseconds: 400);

  /// BE1b-3: one call of a wipe or a facility delete (FacilityDeletionService).
  /// The server works for about 40 s a call; this leaves room for the network
  /// and a cold start, well under the function's own 300 s.
  static const Duration facilityDeletionCall = Duration(seconds: 120);

  /// BE1b-3: the pause before asking again when the server says another
  /// call of the same job is still working (busy).
  static const Duration facilityDeletionBusyRetry = Duration(seconds: 5);

  /// BE1c-1: the longest start-up waits for App Check to activate, so a slow
  /// or stuck provider never holds the app back (it starts without App Check
  /// instead; docs/APP_CHECK.md).
  static const Duration appCheckActivate = Duration(seconds: 3);
}
