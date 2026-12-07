import 'dart:async';

import 'package:firebase_app_check/firebase_app_check.dart';
import 'package:firebase_core/firebase_core.dart';
import 'package:flutter/foundation.dart';

import '../config/app_check_config.dart';
import '../config/app_timeouts.dart';

// BE1c-1: Firebase App Check, "monitor first, enforce later"
// (BACKEND_AUDIT finding 7, docs/APP_CHECK.md).
//
// App Check lets Firestore, Storage, Auth and the callables tell a request
// from this app apart from a script. This service only makes the app SEND
// tokens when it can. Nothing is refused until the owner turns enforcement on
// in the console, product by product, after reading the metrics.
//
// It must never cost a person the app: no web key, a platform without a
// provider, a plugin error or a provider that hangs all end the same way -
// one line in the debug console and the app goes on exactly as before,
// without App Check. start() never throws and never waits longer than
// AppTimeouts.appCheckActivate.
//
// App Check is set up PER Firebase app: main.dart starts it for the default
// app, AuthService for the second app that registration runs on.

/// Where the app is running, for the choice of provider.
enum AppCheckPlatform { web, android, ios, unsupported }

/// What start() did. Only [active] means tokens will be sent.
enum AppCheckOutcome { active, offNoWebKey, offUnsupportedPlatform, failed, timedOut }

/// The providers handed to the plugin for one activation.
@immutable
class AppCheckProviders {
  const AppCheckProviders({required this.android, required this.apple, this.webSiteKey});

  /// The reCAPTCHA v3 site key; null except on web.
  final String? webSiteKey;
  final AndroidProvider android;
  final AppleProvider apple;

  @override
  bool operator ==(Object other) =>
      other is AppCheckProviders && other.webSiteKey == webSiteKey && other.android == android && other.apple == apple;

  @override
  int get hashCode => Object.hash(webSiteKey, android, apple);

  @override
  String toString() => 'AppCheckProviders(web: $webSiteKey, android: $android, apple: $apple)';
}

/// Activates App Check on the Firebase app named [appName].
typedef AppCheckActivator = Future<void> Function(String appName, AppCheckProviders providers);

class AppCheckService {
  /// Everything is injectable so tests never touch the real plugin; the
  /// defaults are the real app's.
  AppCheckService({
    AppCheckActivator? activator,
    AppCheckPlatform? platform,
    bool? debugBuild,
    String? webSiteKey,
    Duration? timeout,
    void Function(String line)? log,
  })  : _activator = activator ?? _activateWithPlugin,
        _platform = platform ?? currentPlatform(),
        _debugBuild = debugBuild ?? kDebugMode,
        _webSiteKey = webSiteKey ?? AppCheckConfig.webSiteKey,
        _timeout = timeout ?? AppTimeouts.appCheckActivate,
        _log = log ?? _debugLog;

  /// The app's one service (main.dart, AuthService).
  static final AppCheckService instance = AppCheckService();

  final AppCheckActivator _activator;
  final AppCheckPlatform _platform;
  final bool _debugBuild;
  final String _webSiteKey;
  final Duration _timeout;
  final void Function(String line) _log;

  static AppCheckPlatform currentPlatform() {
    if (kIsWeb) return AppCheckPlatform.web;
    switch (defaultTargetPlatform) {
      case TargetPlatform.android:
        return AppCheckPlatform.android;
      case TargetPlatform.iOS:
        return AppCheckPlatform.ios;
      default:
        // Windows, Linux, macOS: FlutterFire has no provider for them.
        return AppCheckPlatform.unsupported;
    }
  }

  /// The providers for this platform and build, or null when App Check stays
  /// off. Debug builds use the debug provider (its token is registered in the
  /// console, docs/APP_CHECK.md); release builds Play Integrity on Android and
  /// DeviceCheck on iOS (owner decision: App Attest later, when iOS ships, as
  /// it needs an entitlement and an Apple team). Web has no debug provider in
  /// this plugin version: reCAPTCHA v3 with the site key, or nothing.
  AppCheckProviders? providers() {
    switch (_platform) {
      case AppCheckPlatform.web:
        if (_webSiteKey.isEmpty) return null;
        return AppCheckProviders(
          webSiteKey: _webSiteKey,
          android: AndroidProvider.playIntegrity,
          apple: AppleProvider.deviceCheck,
        );
      case AppCheckPlatform.android:
      case AppCheckPlatform.ios:
        return AppCheckProviders(
          android: _debugBuild ? AndroidProvider.debug : AndroidProvider.playIntegrity,
          apple: _debugBuild ? AppleProvider.debug : AppleProvider.deviceCheck,
        );
      case AppCheckPlatform.unsupported:
        return null;
    }
  }

  /// Activates App Check on the Firebase app [appName]. Never throws; at most
  /// [AppTimeouts.appCheckActivate]. Tokens refresh by themselves after this.
  Future<AppCheckOutcome> start({String appName = defaultFirebaseAppName}) async {
    final chosen = providers();
    if (chosen == null) {
      final off = _platform == AppCheckPlatform.web ? AppCheckOutcome.offNoWebKey : AppCheckOutcome.offUnsupportedPlatform;
      _log('[APP CHECK] off for $appName: ${off.name}');
      return off;
    }
    final Future<void> activation;
    try {
      activation = _activator(appName, chosen);
    } catch (e) {
      _log('[APP CHECK] off for $appName: activation failed: $e');
      return AppCheckOutcome.failed;
    }
    // A failure that arrives after the timeout has nobody waiting for it; it
    // must not surface as an uncaught error.
    unawaited(activation.then<void>((_) {}, onError: (Object _) {}));
    try {
      await activation.timeout(_timeout);
      return AppCheckOutcome.active;
    } on TimeoutException {
      _log('[APP CHECK] off for $appName: activation took longer than ${_timeout.inSeconds} s');
      return AppCheckOutcome.timedOut;
    } catch (e) {
      _log('[APP CHECK] off for $appName: activation failed: $e');
      return AppCheckOutcome.failed;
    }
  }

  static Future<void> _activateWithPlugin(String appName, AppCheckProviders providers) async {
    final appCheck = FirebaseAppCheck.instanceFor(app: Firebase.app(appName));
    final key = providers.webSiteKey;
    await appCheck.activate(
      webProvider: key == null ? null : ReCaptchaV3Provider(key),
      androidProvider: providers.android,
      appleProvider: providers.apple,
    );
    // Said out loud: the token is renewed before it runs out, so requests
    // keep carrying a valid one for as long as the app is open.
    await appCheck.setTokenAutoRefreshEnabled(true);
  }

  static void _debugLog(String line) {
    if (kDebugMode) debugPrint(line);
  }
}
