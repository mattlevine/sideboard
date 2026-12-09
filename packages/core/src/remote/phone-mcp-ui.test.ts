import { describe, expect, it } from 'vitest';
import { McpUiHost } from '../mcp-ui/host.js';
import { MCP_UI_HTML_MAX } from '../mcp-ui/meta.js';
import { mcpAppsAgent } from '../mcp-ui/app-agents.js';
import { PHONE_CONTROL_PREFIX, takePhoneControl } from './phone-chats.js';
import {
  phoneMcpApps,
  phoneMcpToolPayload,
  phoneMcpToolPayloadFromMessages,
  phoneMcpUiView,
} from './phone-mcp-ui.js';
import type { MessagePart } from '../types/thread.js';

const roll: MessagePart = {
  type: 'tool',
  id: 'toolu_1',
  name: 'mcp__dice__roll',
  status: 'done',
  input: { sides: 6 },
  result: '{"n":4}',
};

describe('phoneMcpApps', () => {
  it('keeps finished Claude MCP tools and skips Sideboard tools', () => {
    const parts: MessagePart[] = [
      roll,
      { type: 'tool', id: 's', name: 'mcp__sideboard__ask_user', status: 'done' },
      { type: 'tool', id: 'run', name: 'mcp__dice__roll', status: 'running' },
    ];
    expect(phoneMcpApps('claude', parts)).toEqual([{ id: 'toolu_1', tool: 'mcp__dice__roll' }]);
    expect(phoneMcpApps('cursor', parts)).toEqual([{ id: 'toolu_1', tool: 'mcp__dice__roll' }]);
    expect(phoneMcpApps('brightsy', parts)).toEqual([]);
    const rpcWaits: MessagePart[] = [1, 2, 3, 4].map((i) => ({
      type: 'tool',
      id: `w${i}`,
      name: 'mcp__sideboard_rpc__wait_for_job',
      status: 'done',
    }));
    expect(phoneMcpApps('claude', [...rpcWaits, ...parts])).toEqual([{ id: 'toolu_1', tool: 'mcp__dice__roll' }]);
    expect(
      phoneMcpApps('opencode', [
        { type: 'tool', id: 'o1', name: 'dice_roll', status: 'done' },
        { type: 'tool', id: 'o2', name: 'bash', status: 'done' },
        { type: 'tool', id: 'o3', name: 'present_artifact', status: 'done' },
        { type: 'tool', id: 'o4', name: 'sideboard_ask_user', status: 'done' },
      ]),
    ).toEqual([{ id: 'o1', tool: 'dice_roll' }]);
  });

  it('gives a claude.ai connector reply its card tools, not its first four tools', async () => {
    // Order and card tools as Scholar's dev server returned them in a real chat.
    const names = [
      'list_courses',
      'get_planner',
      'get_next_step',
      'list_course_materials',
      'search_course_material',
      'search_my_notes',
      'show_study_plan',
      'show_concept_map',
    ];
    const cards = new Set(['get_planner', 'get_next_step', 'show_study_plan', 'show_concept_map']);
    const parts: MessagePart[] = names.map((name, i) => ({
      type: 'tool',
      id: `toolu_${i}`,
      name: `mcp__claude_ai_Scholar_MCP__${name}`,
      status: 'done',
    }));
    const host = new McpUiHost({
      entries: () => ({}),
      connectorEntries: async () => ({
        claude_ai_Scholar_MCP: { type: 'claudeai-proxy', id: 'mcpsrv_scholar' },
      }),
      openSession: async () =>
        ({
          listTools: async () =>
            names.map((name) => ({
              name,
              resourceUri: cards.has(name) ? 'ui://scholar/study.html' : null,
              visibility: ['model', 'app'],
            })),
          readResource: async (uri: string) => ({ uri, mimeType: 'text/html;profile=mcp-app', text: '<p>plan</p>' }),
          close: async () => undefined,
        }) as never,
    });
    const dirs = ['/repo', '/repo/.worktrees/a'];
    const knows = (agent: string | undefined, tool: string, projectDirs: string[] | undefined) => {
      const kind = mcpAppsAgent(agent);
      return kind ? host.knownWithoutCard(kind, tool, projectDirs) : false;
    };
    // Before the host has listed Scholar's tools, every connector tool is a candidate.
    expect(phoneMcpApps('claude', parts, dirs, knows).map((app) => app.id)).toEqual([
      'toolu_0',
      'toolu_1',
      'toolu_2',
      'toolu_3',
    ]);
    // One lookup (or Claude's proxy tools/list at turn start) lists them.
    expect(await host.viewForClaudeTool('mcp__claude_ai_Scholar_MCP__show_study_plan', dirs)).toMatchObject({
      server: 'claude_ai_Scholar_MCP',
    });
    expect(phoneMcpApps('claude', parts, dirs, knows)).toEqual([
      { id: 'toolu_1', tool: 'mcp__claude_ai_Scholar_MCP__get_planner' },
      { id: 'toolu_2', tool: 'mcp__claude_ai_Scholar_MCP__get_next_step' },
      { id: 'toolu_6', tool: 'mcp__claude_ai_Scholar_MCP__show_study_plan' },
      { id: 'toolu_7', tool: 'mcp__claude_ai_Scholar_MCP__show_concept_map' },
    ]);
    await host.closeAll();
  });

  it('sends a connector card as large as the desktop host serves', () => {
    const view = {
      server: 'claude_ai_Scholar_MCP',
      tool: 'show_study_plan',
      uri: 'ui://scholar/study.html',
      mimeType: 'text/html;profile=mcp-app',
      // Scholar's single-file bundle is ~897K chars, past the old 700K phone cap.
      html: `<p>${'x'.repeat(897_538)}</p>`,
      csp: "default-src 'none'",
    };
    const payload = { input: { courseId: 'bio' }, resultText: '{"view":"plan"}', isError: false };
    expect(phoneMcpUiView(view, payload)).toMatchObject({
      server: 'claude_ai_Scholar_MCP',
      tool: 'show_study_plan',
      input: { courseId: 'bio' },
      resultText: '{"view":"plan"}',
    });
    expect(phoneMcpUiView({ ...view, html: 'x'.repeat(MCP_UI_HTML_MAX + 1) }, payload)).toBeNull();
    expect(phoneMcpUiView(null, payload)).toBeNull();
  });

  it('reads the matching tool result for the phone frame', () => {
    expect(phoneMcpToolPayload([roll], 'mcp__dice__roll', 'toolu_1')).toEqual({
      input: { sides: 6 },
      resultText: '{"n":4}',
      isError: false,
    });
  });

  it('does not reuse a later call of the same tool', () => {
    const later: MessagePart = { ...roll, id: 'toolu_2', input: { sides: 20 }, result: '{"n":1}' };
    expect(phoneMcpToolPayload([roll, later], 'mcp__dice__roll', 'missing')).toBeNull();
    expect(
      phoneMcpToolPayloadFromMessages(
        [
          { role: 'agent', parts: [roll] },
          { role: 'user' },
          { role: 'agent', parts: [later] },
        ],
        'mcp__dice__roll',
        'toolu_1',
      ),
    ).toEqual({ input: { sides: 6 }, resultText: '{"n":4}', isError: false });
  });
});

describe('phone mcp-ui control', () => {
  it('parses a lookup and a tool call', () => {
    const lookup = takePhoneControl(
      PHONE_CONTROL_PREFIX +
        JSON.stringify({ op: 'mcp-ui', chatId: 'c1', tool: 'mcp__dice__roll', callId: 'toolu_1', reqId: 'r1' }),
    );
    expect(lookup).toMatchObject({ op: 'mcp-ui', tool: 'mcp__dice__roll', reqId: 'r1' });
    const call = takePhoneControl(
      PHONE_CONTROL_PREFIX +
        JSON.stringify({
          op: 'mcp-ui-call',
          chatId: 'c1',
          reqId: 'r2',
          server: 'dice',
          tool: 'roll',
          args: { sides: 20 },
        }),
    );
    expect(call).toMatchObject({ op: 'mcp-ui-call', server: 'dice', args: { sides: 20 } });
    const context = takePhoneControl(
      PHONE_CONTROL_PREFIX +
        JSON.stringify({
          op: 'mcp-ui-context',
          chatId: 'c1',
          reqId: 'r3',
          text: 'MCP App context:\nscore 8',
        }),
    );
    expect(context).toMatchObject({ op: 'mcp-ui-context', text: 'MCP App context:\nscore 8' });
    const read = takePhoneControl(
      PHONE_CONTROL_PREFIX +
        JSON.stringify({
          op: 'mcp-ui-read',
          chatId: 'c1',
          reqId: 'r4',
          server: 'dice',
          uri: 'resource://dice/face.json',
        }),
    );
    expect(read).toMatchObject({ op: 'mcp-ui-read', uri: 'resource://dice/face.json' });
    expect(
      takePhoneControl(
        PHONE_CONTROL_PREFIX +
          JSON.stringify({
            op: 'mcp-ui-read',
            chatId: 'c1',
            reqId: 'r5',
            server: 'dice',
            uri: 'javascript:alert(1)',
          }),
      ),
    ).toBe('invalid');
  });
});
