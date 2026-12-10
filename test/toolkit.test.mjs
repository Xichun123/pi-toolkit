import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

test("Pi real extension loader discovers pi-toolkit cleanly with all 5 tools", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-toolkit-load-"));
  try {
    const { ext, toolMap } = await loadToolkitTools(tmp);
    const names = [...toolMap.keys()].sort();
    assert.deepEqual(names, ["edit", "outline", "read", "search", "write"]);
    assert.ok(ext.commands.has("toolkit"), "Expected /toolkit command registered");
    assert.ok(toolMap.get("read").outputSchema, "read should expose outputSchema for codemode");
    assert.ok(toolMap.get("search").outputSchema, "search should expose outputSchema for codemode");
    assert.ok(toolMap.get("outline").outputSchema, "outline should expose outputSchema for codemode");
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

    const pdfRes = await readTool.execute("p1", { path: "sample.pdf", pages: "1" }, undefined, undefined, ctx);
    assert.match(pdfRes.content[0].text, /Hello PDF World/);

    const pdfOut = await outlineTool.execute("po1", { path: "sample.pdf" }, undefined, undefined, ctx);
    assert.equal(pdfOut.structuredContent.files[0].kind, "pdf");
    assert.equal(pdfOut.structuredContent.files[0].totalLines, 1);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
