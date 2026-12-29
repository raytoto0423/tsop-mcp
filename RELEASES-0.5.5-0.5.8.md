# tsop-mcp patch releases · 0.5.5–0.5.8

## v0.5.8 — Safer Python renames across modules

- Refuse renames when detected re-export consumers would keep the old name or string-based lookup makes the change unsafe. This includes cases involving getattr and dynamic imports.
- Follow imported class aliases through method calls, instances and subclasses. Unrelated classes can keep their same-named methods.
- Upgrade note: some previously accepted operations now stop. Review the consumer or dynamic lookup before retrying.

[Compare v0.5.7 to v0.5.8](https://github.com/raytoto0423/tsop-mcp/compare/v0.5.7...v0.5.8)

## v0.5.7 — Guard Python source positions

- Reject affected nested f-string renames on CPython versions below 3.12.
- Tighten AST position conversion and verify reference counts during rename. These checks help catch missed edits even when the result still parses.

[Compare v0.5.6 to v0.5.7](https://github.com/raytoto0423/tsop-mcp/compare/v0.5.6...v0.5.7)

## v0.5.6 — Preserve Python text and improve Rust resolution

- Match Python source line boundaries when form feed, vertical tab, NEL or Unicode line and paragraph separators appear. Preserve the UTF-8 byte order mark on round trips.
- Improve Rust module path resolution and handling of impl Trait for Type blocks.

[Compare v0.5.5 to v0.5.6](https://github.com/raytoto0423/tsop-mcp/compare/v0.5.5...v0.5.6)

## v0.5.5 — More reliable refactor previews and checks

- Show newly created files in plans. Recheck new diagnostic failures from warm sessions with a fresh compiler session.
- Prefer the newest detected Python interpreter and explain failures when the interpreter cannot parse newer syntax.
- Handle destructured TypeScript parameters in reorder lists. Strengthen collision, move and signature checks, Rust receiver resolution, MCP argument validation and receipt verification.

[Compare v0.5.4 to v0.5.5](https://github.com/raytoto0423/tsop-mcp/compare/v0.5.4...v0.5.5)
