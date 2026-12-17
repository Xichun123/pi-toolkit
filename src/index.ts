import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  BackgroundTaskManager,
  clearReloadedManager,
  formatDuration,
  parkManagerForReload,
  takeReloadedManager,
  type BgWakePayload,
} from "./bg-manager.js";
import { getBinaryVersion, resolveBinaries } from "./binaries.js";
import { ContentLedger } from "./ledger.js";
import { buildWorkspaceSnapshot } from "./snapshot.js";
import { createEnhancedBashTool, ForegroundBashTracker } from "./tools/bash.js";
import {
  createBackgroundTaskTool,
  registerBgWakeMessageRenderer,
} from "./tools/bg-task.js";
import { createEnhancedEditTool } from "./tools/edit.js";
import { createOutlineTool } from "./tools/outline.js";
import { createEnhancedReadTool } from "./tools/read.js";
import { createRankedSearchTool } from "./tools/search.js";
import { createEnhancedWriteTool } from "./tools/write.js";

function resolveSessionKey(ctx: ExtensionContext | undefined): string {
  try {
    const file = ctx?.sessionManager?.getSessionFile?.();
    if (file) return file;
    const id = ctx?.sessionManager?.getSessionId?.();
    if (id) return id;
  } catch {
    // Ignore partial test contexts.
  }
  return "default";
}

function formatBgListLines(manager: BackgroundTaskManager): string[] {
  const tasks = manager.listTasks();
  return tasks.map((t) => {
    const extra =
      t.kind === "watch"
        ? `checks=#${t.checkCount ?? 0}`
        : t.exitCode !== undefined && t.exitCode !== null
          ? `exit=${t.exitCode}`
          : "";
    const tail = t.lastLine ? ` — ${t.lastLine.slice(0, 80)}` : "";
    return `${t.id} [${t.kind}:${t.status} ${formatDuration(t.elapsedMs)}${extra ? ` ${extra}` : ""}] ${t.label}${tail}`;
  });
}

export default function piToolkitExtension(pi: ExtensionAPI) {
  const ledger = new ContentLedger();
  const fgBashTracker = new ForegroundBashTracker();
  let snapshotInjectedForSession = false;

  const sendWakeup = (payload: BgWakePayload) => {
    if (payload.triggerTurn) {
      pi.sendMessage(
        {
          customType: payload.customType,
          content: payload.content,
          display: payload.display,
          details: payload.details,
        },
        {
          triggerTurn: true,
          deliverAs: payload.deliverAs,
        }
      );
    } else {
      pi.sendMessage(
        {
          customType: payload.customType,
          content: payload.content,
          display: payload.display,
          details: payload.details,
        },
        {
          triggerTurn: false,
        }
      );
    }
  };

  let bgManager = new BackgroundTaskManager({ sendWakeup });
  const getBgManager = () => bgManager;

  // Register tools in deterministic static order to preserve Prompt Cache prefix stability.
  // Overrides built-in: read, bash (seamless auto-backgrounding), edit, write (codemode stays native).
  // Adds: search (Route-2 ranked ripgrep/fd), outline (cross-format structure extractor),
  // bg_task (background runner, file tailer & conditional wakeup monitor).
  pi.registerTool(createEnhancedReadTool(ledger));
  pi.registerTool(createEnhancedBashTool(getBgManager, fgBashTracker));
  pi.registerTool(createEnhancedEditTool(ledger));
  pi.registerTool(createEnhancedWriteTool(ledger));
  pi.registerTool(createRankedSearchTool());
  pi.registerTool(createOutlineTool());
  pi.registerTool(createBackgroundTaskTool(getBgManager));
  registerBgWakeMessageRenderer(pi);

  // Reset per-session state when starting or switching sessions
  const resetSessionState = () => {
    ledger.clear();
    snapshotInjectedForSession = false;
  };

  pi.on("session_start", async (event, ctx) => {
    const key = resolveSessionKey(ctx);
    const reason = (event as { reason?: string } | undefined)?.reason;
    if (reason === "reload") {
      const restored = takeReloadedManager(key);
      if (restored) {
        restored.resumeAfterReload({ sendWakeup, ctx });
        bgManager = restored;
        resetSessionState();
        return;
      }
    }
    clearReloadedManager(key);
    await bgManager.reset();
    bgManager.setContext(ctx);
    resetSessionState();
  });

  pi.on("session_switch", async (_event, ctx) => {
    const key = resolveSessionKey(ctx);
    clearReloadedManager(key);
    await bgManager.reset();
    bgManager.setContext(ctx);
    resetSessionState();
  });

  pi.on("session_shutdown", async (event, ctx) => {
    const key = resolveSessionKey(ctx);
    const reason = (event as { reason?: string } | undefined)?.reason;
    if (reason === "reload") {
      // Preserve live background tasks across /reload and transfer ownership to the reloaded instance.
      parkManagerForReload(key, bgManager);
      resetSessionState();
      return;
    }
    clearReloadedManager(key);
    await bgManager.dispose();
    resetSessionState();
  });

  // Inject compact <=1.5KB workspace snapshot ONCE on the first user turn of a non-empty folder.
  // Uses a hidden message instead of mutating the static system prompt to keep Prompt Cache intact.
  pi.on("before_agent_start", async (event, ctx) => {
    bgManager.setContext(ctx);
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

  // Shortcut: Ctrl+Alt+B immediately backgrounds an active foreground bash call,
  // or shows the background task roster if no foreground bash is running.
  pi.registerShortcut("ctrl+alt+b", {
    description: "Background active bash command or show background tasks",
    handler: async (ctx) => {
      bgManager.setContext(ctx);
      if (fgBashTracker.hasActive()) {
        const promoted = fgBashTracker.backgroundLatest("Ctrl+Alt+B");
        if (promoted) {
          ctx.ui.notify(
            `Moved running command to background as ${promoted.id} (${promoted.label}).`,
            "info"
          );
          return;
        }
      }
      const lines = formatBgListLines(bgManager);
      ctx.ui.notify(
        lines.length > 0 ? lines.join("\n") : "No background tasks in this session.",
        "info"
      );
    },
  });

  // Background task inspection & control command: /bg [list|logs <id> [N]|stop <id|all>|clear]
  pi.registerCommand("bg", {
    description:
      "Inspect or control background tasks: /bg [list | logs <id> [N] | stop <id|all> | clear]",
    handler: async (rawArgs, ctx) => {
      bgManager.setContext(ctx);
      const parts = rawArgs.trim().split(/\s+/).filter(Boolean);
      const sub = (parts[0] ?? "list").toLowerCase();

      if (sub === "list" || sub === "ls") {
        const lines = formatBgListLines(bgManager);
        ctx.ui.notify(
          lines.length > 0 ? lines.join("\n") : "No background tasks in this session.",
          "info"
        );
        return;
      }

      if (sub === "logs" || sub === "log") {
        const id = parts[1];
        if (!id) {
          ctx.ui.notify("Usage: /bg logs <id> [tailLines]", "warning");
          return;
        }
        const tail = parts[2] ? Number.parseInt(parts[2], 10) : 30;
        try {
          const res = await bgManager.readLogs(id, Number.isFinite(tail) ? tail : 30);
          const body = res.lines.length > 0 ? res.lines.join("\n") : "(no output yet)";
          ctx.ui.notify(
            `[${res.task.id} | ${res.task.status} | ${res.lines.length}/${res.totalLines} lines]\n${body}`,
            "info"
          );
        } catch (err) {
          ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
        }
        return;
      }

      if (sub === "stop" || sub === "kill") {
        const target = parts[1];
        if (!target) {
          ctx.ui.notify("Usage: /bg stop <id|all>", "warning");
          return;
        }
        if (target === "all") {
          const count = await bgManager.stopAll();
          ctx.ui.notify(`Stopped ${count} running background task(s).`, "info");
          return;
        }
        try {
          const stopped = await bgManager.stopTask(target);
          ctx.ui.notify(`Stopped ${stopped.id} (${stopped.label}).`, "info");
        } catch (err) {
          ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
        }
        return;
      }

      if (sub === "clear") {
        const removed = bgManager.clearFinished();
        ctx.ui.notify(`Cleared ${removed} finished background task(s).`, "info");
        return;
      }

      ctx.ui.notify("Usage: /bg [list | logs <id> [N] | stop <id|all> | clear]", "warning");
    },
  });

  // Inspection command: /toolkit
  pi.registerCommand("toolkit", {
    description:
      "Show pi-toolkit status, active tools, and resolved rg/fd/pdftotext binaries",
    handler: async (_args, ctx) => {
      const bins = resolveBinaries(true);
      const [rgVer, fdVer] = await Promise.all([
        getBinaryVersion(bins.rg),
        getBinaryVersion(bins.fd),
      ]);
      const active = pi.getActiveTools();
      const tasks = bgManager.listTasks();
      const running = tasks.filter((t) => t.status === "running").length;
      const lines = [
        "pi-toolkit active",
        `Tools: ${active.join(", ")}`,
        `rg: ${bins.rg ?? "not found"}${rgVer ? ` (${rgVer})` : ""}`,
        `fd: ${bins.fd ?? "not found"}${fdVer ? ` (${fdVer})` : ""}`,
        `pdftotext: ${bins.pdftotext ?? "not found"}`,
        `Ledger tracked files: ${ledger.size()}`,
        `Background tasks: ${running} running / ${tasks.length} total`,
      ];
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}
