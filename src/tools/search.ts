import { execFile } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, extname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { truncateLine, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { resolveBinaries } from "../binaries.js";

const execFileAsync = promisify(execFile);

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "target",
  ".next",
  ".nuxt",
  ".venv",
  "venv",
  "__pycache__",
  ".cache",
  "coverage",
  ".turbo",
]);

export const DEFAULT_LOCKFILE_EXCLUDES = [
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lock",
  "bun.lockb",
  "Cargo.lock",
  "poetry.lock",
  "Pipfile.lock",
  "uv.lock",
  "composer.lock",
  "Gemfile.lock",
  "go.sum",
  "flake.lock",
  "Podfile.lock",
  "mix.lock",
  "pubspec.lock",
  "packages.lock.json",
] as const;

export const DEFAULT_MINIFIED_EXCLUDES = [
  "*.min.js",
  "*.min.mjs",
  "*.min.cjs",
  "*.min.css",
] as const;

export const DEFAULT_SOURCEMAP_EXCLUDES = ["*.map"] as const;

const LOCKFILE_BASENAMES = new Set(DEFAULT_LOCKFILE_EXCLUDES.map((name) => name.toLowerCase()));

interface NoiseExcludePolicy {
  excludeLockfiles: boolean;
  excludeMinified: boolean;
  excludeSourcemaps: boolean;
}

function resolveNoiseExcludePolicy(searchRootIsFile: boolean, glob?: string): NoiseExcludePolicy {
  if (searchRootIsFile) {
    return { excludeLockfiles: false, excludeMinified: false, excludeSourcemaps: false };
  }
  const g = (glob ?? "").toLowerCase();
  return {
    excludeLockfiles: !(g.includes("lock") || g.includes("shrinkwrap") || g.includes("go.sum")),
    excludeMinified: !(g.includes(".min.") || g.includes("min.")),
    excludeSourcemaps: !(g.includes(".map") || /\bmap\b/.test(g)),
  };
}

function getDefaultNoiseGlobs(policy: NoiseExcludePolicy): string[] {
  const globs: string[] = [];
  if (policy.excludeLockfiles) globs.push(...DEFAULT_LOCKFILE_EXCLUDES);
  if (policy.excludeMinified) globs.push(...DEFAULT_MINIFIED_EXCLUDES);
  if (policy.excludeSourcemaps) globs.push(...DEFAULT_SOURCEMAP_EXCLUDES);
  return globs;
}

function isDefaultNoisyPath(relPath: string, policy: NoiseExcludePolicy): boolean {
  const base = basename(relPath).toLowerCase();
  if (policy.excludeLockfiles && LOCKFILE_BASENAMES.has(base)) return true;
  if (policy.excludeMinified && /\.min\.(?:m?js|cjs|css)$/.test(base)) return true;
  if (policy.excludeSourcemaps && base.endsWith(".map")) return true;
  return false;
}

function globToRegExp(glob: string): RegExp {
  const normalized = glob.replace(/\\/g, "/");
  let re = "";
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        re += normalized[i + 2] === "/" ? "(?:.*/)?" : ".*";
        i += normalized[i + 2] === "/" ? 2 : 1;
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else {
      re += escapeRegExp(ch);
    }
  }
  // Match basename when glob has no path separator, otherwise match full relative path
  return normalized.includes("/") ? new RegExp(`^${re}$`, "i") : new RegExp(`(?:^|/)${re}$`, "i");
}

function classifyRgExit2Stderr(stderr: string): "fatal" | "io_warning" {
  if (!stderr.trim()) return "fatal";
  if (
    /regex parse error|error parsing glob|invalid|unrecognized|flag\s+.*requires|unexpected argument/i.test(stderr)
  ) {
    return "fatal";
  }
  if (
    /os error (?:1|2|5|13|20|40|62)\b|permission denied|access is denied|operation not permitted|no such file or directory|too many levels of symbolic links|EACCES|EPERM|ENOENT|ELOOP|权限/i.test(
      stderr
    )
  ) {
    return "io_warning";
  }
  return "fatal";
}

function isIgnorableFsError(err: any): boolean {
  const code = err?.code;
  return code === "EACCES" || code === "EPERM" || code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP";
}

const searchSchema = Type.Object({
  query: Type.String({ description: "Search pattern (regex or literal for content mode; name/substring/glob for files mode)" }),
  mode: Type.Optional(StringEnum(["content", "files"] as const, { description: "'content' searches inside files (default); 'files' finds file paths by name" })),
  path: Type.Optional(Type.String({ description: "Directory or file to search in (defaults to current working directory)" })),
  glob: Type.Optional(Type.String({ description: "Include only files matching this glob, e.g. '*.ts' or 'src/**/*.py'" })),
  exclude: Type.Optional(Type.Array(Type.String(), { description: "Glob patterns to exclude, e.g. ['*.test.ts', 'fixtures/**']" })),
  literal: Type.Optional(Type.Boolean({ description: "Treat query as an exact literal string instead of regex (default false)" })),
  caseSensitive: Type.Optional(Type.Boolean({ description: "Force case-sensitive (true) or insensitive (false); defaults to smart-case" })),
  output: Type.Optional(StringEnum(["ranked", "files", "count"] as const, { description: "'ranked' shows top definitions & matches (default); 'files' lists paths only; 'count' shows per-file counts" })),
  maxFiles: Type.Optional(Type.Number({ description: "Maximum number of files to return (default 12, max 50)" })),
  maxMatchesPerFile: Type.Optional(Type.Number({ description: "Maximum matching lines per file in ranked mode (default 4, max 15)" })),
});

const searchOutputSchema = Type.Object({
  mode: Type.String(),
  engine: Type.String(),
  query: Type.String(),
  totalFiles: Type.Number(),
  totalMatches: Type.Number(),
  truncated: Type.Boolean(),
  results: Type.Array(
    Type.Object({
      path: Type.String(),
      score: Type.Number(),
      isTest: Type.Boolean(),
      matchCount: Type.Number(),
      matches: Type.Array(
        Type.Object({
          line: Type.Number(),
          text: Type.String(),
          isDefinition: Type.Boolean(),
        })
      ),
    })
  ),
});

interface RawMatch {
  relPath: string;
  line: number;
  text: string;
}

interface RankedMatch {
  line: number;
  text: string;
  isDefinition: boolean;
  lineScore: number;
}

interface RankedFile {
  path: string;
  score: number;
  isTest: boolean;
  matchCount: number;
  matches: RankedMatch[];
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractPrimaryToken(query: string): string {
  const m = query.match(/[A-Za-z_][A-Za-z0-9_]{1,}/);
  return m ? m[0] : query.trim();
}

function isTestPath(relPath: string): boolean {
  const p = relPath.toLowerCase();
  return (
    /(^|\/)__tests__(\/|$)/.test(p) ||
    /(^|\/)(test|tests|spec|specs|e2e|fixtures|mocks)(\/|$)/.test(p) ||
    /\.(test|spec)\.[^/]+$/.test(p) ||
    /_test\.[^/]+$/.test(p) ||
    /test_[^/]+\.py$/.test(p)
  );
}

function isGeneratedOrVendorPath(relPath: string): boolean {
  const p = relPath.toLowerCase();
  return (
    /(^|\/)(vendor|third_party|generated|gen|dist|build|out)(\/|$)/.test(p) ||
    /\.min\.(js|css)$/.test(p) ||
    /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|cargo\.lock)$/.test(p)
  );
}

function isDocOrConfigPath(relPath: string): boolean {
  const ext = extname(relPath).toLowerCase();
  const p = relPath.toLowerCase();
  return (
    /(^|\/)(docs|doc|examples)(\/|$)/.test(p) ||
    [".md", ".mdx", ".txt", ".rst", ".json", ".yaml", ".yml", ".toml", ".ini", ".lock"].includes(ext)
  );
}

function isSourcePath(relPath: string): boolean {
  const p = relPath.toLowerCase();
  return /(^|\/)(src|lib|app|core|pkg|internal|cmd|server|client|components|modules)(\/|$)/.test(p);
}

function isDefinitionLine(lineText: string, token: string, ext: string): boolean {
  const trimmed = lineText.trim();
  if (!trimmed) return false;

  if (ext === ".md" || ext === ".mdx") {
    return /^#{1,6}\s+/.test(trimmed);
  }

  if (!token) return false;
  const escaped = escapeRegExp(token);

  // Code definition patterns across TS/JS/Python/Go/Rust/Java/C/C++/Swift/Ruby
  const defPatterns = [
    new RegExp(String.raw`^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|interface|type|enum|namespace|const|let|var)\s+${escaped}\b`),
    new RegExp(String.raw`^(?:async\s+)?(?:def|class)\s+${escaped}\b`),
    new RegExp(String.raw`^func\s+(?:\([^)]*\)\s+)?${escaped}\b`),
    new RegExp(String.raw`^type\s+${escaped}\s+(?:struct|interface|=)`),
    new RegExp(String.raw`^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait|mod|const|static|type)\s+${escaped}\b`),
    new RegExp(String.raw`^(?:public|private|protected|internal|static|final|override|async|\s)+[\w<>\[\],?\s]*\b${escaped}\s*\(`),
    new RegExp(String.raw`^(?:impl(?:<[^>]*>)?\s+(?:[\w:<>]+\s+for\s+)?)${escaped}\b`),
    new RegExp(String.raw`^${escaped}\s*(?:\([^)]*\)|:\s*(?:async\s+)?(?:function|\())`),
  ];

  return defPatterns.some((re) => re.test(trimmed));
}

function scoreLine(lineText: string, token: string, ext: string): { score: number; isDef: boolean } {
  const trimmed = lineText.trim();
  const isDef = isDefinitionLine(trimmed, token, ext);
  if (isDef) return { score: 65, isDef: true };

  if (/^(import|from|require|use|include|#include)\b/.test(trimmed)) {
    return { score: -15, isDef: false };
  }
  if (/^(\/\/|\/\*|\*|#|<!--)/.test(trimmed) && ext !== ".md" && ext !== ".mdx") {
    return { score: -10, isDef: false };
  }
  return { score: 10, isDef: false };
}

function scoreFile(relPath: string, queryLower: string, matches: RankedMatch[]): { score: number; isTest: boolean } {
  const test = isTestPath(relPath);
  let score = 50;

  if (isSourcePath(relPath)) score += 25;
  if (test) score -= 35;
  if (isGeneratedOrVendorPath(relPath)) score -= 60;
  else if (isDocOrConfigPath(relPath)) score -= 8;

  const baseLower = basename(relPath).toLowerCase();
  if (queryLower.length >= 2 && baseLower.includes(queryLower)) {
    score += 30;
  }

  const hasDef = matches.some((m) => m.isDefinition);
  if (hasDef) score += 45;

  const topLineScore = matches.length > 0 ? Math.max(...matches.map((m) => m.lineScore)) : 0;
  score += Math.min(20, Math.floor(topLineScore / 4));
  score += Math.min(12, Math.floor(Math.log2(matches.length + 1) * 4));

  return { score, isTest: test };
}

async function searchContentWithRg(
  rgBin: string,
  searchRoot: string,
  cwd: string,
  policy: NoiseExcludePolicy,
  params: {
    query: string;
    glob?: string;
    exclude?: string[];
    literal?: boolean;
    caseSensitive?: boolean;
  }
): Promise<{ matches: RawMatch[]; warning?: string }> {
  const args = ["--json", "--no-heading", "--max-count", "30", "--max-filesize", "2M"];
  if (params.literal) args.push("--fixed-strings");
  if (params.caseSensitive === true) args.push("--case-sensitive");
  else if (params.caseSensitive === false) args.push("--ignore-case");
  else args.push("--smart-case");

  for (const noisy of getDefaultNoiseGlobs(policy)) {
    args.push("-g", `!${noisy}`);
  }
  if (params.glob) args.push("-g", params.glob);
  if (params.exclude) {
    for (const ex of params.exclude) {
      args.push("-g", ex.startsWith("!") ? ex : `!${ex}`);
    }
  }
  args.push("--", params.query, searchRoot);

  let stdout = "";
  let warning: string | undefined;
  try {
    const res = await execFileAsync(rgBin, args, {
      cwd,
      timeout: 12000,
      maxBuffer: 8 * 1024 * 1024,
    });
    stdout = res.stdout;
  } catch (err: any) {
    // rg exits with code 1 when no matches found
    if (err?.code === 1) return { matches: [] };
    const stderr = typeof err?.stderr === "string" ? err.stderr : "";
    const partialStdout = typeof err?.stdout === "string" ? err.stdout : "";
    const stderrKind = classifyRgExit2Stderr(stderr);

    if (err?.code === 2 && stderrKind === "fatal") {
      throw new Error(`rg search failed: ${stderr.trim() || err?.message || String(err)}`);
    }
    if (partialStdout.length > 0) {
      stdout = partialStdout;
      if (stderr.trim()) {
        warning = "Some unreadable or broken paths were skipped during search.";
      }
    } else if (err?.code === 2 && stderrKind === "io_warning") {
      return { matches: [], warning: "Some unreadable or broken paths were skipped during search." };
    } else {
      throw new Error(`rg search failed: ${stderr.trim() || err?.message || String(err)}`);
    }
  }

  const matches: RawMatch[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (obj.type !== "match") continue;
      const rawPath = obj.data?.path?.text;
      const lineNum = obj.data?.line_number;
      const text = (obj.data?.lines?.text ?? "").replace(/\r?\n$/, "");
      if (rawPath && typeof lineNum === "number") {
        const abs = resolve(cwd, rawPath);
        const rel = relative(cwd, abs) || basename(abs);
        matches.push({ relPath: rel, line: lineNum, text });
      }
    } catch {
      // Skip non-JSON lines
    }
  }
  return { matches, warning };
}

async function walkFilesFallback(
  dir: string,
  cwd: string,
  out: string[],
  limit = 3000,
  stats = { skipped: 0 }
): Promise<void> {
  if (out.length >= limit) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err: any) {
    if (isIgnorableFsError(err)) {
      stats.skipped++;
      return;
    }
    throw err;
  }
  for (const d of entries) {
    if (out.length >= limit) break;
    if (SKIP_DIRS.has(d.name)) continue;
    const full = join(dir, d.name);
    if (d.isDirectory()) {
      await walkFilesFallback(full, cwd, out, limit, stats);
    } else if (d.isFile()) {
      out.push(relative(cwd, full));
    } else if (d.isSymbolicLink()) {
      // Gracefully skip broken or unreadable symlinks without failing the walk
      try {
        const targetStat = await stat(full);
        if (targetStat.isFile()) {
          out.push(relative(cwd, full));
        }
      } catch (err: any) {
        if (isIgnorableFsError(err)) {
          stats.skipped++;
        }
      }
    }
  }
}

async function searchContentFallback(
  searchRoot: string,
  cwd: string,
  searchRootIsFile: boolean,
  policy: NoiseExcludePolicy,
  params: { query: string; glob?: string; exclude?: string[]; literal?: boolean; caseSensitive?: boolean }
): Promise<{ matches: RawMatch[]; warning?: string }> {
  const files: string[] = [];
  const walkStats = { skipped: 0 };
  if (searchRootIsFile) {
    files.push(relative(cwd, searchRoot) || basename(searchRoot));
  } else {
    await walkFilesFallback(searchRoot, cwd, files, 2000, walkStats);
  }

  const includeRe = params.glob ? globToRegExp(params.glob) : undefined;
  const excludeRes = (params.exclude ?? []).map((ex) => globToRegExp(ex.replace(/^!/, "")));

  const hasUpper = /[A-Z]/.test(params.query);
  const flags = params.caseSensitive === true ? "" : params.caseSensitive === false ? "i" : hasUpper ? "" : "i";
  const regex = new RegExp(params.literal ? escapeRegExp(params.query) : params.query, flags);

  const matches: RawMatch[] = [];
  for (const relPath of files) {
    if (matches.length >= 2000) break;
    const posixRel = relPath.replace(/\\/g, "/");
    if (isDefaultNoisyPath(posixRel, policy)) continue;
    if (includeRe && !includeRe.test(posixRel)) continue;
    if (excludeRes.some((re) => re.test(posixRel))) continue;

    const full = resolve(cwd, relPath);
    try {
      const st = await stat(full);
      if (st.size > 1024 * 1024) continue;
      const text = await readFile(full, "utf-8");
      if (text.includes("\0")) continue;
      const lines = text.split(/\r?\n/);
      let fileHits = 0;
      for (let i = 0; i < lines.length; i++) {
        if (regex.test(lines[i])) {
          matches.push({ relPath, line: i + 1, text: lines[i] });
          fileHits++;
          if (fileHits >= 20) break;
        }
      }
    } catch (err: any) {
      if (isIgnorableFsError(err)) {
        walkStats.skipped++;
      }
    }
  }
  return {
    matches,
    warning: walkStats.skipped > 0 ? "Some unreadable or broken paths were skipped during search." : undefined,
  };
}

async function searchFilesMode(
  searchRoot: string,
  cwd: string,
  params: { query: string; glob?: string; exclude?: string[]; caseSensitive?: boolean }
): Promise<{ engine: string; files: string[]; warning?: string }> {
  const bins = resolveBinaries();

  if (bins.fd) {
    const args = ["--color", "never", "--type", "f"];
    if (params.caseSensitive === true) args.push("--case-sensitive");
    else if (params.caseSensitive === false) args.push("--ignore-case");
    if (params.glob || /[*?\[]/.test(params.query)) {
      args.push("--glob");
    }
    if (params.exclude) {
      for (const ex of params.exclude) {
        args.push("--exclude", ex);
      }
    }
    args.push("--", params.glob ?? params.query, searchRoot);
    try {
      const { stdout, stderr } = await execFileAsync(bins.fd, args, {
        cwd,
        timeout: 10000,
        maxBuffer: 4 * 1024 * 1024,
      });
      const files = stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
        .map((p) => relative(cwd, resolve(cwd, p)) || basename(p));
      return {
        engine: "fd",
        files,
        warning: stderr.trim() ? "Some unreadable or broken paths were skipped during search." : undefined,
      };
    } catch (err: any) {
      const partialStdout = typeof err?.stdout === "string" ? err.stdout : "";
      if (partialStdout.trim().length > 0) {
        const files = partialStdout
          .split(/\r?\n/)
          .map((s: string) => s.trim())
          .filter(Boolean)
          .map((p: string) => relative(cwd, resolve(cwd, p)) || basename(p));
        return {
          engine: "fd",
          files,
          warning: "Some unreadable or broken paths were skipped during search.",
        };
      }
      // Fall through to resilient JS fallback
    }
  }

  const allFiles: string[] = [];
  const walkStats = { skipped: 0 };
  await walkFilesFallback(searchRoot, cwd, allFiles, 4000, walkStats);
  const q = params.query.toLowerCase();
  const filtered = allFiles.filter((f) => f.toLowerCase().includes(q));
  return {
    engine: "js-fallback",
    files: filtered,
    warning: walkStats.skipped > 0 ? "Some unreadable or broken paths were skipped during search." : undefined,
  };
}

export function createRankedSearchTool(): ToolDefinition<typeof searchSchema> {
  return {
    name: "search",
    label: "search",
    description:
      "Fast, ranked local search powered by ripgrep/fd. In content mode, ranks definitions above references and source files above tests/vendor, groups by file, and enforces a compact output budget. In codemode, returns structured results directly.",
    promptSnippet: "Ranked local search (content or files) backed by ripgrep/fd with definitions-first ranking",
    promptGuidelines: [
      "Use search for locating symbols, text, or files instead of composing grep/find shell pipelines.",
      "Use search(output='files') when you only need matching file paths, and search(mode='files') for filename discovery.",
    ],
    parameters: searchSchema,
    outputSchema: searchOutputSchema,

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const cwd = ctx.cwd;
      const mode = params.mode ?? "content";
      const outputMode = params.output ?? "ranked";
      const maxFiles = Math.min(Math.max(1, Math.floor(params.maxFiles ?? 12)), 50);
      const maxMatchesPerFile = Math.min(Math.max(1, Math.floor(params.maxMatchesPerFile ?? 4)), 15);
      const searchRoot = params.path ? resolve(cwd, params.path) : cwd;
      let rootInfo;
      try {
        rootInfo = await stat(searchRoot);
      } catch (err: any) {
        throw new Error(`Search path not accessible (${params.path ?? "."}): ${err?.message || String(err)}`);
      }

      if (mode === "files") {
        const { engine, files, warning } = await searchFilesMode(searchRoot, cwd, params);
        const qLower = params.query.toLowerCase();

        const ranked: RankedFile[] = files
          .map((f) => {
            const { score, isTest } = scoreFile(f, qLower, []);
            return { path: f, score, isTest, matchCount: 1, matches: [] };
          })
          .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));

        const shown = ranked.slice(0, maxFiles);
        const truncated = ranked.length > shown.length;

        const textLines =
          shown.length === 0
            ? [`No files matched "${params.query}" (engine: ${engine}).`]
            : [
                `[search files | "${params.query}" | ${shown.length}/${ranked.length} files | engine:${engine}]`,
                ...shown.map((f) => (f.isTest ? `${f.path} [test]` : f.path)),
                ...(truncated ? [`... (+${ranked.length - shown.length} more files; narrow query/path or increase maxFiles)`] : []),
              ];
        if (warning) textLines.push(`Note: ${warning}`);

        return {
          content: [{ type: "text", text: textLines.join("\n") }],
          details: undefined,
          structuredContent: {
            mode,
            engine,
            query: params.query,
            totalFiles: ranked.length,
            totalMatches: ranked.length,
            truncated,
            results: shown.map((f) => ({
              path: f.path,
              score: f.score,
              isTest: f.isTest,
              matchCount: 1,
              matches: [],
            })),
          },
        };
      }

      // Content search mode
      const searchRootIsFile = rootInfo.isFile();
      const noisePolicy = resolveNoiseExcludePolicy(searchRootIsFile, params.glob);
      const bins = resolveBinaries();
      let engine = "js-fallback";
      let rawMatches: RawMatch[];
      let warning: string | undefined;
      if (bins.rg) {
        engine = "rg";
        const res = await searchContentWithRg(bins.rg, searchRoot, cwd, noisePolicy, params);
        rawMatches = res.matches;
        warning = res.warning;
      } else {
        const res = await searchContentFallback(searchRoot, cwd, searchRootIsFile, noisePolicy, params);
        rawMatches = res.matches;
        warning = res.warning;
      }

      if (rawMatches.length === 0) {
        const noMatchText = warning
          ? `No matches for "${params.query}" (engine: ${engine}).\nNote: ${warning}`
          : `No matches for "${params.query}" (engine: ${engine}).`;
        return {
          content: [{ type: "text", text: noMatchText }],
          details: undefined,
          structuredContent: {
            mode,
            engine,
            query: params.query,
            totalFiles: 0,
            totalMatches: 0,
            truncated: false,
            results: [],
          },
        };
      }

      // Group matches by file and score each line & file
      const token = extractPrimaryToken(params.query);
      const qLower = token.toLowerCase();
      const byFile = new Map<string, RankedMatch[]>();

      for (const m of rawMatches) {
        const ext = extname(m.relPath).toLowerCase();
        const { score, isDef } = scoreLine(m.text, token, ext);
        const list = byFile.get(m.relPath) ?? [];
        list.push({
          line: m.line,
          text: truncateLine(m.text, 220).text,
          isDefinition: isDef,
          lineScore: score,
        });
        byFile.set(m.relPath, list);
      }

      const rankedFiles: RankedFile[] = [];
      for (const [relPath, matches] of byFile.entries()) {
        matches.sort((a, b) => b.lineScore - a.lineScore || a.line - b.line);
        const { score, isTest } = scoreFile(relPath, qLower, matches);
        rankedFiles.push({
          path: relPath,
          score,
          isTest,
          matchCount: matches.length,
          matches: matches.slice(0, maxMatchesPerFile),
        });
      }

      rankedFiles.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));

      const totalFiles = rankedFiles.length;
      const totalMatches = rawMatches.length;
      const shownFiles = rankedFiles.slice(0, maxFiles);
      const truncated = totalFiles > shownFiles.length || shownFiles.some((f) => f.matchCount > f.matches.length);

      // Build compact text output within ~12KB budget
      const MAX_BYTES = 12 * 1024;
      const header = `[search | "${params.query}" | ${totalMatches} hits in ${totalFiles} files | showing top ${shownFiles.length} | engine:${engine}]`;
      const outLines: string[] = [header];
      let byteBudgetHit = false;

      for (const f of shownFiles) {
        let block = "";
        if (outputMode === "files") {
          block = f.isTest ? `${f.path} [test]` : f.path;
        } else if (outputMode === "count") {
          const defCount = f.matches.filter((m) => m.isDefinition).length;
          const tags = [f.isTest ? "test" : "", defCount > 0 ? `${defCount} def` : ""].filter(Boolean).join(", ");
          block = `${f.path}: ${f.matchCount} match(es)${tags ? ` [${tags}]` : ""}`;
        } else {
          const tag = f.isTest ? " [test]" : "";
          const more = f.matchCount > f.matches.length ? ` (+${f.matchCount - f.matches.length} more)` : "";
          const sub = f.matches.map((m) => `  ${m.line}|${m.isDefinition ? " [def]" : ""} ${m.text}`);
          block = `${f.path}${tag}${more}\n${sub.join("\n")}`;
        }

        if (Buffer.byteLength(outLines.join("\n") + "\n" + block, "utf-8") > MAX_BYTES) {
          byteBudgetHit = true;
          break;
        }
        outLines.push(block);
      }

      if (byteBudgetHit || totalFiles > shownFiles.length) {
        outLines.push(`... (output capped; narrow path/glob or use output="files" to inspect remaining files)`);
      }
      if (warning) {
        outLines.push(`Note: ${warning}`);
      }

      return {
        content: [{ type: "text", text: outLines.join("\n") }],
        details: undefined,
        structuredContent: {
          mode,
          engine,
          query: params.query,
          totalFiles,
          totalMatches,
          truncated: truncated || byteBudgetHit,
          results: shownFiles.map((f) => ({
            path: f.path,
            score: f.score,
            isTest: f.isTest,
            matchCount: f.matchCount,
            matches: f.matches.map((m) => ({
              line: m.line,
              text: m.text,
              isDefinition: m.isDefinition,
            })),
          })),
        },
      };
    },
  };
}
