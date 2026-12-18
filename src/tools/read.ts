import { execFile } from "node:child_process";
import { open, readdir, readFile, stat } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { promisify } from "node:util";
import {
  createReadToolDefinition,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  detectSupportedImageMimeTypeFromFile,
  formatSize,
  truncateHead,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { aliasArgs, coerceNumericStringField, PATH_ALIASES } from "../arg-aliases.js";
import { resolveBinaries } from "../binaries.js";
import { ContentLedger, normalizeLF, stripBom } from "../ledger.js";

const execFileAsync = promisify(execFile);

const readSchema = Type.Object({
  path: Type.String({ description: "Path to a file or directory (relative or absolute)" }),
  offset: Type.Optional(Type.Number({ description: "1-indexed start line for text files" })),
  limit: Type.Optional(Type.Number({ description: "Maximum number of lines to read" })),
  tailLines: Type.Optional(Type.Number({ description: "Read the last N lines of a text/log file" })),
  pages: Type.Optional(Type.String({ description: "Page range for PDF files, e.g. '1-5' or '3' (default '1-5')" })),
  lineNumbers: Type.Optional(Type.Boolean({ description: "Include compact 'N| ' line numbers in text output (default true)" })),
});

const readOutputSchema = Type.Union([
  Type.String(),
  Type.Object({
    type: Type.Literal("image"),
    data: Type.String(),
    mimeType: Type.String(),
    note: Type.String(),
  }),
]);

async function isLikelyBinary(filePath: string): Promise<boolean> {
  const handle = await open(filePath, "r");
  try {
    const buf = Buffer.alloc(8192);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    if (bytesRead === 0) return false;
    let suspicious = 0;
    for (let i = 0; i < bytesRead; i++) {
      const b = buf[i];
      if (b === 0) return true;
      if (b < 7 || (b > 14 && b < 32)) suspicious++;
    }
    return suspicious / bytesRead > 0.15;
  } finally {
    await handle.close();
  }
}

function parsePageRange(pages: string | undefined, totalPages?: number): { first: number; last: number } {
  const maxDefault = totalPages ? Math.min(5, totalPages) : 5;
  if (!pages || !pages.trim()) {
    return { first: 1, last: maxDefault };
  }
  const m = pages.trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/);
  if (!m) {
    return { first: 1, last: maxDefault };
  }
  const first = Math.max(1, Number.parseInt(m[1], 10));
  const rawLast = m[2] ? Number.parseInt(m[2], 10) : first;
  const last = Math.max(first, totalPages ? Math.min(rawLast, totalPages) : rawLast);
  return { first, last };
}

async function readPdfText(
  absolutePath: string,
  displayPath: string,
  pages?: string
): Promise<{ text: string; rawText: string }> {
  const bins = resolveBinaries();
  if (!bins.pdftotext) {
    throw new Error(`Cannot read PDF "${displayPath}": pdftotext is not installed on this machine.`);
  }

  let totalPages: number | undefined;
  if (bins.pdfinfo) {
    try {
      const { stdout } = await execFileAsync(bins.pdfinfo, [absolutePath], { timeout: 5000, maxBuffer: 128 * 1024 });
      const m = stdout.match(/^Pages:\s+(\d+)/m);
      if (m) totalPages = Number.parseInt(m[1], 10);
    } catch {
      // Optional metadata
    }
  }

  const { first, last } = parsePageRange(pages, totalPages);
  const { stdout } = await execFileAsync(
    bins.pdftotext,
    ["-f", String(first), "-l", String(last), "-layout", absolutePath, "-"],
    { timeout: 15000, maxBuffer: 4 * 1024 * 1024 }
  );

  const normalized = normalizeLF(stdout).trimEnd();
  const trunc = truncateHead(normalized, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
  const pageHeader = totalPages
    ? `[${displayPath} | PDF pages ${first}-${last} of ${totalPages}]`
    : `[${displayPath} | PDF pages ${first}-${last}]`;

  let body = trunc.content || "(No extractable text on selected pages)";
  if (trunc.truncated) {
    body += `\n\n[Output truncated at ${formatSize(DEFAULT_MAX_BYTES)}. Request a narrower pages range.]`;
  } else if (totalPages && last < totalPages) {
    body += `\n\n[PDF has ${totalPages} pages total. Use pages="${last + 1}-${Math.min(last + 5, totalPages)}" to continue.]`;
  }

  return {
    text: `${pageHeader}\n${body}`,
    rawText: trunc.content,
  };
}

async function readDirectory(absolutePath: string, displayPath: string, limit?: number): Promise<{ text: string; rawText: string }> {
  const dirents = await readdir(absolutePath, { withFileTypes: true });
  const sorted = dirents.sort((a, b) => {
    if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  const cap = Math.min(Math.max(1, limit ?? 200), 500);
  const shown = sorted.slice(0, cap);
  const lines: string[] = [];

  for (const d of shown) {
    if (d.isDirectory()) {
      lines.push(`${d.name}/`);
    } else if (d.isSymbolicLink()) {
      lines.push(`${d.name}@`);
    } else {
      try {
        const s = await stat(resolve(absolutePath, d.name));
        lines.push(`${d.name} (${formatSize(s.size)})`);
      } catch {
        lines.push(d.name);
      }
    }
  }

  const body = lines.length > 0 ? lines.join("\n") : "(empty directory)";
  const moreNote = sorted.length > cap ? `\n\n[${sorted.length - cap} more entries omitted. Use limit or search(mode="files") to filter.]` : "";
  const header = `[${displayPath} | directory | ${sorted.length} entries]`;
  return {
    text: `${header}\n${body}${moreNote}`,
    rawText: body,
  };
}

export function prepareReadArguments(args: unknown): any {
  let out = aliasArgs(args, {
    ...PATH_ALIASES,
    start_line: "offset",
    startLine: "offset",
    line: "offset",
    lines: "limit",
    max_lines: "limit",
    maxLines: "limit",
    tail_lines: "tailLines",
    line_numbers: "lineNumbers",
  });
  out = coerceNumericStringField(out, "offset");
  out = coerceNumericStringField(out, "limit");
  out = coerceNumericStringField(out, "tailLines");
  return out;
}

export function createEnhancedReadTool(ledger: ContentLedger): ToolDefinition<typeof readSchema> {
  return {
    name: "read",
    label: "read",
    description:
      "Read a file or list a directory. Supports text files (with line numbers and content rev), directories, images (jpg/png/gif/webp/bmp), PDFs (via pages='1-5'), and log tails (tailLines). Use offset/limit for large files. In codemode scripts, resolves to raw text (without line numbers) or an image block.",
    promptSnippet: "Read files (text with line numbers/rev, images, PDFs, log tails) or list directories",
    promptGuidelines: [
      "Use read to examine files, list directories, read log tails (tailLines), or inspect PDFs instead of cat, sed, or ls.",
    ],
    parameters: readSchema,
    outputSchema: readOutputSchema,
    prepareArguments: prepareReadArguments,

    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const cwd = ctx.cwd;
      const absolutePath = resolve(cwd, params.path);
      const info = await stat(absolutePath);

      // 1. Directory listing
      if (info.isDirectory()) {
        const { text, rawText } = await readDirectory(absolutePath, params.path, params.limit);
        return {
          content: [{ type: "text", text }],
          details: undefined,
          structuredContent: rawText,
        };
      }

      // 2. Image files -> delegate to Pi's native read tool for exact resizing & model checks,
      //    while tagging the text block with the file path so multi-image reads stay unambiguous.
      const imageMime = await detectSupportedImageMimeTypeFromFile(absolutePath);
      if (imageMime) {
        const nativeRead = createReadToolDefinition(cwd);
        const res = await nativeRead.execute(toolCallId, { path: params.path }, signal, onUpdate, ctx);
        const content = res.content.map((block: any) =>
          block.type === "text" && typeof block.text === "string" && block.text.startsWith("Read image file [")
            ? { ...block, text: block.text.replace(/^Read image file \[/, `Image ${params.path} [`) }
            : block
        );
        let structuredContent = res.structuredContent;
        if (
          structuredContent &&
          typeof structuredContent === "object" &&
          (structuredContent as any).type === "image" &&
          typeof (structuredContent as any).note === "string" &&
          (structuredContent as any).note.startsWith("Read image file [")
        ) {
          structuredContent = {
            ...(structuredContent as any),
            note: (structuredContent as any).note.replace(/^Read image file \[/, `Image ${params.path} [`),
          };
        }
        return { ...res, content, structuredContent };
      }

      // 3. PDF files
      if (extname(absolutePath).toLowerCase() === ".pdf") {
        const { text, rawText } = await readPdfText(absolutePath, params.path, params.pages);
        return {
          content: [{ type: "text", text }],
          details: undefined,
          structuredContent: rawText,
        };
      }

      // 4. Binary file guard
      if (await isLikelyBinary(absolutePath)) {
        const msg = `[${params.path} | binary file | ${formatSize(info.size)}] Binary content omitted to avoid garbled output.`;
        return {
          content: [{ type: "text", text: msg }],
          details: undefined,
          structuredContent: msg,
        };
      }

      // 5. Text file with SHA-256 fingerprint ledger
      const rawBuffer = await readFile(absolutePath);
      const rawText = rawBuffer.toString("utf-8");
      const entry = ledger.record(absolutePath, rawText);

      const { content: noBom } = stripBom(rawText);
      const normalized = normalizeLF(noBom);
      const allLines = normalized.length === 0 ? [] : normalized.split("\n");
      const totalLines = allLines.length;

      if (totalLines === 0) {
        const header = `[${params.path} | empty file | rev:${entry.rev}]`;
        return {
          content: [{ type: "text", text: header }],
          details: undefined,
          structuredContent: "",
        };
      }

      let startIdx = 0;
      let endIdx = totalLines;

      if (params.tailLines !== undefined && params.tailLines > 0) {
        const tailCount = Math.floor(params.tailLines);
        startIdx = Math.max(0, totalLines - tailCount);
        endIdx = totalLines;
      } else {
        startIdx = params.offset ? Math.max(0, Math.floor(params.offset) - 1) : 0;
        if (startIdx >= totalLines) {
          throw new Error(`Offset ${params.offset} is beyond end of file (${totalLines} lines total).`);
        }
        if (params.limit !== undefined && params.limit > 0) {
          endIdx = Math.min(totalLines, startIdx + Math.floor(params.limit));
        }
      }

      const selectedLines = allLines.slice(startIdx, endIdx);
      const rawSelected = selectedLines.join("\n");
      const includeLineNumbers = params.lineNumbers !== false;
      const startDisplay = startIdx + 1;

      const formattedLines = includeLineNumbers
        ? selectedLines.map((line, i) => `${startDisplay + i}| ${line}`)
        : selectedLines;

      const trunc = truncateHead(formattedLines.join("\n"), {
        maxLines: DEFAULT_MAX_LINES,
        maxBytes: DEFAULT_MAX_BYTES,
      });

      const shownCount = trunc.outputLines;
      const endDisplay = shownCount > 0 ? startDisplay + shownCount - 1 : startDisplay;
      const header = `[${params.path} | lines ${startDisplay}-${endDisplay} of ${totalLines} | rev:${entry.rev}]`;

      let outputText: string;
      let details: Record<string, unknown> | undefined;

      if (trunc.firstLineExceedsLimit) {
        outputText = `${header}\n[Line ${startDisplay} exceeds ${formatSize(DEFAULT_MAX_BYTES)} limit. Inspect with bash or codemode.]`;
        details = { truncation: trunc };
      } else if (trunc.truncated) {
        const nextOffset = endDisplay + 1;
        outputText = `${header}\n${trunc.content}\n\n[Showing lines ${startDisplay}-${endDisplay} of ${totalLines}. Use offset=${nextOffset} to continue.]`;
        details = { truncation: trunc };
      } else if (endDisplay < totalLines) {
        const remaining = totalLines - endDisplay;
        outputText = `${header}\n${trunc.content}\n\n[${remaining} more lines in file. Use offset=${endDisplay + 1} to continue.]`;
      } else {
        outputText = `${header}\n${trunc.content}`;
      }

      // Raw slice for codemode callers (keeps JSON.parse / string processing 100% compatible)
      const rawTrunc = truncateHead(rawSelected, {
        maxLines: DEFAULT_MAX_LINES,
        maxBytes: DEFAULT_MAX_BYTES,
      });

      return {
        content: [{ type: "text", text: outputText }],
        details,
        structuredContent: rawTrunc.content,
      };
    },
  };
}
