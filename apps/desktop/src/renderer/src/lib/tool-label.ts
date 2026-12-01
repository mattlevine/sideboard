import type { MessagePart } from '@sideboard-ai/core';

type ToolPart = Extract<MessagePart, { type: 'tool' }>;

/**
 * Chip label for a tool call. `mcp__sideboard__create_workspace` reads as
 * "Create workspace"; built-ins (`Bash`, `Read`) stay as they are.
 */
export function toolChipLabel(name: string | undefined | null): string {
  const raw = (name ?? '').trim();
  if (!raw) return 'Tool';
  const mcp = /^mcp__[^_]+(?:_[^_]+)*?__(.+)$/.exec(raw);
  const base = mcp ? mcp[1]! : raw;
  if (!/[_-]/.test(base) && /^[A-Z]/.test(base)) return base;
  const words = base.replace(/[_-]+/g, ' ').trim();
  if (!words) return raw;
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export type ToolChip = { part: ToolPart; count: number };

/** Footer chips: edited files first, else the last few tools. Repeats merge into one "×N" chip. */
export function toolChips(parts: MessagePart[], streaming = false): ToolChip[] {
  const tools = parts.filter((p): p is ToolPart => p.type === 'tool');
  if (streaming) {
    const running = tools.filter((t) => t.status === 'running');
    if (running.length) {
      const seen = new Set<string>();
      return running
        .filter((t) => {
          if (seen.has(t.id)) return false;
          seen.add(t.id);
          return true;
        })
        .slice(-4)
        .map((part) => ({ part, count: 1 }));
    }
  }
  const edits = tools.filter(
    (t) =>
      Boolean(t.filePath) ||
      /edit|write|apply|multi.?edit/i.test(t.name),
  );
  const list = edits.length > 0 ? edits : tools.slice(-4);
  const byKey = new Map<string, ToolChip>();
  for (const t of list) {
    const key = t.filePath ?? `${toolChipLabel(t.name)}:${t.status}`;
    const hit = byKey.get(key);
    if (hit) hit.count += 1;
    else byKey.set(key, { part: t, count: 1 });
  }
  return [...byKey.values()];
}
