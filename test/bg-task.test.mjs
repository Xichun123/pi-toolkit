import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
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
  const localCandidate = join(
    repoRoot,
    "node_modules/@earendil-works/pi-coding-agent/dist/index.js"
  );
  if (existsSync(localCandidate)) return localCandidate;

  const releasesDir = join(homedir(), ".pi/agent/install/releases");
  if (existsSync(releasesDir)) {
    const parseSemver = (v) => v.split(".").map((n) => Number.parseInt(n, 10) || 0);
    const versions = readdirSync(releasesDir).sort((a, b) => {
      const pa = parseSemver(a);
      const pb = parseSemver(b);
      for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        if ((pb[i] ?? 0) !== (pa[i] ?? 0)) return (pb[i] ?? 0) - (pa[i] ?? 0);
      }
      return b.localeCompare(a);
    });
    for (const v of versions) {
      const candidate = join(
        releasesDir,
        v,
        "node_modules/@earendil-works/pi-coding-agent/dist/index.js"
      );
      if (existsSync(candidate)) return candidate;
    }
  }
  throw new Error("Could not locate @earendil-works/pi-coding-agent.");
}

const piPkg = await import(pathToFileURL(resolvePiCodingAgentEntry()).href);

async function loadToolkitRuntime(cwd, opts = {}) {
  const result = await piPkg.discoverAndLoadExtensions([repoRoot], cwd);
  assert.equal(result.errors.length, 0, `Extension load errors: ${JSON.stringify(result.errors)}`);
  const ext = result.extensions.find(
    (e) => e.path.includes("pi-toolkit") || e.path.startsWith(repoRoot)
  );
  assert.ok(ext, "pi-toolkit extension not found");

  const sentMessages = [];
  result.runtime.sendMessage = (message, options) => {
    sentMessages.push({ message, options, at: Date.now() });
  };

  const widgets = new Map();
  const statuses = new Map();
  const notifications = [];
  const theme = {
    fg: (_token, text) => text,
    bg: (_token, text) => text,
    bold: (text) => text,
  };

  const sessionId = opts.sessionId ?? `test-sess-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const ctx = {
    cwd,
    hasUI: true,
    model: { provider: "test-provider", id: "test-model" },
    thinkingLevel: "medium",
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => opts.sessionFile ?? join(cwd, `${sessionId}.jsonl`),
    },
    ui: {
      theme,
      setWidget: (id, value) => {
        if (value === undefined) widgets.delete(id);
        else widgets.set(id, value);
      },
      setStatus: (id, value) => {
        if (value === undefined) statuses.delete(id);
        else statuses.set(id, value);
      },
      notify: (text, level) => {
        notifications.push({ text, level });
      },
    },
  };

  const bgTool = ext.tools.get("bg_task")?.definition;
  const bashTool = ext.tools.get("bash")?.definition;
  assert.ok(bgTool, "bg_task tool not registered");
  assert.ok(bashTool, "bash tool not registered");

  const emitEvent = async (name, event = {}) => {
    const handlers = ext.handlers.get(name) ?? [];
    for (const fn of handlers) {
      await fn(event, ctx);
    }
  };

  if (!opts.skipInitialSessionStart) {
    await emitEvent("session_start", { reason: opts.startReason ?? "startup" });
  }

  return {
    ext,
    bgTool,
    bashTool,
    ctx,
    sessionId,
    sentMessages,
    widgets,
    statuses,
    notifications,
    theme,
    emitEvent,
  };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(predicate, timeoutMs = 4000, intervalMs = 30) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== "ESRCH";
  }
}

test("bg_task(run): returns immediately, updates/clears TUI widget, captures logs, wakes on exit 0 and non-zero", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-toolkit-bg-run-"));
  const rt = await loadToolkitRuntime(tmp);
  try {
    const t0 = Date.now();
    const res = await rt.bgTool.execute(
      "call-1",
      {
        action: "run",
        label: "quick build",
        command: `node -e "console.log('step 1'); setTimeout(() => { console.log('step 2'); }, 180)"`,
        wakePrompt: "Verify step 2 output",
      },
      undefined,
      undefined,
      rt.ctx
    );
    const callMs = Date.now() - t0;
    assert.ok(callMs < 500, `Expected non-blocking launch, took ${callMs}ms`);
    assert.equal(res.structuredContent.task.status, "running");
    assert.equal(res.structuredContent.task.id, "bg-1");
    assert.ok(rt.widgets.has("pi-toolkit-bg"), "Expected TUI widget set while running");
    assert.equal(rt.statuses.get("pi-toolkit-bg"), "bg:1");

    const wake = await waitFor(() => rt.sentMessages.find((m) => m.message.details?.task?.id === "bg-1"));
    assert.equal(wake.options.triggerTurn, true);
    assert.equal(wake.options.deliverAs, "followUp");
    assert.equal(wake.message.customType, "pi-toolkit-bg-wake");
    assert.equal(wake.message.details.reason, "exit");
    assert.equal(wake.message.details.task.status, "completed");
    assert.equal(wake.message.details.task.exitCode, 0);
    assert.match(wake.message.content, /Verify step 2 output/);
    assert.match(wake.message.content, /step 2/);

    // Widget & footer cleared once 0 tasks running
    assert.equal(rt.widgets.has("pi-toolkit-bg"), false);
    assert.equal(rt.statuses.has("pi-toolkit-bg"), false);

    // Logs action reads persisted log file
    const logsRes = await rt.bgTool.execute(
      "call-2",
      { action: "logs", id: "bg-1", tailLines: 10 },
      undefined,
      undefined,
      rt.ctx
    );
    assert.deepEqual(logsRes.structuredContent.lines, ["step 1", "step 2"]);

    // Non-zero exit wakes with status='failed'
    const failRes = await rt.bgTool.execute(
      "call-3",
      { action: "run", label: "failing script", command: `echo "boom" >&2; exit 7` },
      undefined,
      undefined,
      rt.ctx
    );
    const failId = failRes.structuredContent.task.id;
    const failWake = await waitFor(() =>
      rt.sentMessages.find((m) => m.message.details?.task?.id === failId)
    );
    assert.equal(failWake.message.details.task.status, "failed");
    assert.equal(failWake.message.details.task.exitCode, 7);
    assert.match(failWake.message.content, /boom/);
  } finally {
    await rt.emitEvent("session_shutdown");
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("bg_task(run) with wakePattern: ANSI-stripped match, stopOnWake=false keeps running, stopOnWake=true kills cleanly", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-toolkit-bg-pat-"));
  const rt = await loadToolkitRuntime(tmp);
  try {
    // Case A: stopOnWake=false (default) -> wakes once on ANSI-colored pattern, keeps running, then wakes on exit
    const resA = await rt.bgTool.execute(
      "p1",
      {
        action: "run",
        label: "dev server",
        command: `node -e "console.log('\\x1b[32mREADY_PORT_3000\\x1b[0m'); console.log('READY_PORT_3000'); setTimeout(() => { console.log('BYE'); }, 220)"`,
        wakePattern: "READY_PORT_\\d+",
      },
      undefined,
      undefined,
      rt.ctx
    );
    const idA = resA.structuredContent.task.id;

    await waitFor(() => rt.sentMessages.filter((m) => m.message.details?.task?.id === idA).length >= 2);
    const wakesA = rt.sentMessages.filter((m) => m.message.details?.task?.id === idA);
    assert.equal(wakesA.length, 2, "Should wake once on pattern and once on exit (no duplicate pattern wake)");
    assert.equal(wakesA[0].message.details.reason, "pattern_matched");
    assert.equal(wakesA[0].message.details.matchedLine, "READY_PORT_3000");
    assert.equal(wakesA[0].message.details.task.status, "running");
    assert.equal(wakesA[1].message.details.reason, "exit");
    assert.equal(wakesA[1].message.details.task.status, "completed");

    // Case B: stopOnWake=true -> wakes once on match and immediately kills process tree
    const resB = await rt.bgTool.execute(
      "p2",
      {
        action: "run",
        label: "one-shot matcher",
        command: `node -e "console.log('MATCH_NOW'); setTimeout(() => {}, 30000)"`,
        wakePattern: "MATCH_NOW",
        stopOnWake: true,
      },
      undefined,
      undefined,
      rt.ctx
    );
    const idB = resB.structuredContent.task.id;
    const pidB = resB.structuredContent.task.pid;
    assert.ok(pidB > 0);

    const wakeB = await waitFor(() =>
      rt.sentMessages.find((m) => m.message.details?.task?.id === idB)
    );
    assert.equal(wakeB.message.details.reason, "pattern_matched");
    assert.equal(wakeB.message.details.task.status, "completed");

    await waitFor(() => !isPidAlive(pidB), 2500);
    await sleep(150);
    assert.equal(
      rt.sentMessages.filter((m) => m.message.details?.task?.id === idB).length,
      1,
      "stopOnWake=true must not double-wake on subsequent process exit"
    );
  } finally {
    await rt.emitEvent("session_shutdown");
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("bg_task(watch): pattern polling tracks progress and wakes once complete without blocking conversation", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-toolkit-bg-watch-"));
  const rt = await loadToolkitRuntime(tmp);
  try {
    const progressFile = join(tmp, "progress.txt");
    writeFileSync(progressFile, "TOTAL: 1/3\n", "utf-8");

    const startRes = await rt.bgTool.execute(
      "w1",
      {
        action: "watch",
        label: "remote GPU monitor",
        command: `cat "${progressFile}"`,
        intervalSec: 0.12,
        wakePattern: "TOTAL: 3/3",
        wakePrompt: "Download checkpoints and stop GPU",
        deliverAs: "steer",
      },
      undefined,
      undefined,
      rt.ctx
    );
    const id = startRes.structuredContent.task.id;
    assert.equal(startRes.structuredContent.task.status, "running");

    // Wait for at least 1 check while still 1/3 -> no wakeup yet
    await waitFor(() => (rt.bgTool.execute ? true : false) && rt.sentMessages.length === 0);
    await sleep(220);
    assert.equal(rt.sentMessages.length, 0, "Should not wake while progress is 1/3");

    writeFileSync(progressFile, "TOTAL: 2/3\n", "utf-8");
    await sleep(180);
    assert.equal(rt.sentMessages.length, 0, "Should not wake while progress is 2/3");

    writeFileSync(progressFile, "TOTAL: 3/3\n", "utf-8");
    const wake = await waitFor(() =>
      rt.sentMessages.find((m) => m.message.details?.task?.id === id)
    );
    assert.equal(wake.options.deliverAs, "steer");
    assert.equal(wake.message.details.reason, "pattern_matched");
    assert.equal(wake.message.details.matchedLine, "TOTAL: 3/3");
    assert.equal(wake.message.details.task.status, "completed");
    assert.ok(wake.message.details.task.checkCount >= 2);
    assert.match(wake.message.content, /Download checkpoints and stop GPU/);

    // Ensure polling stopped after completion
    const checksAtWake = wake.message.details.task.checkCount;
    await sleep(280);
    const statusRes = await rt.bgTool.execute("w2", { action: "status", id }, undefined, undefined, rt.ctx);
    assert.equal(statusRes.structuredContent.task.checkCount, checksAtWake);
  } finally {
    await rt.emitEvent("session_shutdown");
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("bg_task(watch): exit_zero ignores non-zero until ready; change skips baseline and wakes on diffs; exit_nonzero wakes on drop", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-toolkit-bg-modes-"));
  const rt = await loadToolkitRuntime(tmp);
  try {
    // 1) exit_zero: repeated exit 1 must NOT trigger consecutive_failures
    const flagFile = join(tmp, "ready.flag");
    const ezRes = await rt.bgTool.execute(
      "m1",
      {
        action: "watch",
        label: "wait for flag",
        command: `test -f "${flagFile}"`,
        wakeOn: "exit_zero",
        intervalSec: 0.1,
        maxConsecutiveFailures: 2,
      },
      undefined,
      undefined,
      rt.ctx
    );
    const ezId = ezRes.structuredContent.task.id;

    // Wait until at least 3 exit-1 polls have completed
    const midStatus = await waitFor(async () => {
      const s = await rt.bgTool.execute("m1s", { action: "status", id: ezId }, undefined, undefined, rt.ctx);
      return s.structuredContent.task.checkCount >= 3 ? s : null;
    });
    assert.equal(midStatus.structuredContent.task.status, "running", "exit_zero must keep running across non-zero polls");
    assert.ok(midStatus.structuredContent.task.checkCount >= 3);
    assert.equal(rt.sentMessages.filter((m) => m.message.details?.task?.id === ezId).length, 0);

    writeFileSync(flagFile, "ok", "utf-8");
    const ezWake = await waitFor(() =>
      rt.sentMessages.find((m) => m.message.details?.task?.id === ezId)
    );
    assert.equal(ezWake.message.details.reason, "exit_zero");
    assert.equal(ezWake.message.details.task.status, "completed");

    // 2) change: skips baseline check #1, wakes on v1 -> v2 and v2 -> v3 while staying active
    const stateFile = join(tmp, "state.txt");
    writeFileSync(stateFile, "v1\n", "utf-8");
    const chRes = await rt.bgTool.execute(
      "m2",
      {
        action: "watch",
        label: "state diff",
        command: `cat "${stateFile}"`,
        wakeOn: "change",
        intervalSec: 0.1,
      },
      undefined,
      undefined,
      rt.ctx
    );
    const chId = chRes.structuredContent.task.id;
    await sleep(260);
    assert.equal(
      rt.sentMessages.filter((m) => m.message.details?.task?.id === chId).length,
      0,
      "wakeOn='change' must not spuriously wake on baseline check"
    );

    writeFileSync(stateFile, "v2\n", "utf-8");
    await waitFor(() => rt.sentMessages.filter((m) => m.message.details?.task?.id === chId).length === 1);
    const chWake1 = rt.sentMessages.filter((m) => m.message.details?.task?.id === chId)[0];
    assert.equal(chWake1.message.details.reason, "output_changed");
    assert.equal(chWake1.message.details.task.status, "running", "wakeOn='change' defaults to stopOnWake=false");

    writeFileSync(stateFile, "v3\n", "utf-8");
    await waitFor(() => rt.sentMessages.filter((m) => m.message.details?.task?.id === chId).length === 2);
    await rt.bgTool.execute("m2stop", { action: "stop", id: chId }, undefined, undefined, rt.ctx);

    // 3) exit_nonzero: healthy initially, wakes when healthcheck fails
    const aliveFile = join(tmp, "alive.flag");
    writeFileSync(aliveFile, "1", "utf-8");
    const nzRes = await rt.bgTool.execute(
      "m3",
      {
        action: "watch",
        label: "healthcheck",
        command: `test -f "${aliveFile}"`,
        wakeOn: "exit_nonzero",
        intervalSec: 0.1,
      },
      undefined,
      undefined,
      rt.ctx
    );
    const nzId = nzRes.structuredContent.task.id;
    await sleep(240);
    assert.equal(rt.sentMessages.filter((m) => m.message.details?.task?.id === nzId).length, 0);

    unlinkSync(aliveFile);
    const nzWake = await waitFor(() =>
      rt.sentMessages.find((m) => m.message.details?.task?.id === nzId)
    );
    assert.equal(nzWake.message.details.reason, "exit_nonzero");
    assert.equal(nzWake.message.details.task.status, "failed");
  } finally {
    await rt.emitEvent("session_shutdown");
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("bg_task(watch): kills hung checks at checkTimeoutSec and wakes on maxConsecutiveFailures", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-toolkit-bg-hung-"));
  const rt = await loadToolkitRuntime(tmp);
  try {
    const t0 = Date.now();
    const res = await rt.bgTool.execute(
      "h1",
      {
        action: "watch",
        label: "hung remote probe",
        command: `sleep 30`,
        wakePattern: "DONE",
        intervalSec: 0.1,
        checkTimeoutSec: 0.2,
        maxConsecutiveFailures: 2,
      },
      undefined,
      undefined,
      rt.ctx
    );
    const id = res.structuredContent.task.id;

    const wake = await waitFor(
      () => rt.sentMessages.find((m) => m.message.details?.task?.id === id),
      4000
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 3000, `Expected hung checks to be killed quickly, took ${elapsed}ms`);
    assert.equal(wake.message.details.reason, "consecutive_failures");
    assert.equal(wake.message.details.task.status, "failed");
    assert.equal(wake.message.details.task.consecutiveFailures, 2);
  } finally {
    await rt.emitEvent("session_shutdown");
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("bg_task: stop kills process tree silently, maxDurationSec wakes, session_shutdown cleans up, /bg command & renderers work", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-toolkit-bg-ctrl-"));
  const rt = await loadToolkitRuntime(tmp);
  try {
    // 1) Manual stop kills entire process group (including grandchild) silently with 0 wakeups
    const grandPidFile = join(tmp, "grand.pid");
    const runRes = await rt.bgTool.execute(
      "c1",
      {
        action: "run",
        label: "nested sleeper",
        command: `sleep 30 & echo $! > "${grandPidFile}"; wait`,
      },
      undefined,
      undefined,
      rt.ctx
    );
    const stopId = runRes.structuredContent.task.id;
    const stopPid = runRes.structuredContent.task.pid;
    assert.ok(isPidAlive(stopPid));
    const { readFileSync } = await import("node:fs");
    const actualGrandPid = await waitFor(() => {
      if (!existsSync(grandPidFile)) return null;
      const raw = readFileSync(grandPidFile, "utf-8").trim();
      const parsed = Number.parseInt(raw, 10);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
    });
    assert.ok(isPidAlive(actualGrandPid), "Expected grandchild sleep process to be running before stop");

    const stopped = await rt.bgTool.execute("c2", { action: "stop", id: stopId }, undefined, undefined, rt.ctx);
    assert.equal(stopped.structuredContent.task.status, "stopped");
    await waitFor(() => !isPidAlive(stopPid) && !isPidAlive(actualGrandPid), 2000);
    await sleep(120);
    assert.equal(
      rt.sentMessages.filter((m) => m.message.details?.task?.id === stopId).length,
      0,
      "Manual stop must not emit wakeup"
    );

    // 1b) watch with runImmediately=false defers Check #1 until intervalSec elapses
    const deferredRes = await rt.bgTool.execute(
      "c1b",
      {
        action: "watch",
        label: "deferred watch",
        command: `echo DEFERRED_HIT`,
        wakePattern: "DEFERRED_HIT",
        intervalSec: 0.25,
        runImmediately: false,
      },
      undefined,
      undefined,
      rt.ctx
    );
    const deferredId = deferredRes.structuredContent.task.id;
    assert.equal(deferredRes.structuredContent.task.checkCount, 0);
    assert.ok(deferredRes.structuredContent.task.nextCheckAt > Date.now());
    await sleep(100);
    assert.equal(
      rt.sentMessages.filter((m) => m.message.details?.task?.id === deferredId).length,
      0,
      "runImmediately=false must wait intervalSec before Check #1"
    );
    const deferredWake = await waitFor(() =>
      rt.sentMessages.find((m) => m.message.details?.task?.id === deferredId)
    );
    assert.equal(deferredWake.message.details.reason, "pattern_matched");
    assert.equal(deferredWake.message.details.task.checkCount, 1);

    // 2) maxDurationSec stops task and emits timed_out wakeup
    const capRes = await rt.bgTool.execute(
      "c3",
      { action: "run", label: "capped task", command: `exec sleep 30`, maxDurationSec: 0.25 },
      undefined,
      undefined,
      rt.ctx
    );
    const capId = capRes.structuredContent.task.id;
    const capPid = capRes.structuredContent.task.pid;
    const capWake = await waitFor(() =>
      rt.sentMessages.find((m) => m.message.details?.task?.id === capId)
    );
    assert.equal(capWake.message.details.reason, "max_duration");
    assert.equal(capWake.message.details.task.status, "timed_out");
    await waitFor(() => !isPidAlive(capPid), 2000);

    // 3) Renderers (renderCall, renderResult, pi-toolkit-bg-wake message renderer)
    const callComp = rt.bgTool.renderCall(
      { action: "watch", label: "GPU", intervalSec: 60, wakePattern: "DONE" },
      rt.theme,
      {}
    );
    assert.ok(typeof callComp.render === "function");
    const resComp = rt.bgTool.renderResult(
      capRes,
      { expanded: false, isPartial: false },
      rt.theme,
      { keyHint: () => "ctrl+o to expand" }
    );
    assert.ok(typeof resComp.render === "function");

    const msgRenderer = rt.ext.messageRenderers.get("pi-toolkit-bg-wake");
    const boxComp = msgRenderer(capWake.message, { expanded: true, outputPad: 1 }, rt.theme);
    const renderedLines = boxComp.render(100);
    assert.ok(renderedLines.some((l) => l.includes(capId)));

    // 4) /bg command: list, logs, clear
    const bgCmd = rt.ext.commands.get("bg");
    await bgCmd.handler("list", rt.ctx);
    assert.match(rt.notifications.at(-1).text, /bg-1/);
    await bgCmd.handler(`logs ${capId} 10`, rt.ctx);
    assert.match(rt.notifications.at(-1).text, new RegExp(capId));
    await bgCmd.handler("clear", rt.ctx);
    assert.match(rt.notifications.at(-1).text, /Cleared 3/);

    // 5) Validation errors
    await assert.rejects(
      () => rt.bgTool.execute("v1", { action: "run", command: "echo hi", wakePattern: "[" }, undefined, undefined, rt.ctx),
      /Invalid wakePattern regex/
    );
    await assert.rejects(
      () => rt.bgTool.execute("v2", { action: "run", command: "echo hi", wakeOn: "change" }, undefined, undefined, rt.ctx),
      /only supported for action='watch'/
    );
    await assert.rejects(
      () => rt.bgTool.execute("v3", { action: "status", id: "bg-999" }, undefined, undefined, rt.ctx),
      /Unknown background task/
    );

    // 6) session_shutdown kills active tasks, clears widget, and suppresses late wakeups
    const shutRes = await rt.bgTool.execute(
      "c4",
      { action: "run", label: "shutdown victim", command: `exec sleep 30` },
      undefined,
      undefined,
      rt.ctx
    );
    const shutPid = shutRes.structuredContent.task.pid;
    const wakesBeforeShutdown = rt.sentMessages.length;
    assert.ok(rt.widgets.has("pi-toolkit-bg"));

    await rt.emitEvent("session_shutdown");
    await waitFor(() => !isPidAlive(shutPid), 2000);
    assert.equal(rt.widgets.has("pi-toolkit-bg"), false);
    assert.equal(rt.sentMessages.length, wakesBeforeShutdown, "No wakeups should fire after session_shutdown");
  } finally {
    await rt.emitEvent("session_shutdown");
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("bash: preserves native fast contract (exit, PI_* env, truncation, timeout, abort) and blocks sleep polling loops", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-toolkit-bash-native-"));
  const rt = await loadToolkitRuntime(tmp);
  try {
    // 1) Normal fast command + PI_* env vars
    const okRes = await rt.bashTool.execute(
      "b1",
      { command: `echo "sid=$PI_SESSION_ID model=$PI_MODEL"` },
      undefined,
      undefined,
      rt.ctx
    );
    assert.equal(okRes.isError, undefined);
    assert.equal(okRes.structuredContent.exit_code, 0);
    assert.equal(okRes.structuredContent.backgrounded, undefined);
    assert.match(okRes.structuredContent.output, /model=test-model/);
    assert.match(okRes.structuredContent.output, new RegExp(`sid=${rt.sessionId}`));

    // 2) Non-zero exit sets isError=true while preserving structuredContent
    const failRes = await rt.bashTool.execute(
      "b2",
      { command: `echo "oops" >&2; exit 4` },
      undefined,
      undefined,
      rt.ctx
    );
    assert.equal(failRes.isError, true);
    assert.equal(failRes.structuredContent.exit_code, 4);
    assert.match(failRes.content[0].text, /Command exited with code 4/);

    // 3) Hard timeout fires before yieldAfterSec
    await assert.rejects(
      () => rt.bashTool.execute("b3", { command: `exec sleep 10`, timeout: 0.2 }, undefined, undefined, rt.ctx),
      /Command timed out after 0\.2 seconds/
    );

    // 4) Abort signal kills foreground command cleanly
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 120);
    await assert.rejects(
      () => rt.bashTool.execute("b4", { command: `exec sleep 10` }, ac.signal, undefined, rt.ctx),
      /Command aborted/
    );

    // 5) Long sleep polling loop in bash is rejected with guidance to bg_task(watch)
    await assert.rejects(
      () =>
        rt.bashTool.execute(
          "b5",
          { command: `for i in 1 2 3; do sleep 180; echo check; done` },
          undefined,
          undefined,
          rt.ctx
        ),
      /bg_task\(action="watch"/
    );

    // 6) Short retry loop (sleep 0.05) is NOT blocked
    const retryRes = await rt.bashTool.execute(
      "b6",
      { command: `for i in 1 2; do echo "try $i"; sleep 0.05; done` },
      undefined,
      undefined,
      rt.ctx
    );
    assert.equal(retryRes.structuredContent.exit_code, 0);
    assert.match(retryRes.structuredContent.output, /try 2/);

    // 7) Carriage-return progress bars are collapsed to the final visible frame
    const crRes = await rt.bashTool.execute(
      "b7",
      { command: `node -e "process.stdout.write('Loading 10%\\rLoading 50%\\rLoading 100%\\nDone\\n')"` },
      undefined,
      undefined,
      rt.ctx
    );
    assert.equal(crRes.structuredContent.exit_code, 0);
    assert.equal(crRes.content[0].text.trim(), "Loading 100%\nDone");
    assert.ok(!crRes.content[0].text.includes("Loading 10%"));

    // 8) Long output uses 1/3 head + 2/3 tail truncation so both first and final errors stay visible
    const longRes = await rt.bashTool.execute(
      "b8",
      {
        command: `node -e "console.log('HEAD_ROOT_CAUSE_ERROR'); for (let i = 1; i <= 2500; i++) console.log('line-' + i); console.log('TAIL_FINAL_SUMMARY');"`,
      },
      undefined,
      undefined,
      rt.ctx
    );
    assert.equal(longRes.structuredContent.exit_code, 0);
    assert.match(longRes.content[0].text, /HEAD_ROOT_CAUSE_ERROR/, "Head of long output must be preserved");
    assert.match(longRes.content[0].text, /TAIL_FINAL_SUMMARY/, "Tail of long output must be preserved");
    assert.match(longRes.content[0].text, /omitted: lines/, "Middle omission marker must appear");
    assert.ok(longRes.structuredContent.full_output_path, "Full output temp file path must be returned");
    assert.ok(existsSync(longRes.structuredContent.full_output_path), "Full output temp file must exist on disk");
    rmSync(longRes.structuredContent.full_output_path, { force: true });
  } finally {
    await rt.emitEvent("session_shutdown");
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("bash: seamless zero-restart auto-backgrounding (yieldAfterSec) and Ctrl+Alt+B live demotion", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-toolkit-bash-yield-"));
  const rt = await loadToolkitRuntime(tmp);
  try {
    // 1) Auto-background after 0.25s without killing/restarting the process; wakes on exit with full output
    const res = await rt.bashTool.execute(
      "y1",
      {
        command: `node -e "console.log('BEFORE_YIELD pid=' + process.pid); setTimeout(() => { console.log('AFTER_YIELD pid=' + process.pid); }, 550)"`,
        yieldAfterSec: 0.25,
        label: "slow step",
        wakePrompt: "Continue after slow step",
      },
      undefined,
      undefined,
      rt.ctx
    );

    assert.equal(res.isError, undefined);
    assert.equal(res.structuredContent.backgrounded, true);
    const taskId = res.structuredContent.task_id;
    assert.ok(taskId);
    assert.match(res.content[0].text, /Auto-backgrounded/);
    assert.match(res.content[0].text, /BEFORE_YIELD/);

    // Wait for automatic wakeup when the promoted child exits
    const wake = await waitFor(() =>
      rt.sentMessages.find((m) => m.message.details?.task?.id === taskId)
    );
    assert.equal(wake.message.details.reason, "exit");
    assert.equal(wake.message.details.task.status, "completed");
    assert.equal(wake.message.details.task.exitCode, 0);
    assert.match(wake.message.content, /Continue after slow step/);
    assert.match(wake.message.content, /<untrusted_output/);

    // Verify full log has BOTH before-yield and after-yield lines from the EXACT same PID!
    const logs = await rt.bgTool.execute("y2", { action: "logs", id: taskId }, undefined, undefined, rt.ctx);
    const joined = logs.structuredContent.lines.join("\n");
    const m1 = joined.match(/BEFORE_YIELD pid=(\d+)/);
    const m2 = joined.match(/AFTER_YIELD pid=(\d+)/);
    assert.ok(m1 && m2, `Expected both lines in log:\n${joined}`);
    assert.equal(m1[1], m2[1], "Auto-backgrounded process must keep the exact same PID (zero restart)");

    // 2) Ctrl+Alt+B shortcut immediately demotes an active foreground bash command
    const shortcut = rt.ext.shortcuts.get("ctrl+alt+b");
    assert.ok(shortcut, "Expected ctrl+alt+b shortcut");

    const fgPromise = rt.bashTool.execute(
      "y3",
      {
        command: `node -e "console.log('FG_STARTED'); setTimeout(() => { console.log('FG_DONE'); }, 500)"`,
        yieldAfterSec: 10,
      },
      undefined,
      undefined,
      rt.ctx
    );

    await sleep(150);
    await shortcut.handler(rt.ctx);
    const promotedRes = await fgPromise;
    assert.equal(promotedRes.structuredContent.backgrounded, true);
    const shortcutTaskId = promotedRes.structuredContent.task_id;
    assert.match(promotedRes.content[0].text, /Ctrl\+Alt\+B/);

    const shortcutWake = await waitFor(() =>
      rt.sentMessages.find((m) => m.message.details?.task?.id === shortcutTaskId)
    );
    assert.equal(shortcutWake.message.details.task.status, "completed");
    assert.match(shortcutWake.message.content, /FG_DONE/);
  } finally {
    await rt.emitEvent("session_shutdown");
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("bg_task: /reload preserves live tasks and delivers wakeups to the reloaded extension instance", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-toolkit-bg-reload-"));
  const sharedSessionFile = join(tmp, "shared-session.jsonl");
  const rt1 = await loadToolkitRuntime(tmp, { sessionId: "reload-s1", sessionFile: sharedSessionFile });
  let rt2;
  try {
    const startRes = await rt1.bgTool.execute(
      "r1",
      {
        action: "run",
        label: "survives reload",
        command: `node -e "console.log('START'); setTimeout(() => { console.log('AFTER_RELOAD_DONE'); }, 450)"`,
      },
      undefined,
      undefined,
      rt1.ctx
    );
    const taskId = startRes.structuredContent.task.id;
    const pid = startRes.structuredContent.task.pid;
    assert.ok(isPidAlive(pid));

    // Simulate Pi /reload: old instance shuts down with reason='reload', fresh instance starts with reason='reload'
    await rt1.emitEvent("session_shutdown", { reason: "reload" });
    assert.ok(isPidAlive(pid), "Running process must NOT be killed on /reload");

    rt2 = await loadToolkitRuntime(tmp, {
      sessionId: "reload-s1",
      sessionFile: sharedSessionFile,
      startReason: "reload",
    });

    const listOnNew = await rt2.bgTool.execute("r2", { action: "list" }, undefined, undefined, rt2.ctx);
    assert.equal(listOnNew.structuredContent.tasks.length, 1);
    assert.equal(listOnNew.structuredContent.tasks[0].id, taskId);
    assert.equal(listOnNew.structuredContent.tasks[0].pid, pid);

    // Wakeup must arrive on the NEW reloaded instance (rt2), not rt1!
    const wake2 = await waitFor(() =>
      rt2.sentMessages.find((m) => m.message.details?.task?.id === taskId)
    );
    assert.equal(wake2.message.details.task.status, "completed");
    assert.match(wake2.message.content, /AFTER_RELOAD_DONE/);
    assert.equal(rt1.sentMessages.length, 0, "Stale instance must not receive post-reload wakeup");
  } finally {
    await (rt2 ?? rt1).emitEvent("session_shutdown", { reason: "quit" });
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("bg_task guardrails: tail streaming, reuse dedup, notify modes, ReDoS rejection, and flood_limit fuse", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-toolkit-bg-guard-"));
  const rt = await loadToolkitRuntime(tmp);
  try {
    // 1) ReDoS regex vetting rejects catastrophic backtracking patterns
    await assert.rejects(
      () =>
        rt.bgTool.execute(
          "g1",
          { action: "run", command: "echo hi", wakePattern: "(a+)+" },
          undefined,
          undefined,
          rt.ctx
        ),
      /ReDoS/
    );
    await assert.rejects(
      () =>
        rt.bgTool.execute(
          "g2",
          { action: "watch", command: "echo hi", wakePattern: "(a|aa)+" },
          undefined,
          undefined,
          rt.ctx
        ),
      /ReDoS/
    );

    // 2) Reuse deduplication on watch (default reuse='return_existing')
    const wA = await rt.bgTool.execute(
      "g3",
      {
        action: "watch",
        label: "dedup watch",
        command: `echo waiting`,
        wakePattern: "NEVER_MATCH",
        intervalSec: 5,
        runImmediately: false,
      },
      undefined,
      undefined,
      rt.ctx
    );
    const wB = await rt.bgTool.execute(
      "g4",
      {
        action: "watch",
        label: "dedup watch duplicate",
        command: `echo waiting`,
        wakePattern: "NEVER_MATCH",
        intervalSec: 5,
        runImmediately: false,
      },
      undefined,
      undefined,
      rt.ctx
    );
    assert.equal(wB.structuredContent.task.id, wA.structuredContent.task.id);
    assert.equal(wB.structuredContent.task.reused, true);
    await rt.bgTool.execute("g4s", { action: "stop", id: wA.structuredContent.task.id }, undefined, undefined, rt.ctx);

    // 3) notify='context' sets triggerTurn=false; notify='off' emits nothing
    const ctxRes = await rt.bgTool.execute(
      "g5",
      { action: "run", command: `echo ctx-only`, notify: "context" },
      undefined,
      undefined,
      rt.ctx
    );
    const ctxId = ctxRes.structuredContent.task.id;
    const ctxMsg = await waitFor(() =>
      rt.sentMessages.find((m) => m.message.details?.task?.id === ctxId)
    );
    assert.equal(ctxMsg.options.triggerTurn, false);

    const offRes = await rt.bgTool.execute(
      "g6",
      { action: "run", command: `echo silent-only`, notify: "off" },
      undefined,
      undefined,
      rt.ctx
    );
    const offId = offRes.structuredContent.task.id;
    await waitFor(async () => {
      const s = await rt.bgTool.execute("g6s", { action: "status", id: offId }, undefined, undefined, rt.ctx);
      return s.structuredContent.task.status === "completed";
    });
    assert.equal(
      rt.sentMessages.filter((m) => m.message.details?.task?.id === offId).length,
      0,
      "notify='off' must not send messages"
    );

    // 4) File tail action coalesces burst appended lines matching pattern
    const logFile = join(tmp, "app.log");
    writeFileSync(logFile, "OLD_ERROR_BEFORE_START\n", "utf-8");
    const tailRes = await rt.bgTool.execute(
      "g7",
      {
        action: "tail",
        path: logFile,
        wakePattern: "ERROR:",
        debounceSec: 0.15,
      },
      undefined,
      undefined,
      rt.ctx
    );
    const tailId = tailRes.structuredContent.task.id;
    await sleep(180);
    assert.equal(
      rt.sentMessages.filter((m) => m.message.details?.task?.id === tailId).length,
      0,
      "tail(fromStart=false) must ignore pre-existing file contents"
    );

    const { appendFileSync } = await import("node:fs");
    appendFileSync(logFile, "INFO: normal\nERROR: disk 90%\nERROR: disk 95%\n", "utf-8");
    const tailWake = await waitFor(() =>
      rt.sentMessages.find((m) => m.message.details?.task?.id === tailId)
    );
    assert.equal(tailWake.message.details.reason, "pattern_matched");
    assert.match(tailWake.message.content, /ERROR: disk 90%/);
    assert.match(tailWake.message.content, /ERROR: disk 95%/);
    await rt.bgTool.execute("g7s", { action: "stop", id: tailId }, undefined, undefined, rt.ctx);

    // 5) Flood protection fuse auto-stops noisy streamMatches task
    const floodRes = await rt.bgTool.execute(
      "g8",
      {
        action: "run",
        label: "noisy stream",
        command: `node -e "let n=0; const t=setInterval(()=>{ console.log('TICK '+(++n)); if(n>20) clearInterval(t); }, 40)"`,
        wakePattern: "TICK",
        streamMatches: true,
        debounceSec: 0,
        maxWakesPerMinute: 2,
      },
      undefined,
      undefined,
      rt.ctx
    );
    const floodId = floodRes.structuredContent.task.id;
    const fuseWake = await waitFor(() =>
      rt.sentMessages.find(
        (m) => m.message.details?.task?.id === floodId && m.message.details?.reason === "flood_limit"
      )
    );
    assert.equal(fuseWake.message.details.task.status, "stopped");
  } finally {
    await rt.emitEvent("session_shutdown");
    rmSync(tmp, { recursive: true, force: true });
  }
});
