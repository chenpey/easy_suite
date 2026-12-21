# Easy Suite

[简体中文](README.md) | [English](README.en.md)

Easy Suite is a multi-project repository for cross-device file transfer, self-hosted Markdown notes, Mac migration checklists, table-driven API testing, one-way Google Drive backups, the EasyDSH remote access plugin for the DSH Web UI, and Easy Remote, a shared remote-access core with CodeX and DSH adapters. Each project is independent with its own configuration and documentation.

## Versions

<!-- versions:start -->
| Project | Current Version |
| --- | --- |
| [EasyDrop](easydrop/) | `1.6.1` |
| [EasyNote](easynote/) | `1.7.2` |
| [EasyMac](easymac/) | `0.4.6` |
| [EasyTest](easytest/) | `0.4.2` |
| [EasyGSync](easygsync/) | `1.2.5` |
| [EasyDSH](easydsh/) | `0.6.1` |
| [Easy Remote](easyremote/) | `0.3.0` |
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

### [EasyMac](easymac/)

A migration inventory tool that runs on an old Mac to scan installed software and generate a reviewable installation script for a new Mac.

- **Key Capabilities**: Scans Homebrew (Casks and Formulae), Mac App Store apps, standard apps, and web apps; supports search, filtering, and script export via a lightweight local launcher and web UI.
- **Download**: [EasyMac Latest](https://github.com/chenpey/easy_suite/releases/tag/easymac-latest)
- **Tech Stack**: AppleScript, Zsh, HTML, CSS, JavaScript.

See [EasyMac README](easymac/README.en.md) for details.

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

A plugin for DSH (DeepSeek Harness) that publishes the local DSH Web UI on a stable public hostname through Cloudflare Tunnel + Cloudflare Access.

- **Key Capabilities**: One-click Cloudflare setup from the settings page (Access application and Allow policy, Tunnel and ingress, DNS CNAME), Access JWT verification inside the DSH process issuing an `owner` session, managed local `cloudflared`, credentials kept in DSH Credentials instead of plaintext config, and a read-only settings page when accessed publicly.
- **Tech Stack**: JavaScript (Node.js ≥ 22.19), DSH 0.3.x plugin, Cloudflare Tunnel, Cloudflare Access, esbuild.
- **Install & Run**: Open DSH **Plugins → Add plugin**, paste `github:chenpey/easy_suite#main&path:/easydsh`, and install it (uninstall the old version before reinstalling); for local development run `pnpm install && pnpm build && pnpm test`.

See [EasyDSH README](easydsh/README.md) for details.

### [Easy Remote](easyremote/)

A shared Cloudflare Tunnel + Access remote-access core with a CodeX standalone gateway and plugin marketplace, a DSH plugin adapter, launchd / systemd always-on services, and single-file binary releases.

- **Scope**: The CodeX adapter is intended for non-official OpenAI subscription setups (custom model providers, OpenAI API-compatible third-party services, or self-hosted gateways). If you use an official OpenAI subscription directly, use OpenAI's official Remote (mobile client) instead.
- **Core features**: the CodeX adapter provides parallel sessions with live SSE streams, approvals and tool input, thread fork/compact/revert/review, attachments, PTY terminal, file browser/editor, model and config management, account login, and reconnect after refresh; the DSH adapter provides one-click Cloudflare setup, Access JWT verification issuing an owner session, and managed local `cloudflared`. The Codex plugin marketplace entry needs no local Node.js: it downloads and verifies a single-file binary, registers an always-on launchd / systemd service, and sends approval, completion, and desktop-task webhook notifications. Both adapters share a single `easyremote` Tunnel and one `cloudflared` process, while Access applications and DNS records remain per public hostname.
- **Stack**: JavaScript (Node.js ≥ 22.19), Codex app-server JSON-RPC, DSH 0.3.x plugin, Cloudflare Tunnel, Cloudflare Access.
- **Run**: for the CodeX adapter add `chenpey/easy_suite` (sparse path `easyremote/src/adapters/codex`) in the Codex Desktop plugin marketplace, or run `node ./bin/easyremote.js start` / `easyremote service install` and finish one-click setup at `http://127.0.0.1:4780`; for the DSH adapter paste `github:chenpey/easy_suite#main&path:/easyremote/src/adapters/dsh` in DSH Plugins. `npm run build:binary` builds the four-platform single-file binaries (Bun first, Node SEA fallback). Run `npm test` at the project root, and `npm test` inside `src/adapters/dsh` for the DSH adapter tests.

See [Easy Remote README](easyremote/README.md) for details.

## Requirements

Run project commands inside each project directory:

- **EasyDrop / EasyNote**: Node.js 22+
- **EasyMac**: macOS 13+ (unzip the release package, run the one-time authorization command from `首次使用.txt` in Terminal, then double-click `EasyMac.app` directly)
- **EasyTest**: Python 3.12 / 3.13 with `uv`
- **EasyGSync**: Prebuilt single binaries ready to run, or Go 1.26+ to build from source
- **EasyDSH**: Node.js 22.19+, pnpm, and DSH 0.3.x; public access additionally requires `cloudflared` on the local machine
- **Easy Remote**: Node.js 22.19+; the CodeX adapter requires Codex CLI, the DSH adapter requires DSH 0.3.x, and public access additionally requires `cloudflared` on the local machine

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
