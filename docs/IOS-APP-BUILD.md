# NBA EDGE iPhone App (initial build path)

This repository keeps the existing GitHub Pages website and Supabase backend. The iOS target is a Capacitor wrapper that bundles the same React/Vite application into a native WKWebView.

## Guardrails

- Do not change the V2.5 prediction model, 13:00/21:00 workflows, frozen recommendation ledger, or postgame settlement logic as part of the iOS wrapper.
- Do not create a second database or separate member system.
- The iOS build uses a separate Vite config with relative asset paths. The existing website build keeps the current `/nba-edge/` base path.
- Live member data, odds, predictions, and scores remain network-backed; do not add offline caching for those records.

## Build for iPhone

1. Open the repository's **Actions** tab.
2. Select **Build NBA EDGE iOS unsigned IPA**.
3. Choose **Run workflow** on the branch to build.
4. Download the `NBA-EDGE-unsigned-IPA` artifact.

The output is unsigned and is not directly installable by iOS as-is. This project will not use free Apple ID / Personal Team signing or any 7-day re-signing workflow. For a supported, stable device-install route, the app must be signed for Ad Hoc distribution through an Apple Developer Program membership, with each test iPhone registered by UDID; TestFlight is another paid-membership route but its builds expire after 90 days. A configuration profile (.mobileconfig) alone is not an app installer and cannot replace a signed IPA, manifest, and valid provisioning profile. Third-party shared enterprise certificates are not a reliable or endorsed distribution method.

## Build for Android

1. Open the repository's **Actions** tab.
2. Select **Build NBA EDGE Android APK**.
3. Choose **Run workflow** on the branch to build.
4. Download the `NBA-EDGE-Android-debug-APK` artifact.

The debug APK is signed with the Android debug key and can be installed manually on a test device after allowing installation from that source. It is for testing, not a Play Store release.

## Native authentication callback

Both native platforms use the custom callback URL `com.wangjin.nbaedge://auth/callback` for Supabase email confirmation and password recovery. The iOS build workflow registers the URL scheme in the generated app's Info.plist; the Android build workflow adds the matching intent filter to AndroidManifest.xml. The app handles both warm-start and cold-start links and exchanges the returned Supabase auth code or session tokens through the existing Supabase client.

Before real-device testing, add this exact URL to the Supabase project's Authentication URL Configuration > Redirect URLs:

`com.wangjin.nbaedge://auth/callback`

The website continues to use its existing HTTPS callback URL. Do not replace or remove the website redirect URL.

## Current limitations

- This first pipeline creates an unsigned build artifact only; it does not claim to install or sign the app.
- Bundle identifier is currently `com.wangjin.nbaedge`; confirm/change it before provisioning or public distribution.
- The app handles the Supabase custom-scheme callback for email confirmation and password recovery. The redirect URL must still be allowlisted in the Supabase dashboard before real-device auth testing.
- Branded native icons, Apple-supported signed iOS distribution, and real-device QA remain follow-up tasks.
- No installation profile or unsigned IPA is represented as install-ready. Until a supported signing identity and provisioning profile are available, iPhone installation is blocked; the website and shared Supabase backend continue to operate independently.
- Android debug builds are installable test builds; a production Play Store release needs a separately signed release bundle.
- The production website workflow and existing backend are not modified by this iOS workflow.
