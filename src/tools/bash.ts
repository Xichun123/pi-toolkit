import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, writeFile } from "node:fs/promises";
import { constants as osConstants, tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  formatSize,
  truncateTail,
  type ExtensionContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  BackgroundTaskManager,
  killProcessTree,
  resolveShell,
  type BackgroundTaskSnapshot,
} from "../bg-manager.js";

export const DEFAULT_YIELD_AFTER_SEC = 60;
const MAX_YIELD_AFTER_SEC = 600;
const MAX_TIMEOUT_SEC = 2_147_483;
const STRUCTURED_OUTPUT_MAX_BYTES = 1024 * 1024;
const UPDATE_THROTTLE_MS = 150;

export interface ActiveForegroundBash {
  command: string;
  startedAt: number;
  backgroundNow: (reason?: string) => BackgroundTaskSnapshot | null;
}

export class ForegroundBashTracker {
  private readonly active = new Set<ActiveForegroundBash>();

  register(handle: ActiveForegroundBash): () => void {
    this.active.add(handle);
    return () => {
      this.active.delete(handle);
    };
  }

  hasActive(): boolean {
    return this.active.size > 0;
  }

  /**
   * Demote the most recently started active foreground bash call to background immediately.
   */
  backgroundLatest(reason = "user shortcut"): BackgroundTaskSnapshot | null {
    const handles = [...this.active];
    for (let i = handles.length - 1; i >= 0; i--) {
      const snap = handles[i].backgroundNow(reason);
      if (snap) return snap;
    }
    return null;
  }
}

/**
 * Detect obvious blocking sleep polling loops (e.g. `for/while ... sleep 60+`)
 * and steer the agent toward `bg_task(action="watch")` immediately instead of blocking.
 */
export function detectBlockingSleepLoop(command: string): string | null {
  if (!/\b(?:for|while|until)\b/.test(command)) {
    return null;
  }
  const sleepRe = /\bsleep\s+(\d+(?:\.\d+)?)([smhd])?\b/gi;
  let match: RegExpExecArray | null;
  while ((match = sleepRe.exec(command)) !== null) {
    const val = Number.parseFloat(match[1]);
    const unit = (match[2] ?? "s").toLowerCase();
    const mult = unit === "d" ? 86400 : unit === "h" ? 3600 : unit === "m" ? 60 : 1;
    const sec = val * mult;
    if (Number.isFinite(sec) && sec >= 15) {
      return (
        `Detected a blocking polling loop in bash (sleep ${match[1]}${match[2] ?? "s"} inside a loop). ` +
        `Use bg_task(action="watch", command=..., intervalSec=${Math.round(sec)}, wakePattern=...) instead ` +
        `so the conversation stays interactive and wakes automatically when the condition matches.`
      );
    }
  }
  return null;
}

function buildBashEnv(ctx: ExtensionContext | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.PI_SESSION_ID;
  delete env.PI_SESSION_FILE;
  delete env.PI_PROVIDER;
  delete env.PI_MODEL;
  delete env.PI_REASONING_LEVEL;

  if (ctx) {
    try {
      const sid = ctx.sessionManager?.getSessionId?.();
      if (sid) env.PI_SESSION_ID = sid;
      const sfile = ctx.sessionManager?.getSessionFile?.();
      if (sfile) env.PI_SESSION_FILE = sfile;
      if (ctx.model) {
        env.PI_PROVIDER = ctx.model.provider;
        env.PI_MODEL = ctx.model.id;
      }
      if (ctx.thinkingLevel) {
        env.PI_REASONING_LEVEL = ctx.thinkingLevel;
      }
    } catch {
      // Ignore partial test contexts.
    }
  }
  return env;
}

const bashSchema = Type.Object({
  command: Type.String({ description: "Shell command to execute" }),
  timeout: Type.Optional(
    Type.Number({ description: "Hard kill timeout in seconds (optional)" })
  ),
  yieldAfterSec: Type.Optional(
    Type.Number({
      description:
        "Auto-background threshold in seconds (default 60; 0 backgrounds immediately; max 600). Commands finishing faster return inline; longer commands promote seamlessly to background without killing the process and wake you on exit.",
    })
  ),
  runInBackground: Type.Optional(
    Type.Boolean({
      description:
        "Start immediately in the background as a managed bg_task and wake you on exit (same as yieldAfterSec=0).",
    })
  ),
  label: Type.Optional(
    Type.String({
      description: "Optional short label shown in the TUI widget if backgrounded.",
    })
  ),
  wakePrompt: Type.Optional(
    Type.String({
      description: "Optional next-step instruction included in the wakeup message if backgrounded.",
    })
  ),
});

const bashOutputSchema = Type.Object({
  output: Type.String({ description: "Combined stdout and stderr, possibly truncated" }),
  truncated: Type.Boolean(),
  full_output_path: Type.Optional(Type.String({ description: "Full output file path when truncated" })),
  full_output_error: Type.Optional(Type.String({ description: "Error saving full output when truncated" })),
  exit_code: Type.Number(),
  wall_time_seconds: Type.Number(),
  backgrounded: Type.Optional(Type.Boolean({ description: "True if command moved to background" })),
  task_id: Type.Optional(Type.String({ description: "Assigned bg_task ID when backgrounded" })),
  log_path: Type.Optional(Type.String({ description: "Log file path when backgrounded" })),
});

export function createEnhancedBashTool(
  getManager: () => BackgroundTaskManager,
  tracker: ForegroundBashTracker
): ToolDefinition<typeof bashSchema> {
  return {
    name: "bash",
    label: "bash",
    description:
      `Execute a bash command in the current working directory. Commands finishing within yieldAfterSec (default ${DEFAULT_YIELD_AFTER_SEC}s) return inline with stdout/stderr truncated to last ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB. Commands still running after yieldAfterSec (or when runInBackground=true or Ctrl+Alt+B is pressed) seamlessly promote to a managed background task without killing the process, freeing the conversation and waking you on exit.\n\nCodemode: \`tools.bash(args)\` resolves to \`{ output, truncated, full_output_path?, full_output_error?, exit_code, wall_time_seconds, backgrounded?, task_id?, log_path? }\`.`,
    promptSnippet:
      "Execute bash commands (auto-backgrounds after 60s without killing the process; press Ctrl+Alt+B to background early)",
    promptGuidelines: [
      "You can inspect PI_* environment variables for current model and session details.",
      "Do not write blocking sleep/for polling loops in bash; use bg_task(action='watch') for periodic checks. Long bash commands auto-background after yieldAfterSec (default 60s) and wake you automatically on exit.",
    ],
    parameters: bashSchema,
    outputSchema: bashOutputSchema,

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const manager = getManager();
      if (ctx) manager.setContext(ctx);

      const { command, timeout, runInBackground, label, wakePrompt } = params;
      if (timeout !== undefined) {
        if (!Number.isFinite(timeout) || timeout <= 0 || timeout > MAX_TIMEOUT_SEC) {
          throw new Error(`Invalid timeout: must be a finite number between 0 and ${MAX_TIMEOUT_SEC} seconds.`);
        }
      }

      const rawYield = runInBackground ? 0 : (params.yieldAfterSec ?? DEFAULT_YIELD_AFTER_SEC);
      if (!Number.isFinite(rawYield) || rawYield < 0 || rawYield > MAX_YIELD_AFTER_SEC) {
        throw new Error(
          `Invalid yieldAfterSec: must be a finite number between 0 and ${MAX_YIELD_AFTER_SEC} seconds.`
        );
      }

      if (!runInBackground) {
        const sleepLoopMsg = detectBlockingSleepLoop(command);
        if (sleepLoopMsg) {
          throw new Error(sleepLoopMsg);
        }
      }

      if (signal?.aborted) {
        throw new Error("Command aborted");
      }

      const cwd = ctx.cwd;
      try {
        await access(cwd, fsConstants.F_OK);
      } catch {
        throw new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`);
      }

      const env = buildBashEnv(ctx);

      // Immediate background launch (runInBackground=true or yieldAfterSec=0)
      if (rawYield === 0) {
        const task = manager.startRun({
          command,
          cwd,
          env,
          label,
          wakePrompt,
          maxDurationSec: timeout,
        });
        const text = [
          `[Started in background -> ${task.id}]`,
          `Task: ${task.label} (pid ${task.pid ?? "?"})`,
          `Log: ${task.logPath}`,
          `You will be woken automatically when it exits. Briefly inform the user and yield the turn, or inspect via bg_task(action='logs', id='${task.id}').`,
        ].join("\n");
        const structured = {
          output: "",
          truncated: false,
          exit_code: 0,
          wall_time_seconds: 0,
          backgrounded: true,
          task_id: task.id,
          log_path: task.logPath,
        };
        return {
          content: [{ type: "text", text }],
          structuredContent: structured,
          details: structured,
        };
      }

      // Foreground execution with seamless zero-restart promotion at yieldAfterSec (or Ctrl+Alt+B)
      const { shell, args } = resolveShell();
      const startedAtMs = Date.now();
      const startedPerf = performance.now();
      const child = spawn(shell, [...args, command], {
        cwd,
        detached: process.platform !== "win32",
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let capturedBytes = 0;
      let updateTimer: ReturnType<typeof setTimeout> | undefined;
      let updateDirty = false;
      let lastUpdateAt = 0;
      let settled = false;
      let promoted = false;
      let timedOut = false;
      let aborted = false;

      const getBufferedText = () => Buffer.concat(chunks).toString("utf-8");

      const emitUpdate = () => {
        if (!onUpdate || !updateDirty || settled) return;
        updateDirty = false;
        lastUpdateAt = Date.now();
        const trunc = truncateTail(getBufferedText(), {
          maxLines: DEFAULT_MAX_LINES,
          maxBytes: DEFAULT_MAX_BYTES,
        });
        onUpdate({
          content: [{ type: "text", text: trunc.content || "" }],
          details: { truncation: trunc.truncated ? trunc : undefined },
        });
      };

      const scheduleUpdate = () => {
        if (!onUpdate || settled) return;
        updateDirty = true;
        const delay = UPDATE_THROTTLE_MS - (Date.now() - lastUpdateAt);
        if (delay <= 0) {
          if (updateTimer) {
            clearTimeout(updateTimer);
            updateTimer = undefined;
          }
          emitUpdate();
          return;
        }
        if (!updateTimer) {
          updateTimer = setTimeout(() => {
            updateTimer = undefined;
            emitUpdate();
          }, delay);
          updateTimer.unref();
        }
      };

      const onData = (buf: Buffer) => {
        if (settled || promoted) return;
        totalBytes += buf.length;
        // Keep up to 2x STRUCTURED_OUTPUT_MAX_BYTES so we preserve exact tail & full-output file
        if (capturedBytes < STRUCTURED_OUTPUT_MAX_BYTES * 2) {
          chunks.push(buf);
          capturedBytes += buf.length;
        }
        scheduleUpdate();
      };

      return new Promise((resolvePromise, rejectPromise) => {
        let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
        let yieldHandle: ReturnType<typeof setTimeout> | undefined;
        let unregisterTracker: (() => void) | undefined;

        const cleanupForeground = () => {
          if (timeoutHandle) {
            clearTimeout(timeoutHandle);
            timeoutHandle = undefined;
          }
          if (yieldHandle) {
            clearTimeout(yieldHandle);
            yieldHandle = undefined;
          }
          if (updateTimer) {
            clearTimeout(updateTimer);
            updateTimer = undefined;
          }
          unregisterTracker?.();
          unregisterTracker = undefined;
          if (signal) {
            signal.removeEventListener("abort", onAbort);
          }
          child.stdout?.off("data", onData);
          child.stderr?.off("data", onData);
          child.off("close", onClose);
          child.off("error", onError);
        };

        const promoteToBackground = (reason: string): BackgroundTaskSnapshot | null => {
          if (settled || promoted) return null;
          if (child.exitCode !== null || child.signalCode !== null) return null;

          promoted = true;
          settled = true;
          cleanupForeground();

          const elapsedSec = (performance.now() - startedPerf) / 1000;
          const remainingMaxDurationSec =
            timeout !== undefined ? Math.max(0.5, timeout - elapsedSec) : undefined;
          const initialOutput = getBufferedText();

          // Atomically hand live child process over to BackgroundTaskManager (zero dropped bytes)
          const task = manager.adoptRunningProcess({
            child,
            command,
            cwd,
            label,
            wakePrompt,
            startedAt: startedAtMs,
            initialOutput,
            maxDurationSec: remainingMaxDurationSec,
          });

          const tailTrunc = truncateTail(initialOutput, {
            maxLines: 40,
            maxBytes: 8 * 1024,
          });
          const wallTimeSeconds = Math.round(elapsedSec * 10) / 10;
          const lines = [
            `[Auto-backgrounded (${reason}) -> ${task.id}]`,
            `Command is still running in background (pid ${task.pid ?? "?"}, elapsed ${wallTimeSeconds}s).`,
            `Log: ${task.logPath}`,
            `You will be woken automatically when it exits. Tell the user briefly and yield the turn, or inspect via bg_task(action='logs', id='${task.id}') / stop via bg_task(action='stop', id='${task.id}').`,
          ];
          if (tailTrunc.content.trim()) {
            lines.push("", "Output so far:", tailTrunc.content);
          }

          const structured = {
            output: initialOutput.slice(-STRUCTURED_OUTPUT_MAX_BYTES),
            truncated: initialOutput.length > STRUCTURED_OUTPUT_MAX_BYTES || tailTrunc.truncated,
            exit_code: 0,
            wall_time_seconds: wallTimeSeconds,
            backgrounded: true,
            task_id: task.id,
            log_path: task.logPath,
          };

          resolvePromise({
            content: [{ type: "text", text: lines.join("\n") }],
            structuredContent: structured,
            details: structured,
          });
          return task;
        };

        const onAbort = () => {
          if (settled || promoted) return;
          aborted = true;
          void killProcessTree(child, 500);
        };

        const onError = (err: Error) => {
          if (settled || promoted) return;
          settled = true;
          cleanupForeground();
          rejectPromise(err);
        };

        const onClose = async (code: number | null, signalCode: NodeJS.Signals | null) => {
          if (settled || promoted) return;
          settled = true;
          cleanupForeground();

          const rawOutput = getBufferedText();
          const trunc = truncateTail(rawOutput, {
            maxLines: DEFAULT_MAX_LINES,
            maxBytes: DEFAULT_MAX_BYTES,
          });

          let fullOutputPath: string | undefined;
          let fullOutputError: string | undefined;
          if (trunc.truncated) {
            const tempPath = join(
              tmpdir(),
              `pi-bash-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}.log`
            );
            try {
              await writeFile(tempPath, rawOutput, "utf-8");
              fullOutputPath = tempPath;
            } catch (err) {
              fullOutputError = err instanceof Error ? err.message : String(err);
            }
          }

          const formatModelText = (emptyText = "(no output)") => {
            let text = trunc.content || emptyText;
            if (trunc.truncated) {
              const startLine = trunc.totalLines - trunc.outputLines + 1;
              const endLine = trunc.totalLines;
              const fullInfo = fullOutputPath
                ? `Full output: ${fullOutputPath}`
                : `Could not save the full output: ${fullOutputError ?? "unknown error"}`;
              if (trunc.truncatedBy === "lines") {
                text += `\n\n[Showing lines ${startLine}-${endLine} of ${trunc.totalLines}. ${fullInfo}]`;
              } else {
                text += `\n\n[Showing lines ${startLine}-${endLine} of ${trunc.totalLines} (${formatSize(DEFAULT_MAX_BYTES)} limit). ${fullInfo}]`;
              }
            }
            return text;
          };

          if (aborted || signal?.aborted) {
            const t = formatModelText("");
            rejectPromise(new Error(t ? `${t}\n\nCommand aborted` : "Command aborted"));
            return;
          }

          if (timedOut && timeout !== undefined) {
            const t = formatModelText("");
            const msg = `Command timed out after ${timeout} seconds`;
            rejectPromise(new Error(t ? `${t}\n\n${msg}` : msg));
            return;
          }

          const resolvedExitCode =
            code ??
            (signalCode
              ? 128 + ((osConstants.signals as Record<string, number>)[signalCode] ?? 0)
              : 1);

          const wallTimeSeconds = Math.round((performance.now() - startedPerf) / 100) / 10;
          const outputText = formatModelText();
          const structuredTruncated =
            totalBytes > STRUCTURED_OUTPUT_MAX_BYTES || rawOutput.length > STRUCTURED_OUTPUT_MAX_BYTES;
          const structuredContent = {
            output: structuredTruncated
              ? rawOutput.slice(-STRUCTURED_OUTPUT_MAX_BYTES)
              : rawOutput,
            truncated: structuredTruncated,
            ...(fullOutputPath ? { full_output_path: fullOutputPath } : {}),
            ...(fullOutputError ? { full_output_error: fullOutputError } : {}),
            exit_code: resolvedExitCode,
            wall_time_seconds: wallTimeSeconds,
          };

          const details = trunc.truncated
            ? {
                truncation: trunc,
                ...(fullOutputPath ? { fullOutputPath } : {}),
                ...(fullOutputError ? { fullOutputError } : {}),
              }
            : undefined;

          if (resolvedExitCode !== 0) {
            resolvePromise({
              content: [
                {
                  type: "text",
                  text: `${outputText}\n\nCommand exited with code ${resolvedExitCode}`,
                },
              ],
              details,
              structuredContent,
              isError: true,
            });
            return;
          }

          resolvePromise({
            content: [{ type: "text", text: outputText }],
            details,
            structuredContent,
          });
        };

        child.stdout?.on("data", onData);
        child.stderr?.on("data", onData);
        child.on("error", onError);
        child.on("close", (code, sig) => {
          void onClose(code, sig);
        });

        if (signal) {
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        }

        unregisterTracker = tracker.register({
          command,
          startedAt: startedAtMs,
          backgroundNow: (reason) => promoteToBackground(reason ?? "Ctrl+Alt+B"),
        });

        // Arm hard kill timeout if specified
        if (timeout !== undefined) {
          timeoutHandle = setTimeout(() => {
            if (settled || promoted) return;
            timedOut = true;
            void killProcessTree(child, 500);
          }, Math.round(timeout * 1000));
          timeoutHandle.unref();
        }

        // Arm seamless auto-backgrounding yield timer (unless hard timeout fires earlier/equal)
        if (timeout === undefined || timeout > rawYield) {
          yieldHandle = setTimeout(() => {
            promoteToBackground(`exceeded ${rawYield}s`);
          }, Math.round(rawYield * 1000));
          yieldHandle.unref();
        }
      });
    },
  };
}
