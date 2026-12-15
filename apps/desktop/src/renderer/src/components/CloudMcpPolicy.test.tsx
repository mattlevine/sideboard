import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CloudMcpPolicyView } from '@sideboard-ai/core';
import { cloudMcpPolicyWidens } from '@sideboard/mcp-policy-widen';
import {
  applyPolicyChange,
  CloudMcpPolicyPanel,
  markChange,
  planChange,
  policyProjects,
  reconcilePrompt,
  requestPolicyChange,
  toolCheckChange,
  toolModeChange,
  type PolicyPrompt,
} from './CloudMcpPolicy';

const view: CloudMcpPolicyView = {
  servers: [
    {
      id: 'srv-a',
      name: 'issues',
      project: '/repos/alpha',
      enabled: true,
      tools: { mode: 'deny', tools: ['delete_issue'] },
      marks: { close_issue: 'destructive' },
      listed: [
        { name: 'list_issues', destructiveHint: false, readOnlyHint: true },
        { name: 'close_issue', destructiveHint: false, readOnlyHint: false },
        { name: 'delete_issue', destructiveHint: true, readOnlyHint: false },
      ],
    },
    { id: 'srv-b', name: 'docs', project: '', enabled: false, tools: { mode: 'all' }, marks: {}, listed: [] },
  ],
  projects: { '/repos/alpha': 'never' },
  version: 'v1',
};

const panel = (props: Partial<Parameters<typeof CloudMcpPolicyPanel>[0]> = {}) =>
  renderToStaticMarkup(
    createElement(CloudMcpPolicyPanel, { view, busy: false, message: null, prompt: null, onRequest: () => {}, onConfirm: () => {}, onCancel: () => {}, ...props }),
  );

describe('Settings → Cloud → MCP servers in your cloud (S3, second review #5)', () => {
  it('shows each server’s switch, tool list, listed tools with their hints and marks, and each project’s mode', () => {
    const html = panel();
    expect(html).toContain('MCP servers in your cloud');
    expect(html).toContain('aria-label="issues on in your cloud"');
    expect(html).toMatch(/role="switch" aria-checked="true" aria-label="issues on in your cloud"/);
    expect(html).toMatch(/aria-checked="false" aria-label="docs on in your cloud"/);
    expect(html).toContain('All but the checked tools');
    for (const tool of ['list_issues', 'close_issue', 'delete_issue']) expect(html).toContain(`aria-label="When ${tool} is called"`);
    expect(html).toContain('server says: changes data');
    expect(html).toContain('server says: read-only');
    expect(html).toContain('Changes data: ask');
    expect(html).toContain('Its tools show here after an agent in a cloud workspace lists them.');
    expect(html).toContain('Tools that change data, per project');
    expect(html).toContain('id="mcp-write-/repos/alpha"');
  });

  it('builds each change the panel sends', () => {
    const a = view.servers[0]!;
    expect(toolCheckChange(a, 'close_issue', true)).toEqual({ serverId: 'srv-a', tools: { mode: 'deny', tools: ['delete_issue', 'close_issue'] } });
    expect(toolCheckChange(a, 'delete_issue', false)).toEqual({ serverId: 'srv-a', tools: { mode: 'deny', tools: [] } });
    expect(toolCheckChange(view.servers[1]!, 'x', true)).toBeNull();
    expect(markChange(a, 'close_issue', null)).toEqual({ serverId: 'srv-a', marks: { close_issue: null } });
    expect(policyProjects(view)).toEqual(['/repos/alpha']);
  });

  it('keeps today’s permissions across a mode change: a denied tool stays out of the allow list (follow-up review, 5a)', () => {
    const denying = view.servers[0]!; // deny [delete_issue]
    expect(toolModeChange(denying, 'allow')).toEqual({ serverId: 'srv-a', tools: { mode: 'allow', tools: ['list_issues', 'close_issue'] } });
    const allowing = { ...denying, tools: { mode: 'allow' as const, tools: ['list_issues'] } };
    expect(toolModeChange(allowing, 'deny')).toEqual({ serverId: 'srv-a', tools: { mode: 'deny', tools: ['close_issue', 'delete_issue'] } });
    const open = { ...denying, tools: { mode: 'all' as const } };
    expect(toolModeChange(open, 'deny')).toEqual({ serverId: 'srv-a', tools: { mode: 'deny', tools: [] } });
  });

  it('names exactly what a change newly allows, with the same function main checks against (third review, #2)', () => {
    const allowing: CloudMcpPolicyView = { ...view, servers: [{ ...view.servers[0]!, tools: { mode: 'allow', tools: ['list_issues'] } }, view.servers[1]!] };
    expect(cloudMcpPolicyWidens(view, toolModeChange(view.servers[0]!, 'all'))).toEqual(['delete_issue on issues']);
    expect(cloudMcpPolicyWidens(allowing, toolModeChange(allowing.servers[0]!, 'all'))).toEqual(['close_issue on issues', 'delete_issue on issues', 'any tool issues adds later']);
    expect(cloudMcpPolicyWidens(allowing, toolModeChange(allowing.servers[0]!, 'deny'))).toEqual(['any tool issues adds later']);
    expect(cloudMcpPolicyWidens(view, { serverId: 'srv-b', enabled: true })).toEqual(['any tool docs adds later']);
    expect(cloudMcpPolicyWidens(view, markChange(view.servers[0]!, 'close_issue', 'safe'))).toEqual(['close_issue on issues without asking']);
    expect(cloudMcpPolicyWidens(view, { project: '/repos/alpha', mcpWrite: 'ask' })).toEqual(['tools that change data in alpha, after asking']);
    // Narrowing widens nothing.
    expect(cloudMcpPolicyWidens(view, toolModeChange(view.servers[0]!, 'allow'))).toEqual([]);
    expect(cloudMcpPolicyWidens(view, toolCheckChange(view.servers[0]!, 'close_issue', true)!)).toEqual([]);
    expect(cloudMcpPolicyWidens(view, { serverId: 'srv-a', enabled: false })).toEqual([]);
  });

  it('names denied tools as newly allowed when the server has not listed its tools, as after a re-scope (fourth review, #1)', () => {
    const unlisted: CloudMcpPolicyView = { ...view, servers: [{ ...view.servers[0]!, listed: [], marks: {} }, view.servers[1]!] };
    const srv = unlisted.servers[0]!; // deny [delete_issue], nothing listed
    expect(cloudMcpPolicyWidens(unlisted, { serverId: 'srv-a', tools: { mode: 'all' } })).toEqual(['delete_issue on issues', 'tools issues has not listed yet']);
    expect(cloudMcpPolicyWidens(unlisted, toolCheckChange(srv, 'delete_issue', false)!)).toEqual(['delete_issue on issues']);
    // Off an allow list: a name that was not on it comes in by name; with no listing, "all but" is a widening too.
    const only = { ...unlisted, servers: [{ ...srv, tools: { mode: 'allow' as const, tools: ['list_issues'] } }] };
    expect(cloudMcpPolicyWidens(only, { serverId: 'srv-a', tools: { mode: 'deny', tools: ['close_issue'] } })).toEqual(['any tool issues adds later']);
    expect(cloudMcpPolicyWidens(only, { serverId: 'srv-a', tools: { mode: 'allow', tools: ['list_issues', 'close_issue'] } })).toEqual(['close_issue on issues']);
    // Narrowing with no listing is still no widening.
    expect(cloudMcpPolicyWidens(unlisted, toolCheckChange(srv, 'close_issue', true)!)).toEqual([]);
    expect(planChange(unlisted, { serverId: 'srv-a', tools: { mode: 'all' } })).toHaveProperty('confirm');
  });

  it('never sends a widening without the person’s Allow; everything else goes with an empty confirmation (third review, #2)', () => {
    const opened: PolicyPrompt[] = [];
    const sent: PolicyPrompt[] = [];
    const deps = { openPrompt: (p: PolicyPrompt) => opened.push(p), apply: (p: PolicyPrompt) => sent.push(p) };
    requestPolicyChange(view, toolModeChange(view.servers[0]!, 'all'), deps);
    expect(sent).toEqual([]);
    expect(opened).toEqual([{ serverId: 'srv-a', change: { serverId: 'srv-a', tools: { mode: 'all' } }, confirmed: { base: 'v1', widens: ['delete_issue on issues'] } }]);
    requestPolicyChange(view, { project: '/repos/alpha', mcpWrite: 'allow' }, deps);
    expect(sent).toEqual([]);
    expect(opened[1]).toMatchObject({ serverId: null, confirmed: { widens: ['tools that change data in alpha, without asking'] } });
    requestPolicyChange(view, toolCheckChange(view.servers[0]!, 'close_issue', true)!, deps);
    expect(sent).toEqual([{ serverId: 'srv-a', change: { serverId: 'srv-a', tools: { mode: 'deny', tools: ['delete_issue', 'close_issue'] } }, confirmed: { base: 'v1', widens: [] } }]);
    expect(opened).toHaveLength(2);
  });

  it('closes an open confirmation when the policy changes what it would widen, and keeps it when it doesn’t (third review, #2)', () => {
    const prompt = (planChange(view, toolModeChange(view.servers[0]!, 'all')) as { confirm: PolicyPrompt }).confirm;
    // The person denied close_issue meanwhile: Allow would now restore both, so the prompt naming one closes.
    const denied: CloudMcpPolicyView = { ...view, version: 'v2', servers: [{ ...view.servers[0]!, tools: { mode: 'deny', tools: ['delete_issue', 'close_issue'] } }, view.servers[1]!] };
    expect(reconcilePrompt(prompt, denied)).toBeNull();
    // Another project's mode changed: the widening is the same, so the prompt stays, on the new version.
    const other: CloudMcpPolicyView = { ...view, version: 'v3', projects: { ...view.projects, '/repos/beta': 'never' } };
    expect(reconcilePrompt(prompt, other)).toEqual({ ...prompt, confirmed: { base: 'v3', widens: ['delete_issue on issues'] } });
    expect(reconcilePrompt(prompt, view)).toBe(prompt);
  });

  it('asks before a widening, naming what it allows, with every control locked meanwhile (follow-up review, 5a)', () => {
    const prompt = (planChange(view, toolModeChange(view.servers[0]!, 'all')) as { confirm: PolicyPrompt }).confirm;
    const html = panel({ prompt });
    expect(html).toContain('This allows delete_issue on issues.');
    expect(html).toContain('>Allow them<');
    expect(html).toContain('>Cancel<');
    expect(html).toMatch(/aria-label="issues on in your cloud" disabled=""/);
    expect(html).toMatch(/id="mcp-write-\/repos\/alpha" disabled=""/);
  });

  it('keeps the controls locked until the reload after a change lands, and drops an edit made meanwhile (follow-up review, 5b)', async () => {
    const events: string[] = [];
    let landReload!: () => void;
    const reloaded = new Promise<void>((r) => (landReload = r));
    const inFlight = { current: false };
    const deps = {
      inFlight,
      setBusy: (b: boolean) => events.push(`busy:${b}`),
      setMessage: () => {},
      send: async (c: unknown, confirmed: unknown) => (events.push(`send:${JSON.stringify(c)}:${JSON.stringify(confirmed)}`), { ok: true, message: 'Saved.' }),
      reload: () => (events.push('reload'), reloaded),
    };
    const one = (tools: string[]): PolicyPrompt => ({ serverId: 'srv-a', change: { serverId: 'srv-a', tools: { mode: 'deny', tools } }, confirmed: { base: 'v1', widens: [] } });
    const first = applyPolicyChange(one(['a', 'b']), deps);
    await new Promise((r) => setTimeout(r, 10));
    // A second checkbox edit while the first has not reloaded: dropped, and still locked.
    await applyPolicyChange(one(['a']), deps);
    expect(events).toEqual(['busy:true', 'send:{"serverId":"srv-a","tools":{"mode":"deny","tools":["a","b"]}}:{"base":"v1","widens":[]}', 'reload']);
    landReload();
    await first;
    expect(events.at(-1)).toBe('busy:false');
    expect(inFlight.current).toBe(false);
  });
});
