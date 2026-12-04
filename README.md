# Central application update store

This public repository is the shared distribution point for departures-mil
desktop and Android applications. Each app keeps its own ID, version sequence,
platform channels, and signing identity.

## Layout

- `apps.json` registers public source repositories that already publish the
  common `latest.json` manifest.
- `feeds/<app-id>/latest.json` is the app-scoped update manifest consumed by
  migrated clients.
- `mobile-<app-id>` branches contain the latest manifest, web package, APK, and
  delta assets. They are the CORS-enabled raw-download mirror for browser-based
  Android clients; desktop clients continue to download from central Releases.
- `feeds/lokal-ai/latest.yml` is the Electron updater feed for Lokal AI.
- GitHub Releases hold the corresponding APKs, desktop packages, and delta
  assets. Tags use `<app-id>-v<version>`, so versions from different apps do
  not collide.

The hourly sync imports the latest public release for each registered app,
validates file sizes and SHA-256 values, republishes its assets centrally, and
rewrites manifest URLs to the central release. Delta assets are preserved.

## Manual sync

Run the `Sync app releases to central store` workflow from Actions, or run
`node scripts/sync-releases.mjs` with `GITHUB_TOKEN` and
`CENTRAL_REPOSITORY=departures-mil/uygulama-guncellemeleri` set.

Use `--dry-run` to validate manifests without publishing. `--only <app-id>`
limits a run to one registered app.

Applications must be migrated to their central feed before their old
per-application release channel is retired. Existing release sources remain
available during that transition.

Lokal AI Electron builds use the generic feed above. Publish its Windows
installer with:

```powershell
node scripts/publish-electron-update.mjs --version 1.0.1 --installer "release\Lokal AI Setup 1.0.1.exe" --notes "deneme"
```

The app-release sync workflow waits for a published Lokal AI Electron feed
before mirroring other releases. It keeps that release marked as GitHub's
latest release so legacy Electron clients cannot mistake another app's
release for a Lokal AI update.
