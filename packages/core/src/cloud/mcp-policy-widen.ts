import { applyCloudMcpPolicyChange, toolDestructive, toolListed, type CloudMcpPolicyChange, type CloudMcpPolicyView, type McpWriteMode } from './mcp-item.js';

/**
 * What a Settings → Cloud policy change would newly allow (S3, third review of
 * #600). Pure, so the desktop's main process and its renderer compute the same
 * list: the renderer names it in the confirmation, and main applies the change
 * only when the renderer passes back exactly this list and the policy version
 * it was computed against ({@link policyConfirmationMatches}).
 *
 * Newly allowed, per server: a listed tool an agent couldn't call before (the
 * server off, or the tool off its list); the tools the server adds later; a
 * listed tool that would now run without asking (its mark or hint no longer
 * says it changes data). Per project: a looser `mcp-write` mode.
 */

/** A change a person reviewed: the policy version it was computed against and what it widens. */
export type PolicyConfirmation = { base: string; widens: string[] };

const RANK: Record<McpWriteMode, number> = { never: 0, ask: 1, allow: 2 };

const projectLabel = (project: string) => (project ? (project.split('/').pop() ?? project) : 'all projects');

/** The policy each server has after `change`, as the view shows it. */
function after(view: CloudMcpPolicyView, change: CloudMcpPolicyChange): CloudMcpPolicyView {
  const servers = view.servers.map((s) => {
    if (s.id !== change.serverId) return s;
    const next = applyCloudMcpPolicyChange({ servers: { [s.id]: { enabled: s.enabled, tools: s.tools, marks: s.marks } }, projects: {} }, change).servers[s.id]!;
    return { ...s, enabled: next.enabled ?? s.enabled, tools: next.tools ?? s.tools, marks: next.marks ?? {} };
  });
  const projects = change.project !== undefined && change.mcpWrite ? { ...view.projects, [change.project]: change.mcpWrite } : view.projects;
  return { ...view, servers, projects };
}

/** Everything `change` would newly allow against `view`, by name; empty when it widens nothing. */
export function cloudMcpPolicyWidens(view: CloudMcpPolicyView, change: CloudMcpPolicyChange): string[] {
  const next = after(view, change);
  const out: string[] = [];
  for (const b of view.servers) {
    const a = next.servers.find((s) => s.id === b.id)!;
    const callable = (s: typeof b, tool: string) => s.enabled && toolListed(s.tools, tool);
    // Every name the policy knows, listed or not: a re-scoped server has no listing yet, and a tool it
    // denied by name is still newly allowed when the list opens (fourth review of #600).
    const named = (s: typeof b) => [...(s.tools.mode === 'all' ? [] : s.tools.tools), ...Object.keys(s.marks)];
    const names = [...new Set([...b.listed.map((t) => t.name), ...named(b), ...named(a)])];
    for (const name of names) {
      const t = b.listed.find((x) => x.name === name);
      // An unlisted tool has no known hint: it counts as changing data unless marked (toolDestructive's fail-closed rule).
      const hint = t ? { destructiveHint: t.destructiveHint, readOnlyHint: t.readOnlyHint } : undefined;
      if (callable(a, name) && !callable(b, name)) out.push(`${name} on ${b.name}`);
      else if (callable(a, name) && toolDestructive(b.marks[name], hint) && !toolDestructive(a.marks[name], hint)) out.push(`${name} on ${b.name} without asking`);
    }
    const later = (s: typeof b) => s.enabled && s.tools.mode !== 'allow';
    if (later(a) && !later(b)) out.push(`any tool ${b.name} adds later`);
    // With no listing, a move to all tools or "all but" (from a narrower mode) may admit tools nobody has seen: always confirmed.
    else if (b.listed.length === 0 && later(a) && b.tools.mode !== 'all' && a.tools.mode !== b.tools.mode) out.push(`tools ${b.name} has not listed yet`);
  }
  for (const [project, mode] of Object.entries(next.projects)) {
    const before = view.projects[project] ?? 'ask';
    if (RANK[mode] > RANK[before]) out.push(`tools that change data in ${projectLabel(project)}, ${mode === 'allow' ? 'without asking' : 'after asking'}`);
  }
  return out;
}

/** Does the person's confirmation name exactly what `change` widens against the current policy? */
export function policyConfirmationMatches(view: CloudMcpPolicyView, change: CloudMcpPolicyChange, confirmed: PolicyConfirmation | null | undefined): boolean {
  if (!confirmed || typeof confirmed.base !== 'string' || !Array.isArray(confirmed.widens) || confirmed.base !== view.version) return false;
  const want = cloudMcpPolicyWidens(view, change).sort();
  const got = [...confirmed.widens].map(String).sort();
  return want.length === got.length && want.every((w, i) => w === got[i]);
}
