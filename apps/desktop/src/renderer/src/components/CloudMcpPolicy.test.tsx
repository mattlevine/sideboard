import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CloudMcpPolicyView } from '@sideboard-ai/core';
import { CloudMcpPolicyPanel, markChange, policyProjects, toolCheckChange, toolModeChange } from './CloudMcpPolicy';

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
    expect(toolModeChange(a, 'allow')).toEqual({ serverId: 'srv-a', tools: { mode: 'allow', tools: ['list_issues', 'close_issue', 'delete_issue'] } });
    expect(toolModeChange(a, 'deny')).toEqual({ serverId: 'srv-a', tools: { mode: 'deny', tools: [] } });
    expect(toolModeChange(a, 'all')).toEqual({ serverId: 'srv-a', tools: { mode: 'all' } });
    expect(toolCheckChange(a, 'close_issue', true)).toEqual({ serverId: 'srv-a', tools: { mode: 'deny', tools: ['delete_issue', 'close_issue'] } });
    expect(toolCheckChange(a, 'delete_issue', false)).toEqual({ serverId: 'srv-a', tools: { mode: 'deny', tools: [] } });
    expect(toolCheckChange(view.servers[1]!, 'x', true)).toBeNull();
    expect(markChange(a, 'close_issue', null)).toEqual({ serverId: 'srv-a', marks: { close_issue: null } });
    expect(policyProjects(view)).toEqual(['/repos/alpha']);
  });
});
