import { exec } from "node:child_process";
import { access, constants, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  generateDiffString,
  withFileMutationQueue,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { aliasArgs, coerceNumericStringField, EDIT_ITEM_ALIASES, PATH_ALIASES } from "../arg-aliases.js";
import { ContentLedger, normalizeLF, stripBom } from "../ledger.js";

const EDIT_DIFF_MAX_CHARS = 3_000;

const execAsync = promisify(exec);

const ANSI_ESCAPE_RE = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_])/g;
const LINE_ERASE_CSI_RE = /\x1B\[(?:2K|0?K)/;
const LEADING_CLEAR_TO_EOL_RE = /^(?:\x1B\[(?:[0-9;]*m|[01]?G|\?[0-9;]*[hl]))*(?:\x1B\[0?K)+/;

/**
 * Strip ANSI escape sequences and collapse carriage-return spinner/progress overwrites
 * so post-edit verify output stays compact and free of terminal control noise.
 */
export function cleanVerifyOutput(raw: string): string {
  const rawLines = raw.replace(/\r\n/g, "\n").split("\n");
  const cleaned: string[] = [];

  for (const rawLine of rawLines) {
    if (rawLine.length === 0) {
      cleaned.push("");
      continue;
    }

    const hadLineErase = LINE_ERASE_CSI_RE.test(rawLine);
    let working = rawLine;
    const lastFullErase = working.lastIndexOf("\x1B[2K");
    if (lastFullErase !== -1) {
      working = working.slice(lastFullErase + 4);
    }

    if (!working.includes("\r") && !hadLineErase) {
      cleaned.push(working.replace(ANSI_ESCAPE_RE, ""));
      continue;
    }

    let frame = "";
    const segments = working.split("\r");
    for (let i = 0; i < segments.length; i++) {
      let seg = segments[i];
      if (i > 0 && LEADING_CLEAR_TO_EOL_RE.test(seg)) {
        seg = seg.replace(LEADING_CLEAR_TO_EOL_RE, "");
        frame = seg.replace(ANSI_ESCAPE_RE, "");
        continue;
      }
      const plain = seg.replace(ANSI_ESCAPE_RE, "");
      if (plain.length > 0) {
        frame = plain;
      }
    }

    if (hadLineErase && frame.length === 0) {
      continue;
    }
    cleaned.push(frame);
  }

  return cleaned.join("\n").trim();
}

const singleEditItemSchema = Type.Object({
  oldText: Type.String({
    description: "Exact text to replace (do NOT include 'N| ' line-number prefixes from read output).",
  }),
  newText: Type.String({ description: "Replacement text." }),
  startLine: Type.Optional(Type.Number({ description: "Optional 1-indexed start line to disambiguate duplicate matches." })),
  endLine: Type.Optional(Type.Number({ description: "Optional 1-indexed end line (inclusive) to disambiguate duplicate matches." })),
  replaceAll: Type.Optional(Type.Boolean({ description: "Replace all occurrences of oldText within the scope (default false)." })),
  expectedReplacements: Type.Optional(Type.Number({ description: "Assert exact number of replacements when replaceAll is true." })),
});

const fileEditGroupSchema = Type.Object({
  path: Type.String({ description: "Path to the file to edit (relative or absolute)." }),
  edits: Type.Array(singleEditItemSchema, { description: "One or more non-overlapping targeted replacements for this file." }),
  expectedRev: Type.Optional(Type.String({ description: "Optional content rev prefix from read/write/edit to guard against external changes." })),
});

const editSchema = Type.Object({
  path: Type.Optional(Type.String({ description: "Path to a single file to edit (use either path+edits OR files[])." })),
  edits: Type.Optional(Type.Array(singleEditItemSchema, { description: "Targeted edits for single-file mode." })),
  expectedRev: Type.Optional(Type.String({ description: "Optional content rev prefix for single-file mode." })),
  files: Type.Optional(
    Type.Array(fileEditGroupSchema, {
      description: "Atomic multi-file edits: all files are validated in memory before any file is written to disk.",
    })
  ),
  dryRun: Type.Optional(Type.Boolean({ description: "Preview diffs without modifying any files on disk." })),
  bestEffort: Type.Optional(Type.Boolean({ description: "In multi-file mode, apply valid files even if others fail (default false: strict atomic)." })),
  verify: Type.Optional(Type.String({ description: "Optional short shell command (<=15s) to run after edits succeed." })),
});

interface SingleEdit {
  oldText: string;
  newText: string;
  startLine?: number;
  endLine?: number;
  replaceAll?: boolean;
  expectedReplacements?: number;
}

interface FileEditGroup {
  path: string;
  edits: SingleEdit[];
  expectedRev?: string;
}

interface ReplacementSpan {
  start: number;
  length: number;
  newText: string;
  fuzzyUsed: boolean;
}

interface PreparedFilePlan {
  displayPath: string;
  absolutePath: string;
  bom: string;
  originalContent: string;
  normalizedOriginal: string;
  normalizedUpdated: string;
  finalContent: string;
  diff: string;
  firstChangedLine?: number;
  replacementCount: number;
  fuzzyNotices: string[];
}

/**
 * Safe fuzzy normalization: ONLY relaxes trailing line whitespace and smart quotes/dashes/Unicode spaces.
 * NEVER strips leading indentation.
 */
function normalizeSafeFuzzy(text: string): string {
  return text
    .normalize("NFKC")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-")
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ");
}

function lineIndexTable(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") starts.push(i + 1);
  }
  return starts;
}

function offsetToLine(lineStarts: number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return hi + 1; // 1-indexed
}

function findAllOccurrences(haystack: string, needle: string, rangeStart: number, rangeEnd: number): number[] {
  if (!needle) return [];
  const positions: number[] = [];
  let idx = haystack.indexOf(needle, rangeStart);
  while (idx !== -1 && idx + needle.length <= rangeEnd) {
    positions.push(idx);
    idx = haystack.indexOf(needle, idx + needle.length);
  }
  return positions;
}

function looksLikeCopiedLineNumbers(oldText: string): boolean {
  const lines = oldText.split("\n").filter((l) => l.trim().length > 0);
  if (lines.length === 0) return false;
  let matched = 0;
  for (const line of lines) {
    if (/^\s*\d+\|\s?/.test(line)) matched++;
  }
  return matched >= 2 || (lines.length === 1 && /^\d+\|\s/.test(lines[0]));
}

function buildClosestSnippet(normalizedContent: string, needle: string): string {
  const fileLines = normalizedContent.split("\n");
  const needleLines = needle.split("\n").map((l) => l.trim()).filter(Boolean);
  if (needleLines.length === 0 || fileLines.length === 0) return "";

  const anchor = needleLines[0];
  const anchorTokens = new Set(anchor.toLowerCase().split(/[^a-z0-9_]+/).filter((t) => t.length >= 2));

  let bestLineIdx = -1;
  let bestScore = 0;

  for (let i = 0; i < fileLines.length; i++) {
    const candidate = fileLines[i].trim();
    if (!candidate) continue;
    let score = 0;
    if (candidate.includes(anchor) || anchor.includes(candidate)) {
      score = 100;
    } else if (anchorTokens.size > 0) {
      const candLower = candidate.toLowerCase();
      let hits = 0;
      for (const tok of anchorTokens) {
        if (candLower.includes(tok)) hits++;
      }
      score = (hits / anchorTokens.size) * 80;
    }
    if (score > bestScore) {
      bestScore = score;
      bestLineIdx = i;
    }
  }

  if (bestLineIdx === -1 || bestScore < 25) return "";

  const from = Math.max(0, bestLineIdx - 5);
  const to = Math.min(fileLines.length - 1, bestLineIdx + 5);
  const snippetLines: string[] = [];
  for (let i = from; i <= to; i++) {
    snippetLines.push(`${i + 1}| ${fileLines[i]}`);
  }
  return `\nClosest region around line ${bestLineIdx + 1}:\n${snippetLines.join("\n")}`;
}

/**
 * Re-apply normalized LF replacements back onto the original text preserving per-line CRLF/LF.
 */
function splicePreservingLineEndings(original: string, spans: ReplacementSpan[]): string {
  if (!original.includes("\r")) {
    let out = "";
    let cursor = 0;
    for (const s of spans) {
      out += original.slice(cursor, s.start) + s.newText;
      cursor = s.start + s.length;
    }
    return out + original.slice(cursor);
  }

  // Map normalized LF offsets back to original string offsets
  const normToOrig: number[] = [];
  for (let i = 0; i < original.length; i++) {
    normToOrig.push(i);
    if (original[i] === "\r" && original[i + 1] === "\n") {
      i++;
    }
  }
  normToOrig.push(original.length);

  const usesCRLF = original.includes("\r\n");
  let out = "";
  let cursor = 0;
  for (const s of spans) {
    const origStart = normToOrig[s.start] ?? original.length;
    const origEnd = normToOrig[s.start + s.length] ?? original.length;
    const replacement = usesCRLF ? s.newText.replace(/\n/g, "\r\n") : s.newText;
    out += original.slice(cursor, origStart) + replacement;
    cursor = origEnd;
  }
  return out + original.slice(cursor);
}

function applySafeFuzzyLocate(
  normalizedContent: string,
  oldText: string,
  rangeStart: number,
  rangeEnd: number
): { start: number; length: number }[] {
  const fileLines = normalizedContent.split("\n");
  const needleLines = oldText.split("\n");
  if (needleLines.length === 0) return [];

  const normNeedleLines = needleLines.map((l) => normalizeSafeFuzzy(l));
  const lineStarts = lineIndexTable(normalizedContent);

  const matches: { start: number; length: number }[] = [];
  for (let i = 0; i <= fileLines.length - needleLines.length; i++) {
    const spanStart = lineStarts[i];
    const lastLineIdx = i + needleLines.length - 1;
    const spanEnd = lineStarts[lastLineIdx] + fileLines[lastLineIdx].length;
    if (spanStart < rangeStart || spanEnd > rangeEnd) continue;

    let ok = true;
    for (let j = 0; j < needleLines.length; j++) {
      if (normalizeSafeFuzzy(fileLines[i + j]) !== normNeedleLines[j]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      matches.push({ start: spanStart, length: spanEnd - spanStart });
      i += needleLines.length - 1;
    }
  }
  return matches;
}

async function prepareFileEditPlan(
  group: FileEditGroup,
  cwd: string,
  ledger: ContentLedger
): Promise<PreparedFilePlan> {
  const absolutePath = resolve(cwd, group.path);
  try {
    await access(absolutePath, constants.R_OK | constants.W_OK);
  } catch (err: any) {
    throw new Error(`Cannot edit ${group.path}: ${err?.code ?? err?.message ?? String(err)}`);
  }

  const rawText = (await readFile(absolutePath)).toString("utf-8");

  // Guard 1: Content fingerprint conflict check
  const check = ledger.verify(absolutePath, rawText, { expectedRev: group.expectedRev });
  if (!check.ok) {
    throw new Error(check.reason);
  }

  const { bom, content: originalContent } = stripBom(rawText);
  const normalizedContent = normalizeLF(originalContent);
  const lineStarts = lineIndexTable(normalizedContent);
  const totalLines = lineStarts.length;

  if (!Array.isArray(group.edits) || group.edits.length === 0) {
    throw new Error(`No edits provided for ${group.path}.`);
  }

  const allSpans: ReplacementSpan[] = [];
  const fuzzyNotices: string[] = [];

  for (let idx = 0; idx < group.edits.length; idx++) {
    const item = group.edits[idx];
    const normalizedOld = normalizeLF(item.oldText);
    const normalizedNew = normalizeLF(item.newText);

    if (normalizedOld.length === 0) {
      throw new Error(`${group.path} edit[${idx}]: oldText must not be empty.`);
    }

    // Determine optional line-range scope
    let rangeStart = 0;
    let rangeEnd = normalizedContent.length;
    if (item.startLine !== undefined) {
      const s = Math.max(1, Math.floor(item.startLine));
      if (s > totalLines) {
        throw new Error(`${group.path} edit[${idx}]: startLine ${s} exceeds file length (${totalLines} lines).`);
      }
      rangeStart = lineStarts[s - 1];
    }
    if (item.endLine !== undefined) {
      const e = Math.min(totalLines, Math.max(1, Math.floor(item.endLine)));
      rangeEnd = e < totalLines ? lineStarts[e] - 1 : normalizedContent.length;
    }
    if (rangeEnd < rangeStart) {
      throw new Error(`${group.path} edit[${idx}]: endLine (${item.endLine}) is before startLine (${item.startLine}).`);
    }

    // 1. Try exact match first
    const exactPositions = findAllOccurrences(normalizedContent, normalizedOld, rangeStart, rangeEnd);
    let matchedSpans: ReplacementSpan[] = exactPositions.map((pos) => ({
      start: pos,
      length: normalizedOld.length,
      newText: normalizedNew,
      fuzzyUsed: false,
    }));

    // 2. If zero exact matches, try safe fuzzy match (line-aligned trailing whitespace / smart punctuation only)
    if (matchedSpans.length === 0) {
      const fuzzyHits = applySafeFuzzyLocate(normalizedContent, normalizedOld, rangeStart, rangeEnd);
      if (fuzzyHits.length > 0) {
        matchedSpans = fuzzyHits.map((h) => ({
          start: h.start,
          length: h.length,
          newText: normalizedNew,
          fuzzyUsed: true,
        }));
      }
    }

    // 3. Self-healing error if still not found
    if (matchedSpans.length === 0) {
      let hint = "";
      if (looksLikeCopiedLineNumbers(normalizedOld)) {
        hint += "\nHint: oldText appears to include 'N| ' line-number prefixes from read output. Strip the prefixes and match raw file text.";
      }
      hint += buildClosestSnippet(normalizedContent, normalizedOld);
      throw new Error(`Could not find oldText in ${group.path} (edit[${idx}]).${hint}`);
    }

    // 4. Handle multiple matches vs replaceAll
    if (item.replaceAll) {
      if (item.expectedReplacements !== undefined && matchedSpans.length !== item.expectedReplacements) {
        const hitLines = matchedSpans.map((m) => offsetToLine(lineStarts, m.start)).join(", ");
        throw new Error(
          `${group.path} edit[${idx}]: expected ${item.expectedReplacements} replacements, found ${matchedSpans.length} (lines: ${hitLines}).`
        );
      }
    } else if (matchedSpans.length > 1) {
      const hitLines = matchedSpans.map((m) => offsetToLine(lineStarts, m.start)).join(", ");
      throw new Error(
        `Found ${matchedSpans.length} occurrences of oldText in ${group.path} at lines [${hitLines}]. Pass startLine/endLine to disambiguate, add more context, or set replaceAll=true.`
      );
    }

    for (const span of matchedSpans) {
      if (span.fuzzyUsed) {
        const ln = offsetToLine(lineStarts, span.start);
        fuzzyNotices.push(`${group.path}:${ln} matched via safe trailing-whitespace/punctuation normalization`);
      }
      allSpans.push(span);
    }
  }

  // Sort spans and reject overlapping edits
  allSpans.sort((a, b) => a.start - b.start);
  for (let i = 1; i < allSpans.length; i++) {
    const prev = allSpans[i - 1];
    const curr = allSpans[i];
    if (curr.start < prev.start + prev.length) {
      throw new Error(`Overlapping edits detected in ${group.path}. Merge nearby edits into one.`);
    }
  }

  // Apply replacements via index slicing (avoids String.replace $&/$$ expansion bugs)
  let updatedNormalized = "";
  let cursor = 0;
  for (const s of allSpans) {
    updatedNormalized += normalizedContent.slice(cursor, s.start) + s.newText;
    cursor = s.start + s.length;
  }
  updatedNormalized += normalizedContent.slice(cursor);

  if (updatedNormalized === normalizedContent) {
    throw new Error(`No changes made to ${group.path}: replacement produced identical content.`);
  }

  const finalContent = bom + splicePreservingLineEndings(originalContent, allSpans);
  const { diff, firstChangedLine } = generateDiffString(normalizedContent, updatedNormalized);

  return {
    displayPath: group.path,
    absolutePath,
    bom,
    originalContent,
    normalizedOriginal: normalizedContent,
    normalizedUpdated: updatedNormalized,
    finalContent,
    diff,
    firstChangedLine,
    replacementCount: allSpans.length,
    fuzzyNotices,
  };
}

async function atomicWriteFile(filePath: string, content: string): Promise<void> {
  const tempPath = join(
    dirname(filePath),
    `.${basename(filePath)}.pi-edit-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`
  );
  try {
    await writeFile(tempPath, content, "utf-8");
    await rename(tempPath, filePath);
  } catch (err) {
    try {
      await unlink(tempPath);
    } catch {
      // Ignore cleanup errors
    }
    throw err;
  }
}

function normalizeEditInput(input: any): {
  groups: FileEditGroup[];
  isMultiFile: boolean;
  dryRun: boolean;
  bestEffort: boolean;
  verify?: string;
} {
  // Handle model quirks: edits passed as JSON string or single object
  const fixEdits = (edits: any): SingleEdit[] => {
    if (typeof edits === "string") {
      try {
        const parsed = JSON.parse(edits);
        return Array.isArray(parsed) ? parsed : [parsed];
      } catch {
        return [];
      }
    }
    if (edits && !Array.isArray(edits) && typeof edits === "object" && typeof edits.oldText === "string") {
      return [edits];
    }
    return Array.isArray(edits) ? edits : [];
  };

  if (Array.isArray(input.files) && input.files.length > 0) {
    return {
      groups: input.files.map((f: any) => ({
        path: f.path,
        edits: fixEdits(f.edits),
        expectedRev: f.expectedRev,
      })),
      isMultiFile: input.files.length > 1,
      dryRun: Boolean(input.dryRun),
      bestEffort: Boolean(input.bestEffort),
      verify: typeof input.verify === "string" && input.verify.trim() ? input.verify.trim() : undefined,
    };
  }

  if (typeof input.path === "string") {
    let edits = fixEdits(input.edits);
    if (edits.length === 0 && typeof input.oldText === "string" && typeof input.newText === "string") {
      edits = [{ oldText: input.oldText, newText: input.newText }];
    }
    return {
      groups: [{ path: input.path, edits, expectedRev: input.expectedRev }],
      isMultiFile: false,
      dryRun: Boolean(input.dryRun),
      bestEffort: false,
      verify: typeof input.verify === "string" && input.verify.trim() ? input.verify.trim() : undefined,
    };
  }

  throw new Error("Invalid edit arguments: provide either { path, edits } or { files: [{ path, edits }] }.");
}

function prepareEditItem(item: unknown): unknown {
  let out = aliasArgs(item, EDIT_ITEM_ALIASES);
  out = coerceNumericStringField(out, "startLine");
  out = coerceNumericStringField(out, "endLine");
  out = coerceNumericStringField(out, "expectedReplacements");
  return out;
}

function normalizeEditsArray(rawEdits: unknown): unknown {
  let edits = rawEdits;
  if (typeof edits === "string") {
    try {
      edits = JSON.parse(edits);
    } catch {
      return rawEdits;
    }
  }
  if (edits && !Array.isArray(edits) && typeof edits === "object") {
    const mapped = prepareEditItem(edits) as Record<string, unknown>;
    if (typeof mapped.oldText === "string" && typeof mapped.newText === "string") {
      return [mapped];
    }
  }
  if (Array.isArray(edits)) {
    return edits.map(prepareEditItem);
  }
  return edits;
}

export function prepareEditArguments(raw: unknown): any {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return raw;
  }
  let out = aliasArgs(raw, {
    ...PATH_ALIASES,
    ...EDIT_ITEM_ALIASES,
    dry_run: "dryRun",
    best_effort: "bestEffort",
    expected_rev: "expectedRev",
  }) as Record<string, unknown>;

  if (Array.isArray(out.files)) {
    out = {
      ...out,
      files: out.files.map((entry) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
        let group = aliasArgs(entry, {
          ...PATH_ALIASES,
          ...EDIT_ITEM_ALIASES,
          expected_rev: "expectedRev",
        }) as Record<string, unknown>;
        if (group.edits !== undefined) {
          group = { ...group, edits: normalizeEditsArray(group.edits) };
        }
        if (typeof group.oldText === "string" && typeof group.newText === "string") {
          const item: Record<string, unknown> = { oldText: group.oldText, newText: group.newText };
          if (group.startLine !== undefined) item.startLine = group.startLine;
          if (group.endLine !== undefined) item.endLine = group.endLine;
          if (group.replaceAll !== undefined) item.replaceAll = group.replaceAll;
          if (group.expectedReplacements !== undefined) item.expectedReplacements = group.expectedReplacements;
          const existing = Array.isArray(group.edits) ? [...group.edits] : [];
          existing.push(prepareEditItem(item));
          const {
            oldText: _oldText,
            newText: _newText,
            startLine: _startLine,
            endLine: _endLine,
            replaceAll: _replaceAll,
            expectedReplacements: _expectedReplacements,
            ...rest
          } = group;
          group = { ...rest, edits: existing };
        }
        return group;
      }),
    };
    return out;
  }

  if (out.edits !== undefined) {
    out = { ...out, edits: normalizeEditsArray(out.edits) };
  }

  if (typeof out.oldText === "string" && typeof out.newText === "string") {
    const item: Record<string, unknown> = { oldText: out.oldText, newText: out.newText };
    if (out.startLine !== undefined) item.startLine = out.startLine;
    if (out.endLine !== undefined) item.endLine = out.endLine;
    if (out.replaceAll !== undefined) item.replaceAll = out.replaceAll;
    if (out.expectedReplacements !== undefined) item.expectedReplacements = out.expectedReplacements;
    const existing = Array.isArray(out.edits) ? [...out.edits] : [];
    existing.push(prepareEditItem(item));
    const {
      oldText: _oldText,
      newText: _newText,
      startLine: _startLine,
      endLine: _endLine,
      replaceAll: _replaceAll,
      expectedReplacements: _expectedReplacements,
      ...rest
    } = out;
    out = { ...rest, edits: existing };
  }

  return out;
}

export function createEnhancedEditTool(ledger: ContentLedger): ToolDefinition<typeof editSchema> {
  return {
    name: "edit",
    label: "edit",
    description:
      "Make precise, atomic file edits for one file ({ path, edits }) or multiple files ({ files: [...] }). Supports startLine/endLine disambiguation, replaceAll + expectedReplacements, SHA-256 external-change protection, dryRun preview, self-healing error snippets, and optional post-edit verify command. Returns a compact diff with line numbers.",
    promptSnippet: "Make precise atomic edits (single or multi-file, line-range disambiguation, replaceAll, dryRun, conflict checks)",
    promptGuidelines: [
      "Use edit for targeted changes. For edits spanning multiple files, pass files:[...] to execute them atomically in one call.",
      "Never include 'N| ' line-number prefixes from read output inside oldText. If text repeats in a file, pass startLine/endLine or replaceAll=true. A successful edit already verifies the write and returns changed lines; do not re-read solely to verify.",
    ],
    parameters: editSchema,
    prepareArguments: prepareEditArguments,

    async execute(_toolCallId, rawInput, signal, _onUpdate, ctx) {
      const cwd = ctx.cwd;
      const { groups, isMultiFile, dryRun, bestEffort, verify } = normalizeEditInput(rawInput);

      // Phase 1: Validate & prepare ALL files in memory before touching disk
      const plans: PreparedFilePlan[] = [];
      const failures: { path: string; error: string }[] = [];

      // Prevent duplicate target paths in one multi-file call
      const seenAbs = new Set<string>();
      for (const g of groups) {
        const abs = resolve(cwd, g.path);
        if (seenAbs.has(abs)) {
          throw new Error(`Duplicate file path in files[]: ${g.path}. Combine all edits for the same file into one entry.`);
        }
        seenAbs.add(abs);
      }

      for (const group of groups) {
        if (signal?.aborted) throw new Error("Operation aborted");
        try {
          const plan = await prepareFileEditPlan(group, cwd, ledger);
          plans.push(plan);
        } catch (err: any) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!bestEffort) {
            const atomicNote = groups.length > 1 ? "\n[Atomic edit aborted: 0 files were modified on disk.]" : "";
            throw new Error(msg + atomicNote);
          }
          failures.push({ path: group.path, error: msg });
        }
      }

      if (plans.length === 0) {
        const summary = failures.map((f) => `- ${f.path}: ${f.error}`).join("\n");
        throw new Error(`All edits failed:\n${summary}`);
      }

      const combinedDiff = plans
        .map((p) => (plans.length > 1 ? `=== ${p.displayPath} ===\n${p.diff}` : p.diff))
        .join("\n\n");

      // Dry-run mode: return preview without writing
      if (dryRun) {
        const previewText =
          `[DRY RUN — 0 files modified] ${plans.length} file(s) validated:\n` +
          plans.map((p) => `- ${p.displayPath} (${p.replacementCount} replacement(s))`).join("\n") +
          (failures.length > 0 ? `\nFailed:\n${failures.map((f) => `- ${f.path}: ${f.error}`).join("\n")}` : "") +
          `\n\n${combinedDiff}`;
        return {
          content: [{ type: "text", text: previewText }],
          details: { diff: combinedDiff, firstChangedLine: plans[0]?.firstChangedLine },
        };
      }

      // Phase 2: Commit all validated plans atomically via temp file + rename under per-file mutation queues
      const committed: { path: string; replacements: number; rev: string; firstChangedLine?: number }[] = [];
      const fuzzyNotices: string[] = [];

      for (const plan of plans) {
        await withFileMutationQueue(plan.absolutePath, async () => {
          if (signal?.aborted) throw new Error("Operation aborted");
          await atomicWriteFile(plan.absolutePath, plan.finalContent);
          const entry = ledger.record(plan.absolutePath, plan.finalContent);
          committed.push({
            path: plan.displayPath,
            replacements: plan.replacementCount,
            rev: entry.rev,
            firstChangedLine: plan.firstChangedLine,
          });
          fuzzyNotices.push(...plan.fuzzyNotices);
        });
      }

      const lines: string[] = [];
      if (!isMultiFile && committed.length === 1) {
        const c = committed[0];
        const loc = c.firstChangedLine ? ` around L${c.firstChangedLine}` : "";
        lines.push(`Successfully replaced ${c.replacements} block(s) in ${c.path}${loc} (rev:${c.rev}).`);
      } else {
        lines.push(`Atomically updated ${committed.length} file(s):`);
        for (const c of committed) {
          const loc = c.firstChangedLine ? ` around L${c.firstChangedLine}` : "";
          lines.push(`- ${c.path}: ${c.replacements} replacement(s)${loc} (rev:${c.rev})`);
        }
      }

      if (fuzzyNotices.length > 0) {
        lines.push(`Note (safe fuzzy match used): ${fuzzyNotices.join("; ")}`);
      }

      if (failures.length > 0) {
        lines.push("Skipped failed files (bestEffort=true):");
        for (const f of failures) {
          lines.push(`- ${f.path}: ${f.error}`);
        }
      }

      if (combinedDiff) {
        const diffSnippet =
          combinedDiff.length > EDIT_DIFF_MAX_CHARS
            ? `${combinedDiff.slice(0, EDIT_DIFF_MAX_CHARS)}\n[... diff truncated at ${EDIT_DIFF_MAX_CHARS} chars; use read to inspect the rest]`
            : combinedDiff;
        lines.push("Changed lines (- old, + new):", diffSnippet);
      }

      // Optional short verify command (defaults CI=1 & strips ANSI/progress noise)
      if (verify) {
        const verifyEnv: NodeJS.ProcessEnv = {
          ...process.env,
          CI: process.env.CI ?? "1",
          NO_COLOR: process.env.NO_COLOR ?? "1",
          FORCE_COLOR: "0",
        };
        try {
          const { stdout, stderr } = await execAsync(verify, {
            cwd,
            env: verifyEnv,
            timeout: 15000,
            maxBuffer: 512 * 1024,
          });
          const cleaned = cleanVerifyOutput(stdout || stderr || "");
          const brief = (cleaned || "OK").split("\n").slice(-5).join("\n");
          lines.push(`\n[verify passed: ${verify}]\n${brief}`);
        } catch (err: any) {
          const cleaned = cleanVerifyOutput((err?.stdout || "") + "\n" + (err?.stderr || ""));
          const tail = (cleaned || err?.message || "Command failed").split("\n").slice(-12).join("\n");
          const status = err?.killed
            ? "TIMED OUT after 15s"
            : `FAILED (exit ${err?.code ?? 1})`;
          lines.push(`\n[verify ${status}: ${verify}]\n${tail}`);
        }
      }

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: { diff: combinedDiff, firstChangedLine: plans[0]?.firstChangedLine },
      };
    },
  };
}
