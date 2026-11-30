/**
 * Whole-string `$file:/absolute/path` refs (CallDynamicTool-style).
 * Only the entire string counts — embedded `$file:` text is left alone.
 */

export const FILE_REF_PREFIX = '$file:';

/** Absolute path when `value` is exactly `$file:/abs/...`; otherwise null. */
export function parseWholeFileRef(value: string): string | null {
  if (typeof value !== 'string' || !value.startsWith(FILE_REF_PREFIX)) return null;
  const path = value.slice(FILE_REF_PREFIX.length);
  return path.length > 0 ? path : null;
}

export function isAbsoluteFileRefPath(path: string): boolean {
  return path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path);
}

export function fileRefErrorContent(path: string, reason: string): string {
  return `Error: could not resolve $file: ref\nPath: ${path}\n${reason}`;
}

/**
 * Resolve a whole-string `$file:` ref via `readFile`. Non-refs pass through.
 * Missing/unreadable/non-absolute → explicit error body (never the raw `$file:` string).
 */
export function resolveWholeFileRef(
  value: string,
  readFile: (absPath: string) => string,
): string {
  const path = parseWholeFileRef(value);
  if (path == null) return value;
  if (!isAbsoluteFileRefPath(path)) {
    return fileRefErrorContent(path, 'Path must be absolute.');
  }
  try {
    return readFile(path);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return fileRefErrorContent(path, msg);
  }
}

/** Walk strings / arrays / plain objects and expand whole-value `$file:` refs. */
export function expandFileRefsInValue(
  value: unknown,
  readFile: (absPath: string) => string,
): unknown {
  if (typeof value === 'string') return resolveWholeFileRef(value, readFile);
  if (Array.isArray(value)) {
    return value.map((item) => expandFileRefsInValue(item, readFile));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      out[key] = expandFileRefsInValue(child, readFile);
    }
    return out;
  }
  return value;
}
