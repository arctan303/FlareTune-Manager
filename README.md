# FlareTune Manager

Cross-platform local management companion for [FlareTune](https://github.com/arctan303/FlareTune) instances (Windows / macOS / Linux).

Runs a loopback-only (`127.0.0.1`) Node.js service with a local Web UI so heavy I/O, media analysis, and Cloudflare infrastructure operations stay off the Worker while lightweight catalog mutations go through FlareTune admin APIs.

## Capabilities

- **Multi-Instance & Credential Pool**: Isolated per-instance profiles (`URL`, admin credentials, `SETUP_SECRET`, Worker/D1/R2 bindings) with a shared Cloudflare credential pool stored in the OS keychain (`just-secrets`).
- **Multi-Source Catalog Management**: Manage local & third-party (YouTube Music) tracks, artists (with cross-page merging & merged-group cards), and albums; double-click cover audio preview; local track cover/audio replacement, multi-artist ordering, and single-track loudness analysis.
- **Local Batch Ingest & Loudness Backfill**: Scan local folders, detect duplicates, edit metadata before ingest, measure EBU R128 loudness via FFmpeg, and upload via Worker (≤100 MB) or R2 S3 direct upload (>100 MB).
- **Instance Maintenance & System**: D1 `.sql` local backup, DB upgrade wizard, Worker Versions listing & 1-click rollback, R2/D1 consistency audit & orphan cleanup.

## Quick Start

```bash
npm install
npm start
```

Or via CLI:

```bash
node cli.mjs --help
node cli.mjs start --port 14573
node cli.mjs profile list
node cli.mjs secret set <instance> --field password
node cli.mjs cf list
```

## Testing

```bash
npm test
```
