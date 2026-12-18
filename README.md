<p align="center">
  <img src="https://raw.githubusercontent.com/Xichun123/pi-toolkit/main/assets/banner.png" width="100%" alt="pi-toolkit — local-first upgraded read/bash/edit/write, ranked rg/fd search, batch outline, bg_task monitor, and workspace snapshot for Pi">
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@xichun123/pi-toolkit"><img src="https://img.shields.io/npm/v/%40xichun123%2Fpi-toolkit?style=flat-square&logo=npm&color=cb3837" alt="npm version"></a>
  <a href="https://github.com/Xichun123/pi-toolkit/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Xichun123/pi-toolkit/ci.yml?branch=main&style=flat-square&label=CI" alt="CI status"></a>
  <a href="https://pi.dev/packages"><img src="https://img.shields.io/badge/pi-package-8b5cf6?style=flat-square" alt="Pi package"></a>
  <a href="https://www.npmjs.com/package/@xichun123/pi-toolkit"><img src="https://img.shields.io/badge/dependencies-0-16a34a?style=flat-square" alt="zero runtime dependencies"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/npm/l/%40xichun123%2Fpi-toolkit?style=flat-square" alt="MIT license"></a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@xichun123/pi-toolkit">npm</a> ·
  <a href="https://pi.dev/packages">Pi Gallery</a> ·
  <a href="./CHANGELOG.md">Changelog</a> ·
  <a href="https://github.com/Xichun123/pi-toolkit/issues">Issues</a>
</p>

---

**`pi-toolkit`** is a zero-dependency, local-first tool suite extension for the [Pi coding agent](https://pi.dev). It upgrades Pi's built-in `read`, `bash`, `edit`, and `write` tools with SHA-256 conflict protection, atomic multi-file commits, and seamless zero-restart auto-backgrounding, adds ranked `search` (`rg`/`fd`), cross-format `outline`, and `bg_task` (background runner, log tailer & conditional wakeup monitor), and injects a lightweight first-turn workspace snapshot — while keeping Pi's native `codemode` untouched and 100% compatible.

## Quickstart

Install globally from npm:

```bash
pi install npm:@xichun123/pi-toolkit
```

Or install from GitHub / try for a single session without modifying your settings:

```bash
# Install from GitHub
pi install git:github.com/Xichun123/pi-toolkit

# Try once without installing
pi -e npm:@xichun123/pi-toolkit
```

Then run `/reload` inside Pi (if already running) and verify active tools and detected local binaries with:

```text
/toolkit
```

## What's Included

| Tool / Feature | Type | What it adds over built-in Pi |
| --- | --- | --- |
| **`read`** | Override | Compact `N\| ` line numbers + SHA-256 `rev` header, directory listing, log tails (`tailLines`), PDF page extraction (`pages`), binary guard, path-tagged native image delegation, parameter alias tolerance (`file_path`, `start_line`, `max_lines`, etc.), and raw `structuredContent` for `codemode`. |
| **`bash`** | Override | 100% native-compatible fast execution (`PI_*` env, `\r` progress-bar collapsing, 1/3 head + 2/3 tail truncation within 2000 lines / 50 KB, temp full-output file, parameter aliases, `codemode` schema) plus **seamless zero-restart auto-backgrounding** after `yieldAfterSec` (default `60s`), instant **`Ctrl+Alt+B`** live demotion, `runInBackground`, and a guard steering blocking `sleep` polling loops to `bg_task(watch)`. |
| **`edit`** | Override | Backward-compatible single-file `{ path, edits }` plus strict two-phase atomic multi-file `{ files: [...] }` commits, inline line-numbered diff in results (capped at 3,000 chars), `startLine`/`endLine` disambiguation, `replaceAll` + `expectedReplacements`, SHA-256 external-change protection, `dryRun` preview, self-healing error snippets, parameter alias tolerance, and optional `verify` command (`CI=1`, ANSI/spinner stripped). |
| **`write`** | Override | Creates or overwrites files while refreshing the session SHA-256 fingerprint ledger so immediate follow-up edits never hit false staleness conflicts, with parameter alias tolerance (`file_path`, `contents`, etc.). |
| **`search`** | New | Local `ripgrep` / `fd` wrapper (with pure-JS fallback) that ranks definitions (`[def]`) above references, prioritizes source files over tests/vendor/docs, skips lockfiles/minified/sourcemaps by default, survives broken symlinks & `EACCES`, and returns structured JSON to `codemode`. |
| **`outline`** | New | Batch structural outline extractor with exact start/end line ranges for up to **30 files per call** across TS/JS (incl. React arrow components), Python, Go (generics & aliases), Rust (lifetime- & raw-string-safe), Java, C/C++, Swift, Ruby, Shell, Markdown, JSON, YAML, CSV, and PDF. |
| **`bg_task`** | New | Background runner (`run` with optional batched `streamMatches`), file tailer (`tail`), and periodic conditional poller (`watch`) with live TUI widget, **`/reload` live-transfer survival**, `reuse` dedup, ReDoS vetting, event coalescing & flood fuse, `notify: turn\|context\|off`, untrusted-output isolation, and process-tree cleanup. |
| **`snapshot`** | First-turn hook | Injects a hidden `<= 1.5 KB` 2-level workspace tree, Git branch/dirty count, and `package.json` / `Cargo.toml` / `go.mod` / `pyproject.toml` overview once on the first user turn (250 ms circuit breaker, skips empty dirs & `$HOME`/system roots). |
| **`/bg` & `Ctrl+Alt+B`** | Command & Shortcut | `/bg [list \| logs <id> [N] \| stop <id\|all> \| clear]` inspects or stops tasks; `Ctrl+Alt+B` immediately backgrounds an active foreground `bash` command (or lists tasks when idle). |
| **`/toolkit`** | Command | Inspects active tools, resolved `rg`/`fd`/`pdftotext` binary paths & versions, ledger stats, and background task counts. |

> **`codemode` remains native and 100% compatible.** Every upgraded/new tool returns clean `structuredContent` (`read` returns raw text without line prefixes; `bash`, `search`, `outline`, and `bg_task` return structured JSON) so `codemode` scripts like `JSON.parse(await tools.read(...))` and `await tools.bash(...)` continue to work transparently.

## Examples

<details>
<summary><strong>Enhanced <code>read</code> &amp; atomic multi-file <code>edit</code></strong></summary>

```text
[src/index.ts | lines 1-10 of 83 | rev:3d68ba8a]
1| import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
2| import { getBinaryVersion, resolveBinaries } from "./binaries.js";
...
```

Multi-file edits are validated completely in memory before touching disk — if any file fails validation or has changed externally since it was last read, **nothing is written**:

```json
{
  "files": [
    {
      "path": "src/a.ts",
      "expectedRev": "3d68ba8a",
      "edits": [{ "oldText": "oldName", "newText": "newName", "replaceAll": true, "expectedReplacements": 3 }]
    },
    {
      "path": "src/b.ts",
      "edits": [{ "oldText": "oldName", "newText": "newName" }]
    }
  ],
  "verify": "npm test"
}
```

</details>

<details>
<summary><strong>Ranked <code>search</code> &amp; batch <code>outline</code></strong></summary>

```text
[search | "buildWorkspaceSnapshot" | 5 hits in 3 files | showing top 3 | engine:rg]
src/snapshot.ts
  288| [def] export async function buildWorkspaceSnapshot(
src/index.ts
  4| import { buildWorkspaceSnapshot } from "./snapshot.js";
  46| const snapshot = await buildWorkspaceSnapshot(ctx.cwd, {
test/toolkit.test.mjs [test]
  310| ...
```

```text
[outline | 2 file(s)]
src/snapshot.ts (typescript, 378 lines)
  L64-70   function normalizeComparePath
  L85-105  function isUnsafeSnapshotRoot
  L288-377 function buildWorkspaceSnapshot
package.json (json, 57 lines)
  L2       name
  L36      pi
  L49      scripts
```

</details>

<details>
<summary><strong>Auto-backgrounding <code>bash</code> &amp; <code>bg_task</code> monitor</strong></summary>

Long-running `bash` commands seamlessly demote into a live `bg_task` after `yieldAfterSec` (default `60s`) — or immediately when you press `Ctrl+Alt+B` — without restarting the child process. You can also launch or monitor tasks directly:

```json
{
  "action": "watch",
  "command": "gh run view 123456 --json status,conclusion",
  "intervalSec": 30,
  "untilPattern": "\"status\":\"completed\"",
  "label": "CI build #123456"
}
```

Inspect or control tasks anytime inside Pi:

```text
/bg list
/bg logs bg-1 40
/bg stop bg-1
```

</details>

<details>
<summary><strong>First-turn workspace snapshot &amp; <code>/toolkit</code> output</strong></summary>

```text
Workspace snapshot (/Users/you/project) | git: main (clean) | scripts: test, pack:check
src/ -> tools/, bg-manager.ts, binaries.ts, index.ts, ledger.ts, snapshot.ts
test/ -> bg-task.test.mjs, toolkit.test.mjs
index.ts
package.json
```

```text
pi-toolkit active
Tools: read, bash, edit, write, search, outline, bg_task, codemode
rg: /opt/homebrew/bin/rg (ripgrep 14.1.1)
fd: /opt/homebrew/bin/fd (fd 10.2.0)
pdftotext: /opt/homebrew/bin/pdftotext
Ledger tracked files: 4
Background tasks: 1 running / 2 total
```

</details>

## Design Guarantees

- **Prompt-Cache stable** — Registers tools in a deterministic static order and delivers the first-turn workspace snapshot as a hidden message (`display: false`) rather than mutating the static system prompt prefix.
- **Zero stale overwrites** — Every `read`, `write`, and `edit` tracks a SHA-256 content fingerprint per file in the session ledger and blocks edits if an external process modified the file underneath.
- **Zero-restart backgrounding & safe wakeups** — Demotes slow `bash` commands (or via `Ctrl+Alt+B`) without restarting processes, survives `/reload` via live-transfer ownership, vets regexes against ReDoS, coalesces event floods, isolates untrusted output, and cleans up full process trees on exit.
- **Zero runtime dependencies** — Pure TypeScript loaded directly by Pi; no bundled `node_modules` bloat.
- **Safe-root circuit breaker** — Never scans `/`, `$HOME`, OS temp roots, or top-level system directories for workspace snapshots, and enforces a 250 ms time budget.

## Optional Local Binaries

`pi-toolkit` works out of the box with Pi's bundled tools or built-in pure-JS fallbacks. Installing these native binaries accelerates search and unlocks PDF extraction:

| Binary | Used by | Fallback if missing | Install |
| --- | --- | --- | --- |
| `rg` ([ripgrep](https://github.com/BurntSushi/ripgrep)) | `search` (`content` mode) | Pure-JS recursive search | `brew install ripgrep` / `apt install ripgrep` |
| `fd` ([fd-find](https://github.com/sharkdp/fd)) | `search` (`files` mode) | Pure-JS directory walk | `brew install fd` / `apt install fd-find` |
| `pdftotext` / `pdfinfo` ([Poppler](https://poppler.freedesktop.org/)) | `read` (`pages`) & `outline` (PDF) | Clear install hint | `brew install poppler` / `apt install poppler-utils` |

## Requirements

- **Node.js** `>= 20.0.0`
- **[Pi coding agent](https://pi.dev)** (provides host `peerDependencies`: `@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`, `typebox`)

## Development

```bash
git clone https://github.com/Xichun123/pi-toolkit.git
cd pi-toolkit

# Run the full test suite against Pi's real extension loader
npm test

# Inspect published tarball contents
npm run pack:check
```

If Pi is not installed under `~/.pi/agent/install/releases/`, point `PI_PACKAGE_DIR` at your local `@earendil-works/pi-coding-agent` directory before running `npm test`.

### Automated CI & npm Publishing

- **CI (`.github/workflows/ci.yml`)**: Runs on pushes to `main`, pull requests, and weekly across Node 22 & 24 with real `rg`, `fd`, `pdftotext`, and the latest `@earendil-works/pi-coding-agent`.
- **Publishing (`.github/workflows/publish.yml`)**: Pushing a version tag matching `package.json` (e.g. `v0.2.1`) runs the test suite and publishes with npm Trusted Publishing (`--provenance`, `id-token: write`).

## License

[MIT](./LICENSE) © [Xichun123](https://github.com/Xichun123)
