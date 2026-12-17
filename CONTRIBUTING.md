# Contributing to pi-toolkit

Thanks for your interest in contributing to `@xichun123/pi-toolkit`!

## Local Setup

1. Clone the repository and make sure Node.js `>= 20.0.0` is installed.
2. Ensure `@earendil-works/pi-coding-agent` is available either via a normal local Pi installation (`~/.pi/agent/install/releases/`) or by setting `PI_PACKAGE_DIR`.
3. Optional binaries for full test coverage: `rg` (ripgrep), `fd`, and `pdftotext`/`pdfinfo` (Poppler).

## Running Tests

```bash
npm test
npm run pack:check
```

To test your local checkout directly inside Pi:

```bash
pi -e .
```

## Guidelines

- Keep runtime dependencies at **zero** — only use Node.js built-ins and host-provided Pi peer dependencies.
- Preserve deterministic tool registration order and `codemode` `structuredContent` compatibility.
- Add or update regression tests in `test/toolkit.test.mjs` for any behavioral fix or new feature.
- Keep pull requests focused and concise.
