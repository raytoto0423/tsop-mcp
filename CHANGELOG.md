# Changelog

All notable changes to `tsop-mcp` are documented in this file.

## [0.5.4] - 2026-12-28

### Improved
- **MCP Tool Description Quality & Disambiguation (Glama TDQS upgrade)**:
  - Added MCP `initialize` server `instructions` with clear workflow & tool selection boundaries (`route` → `map` → `plan` → single-op vs batch vs polyglot `apply` → `verify`/`audit`/`undo`).
  - Added standard MCP tool `annotations` (`title`, `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) across all 16 tools.
  - Added complete parameter `description` and `default` metadata to every schema property across all 16 tools.
  - Clarified explicit "When to use / When NOT to use" boundaries between single-op TypeScript shortcuts (`tsop_rename`, `tsop_signature`, `tsop_move`), batch `tsop_apply`, Python-only (`tsop_py_*`), and polyglot/Rust (`tsop_poly_*`), plus detailed modes for `tsop_verify` vs `tsop_audit`.
  - Replaced HTML-like angle brackets in `tsop_apply` command syntax docs with plain uppercase tokens so registry renderers preserve all placeholders.
- Added animated 30-second side-by-side comparison GIF (`demo/Gemini-30s-demo.gif`) alongside the SVG in `README.md` and npm package files.

### Unchanged (Verified Baseline)
- Zero changes to `Gemini-tsop-engine.mjs`, `Gemini-op-protocol.mjs`, `Gemini-pyop-adapter.mjs`, `Gemini-rsop-adapter.mjs`, or `Gemini-tsop-daemon.mjs` (108/108 verified baseline + 11/11 monorepo edge-case audit preserved byte-for-byte).

## [0.5.3] - 2026-12-28

### Added
- Glama metadata manifest (`glama.json`) with verified maintainer `raytoto0423`.
- Lightweight `node:22-slim` `Dockerfile` and `.dockerignore` for Glama automated builds, security scanning, and containerized `stdio` execution.
- Glama Score & Card badges and directory link in `README.md`.
- `registryBaseUrl` in `server.json` for Official MCP Registry compatibility and expanded CI checks for `glama.json` and MCP `tools/list` (16 tools).

### Unchanged (Verified Baseline)
- Zero changes to `Gemini-tsop-engine.mjs`, `Gemini-op-protocol.mjs`, `Gemini-pyop-adapter.mjs`, `Gemini-rsop-adapter.mjs`, or `Gemini-tsop-daemon.mjs` (108/108 verified baseline preserved byte-for-byte).

## [0.5.2] - 2026-12-28

### Added
- Official MCP Registry manifest (`server.json`) and `mcpName` (`io.github.raytoto0423/tsop-mcp`) in `package.json` for registry ownership verification.
- Smithery deployment configuration (`smithery.yaml`) for `stdio` + `npx` launch.
- 30-second side-by-side visual comparison asset (`demo/Gemini-30s-demo.svg`) embedded directly in `README.md`.
- Copy-paste MCP setup snippets for Claude Code (`claude mcp add`), Cursor, Windsurf, and Antigravity.
- CLI `--version` / `-v` flag and synchronized package version reporting in `--help`, `doctor`, and MCP `initialize` `serverInfo`.

### Unchanged (Verified Baseline)
- Zero changes to `Gemini-tsop-engine.mjs`, `Gemini-op-protocol.mjs`, `Gemini-pyop-adapter.mjs`, `Gemini-rsop-adapter.mjs`, or `Gemini-tsop-daemon.mjs` (108/108 verified baseline preserved byte-for-byte).

## [0.5.1] - 2026-12-28

### Added
- Public GitHub repository metadata (`repository`, `homepage`, `bugs`, `author`) in `package.json`.
- GitHub Actions OIDC Trusted Publishing workflow (`.github/workflows/publish.yml`) with npm Provenance (`--provenance`) and tag-to-version consistency guard.
- Multi-Node CI workflow (`.github/workflows/ci.yml`) covering Node.js 20, 22, and 24 for CLI, MCP JSON-RPC handshake, and `npm pack --dry-run`.
- `CHANGELOG.md`, `SECURITY.md`, and upgraded `README.md` with badges and 30-second comparison table.

### Unchanged (Verified Baseline)
- Zero changes to the core `v0.5.0` engine, MCP server, CLI, or polyglot adapters (byte-for-byte identical to the 108/108 verified baseline).

## [0.5.0] - 2026-12-28

### Added
- Initial public beta release on npm (`tsop-mcp@0.5.0`).
- Compiler-backed TypeScript refactoring engine (`@rename`, `@addparam`, `@removeparam`, `@reorderparam`, `@move`, `@organize`) with atomic rollback.
- Polyglot `Op-Protocol v1.0` SDK with Python (`Py-Op`) and Rust (`Rs-Op`) adapters and JSON Schema validation.
- Local watcher daemon, Ed25519 multi-key trust store, and Git PR compliance auditor (`tsop audit`).
- 16 MCP tools over `stdio` + CLI (`tsop` / `tsop-mcp`).
