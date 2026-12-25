# Easy Suite

[简体中文](README.md) | [English](README.en.md)

Easy Suite is a multi-project repository for cross-device file transfer, self-hosted Markdown notes, table-driven API testing, one-way Google Drive backups, and a Cloudflare remote-access plugin for DeepSeek Harness. Each project is independent with its own configuration and documentation.

## Versions

<!-- versions:start -->
| Project | Current Version |
| --- | --- |
| [EasyDrop](easydrop/) | `1.6.1` |
| [EasyNote](easynote/) | `1.7.2` |
| [EasyTest](easytest/) | `0.4.2` |
| [EasyGSync](easygsync/) | `1.2.6` |
| [EasyDSH](easydsh/) | `0.10.0` |
<!-- versions:end -->

## Projects

### [EasyDrop](easydrop/)

A web-based text and file transfer hub deployed on Cloudflare Workers for exchanging content across computers, phones, and tablets over HTTPS.

- **Key Capabilities**: Isolated user spaces, admin account management, chunked concurrent uploads with resume support, client-side WebP thumbnails, time-limited public download links, Android PWA system share target, and cross-device history sync.
- **Tech Stack**: JavaScript, Cloudflare Workers, D1, R2.
- **Run & Deploy**: Run `npm ci && npm run setup && npm run dev` locally, or `bash deploy.sh` for production.

See [EasyDrop README](easydrop/README.en.md) for details.

### [EasyNote](easynote/)

A self-hosted Markdown note application for individuals and small teams, with an isolated workspace per account.

- **Key Capabilities**: CodeMirror 6 live preview alongside source and reading modes, autosave, folders and manual ordering, task center, Obsidian/Markdown import and export, paginated PDF export, time-limited read-only sharing (1 hour to 1 year), private images and attachments, full-text search, version history, offline notebook, three-way conflict merge, and remote MCP integration.
- **Tech Stack**: React, TypeScript, CodeMirror, pdfmake, PDF.js, Cloudflare Workers, D1, R2, Durable Object.
- **Run & Deploy**: Run `bash dev.sh` locally, or `bash deploy.sh` for production.

See [EasyNote README](easynote/README.en.md) for details.

### [EasyTest](easytest/)

An Excel-driven Python testing framework for APIs and business workflows that compiles XLSX workbooks into deterministic JSON and executes them via CLI, pytest, or Notebook.

- **Key Capabilities**: HTTP, RPC, Database, UI, and scenario orchestration, shared data-driven sets, static preflight checks, offline mocks, file and SQLite snapshots, external screenshot storage, concurrent baseline protection, and self-contained HTML/PDF reports.
- **Tech Stack**: Python 3.12/3.13, pytest, openpyxl, SQLite.
- **Quick Start**: Run `uv sync && uv run pytest`, or `uv run easytest init ../my-tests` to scaffold a new project.

See [EasyTest README](easytest/README.md) for details.

### [EasyGSync](easygsync/)

A cross-platform (macOS / Linux / Windows) single-binary, one-way read-only Google Drive backup tool supporting archive snapshots and incremental file sync.

- **Key Capabilities**: Multi-threaded `.tar.zst` archive snapshots with rolling retention (`archive`), file-level incremental sync (`sync`), trash-based soft delete with dual-threshold circuit breaker, resumable chunked uploads with streaming MD5 verification, OAuth 2.0 (`drive.file` + PKCE) with OS keyring / encrypted file storage, scheduled time-window daemon, and redacted rotating logs.
- **Tech Stack**: Go 1.26+ (`CGO_ENABLED=0` static single binary), SQLite, Zstandard.
- **Install & Run**: Install via one-line installers (`install.sh` for macOS/Linux, `install.ps1` for Windows), or build locally with `make build`.

See [EasyGSync README](easygsync/README.md) for details.

### [EasyDSH](easydsh/)

A standalone remote-access plugin for DeepSeek Harness (DSH) that publishes the DSH Web UI at a fixed HTTPS hostname through Cloudflare Tunnel + Access and verifies Access identities as DSH owner sessions inside the Host process.

- **Key Capabilities**: One-click Cloudflare Tunnel/Access/DNS setup, automatic shared-tunnel ingress port sync, Access JWT/JWKS verification and owner sessions, an identity allowlist, a dedicated settings page, secure DSH Credentials storage, precise cloud cleanup, and packaged `dsh plugin` install/update/uninstall commands (`easydsh-update`, `easydsh-uninstall`).
- **Tech Stack**: Node.js 22.19+, DSH `^0.3.0-rc.4`, Cloudflare Tunnel + Access APIs, local `cloudflared`, esbuild-built precommitted artifacts.
- **Install & Run**: Install with `dsh plugin --profile desktop add "github:chenpey/easy_suite#main&path:/easydsh"`, then update and fully uninstall (Cloudflare resources, profile config and DSH Credentials included) with `dsh plugin --profile desktop exec easydsh-update` and `dsh plugin --profile desktop exec easydsh-uninstall --apply`; verify in the `easydsh` directory with `npm ci --ignore-scripts && npm run check:dist && npm test`.

See [EasyDSH README](easydsh/README.md) for details.

## Requirements

Run project commands inside each project directory:

- **EasyDrop / EasyNote**: Node.js 22+
- **EasyTest**: Python 3.12 / 3.13 with `uv`
- **EasyGSync**: Prebuilt single binaries ready to run, or Go 1.26+ to build from source
- **EasyDSH**: Node.js 22.19+, DSH `0.3.0-rc.4` or a compatible release, plus local `cloudflared` for remote runtime

## Version Management

Each project declares its version source and sync targets in `<project>/version.config.json`. Root [`versions.json`](versions.json) and version tables are generated automatically. To bump and verify versions from the repository root:

```bash
node scripts/version.mjs bump <project> patch   # or minor / major
node scripts/version.mjs check
```

## Clean Reset

Run reset scripts inside each project directory:

```bash
cd easynote && bash reset.sh --local    # Reset local state (keeps .dev.vars)
cd easynote && bash reset.sh --remote   # Reset remote Worker, D1, and R2
cd easydrop && bash reset.sh --local
cd easydrop && bash reset.sh --remote
```

Run `bash deploy.sh` in the project directory afterwards to redeploy.
