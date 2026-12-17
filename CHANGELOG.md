# Changelog

## [0.2.0] - 2026-12-17

### Added
- **Default noise filtering & resilient I/O in `search`**: content mode automatically skips common lockfiles (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `Cargo.lock`, `go.sum`, etc.), minified bundles (`*.min.{js,mjs,cjs,css}`), and sourcemaps (`*.map`), while opting back in whenever explicitly targeted by `glob` or a single-file `path`. Preserves valid results (including 0-hit queries) across broken symlinks and unreadable subdirectories (`EACCES`/`EPERM`) without swallowing regex syntax errors.
- **Multi-ecosystem workspace snapshots & safe-root guard (`snapshot`)**: automatically skips filesystem roots (`/`), `$HOME`, OS temp roots, and top-level system directories; detects `Cargo.toml` (crate & workspace members), `go.mod` (module & Go version), and `pyproject.toml` (package & configured tools) alongside `package.json` scripts.
- **Cleaner `edit(verify)` execution**: defaults `CI=1`, `NO_COLOR=1`, and `FORCE_COLOR=0` to prevent watch-mode hangs in test runners, strips ANSI escape codes and carriage-return spinner overwrites, and reports timeouts explicitly.
- **Improved Rust, React/TS, and Go `outline` parsing**: handles Rust lifetimes (`'a`/`'static`) and raw strings (`r#"..."#`) without corrupting brace counting, adds Rust `const`/`unsafe`/`extern` functions, `type`, `macro_rules!`, and top-level `const`/`static`; supports multiline destructured React/TS arrow components (`React.FC`, `React.memo`, `forwardRef`, implicit JSX returns); adds Go generic structs/interfaces, `type` aliases, and fixes generic method receiver formatting.

## [0.1.0] - 2026-12-10

### Added
- Enhanced `read` override with compact line numbers, SHA-256 content revision header, directory listing, log tail (`tailLines`), PDF page extraction (`pages`), binary guard, native image delegation, and raw `structuredContent` for `codemode`.
- Enhanced `edit` override with two-phase atomic multi-file commits (`files: [...]`), `startLine`/`endLine` disambiguation, `replaceAll` + `expectedReplacements`, SHA-256 external-change conflict protection, `dryRun` preview, optional post-edit `verify`, and self-healing error snippets.
- Enhanced `write` override that refreshes the session SHA-256 content fingerprint ledger on every write.
- Ranked local `search` tool powered by `rg`/`fd` (with pure-JS fallback) featuring definitions-first and source-over-test ranking plus structured output for `codemode`.
- Zero-dependency cross-format `outline` tool supporting up to 30 files per call across major programming languages, Markdown, JSON, YAML, CSV, and PDF.
- First-turn lightweight workspace snapshot (`<= 1.5 KB`, 250 ms circuit breaker, skipped for empty directories) and `/toolkit` status command.
