# Changelog

All notable changes to `@xichun123/pi-toolkit` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.3.2] - 2026-12-18

### Added
- **Inline line-numbered diff in `edit` results**: successful edits now include a compact changed-lines diff (capped at 3,000 chars) directly in the tool output to cut redundant post-edit re-reads while keeping `rev` and `verify` unchanged.
- **Head+tail truncation & carriage-return collapsing in `bash`**: collapses `\r` progress-bar/spinner frames to the last visible frame per line and truncates long outputs to ~1/3 head + ~2/3 tail (within the existing 2,000-line / 50 KB budget) so both initial root-cause errors and final summaries stay visible.
- **Path-tagged image reads (`read`)**: tags delegated image results as `Image <path> [image/...]` in both text content and `codemode` structured notes for unambiguous multi-image inspection.
- **Parameter alias tolerance across core tools**: added `prepareArguments` mappings (`src/arg-aliases.ts`) for common cross-harness aliases (`file_path`/`filePath`, `cmd`/`script`, `old_string`/`new_string`, `contents`/`text`, `start_line`/`max_lines`, `timeoutSeconds`, and numeric-string coercion) across `read`, `write`, `edit`, and `bash`.

## [0.3.1] - 2026-12-17

### Changed
- Upgraded GitHub Actions CI & publish workflows (`actions/checkout@v6`, `actions/setup-node@v6`) and verified OIDC Trusted Publishing with npm provenance attestations.

## [0.3.0] - 2026-12-17

### Added
- **Background task monitor (`bg_task`)**: launches long-running commands (`run` with optional batched `streamMatches`), tails files (`tail`), and runs periodic conditional pollers (`watch` with `pattern`, `exit_zero`, `exit_nonzero`, and `change` modes) featuring a live TUI widget, `/reload` live-transfer survival, `reuse` deduplication, ReDoS regex vetting, event coalescing & flood fuse, `notify: turn|context|off`, untrusted-output isolation, and full process-tree cleanup.
- **Seamless auto-backgrounding `bash` override**: preserves Pi's native fast `bash` contract (`PI_*` env, 2000-line / 50 KB tail truncation, temp full-output file, `codemode` schema) while automatically demoting slow commands into `bg_task` after `yieldAfterSec` (default `60s`) with zero process restart, plus instant **`Ctrl+Alt+B`** live demotion, `runInBackground`, and a guard steering blocking `sleep` polling loops to `bg_task(watch)`.
- **`/bg` command & `Ctrl+Alt+B` shortcut**: inspect, tail logs, stop, or clear background tasks directly from Pi (`/bg [list | logs <id> [N] | stop <id|all> | clear]`), and `/toolkit` now reports active background task counts.
- **Repository polish & CI**: added root `assets/banner.png` (`pi.image`), GitHub Actions CI & npm Trusted Publishing workflows, issue/PR templates, and `CONTRIBUTING.md`.

### Changed
- **Root extension entry (`./index.ts`)**: switched `pi.extensions` from `./src/index.ts` to root `./index.ts` so Pi displays `@xichun123/pi-toolkit` cleanly without the `:src` suffix.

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

[0.3.2]: https://github.com/Xichun123/pi-toolkit/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/Xichun123/pi-toolkit/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/Xichun123/pi-toolkit/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/Xichun123/pi-toolkit/releases/tag/v0.2.0
[0.1.0]: https://github.com/Xichun123/pi-toolkit/commit/66c49de
