<p align="center">
  <img src="assets/flaretune-logo-rounded.svg" alt="FlareTune" width="88" height="88">
</p>

<h1 align="center">FlareTune Manager</h1>

<p align="center">
  <strong>Heavy catalog and ops work locally; keep your Worker light.</strong><br>
  The cross-platform local management companion for FlareTune instances on Windows, macOS, and Linux.
</p>

<p align="center">
  <a href="https://flaretune.arcinks.com/en/docs/manager/"><strong>Documentation</strong></a> ·
  <a href="https://flaretune.arcinks.com/en/">Website</a> ·
  <a href="https://github.com/arctan303/FlareTune">Server Repo</a> ·
  <a href="#quick-start">Quick Start</a>
</p>

<p align="center">
  <a href="https://github.com/arctan303/FlareTune-Manager/releases"><img src="https://img.shields.io/github/v/release/arctan303/FlareTune-Manager?style=flat-square&color=111113" alt="Latest Release"></a>
  <img src="https://img.shields.io/badge/Node.js-22.18%2B%20%7C%2024.11%2B-339933?style=flat-square" alt="Node.js">
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-111113?style=flat-square" alt="Platforms">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-111113?style=flat-square" alt="MIT License"></a>
</p>

<p align="center">
  <a href="README.md">简体中文</a> · English
</p>

---

## Built for Heavy Local Management

- **Guided one-click upgrade wizard (Scheme A).** Pull official prebuilt bundles from GitHub Releases (with `.sha256` verification) or import a local `.tar.gz` archive. Automatically runs preflight binding checks, creates a mandatory FTS5-compatible local D1 `.sql` backup, losslessly migrates legacy `v1.0.4` R2 artist photos to the fixed `v1.1.0` key layout, uploads Workers Assets and Worker/Wasm modules while preserving all bindings (including Durable Objects and Secrets), drives step-by-step server migrations using L2 `SETUP_SECRET`, verifies `/api/instance/status` and `/api/health`, and offers one-click rollback to the previous Worker version if any step fails.
- **Three-tier keychain credentials & decoupled ops mode.** Store L1 Admin passwords, L2 `SETUP_SECRET`, and L3 Cloudflare API tokens / R2 keys securely in your OS keychain. Maintenance, backup, upgrade, and rollback panels remain directly accessible via **Ops Direct Mode** even when an instance returns `503`, `upgrade_required`, `setup_required`, or `recovery_required`.
- **Multi-source catalog & batch lyrics.** Manage Local, YouTube Music, and KuGou Music tracks (including editing artists and albums on cataloged external tracks), artists, artist groups, pinned artist photos, local audio/cover replacement, built-in preview playback, lyrics workbench, bulk lyrics scraping and translation, and CSV/JSON export.
- **Local batch ingest & loudness backfill.** Scan local folders, detect duplicates, and batch-edit tags before upload. Measure EBU R128 loudness with local FFmpeg; files up to 100 MB upload through the Worker, while larger files switch to R2 direct upload once R2 keys are configured.
- **Independent local AI batch jobs.** Configure an OpenAI-compatible endpoint, Gemini, or Ollama locally to run bulk language tagging and lyric translation without hitting Worker execution-time limits, or fall back to instance AI when preferred.
- **Backups, rollbacks & storage audits.** Export directly restorable FTS5-compatible local D1 `.sql` backups, inspect and roll back Worker versions in one click, audit D1/R2 consistency, recover missing external covers across sources, and clean up R2 orphans.

## Quick Start

Requires Node.js `^22.18.0` or `>=24.11.0`. For loudness measurement, install [FFmpeg](https://ffmpeg.org/) on `PATH` (or point `FLARETUNE_FFMPEG` to it).

Listens on `127.0.0.1` only, opens your browser automatically, and supports both English and Simplified Chinese:

```bash
# Always run the latest release (recommended)
npx flaretune-manager@latest
```

Or install globally for frequent use and easy updates:

```bash
npm install -g flaretune-manager
flaretune-manager

# Check and update to the latest release later
flaretune-manager update
```

> **Offline / no-npm fallback**: Prebuilt `.tar.gz` and `.zip` archives (with production dependencies bundled) are also available on the [Releases page](https://github.com/arctan303/FlareTune-Manager/releases) — extract and run `node cli.mjs start`. Profiles, backups, and OS keychain secrets are stored outside the app folder and are preserved across updates.

### Useful CLI Commands

Interactive hidden input by default, or pipe via `--stdin` to avoid leaving secrets in shell history:

```bash
flaretune-manager update
flaretune-manager profile list
flaretune-manager secret set <instance> --password [--stdin]
flaretune-manager secret set <instance> --setup-secret [--stdin]
flaretune-manager secret clear <instance> --password | --setup-secret
flaretune-manager cf list
flaretune-manager cf set <cf-profile> --api-token | --r2-access-key | --r2-secret-key [--stdin]
```

> For Cloudflare API Token permissions, three-tier credentials, guided upgrade steps, and the local security model, see the [FlareTune Manager Guide](https://flaretune.arcinks.com/en/docs/manager/).

## Local Development & Packaging

```bash
npm install
npm run dev          # Start local server without opening a browser
npm test             # Run all tests
npm run pack:release # Build cross-platform .tar.gz / .zip / .sha256 archives in output/
```

## Contributing & License

[Documentation](https://flaretune.arcinks.com/en/docs/manager/) · [Website](https://flaretune.arcinks.com/en/) · [Server Repo](https://github.com/arctan303/FlareTune) · [Android Client](https://github.com/arctan303/FlareTune-Client) · [Issues](https://github.com/arctan303/FlareTune-Manager/issues)

`main` is the only long-lived branch; pull requests from topic branches are welcome.

Original code and documentation are released under the [MIT License](LICENSE). See the server repository's [ASSETS.md](https://github.com/arctan303/FlareTune/blob/main/ASSETS.md) for brand assets.
