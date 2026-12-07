# App Check (BE1c-1): owner guide

App Check lets Firebase tell a request from the real VetBiz Pro app apart from a script
(BACKEND_AUDIT finding 7). It is built **monitor first, enforce later**:

- The app sends an App Check token when it can. Nothing is refused.
- You read the metrics for a while, then you turn enforcement on, one product at a time.
- If App Check cannot start (no key, no provider, an error), the app starts and works exactly as
  before. Start-up waits for it at most 3 seconds.

Nothing here is deployed by Claude. Every step below is yours.

## What the code does today

| Where | What |
|---|---|
| Web | reCAPTCHA v3, with the site key passed at build time (`APP_CHECK_WEB_KEY`). No key = App Check off on web. |
| Android | Play Integrity in release builds, the debug provider in debug builds. |
| iOS | DeviceCheck in release builds, the debug provider in debug builds. App Attest is a later step (see "Later"). |
| Windows, Linux, macOS | No provider exists. App Check stays off. |
| Registration | Runs on a second Firebase app inside the app. It gets the same App Check, so sign-up keeps working when enforcement is on. |
| Callables (all 16) | `enforceAppCheck: APP_CHECK_ENFORCE` (false) and `consumeAppCheckToken: false`, set once at the top of `functions/index.js`. |

The code is in `lib/services/app_check_service.dart`, `lib/config/app_check_config.dart`,
`lib/main.dart` (start-up) and `lib/services/auth_service.dart` (registration).

## Step 1. Web: create the reCAPTCHA key

1. Open the reCAPTCHA admin console (google.com/recaptcha/admin) and create a key.
   Type: **Score based (v3)**.
2. Domains: add every address the web app is opened from:
   - `vetbiz-pro.web.app` and `vetbiz-pro.firebaseapp.com`
   - your own domain, if you have one
   - `localhost`, for `flutter run -d chrome`. Without it, your local runs show as
     "unverified" in the metrics. That is harmless while enforcement is off.
3. You get two keys:
   - the **site key**: public, it goes into the build (Step 2).
   - the **secret key**: private. It goes only into the Firebase console. Never into the repo,
     a chat or a file.
4. Firebase console > App Check > Apps > the web app > reCAPTCHA. Paste the **secret key**.
   Keep the token time to live at its default (1 hour). Save.

## Step 2. Web: build with the site key

```
flutter build web --release --dart-define=APP_CHECK_WEB_KEY=<the site key>
```

Every web build you put online must have it, or that build sends no tokens. If you serve a
build with `tool/serve_web.ps1`, add the same `--dart-define` there. `flutter run -d chrome`
without it runs with App Check off, as before.

## Step 3. Android: Play Integrity

1. Play Integrity only vouches for an app **installed from Google Play** (internal testing
   counts). Play Console > your app > App integrity > Play Integrity API: link the Firebase
   project's Google Cloud project.
2. Firebase console > Project settings > the Android app: add the SHA-256 fingerprint of the
   app signing key (Play Console > App integrity > App signing).
3. Firebase console > App Check > Apps > the Android app > Play Integrity. Save.

Facts that decide when Android can be enforced:

- An APK installed outside Google Play (sent by WhatsApp, downloaded from a link) gets no valid
  token. Today that changes nothing. Under enforcement, that phone is refused.
- A phone without Google Play services (for example many Huawei phones) is refused the same way.
- So enforce Firestore and Storage only after it is decided that Android ships through Google Play.

## Step 4. iOS: DeviceCheck (only if iOS ships)

1. Apple Developer account > Keys: create a key with **DeviceCheck** enabled. Download the
   `.p8` file once. Note its Key ID and your Team ID.
2. Firebase console > App Check > Apps > the iOS app > DeviceCheck. Upload the `.p8` and enter
   the Key ID and Team ID.

## Step 5. Debug tokens for your own devices

A debug build uses the debug provider. It prints a token once, and you allow it in the console.

- Android: run a debug build and look in logcat for "Enter this debug secret into the allow
  list in the Firebase Console". iOS: the same line appears in the Xcode console.
- Firebase console > App Check > Apps > the app > menu (three dots) > Manage debug tokens >
  Add. Give it a name ("Owner's phone").
- A debug token is a key to your project. Never put one in the code or share it. Remove it in
  the console when the device is gone.

## Step 6. Read the metrics (at least a week before each switch)

**Firestore, Storage, Authentication:** Firebase console > App Check > APIs. Each product shows:

- Verified requests: from your app, with a valid token.
- Unverified: outdated client: from builds made before App Check (old installs, old web tabs).
- Unverified: unknown origin: no token, from somewhere else. Scripts show up here.
- Unverified: invalid: a token that failed (for example a sideloaded APK, or `localhost` not
  in the reCAPTCHA domains).

**Callables (Cloud Functions):** they are not on that page. Every call writes one log line, at no
read or write. Google Cloud console > Logging > Logs Explorer, last 7 days:

```
labels."firebase-log-type"="callable-request-verification"
jsonPayload.verifications.app="MISSING"
```

Run it three times with `VALID`, `MISSING` and `INVALID`, and compare the counts. To see one
function, add `resource.labels.service_name="registerowner"` (the function name in lower case).

## Step 7. Turn enforcement on, in this order

Before **each** step, check all of these:

- The last 7 days: almost all requests from your own use are verified (95% or more), and you
  understand the rest.
- Every platform you ship is registered (Steps 1 to 4) and tested: the web link in Chrome, an
  Android phone, a tablet.
- Your own devices work with a debug token if you use debug builds.
- Nobody is still on a build made before App Check (they would be refused).

The order:

1. **Callables.** In `functions/index.js` set `APP_CHECK_ENFORCE = true`, then
   `firebase deploy --only functions`. Ask Claude to do the flip as its own small block: the
   functions tests for monitor mode change with it. The callables then refuse any call without
   a valid token, before their own checks. This blocks scripts at `checkInviteCode`,
   `registerOwner` and the joins first.
2. **Storage.** Firebase console > App Check > APIs > Storage > Enforce.
3. **Firestore.** Firebase console > App Check > APIs > Cloud Firestore > Enforce.
4. **Authentication**, if the console offers it there. Do this last: it can stop people signing
   in.

The server's own work (triggers, nightly jobs, the Admin SDK) is never affected by enforcement.

## Rollback

- Storage, Firestore, Authentication: Firebase console > App Check > APIs > the product >
  **Unenforce**. It takes effect within minutes (up to about 15).
- Callables: set `APP_CHECK_ENFORCE = false` and `firebase deploy --only functions`.

Nothing is lost by switching back: App Check never changes data.

## Not covered, on purpose

- **The old 1st-gen copies in us-central1** (`revokeAllSessions`, `platformRemoveUser`,
  `wipeFacilityData`, `deleteFacility`, `deleteOwnFacility`) are not in the code any more, so
  they do not get the switch. They are deleted once installed apps have updated
  (docs/BE1B3_DEPLOY.md, docs/BE1B4_DEPLOY.md). Delete them before you enforce the callables, or
  a script can still call them.
- **Replay protection** (`consumeAppCheckToken`) stays off. It needs limited-use tokens in the
  app, and a later change.
- **Trial farming** (one person, many accounts, many free trials) is not stopped by App Check
  alone. It is BE1c-3.

## Later

- **iOS App Attest**, when iOS ships: it needs an Apple team and the App Attest entitlement
  (Xcode > Signing & Capabilities > App Attest). Then switch the iOS provider in
  `app_check_service.dart` to `appAttestWithDeviceCheckFallback` and register App Attest in the
  console. Until then DeviceCheck is used.
- **The Android distribution decision** (Google Play or not) decides whether Firestore and
  Storage can be enforced on Android (Step 3).
- Testing `localhost` under enforcement needs a web debug token. Ask for it as a change. Never
  ship it in a build you put online.
