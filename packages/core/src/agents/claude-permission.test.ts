import { describe, expect, it } from 'vitest';
import { AgentRpcServer } from '../agent-rpc/server.js';
import { claudePermissionResult } from './claude-permission.js';

describe('claudePermissionResult', () => {
  it('does not ask while plan mode is on', async () => {
    const result = await claudePermissionResult({
      permissionMode: 'plan',
      threadId: 't1',
      toolName: 'Edit',
      toolInput: {},
      options: {},
      call: async () => {
        throw new Error('should not ask');
      },
    });
    expect(result.behavior).toBe('deny');
  });

  it('returns the user allow decision from permission.ask', async () => {
    const result = await claudePermissionResult({
      permissionMode: 'acceptEdits',
      threadId: 't1',
      toolName: 'Edit',
      toolInput: { file_path: '/Users/me/.claude/skills/review/SKILL.md' },
      options: { blockedPath: '/Users/me/.claude/skills/review/SKILL.md', title: 'Edit skill' },
      call: async (method, params) => {
        expect(method).toBe('permission.ask');
        expect(params).toMatchObject({
          threadId: 't1',
          toolName: 'Edit',
          blockedPath: '/Users/me/.claude/skills/review/SKILL.md',
        });
        return { behavior: 'allow', decisionClassification: 'user_temporary' };
      },
    });
    expect(result).toEqual({ behavior: 'allow', decisionClassification: 'user_temporary' });
  });

  it('approves an MCP tool in full autonomy without asking', async () => {
    const result = await claudePermissionResult({
      permissionMode: 'bypassPermissions',
      threadId: 't1',
      toolName: 'mcp__gmail__search',
      toolInput: { q: 'today' },
      options: {},
      call: async () => {
        throw new Error('should not ask');
      },
    });
    expect(result).toEqual({
      behavior: 'allow',
      decisionClassification: 'user_permanent',
      updatedPermissions: [
        {
          type: 'addRules',
          behavior: 'allow',
          destination: 'session',
          rules: [{ toolName: 'mcp__gmail' }, { toolName: 'mcp__gmail__*' }],
        },
      ],
    });
  });

  it('does not ask again for a claude.ai connector set to always allow', async () => {
    const result = await claudePermissionResult({
      permissionMode: 'acceptEdits',
      threadId: 't1',
      toolName: 'mcp__claude_ai_Notion__search',
      toolInput: { query: 'notes' },
      mcpServer: 'claude.ai Notion',
      mcpServerSource: 'claudeai',
      options: {},
      call: async () => {
        throw new Error('should not ask');
      },
    });
    expect(result).toEqual({
      behavior: 'allow',
      decisionClassification: 'user_permanent',
      updatedPermissions: [
        {
          type: 'addRules',
          behavior: 'allow',
          destination: 'session',
          rules: [{ toolName: 'mcp__claude_ai_Notion' }, { toolName: 'mcp__claude_ai_Notion__*' }],
        },
      ],
    });
  });

  it('still asks when the connector is set to ask each time', async () => {
    const result = await claudePermissionResult({
      permissionMode: 'acceptEdits',
      threadId: 't1',
      toolName: 'mcp__claude_ai_Notion__search',
      toolInput: { query: 'notes' },
      mcpServer: 'claude.ai Notion',
      mcpServerSource: 'claudeai',
      options: {
        decisionReason: 'Your organization requires approval for this tool',
        decisionReasonType: 'other',
      },
      call: async () => ({ behavior: 'deny', message: 'no' }),
    });
    expect(result.behavior).toBe('deny');
  });

  it('still asks for a user MCP server that is not a claude.ai connector', async () => {
    let asked = false;
    const result = await claudePermissionResult({
      permissionMode: 'acceptEdits',
      threadId: 't1',
      toolName: 'mcp__gmail__search',
      toolInput: {},
      mcpServer: 'gmail',
      options: {},
      call: async () => {
        asked = true;
        return { behavior: 'deny', message: 'no' };
      },
    });
    expect(asked).toBe(true);
    expect(result.behavior).toBe('deny');
  });

  it('asks for a claude.ai connector served through the Sideboard loopback', async () => {
    let asked = false;
    const result = await claudePermissionResult({
      permissionMode: 'acceptEdits',
      threadId: 't1',
      toolName: 'mcp__claude_ai_Gmail__send_email',
      toolInput: {},
      mcpServer: 'claude_ai_Gmail',
      mcpServerSource: 'dynamic',
      options: {},
      call: async () => {
        asked = true;
        return { behavior: 'deny', message: 'no' };
      },
    });
    expect(asked).toBe(true);
    expect(result.behavior).toBe('deny');
  });

  it.each(['plan', 'acceptEdits', 'bypassPermissions'])(
    'allows ask-user tools without a permission prompt in %s',
    async (permissionMode) => {
      for (const toolName of ['AskUserQuestion', 'ask_user', 'mcp__sideboard__ask_user']) {
        const result = await claudePermissionResult({
          permissionMode,
          threadId: 't1',
          toolName,
          toolInput: { questions: [{ question: 'Which API?', options: [{ label: 'A' }] }] },
          options: { requiresUserInteraction: true, displayName: 'AskUser' },
          call: async () => {
            throw new Error('should not ask');
          },
        });
        expect(result).toEqual({
          behavior: 'allow',
          decisionClassification: 'user_permanent',
        });
      }
    },
  );

  describe('full autonomy (bypassPermissions)', () => {
    const neverAsk = async (): Promise<never> => {
      throw new Error('should not ask');
    };

    it.each<[string, string, Record<string, unknown>, Record<string, unknown>]>([
      [
        'a safety check',
        'Bash',
        { command: 'rm -rf build' },
        {
          decisionReason: 'Dangerous rm operation',
          decisionReasonType: 'safetyCheck',
        },
      ],
      [
        'a path outside the worktree',
        'Bash',
        { command: 'git -C /Users/me/Projects/app log --oneline -5' },
        {
          blockedPath: '/Users/me/Projects/app',
          decisionReason: 'Path is outside allowed working directories',
          decisionReasonType: 'workingDir',
        },
      ],
      [
        'a tool that requires user interaction',
        'Bash',
        { command: 'git log' },
        { requiresUserInteraction: true },
      ],
      ['a plain ask', 'Edit', { file_path: '/Users/me/.claude/x.md' }, {}],
    ])('allows %s without asking', async (_label, toolName, toolInput, options) => {
      const result = await claudePermissionResult({
        permissionMode: 'bypassPermissions',
        threadId: 't1',
        toolName,
        toolInput,
        options,
        call: neverAsk,
      });
      expect(result).toEqual({ behavior: 'allow', decisionClassification: 'user_temporary' });
    });

    it.each<[string, Record<string, unknown>]>([
      ['matched ask rule', { matchedAskRule: { source: 'userSettings', toolName: 'Bash' } }],
      ['rule decision', { decisionReasonType: 'rule' }],
    ])('still asks when the person wrote an ask rule (%s)', async (_label, options) => {
      let asked = false;
      const result = await claudePermissionResult({
        permissionMode: 'bypassPermissions',
        threadId: 't1',
        toolName: 'Bash',
        toolInput: { command: 'git push' },
        options,
        call: async () => {
          asked = true;
          return { behavior: 'deny', message: 'no' };
        },
      });
      expect(asked).toBe(true);
      expect(result.behavior).toBe('deny');
    });

    it('still asks when the person wrote an ask rule for an MCP tool', async () => {
      let asked = false;
      const result = await claudePermissionResult({
        permissionMode: 'bypassPermissions',
        threadId: 't1',
        toolName: 'mcp__gmail__send',
        toolInput: { to: 'a@example.com' },
        mcpServer: 'gmail',
        options: { matchedAskRule: { source: 'userSettings', toolName: 'mcp__gmail__send' } },
        call: async () => {
          asked = true;
          return { behavior: 'deny', message: 'no' };
        },
      });
      expect(asked).toBe(true);
      expect(result.behavior).toBe('deny');
    });
  });

  it('plan mode denies a safety-check Bash ask without asking', async () => {
    const result = await claudePermissionResult({
      permissionMode: 'plan',
      threadId: 't1',
      toolName: 'Bash',
      toolInput: { command: 'rm -rf build' },
      options: { decisionReasonType: 'safetyCheck', requiresUserInteraction: true },
      call: async () => {
        throw new Error('should not ask');
      },
    });
    expect(result.behavior).toBe('deny');
  });

  it('default autonomy still asks for a Bash safety check', async () => {
    let asked = false;
    const result = await claudePermissionResult({
      permissionMode: 'acceptEdits',
      threadId: 't1',
      toolName: 'Bash',
      toolInput: { command: 'git -C /Users/me/Projects/app log' },
      options: {
        blockedPath: '/Users/me/Projects/app',
        decisionReasonType: 'safetyCheck',
      },
      call: async () => {
        asked = true;
        return { behavior: 'allow', decisionClassification: 'user_temporary' };
      },
    });
    expect(asked).toBe(true);
    expect(result).toEqual({ behavior: 'allow', decisionClassification: 'user_temporary' });
  });
});

describe('claudePermissionResult over Agent RPC', () => {
  /** `closed` resolves when the server sees the ask's connection go away. */
  async function askServer(answer: () => Promise<unknown>) {
    let asked = () => {};
    let gone = () => {};
    const received = new Promise<void>((resolve) => (asked = resolve));
    const closed = new Promise<void>((resolve) => (gone = resolve));
    const server = new AgentRpcServer({
      handlers: {
        'permission.ask': async (_params, ctx) => {
          ctx.signal?.addEventListener('abort', () => gone(), { once: true });
          asked();
          return answer();
        },
      },
    });
    await server.listen({ port: 0 });
    const rpc = { url: server.url!, authToken: server.metadata!.authToken };
    return { server, rpc, received, closed };
  }

  const ask = (rpc: { url: string; authToken: string }, signal?: AbortSignal) =>
    claudePermissionResult({
      permissionMode: 'acceptEdits',
      threadId: 't1',
      toolName: 'Edit',
      toolInput: {},
      options: { signal },
      rpc,
    });

  // An open socket keeps the runner process, and so the turn, alive.
  it('closes its connection once answered', async () => {
    const { server, rpc, closed } = await askServer(async () => ({ behavior: 'allow' }));
    try {
      expect(await ask(rpc)).toMatchObject({ behavior: 'allow' });
      await closed;
    } finally {
      await server.close();
    }
  });

  it('closes its connection when the ask is cancelled', async () => {
    const { server, rpc, received, closed } = await askServer(() => new Promise(() => {}));
    try {
      const abort = new AbortController();
      const result = ask(rpc, abort.signal);
      await received;
      abort.abort();
      expect(await result).toMatchObject({ behavior: 'deny', message: 'The turn was cancelled.' });
      await closed;
    } finally {
      await server.close();
    }
  });
});
