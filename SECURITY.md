# Security Policy

## Local-Only Execution Guarantee

- `tsop-mcp` executes 100% locally via `stdio` (MCP) or CLI.
- No source code, ASTs, diffs, or telemetry leave your machine.
- Runtime dependencies are minimized to a single dependency (`typescript`).

## Supply-Chain & Verification

- Starting with `v0.5.1`, releases are published from GitHub Actions using OIDC Trusted Publishing with npm Provenance attestations.
- Refactoring receipts use Ed25519 cryptographic signatures with revocable trust keys (`.tsop/trusted-keys.json`).

## Reporting a Vulnerability

Please report security issues privately via GitHub Security Advisories at:
https://github.com/raytoto0423/tsop-mcp/security/advisories/new

Alternatively, email `dhhwang423@gmail.com` with `[tsop-mcp security]` in the subject line. We aim to acknowledge reports within 48 hours.
