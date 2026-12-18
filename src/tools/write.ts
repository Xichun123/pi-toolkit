import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { withFileMutationQueue, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { aliasArgs, PATH_ALIASES } from "../arg-aliases.js";
import { ContentLedger } from "../ledger.js";

const writeSchema = Type.Object({
  path: Type.String({ description: "Path to the file to write (relative or absolute)" }),
  content: Type.String({ description: "Content to write to the file" }),
});

export function prepareWriteArguments(args: unknown): any {
  return aliasArgs(args, {
    ...PATH_ALIASES,
    contents: "content",
    text: "content",
    data: "content",
  });
}

export function createEnhancedWriteTool(ledger: ContentLedger): ToolDefinition<typeof writeSchema> {
  return {
    name: "write",
    label: "write",
    description:
      "Write content to a file. Creates the file if it does not exist, overwrites if it does, creates parent directories automatically, and refreshes the session content fingerprint.",
    promptSnippet: "Create or overwrite files (updates content fingerprint ledger)",
    promptGuidelines: ["Use write only for new files or complete rewrites; use edit for targeted changes."],
    parameters: writeSchema,
    prepareArguments: prepareWriteArguments,

    async execute(_toolCallId, { path, content }, signal, _onUpdate, ctx) {
      const absolutePath = resolve(ctx.cwd, path);
      const dir = dirname(absolutePath);

      return withFileMutationQueue(absolutePath, async () => {
        if (signal?.aborted) throw new Error("Operation aborted");
        await mkdir(dir, { recursive: true });
        if (signal?.aborted) throw new Error("Operation aborted");
        await writeFile(absolutePath, content, "utf-8");
        const entry = ledger.record(absolutePath, content);
        return {
          content: [{ type: "text", text: `Successfully wrote ${path} (${entry.lines} lines, rev:${entry.rev}).` }],
          details: undefined,
        };
      });
    },
  };
}
