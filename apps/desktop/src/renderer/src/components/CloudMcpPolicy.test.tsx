import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CloudMcpPolicyView } from '@sideboard-ai/core';
import { applyPolicyChange, CloudMcpPolicyPanel, LATER_TOOLS, markChange, policyProjects, toolCheckChange, toolModeChange } from './CloudMcpPolicy';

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
};

describe('Settings → Cloud → MCP servers in your cloud (S3, second review #5)', () => {
  it('shows each server’s switch, tool list, listed tools with their hints and marks, and each project’s mode', () => {
    const html = renderToStaticMarkup(createElement(CloudMcpPolicyPanel, { view, busy: false, message: null, onChange: () => {} }));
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
    expect(toolModeChange(denying, 'allow')).toEqual({ change: { serverId: 'srv-a', tools: { mode: 'allow', tools: ['list_issues', 'close_issue'] } }, widens: [] });
    const allowing = { ...denying, tools: { mode: 'allow' as const, tools: ['list_issues'] } };
    // Back to deny: the same listed tools stay out; tools the server adds later would come in, which is named.
    expect(toolModeChange(allowing, 'deny')).toEqual({ change: { serverId: 'srv-a', tools: { mode: 'deny', tools: ['close_issue', 'delete_issue'] } }, widens: [LATER_TOOLS] });
    // To "all": what it widens, by name.
    expect(toolModeChange(denying, 'all').widens).toEqual(['delete_issue']);
    expect(toolModeChange(allowing, 'all').widens).toEqual(['close_issue', 'delete_issue', LATER_TOOLS]);
    // Narrowing needs no confirmation.
    const open = { ...denying, tools: { mode: 'all' as const } };
    expect(toolModeChange(open, 'allow').widens).toEqual([]);
    expect(toolModeChange(open, 'deny')).toEqual({ change: { serverId: 'srv-a', tools: { mode: 'deny', tools: [] } }, widens: [] });
  });

  it('asks before a widening, naming what it allows (follow-up review, 5a)', () => {
    const { change, widens } = toolModeChange(view.servers[0]!, 'all');
    const html = renderToStaticMarkup(
      createElement(CloudMcpPolicyPanel, { view, busy: false, message: null, onChange: () => {}, confirming: { serverId: 'srv-a', change, widens } }),
    );
    expect(html).toContain('This allows delete_issue.');
    expect(html).toContain('>Allow them<');
    expect(html).toContain('>Cancel<');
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
      send: async (c: unknown) => (events.push(`send:${JSON.stringify(c)}`), { ok: true, message: 'Saved.' }),
      reload: () => (events.push('reload'), reloaded),
    };
    const first = applyPolicyChange({ serverId: 'srv-a', tools: { mode: 'deny', tools: ['a', 'b'] } }, deps);
    await new Promise((r) => setTimeout(r, 10));
    // A second checkbox edit while the first has not reloaded: dropped, and still locked.
    await applyPolicyChange({ serverId: 'srv-a', tools: { mode: 'deny', tools: ['a'] } }, deps);
    expect(events).toEqual(['busy:true', 'send:{"serverId":"srv-a","tools":{"mode":"deny","tools":["a","b"]}}', 'reload']);
    landReload();
    await first;
    expect(events.at(-1)).toBe('busy:false');
    expect(inFlight.current).toBe(false);
  });
});
