import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getBinaryVersion, resolveBinaries } from "./binaries.js";
import { ContentLedger } from "./ledger.js";
import { buildWorkspaceSnapshot } from "./snapshot.js";
import { createEnhancedEditTool } from "./tools/edit.js";
import { createOutlineTool } from "./tools/outline.js";
import { createEnhancedReadTool } from "./tools/read.js";
import { createRankedSearchTool } from "./tools/search.js";
import { createEnhancedWriteTool } from "./tools/write.js";

export default function piToolkitExtension(pi: ExtensionAPI) {
  const ledger = new ContentLedger();
  let snapshotInjectedForSession = false;

  // Register tools in deterministic static order to preserve Prompt Cache prefix stability.
  // Overrides built-in: read, edit, write (bash stays native; codemode stays native).
  // Adds: search (Route-2 ranked ripgrep/fd), outline (cross-format structure extractor).
  pi.registerTool(createEnhancedReadTool(ledger));
  pi.registerTool(createEnhancedEditTool(ledger));
  pi.registerTool(createEnhancedWriteTool(ledger));
  pi.registerTool(createRankedSearchTool());
  pi.registerTool(createOutlineTool());

  // Reset per-session state when starting or switching sessions
  const resetSessionState = () => {
    ledger.clear();
    snapshotInjectedForSession = false;
  };

  pi.on("session_start", async () => {
    resetSessionState();
  });

  pi.on("session_switch", async () => {
    resetSessionState();
  });

  // Inject compact <=1.5KB workspace snapshot ONCE on the first user turn of a non-empty folder.
  // Uses a hidden message instead of mutating the static system prompt to keep Prompt Cache intact.
  pi.on("before_agent_start", async (event, ctx) => {
    if (snapshotInjectedForSession || event.messageType !== "user") {
      return;
    }
    snapshotInjectedForSession = true;

    const snapshot = await buildWorkspaceSnapshot(ctx.cwd, {
      maxBytes: 1500,
      timeoutMs: 250,
    });
    if (!snapshot) return;

    return {
      message: {
        customType: "pi-toolkit-snapshot",
        content: `<workspace_snapshot>\n${snapshot}\n</workspace_snapshot>`,
        display: false,
      },
    };
  });

  // Inspection command: /toolkit
  pi.registerCommand("toolkit", {
    description: "Show pi-toolkit status, active tools, and resolved rg/fd/pdftotext binaries",
    handler: async (_args, ctx) => {
      const bins = resolveBinaries(true);
      const [rgVer, fdVer] = await Promise.all([
        getBinaryVersion(bins.rg),
        getBinaryVersion(bins.fd),
      ]);
      const active = pi.getActiveTools();
      const lines = [
        "pi-toolkit active",
        `Tools: ${active.join(", ")}`,
        `rg: ${bins.rg ?? "not found"}${rgVer ? ` (${rgVer})` : ""}`,
        `fd: ${bins.fd ?? "not found"}${fdVer ? ` (${fdVer})` : ""}`,
        `pdftotext: ${bins.pdftotext ?? "not found"}`,
        `Ledger tracked files: ${ledger.size()}`,
      ];
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}
