import { execFile } from "node:child_process";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, parse, resolve } from "node:path";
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

const SYSTEM_ROOT_DIRS = new Set([
  "/etc",
  "/usr",
  "/var",
  "/opt",
  "/bin",
  "/sbin",
  "/dev",
  "/proc",
  "/sys",
  "/boot",
  "/lib",
  "/lib64",
  "/run",
  "/srv",
  "/mnt",
  "/media",
  "/root",
  "/home",
  "/tmp",
  "/users",
  "/system",
  "/library",
  "/applications",
  "/volumes",
  "/private",
  "/private/etc",
  "/private/var",
  "/private/tmp",
  "c:\\windows",
  "c:\\program files",
  "c:\\program files (x86)",
  "c:\\programdata",
  "c:\\users",
]);

function normalizeComparePath(p: string): string {
  const parsed = parse(p);
  const trimmed = p === parsed.root ? p : p.replace(/[\\/]+$/, "");
  return process.platform === "win32" || process.platform === "darwin"
    ? trimmed.toLowerCase()
    : trimmed;
}

async function resolveRealOrAbsolute(p: string): Promise<string> {
  const abs = resolve(p);
  try {
    return await realpath(abs);
  } catch {
    return abs;
  }
}

/**
 * Returns true if cwd is a filesystem root, user home directory, OS temp root,
 * or top-level system directory where scanning a workspace snapshot is wasteful or unsafe.
 */
export async function isUnsafeSnapshotRoot(cwd: string): Promise<boolean> {
  const realCwd = await resolveRealOrAbsolute(cwd);
  if (parse(realCwd).root === realCwd) {
    return true;
  }

  const normCwd = normalizeComparePath(realCwd);
  if (SYSTEM_ROOT_DIRS.has(normCwd)) {
    return true;
  }

  const [realHome, realTmp] = await Promise.all([
    resolveRealOrAbsolute(homedir()),
    resolveRealOrAbsolute(tmpdir()),
  ]);
  if (normCwd === normalizeComparePath(realHome) || normCwd === normalizeComparePath(realTmp)) {
    return true;
  }

  return false;
}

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

async function getCargoSummary(cwd: string): Promise<string | undefined> {
  try {
    const raw = await readFile(join(cwd, "Cargo.toml"), "utf-8");
    let section = "";
    let pkgName: string | undefined;
    let isWorkspace = false;
    let collectingMembers = false;
    let membersBuf = "";

    for (const rawLine of raw.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;

      const secMatch = trimmed.match(/^\[([^\]]+)\]\s*(?:#.*)?$/);
      if (secMatch) {
        section = secMatch[1].trim();
        collectingMembers = false;
        if (section === "workspace") isWorkspace = true;
        continue;
      }

      if (section === "package" && !pkgName) {
        const nameMatch = trimmed.match(/^name\s*=\s*["']([^"']+)["']/);
        if (nameMatch) pkgName = nameMatch[1];
      } else if (section === "workspace") {
        if (!collectingMembers) {
          const memMatch = trimmed.match(/^members\s*=\s*(.*)$/);
          if (memMatch) {
            collectingMembers = true;
            membersBuf = memMatch[1];
            if (membersBuf.includes("]")) collectingMembers = false;
          }
        } else {
          membersBuf += " " + trimmed;
          if (trimmed.includes("]")) collectingMembers = false;
        }
      }
    }

    if (isWorkspace) {
      const members: string[] = [];
      const bracketMatch = membersBuf.match(/\[([\s\S]*?)\]/);
      if (bracketMatch) {
        for (const m of bracketMatch[1].matchAll(/["']([^"']+)["']/g)) {
          members.push(m[1]);
        }
      }
      if (members.length > 0) {
        const shown = members.slice(0, 6).join(", ");
        const extra = members.length > 6 ? ` (+${members.length - 6})` : "";
        return `cargo: workspace (${shown}${extra})`;
      }
      return pkgName ? `cargo: ${pkgName} (workspace)` : "cargo: workspace";
    }
    if (pkgName) return `cargo: ${pkgName}`;
    return "cargo";
  } catch {
    return undefined;
  }
}

async function getGoSummary(cwd: string): Promise<string | undefined> {
  try {
    const raw = await readFile(join(cwd, "go.mod"), "utf-8");
    let modName: string | undefined;
    let goVersion: string | undefined;
    for (const rawLine of raw.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith("//")) continue;
      if (!modName) {
        const m = trimmed.match(/^module\s+(\S+)/);
        if (m) modName = m[1];
      }
      if (!goVersion) {
        const g = trimmed.match(/^go\s+(\S+)/);
        if (g) goVersion = g[1];
      }
      if (modName && goVersion) break;
    }
    if (modName && goVersion) return `go: ${modName} (${goVersion})`;
    if (modName) return `go: ${modName}`;
    return "go";
  } catch {
    return undefined;
  }
}

async function getPythonSummary(cwd: string): Promise<string | undefined> {
  try {
    const raw = await readFile(join(cwd, "pyproject.toml"), "utf-8");
    let section = "";
    let pkgName: string | undefined;
    const tools = new Set<string>();

    for (const rawLine of raw.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;

      const secMatch = trimmed.match(/^\[([^\]]+)\]\s*(?:#.*)?$/);
      if (secMatch) {
        section = secMatch[1].trim();
        if (section === "tool.pytest" || section.startsWith("tool.pytest.")) tools.add("pytest");
        else if (section === "tool.ruff" || section.startsWith("tool.ruff.")) tools.add("ruff");
        else if (section === "tool.uv" || section.startsWith("tool.uv.")) tools.add("uv");
        else if (section === "tool.mypy" || section.startsWith("tool.mypy.")) tools.add("mypy");
        else if (section === "tool.pyright" || section.startsWith("tool.pyright.")) tools.add("pyright");
        continue;
      }

      if ((section === "project" || section === "tool.poetry") && !pkgName) {
        const nameMatch = trimmed.match(/^name\s*=\s*["']([^"']+)["']/);
        if (nameMatch) pkgName = nameMatch[1];
      }
    }

    const toolList = [...tools].slice(0, 4);
    const toolSuffix = toolList.length > 0 ? ` (${toolList.join(", ")})` : "";
    if (pkgName) return `python: ${pkgName}${toolSuffix}`;
    return `python: pyproject${toolSuffix}`;
  } catch {
    return undefined;
  }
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
    if (await isUnsafeSnapshotRoot(cwd)) return undefined;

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
    const [gitLine, scriptsLine, cargoLine, goLine, pythonLine] = await Promise.all([
      getGitSummary(cwd, remainingMs),
      getProjectScripts(cwd),
      getCargoSummary(cwd),
      getGoSummary(cwd),
      getPythonSummary(cwd),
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
    if (cargoLine) headerParts.push(cargoLine);
    if (goLine) headerParts.push(goLine);
    if (pythonLine) headerParts.push(pythonLine);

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
