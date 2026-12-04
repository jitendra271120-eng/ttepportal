# Capacitor conversion (Android / iOS)

The React code is intentionally platform-neutral. `@capacitor/app` detects app backgrounding in native exam sessions; `@capacitor/push-notifications` registers device tokens. The browser and native applications use the same Firebase backend and user accounts. All routes are hash-based and CSS respects native safe areas. The login method is email/password to avoid embedded OAuth issues.

## Android

Install Android Studio and its compatible JDK/SDK (check Capacitor 7 requirements). Register Android application ID `com.techtrooper.ttep` in Firebase project. Download `google-services.json` from Firebase.

```
npm install
npm run build
npx cap add android
```

Place the JSON in `android/app/google-services.json`. Then:

```
node scripts/android-secure.mjs
npx cap sync android
npx cap open android
```

The optional Android script adds `FLAG_SECURE` to MainActivity (global app-wide protection, not only the exam). It disables normal screenshots/recordings on supported Android devices, not external cameras, compromised devices, or every hardware path. If you need per-exam protection later, implement a small native Capacitor plugin to toggle the flag based on an exam session. Test foreground/background push and app background warnings on an actual device. Generate a signed APK/AAB in Android Studio with a securely stored keystore. Do not commit the keystore. After frontend changes, run `npm run cap:sync`.

## iOS

Use macOS, Xcode and a signed Apple Developer account for distribution. Register bundle ID `com.techtrooper.ttep` in Firebase. Download `GoogleService-Info.plist` and add it to the App target in Xcode.

```
npm run build
npx cap add ios
npx cap sync ios
npx cap open ios
```

Enable Push Notifications under Signing & Capabilities. Install Firebase Messaging SDK using the Firebase iOS SDK package via Swift Package Manager, or CocoaPods if your generated Capacitor project uses pods. Configure Firebase in `AppDelegate` and implement the push registration bridge returning an **FCM registration token**, not a raw APNs device token. See official guide and its AppDelegate initialization section: https://capacitorjs.com/docs/v7/guides/push-notifications-firebase (if redirected, select the installed Capacitor major). Upload the APNs authentication key to Firebase Cloud Messaging settings. Verify on a real device before release. The JS layer is already ready to register the token via the authenticated `token` API.

iOS does not provide a general API that prevents all screenshots of ordinary app screens. Do not promise 100% prevention. Native recording detection, content shielding and screenshot event reporting are optional future Swift integrations. Current app handles backgrounding through Capacitor. Native Apple push token refresh and deep-link navigation from notification taps also require validation and hardening. All unread notifications are available when the app opens.

For Android and iOS, use the final mobile package IDs before registering Firebase apps. Native PDF/XLSX export uses browser-style downloading in v1; add Capacitor Filesystem/Share for reliable native save/share if device testing reveals limitations. The current release includes source/config, not generated native projects or signed binaries.
