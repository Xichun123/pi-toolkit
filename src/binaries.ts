import { accessSync, constants } from "node:fs";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface ResolvedBinaries {
  rg?: string;
  fd?: string;
  pdftotext?: string;
  pdfinfo?: string;
}

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findBinary(name: string, preferredDirs: string[]): string | undefined {
  for (const dir of preferredDirs) {
    const full = join(dir, name);
    if (isExecutable(full)) {
      return full;
    }
  }
  const envPath = process.env.PATH ?? "";
  for (const dir of envPath.split(":")) {
    if (!dir) continue;
    const full = join(dir, name);
    if (isExecutable(full)) {
      return full;
    }
  }
  return undefined;
}

let cached: ResolvedBinaries | undefined;

/**
 * Resolve local CLI binaries, preferring newer Homebrew / system installs
 * over older bundled binaries while keeping Pi's agent bin as fallback.
 */
export function resolveBinaries(forceRefresh = false): ResolvedBinaries {
  if (cached && !forceRefresh) return cached;
  const home = homedir();
  const preferredDirs = [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    join(home, ".pi", "agent", "bin"),
    join(home, ".cargo", "bin"),
    join(home, ".local", "bin"),
  ];
  cached = {
    rg: findBinary("rg", preferredDirs),
    fd: findBinary("fd", preferredDirs),
    pdftotext: findBinary("pdftotext", preferredDirs),
    pdfinfo: findBinary("pdfinfo", preferredDirs),
  };
  return cached;
}

export async function getBinaryVersion(binPath: string | undefined, arg = "--version"): Promise<string | undefined> {
  if (!binPath) return undefined;
  try {
    const { stdout } = await execFileAsync(binPath, [arg], { timeout: 1500, maxBuffer: 64 * 1024 });
    return stdout.split(/\r?\n/).find((line) => line.trim().length > 0)?.trim();
  } catch {
    return undefined;
  }
}
