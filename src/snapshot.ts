import { execFile } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  ".nuxt",
  "dist",
  "build",
  "target",
  ".venv",
  "venv",
  "__pycache__",
  ".cache",
  ".turbo",
  ".idea",
  ".vscode",
  "coverage",
  ".DS_Store",
]);

export interface SnapshotOptions {
  maxBytes?: number;
  timeoutMs?: number;
  maxTopEntries?: number;
  maxChildEntries?: number;
}

async function getGitSummary(cwd: string, timeoutMs: number): Promise<string | undefined> {
  try {
    const { stdout: branchOut } = await execFileAsync(
      "git",
      ["rev-parse", "--abbrev-ref", "HEAD"],
      { cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 }
    );
    const branch = branchOut.trim();
    if (!branch) return undefined;

    let statusSummary = "clean";
    try {
      const { stdout: statusOut } = await execFileAsync(
        "git",
        ["status", "--porcelain", "-u"],
        { cwd, timeout: timeoutMs, maxBuffer: 64 * 1024 }
      );
      const lines = statusOut.split(/\r?\n/).filter(Boolean);
      if (lines.length > 0) {
        statusSummary = `${lines.length} changed`;
      }
    } catch {
      statusSummary = "unknown";
    }
    return `git: ${branch} (${statusSummary})`;
  } catch {
    return undefined;
  }
}

async function getProjectScripts(cwd: string): Promise<string | undefined> {
  try {
    const raw = await readFile(join(cwd, "package.json"), "utf-8");
    const pkg = JSON.parse(raw);
    if (pkg && typeof pkg.scripts === "object" && pkg.scripts) {
      const keys = Object.keys(pkg.scripts).slice(0, 8);
      if (keys.length > 0) {
        return `scripts: ${keys.join(", ")}`;
      }
    }
  } catch {
    // Ignore missing or invalid package.json
  }
  return undefined;
}

/**
 * Build a compact <=1.5KB workspace snapshot (2-level directory tree + git status + scripts).
 * Returns undefined for empty directories or on timeout circuit-break.
 */
export async function buildWorkspaceSnapshot(
  cwd: string,
  options?: SnapshotOptions
): Promise<string | undefined> {
  const maxBytes = options?.maxBytes ?? 1500;
  const timeoutMs = options?.timeoutMs ?? 250;
  const maxTopEntries = options?.maxTopEntries ?? 24;
  const maxChildEntries = options?.maxChildEntries ?? 8;
  const deadline = Date.now() + timeoutMs;

  try {
    const info = await stat(cwd);
    if (!info.isDirectory()) return undefined;

    const topDirents = await readdir(cwd, { withFileTypes: true });
    const visibleTop = topDirents
      .filter((d) => !IGNORED_DIRS.has(d.name) && !(d.name.startsWith(".") && d.name !== ".env.example"))
      .sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.localeCompare(b.name);
      });

    if (visibleTop.length === 0) {
      return undefined;
    }

    const remainingMs = Math.max(40, deadline - Date.now());
    const [gitLine, scriptsLine] = await Promise.all([
      getGitSummary(cwd, remainingMs),
      getProjectScripts(cwd),
    ]);

    const treeLines: string[] = [];
    const shownTop = visibleTop.slice(0, maxTopEntries);

    for (const dirent of shownTop) {
      if (Date.now() > deadline) {
        treeLines.push("... (snapshot scan time budget reached)");
        break;
      }
      if (dirent.isDirectory()) {
        try {
          const children = await readdir(join(cwd, dirent.name), { withFileTypes: true });
          const visibleChildren = children
            .filter((c) => !IGNORED_DIRS.has(c.name) && !c.name.startsWith("."))
            .sort((a, b) => {
              if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
              return a.name.localeCompare(b.name);
            });
          const names = visibleChildren
            .slice(0, maxChildEntries)
            .map((c) => (c.isDirectory() ? `${c.name}/` : c.name));
          const extra = visibleChildren.length > maxChildEntries ? ` (+${visibleChildren.length - maxChildEntries})` : "";
          treeLines.push(names.length > 0 ? `${dirent.name}/ -> ${names.join(", ")}${extra}` : `${dirent.name}/`);
        } catch {
          treeLines.push(`${dirent.name}/`);
        }
      } else {
        treeLines.push(dirent.name);
      }
    }

    if (visibleTop.length > maxTopEntries) {
      treeLines.push(`... (+${visibleTop.length - maxTopEntries} more top-level entries)`);
    }

    const headerParts = [`Workspace snapshot (${cwd})`];
    if (gitLine) headerParts.push(gitLine);
    if (scriptsLine) headerParts.push(scriptsLine);

    let result = headerParts.join(" | ") + "\n" + treeLines.join("\n");
    if (Buffer.byteLength(result, "utf-8") > maxBytes) {
      while (treeLines.length > 1 && Buffer.byteLength(headerParts.join(" | ") + "\n" + treeLines.join("\n") + "\n... (truncated)", "utf-8") > maxBytes) {
        treeLines.pop();
      }
      result = headerParts.join(" | ") + "\n" + treeLines.join("\n") + "\n... (truncated)";
    }
    return result;
  } catch {
    return undefined;
  }
}
