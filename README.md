<div align="center">
<img width="1200" height="475" alt="GHBanner" src="https://ai.google.dev/static/site-assets/images/share-ais-513315318.png" />
</div>

# Run and deploy your AI Studio app

This contains everything you need to run your app locally.

View your app in AI Studio: https://ai.studio/apps/046b03db-84a9-423c-8fcc-1493ad9a1a2d

## Run Locally

**Prerequisites:**  [Android Studio](https://developer.android.com/studio)


1. Open Android Studio
2. Select **Open** and choose the directory containing this project
3. Allow Android Studio to fix any incompatibilities as it imports the project.
4. Create a file named `.env` in the project directory and set `GEMINI_API_KEY` in that file to your Gemini API key (see `.env.example` for an example)
5. Remove this line from the app's `build.gradle.kts` file: `signingConfig = signingConfigs.getByName("debugConfig")`
6. Run the app on an emulator or physical device
7. If you have already published your app in AI Studio, please [request upload key reset](https://support.google.com/googleplay/android-developer/answer/9842756#zippy=%2Crequest-an-upload-key-reset) in Google Play Console.


## Shared production backend
- The canonical Worker is `chutki-api` and the shared D1 database is `chutki-production`.
- Android Rider builds use `https://chutki-api.nurhussainpramanik15.workers.dev` from `.env.example`.
- `cloudflare-backend/src/index.js` is kept as a synchronized source mirror of the canonical Worker in `Chutki-User-v1/cloudflare-worker/src/index.js`. Do not deploy a stale Rider-only Worker over the shared service.
- `cloudflare-backend/schema.sql` is a read-only production schema snapshot from 2026-12-03. It is for reference/fresh environments only; never apply it to the populated production database.


Rider authentication duplicate-account handling updated; Android APK CI remains enabled even when an unrelated test fails.
