/// BE1c-1: App Check settings (docs/APP_CHECK.md).
class AppCheckConfig {
  AppCheckConfig._();

  /// The reCAPTCHA v3 SITE key for the web app. It is public by design (every
  /// page that uses it shows it), but it is never typed into the code: the web
  /// build passes it with `--dart-define=APP_CHECK_WEB_KEY=<site key>`.
  /// Empty (the default) means App Check is off on web; the app works as
  /// before.
  static const String webSiteKey = String.fromEnvironment('APP_CHECK_WEB_KEY');
}
