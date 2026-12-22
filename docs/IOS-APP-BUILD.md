# NBA EDGE iPhone App (initial build path)

This repository keeps the existing GitHub Pages website and Supabase backend. The iOS target is a Capacitor wrapper that bundles the same React/Vite application into a native WKWebView.

## Guardrails

- Do not change the V2.5 prediction model, 13:00/21:00 workflows, frozen recommendation ledger, or postgame settlement logic as part of the iOS wrapper.
- Do not create a second database or separate member system.
- The iOS build uses a separate Vite config with relative asset paths. The existing website build keeps the current `/nba-edge/` base path.
- Live member data, odds, predictions, and scores remain network-backed; do not add offline caching for those records.

## Build an unsigned IPA

1. Open the repository's **Actions** tab.
2. Select **Build NBA EDGE iOS unsigned IPA**.
3. Choose **Run workflow** on the branch to build.
4. Download the `NBA-EDGE-unsigned-IPA` artifact.

The output is unsigned and is not directly installable by iOS as-is. It must be signed with an Apple development identity before installing on a device. A free Apple ID can be used for personal development signing with limitations; TestFlight/App Store distribution requires Apple Developer Program membership.

## iOS authentication callback

The native app uses the custom callback URL `com.wangjin.nbaedge://auth/callback` for Supabase email confirmation and password recovery. The iOS build workflow registers this URL scheme in the generated app's Info.plist, and the app exchanges the returned Supabase auth code or session tokens through the existing Supabase client.

Before real-device testing, add this exact URL to the Supabase project's Authentication URL Configuration > Redirect URLs:

`com.wangjin.nbaedge://auth/callback`

The website continues to use its existing HTTPS callback URL. Do not replace or remove the website redirect URL.

## Current limitations

- This first pipeline creates an unsigned build artifact only; it does not claim to install or sign the app.
- Bundle identifier is currently `com.wangjin.nbaedge`; confirm/change it before provisioning or public distribution.
- Native icon, deep links for email/password recovery, and real-device QA are follow-up tasks.
- The production website workflow and existing backend are not modified by this iOS workflow.
