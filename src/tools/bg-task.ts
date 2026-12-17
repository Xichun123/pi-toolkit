import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
  BackgroundTaskManager,
  formatDuration,
  type BackgroundTaskSnapshot,
  type BgWakeMessageDetails,
} from "../bg-manager.js";

const bgTaskSchema = Type.Object({
  action: StringEnum(["run", "watch", "tail", "status", "logs", "stop", "list"] as const, {
    description:
      "'run': launch a background command; 'watch': poll a lightweight check command periodically; 'tail': stream new lines from a local log file; 'status': inspect one task; 'logs': tail task output; 'stop': terminate a task (or id='all'); 'list': list all tasks.",
  }),
  command: Type.Optional(
    Type.String({
      description: "Shell command to execute (required for action='run' and action='watch').",
    })
  ),
  path: Type.Optional(
    Type.String({
      description: "File path to tail (required for action='tail').",
    })
  ),
  label: Type.Optional(
    Type.String({
      description: "Short human-readable task label shown in the TUI widget and wakeup banner.",
    })
  ),
  cwd: Type.Optional(
    Type.String({
      description: "Working directory for the command or relative path (defaults to current session cwd).",
    })
  ),
  id: Type.Optional(
    Type.String({
      description: "Task ID such as 'bg-1' (required for 'status', 'logs', 'stop'; 'stop' also accepts 'all').",
    })
  ),
  wakePattern: Type.Optional(
    Type.String({
      description:
        "ReDoS-vetted JavaScript regex tested against ANSI-stripped output lines to trigger an automatic wakeup.",
    })
  ),
  wakeOn: Type.Optional(
    StringEnum(["exit", "pattern", "lines", "exit_zero", "exit_nonzero", "change"] as const, {
      description:
        "Wakeup condition. For 'run': 'exit' (default), 'pattern', or 'lines' (batched stream). For 'watch': 'pattern' (default if wakePattern is set), 'exit_zero' (default otherwise), 'exit_nonzero', or 'change'.",
    })
  ),
  wakePrompt: Type.Optional(
    Type.String({
      description:
        "Next-step instruction embedded into the automatic wakeup message so you remember what to do when woken.",
    })
  ),
  streamMatches: Type.Optional(
    Type.Boolean({
      description:
        "For action='run': continuously deliver batched matching output lines (like Claude Code Monitor) instead of waking once on first match (default false).",
    })
  ),
  fromStart: Type.Optional(
    Type.Boolean({
      description: "For action='tail': read from byte 0 instead of current end-of-file (default false).",
    })
  ),
  debounceSec: Type.Optional(
    Type.Number({
      description:
        "Coalescing window in seconds for batched stream/tail matches to avoid notification storms (default 0.3, max 60).",
    })
  ),
  maxWakesPerMinute: Type.Optional(
    Type.Number({
      description:
        "Flood protection fuse: auto-stop task if wakeups exceed this rate per 60s (default 12, max 30).",
    })
  ),
  intervalSec: Type.Optional(
    Type.Number({
      description: "Polling interval in seconds for action='watch' (default 60, min 0.1).",
    })
  ),
  checkTimeoutSec: Type.Optional(
    Type.Number({
      description:
        "Per-check timeout in seconds for action='watch' so a hung check is killed cleanly instead of stalling (default 60).",
    })
  ),
  runImmediately: Type.Optional(
    Type.Boolean({
      description:
        "For action='watch': run Check #1 immediately asynchronously (default true) or wait intervalSec first.",
    })
  ),
  maxDurationSec: Type.Optional(
    Type.Number({
      description: "Optional safety timeout in seconds; stops the task and wakes you if exceeded.",
    })
  ),
  maxConsecutiveFailures: Type.Optional(
    Type.Number({
      description:
        "For action='watch': wake and stop after N consecutive failed/timed-out checks (default 3; 0 disables).",
    })
  ),
  stopOnWake: Type.Optional(
    Type.Boolean({
      description:
        "Whether to stop the task automatically once the wakeup condition matches (default: false for 'run'/'tail'; true for 'watch' except wakeOn='change').",
    })
  ),
  notify: Type.Optional(
    StringEnum(["turn", "context", "off"] as const, {
      description:
        "Notification level: 'turn' (default, triggers an LLM turn), 'context' (records in transcript without triggering a turn), or 'off' (silent, check manually).",
    })
  ),
  reuse: Type.Optional(
    StringEnum(["return_existing", "replace", "parallel"] as const, {
      description:
        "Deduplication policy when an identical active task is already running: 'return_existing' (default for watch/tail), 'replace', or 'parallel' (default for run).",
    })
  ),
  deliverAs: Type.Optional(
    StringEnum(["followUp", "steer"] as const, {
      description:
        "How to deliver a 'turn' wakeup if the agent is busy: 'followUp' (default, waits for current turn) or 'steer' (interrupts after current tool batch).",
    })
  ),
  tailLines: Type.Optional(
    Type.Number({
      description: "Number of trailing log lines to return for action='logs' or 'status' (default 50, max 500).",
    })
  ),
});

const taskSnapshotSchema = Type.Object({
  id: Type.String(),
  kind: StringEnum(["run", "watch", "tail"] as const),
  label: Type.String(),
  command: Type.String(),
  cwd: Type.String(),
  status: StringEnum(["running", "completed", "failed", "stopped", "timed_out"] as const),
  createdAt: Type.Number(),
  startedAt: Type.Number(),
  endedAt: Type.Optional(Type.Number()),
  elapsedMs: Type.Number(),
  pid: Type.Optional(Type.Number()),
  exitCode: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
  signal: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  logPath: Type.String(),
  watchPath: Type.Optional(Type.String()),
  lastLine: Type.String(),
  wakeOn: StringEnum(["exit", "pattern", "lines", "exit_zero", "exit_nonzero", "change"] as const),
  wakePattern: Type.Optional(Type.String()),
  wakePrompt: Type.Optional(Type.String()),
  deliverAs: StringEnum(["followUp", "steer"] as const),
  notify: StringEnum(["turn", "context", "off"] as const),
  stopOnWake: Type.Boolean(),
  streamMatches: Type.Optional(Type.Boolean()),
  debounceSec: Type.Optional(Type.Number()),
  maxWakesPerMinute: Type.Optional(Type.Number()),
  maxDurationSec: Type.Optional(Type.Number()),
  wakeCount: Type.Number(),
  lastWakeAt: Type.Optional(Type.Number()),
  lastWakeReason: Type.Optional(Type.String()),
  reused: Type.Optional(Type.Boolean()),
  intervalSec: Type.Optional(Type.Number()),
  checkTimeoutSec: Type.Optional(Type.Number()),
  runImmediately: Type.Optional(Type.Boolean()),
  maxConsecutiveFailures: Type.Optional(Type.Number()),
  checkCount: Type.Optional(Type.Number()),
  consecutiveFailures: Type.Optional(Type.Number()),
  lastCheckAt: Type.Optional(Type.Number()),
  lastCheckDurationMs: Type.Optional(Type.Number()),
  lastCheckExitCode: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
  nextCheckAt: Type.Optional(Type.Number()),
});

const bgTaskOutputSchema = Type.Object({
  action: StringEnum(["run", "watch", "tail", "status", "logs", "stop", "list"] as const),
  summary: Type.String(),
  task: Type.Optional(taskSnapshotSchema),
  tasks: Type.Optional(Type.Array(taskSnapshotSchema)),
  lines: Type.Optional(Type.Array(Type.String())),
  totalLines: Type.Optional(Type.Number()),
  truncated: Type.Optional(Type.Boolean()),
  stoppedCount: Type.Optional(Type.Number()),
});

function formatTaskSummaryLine(task: BackgroundTaskSnapshot): string {
  const elapsed = formatDuration(task.elapsedMs);
  const parts = [`${task.id}`, `[${task.kind}:${task.status}]`, elapsed];
  if (task.kind === "watch") {
    parts.push(`checks=#${task.checkCount ?? 0}`);
    if (task.status === "running" && task.nextCheckAt) {
      const rem = Math.max(0, task.nextCheckAt - Date.now());
      parts.push(`next=${formatDuration(rem)}`);
    }
  } else if (task.exitCode !== undefined && task.exitCode !== null) {
    parts.push(`exit=${task.exitCode}`);
  }
  const head = `${parts.join(" ")} — ${task.label}`;
  return task.lastLine ? `${head}\n    last: ${task.lastLine}` : head;
}

function formatTaskDetail(task: BackgroundTaskSnapshot): string {
  const lines: string[] = [
    `[${task.id} | ${task.kind} | ${task.status} | elapsed ${formatDuration(task.elapsedMs)}${task.reused ? " | REUSED" : ""}] ${task.label}`,
    `cwd: ${task.cwd}`,
    `${task.kind === "tail" ? "file" : "log"}: ${task.logPath}`,
    `wake: wakeOn=${task.wakeOn}${task.wakePattern ? ` pattern=/${task.wakePattern}/` : ""} notify=${task.notify} stopOnWake=${task.stopOnWake} deliverAs=${task.deliverAs} wakes=${task.wakeCount}`,
  ];
  if (task.pid !== undefined) {
    lines.push(`pid: ${task.pid}`);
  }
  if (task.exitCode !== undefined && task.exitCode !== null) {
    lines.push(`exitCode: ${task.exitCode}`);
  }
  if (task.signal) {
    lines.push(`signal: ${task.signal}`);
  }
  if (task.kind === "watch") {
    const nextStr =
      task.status === "running" && task.nextCheckAt
        ? `, next in ${formatDuration(Math.max(0, task.nextCheckAt - Date.now()))}`
        : "";
    lines.push(
      `watch: interval=${task.intervalSec}s, checkTimeout=${task.checkTimeoutSec}s, checks=${task.checkCount ?? 0}, consecutiveFailures=${task.consecutiveFailures ?? 0}/${task.maxConsecutiveFailures ?? 3}${nextStr}`
    );
  }
  if (task.maxDurationSec !== undefined) {
    lines.push(`maxDurationSec: ${task.maxDurationSec}s`);
  }
  if (task.lastWakeReason) {
    lines.push(`lastWakeReason: ${task.lastWakeReason}`);
  }
  if (task.wakePrompt) {
    lines.push(`wakePrompt: ${task.wakePrompt}`);
  }
  if (task.lastLine) {
    lines.push(`lastLine: ${task.lastLine}`);
  }
  return lines.join("\n");
}

export function createBackgroundTaskTool(
  getManager: () => BackgroundTaskManager
): ToolDefinition<typeof bgTaskSchema> {
  return {
    name: "bg_task",
    label: "bg_task",
    description:
      "Run long commands in the background, stream/tail local log files, or periodically watch external/remote jobs with automatic conditional wakeup. Survives /reload, coalesces burst events with flood protection, deduplicates identical watches, and releases the main conversation immediately.\n\nCodemode: `tools.bg_task(args)` resolves to `{ action, summary, task?, tasks?, lines?, totalLines?, truncated?, stoppedCount? }`.",
    promptSnippet:
      "Run background commands, tail log files, or poll remote/external jobs with automatic conditional wakeup",
    promptGuidelines: [
      "Use bg_task(action='run') (or bash with runInBackground=true) when a command may run >60s or stay alive (builds, training, dev servers); pass streamMatches=true to receive batched matching lines.",
      "Use bg_task(action='watch') instead of bash sleep/for polling loops when monitoring remote or external jobs, and bg_task(action='tail') to react to lines appended to a local log file.",
      "After starting a bg_task, briefly tell the user what is running or watched and yield the turn; the harness wakes you automatically when the condition matches.",
    ],
    parameters: bgTaskSchema,
    outputSchema: bgTaskOutputSchema,

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const manager = getManager();
      if (ctx) manager.setContext(ctx);
      const action = params.action;

      if (action === "run") {
        if (!params.command?.trim()) {
          throw new Error("bg_task(action='run') requires a non-empty 'command'.");
        }
        const task = manager.startRun({
          command: params.command,
          cwd: params.cwd ?? ctx.cwd,
          label: params.label,
          wakePattern: params.wakePattern,
          wakeOn: params.wakeOn,
          wakePrompt: params.wakePrompt,
          streamMatches: params.streamMatches,
          debounceSec: params.debounceSec,
          maxWakesPerMinute: params.maxWakesPerMinute,
          stopOnWake: params.stopOnWake,
          maxDurationSec: params.maxDurationSec,
          deliverAs: params.deliverAs,
          notify: params.notify,
          reuse: params.reuse,
        });
        const summary = task.reused
          ? `Reused existing background task ${task.id} (${task.label}).`
          : `Started background task ${task.id} (${task.label}).`;
        const text = `${summary}\n${formatTaskDetail(task)}\nThe conversation is now free; you will be notified automatically according to notify=${task.notify}.`;
        const structured = { action, summary, task };
        return {
          content: [{ type: "text", text }],
          structuredContent: structured,
          details: structured,
        };
      }

      if (action === "watch") {
        if (!params.command?.trim()) {
          throw new Error("bg_task(action='watch') requires a non-empty 'command'.");
        }
        const task = manager.startWatch({
          command: params.command,
          cwd: params.cwd ?? ctx.cwd,
          label: params.label,
          intervalSec: params.intervalSec,
          checkTimeoutSec: params.checkTimeoutSec,
          runImmediately: params.runImmediately,
          wakeOn: params.wakeOn,
          wakePattern: params.wakePattern,
          wakePrompt: params.wakePrompt,
          stopOnWake: params.stopOnWake,
          maxDurationSec: params.maxDurationSec,
          maxConsecutiveFailures: params.maxConsecutiveFailures,
          maxWakesPerMinute: params.maxWakesPerMinute,
          deliverAs: params.deliverAs,
          notify: params.notify,
          reuse: params.reuse,
        });
        const summary = task.reused
          ? `Reused existing watch ${task.id} (${task.label}, every ${task.intervalSec}s).`
          : `Started watch ${task.id} (${task.label}, every ${task.intervalSec}s, wakeOn=${task.wakeOn}).`;
        const text = `${summary}\n${formatTaskDetail(task)}\nThe conversation is now free; you will be woken automatically when the watch condition triggers.`;
        const structured = { action, summary, task };
        return {
          content: [{ type: "text", text }],
          structuredContent: structured,
          details: structured,
        };
      }

      if (action === "tail") {
        if (!params.path?.trim()) {
          throw new Error("bg_task(action='tail') requires a non-empty 'path'.");
        }
        const task = manager.startTail({
          path: params.path,
          cwd: params.cwd ?? ctx.cwd,
          label: params.label,
          wakePattern: params.wakePattern,
          wakePrompt: params.wakePrompt,
          fromStart: params.fromStart,
          debounceSec: params.debounceSec,
          maxWakesPerMinute: params.maxWakesPerMinute,
          stopOnWake: params.stopOnWake,
          maxDurationSec: params.maxDurationSec,
          deliverAs: params.deliverAs,
          notify: params.notify,
          reuse: params.reuse,
        });
        const summary = task.reused
          ? `Reused existing file tail ${task.id} (${task.label}).`
          : `Started file tail ${task.id} (${task.label}).`;
        const text = `${summary}\n${formatTaskDetail(task)}\nThe conversation is now free; matching appended lines will be delivered automatically.`;
        const structured = { action, summary, task };
        return {
          content: [{ type: "text", text }],
          structuredContent: structured,
          details: structured,
        };
      }

      if (action === "list") {
        const tasks = manager.listTasks();
        const running = tasks.filter((t) => t.status === "running").length;
        const summary =
          tasks.length === 0
            ? "No background tasks in this session."
            : `${tasks.length} background task(s) (${running} running).`;
        const text =
          tasks.length === 0
            ? summary
            : `${summary}\n${tasks.map(formatTaskSummaryLine).join("\n")}`;
        const structured = { action, summary, tasks };
        return {
          content: [{ type: "text", text }],
          structuredContent: structured,
          details: structured,
        };
      }

      if (action === "status") {
        if (!params.id?.trim()) {
          throw new Error("bg_task(action='status') requires 'id'.");
        }
        const task = manager.getTask(params.id.trim());
        if (!task) {
          throw new Error(
            `Unknown background task "${params.id}". Use bg_task(action='list') to see tasks.`
          );
        }
        const summary = `${task.id}: ${task.status} (${formatDuration(task.elapsedMs)})`;
        let text = formatTaskDetail(task);
        if (params.tailLines !== undefined) {
          const logRes = await manager.readLogs(task.id, params.tailLines);
          if (logRes.lines.length > 0) {
            text += `\n\n--- Recent log (${logRes.lines.length}/${logRes.totalLines} lines) ---\n${logRes.lines.join("\n")}`;
          }
          const structured = {
            action,
            summary,
            task: logRes.task,
            lines: logRes.lines,
            totalLines: logRes.totalLines,
            truncated: logRes.truncated,
          };
          return {
            content: [{ type: "text", text }],
            structuredContent: structured,
            details: structured,
          };
        }
        const structured = { action, summary, task };
        return {
          content: [{ type: "text", text }],
          structuredContent: structured,
          details: structured,
        };
      }

      if (action === "logs") {
        if (!params.id?.trim()) {
          throw new Error("bg_task(action='logs') requires 'id'.");
        }
        const logRes = await manager.readLogs(params.id.trim(), params.tailLines ?? 50);
        const summary = `${logRes.task.id}: ${logRes.lines.length} of ${logRes.totalLines} log line(s)`;
        const body =
          logRes.lines.length > 0 ? logRes.lines.join("\n") : "(no log output yet)";
        const header = `[${logRes.task.id} | ${logRes.task.status} | showing last ${logRes.lines.length} of ${logRes.totalLines} lines${logRes.truncated ? " (truncated)" : ""} | ${logRes.task.logPath}]`;
        const structured = {
          action,
          summary,
          task: logRes.task,
          lines: logRes.lines,
          totalLines: logRes.totalLines,
          truncated: logRes.truncated,
        };
        return {
          content: [{ type: "text", text: `${header}\n${body}` }],
          structuredContent: structured,
          details: structured,
        };
      }

      if (action === "stop") {
        if (!params.id?.trim()) {
          throw new Error("bg_task(action='stop') requires 'id' (or 'all').");
        }
        const targetId = params.id.trim();
        if (targetId === "all") {
          const stoppedCount = await manager.stopAll();
          const summary = `Stopped ${stoppedCount} running background task(s).`;
          const tasks = manager.listTasks();
          const structured = { action, summary, stoppedCount, tasks };
          return {
            content: [{ type: "text", text: summary }],
            structuredContent: structured,
            details: structured,
          };
        }
        const task = await manager.stopTask(targetId);
        const summary = `Stopped ${task.id} (${task.label}, status=${task.status}).`;
        const structured = { action, summary, task, stoppedCount: 1 };
        return {
          content: [{ type: "text", text: `${summary}\n${formatTaskDetail(task)}` }],
          structuredContent: structured,
          details: structured,
        };
      }

      throw new Error(`Unsupported bg_task action: ${String(action)}`);
    },

    renderCall(args, theme, context) {
      const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
      const action = args.action ?? "?";
      let line = theme.fg("toolTitle", theme.bold("bg_task ")) + theme.fg("accent", action);
      if (args.id) {
        line += " " + theme.fg("muted", args.id);
      }
      if (args.label) {
        line += " " + theme.fg("dim", `"${args.label}"`);
      } else if (args.path) {
        line += " " + theme.fg("dim", args.path);
      } else if (args.command) {
        const preview = args.command.replace(/\s+/g, " ").trim().slice(0, 64);
        line += " " + theme.fg("dim", preview + (args.command.length > 64 ? "…" : ""));
      }
      if (action === "watch" && args.intervalSec !== undefined) {
        line += " " + theme.fg("muted", `every ${args.intervalSec}s`);
      }
      if (args.wakePattern) {
        line += " " + theme.fg("muted", `/${args.wakePattern}/`);
      }
      text.setText(line);
      return text;
    },

    renderResult(result, { expanded, isPartial }, theme, context) {
      if (isPartial) {
        return new Text(theme.fg("warning", "Updating background task…"), 0, 0);
      }
      const details = result.details as
        | {
            action?: string;
            summary?: string;
            task?: BackgroundTaskSnapshot;
            tasks?: BackgroundTaskSnapshot[];
            lines?: string[];
          }
        | undefined;
      if (!details?.summary) {
        const raw = result.content[0]?.type === "text" ? result.content[0].text : "";
        return new Text(raw, 0, 0);
      }

      let out = theme.fg("success", "✓ ") + details.summary;
      if (details.task && !expanded) {
        const t = details.task;
        const meta: string[] = [];
        if (t.reused) meta.push("reused");
        if (t.kind === "watch") {
          meta.push(`wakeOn=${t.wakeOn}`);
          if (t.wakePattern) meta.push(`/${t.wakePattern}/`);
          meta.push(`timeout=${t.checkTimeoutSec}s`);
        } else if (t.wakePattern) {
          meta.push(`/${t.wakePattern}/`);
        }
        if (t.notify !== "turn") meta.push(`notify=${t.notify}`);
        if (meta.length > 0) {
          out += " " + theme.fg("dim", `(${meta.join(", ")})`);
        }
        if (details.lines && details.lines.length > 0) {
          out += `\n${theme.fg("dim", details.lines.slice(-5).join("\n"))}`;
        }
        const hint = context.keyHint("app.tools.expand", "to expand");
        if (hint) {
          out += " " + theme.fg("dim", `(${hint})`);
        }
      } else if (expanded) {
        const raw = result.content[0]?.type === "text" ? result.content[0].text : "";
        out = raw;
      }
      return new Text(out, 0, 0);
    },
  };
}

export function registerBgWakeMessageRenderer(pi: ExtensionAPI): void {
  pi.registerMessageRenderer("pi-toolkit-bg-wake", (message, { expanded, outputPad }, theme) => {
    const details = message.details as BgWakeMessageDetails | undefined;
    const task = details?.task;
    const reason = details?.reason ?? "exit";

    const isError =
      task?.status === "failed" ||
      task?.status === "timed_out" ||
      reason === "consecutive_failures" ||
      reason === "exit_nonzero" ||
      reason === "max_duration" ||
      reason === "flood_limit";

    const color = isError
      ? "error"
      : reason === "pattern_matched" || reason === "lines_matched" || reason === "output_changed"
        ? "accent"
        : "success";
    const symbol = isError ? "✗" : "✓";
    const id = task?.id ?? "bg";
    const label = task?.label ?? "Background task";
    const elapsed = task ? formatDuration(task.elapsedMs) : "";

    let text =
      theme.fg(color, `[${id} ${symbol}]`) +
      " " +
      theme.bold(label) +
      " " +
      theme.fg("muted", `— ${details?.summary ?? reason}${elapsed ? ` (${elapsed})` : ""}`);

    if (details?.matchedLine) {
      text += `\n${theme.fg("dim", `  matched: ${details.matchedLine}`)}`;
    }

    if (expanded) {
      if (task?.wakePrompt) {
        text += `\n${theme.fg("accent", "  instruction:")} ${task.wakePrompt}`;
      }
      if (task?.logPath) {
        text += `\n${theme.fg("dim", `  log: ${task.logPath}`)}`;
      }
      if (details?.excerpt) {
        const indented = details.excerpt
          .split("\n")
          .map((l) => `  ${l}`)
          .join("\n");
        text += `\n${theme.fg("dim", indented)}`;
      }
    }

    const box = new Box(outputPad, 1, (t) => theme.bg("customMessageBg", t));
    box.addChild(new Text(text, 0, 0));
    return box;
  });
}
