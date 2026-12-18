/**
 * Argument aliasing helpers for `ToolDefinition.prepareArguments`.
 *
 * Models trained on other harnesses occasionally send familiar aliases like
 * `file_path`, `cmd`, `old_string`, or `timeoutSeconds`. Mapping them in
 * `prepareArguments` lets Pi's validator accept them transparently while
 * keeping unknown keys intact so schema validation still catches real mistakes.
 */

export const PATH_ALIASES: Record<string, string> = {
  file_path: "path",
  filePath: "path",
  filename: "path",
  file: "path",
  absolute_path: "path",
};

export const EDIT_ITEM_ALIASES: Record<string, string> = {
  old_string: "oldText",
  new_string: "newText",
  old_str: "oldText",
  new_str: "newText",
  old: "oldText",
  new: "newText",
  start_line: "startLine",
  end_line: "endLine",
  replace_all: "replaceAll",
  expected_replacements: "expectedReplacements",
};

export function aliasArgs(args: unknown, map: Record<string, string>): unknown {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return args;
  }
  const src = args as Record<string, unknown>;
  let changed = false;
  for (const from of Object.keys(map)) {
    if (from in src) {
      changed = true;
      break;
    }
  }
  if (!changed) {
    return args;
  }

  const out: Record<string, unknown> = { ...src };
  for (const [from, to] of Object.entries(map)) {
    if (from in out) {
      if (out[to] === undefined) {
        out[to] = out[from];
      }
      delete out[from];
    }
  }
  return out;
}

export function coerceNumericStringField(args: unknown, field: string): unknown {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return args;
  }
  const src = args as Record<string, unknown>;
  const val = src[field];
  if (typeof val === "string" && /^\d+(?:\.\d+)?$/.test(val.trim())) {
    return { ...src, [field]: Number(val.trim()) };
  }
  return args;
}
