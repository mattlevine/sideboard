import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  listed: false,
  openChat: 'c1' as string | null,
  status: 'idle',
  apps: [] as Array<{ id: string; tool: string }>,
}));

vi.mock('../mcp-ui/host.js', () => ({
  getMcpUiHost: () => ({
    hasListedServerFor: () => state.listed,
    viewForTool: async () => {
      state.listed = true;
      return null;
    },
  }),
}));
vi.mock('./phone-chats.js', () => ({
  readPhoneThread: (id: string) => ({
    id,
    agent: 'claude',
    status: state.status,
    repoPath: '/repo',
    worktreePath: '/repo/wt',
    messages: [],
  }),
}));
vi.mock('./phone-live.js', () => ({
  emitControl: (opts: { onOutbound: (msg: unknown) => void }, control: unknown) => opts.onOutbound(control),
  getPhoneOpenChat: () => state.openChat,
  phoneError: (err: unknown) => String(err),
}));
vi.mock('./phone-transcript.js', () => ({
  listPhoneMessages: () => [{ role: 'agent', text: '', apps: state.apps }],
}));

const { dispatchPhoneMcpUi, notePhoneOpenedApps } = await import('./phone-mcp-ui-listen.js');

const lookup = { op: 'mcp-ui', chatId: 'c1', reqId: 'r1', tool: 'mcp__claude_ai_Scholar_MCP__list_courses', callId: 't0' };
const first4 = ['t0', 't1', 't2', 't3'].map((id) => ({ id, tool: 'x' }));

async function run(): Promise<string[]> {
  const republished: string[] = [];
  dispatchPhoneMcpUi(lookup as never, { onOutbound: () => undefined }, (id) => republished.push(id));
  await new Promise((resolve) => setTimeout(resolve, 0));
  return republished;
}

describe('dispatchPhoneMcpUi', () => {
  beforeEach(() => {
    state.listed = false;
    state.openChat = 'c1';
    state.status = 'idle';
    state.apps = first4;
    notePhoneOpenedApps('c1', [{ role: 'agent', text: '', apps: first4 }]);
  });

  it('sends the open chat again when a first listing changes which tools get cards', async () => {
    state.apps = ['t1', 't2', 't6', 't7'].map((id) => ({ id, tool: 'x' }));
    expect(await run()).toEqual(['c1']);
  });

  it('does not send it again when the refs did not change, the server was already listed, or the chat moved on', async () => {
    expect(await run()).toEqual([]);
    state.apps = [];
    state.listed = true;
    expect(await run()).toEqual([]);
    state.listed = false;
    state.openChat = 'other';
    expect(await run()).toEqual([]);
    state.openChat = 'c1';
    state.status = 'running';
    expect(await run()).toEqual([]);
  });
});
