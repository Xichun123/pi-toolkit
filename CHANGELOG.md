# Changelog

## [0.1.0] - 2026-12-10

### Added
- Enhanced `read` override with compact line numbers, SHA-256 content revision header, directory listing, log tail (`tailLines`), PDF page extraction (`pages`), binary guard, native image delegation, and raw `structuredContent` for `codemode`.
- Enhanced `edit` override with two-phase atomic multi-file commits (`files: [...]`), `startLine`/`endLine` disambiguation, `replaceAll` + `expectedReplacements`, SHA-256 external-change conflict protection, `dryRun` preview, optional post-edit `verify`, and self-healing error snippets.
- Enhanced `write` override that refreshes the session SHA-256 content fingerprint ledger on every write.
- Ranked local `search` tool powered by `rg`/`fd` (with pure-JS fallback) featuring definitions-first and source-over-test ranking plus structured output for `codemode`.
- Zero-dependency cross-format `outline` tool supporting up to 30 files per call across major programming languages, Markdown, JSON, YAML, CSV, and PDF.
- First-turn lightweight workspace snapshot (`<= 1.5 KB`, 250 ms circuit breaker, skipped for empty directories) and `/toolkit` status command.
