/**
 * A run gets no more than its spec names
 * (docs/system/cloud-automations-prompts.md), and no shipped host lists
 * `prompt-automations` yet. All data is made up.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { PROMPT_AUTOMATIONS_FEATURE } from '../automation/prompt-types.js';
import { pushSecrets } from '../client/client-flows.js';
import { until } from '../testing/cloud-stack.js';
import { serverItem } from '../testing/mcp-env.js';
import { HOUR, promptRig, type PromptRig } from '../testing/prompt-run-rig.js';
import { USES_NOTHING } from '../testing/run-uses-fixture.js';
import { shippedHostLists } from './host-options.js';
import { promptStore } from './host-prompt-automation-store.js';
import type { VaultItem } from './host-store.js';
import { releasableItems } from './launch-release.js';

let open: PromptRig | null = null;
afterEach(async () => {
  await open?.close();
  open = null;
});

describe('no shipped host runs prompt automations', () => {
  it('is not listed', () => {
    expect(shippedHostLists()).not.toContain(PROMPT_AUTOMATIONS_FEATURE);
  });
});

/** A run's workspace, with two keys of this project, one shared with every project and two MCP servers there to be given. */
async function made() {
  const r = (open = await promptRig());
  const spec = r.spec();
  const secret = (project: string, name: string) => ({ id: `env:${project || 'all'}:${name}`, project, name, kind: 'env' as const, version: 1, value: 'made-up', cloudOnly: true, cloudOnlyConfirmed: true });
  await pushSecrets(r.mac, [
    secret(spec.project!.projectId, 'WIDGET_TOKEN'),
    secret(spec.project!.projectId, 'GADGET_TOKEN'),
    secret('', 'SHARED_TOKEN'),
    serverItem('srv-1', '', 'https://issues.example.com/mcp', 'made-up'),
    serverItem('srv-2', '', 'https://stock.example.com/mcp', 'made-up'),
  ]);
  r.behave = (stand, op) => stand.turn(op, 'running');
  expect((await r.put(spec)).result).toMatchObject({ ready: true });
  r.pass(2 * HOUR);
  await until(() => r.ops().length === 1, 5000, 'the run sent');
  const [machine] = [...r.stands.values()];
  const launch = async () => {
    const got = await machine!.launchEnv(spec.agent);
    return { keys: Object.keys(got.env).filter((name) => name.endsWith('_TOKEN') && name !== 'GH_TOKEN' && name !== 'GITHUB_TOKEN' && name !== 'CLAUDE_CODE_OAUTH_TOKEN').sort(), mcp: got.mcpServers.map((s) => s.id) };
  };
  /**
   * The approval a run would need those for: held, though this host cannot run
   * it yet. Put straight into the store, so the machine stays to be asked.
   */
  const approve = (uses: { projectKeys?: string[]; mcp?: string[] }, over = {}) =>
    promptStore(r.stack.host).apply(r.putCommand(r.spec({ uses: { ...USES_NOTHING, ...uses, network: { mode: 'sealed', hosts: [] } }, ...over })));
  return { r, spec, launch, approve };
}

describe('what a launch in a run’s workspace gets', () => {
  it('is no project key and no MCP server where the spec names none', async () => {
    const { r, launch } = await made();
    expect(await launch()).toEqual({ keys: [], mcp: [] });

    // Both are there to be given: a launch that is not an automation's run gets them.
    const row = r.rows()[0]!;
    const vault = r.stack.host.store.vault().items as VaultItem[];
    expect(Object.keys(releasableItems(vault, { ...row, promptAutomation: undefined }, 'claude', new Set(), false).env)).toEqual(expect.arrayContaining(['WIDGET_TOKEN', 'GADGET_TOKEN', 'SHARED_TOKEN']));
    const offered = await r.stack.host.mcp.beginLaunch({ workspace: 'ws_control', launch: 'ln_control', project: row.project });
    expect(offered.servers).toHaveLength(2);
    offered.end();
  });

  it('is exactly the keys and servers the spec names', async () => {
    const { launch, approve } = await made();
    approve({ projectKeys: ['WIDGET_TOKEN', 'SHARED_TOKEN', 'NOT_HELD_TOKEN'], mcp: ['srv-2', 'srv-9'] });
    expect(await launch()).toEqual({ keys: ['SHARED_TOKEN', 'WIDGET_TOKEN'], mcp: ['srv-2'] });
  });

  it('is nothing once the approval names another project than the workspace is of', async () => {
    const { launch, approve } = await made();
    approve({ projectKeys: ['WIDGET_TOKEN', 'SHARED_TOKEN'], mcp: ['srv-1'] }, { project: { projectId: 'proj_2', repo: 'example/gadgets', path: null } });
    expect(await launch()).toEqual({ keys: [], mcp: [] });
  });

  it('is nothing once the approval is gone', async () => {
    const { r, launch, approve } = await made();
    approve({ projectKeys: ['WIDGET_TOKEN'], mcp: ['srv-1'] });
    promptStore(r.stack.host).apply({ cmd: 'prompt-remove', id: 'morning-notes', at: r.now() + 1 });
    expect(await launch()).toEqual({ keys: [], mcp: [] });
  });
});
