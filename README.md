# `tsop-mcp` — Compiler-Backed Semantic Refactoring MCP Server & CLI

[![npm version](https://img.shields.io/npm/v/tsop-mcp.svg)](https://www.npmjs.com/package/tsop-mcp)
[![CI](https://github.com/raytoto0423/tsop-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/raytoto0423/tsop-mcp/actions/workflows/ci.yml)
[![tsop-mcp MCP server – quality and maintenance score on Glama](https://glama.ai/mcp/servers/raytoto0423/tsop-mcp/badges/score.svg)](https://glama.ai/mcp/servers/raytoto0423/tsop-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >=20](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg)](https://nodejs.org)

> **100% Local Execution · Zero Telemetry · Atomic Rollback**
> `tsop-mcp` runs entirely on your local machine using the real TypeScript Compiler API (`tsc`), Python `ast`/`compile`, and Rust `rustc`/`cargo`. No source code is ever sent to any external server.

Instead of asking AI coding agents to emit thousands of tokens of fragile `search-replace` diffs across dozens of files, `tsop-mcp` lets agents issue a **1-line semantic operation (`Op-Protocol v1.0`)**. The compiler applies the structural refactor across your repository, checks diagnostics, rolls back automatically on compiler regressions, and optionally emits an Ed25519-signed verification receipt.

---

## 30-Second Visual Comparison

![tsop-mcp 30-second animated comparison](./demo/Gemini-30s-demo.gif)

<sub>Static vector version: [demo/Gemini-30s-demo.svg](./demo/Gemini-30s-demo.svg)</sub>

| Approach | Agent Output Needed for Multi-File Refactor | Compiler Verification | Rollback on Regression |
| :--- | :--- | :--- | :--- |
| Standard `search-replace` diffs | Hundreds to thousands of diff tokens across every call site | Manual follow-up `tsc` run | Manual `git checkout` |
| **`tsop-mcp` (`Op-Protocol v1.0`)** | **1 line:** `@rename src/price.ts price -> totalPrice` | **Automatic `tsc` diagnostic delta** | **Instant atomic rollback** |

```bash
# Try it right now with zero installation:
npx -y tsop-mcp plan ./my-project --ops "@rename src/price.ts price -> totalPrice" --json
```

---

## 1-Line / Copy-Paste MCP Setup

### Claude Code
```bash
claude mcp add tsop -- npx -y tsop-mcp mcp
```

### Cursor (`.cursor/mcp.json` or `~/.cursor/mcp.json`)
```json
{
  "mcpServers": {
    "tsop": {
      "command": "npx",
      "args": ["-y", "tsop-mcp", "mcp"]
    }
  }
}
```

### Windsurf (`~/.codeium/windsurf/mcp_config.json`)
```json
{
  "mcpServers": {
    "tsop": {
      "command": "npx",
      "args": ["-y", "tsop-mcp", "mcp"]
    }
  }
}
```

### Antigravity / Project `.mcp.json`
```json
{
  "mcpServers": {
    "tsop": {
      "command": "npx",
      "args": ["-y", "tsop-mcp", "mcp"]
    }
  }
}
```

> **Registries Ready:** Includes [`server.json`](./server.json) (`mcpName: io.github.raytoto0423/tsop-mcp`) for the Official MCP Registry, [`smithery.yaml`](./smithery.yaml) for Smithery, and [`glama.json`](./glama.json) + [`Dockerfile`](./Dockerfile) for Glama.

[![tsop-mcp MCP server – quality and maintenance score on Glama](https://glama.ai/mcp/servers/raytoto0423/tsop-mcp/badges/card.svg)](https://glama.ai/mcp/servers/raytoto0423/tsop-mcp)

### Provided MCP Tools (16)
`tsop_route`, `tsop_map`, `tsop_inspect`, `tsop_plan`, `tsop_apply`, `tsop_rename`, `tsop_signature`, `tsop_move`, `tsop_verify`, `tsop_undo`, `tsop_history`, `tsop_py_map`, `tsop_py_apply`, `tsop_poly_map`, `tsop_poly_apply`, `tsop_audit`

### Experimental Opt-In AIL Module (`v0.5.34+`)
Set `TSOP_EXPERIMENTAL_AIL=1` to expose 2 experimental line-edit tools (`tsop_ail_slice`, `tsop_ail_apply`), or import `tsop-mcp/ail` directly in Node.js. Off by default to preserve the locked 16-tool baseline.

---

## Results & Limits (measured, not marketing)

| Scenario | Result | Notes |
| :--- | :--- | :--- |
| Multi-file structural refactors (rename / addparam / move) | Output tokens down **96–99.8%** vs. search-replace diffs | 108/108 regression tests pass |
| Simple edits on 40 real public-repo tasks (opt-in AIL module) | 40/40 correct, total cost down **60–64%** vs. full-file rewrite | one model (Claude Sonnet 5.5) only |
| Complex edits (signature + call sites, 2-file) | 40/40 correct, total cost down **44%** | lower confidence bound is below 40% |
| Brand-new code generation | ~35% cheaper, 17/18 correct | weakest case |

**Not measured yet:** other models (GPT, Gemini), prompt caching, comparison with existing libraries. **Not for:** single-function logic edits (`tsop_route` will tell the agent to edit directly).

Try it without installing:

    npx -y tsop-mcp plan ./my-project --ops "@rename src/price.ts price -> totalPrice" --json

Found a bug? Open an issue — bugs are fixed and released quickly.

## Status & Scope (Public Beta)

- **Best suited for:** Multi-file structural refactorings (`@rename`, `@addparam`, `@removeparam`, `@reorderparam`, `@move`, `@organize`) across TypeScript (and polyglot Python/Rust repos).
- **Verified baseline:** Core engine matches the locked `v0.5.0` baseline byte-for-byte (108/108 automated unit, adversarial, monorepo, daemon, Ed25519 receipt, and Git PR audit tests passed).
- **Not a replacement for single-function logic edits:** For pure single-function algorithm changes, use standard direct edits (built-in `tsop_route` helps agents decide automatically).
- **Important note on savings:** Multi-file structural edits reduce **output tokens by 96–99.8%** in benchmark suites; total end-to-end API cost savings depend on your prompt/input-token ratio and are currently being benchmarked across live workflows.

---

## Quick Start (CLI)

```bash
# Check installed package & engine version
npx -y tsop-mcp --version

# Dry-run a semantic rename across a TypeScript project
npx tsop-mcp plan ./my-project --ops "@rename src/price.ts price -> totalPrice" --json

# Apply with compiler verification and automatic rollback on errors
npx tsop-mcp apply ./my-project --ops "@rename src/price.ts price -> totalPrice" --write-receipt

# Undo the last TS-Op transaction
npx tsop-mcp undo ./my-project

# Check environment & repository readiness
npx tsop-mcp doctor ./my-project

# Scaffold .tsoprc.json, agent skills, Cursor rules, .mcp.json, and CI verification
npx tsop-mcp init ./my-project --all --ci
```

---

## Key Features

1. **Compiler-Backed TypeScript Engine (`TS-Op`)**: Atomic multi-file `@rename`, `@addparam`, `@removeparam`, `@reorderparam`, `@move`, `@organize` with diagnostic delta checking and zero-byte corruption rollback.
2. **Polyglot `Op-Protocol v1.0` SDK**: Native adapters for TypeScript, Python (`Py-Op`), and Rust (`Rs-Op`), plus JSON Schema (`Draft 2020-12`) validation.
3. **Local Watcher Daemon**: Keeps the TypeScript program warm in memory for sub-second refactors on 100–1,000+ file monorepos.
4. **Ed25519 Trust Store & Git PR Audit**: Sign refactor receipts per developer/agent/CI key, revoke compromised keys (`KEY_REVOKED`), and audit Git PR diffs (`tsop audit`).

---

## Security & Privacy

- Runs strictly locally over `stdio` (MCP) or CLI.
- Only runtime npm dependency: `typescript` (`^5.7.0`).
- Zero network calls, zero analytics, zero telemetry.
- Published with npm Provenance via GitHub Actions OIDC Trusted Publishing (`v0.5.1+`).
- See [SECURITY.md](./SECURITY.md) for vulnerability reporting.

## Links

- **npm:** https://www.npmjs.com/package/tsop-mcp
- **Glama:** https://glama.ai/mcp/servers/raytoto0423/tsop-mcp
- **GitHub:** https://github.com/raytoto0423/tsop-mcp
- **Issues:** https://github.com/raytoto0423/tsop-mcp/issues
- **Changelog:** [CHANGELOG.md](./CHANGELOG.md)

## License

MIT — see [LICENSE](./LICENSE).
