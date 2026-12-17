# pi-toolkit

A zero-dependency, local-first tool suite extension for the [Pi coding agent](https://pi.dev) that upgrades built-in `read`, `edit`, and `write` while adding ranked `search`, cross-format `outline`, and a lightweight first-turn workspace snapshot — designed to pair cleanly with Pi's native `bash` and `codemode`.

## Features

- **Enhanced `read`** — Compact `N| ` line numbers and SHA-256 content revision (`rev`), directory listing, log tails (`tailLines`), PDF page extraction (`pages`), binary file guard, and native image handling. Returns clean raw text in `structuredContent` so `codemode` scripts (e.g. `JSON.parse`) stay 100% compatible.
- **Atomic, guarded `edit`** — Backward-compatible with single-file `{ path, edits }` and adds strict two-phase atomic multi-file `{ files: [...] }` commits, `startLine`/`endLine` disambiguation, `replaceAll` + `expectedReplacements`, SHA-256 external-change protection, `dryRun` diff preview, optional `verify` command (defaults `CI=1` with ANSI/spinner stripping), and self-healing error snippets.
- **Ledger-synced `write`** — Creates or overwrites files while refreshing the session content fingerprint ledger so immediate follow-up edits never trigger false staleness conflicts.
- **Ranked `search`** — Local `ripgrep` / `fd` wrapper (with automatic pure-JS fallback) that ranks definitions above references (`[def]`), prioritizes source files over tests/vendor/docs, skips lockfiles/minified/sourcemaps by default (unless explicitly targeted), survives broken symlinks/`EACCES`, groups and caps output, and returns structured JSON to `codemode`.
- **Cross-format `outline`** — Extracts structural outlines with exact start/end line ranges for up to 30 files per call across TS/JS (including multiline React arrow components), Python, Go (including generics and type aliases), Rust (lifetime- & raw-string-safe), Java, C/C++, Swift, Ruby, Shell, Markdown, JSON, YAML, CSV, and PDF.
- **First-turn workspace snapshot & `/toolkit`** — Injects a compact (`<= 1.5 KB`) 2-level tree, Git branch status, and `package.json` / `Cargo.toml` / `go.mod` / `pyproject.toml` overview once on the first user turn of non-empty project directories (skipping `$HOME` and system roots) without mutating the static system prompt prefix.

## Installation

### From npm

```bash
pi install npm:@xichun123/pi-toolkit
```

### From GitHub

```bash
pi install git:github.com/Xichun123/pi-toolkit
```

### Try for a single session

```bash
pi -e npm:@xichun123/pi-toolkit
```

Then run `/toolkit` inside Pi to inspect active tools and resolved local binaries (`rg`, `fd`, `pdftotext`).

## Optional Local Binaries

`pi-toolkit` has zero npm runtime dependencies and works out of the box with Pi's bundled tools or pure-JS fallbacks:

- `rg` (ripgrep) — accelerates `search` content mode
- `fd` — accelerates `search` files mode
- `pdftotext` / `pdfinfo` (Poppler) — enables PDF reading and outlining

## Development

```bash
npm test
```

## License

MIT
