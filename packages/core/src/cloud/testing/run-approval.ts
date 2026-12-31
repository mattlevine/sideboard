/**
 * The approval a host holds for a run's workspace, put straight into its store:
 * what decides which project keys and MCP servers a launch there gets. All data
 * is made up.
 */
import { signSet } from '../automation/grant.js';
import { promptVersionOf, signPromptSpec } from '../automation/prompt-spec.js';
import type { PromptAutomationSpec } from '../automation/prompt-types.js';
import type { CloudClient } from '../client/cloud-client.js';
import { promptStore } from '../host/host-prompt-automation-store.js';
import type { CloudStack } from './cloud-stack.js';
import { USES_NOTHING } from './run-uses-fixture.js';

export function holdApproval(stack: CloudStack, mac: CloudClient, opts: { id: string; projectId: string; projectKeys?: string[]; mcp?: string[]; at?: number }): void {
  const spec: PromptAutomationSpec = {
    v: 2,
    uses: { ...USES_NOTHING, projectKeys: opts.projectKeys ?? [], mcp: opts.mcp ?? [], network: { mode: 'sealed', hosts: [] } },
    id: opts.id,
    name: 'Morning notes',
    when: { kind: 'every', every: '2h' },
    prompt: 'Summarize yesterday’s commits.',
    attachments: [],
    chatId: null,
    project: { projectId: opts.projectId, repo: 'example/widgets', path: null },
    agent: 'claude',
    model: null,
    effort: null,
    fast: null,
    planMode: null,
    autonomy: null,
    archiveChat: false,
    home: '/Users/alex',
  };
  const host = stack.host.identity.publicKey;
  const at = opts.at ?? 1;
  const approval = signPromptSpec(mac.device, { spec, host, at });
  const set = signSet(mac.device, { id: spec.id, version: promptVersionOf(spec, []), host, at });
  promptStore(stack.host).apply({ cmd: 'prompt-put', approval, set, files: [], keys: {}, paused: false });
}
