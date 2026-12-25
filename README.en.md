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

- **Multi-source catalog & batch lyrics.** Manage local and enabled third-party tracks, artists, and albums from a desktop web panel, with cross-page artist-group merging and photo management, local audio/cover replacement, built-in preview playback, a lyrics workbench, bulk lyrics fetching and translation, and CSV/JSON export.
- **Local batch ingest & loudness backfill.** Scan local folders, detect duplicates, and batch-edit tags before upload. Measure EBU R128 loudness with local FFmpeg; files up to 100 MB upload through the Worker, while larger files switch to R2 direct upload once R2 keys are configured.
- **Independent local AI batch jobs.** Configure an OpenAI-compatible endpoint, Gemini, or Ollama locally to run bulk language tagging and lyric translation without hitting Worker execution-time limits, or fall back to instance AI when preferred.
- **Backups, rollbacks & storage audits.** Optionally connect a Cloudflare credential profile to export FTS5-compatible local D1 `.sql` backups, run migration SQL, inspect and roll back Worker versions in one click, audit D1/R2 consistency, recover missing external covers, and clean up R2 orphans.

## Quick Start

Requires Node.js `^22.18.0` or `>=24.11.0`. For loudness measurement, install [FFmpeg](https://ffmpeg.org/) on `PATH` (or point `FLARETUNE_FFMPEG` to it).

1. Start the local service (listens on `127.0.0.1` only and opens your browser automatically):

   ```bash
   npx flaretune-manager
   ```

   Or install globally for frequent use:

   ```bash
   npm install -g flaretune-manager
   flaretune-manager
   ```

2. Enter your FlareTune instance URL and admin credentials to connect (passwords can be saved to your OS keychain).
3. Start managing your library and ingesting tracks. To unlock D1 backups, Worker rollback, storage audits, or `>100 MB` direct uploads, add a Cloudflare profile under **Settings → Cloudflare Credential Pool**.

> For Cloudflare API Token permissions, CLI commands, feature walkthroughs, and the local security model, see the [FlareTune Manager Guide](https://flaretune.arcinks.com/en/docs/manager/).

## Local Development

```bash
npm install
npm run dev   # Start local server without opening a browser
npm test      # Run tests
```

## Contributing & License

[Documentation](https://flaretune.arcinks.com/en/docs/manager/) · [Website](https://flaretune.arcinks.com/en/) · [Server Repo](https://github.com/arctan303/FlareTune) · [Android Client](https://github.com/arctan303/FlareTune-Client) · [Issues](https://github.com/arctan303/FlareTune-Manager/issues)

`main` is the only long-lived branch; pull requests from topic branches are welcome.

Original code and documentation are released under the [MIT License](LICENSE). See the server repository's [ASSETS.md](https://github.com/arctan303/FlareTune/blob/main/ASSETS.md) for brand assets.
