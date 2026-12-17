import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { promisify } from "node:util";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolveBinaries } from "../binaries.js";
import { normalizeLF, stripBom } from "../ledger.js";

const execFileAsync = promisify(execFile);

const outlineSchema = Type.Object({
  paths: Type.Optional(
    Type.Array(Type.String(), {
      description: "Up to 30 file paths to outline in one call (supports code, Markdown, JSON, YAML, CSV, PDF).",
    })
  ),
  path: Type.Optional(Type.String({ description: "Single file path shorthand (alternative to paths[])." })),
  maxSymbolsPerFile: Type.Optional(Type.Number({ description: "Maximum symbols/headings per file (default 80)." })),
});

const outlineOutputSchema = Type.Object({
  files: Type.Array(
    Type.Object({
      path: Type.String(),
      kind: Type.String(),
      totalLines: Type.Number(),
      truncated: Type.Boolean(),
      error: Type.Optional(Type.String()),
      symbols: Type.Array(
        Type.Object({
          kind: Type.String(),
          name: Type.String(),
          startLine: Type.Number(),
          endLine: Type.Number(),
          depth: Type.Optional(Type.Number()),
        })
      ),
    })
  ),
});

interface OutlineSymbol {
  kind: string;
  name: string;
  startLine: number;
  endLine: number;
  depth?: number;
}

interface FileOutline {
  path: string;
  kind: string;
  totalLines: number;
  truncated: boolean;
  error?: string;
  symbols: OutlineSymbol[];
}

function stripLineForBraceScan(line: string, isRust: boolean): string {
  // Strip line comments first (note: simple heuristic; avoids common // comments)
  let cleaned = line.replace(/\/\/.*$/, "");
  if (isRust) {
    // Strip Rust raw strings (r"...", r#"..."#), normal strings, and char/byte literals
    // WITHOUT stripping lifetime annotations like 'a, 'static, or '_
    cleaned = cleaned
      .replace(/b?r(#*)"[\s\S]*?"\1/g, '""')
      .replace(/b?"(?:\\.|[^"\\])*"/g, '""')
      .replace(/b?'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^'\\])'/g, "''");
  } else {
    cleaned = cleaned
      .replace(/"(?:\\.|[^"\\])*"/g, '""')
      .replace(/'(?:\\.|[^'\\])*'/g, "''")
      .replace(/`(?:\\.|[^`\\])*`/g, '""');
  }
  return cleaned;
}

function findBraceBlockEnd(lines: string[], startIdx: number, isRust = false): number {
  let depth = 0;
  let sawOpen = false;
  const maxScan = Math.min(lines.length, startIdx + 800);
  for (let i = startIdx; i < maxScan; i++) {
    const cleaned = stripLineForBraceScan(lines[i], isRust);
    for (const ch of cleaned) {
      if (ch === "{") {
        depth++;
        sawOpen = true;
      } else if (ch === "}") {
        depth--;
        if (sawOpen && depth <= 0) {
          return i + 1; // 1-indexed
        }
      }
    }
    if (!sawOpen && /;\s*$/.test(cleaned)) {
      return i + 1;
    }
  }
  return startIdx + 1;
}

/**
 * Find the end line of a JS/TS arrow function (including multiline destructured React component props
 * and implicit-return `=> (...)` JSX bodies) by locating `=>` first, then scanning its body.
 */
function findArrowFunctionEnd(lines: string[], startIdx: number): number {
  const maxScan = Math.min(lines.length, startIdx + 800);
  const sigLimit = Math.min(lines.length, startIdx + 16);
  let arrowLine = -1;
  let arrowCol = -1;

  for (let i = startIdx; i < sigLimit; i++) {
    const cleaned = stripLineForBraceScan(lines[i], false);
    const idx = cleaned.indexOf("=>");
    if (idx !== -1) {
      arrowLine = i;
      arrowCol = idx + 2;
      break;
    }
  }
  if (arrowLine === -1) {
    return findBraceBlockEnd(lines, startIdx, false);
  }

  let bodyKind: "brace" | "paren" | "expr" | undefined;
  let depth = 0;

  for (let i = arrowLine; i < maxScan; i++) {
    const cleaned = stripLineForBraceScan(lines[i], false);
    const segment = i === arrowLine ? cleaned.slice(arrowCol) : cleaned;

    if (!bodyKind) {
      const trimmedSeg = segment.trimStart();
      if (!trimmedSeg) continue;
      if (trimmedSeg.startsWith("{")) bodyKind = "brace";
      else if (trimmedSeg.startsWith("(")) bodyKind = "paren";
      else bodyKind = "expr";
    }

    if (bodyKind === "brace" || bodyKind === "paren") {
      const openCh = bodyKind === "brace" ? "{" : "(";
      const closeCh = bodyKind === "brace" ? "}" : ")";
      for (const ch of segment) {
        if (ch === openCh) depth++;
        else if (ch === closeCh) {
          depth--;
          if (depth <= 0) return i + 1;
        }
      }
    } else {
      if (/;\s*$/.test(segment) || i === arrowLine) {
        return i + 1;
      }
    }
  }
  return arrowLine + 1;
}

function isMultilineJsArrowStart(lines: string[], startIdx: number, trimmed: string): string | undefined {
  const m = trimmed.match(
    /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:(?:React\.)?(?:memo|forwardRef)\s*(?:<[^>]*>)?\s*\(\s*)?(?:async\s+)?(?:<[^>]*>\s*)?\(/
  );
  if (!m) return undefined;
  const sigLimit = Math.min(lines.length, startIdx + 12);
  for (let j = startIdx; j < sigLimit; j++) {
    const cleaned = stripLineForBraceScan(lines[j], false);
    if (cleaned.includes("=>")) return m[1];
    if (j > startIdx && /;\s*$/.test(cleaned)) break;
  }
  return undefined;
}

function outlineBraceLanguage(lines: string[], ext: string): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = [];
  const isJsTs = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"].includes(ext);
  const isGo = ext === ".go";
  const isRust = ext === ".rs";

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) continue;

    let kind: string | undefined;
    let name: string | undefined;
    let isArrowFn = false;
    let singleLineDecl = false;
    let m: RegExpMatchArray | null;

    if (isJsTs) {
      if ((m = trimmed.match(/^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/))) {
        kind = "class";
        name = m[1];
      } else if ((m = trimmed.match(/^(?:export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/))) {
        kind = "interface";
        name = m[1];
      } else if ((m = trimmed.match(/^(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)/))) {
        kind = "type";
        name = m[1];
      } else if ((m = trimmed.match(/^(?:export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/))) {
        kind = "enum";
        name = m[1];
      } else if ((m = trimmed.match(/^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/))) {
        kind = "function";
        name = m[1];
      } else if (
        (m = trimmed.match(
          /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:(?:React\.)?(?:memo|forwardRef)\s*(?:<[^>]*>)?\s*\(\s*)?(?:async\s+)?(?:<[^>]*>\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=>]+)?=>/
        ))
      ) {
        kind = "function";
        name = m[1];
        isArrowFn = true;
      } else if ((name = isMultilineJsArrowStart(lines, i, trimmed))) {
        kind = "function";
        isArrowFn = true;
      } else if (
        /^\s{2,4}(?:public|private|protected|static|async|get|set|\s)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::[^{;]+)?\{/.test(raw)
      ) {
        const mm = trimmed.match(/([A-Za-z_$][\w$]*)\s*\(/);
        if (mm && !["if", "for", "while", "switch", "catch", "return", "new", "super"].includes(mm[1])) {
          kind = "method";
          name = mm[1];
        }
      }
    } else if (isGo) {
      if ((m = trimmed.match(/^func\s+(?:\(([^)]+)\)\s+)?([A-Za-z_][\w]*)/))) {
        kind = m[1] ? "method" : "function";
        const recvType = m[1]?.trim().replace(/^[A-Za-z_][\w]*\s+/, "");
        name = recvType ? `(${recvType}) ${m[2]}` : m[2];
      } else if ((m = trimmed.match(/^type\s+([A-Za-z_][\w]*)(?:\[[^\]]+\])?\s+(struct|interface)\b/))) {
        kind = m[2];
        name = m[1];
      } else if ((m = trimmed.match(/^type\s+([A-Za-z_][\w]*)(?:\[[^\]]+\])?\s+(?:=\s*)?\S+/))) {
        kind = "type";
        name = m[1];
        singleLineDecl = !stripLineForBraceScan(raw, false).includes("{");
      }
    } else if (isRust) {
      if (
        (m = trimmed.match(
          /^(?:pub(?:\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+(?:"[^"]*"\s+)?)?fn\s+([A-Za-z_][\w]*)/
        ))
      ) {
        kind = "fn";
        name = m[1];
      } else if ((m = trimmed.match(/^(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?(struct|enum|trait|mod)\s+([A-Za-z_][\w]*)/))) {
        kind = m[1];
        name = m[2];
      } else if ((m = trimmed.match(/^(?:unsafe\s+)?impl(?:<[^>]*>)?\s+([^{]+)/))) {
        kind = "impl";
        name = m[1].trim();
      } else if ((m = trimmed.match(/^(?:pub(?:\([^)]*\))?\s+)?type\s+([A-Za-z_][\w]*)/))) {
        kind = "type";
        name = m[1];
      } else if ((m = trimmed.match(/^macro_rules!\s+([A-Za-z_][\w]*)/))) {
        kind = "macro";
        name = m[1];
      } else if (
        raw.length - raw.trimStart().length <= 4 &&
        (m = trimmed.match(/^(?:pub(?:\([^)]*\))?\s+)?(const|static)(?:\s+mut)?\s+([A-Za-z_][\w]*)\s*:/))
      ) {
        kind = m[1];
        name = m[2];
      }
    } else {
      // Java / Kotlin / C# / C / C++ / Swift / PHP
      if ((m = trimmed.match(/^(?:public|private|protected|internal|final|abstract|static|open|data|sealed|\s)*(class|interface|struct|enum|protocol|extension)\s+([A-Za-z_][\w]*)/))) {
        kind = m[1];
        name = m[2];
      } else if ((m = trimmed.match(/^(?:public|private|protected|internal|static|final|override|virtual|async|suspend|fun|func|\s)*[\w<>\[\]*&:]+\s+([A-Za-z_][\w]*)\s*\([^;]*\)\s*(?:->[^{]+)?\{/))) {
        if (!["if", "for", "while", "switch", "catch"].includes(m[1])) {
          kind = "function";
          name = m[1];
        }
      }
    }

    if (kind && name) {
      const endLine = singleLineDecl
        ? i + 1
        : isArrowFn
          ? findArrowFunctionEnd(lines, i)
          : findBraceBlockEnd(lines, i, isRust);
      symbols.push({ kind, name, startLine: i + 1, endLine });
    }
  }
  return symbols;
}

function outlinePython(lines: string[]): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const m = raw.match(/^(\s*)(?:async\s+)?(class|def)\s+([A-Za-z_][\w]*)/);
    if (!m) continue;
    const indent = m[1].length;
    const kind = m[2];
    const name = m[3];

    let endLine = i + 1;
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j];
      if (!next.trim() || next.trim().startsWith("#")) continue;
      const nextIndent = (next.match(/^(\s*)/)?.[1] ?? "").length;
      if (nextIndent <= indent) break;
      endLine = j + 1;
    }
    symbols.push({ kind, name, startLine: i + 1, endLine, depth: Math.floor(indent / 4) });
  }
  return symbols;
}

function outlineShellOrRuby(lines: string[], ext: string): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    let m: RegExpMatchArray | null;
    if (ext === ".rb") {
      if ((m = trimmed.match(/^(class|module|def)\s+([A-Za-z0-9_:?!]+)/))) {
        symbols.push({ kind: m[1], name: m[2], startLine: i + 1, endLine: i + 1 });
      }
    } else {
      if ((m = trimmed.match(/^(?:function\s+)?([A-Za-z_][\w-]*)\s*\(\)\s*\{/)) || (m = trimmed.match(/^function\s+([A-Za-z_][\w-]*)/))) {
        symbols.push({ kind: "function", name: m[1], startLine: i + 1, endLine: findBraceBlockEnd(lines, i) });
      }
    }
  }
  return symbols;
}

function outlineMarkdown(lines: string[]): OutlineSymbol[] {
  const headings: { level: number; name: string; startLine: number }[] = [];
  let inFence = false;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (/^(```|~~~)/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = trimmed.match(/^(#{1,4})\s+(.+?)\s*#*$/);
    if (m) {
      headings.push({ level: m[1].length, name: m[2], startLine: i + 1 });
    }
  }

  return headings.map((h, idx) => {
    let endLine = lines.length;
    for (let j = idx + 1; j < headings.length; j++) {
      if (headings[j].level <= h.level) {
        endLine = headings[j].startLine - 1;
        break;
      }
    }
    return {
      kind: `h${h.level}`,
      name: h.name,
      startLine: h.startLine,
      endLine: Math.max(h.startLine, endLine),
      depth: h.level - 1,
    };
  });
}

function outlineJson(lines: string[]): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = [];
  let depth = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (depth === 1) {
      const m = line.match(/^\s*"([^"]+)"\s*:/);
      if (m) {
        symbols.push({ kind: "key", name: m[1], startLine: i + 1, endLine: i + 1 });
      }
    }
    const cleaned = line.replace(/"(?:\\.|[^"\\])*"/g, '""');
    for (const ch of cleaned) {
      if (ch === "{" || ch === "[") depth++;
      else if (ch === "}" || ch === "]") depth = Math.max(0, depth - 1);
    }
  }
  // Fill approximate endLine from next top-level key
  for (let i = 0; i < symbols.length; i++) {
    const nextStart = symbols[i + 1]?.startLine ?? lines.length;
    symbols[i].endLine = Math.max(symbols[i].startLine, nextStart - 1);
  }
  return symbols;
}

function outlineYaml(lines: string[]): OutlineSymbol[] {
  const keys: { indent: number; name: string; startLine: number }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (!raw.trim() || raw.trim().startsWith("#")) continue;
    const m = raw.match(/^(\s{0,2})([A-Za-z0-9_.-]+)\s*:/);
    if (m) {
      keys.push({ indent: m[1].length, name: m[2], startLine: i + 1 });
    }
  }
  return keys.map((k, idx) => {
    let endLine = lines.length;
    for (let j = idx + 1; j < keys.length; j++) {
      if (keys[j].indent <= k.indent) {
        endLine = keys[j].startLine - 1;
        break;
      }
    }
    return {
      kind: k.indent === 0 ? "key" : "subkey",
      name: k.name,
      startLine: k.startLine,
      endLine: Math.max(k.startLine, endLine),
      depth: k.indent === 0 ? 0 : 1,
    };
  });
}

function outlineCsv(lines: string[]): OutlineSymbol[] {
  const nonEmpty = lines.filter((l) => l.trim().length > 0);
  if (nonEmpty.length === 0) return [];
  const header = nonEmpty[0].slice(0, 200);
  const cols = nonEmpty[0].split(",").length;
  const symbols: OutlineSymbol[] = [
    { kind: "columns", name: `${cols} cols: ${header}`, startLine: 1, endLine: 1 },
    { kind: "rows", name: `${Math.max(0, nonEmpty.length - 1)} data row(s)`, startLine: 2, endLine: lines.length },
  ];
  return symbols;
}

async function outlinePdf(absolutePath: string, displayPath: string): Promise<FileOutline> {
  const bins = resolveBinaries();
  let pages = 0;
  const symbols: OutlineSymbol[] = [];

  if (bins.pdfinfo) {
    try {
      const { stdout } = await execFileAsync(bins.pdfinfo, [absolutePath], { timeout: 5000, maxBuffer: 128 * 1024 });
      const pm = stdout.match(/^Pages:\s+(\d+)/m);
      if (pm) pages = Number.parseInt(pm[1], 10);
      const tm = stdout.match(/^Title:\s+(.+)$/m);
      if (tm && tm[1].trim()) {
        symbols.push({ kind: "title", name: tm[1].trim(), startLine: 1, endLine: Math.max(1, pages) });
      }
    } catch {
      // Optional
    }
  }

  if (bins.pdftotext) {
    try {
      const { stdout } = await execFileAsync(
        bins.pdftotext,
        ["-f", "1", "-l", String(Math.min(3, pages || 3)), absolutePath, "-"],
        { timeout: 10000, maxBuffer: 512 * 1024 }
      );
      const textLines = normalizeLF(stdout).split("\n").map((l) => l.trim()).filter(Boolean);
      for (const l of textLines) {
        if (symbols.length >= 20) break;
        if (l.length >= 3 && l.length <= 90 && (/^(\d+\.|第[一二三四五六七八九十0-9]+[章节讲]|Chapter\s+\d+|Abstract|Introduction|Contents|目录)/i.test(l))) {
          symbols.push({ kind: "heading", name: l, startLine: 1, endLine: Math.max(1, pages) });
        }
      }
    } catch {
      // Ignore
    }
  }

  if (symbols.length === 0) {
    symbols.push({ kind: "pdf", name: pages > 0 ? `${pages} page(s) — use read(pages="1-5")` : "PDF document", startLine: 1, endLine: Math.max(1, pages) });
  }

  return {
    path: displayPath,
    kind: "pdf",
    totalLines: pages,
    truncated: false,
    symbols,
  };
}

async function outlineOneFile(displayPath: string, cwd: string, maxSymbols: number): Promise<FileOutline> {
  const absolutePath = resolve(cwd, displayPath);
  const ext = extname(absolutePath).toLowerCase();

  try {
    const info = await stat(absolutePath);
    if (info.isDirectory()) {
      return { path: displayPath, kind: "directory", totalLines: 0, truncated: false, symbols: [], error: "Path is a directory; use read(path) to list it." };
    }
    if (ext === ".pdf") {
      return outlinePdf(absolutePath, displayPath);
    }
    if (info.size > 5 * 1024 * 1024) {
      return { path: displayPath, kind: "large", totalLines: 0, truncated: false, symbols: [], error: "File exceeds 5MB outline limit." };
    }

    const raw = (await readFile(absolutePath)).toString("utf-8");
    const { content } = stripBom(raw);
    const lines = normalizeLF(content).split("\n");

    let kind = ext.replace(/^\./, "") || "text";
    let symbols: OutlineSymbol[] = [];

    if ([".md", ".mdx"].includes(ext)) {
      kind = "markdown";
      symbols = outlineMarkdown(lines);
    } else if (ext === ".json" || ext === ".jsonc") {
      kind = "json";
      symbols = outlineJson(lines);
    } else if (ext === ".yaml" || ext === ".yml") {
      kind = "yaml";
      symbols = outlineYaml(lines);
    } else if (ext === ".csv" || ext === ".tsv") {
      kind = "csv";
      symbols = outlineCsv(lines);
    } else if (ext === ".py") {
      kind = "python";
      symbols = outlinePython(lines);
    } else if ([".sh", ".bash", ".zsh", ".rb"].includes(ext)) {
      symbols = outlineShellOrRuby(lines, ext);
    } else {
      symbols = outlineBraceLanguage(lines, ext);
    }

    const truncated = symbols.length > maxSymbols;
    return {
      path: displayPath,
      kind,
      totalLines: lines.length,
      truncated,
      symbols: symbols.slice(0, maxSymbols),
    };
  } catch (err: any) {
    return {
      path: displayPath,
      kind: "error",
      totalLines: 0,
      truncated: false,
      symbols: [],
      error: err?.message ?? String(err),
    };
  }
}

export function createOutlineTool(): ToolDefinition<typeof outlineSchema> {
  return {
    name: "outline",
    label: "outline",
    description:
      "Extract structural outlines with exact start/end line numbers for 1-30 files in one call. Covers code (TS/JS/Python/Go/Rust/Java/C/C++/Swift/Ruby/Shell) plus Markdown headings, JSON/YAML keys, CSV headers, and PDF metadata. Returns structured data in codemode.",
    promptSnippet: "Extract structural outlines with line ranges for 1-30 files (code, Markdown, JSON/YAML, CSV, PDF)",
    promptGuidelines: [
      "Use outline only when surveying multiple unfamiliar files at once or inspecting very large files (>500 lines); for small or medium files, call read directly to save a turn.",
    ],
    parameters: outlineSchema,
    outputSchema: outlineOutputSchema,

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const cwd = ctx.cwd;
      const maxSymbols = Math.min(Math.max(10, Math.floor(params.maxSymbolsPerFile ?? 80)), 200);
      const rawPaths = [
        ...(Array.isArray(params.paths) ? params.paths : []),
        ...(typeof params.path === "string" && params.path.trim() ? [params.path.trim()] : []),
      ];

      if (rawPaths.length === 0) {
        throw new Error("outline requires at least one path via paths: [...] or path.");
      }
      const uniquePaths = [...new Set(rawPaths)].slice(0, 30);
      const outlines = await Promise.all(uniquePaths.map((p) => outlineOneFile(p, cwd, maxSymbols)));

      const blocks: string[] = [];
      for (const f of outlines) {
        if (f.error) {
          blocks.push(`[${f.path}] ERROR: ${f.error}`);
          continue;
        }
        const unit = f.kind === "pdf" ? "pages" : "lines";
        const header = `[${f.path} | ${f.kind} | ${f.totalLines} ${unit} | ${f.symbols.length} item(s)${f.truncated ? "+" : ""}]`;
        if (f.symbols.length === 0) {
          blocks.push(`${header}\n  (no structural symbols detected)`);
        } else {
          const rows = f.symbols.map((s) => {
            const pad = "  ".repeat(Math.min(3, s.depth ?? 0));
            const range = s.startLine === s.endLine ? `L${s.startLine}` : `L${s.startLine}-L${s.endLine}`;
            return `  ${pad}${s.kind} ${s.name} (${range})`;
          });
          blocks.push(`${header}\n${rows.join("\n")}`);
        }
      }

      return {
        content: [{ type: "text", text: blocks.join("\n\n") }],
        details: undefined,
        structuredContent: { files: outlines },
      };
    },
  };
}
