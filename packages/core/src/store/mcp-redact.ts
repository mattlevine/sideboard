/** Redaction for anything a registered MCP server's diagnostics might carry (Test errors, IPC, logs). */
import type { ResolvedMcpServer } from './mcp-servers.js';

/**
 * Replace every value in `values` with `***` in `text`, at any length. Also
 * the bare token of a `Bearer …` value and URL-encoded forms. Longest first,
 * so a value that contains another is replaced whole; plain `split` / `join`,
 * so no value is ever read as a pattern.
 */
export function redactValues(text: string, values: Iterable<string>): string {
  const all = new Set<string>();
  for (const value of values) {
    for (const v of [value, value.replace(/^Bearer\s+/i, '')]) {
      if (!v) continue;
      all.add(v);
      all.add(encodeURIComponent(v));
    }
  }
  let out = text;
  for (const v of [...all].sort((a, b) => b.length - a.length)) out = out.split(v).join('***');
  return out;
}

/** Replace every stored env / header value of `server` in `text` (test errors, logs). */
export function redactMcpSecrets(text: string, server: ResolvedMcpServer, extra: string[] = []): string {
  return redactValues(text, [...Object.values(server.env ?? {}), ...Object.values(server.headers ?? {}), ...extra]);
}
