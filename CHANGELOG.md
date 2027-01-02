# Changelog

All notable changes to `tsop-mcp` are documented in this file.

## [0.5.35]

### Fixed
- README results table: the AIL baseline is SEARCH/REPLACE diffs with the full file as input (not full-file rewrites). Complex-edit row now lists 44% (95% CI 38-49%) vs. full-context diffs and 14% vs. trimmed-context diffs; the earlier-version Hono row is marked as not comparable. No code change.

## [0.5.34]

### Added
- Experimental opt-in AIL (AI Line-Edit & Top-Level Insertion) module (`tsop-mcp/ail`, `Gemini-ail-module.mjs`): function slicer with smart reference context (`R1`/`R3`/`R4`), SHA-256 `sourceHash` stale-source guard, v10 repair layer + v104c output cleaner, `@+after`/`@+before` top-level declaration insertion, `--- @<fn>` multi-block edits, optional `allowUnusedLocals`, and syntax/semantic/stray verification with rollback.
- Opt-in MCP tools `tsop_ail_slice` and `tsop_ail_apply` exposed only when `TSOP_EXPERIMENTAL_AIL=1`. Default 16-tool surface and `TSOP_TOOLSET=lite` (8-tool) baseline are unchanged.

## [0.5.33]

### Added
- `detail: "summary"` (per call) or env `TSOP_RESPONSE=summary` on `tsop_apply`, `tsop_rename`, `tsop_signature`, `tsop_move`, `tsop_py_apply`, `tsop_poly_apply`: successful edits omit the applied diff, timings, duplicate file lists, echoed ops and metrics. Measured on a 20-task free benchmark: response tokens -90% (modify) and -74% (new). Failures and dry-run diffs are unchanged; default stays `full`.

## [0.5.32]

### Changed
- tsconfig is now parsed by the TypeScript compiler (`parseJsonSourceFileConfigFileContent`): `extends` chains (relative and package), inherited `paths`/`baseUrl`, JSONC comments and trailing commas are honoured; edits to an extended config invalidate the cache.
- Refused `tsop_rename` / `tsop_signature` / `tsop_move` / `tsop_apply` calls now return a machine-readable `fallbackAction` (`action`, `tool`, `retry`, `retryWith`, `maxRetries`) next to `nextStep`, so callers do not loop on the same refused call.

## [0.5.31]

- MCP tool responses are now compact JSON (no indentation), reducing input tokens re-read on every follow-up turn. No behavior change.

## [0.5.30]

### Changed
- `@addparam` / `@reorderparam` / `@signature`: "Function not found" now says why (object-literal method unsupported, class has no such method and lists the real ones, non-function variable, missing class/file) so an AI caller fixes the op in one retry instead of several.

## [0.5.29]

- Require locked installs and successful regression and MCP tests on Node 20, 22 and 24 before tag or manual publication.

## [0.5.28]

### Fixed
- `@move`: binding a deferred function (arrow/function expression) no longer counts as load-time execution, so valid moves are no longer refused.
- `@move`: a sole import left unused after extraction is kept as a bare side-effect import to preserve runtime init order.
- `@move`: importers whose named imports all move are retargeted in place; unrelated files are skipped (faster).

### Changed
- Server instructions: simple local optional-parameter edits with unchanged callers may be done by hand; compiler-backed tools stay the default for renames, moves and signature changes.

## [0.5.27]

### Fixed
- Symbol/file/param not-found errors now give the real cause and the correct next step instead of a misleading name-clash hint.
- Composite refactors: if a write failure leaves a file damaged and recovery also fails, the result is reported as a failure with the affected file paths (previously shown as recovered).

## [0.5.26]

### Fixed
- Router: "fix parameter validation inside function" and Korean "인자 검증 버그 수정" no longer route to `@addparam`; real add-param phrasing (EN/KO) still does.
- `@addparam` optional-param guard now follows `const g = f` aliases, so `arr.map(g)` is refused instead of passing the index into the new parameter.
- `@move`: other declarators in the same multi-declarator statement that use the moved symbol at load time are now detected.

### Added
- `tsop_map` accepts `glob`, `query` and `maxTokens` filters (`truncated: true` when cut).

## [0.5.25]

### Fixed
- CI: commit the missing `Claude-v0523-probe.mjs` test helper (the 0.5.23 regression test imported it).

## [0.5.24]

### Fixed
- Node 20 startup: `enableCompileCache` is no longer a named import (it is absent before Node 22.1), so the engine loads on Node 20 again.

## [0.5.23]

### Fixed
- `@rename` spread guard: also refuses collisions through union-typed spreads (`{ ...(c ? a : b), q }`, checked per union member) and `Object.assign(target, ...sources)`. Regression: `Claude-v0523-ts-test.mjs`.

## [0.5.21]

### Fixed
- Py-Op `@move`: when the source module still has top-level side effects (calls, loops, non-literal assignments), a consumer whose only imported name was moved keeps importing the source module (`import a as _tsop_keep_a  # noqa: F401`), so that init code still runs. Pure modules get no extra import.

## [0.5.20]

### Fixed (silent-corruption guards; all tsc-clean cases found by adversarial differential testing)
- `@rename`: refuses a property rename that makes an object literal with spread get a duplicate key (a later value would silently overwrite an earlier one).
- `@addparam` (optional/`call:_`): refuses when the function is passed as a callback (`arr.map(f)`, `bind`) whose caller could feed the new parameter.
- `@addparam call:EXPR`: refuses when a free name in EXPR is shadowed at a call site.
- `@reorderparam` / `@dropparam` / `@addparam call:EXPR`: refuse when a method is called through a structurally compatible interface/type literal that reference search cannot see.
- `@move`: refuses TDZ-at-load (const/class/enum into a file that uses it at module load, directly or via helper); refuses moving `__dirname`/`__filename`/`import.meta`/relative-path code across directories; keeps `import './origin'` for consumers when the origin has top-level init code; no longer adds an unused import for a merely shadowing local.
- `@organize`: does not re-sort imports when an imported local module has load-time side effects.
- `@addimport`: no longer glues the import onto a trailing comment of a comment-only file.
- Journal: `.tsop/` now gets a self-ignoring `.gitignore`, so `.tsop/journal.jsonl` no longer shows in the user's `git status`.

Not yet fixed: Py-Op `@move` still drops the origin import for consumers when the origin has top-level side effects.

## [0.5.19]

### Changed
- **Tool-selection nudge for low-cost models.** A benchmark showed a cheap model with tsop attached made 0 tsop calls on a rename task. Server instructions now start with an imperative ("ALWAYS use tsop tools FIRST for rename / signature change / move") and `tsop_rename`, `tsop_signature`, `tsop_move` descriptions lead with "USE THIS ...; do not edit by hand". No behavior change in the engine.

## [0.5.18]

### Fixed
- **Silent semantic change when renaming a re-exported symbol.** Renaming `price` -> `cost` where a barrel does `export * from './a'` and also an explicit `export { cost } from './b'` used to apply with no warning (explicit exports win over `export *`, so consumers silently received `b`'s `cost`; `[1,9]` became `[9,9]`, tsc still passed). `@rename` now rejects it up front, naming the module. Works through multi-level barrels. Regression: `Claude-v0518-reexport-test.mjs`.

## [0.5.17]

### Fixed
- `@organize` and `@create` now run paths through `normRelPath`, so duplicate separators (`src\\\\consumer.ts`, `src//new.ts`) no longer fail with `Unknown file` / `Could not find source file` (the last 2 of 10 ops missed by 0.5.15). Regression: `Claude-v0516-ts-test.mjs`.

## [0.5.16]

### Performance
- Cold plan/apply faster (~25% on the 25-file Hono bench T1: 3.08s -> ~2.3s): virtual `/repo/...` probes no longer hit the disk, `node_modules` existence checks use one cached `readdir` per directory, and Node's V8 compile cache is enabled (disable with `TSOP_NO_COMPILE_CACHE=1`).

## [0.5.15]

### Fixed
- Paths with duplicate separators (`src\\\\core.ts` -> `src//core.ts`) are collapsed by `normRelPath`, no more `Unknown file`.
- `BLOCKED` plans (policy / strictCheck rollback) now report `baselineErrors`, `baselineExternalNoise` and real `linesAdded`/`linesRemoved` instead of `null`/`0`.

## [0.5.14]

### Fixed
- **Windows backslash paths** (`src\\utils\\pricing.ts`) are now normalised in one shared helper (`normRelPath`) used by every op entry point (`@rename`, `@addparam`, `@dropparam`, `@reorderparam`, `@replace`, `@patch`, `@addimport`, inspect/signature). Previously only `@organize`/`@create` accepted them and the rest failed with `Unknown file`.

### Performance
- Cold `plan` on a real project with `node_modules` is ~30-40% faster: `node_modules` existence/stat probes and bare-module resolutions are memoised per service, and the confirm-on-cold-program reset (`BLOCKED` path) no longer re-parses unchanged library files.

## [0.5.13]

### Fixed
- **Module resolution**: relative imports inside `node_modules` (`export * from './inner'`) and bare packages now resolve in the virtual FS (the `/node_modules` directory probe was missing), removing the false TS7006 noise (e.g. Hono).
- **`@organize`**: files with side-effect imports (`import './polyfill'`) are only pruned of unused imports, never re-sorted (ESM init order kept); `{ a, b }` spacing is preserved; backslash paths (`src\\core.ts`) are accepted.
- **`verify --require-signature`** (single tx): uses the receipt saved by `op apply --sign --write-receipt` instead of the unsigned journal reconstruction (no more false UNSIGNED).
- **`tsop op map` / `tsop_poly_map`**: Python section no longer prints `undefined`; Python tokens are counted in the totals.
- **`@addimport`**: new imports go after `'use client'` / `'use strict'` directives.
- **`@create`**: Windows backslash paths (`..\\x.ts`, `node_modules\\x.ts`) are rejected like `/` paths; backslashes are normalised.

## [0.5.12]

### Added
- **`@create FILE.ts <<< code >>>`**: create a new TypeScript file inside `tsop_apply` (refuses existing files, case-collisions, protected dirs, non-TS). Later ops in the same batch can target it.
- **`@addimport FILE import ...`**: add an import; merges names into an existing import of the same module, no-op if already present, errors on a local-name clash from another module.
- **`@patch FILE Symbol|Class.member <<< old === new >>>`**: replace one unique snippet inside a symbol instead of resending the whole body (the old/new text are separated by a line containing only `===`). Fails if the snippet is missing or ambiguous.

## [0.5.11]

### Fixed
- **Real `node_modules` typings**: the project's `node_modules` (e.g. `@types/node`) is now overlaid read-only onto the virtual FS. `Buffer`, `http` callbacks etc. resolve like plain `tsc` (no more TS2591/TS7006 false positives), so `strictCheck` can stay on and still catches genuinely new errors such as a missing import. The 0.5.9/0.5.10 noise split remains as a fallback when packages are not installed.

## [0.5.10]

### Fixed
- **External-noise split**: missing ambient types (TS2580-2584, TS2591-2593, e.g. `process` without `@types/node`) are now counted as environment noise together with the implicit-any diagnostics, so `baselineExternalNoise` matches the real baseline.
- **`verify --typecheck`**: `typecheckResult` now reports `externalNoise`, lists only real diagnostics in `errors`, and moves the noise into `warnings` (CLI prints them as NOTE), like plan/apply.

## [0.5.8]

### Fixed
- **Py-Op `@rename`**: refuses (instead of silently breaking code) when a module that re-exports the symbol (`from .a import calc` in `__init__.py` or any chain module) is consumed under the old name elsewhere; refuses when the name or the target module is reached by string (`getattr/hasattr/setattr/delattr(.., 'name')`, `importlib.import_module('mod')`, `__import__`). Class-method renames now follow `from a import Foo as F` aliases (calls, instances, subclasses) while leaving unrelated same-named methods untouched.

## [Unreleased]

### Fixed (V6-01..V6-42)
- **Receipts / audit / policy**: `auditGitPr` no longer counts `COMPILER_CHECK_FAILED` receipts as compliant; `verifyReceipt` requires `compilerCheck.passed === true` with 0 new type errors and `policyCheck.passed !== false` (missing or false = failure); receipts of transactions that ran with `strictCheck:false` and no measured result are never `VERIFIED` (Rs-Op now measures with a non-blocking rustc check); `forbidExplicitAny` parses added fragments in class/interface/object contexts (catches `(any)`) and ignores comments and string literals; subDir projects use their own `tsconfig.json` (`paths`/`baseUrl`).
- **TS-Op**: `@move` blocklist is case-insensitive, refuses to create a file that already exists on disk (ignored dirs such as `dist/`), detects indirect cycles through importers (3-file TDZ), refuses unsafe `import * as ns` consumers, no longer self re-exports into a barrel, and ignores shadowed locals; `@rename` sees string-literal computed members in related classes, rejects static+instance ambiguity, and allows `import { x as localX }` consumers; `@replace` rejects merged declarations and static/instance ambiguity; `@reorderparam` treats `declare` globals as mutable; `@addparam` parser accepts a regex literal after `=>`.
- **Py-Op / Rs-Op**: class-body attributes, `super()` receivers, `@staticmethod`/`@classmethod` call positions, star-import callers and sources, shebang/coding-comment placement, `src/` layouts, hierarchy/attribute collisions, semicolon siblings; Rust module-path and `as`-alias resolution, `pub use` preservation, inner-attribute placement, closure parameters, `@addparam` shadowing and `use` rebinding guards, case-insensitive `target/` blocklist.
- **Daemon / MCP / CLI / Polyglot**: a directory rename triggers a full rescan; `tsop_signature` allows `{ call: boolean }` in `paramDecl`; `tsop_poly_apply`/`applyPolyglot` with `sign` roll back and report `ok:false` when the receipt cannot be written/signed; `planPolyglot` plans chained same-language ops together; `@replace` block end must be exactly `>>>`; inline `\n` expansion skips regex literals; `tsop op apply` honours `.tsoprc.json` `strictCheck`.

### Fixed (V5-01..V5-35)
- **Security / receipts**: `@move` destinations must be TypeScript sources outside `.git`, `.tsop` and `node_modules`; a malformed `trusted-keys.json` fails closed (key revocations can no longer be erased); `./`-prefixed `protectedPaths` match; `forbidExplicitAny` is AST-based (tuples, generics, arrows, comments, multi-line); receipts that recorded `compilerCheck.passed === false` are `COMPILER_CHECK_FAILED`, never `VERIFIED`; directory entries in `changedFiles` no longer crash; `verifyAllReceipts` reports project-relative paths.
- **TS-Op**: `@dropparam` refuses arguments with computed keys/spread; `@reorderparam`/`@addparam`/`@dropparam` refuse ambiguous static+instance methods; `@reorderparam` no longer trusts ambient `var` globals; `@move` is scope-aware for shadowed names, resolves tsconfig path aliases, follows indirect load-time cycles, refuses `export * as ns` barrels and aliased imports in the destination, and keeps value imports for merged type+const; `@rename` sees constructor parameter properties in related classes; `@replace C.constructor` targets the implementation of overloaded constructors.
- **Py-Op / Rs-Op**: subclass-override, star-import, dunder, shadowing, callback and helper-hijack guards; keyword-form call args for `@addparam`; Rust local-closure/macro/cross-type collisions, nested-module registration and tuple-index tokenization.
- **Daemon / MCP / CLI**: named-pipe `ENOENT` retry, half-closed requests, live `watcherActive`; string/regex-aware `tsop_signature` guards; mixed-language `applyPolyglot` with rollback and `@organize *` auto language; `--flag=value` parsing and comment-safe inline `\n` expansion.
- Note: Gemini's V5-34 regex probe (`/)/`) is an invalid JavaScript regex (TS1508); the repro copy now uses `/[)]/`.

### Fixed (V4-01..V4-28)
- **Receipts / trust**: `verifyReceipt` rejects `changedFiles` and `subDir` that escape the project and non-object receipts; `verifyAllReceipts` no longer crashes on `null`/escaping receipts; once `.tsop/trusted-keys.json` exists it is the only trust authority (no fallback to `tsop.pub.pem`/env key), and a signature that cannot be verified is never reported `VERIFIED`. `revokeTrustedKey` needs a real (>= 8 char, unambiguous) key id; a malformed `.tsoprc.json` now fails closed.
- **Paths**: receipt `outPath`/`receiptPath`/`receiptsDir`/key paths are confined to the project for MCP/daemon/library callers (`allowExternalPaths` is only set by the local CLI); `detectProjectLanguages` honours containment; MCP `file`/`fromFile`/`toFile` reject whitespace (DSL injection); `protectedPaths` match case-insensitively; policy catches `@ts-expect-error` and nested `any`.
- **TS-Op**: `@addparam` refuses call args when the body reads `arguments` and emits optional params on overload signatures; `@move` refuses default exports, destination-shadowed globals/helpers and load-time circular imports, and keeps `export *` barrels complete; `@rename` refuses static `name/call/bind/...`, follows `import {x}; export {x}` barrels; `@reorderparam` sees parenthesized `++/--` writes; `@replace` handles get/set pairs atomically.
- **Py-Op**: collision-safe `@rename`, exact module matching, receiver-aware method rename incl. multi-level subclasses, `@addparam` with `*args`/shadowing/trailing commas, `from . import x` and dotted-module use, `@move` import placement after docstring/`__future__`, safe `@move` targets.
- **Rs-Op**: aliased/nested `use` trees and module-qualified `Type::method` are handled, token-based `@move` rewrite (strings/attributes untouched), `'\''` and raw identifiers, `@addparam` rejects unresolved receivers (`Vec::push`), safe `@move` targets.
- **Daemon / audit / CLI**: `callDaemon` fails fast on EOF without newline; `auditGitPr` accepts `subDir` with a trailing slash; inline `--ops` keeps `\n` inside string literals.

### Fixed (V3-01..V3-24)
- **Containment**: `subDir`, `journalPath`, receipt `subDir`, git-hook name and daemon `rootDir` can no longer escape the project root; `protectedPaths` is evaluated on project-relative paths even with `subDir`, with a linear-time glob matcher (no ReDoS).
- **MCP**: `tsop_signature` rejects intra-line DSL injection (unbalanced `paramDecl`/`callArg`, `call:` inside `paramDecl`); header-framed input starting with `Content-Type` is no longer parsed as NDJSON.
- **TS-Op**: `@rename` refuses to hijack used lib globals and implicit-protocol member names (`toString`, `then`, ...); `@reorderparam` detects destructuring writes and live ESM `let` bindings; `@dropparam` refuses getter defaults and parameter properties; `@move` refuses aliased imports of the destination, keeps BOM/shebang/`'use client'` first; `@replace` only strips an outer fence, replaces the overload implementation, and CLI `--file` no longer rewrites `\n`.
- **Py-Op**: scope-aware `@rename` (parameters, locals, comprehensions, `global`), stdlib receivers are not renamed, `@addparam` is receiver-aware and accepts nested parentheses, `@move` normalizes paths, refuses self-move/import collisions/duplicate defs/module-attribute use and rewrites nested imports.
- **Rs-Op**: `@move` self-move rejected and visibility decided from the item (not doc comments); `@rename` handles tuple patterns, nested `impl` blocks and same-stem modules; `@addparam` is scoped to the target module, accepts tuple/`fn()` types; emoji char literals and `impl a::Type` parse correctly.
- **Audit/daemon**: `auditGitPr` fails on unreadable receipts, supports non-ASCII paths and monorepo sub-directories; daemon decodes split UTF-8, echoes request ids on errors and retries transient connect errors.
- Added `Claude-v058-bugfix-test.mjs` (26 checks).

## [0.5.7] - 2026-12-29

### Fixed
- Py: rename refuses nested f-string format specs (CPython <3.12 reports identical spans for distinct names, which left one reference un-renamed while passing syntax checks). Post-edit reference count is verified.
- Py: AST position conversion is strict (out-of-range line/column or mid-character byte offset raises instead of being clamped); conflicting edits for one span are rejected.

## [0.5.6] - 2026-12-29

### Fixed
- **Py-Op**: lines are now split exactly like Python's tokenizer (`\n`, `\r\n`, `\r` only). `str.splitlines()` also broke on FF/VT/FS/GS/RS/NEL/U+2028/U+2029, which shifted every later AST position and could rename a comment/string instead of the real call (silent corruption that still parsed). UTF-8 BOM files no longer fail `ast.parse`; the BOM is stripped for analysis and restored on write and on `tsop_undo`. Regression tests in `Claude-v066-py-test.mjs` (16 cases).
- **Rs-Op**: `impl Trait for Type` no longer treats `Type` as a `for`-loop pattern binding; nested `use` / `super::` / `crate::` / `pub use` re-export paths are resolved, cutting false rollbacks.

## [0.5.5] - 2026-12-29

### Fixed
- Python worker: UTF-8 byte→character offset conversion; Korean/emoji source no longer gets silently corrupted (pre-edit text guard + overlap check; UTF-8 stdio).
- **Korean routing**: `tsop_route` misclassified every Korean task (e.g. "이름 변경") as search-replace because JS `\b` is ASCII-only; Hangul terms now match.
- **Unicode identifiers**: `@rename ... -> 합계가격` was rejected ("Invalid identifier") and `@addparam` ignored Hangul function names; both now accept any ECMAScript identifier.
- **Multi-file write atomicity**: files are written via temp file + rename, and if any write fails every already-written file is restored byte-for-byte (previously a mid-batch failure left a half-applied refactor with no journal entry).
- **MCP argument validation**: missing/mistyped args now return clear messages (was `paths[0] must be of type string`, `rawText.replace is not a function`); string booleans like `dryRun:"false"` are no longer truthy; numeric strings accepted for `limit`.
- **JSON-RPC conformance**: unknown tool -> `-32602`; request without method -> `-32600`; handler exceptions -> `-32603` with the real request id (were reported as "Parse error" with id null); `tools/call` sent as a notification no longer gets a reply; unsupported `protocolVersion` negotiates to the latest supported instead of being echoed; stdout is flushed before exit on stdin close.
- **Strict input contract**: unknown arguments (e.g. `dryrun` instead of `dryRun`) are rejected before anything runs, with a "did you mean" hint, instead of being silently ignored (which could turn a preview into a real write); `null` for any argument (e.g. `strictCheck: null`, which bypassed the strict tsc check) is rejected; enum typos (`mode: "verfy"`) are rejected. `strictCheck` schema no longer claims a fixed default: omitted means the project `.tsoprc.json` policy.
- **Lite mode**: instructions and tool descriptions no longer point at tools that `TSOP_TOOLSET=lite` does not list, and tools hidden by lite are no longer callable by name (they return `-32602` like unknown tools). This replaces the earlier "every tool still answers by name" behaviour.
- Added `Claude-v055-bugfix-test.mjs` (`npm run test:bugfix`, 40 checks).

### Improved
- **MCP schema context cost -43%**: tools/list + instructions ~5,590 → ~3,180 tokens (chars/4 estimate) per turn. All 16 tools, names, required args and enums unchanged; descriptions and param docs shortened, annotation `title` dropped.
- New `TSOP_TOOLSET=lite` env: exposes 8 core tools (~1,550 tokens, -72%); only the 8 listed tools are callable.
- Added `Gemini-mcp-schema-bench.mjs` (measure) and `Gemini-mcp-tools-test.mjs` (schema + live call regression).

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

## [0.5.9]
- rename dry-run/plan: new `warnings` + `executedOps[].stringMatches` list string/template literals that still contain the old name (never blocks, never edits). Test: Claude-v068-ts-test.mjs.
- plan/apply: `baselineExternalNoise` + warning separate implicit-any (TS7006...) diagnostics caused by packages not loaded into the virtual FS (e.g. Hono under moduleResolution bundler) from real baseline errors. Gate behaviour unchanged. Test: Claude-v069-ts-test.mjs.
- `@move <file> -> <file>` (file-level) now fails with an actionable message pointing to the symbol form instead of "Unrecognized TS-Op syntax". File-level move itself (needs deletion support in the atomic writer/journal) is still open.
