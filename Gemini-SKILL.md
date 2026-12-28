---
name: tsop
description: Compiler-backed atomic TypeScript, Python & Rust (Op-Protocol v1.0) refactoring with persistent watcher daemon, Org Multi-Key Ed25519 Trust Store, Git PR Diff Auditor, and automatic compiler rollback.
---

# Op-Protocol v1.0 / TS-Op v0.5.0 Polyglot Refactoring Skill (`TS-Op` + `Py-Op` + `Rs-Op`)

## When to Use Op-Protocol vs Standard Search-and-Replace
1. **USE `tsop op apply` / MCP `tsop_poly_apply` (auto-routes TS · Python · Rust)** for multi-file structural edits:
   - **TypeScript (`TS-Op`)**: `@rename` (including `Class.m`, `Interface.p`, `Type.p`, `Enum.m`), `@addparam`/`@dropparam`/`@reorderparam` (including constructors), `@move`, `@organize` — verified by incremental `tsc`.
   - **Python (`Py-Op`)**: AST + `tokenize` exact `@rename`, `@addparam`, `@move` — comments/strings untouched, verified by `compile()`.
   - **Rust (`Rs-Op`)**: Comment/raw-string/lifetime-safe `@rename`, `@addparam`, `@move` (auto-registers `pub mod` & rewrites `use crate::...`) — verified by real `rustc` / `cargo check` with atomic `E0308` rollback.
2. **USE Direct Search-and-Replace** for:
   - Pure single-function internal logic bug fixes (avoids loading repo-wide symbol maps).
   - Non-code config files (Markdown, JSON, CSS, YAML).

## Zero-Overhead Polyglot & Enterprise Governance Workflow
```bash
# 0. Check registered Op-Protocol v1.0 adapters (TypeScript, Python, Rust)
node Gemini-tsop-cli.mjs op adapters

# 1. Auto-detect & map all supported languages in one call
node Gemini-tsop-cli.mjs op map .

# 2. Apply atomically with one-shot Ed25519 signed PR receipt (language auto-inferred!)
node Gemini-tsop-cli.mjs op apply . --sub src --ops "@rename billing.ts calcFee -> computeFee" --sign --write-receipt
node Gemini-tsop-cli.mjs op apply . --sub rs_app --ops "@rename pricing.rs calc_fee -> compute_fee" --sign --write-receipt

# 3. Manage Org Multi-Key Trust Store (.tsop/trusted-keys.json) & key revocation
node Gemini-tsop-cli.mjs keygen . --owner dev@acme.dev --role developer --trust
node Gemini-tsop-cli.mjs trust list .
node Gemini-tsop-cli.mjs trust revoke . --key-id <keyId> --reason "rotated"

# 4. Audit entire Git PR diff against signed receipts & enforce coverage % gate
node Gemini-tsop-cli.mjs audit . --require-signature --min-coverage 90 --md

# 5. Install Git pre-commit hook or roll back any TS/Py/Rust transaction safely
node Gemini-tsop-cli.mjs hook install . --require-signature
node Gemini-tsop-cli.mjs undo .
```

## Supported Op-Protocol v1.0 Syntax
```text
@rename <file> <OldSymbol|Parent.member> -> <NewName>
@addparam <file> <Func|Class.method|Class.constructor> (<param>: <Type>) [call:<argExpr>]
@dropparam <file> <Func|Class.method|Class.constructor> <paramName>
@reorderparam <file> <Func|Class.method|Class.constructor> <p1,p2,...>
@move <fromFile> <Symbol> -> <toFile>
@organize <file|*>
@replace <file> <Symbol|Class.member>
<<<
export function example() { ... }
>>>
```

## Safety & Governance Guarantees
- Real compiler verification (`tsc`, Python `compile()`, `rustc`/`cargo check`) with atomic 0-byte rollback.
- Formal JSON Schema (`Gemini-op-protocol-v1.schema.json`) + `.tsoprc.json` policy guardrails.
- Org Multi-Key Ed25519 Trust Store with instant `KEY_REVOKED` enforcement.
- Git-Native PR Diff Auditor (`tsop audit`) prevents unverified raw edits from slipping past CI.
