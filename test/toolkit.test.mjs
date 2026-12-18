import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");

function resolvePiCodingAgentEntry() {
  if (process.env.PI_PACKAGE_DIR) {
    const candidate = join(process.env.PI_PACKAGE_DIR, "dist/index.js");
    if (existsSync(candidate)) return candidate;
  }

  // Local node_modules (e.g. CI or contributor workspace)
  const localCandidate = join(repoRoot, "node_modules/@earendil-works/pi-coding-agent/dist/index.js");
  if (existsSync(localCandidate)) return localCandidate;

  // Locate current Pi release under ~/.pi/agent/install/releases/
  const releasesDir = join(homedir(), ".pi/agent/install/releases");
  if (existsSync(releasesDir)) {
    const versions = readdirSync(releasesDir).sort().reverse();
    for (const v of versions) {
      const candidate = join(releasesDir, v, "node_modules/@earendil-works/pi-coding-agent/dist/index.js");
      if (existsSync(candidate)) return candidate;
    }
  }

  throw new Error("Could not locate @earendil-works/pi-coding-agent. Set PI_PACKAGE_DIR to run tests.");
}

const piPkg = await import(pathToFileURL(resolvePiCodingAgentEntry()).href);

async function loadToolkitTools(cwd) {
  const result = await piPkg.discoverAndLoadExtensions([repoRoot], cwd);
  assert.equal(result.errors.length, 0, `Extension load errors: ${JSON.stringify(result.errors)}`);
  assert.ok(result.extensions.length >= 1, "Expected pi-toolkit extension to load");
  const ext = result.extensions.find((e) => e.path.includes("pi-toolkit") || e.path.startsWith(repoRoot));
  assert.ok(ext, "pi-toolkit extension not found in loaded extensions");

  const toolMap = new Map();
  for (const [name, reg] of ext.tools.entries()) {
    toolMap.set(name, reg.definition);
  }
  return { ext, toolMap };
}

function makeCtx(cwd) {
  return { cwd };
}

test("Pi real extension loader discovers pi-toolkit cleanly with all 7 tools", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-toolkit-load-"));
  try {
    const { ext, toolMap } = await loadToolkitTools(tmp);
    assert.match(ext.path, /[\\/]index\.ts$/, "Root entry should resolve to index.ts for clean Pi package labels");
    const names = [...toolMap.keys()].sort();
    assert.deepEqual(names, ["bash", "bg_task", "edit", "outline", "read", "search", "write"]);
    assert.ok(ext.commands.has("toolkit"), "Expected /toolkit command registered");
    assert.ok(ext.commands.has("bg"), "Expected /bg command registered");
    assert.ok(ext.shortcuts.has("ctrl+alt+b"), "Expected ctrl+alt+b shortcut registered");
    assert.ok(ext.messageRenderers.has("pi-toolkit-bg-wake"), "Expected pi-toolkit-bg-wake message renderer");
    assert.ok(toolMap.get("read").outputSchema, "read should expose outputSchema for codemode");
    assert.ok(toolMap.get("bash").outputSchema, "bash should expose outputSchema for codemode");
    assert.ok(toolMap.get("search").outputSchema, "search should expose outputSchema for codemode");
    assert.ok(toolMap.get("outline").outputSchema, "outline should expose outputSchema for codemode");
    assert.ok(toolMap.get("bg_task").outputSchema, "bg_task should expose outputSchema for codemode");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("read: line numbers, rev header, raw structuredContent for codemode, dir listing, tailLines, binary guard", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-toolkit-read-"));
  try {
    const { toolMap } = await loadToolkitTools(tmp);
    const readTool = toolMap.get("read");
    const ctx = makeCtx(tmp);

    const jsonText = JSON.stringify({ hello: "world", count: 42 }, null, 2);
    writeFileSync(join(tmp, "data.json"), jsonText, "utf-8");
    const resJson = await readTool.execute("t1", { path: "data.json" }, undefined, undefined, ctx);
    const textOut = resJson.content[0].text;
    assert.match(textOut, /\[data\.json \| lines 1-4 of 4 \| rev:[0-9a-f]{8}\]/);
    assert.match(textOut, /1\| \{/);
    assert.deepEqual(JSON.parse(resJson.structuredContent), { hello: "world", count: 42 });

    mkdirSync(join(tmp, "subdir"));
    const resDir = await readTool.execute("t2", { path: "." }, undefined, undefined, ctx);
    assert.match(resDir.content[0].text, /directory/);
    assert.match(resDir.content[0].text, /subdir\//);
    assert.match(resDir.content[0].text, /data\.json/);

    const logLines = Array.from({ length: 50 }, (_, i) => `line-${i + 1}`).join("\n");
    writeFileSync(join(tmp, "app.log"), logLines, "utf-8");
    const resTail = await readTool.execute("t3", { path: "app.log", tailLines: 3 }, undefined, undefined, ctx);
    assert.match(resTail.content[0].text, /lines 48-50 of 50/);
    assert.match(resTail.content[0].text, /50\| line-50/);
    assert.equal(resTail.structuredContent, "line-48\nline-49\nline-50");

    writeFileSync(join(tmp, "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x00]));
    const resBin = await readTool.execute("t4", { path: "blob.bin" }, undefined, undefined, ctx);
    assert.match(resBin.content[0].text, /binary file/i);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("write + edit: ledger tracking, external conflict block, line-range disambiguation, replaceAll, self-healing errors, CRLF/BOM, $$ safety", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-toolkit-edit-"));
  try {
    const { toolMap } = await loadToolkitTools(tmp);
    const readTool = toolMap.get("read");
    const writeTool = toolMap.get("write");
    const editTool = toolMap.get("edit");
    const ctx = makeCtx(tmp);

    const initial = "\uFEFFline1\r\nconst x = 1;\r\nconst dup = 1;\r\nconst mid = 2;\r\nconst dup = 1;\r\n";
    await writeTool.execute("w1", { path: "demo.ts", content: initial }, undefined, undefined, ctx);

    await assert.rejects(
      () => editTool.execute("e1", { path: "demo.ts", edits: [{ oldText: "const dup = 1;", newText: "const dup = 2;" }] }, undefined, undefined, ctx),
      /Found 2 occurrences.*\[3, 5\]/
    );

    const e2 = await editTool.execute(
      "e2",
      {
        path: "demo.ts",
        edits: [{ oldText: "const dup = 1;", newText: "const dup = '$$&$1';", startLine: 4, endLine: 5 }],
      },
      undefined,
      undefined,
      ctx
    );
    assert.match(e2.content[0].text, /Successfully replaced 1 block/);
    const afterE2 = readFileSync(join(tmp, "demo.ts"), "utf-8");
    assert.ok(afterE2.startsWith("\uFEFF"), "BOM must be preserved");
    assert.ok(afterE2.includes("const dup = 1;\r\nconst mid = 2;\r\nconst dup = '$$&$1';\r\n"), "CRLF and $$ must be preserved");

    writeFileSync(join(tmp, "demo.ts"), afterE2 + "// external edit\r\n", "utf-8");
    await assert.rejects(
      () => editTool.execute("e3", { path: "demo.ts", edits: [{ oldText: "const mid = 2;", newText: "const mid = 3;" }] }, undefined, undefined, ctx),
      /File changed externally/
    );

    await readTool.execute("r1", { path: "demo.ts" }, undefined, undefined, ctx);
    await editTool.execute(
      "e4",
      {
        path: "demo.ts",
        edits: [{ oldText: "const ", newText: "let ", replaceAll: true, expectedReplacements: 4 }],
      },
      undefined,
      undefined,
      ctx
    );

    await assert.rejects(
      () => editTool.execute("e5", { path: "demo.ts", edits: [{ oldText: "2| let x = 999;", newText: "let x = 2;" }] }, undefined, undefined, ctx),
      /line-number prefixes/
    );
    await assert.rejects(
      () => editTool.execute("e6", { path: "demo.ts", edits: [{ oldText: "let mid = 999;", newText: "let mid = 3;" }] }, undefined, undefined, ctx),
      /Closest region around line 4/
    );

    writeFileSync(join(tmp, "fuzzy.ts"), "function greet() {   \n  return 1;\n}\n", "utf-8");
    await readTool.execute("r2", { path: "fuzzy.ts" }, undefined, undefined, ctx);
    const eFuzzy = await editTool.execute(
      "e7",
      { path: "fuzzy.ts", edits: [{ oldText: "function greet() {\n  return 1;\n}", newText: "function greet() {\n  return 2;\n}" }] },
      undefined,
      undefined,
      ctx
    );
    assert.match(eFuzzy.content[0].text, /safe fuzzy match used/i);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("edit atomic multi-file commit & rollback + dryRun + verify", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-toolkit-atomic-"));
  try {
    const { toolMap } = await loadToolkitTools(tmp);
    const editTool = toolMap.get("edit");
    const ctx = makeCtx(tmp);

    writeFileSync(join(tmp, "a.ts"), "export const a = 1;\n", "utf-8");
    writeFileSync(join(tmp, "b.ts"), "export const b = 1;\n", "utf-8");

    await assert.rejects(
      () =>
        editTool.execute(
          "m1",
          {
            files: [
              { path: "a.ts", edits: [{ oldText: "a = 1", newText: "a = 2" }] },
              { path: "b.ts", edits: [{ oldText: "DOES_NOT_EXIST", newText: "b = 2" }] },
            ],
          },
          undefined,
          undefined,
          ctx
        ),
      /Atomic edit aborted: 0 files were modified/
    );
    assert.equal(readFileSync(join(tmp, "a.ts"), "utf-8"), "export const a = 1;\n");

    const dry = await editTool.execute(
      "m2",
      {
        dryRun: true,
        files: [
          { path: "a.ts", edits: [{ oldText: "a = 1", newText: "a = 2" }] },
          { path: "b.ts", edits: [{ oldText: "b = 1", newText: "b = 2" }] },
        ],
      },
      undefined,
      undefined,
      ctx
    );
    assert.match(dry.content[0].text, /DRY RUN/);
    assert.equal(readFileSync(join(tmp, "a.ts"), "utf-8"), "export const a = 1;\n");

    const ok = await editTool.execute(
      "m3",
      {
        files: [
          { path: "a.ts", edits: [{ oldText: "a = 1", newText: "a = 2" }] },
          { path: "b.ts", edits: [{ oldText: "b = 1", newText: "b = 2" }] },
        ],
        verify: "node -e 'console.log(123)'",
      },
      undefined,
      undefined,
      ctx
    );
    assert.match(ok.content[0].text, /Atomically updated 2 file/);
    assert.match(ok.content[0].text, /verify passed/);
    assert.equal(readFileSync(join(tmp, "a.ts"), "utf-8"), "export const a = 2;\n");
    assert.equal(readFileSync(join(tmp, "b.ts"), "utf-8"), "export const b = 2;\n");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("search (Route-2 ranking): definition in src/ ranks above heavy mentions in tests/ and docs/", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-toolkit-search-"));
  try {
    const { toolMap } = await loadToolkitTools(tmp);
    const searchTool = toolMap.get("search");
    const ctx = makeCtx(tmp);

    mkdirSync(join(tmp, "src"), { recursive: true });
    mkdirSync(join(tmp, "tests"), { recursive: true });
    mkdirSync(join(tmp, "docs"), { recursive: true });

    writeFileSync(
      join(tmp, "src/auth.ts"),
      "export function verifySessionToken(raw: string): boolean {\n  return raw.length > 10;\n}\n",
      "utf-8"
    );
    writeFileSync(
      join(tmp, "tests/auth.test.ts"),
      "import { verifySessionToken } from '../src/auth';\nverifySessionToken('a');\nverifySessionToken('b');\nverifySessionToken('c');\nverifySessionToken('d');\n",
      "utf-8"
    );
    writeFileSync(
      join(tmp, "docs/notes.md"),
      "Remember verifySessionToken is used during login.\n",
      "utf-8"
    );

    const res = await searchTool.execute("s1", { query: "verifySessionToken" }, undefined, undefined, ctx);
    const sc = res.structuredContent;
    assert.equal(sc.engine, "rg", "Should use local ripgrep binary");
    assert.equal(sc.results[0].path, "src/auth.ts", `Expected src/auth.ts first, got ${sc.results[0]?.path}`);
    assert.equal(sc.results[0].matches[0].isDefinition, true, "Definition line must be tagged isDefinition=true");
    assert.match(res.content[0].text, /\[def\]/);

    const resFiles = await searchTool.execute("s2", { mode: "files", query: "auth" }, undefined, undefined, ctx);
    assert.equal(resFiles.structuredContent.engine, "fd", "Should use local fd binary");
    assert.equal(resFiles.structuredContent.results[0].path, "src/auth.ts", "Source file should rank above test file");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("outline: batch multi-format extraction (TS, Python, Markdown with code fence, JSON, YAML, CSV)", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-toolkit-outline-"));
  try {
    const { toolMap } = await loadToolkitTools(tmp);
    const outlineTool = toolMap.get("outline");
    const ctx = makeCtx(tmp);

    writeFileSync(
      join(tmp, "app.ts"),
      "export interface User {\n  id: string;\n}\n\nexport function loadUser(id: string) {\n  return { id };\n}\n",
      "utf-8"
    );
    writeFileSync(
      join(tmp, "worker.py"),
      "class JobRunner:\n    def run(self):\n        return True\n\ndef helper():\n    return 1\n",
      "utf-8"
    );
    writeFileSync(
      join(tmp, "guide.md"),
      "# Overview\nintro\n```bash\n# not a heading\n```\n## Details\nmore text\n",
      "utf-8"
    );
    writeFileSync(join(tmp, "config.json"), '{\n  "name": "demo",\n  "port": 8080\n}\n', "utf-8");
    writeFileSync(join(tmp, "data.csv"), "id,name,score\n1,alice,95\n2,bob,88\n", "utf-8");

    const res = await outlineTool.execute(
      "o1",
      { paths: ["app.ts", "worker.py", "guide.md", "config.json", "data.csv"] },
      undefined,
      undefined,
      ctx
    );

    const files = res.structuredContent.files;
    assert.equal(files.length, 5);

    const tsOut = files[0];
    assert.deepEqual(tsOut.symbols.map((s) => `${s.kind}:${s.name}@${s.startLine}-${s.endLine}`), [
      "interface:User@1-3",
      "function:loadUser@5-7",
    ]);

    const pyOut = files[1];
    assert.equal(pyOut.symbols[0].name, "JobRunner");
    assert.equal(pyOut.symbols[0].startLine, 1);
    assert.equal(pyOut.symbols[0].endLine, 3);
    assert.equal(pyOut.symbols[2].name, "helper");

    const mdOut = files[2];
    assert.deepEqual(mdOut.symbols.map((s) => s.name), ["Overview", "Details"], "Must ignore # inside fenced code blocks");

    const jsonOut = files[3];
    assert.deepEqual(jsonOut.symbols.map((s) => s.name), ["name", "port"]);

    const csvOut = files[4];
    assert.match(csvOut.symbols[0].name, /3 cols/);
    assert.match(csvOut.symbols[1].name, /2 data row/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("workspace snapshot: skips empty dir, summarizes non-empty git repo within 1.5KB", async () => {
  const { buildWorkspaceSnapshot } = await import(pathToFileURL(join(repoRoot, "src/snapshot.ts")).href);
  const emptyDir = mkdtempSync(join(tmpdir(), "pi-toolkit-empty-"));
  const repoDir = mkdtempSync(join(tmpdir(), "pi-toolkit-repo-"));
  try {
    const emptySnap = await buildWorkspaceSnapshot(emptyDir);
    assert.equal(emptySnap, undefined, "Empty dir should not inject snapshot");

    mkdirSync(join(repoDir, "src"));
    writeFileSync(join(repoDir, "src/index.ts"), "export {};\n");
    writeFileSync(join(repoDir, "package.json"), JSON.stringify({ scripts: { dev: "vite", test: "vitest" } }));
    execFileSync("git", ["init", "-q"], { cwd: repoDir });

    const snap = await buildWorkspaceSnapshot(repoDir);
    assert.ok(snap, "Non-empty dir should produce snapshot");
    assert.ok(Buffer.byteLength(snap, "utf-8") <= 1500, "Snapshot must be <= 1.5KB");
    assert.match(snap, /scripts: dev, test/);
    assert.match(snap, /src\/ -> index\.ts/);
  } finally {
    rmSync(emptyDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("read & outline: real PNG image delegation and PDF page extraction", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-toolkit-media-"));
  try {
    const { toolMap } = await loadToolkitTools(tmp);
    const readTool = toolMap.get("read");
    const outlineTool = toolMap.get("outline");
    const ctx = makeCtx(tmp);

    const pngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    writeFileSync(join(tmp, "dot.png"), Buffer.from(pngB64, "base64"));

    const pdf =
      "%PDF-1.4\n1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj\n2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj\n3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>endobj\n4 0 obj<< /Length 49 >>stream\nBT /F1 18 Tf 20 80 Td (Hello PDF World) Tj ET\nendstream\nendobj\n5 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj\nxref\n0 6\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \n0000000241 00000 n \n0000000340 00000 n \ntrailer<< /Size 6 /Root 1 0 R >>\nstartxref\n410\n%%EOF\n";
    writeFileSync(join(tmp, "sample.pdf"), pdf, "utf-8");

    const imgRes = await readTool.execute("i1", { path: "dot.png" }, undefined, undefined, ctx);
    assert.equal(imgRes.structuredContent?.type, "image");
    assert.equal(imgRes.structuredContent?.mimeType, "image/png");
    assert.match(imgRes.content[0].text, /^Image dot\.png \[image\/png\]/);
    assert.match(imgRes.structuredContent?.note ?? "", /^Image dot\.png \[image\/png\]/);

    const pdfRes = await readTool.execute("p1", { path: "sample.pdf", pages: "1" }, undefined, undefined, ctx);
    assert.match(pdfRes.content[0].text, /Hello PDF World/);

    const pdfOut = await outlineTool.execute("po1", { path: "sample.pdf" }, undefined, undefined, ctx);
    assert.equal(pdfOut.structuredContent.files[0].kind, "pdf");
    assert.equal(pdfOut.structuredContent.files[0].totalLines, 1);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("search: excludes lockfiles/minified/sourcemaps by default, allows explicit glob/path, and survives broken symlinks & EACCES", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-toolkit-search-hardening-"));
  const secretDir = join(tmp, "unreadable-dir");
  try {
    const { toolMap } = await loadToolkitTools(tmp);
    const searchTool = toolMap.get("search");
    const ctx = makeCtx(tmp);

    mkdirSync(join(tmp, "src"), { recursive: true });
    mkdirSync(secretDir, { recursive: true });
    writeFileSync(join(tmp, "src/app.ts"), "export const uniqueNeedleToken = 42;\n", "utf-8");
    writeFileSync(join(tmp, "package-lock.json"), '{"note":"uniqueNeedleToken"}\n', "utf-8");
    writeFileSync(join(tmp, "pnpm-lock.yaml"), "note: uniqueNeedleToken\n", "utf-8");
    writeFileSync(join(tmp, "bundle.min.js"), "var uniqueNeedleToken=1;\n", "utf-8");
    writeFileSync(join(tmp, "bundle.js.map"), '{"sources":["uniqueNeedleToken"]}\n', "utf-8");
    writeFileSync(join(secretDir, "hidden.ts"), "export const uniqueNeedleToken = 99;\n", "utf-8");

    // Broken symlink & unreadable subdirectory
    symlinkSync(join(tmp, "does-not-exist-target.ts"), join(tmp, "broken-link.ts"));
    chmodSync(secretDir, 0o000);

    // 1. Default content search skips lockfiles/minified/sourcemaps and survives EACCES/broken symlink
    const defRes = await searchTool.execute("sh1", { query: "uniqueNeedleToken" }, undefined, undefined, ctx);
    const paths = defRes.structuredContent.results.map((r) => r.path);
    assert.deepEqual(paths, ["src/app.ts"], `Expected only src/app.ts, got ${JSON.stringify(paths)}`);

    // 2. Explicit glob targeting lockfile / minified / sourcemap opts back in
    const lockGlob = await searchTool.execute(
      "sh2",
      { query: "uniqueNeedleToken", glob: "*lock*" },
      undefined,
      undefined,
      ctx
    );
    const lockPaths = lockGlob.structuredContent.results.map((r) => r.path).sort();
    assert.deepEqual(lockPaths, ["package-lock.json", "pnpm-lock.yaml"]);

    const minGlob = await searchTool.execute(
      "sh3",
      { query: "uniqueNeedleToken", glob: "*.min.js" },
      undefined,
      undefined,
      ctx
    );
    assert.deepEqual(minGlob.structuredContent.results.map((r) => r.path), ["bundle.min.js"]);

    const mapGlob = await searchTool.execute(
      "sh4",
      { query: "uniqueNeedleToken", glob: "*.map" },
      undefined,
      undefined,
      ctx
    );
    assert.deepEqual(mapGlob.structuredContent.results.map((r) => r.path), ["bundle.js.map"]);

    // 3. Explicit single-file path opts back in
    const directLock = await searchTool.execute(
      "sh5",
      { query: "uniqueNeedleToken", path: "package-lock.json" },
      undefined,
      undefined,
      ctx
    );
    assert.deepEqual(directLock.structuredContent.results.map((r) => r.path), ["package-lock.json"]);

    // 4. Zero matches in a directory containing unreadable/broken entries must NOT throw on rg exit 2
    const noHit = await searchTool.execute(
      "sh6",
      { query: "absolutelyNonExistentTokenXYZ987" },
      undefined,
      undefined,
      ctx
    );
    assert.equal(noHit.structuredContent.totalMatches, 0);

    // 5. Invalid regex must still throw (fatal rg exit 2 must not be swallowed)
    await assert.rejects(
      () => searchTool.execute("sh7", { query: "[unclosed" }, undefined, undefined, ctx),
      /rg search failed|regex/i
    );

    // 6. Files mode still finds lockfiles and survives unreadable/broken entries
    const filesRes = await searchTool.execute(
      "sh8",
      { mode: "files", query: "package-lock" },
      undefined,
      undefined,
      ctx
    );
    assert.ok(filesRes.structuredContent.results.some((r) => r.path === "package-lock.json"));
  } finally {
    try {
      chmodSync(secretDir, 0o755);
    } catch {
      // Ignore cleanup errors
    }
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("workspace snapshot: skips unsafe roots ($HOME, /, tmpdir) while allowing normal project subdirs", async () => {
  const { buildWorkspaceSnapshot, isUnsafeSnapshotRoot } = await import(
    pathToFileURL(join(repoRoot, "src/snapshot.ts")).href
  );

  assert.equal(await isUnsafeSnapshotRoot(homedir()), true, "$HOME should be skipped");
  assert.equal(await buildWorkspaceSnapshot(homedir()), undefined);

  assert.equal(await isUnsafeSnapshotRoot("/"), true, "Filesystem root should be skipped");
  assert.equal(await buildWorkspaceSnapshot("/"), undefined);

  assert.equal(await isUnsafeSnapshotRoot(tmpdir()), true, "OS tmpdir root should be skipped");
  assert.equal(await buildWorkspaceSnapshot(tmpdir()), undefined);
});

test("edit verify: defaults CI=1 and strips ANSI escapes & carriage-return spinner noise", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-toolkit-verify-"));
  const prevCI = process.env.CI;
  try {
    delete process.env.CI;
    const { toolMap } = await loadToolkitTools(tmp);
    const editTool = toolMap.get("edit");
    const ctx = makeCtx(tmp);

    writeFileSync(join(tmp, "val.ts"), "export const v = 1;\n", "utf-8");
    writeFileSync(
      join(tmp, "check-ok.mjs"),
      "process.stdout.write('\\x1b[33m⠋ 10%\\x1b[0m\\r\\x1b[2K\\x1b[32mCI=' + process.env.CI + ' PASS\\x1b[0m\\n');\n",
      "utf-8"
    );
    writeFileSync(
      join(tmp, "check-fail.mjs"),
      "process.stderr.write('\\x1b[31mFAIL: expected 3\\x1b[0m\\n'); process.exit(2);\n",
      "utf-8"
    );

    const res = await editTool.execute(
      "v1",
      {
        path: "val.ts",
        edits: [{ oldText: "v = 1", newText: "v = 2" }],
        verify: "node check-ok.mjs",
      },
      undefined,
      undefined,
      ctx
    );

    const text = res.content[0].text;
    assert.match(text, /\[verify passed: node check-ok\.mjs\]\nCI=1 PASS$/);
    assert.doesNotMatch(text, /\x1B\[/, "ANSI escape codes must be stripped");
    assert.doesNotMatch(text, /10%/, "Overwritten spinner frame must be collapsed");

    // Verify failure path also strips ANSI noise and reports exit code cleanly
    const failRes = await editTool.execute(
      "v2",
      {
        path: "val.ts",
        edits: [{ oldText: "v = 2", newText: "v = 3" }],
        verify: "node check-fail.mjs",
      },
      undefined,
      undefined,
      ctx
    );
    const failText = failRes.content[0].text;
    assert.match(failText, /\[verify FAILED \(exit 2\): node check-fail\.mjs\]\nFAIL: expected 3$/);
    assert.doesNotMatch(failText, /\x1B\[/, "Failure output must strip ANSI codes");
  } finally {
    if (prevCI === undefined) delete process.env.CI;
    else process.env.CI = prevCI;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Rust support: Cargo.toml workspace/crate snapshot & outline lifetimes/raw-strings/const-unsafe-macro-type", async () => {
  const { buildWorkspaceSnapshot } = await import(pathToFileURL(join(repoRoot, "src/snapshot.ts")).href);
  const wsDir = mkdtempSync(join(tmpdir(), "pi-toolkit-rust-ws-"));
  const crateDir = mkdtempSync(join(tmpdir(), "pi-toolkit-rust-crate-"));
  try {
    // 1. Cargo workspace snapshot (with multiline members & comments)
    mkdirSync(join(wsDir, "crates/core/src"), { recursive: true });
    writeFileSync(
      join(wsDir, "Cargo.toml"),
      `# [package] ignored comment\n[workspace]\nresolver = "2"\nmembers = [\n  "crates/core",\n  "crates/cli",\n]\n\n[workspace.dependencies]\nserde = "1"\n`,
      "utf-8"
    );
    const wsSnap = await buildWorkspaceSnapshot(wsDir);
    assert.ok(wsSnap);
    assert.match(wsSnap, /cargo: workspace \(crates\/core, crates\/cli\)/);

    // 2. Single crate snapshot
    mkdirSync(join(crateDir, "src"), { recursive: true });
    writeFileSync(
      join(crateDir, "Cargo.toml"),
      `[package]\nname = "fast-parser"\nversion = "0.1.0"\n`,
      "utf-8"
    );
    const crateSnap = await buildWorkspaceSnapshot(crateDir);
    assert.ok(crateSnap);
    assert.match(crateSnap, /cargo: fast-parser/);

    // 3. Rust outline: lifetimes ('a, 'b) must NOT eat braces; raw strings r#"{}"# must NOT break counts;
    //    const fn, unsafe fn, extern "C" fn, type, macro_rules!, const/static, and semicolon decls must work
    const { toolMap } = await loadToolkitTools(crateDir);
    const outlineTool = toolMap.get("outline");
    const ctx = makeCtx(crateDir);

    const rustSrc = [
      "pub mod lexer;",
      "pub const MAX_LEN: usize = 1024;",
      "pub type ParseResult<'a, T> = Result<(&'a str, T), String>;",
      "",
      "macro_rules! bail {",
      "    ($msg:expr) => { return Err($msg.to_string()); };",
      "}",
      "",
      "pub fn parse_pair<'a, 'b>(input: &'a str, fallback: &'b str) -> &'a str {",
      '    let template = r#"{ "brace": "inside raw string" }"#;',
      "    let ch = '{';",
      "    let _ = (fallback, template, ch);",
      "    input",
      "}",
      "",
      "pub const fn add_const(a: u32, b: u32) -> u32 {",
      "    a + b",
      "}",
      "",
      'pub unsafe extern "C" fn raw_entry(ptr: *const u8) -> usize {',
      "    ptr as usize",
      "}",
    ].join("\n") + "\n";

    writeFileSync(join(crateDir, "src/lib.rs"), rustSrc, "utf-8");

    const out = await outlineTool.execute("rs1", { path: "src/lib.rs" }, undefined, undefined, ctx);
    const syms = out.structuredContent.files[0].symbols;
    assert.deepEqual(
      syms.map((s) => `${s.kind}:${s.name}@${s.startLine}-${s.endLine}`),
      [
        "mod:lexer@1-1",
        "const:MAX_LEN@2-2",
        "type:ParseResult@3-3",
        "macro:bail@5-7",
        "fn:parse_pair@9-14",
        "fn:add_const@16-18",
        "fn:raw_entry@20-22",
      ]
    );
  } finally {
    rmSync(wsDir, { recursive: true, force: true });
    rmSync(crateDir, { recursive: true, force: true });
  }
});

test("Go / Python / React-TS polish: go.mod & pyproject.toml snapshots, multiline React arrow components, Go type aliases", async () => {
  const { buildWorkspaceSnapshot } = await import(pathToFileURL(join(repoRoot, "src/snapshot.ts")).href);
  const goDir = mkdtempSync(join(tmpdir(), "pi-toolkit-go-"));
  const pyDir = mkdtempSync(join(tmpdir(), "pi-toolkit-py-"));
  try {
    // 1. Go project snapshot + outline (generic struct, type alias, func type, method)
    mkdirSync(join(goDir, "internal"), { recursive: true });
    writeFileSync(join(goDir, "go.mod"), "module github.com/example/myservice\n\ngo 1.24\n", "utf-8");
    writeFileSync(
      join(goDir, "internal/server.go"),
      [
        "package internal",
        "",
        "type State int",
        "type Handler func(id string) error",
        "type Cache[K comparable, V any] struct {",
        "\tdata map[K]V",
        "}",
        "",
        "func (c *Cache[K, V]) Get(k K) V {",
        "\treturn c.data[k]",
        "}",
      ].join("\n") + "\n",
      "utf-8"
    );

    const goSnap = await buildWorkspaceSnapshot(goDir);
    assert.ok(goSnap);
    assert.match(goSnap, /go: github\.com\/example\/myservice \(1\.24\)/);

    // 2. Python project snapshot (must not false-match uvicorn as uv or comments)
    writeFileSync(
      join(pyDir, "pyproject.toml"),
      [
        "# [tool.mypy] commented out",
        "[project]",
        'name = "lab-scripts"',
        'version = "0.1.0"',
        "",
        "[tool.pytest.ini_options]",
        'testpaths = ["tests"]',
        "",
        "[tool.ruff.lint]",
        'select = ["E", "F"]',
        "",
        "[tool.uvicorn]",
        "port = 8000",
      ].join("\n") + "\n",
      "utf-8"
    );
    const pySnap = await buildWorkspaceSnapshot(pyDir);
    assert.ok(pySnap);
    assert.match(pySnap, /python: lab-scripts \(pytest, ruff\)/);
    assert.doesNotMatch(pySnap, /\buv\b/, "Must not false-match [tool.uvicorn] as uv");
    assert.doesNotMatch(pySnap, /mypy/, "Must not match commented [tool.mypy]");

    // 3. React/TS multiline arrow components + memo + implicit JSX return + non-function guard
    writeFileSync(
      join(goDir, "Panel.tsx"),
      [
        "export interface PanelProps {",
        "  title: string;",
        "  onClose: () => void;",
        "}",
        "",
        "export const CONFIG = {",
        "  retries: 3,",
        "};",
        "",
        "export const UserPanel: React.FC<PanelProps> = ({",
        "  title,",
        "  onClose,",
        "}) => {",
        "  return <button onClick={onClose}>{title}</button>;",
        "};",
        "",
        "export const MemoBadge = React.memo(({",
        "  label,",
        "}: { label: string }) => (",
        "  <span>{label}</span>",
        "));",
        "",
        "export const fetchItems = async (",
        "  query: string,",
        "  limit: number",
        "): Promise<string[]> => {",
        "  return [query].slice(0, limit);",
        "};",
      ].join("\n") + "\n",
      "utf-8"
    );

    const { toolMap } = await loadToolkitTools(goDir);
    const outlineTool = toolMap.get("outline");
    const ctx = makeCtx(goDir);

    const out = await outlineTool.execute(
      "gp1",
      { paths: ["internal/server.go", "Panel.tsx"] },
      undefined,
      undefined,
      ctx
    );

    const goSyms = out.structuredContent.files[0].symbols;
    assert.deepEqual(
      goSyms.map((s) => `${s.kind}:${s.name}@${s.startLine}-${s.endLine}`),
      [
        "type:State@3-3",
        "type:Handler@4-4",
        "struct:Cache@5-7",
        "method:(*Cache[K, V]) Get@9-11",
      ]
    );

    const tsxSyms = out.structuredContent.files[1].symbols;
    assert.deepEqual(
      tsxSyms.map((s) => `${s.kind}:${s.name}@${s.startLine}-${s.endLine}`),
      [
        "interface:PanelProps@1-4",
        "function:UserPanel@10-15",
        "function:MemoBadge@17-21",
        "function:fetchItems@23-28",
      ]
    );
  } finally {
    rmSync(goDir, { recursive: true, force: true });
    rmSync(pyDir, { recursive: true, force: true });
  }
});

test("edit returns capped inline diff; prepareArguments handles aliases across read/write/edit/bash", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-toolkit-oppi-"));
  try {
    const { toolMap } = await loadToolkitTools(tmp);
    const readTool = toolMap.get("read");
    const writeTool = toolMap.get("write");
    const editTool = toolMap.get("edit");
    const bashTool = toolMap.get("bash");
    const ctx = makeCtx(tmp);

    // 1. write with aliases (file_path + contents)
    const writeArgs = writeTool.prepareArguments({ file_path: "sample.ts", contents: "const a = 1;\nconst b = 2;\nconst c = 3;\n" });
    assert.deepEqual(writeArgs, { path: "sample.ts", content: "const a = 1;\nconst b = 2;\nconst c = 3;\n" });
    await writeTool.execute("w1", writeArgs, undefined, undefined, ctx);

    // 2. read with aliases (filePath + start_line + max_lines as numeric string)
    const readArgs = readTool.prepareArguments({ filePath: "sample.ts", start_line: "2", max_lines: "2" });
    assert.deepEqual(readArgs, { path: "sample.ts", offset: 2, limit: 2 });
    const readRes = await readTool.execute("r1", readArgs, undefined, undefined, ctx);
    assert.match(readRes.content[0].text, /2\| const b = 2;/);
    assert.match(readRes.content[0].text, /3\| const c = 3;/);

    // 3. edit with aliases (file_path + old_string + new_string) returns inline diff
    const editArgs = editTool.prepareArguments({ file_path: "sample.ts", old_string: "const b = 2;", new_string: "const b = 20;" });
    assert.equal(editArgs.path, "sample.ts");
    assert.deepEqual(editArgs.edits, [{ oldText: "const b = 2;", newText: "const b = 20;" }]);
    const editRes = await editTool.execute("e1", editArgs, undefined, undefined, ctx);
    assert.match(editRes.content[0].text, /Changed lines \(- old, \+ new\):/);
    assert.match(editRes.content[0].text, /-.*const b = 2;/);
    assert.match(editRes.content[0].text, /\+.*const b = 20;/);

    // 4. Large edit diff is capped at 3000 chars with truncation notice
    const bigLines = Array.from({ length: 160 }, (_, i) => `export const item_${i} = "value_${i}_${"x".repeat(25)}";`).join("\n") + "\n";
    await writeTool.execute("w2", { path: "big.ts", content: bigLines }, undefined, undefined, ctx);
    const bigEdit = await editTool.execute(
      "e2",
      { path: "big.ts", edits: [{ oldText: "value_", newText: "updated_", replaceAll: true }] },
      undefined,
      undefined,
      ctx
    );
    assert.match(bigEdit.content[0].text, /diff truncated at 3000 chars/);
    assert.ok(bigEdit.content[0].text.length < 3600, `Expected capped diff text, got ${bigEdit.content[0].text.length} chars`);

    // 5. bash with aliases (cmd + timeoutSeconds as string)
    const bashArgs = bashTool.prepareArguments({ cmd: "echo alias-ok", timeoutSeconds: "5" });
    assert.deepEqual(bashArgs, { command: "echo alias-ok", timeout: 5 });
    const bashRes = await bashTool.execute("b1", bashArgs, undefined, undefined, ctx);
    assert.match(bashRes.content[0].text, /alias-ok/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
