# KH Timer

A remote control and timer display for [OnlyT](https://github.com/AntonyCorbett/OnlyT)
(the open-source Windows meeting timer used for Kingdom Hall meetings), talking
directly to OnlyT's own documented REST API (`/api/v4`). It mirrors whatever
OnlyT currently has loaded and lets you start/stop timers and nudge each
item's planned duration up or down from a phone or tablet, without touching
the laptop running OnlyT.

Two ways to use the same core app:

- **`web/`** — a plain HTML/CSS/JS page. Open it in any browser and it works
  as-is. Add it to the home screen for an app-like full-screen experience.
- **`android/`** — a minimal native Android project (Kotlin) that wraps the
  same web app in a WebView, producing an installable `.apk` to sideload.

Both share the identical `web/` files (the Android project has its own copy
under `android/app/src/main/assets/web/` — if you change one, copy the change
to the other; see "Keeping the two copies in sync" below).

## Features

- Start/Stop each agenda item, with OnlyT's own "which talk is live" state as
  the single source of truth (only one timer can ever be live at a time —
  Start is disabled on every other item while one is running, to avoid
  accidental double-presses).
- Adjust a talk's planned duration up/down before it runs (OnlyT's API only
  supports a relative +/- change, not setting an absolute value).
- A **LIVE** countdown while a timer runs, ticking independently between polls.
- A **LAST** badge once a timer stops, showing how far under/over the planned
  time it actually ran — cleared automatically each time the page/app is
  (re)opened, so it never shows stale data from a previous session.
- A **Weekday Meeting / Weekend Meeting** tab, auto-selected by today's day of
  the week (Sat/Sun = weekend, Mon–Fri = weekday), filtering OnlyT's agenda
  items by their section key so last-minute changes to the weekday
  programme never break the filtering.
- An in-app "About this build" panel showing the app version and build date.

## Requirements on the OnlyT (Windows) side

In OnlyT's settings, on the PC running OnlyT:
- Enable the **Remote Port** (default `8096`)
- Enable **Web Clock** / the **Programming API**
- Turn off **"Throttled"**
- Note the PC's local IP address (e.g. `192.168.1.50`)

Your phone/tablet must be on the same local network (same Wi-Fi) as that PC.

## 1. Using the web app directly

Open `web/index.html` in a browser. On first run (or via the gear icon)
enter:
- **IP address** of the Windows PC running OnlyT
- **Port** (default `8096`)
- **Duration step** — how many seconds each arrow tap adjusts (default `60`)
- **Poll interval** — how often it refreshes from OnlyT (default `3` seconds)

Tap **Test Connection** to confirm it can reach OnlyT, then **Save**.

On a tablet: open the page in your browser of choice, then use its
"Add to Home Screen" option so it launches full-screen like an app.

## 2. Building the Android app

The project builds with a standard Android Studio / Gradle setup. It has no
`gradlew` wrapper checked in, so either open it in Android Studio (which
provisions its own Gradle) or point an existing Gradle 8.10.x install at it.

1. Install **Android Studio** (free, from developer.android.com).
2. Open the `android/` folder as a project (File > Open).
3. Let Android Studio sync Gradle and download any SDK components it asks for.
4. Build > Build Bundle(s) / APK(s) > Build APK(s) for a debug build, or
   `Build > Generate Signed Bundle / APK` for a release build.
5. Debug output lands at `android/app/build/outputs/apk/debug/app-debug.apk`.

### Release signing

This repo deliberately does **not** include a signing key — `release-key.jks`
and `keystore.properties` are gitignored. To produce your own signed release
build:

1. Generate a keystore (Android Studio's "Generate Signed Bundle/APK" wizard
   can do this, or `keytool -genkeypair -v -keystore release-key.jks -alias
   <your-alias> -keyalg RSA -keysize 2048 -validity 10000`).
2. Place it at `android/app/release-key.jks`.
3. Create `android/keystore.properties` next to it:
   ```
   storePassword=<your store password>
   keyPassword=<your key password>
   keyAlias=<your alias>
   storeFile=release-key.jks
   ```
4. `android/app/build.gradle` already reads this file and wires up
   `signingConfigs.release` automatically when it's present.
5. Run `assembleRelease`; the signed APK lands at
   `android/app/build/outputs/apk/release/app-release.apk`.

### Installing the APK

1. On the device: allow "Install unknown apps" for whichever app you use to
   open the APK file (browser, file manager, email client).
2. Copy the APK to the device (email, USB cable, or a cloud drive) and open it.
3. Launch "KH Timer" from the app drawer, tap the gear icon, and enter your
   OnlyT PC's IP/port as above.

Re-installing a newer build only works without uninstalling first if it's
signed with the **same** keystore as the version already on the device —
otherwise Android will refuse it as a signature mismatch and you'll need to
uninstall the old one first.

## Keeping the two copies of the web app in sync

If you edit anything in `web/`, copy the same files into the Android
project's assets folder:

```powershell
Copy-Item "web\*.html","web\*.css","web\*.js","web\*.json" `
  "android\app\src\main\assets\web\" -Force
```

Also bump the cache-busting `?v=N` query string on `styles.css`/`app.js` in
`web/index.html` whenever either file changes, so a previously-cached webview
or browser picks up the new version.

## Notes / limitations

- OnlyT's API only allows a **relative** duration change (`+`/`-` N seconds),
  not setting an absolute value directly — hence arrows rather than a text
  field.
- A section's duration can't be changed while its timer is **running** (the
  arrows disable automatically, and the duration text turns grey to show
  it's locked).
- OnlyT itself has no API to switch which meeting (weekday/weekend) is
  loaded — that's set manually in OnlyT's own "Automatic mode" setting on the
  PC. If the wrong meeting is loaded, the app shows a message telling you to
  try the other tab rather than silently showing the wrong/empty data.
- The look and feel here is an original design, not a copy of any other
  OnlyT remote-control app's screens or branding — it talks to the same open
  OnlyT API, independently.
