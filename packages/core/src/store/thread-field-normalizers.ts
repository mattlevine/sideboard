/** Per-field cleanup for a thread record read from disk. */
import { sanitizeMcpServerName } from '../agents/claude-mcp.js';
import type { RunScriptRequest, Thread } from '../types/thread.js';

export function normalizeApprovedMcpServers(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const ids = [
    ...new Set(
      raw
        .map((value) => (typeof value === 'string' ? sanitizeMcpServerName(value.trim()) : ''))
        .filter(Boolean),
    ),
  ];
  return ids.length > 0 ? ids : undefined;
}

export function normalizeRunScriptRequest(
  raw: Thread['runScriptRequest'] | unknown,
): RunScriptRequest | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const req = raw as RunScriptRequest;
  if (req.op !== 'start' && req.op !== 'stop') return undefined;
  if (typeof req.requestId !== 'string' || !req.requestId.trim()) return undefined;
  if (typeof req.requestedAt !== 'string' || !req.requestedAt.trim()) return undefined;
  return {
    op: req.op,
    scriptName: req.scriptName ?? null,
    requestId: req.requestId,
    requestedAt: req.requestedAt,
    claimedAt: req.claimedAt ?? null,
    fulfilledAt: req.fulfilledAt ?? null,
    error: req.error ?? null,
  };
}

export function sanitizeIssueBlockedBy(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const id = String(item ?? '').trim();
    const key = id.toLowerCase();
    if (!id || seen.has(key)) continue;
    seen.add(key);
    out.push(id);
  }
  return out;
}
