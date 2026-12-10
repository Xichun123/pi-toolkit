import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

export interface LedgerEntry {
  sha256: string;
  rev: string;
  size: number;
  lines: number;
  updatedAt: number;
}

export function stripBom(text: string): { bom: string; content: string } {
  if (text.startsWith("\uFEFF")) {
    return { bom: "\uFEFF", content: text.slice(1) };
  }
  return { bom: "", content: text };
}

export function normalizeLF(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function computeContentFingerprint(rawText: string): {
  sha256: string;
  rev: string;
  lines: number;
  normalized: string;
} {
  const { content } = stripBom(rawText);
  const normalized = normalizeLF(content);
  const sha256 = createHash("sha256").update(normalized, "utf-8").digest("hex");
  const rev = sha256.slice(0, 8);
  const lines = normalized.length === 0 ? 0 : normalized.split("\n").length;
  return { sha256, rev, lines, normalized };
}

export function canonicalPath(filePath: string, cwd?: string): string {
  const abs = cwd ? resolve(cwd, filePath) : resolve(filePath);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

/**
 * Session-scoped content fingerprint ledger.
 * Uses normalized LF full-text SHA-256 instead of mtime to avoid false staleness alerts
 * across IDEs, formatters, and cross-platform filesystems.
 */
export class ContentLedger {
  private entries = new Map<string, LedgerEntry>();

  record(filePath: string, rawText: string, cwd?: string): LedgerEntry {
    const key = canonicalPath(filePath, cwd);
    const { sha256, rev, lines } = computeContentFingerprint(rawText);
    const entry: LedgerEntry = {
      sha256,
      rev,
      size: Buffer.byteLength(rawText, "utf-8"),
      lines,
      updatedAt: Date.now(),
    };
    this.entries.set(key, entry);
    return entry;
  }

  get(filePath: string, cwd?: string): LedgerEntry | undefined {
    return this.entries.get(canonicalPath(filePath, cwd));
  }

  /**
   * Verify that the current disk content matches either an explicit expectedRev
   * or the last recorded fingerprint for this session.
   */
  verify(
    filePath: string,
    currentRawText: string,
    options?: { expectedRev?: string; cwd?: string }
  ): {
    ok: boolean;
    current: { sha256: string; rev: string; lines: number };
    recorded?: LedgerEntry;
    reason?: string;
  } {
    const current = computeContentFingerprint(currentRawText);
    const recorded = this.get(filePath, options?.cwd);

    if (options?.expectedRev) {
      const target = options.expectedRev.trim().toLowerCase();
      if (!current.sha256.startsWith(target)) {
        return {
          ok: false,
          current,
          recorded,
          reason: `Content rev mismatch for ${filePath}: expected rev "${options.expectedRev}", but current file on disk is rev "${current.rev}". Re-read the file before editing.`,
        };
      }
      return { ok: true, current, recorded };
    }

    if (recorded && recorded.sha256 !== current.sha256) {
      return {
        ok: false,
        current,
        recorded,
        reason: `File changed externally since last read/edit (${filePath}): session recorded rev "${recorded.rev}", disk now has rev "${current.rev}". Re-read the file or pass expectedRev="${current.rev}" after inspecting changes.`,
      };
    }

    return { ok: true, current, recorded };
  }

  delete(filePath: string, cwd?: string): void {
    this.entries.delete(canonicalPath(filePath, cwd));
  }

  clear(): void {
    this.entries.clear();
  }

  size(): number {
    return this.entries.size;
  }
}
