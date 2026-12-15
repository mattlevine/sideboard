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
    for (const t of b.listed) {
      const hint = { destructiveHint: t.destructiveHint, readOnlyHint: t.readOnlyHint };
      if (callable(a, t.name) && !callable(b, t.name)) out.push(`${t.name} on ${b.name}`);
      else if (callable(a, t.name) && toolDestructive(b.marks[t.name], hint) && !toolDestructive(a.marks[t.name], hint)) out.push(`${t.name} on ${b.name} without asking`);
    }
    const later = (s: typeof b) => s.enabled && s.tools.mode !== 'allow';
    if (later(a) && !later(b)) out.push(`any tool ${b.name} adds later`);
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
