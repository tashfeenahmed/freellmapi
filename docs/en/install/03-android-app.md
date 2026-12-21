# Android app

The Android app is a lightweight native wrapper around the FreeLLMAPI web
dashboard. It does not contain or ship the owner's unified API key.

The APK is unsigned and available from GitHub Releases. Android may require
**Install unknown apps** permission for the first manual install.

## Configure a gateway

1. Start the app and enter the HTTPS URL of the gateway you control.
2. Sign in to that gateway normally.
3. Use an independently revocable client-profile key for API clients where
   supported. Never enter or share the owner's unified key in a mobile app.

The app only accepts HTTPS URLs and stores the selected gateway origin in the
device's app preferences. A public gateway must implement independent
authentication, authorization, quotas, revocation, abuse controls, and provider
terms review before it is exposed to users. Do not interpret an APK release as
approval for a public, multi-user service.

## Build a release APK

From the repository root:

```bash
npm run android:release
```

The unsigned artifact is written to:

```text
android/app/build/outputs/apk/release/app-release-unsigned.apk
```

The GitHub Actions [`android-release`](../../../.github/workflows/android-release.yml)
workflow builds the same artifact for pull requests and manual runs. A `v*.*.*`
tag matching `android/app/build.gradle` `versionName` creates or updates the
matching GitHub Release draft and attaches the APK. The unsigned APK is suitable
for sideloading and testing, not for Play Store distribution.
