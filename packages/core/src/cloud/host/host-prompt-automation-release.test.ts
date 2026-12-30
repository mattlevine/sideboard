/**
 * The host lists `prompt-automations` only once a run gets no more than its
 * spec names (docs/system/cloud-automations-prompts.md). All data is made up.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { PROMPT_AUTOMATIONS_FEATURE } from '../automation/prompt-types.js';
import { pushSecrets } from '../client/client-flows.js';
import { until } from '../testing/cloud-stack.js';
import { serverItem } from '../testing/mcp-env.js';
import { HOUR, promptRig, type PromptRig } from '../testing/prompt-run-rig.js';
import { RECORD_LAUNCH } from '../workspace/run-folder-wire.js';
import type { VaultItem } from './host-store.js';
import { shippedHostLists } from './host-options.js';
import { releasableItems } from './launch-release.js';

let open: PromptRig | null = null;
afterEach(async () => {
  await open?.close();
  open = null;
});

describe('a run whose spec names no project key and no MCP server', () => {
  it('gets neither, or the host does not list prompt automations', async () => {
    const r = (open = await promptRig());
    const spec = r.spec();
    expect(spec.uses).toMatchObject({ projectKeys: [], mcp: [] });
    // A key of this project, and one shared with every project.
    const secret = (project: string, name: string) => ({ id: `env:${project || 'all'}:${name}`, project, name, kind: 'env' as const, version: 1, value: 'made-up', cloudOnly: true, cloudOnlyConfirmed: true });
    const names = ['WIDGET_TOKEN', 'SHARED_TOKEN'];
    await pushSecrets(r.mac, [
      secret(spec.project!.projectId, names[0]!),
      secret('', names[1]!),
      serverItem('srv-1', '', 'https://issues.example.com/mcp', 'made-up'),
    ]);
    r.behave = (stand, op) => stand.turn(op, 'running');
    expect((await r.put(spec)).result).toMatchObject({ ready: true });
    r.pass(2 * HOUR);
    await until(() => r.ops().length === 1, 5000, 'the run sent');
    const [machine] = [...r.stands.values()];
    // No record launch until the host has asked for one (run-folder-wire.ts).
    await expect(machine!.launchEnv(RECORD_LAUNCH)).rejects.toThrow('another harness');
    const launch = await machine!.launchEnv(spec.agent);

    // Both are there to be given: a launch that is not an automation's run gets them.
    const row = r.rows()[0]!;
    const vault = r.stack.host.store.vault().items as VaultItem[];
    expect(Object.keys(releasableItems(vault, { ...row, promptAutomation: undefined }, 'claude', new Set(), false).env)).toEqual(expect.arrayContaining(names));
    const offered = await r.stack.host.mcp.beginLaunch({ workspace: 'ws_control', launch: 'ln_control', project: row.project });
    expect(offered.servers).toHaveLength(1);
    offered.end();

    const unenforced = {
      projectKeys: names.some((name) => name in launch.env),
      mcp: launch.mcpServers.length > 0,
    };
    if (unenforced.projectKeys || unenforced.mcp) expect(shippedHostLists()).not.toContain(PROMPT_AUTOMATIONS_FEATURE);
  });
});
