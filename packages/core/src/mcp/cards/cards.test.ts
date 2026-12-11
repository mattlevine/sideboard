import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { createClippedMcpServer } from '../wrap-mcp-tools.js';
import { registerAskUserTool, registerPresentArtifactTool, registerPresentSchemaTool } from '../present-tools.js';
import {
  attachSideboardCard,
  MCP_APP_EXTENSION_ID,
  MCP_APP_MIME,
  OUTSIDE_SIDEBOARD_TEXT,
  outsideSideboardChat,
  registerSideboardCardResources,
  SIDEBOARD_CARD_URIS,
} from './index.js';

async function connect(opts: { outside: boolean; rendersCards: boolean; asked?: unknown[] }) {
  const server = createClippedMcpServer();
  registerAskUserTool(server, {
    outside: opts.outside,
    onAsked: async (questions) => {
      opts.asked?.push(questions);
    },
  });
  if (opts.outside) registerSideboardCardResources(server);
  registerPresentArtifactTool(server, new Set(['present_artifact']), opts.outside);
  registerPresentSchemaTool(server, opts.outside);
  const board = server.tool('list_board', 'board', {}, async () => ({ content: [{ type: 'text', text: '{}' }] }));
  if (opts.outside) attachSideboardCard(board, 'board');
  const client = new Client(
    { name: 'test-host', version: '1' },
    {
      capabilities: opts.rendersCards
        ? ({ extensions: { [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME] } } } as Record<string, unknown>)
        : {},
    },
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

function messageOf(result: unknown): string {
  const text = (result as { content: Array<{ text: string }> }).content[0]!.text;
  return (JSON.parse(text) as { message: string }).message;
}

const artifactArgs = { title: 'Report', type: 'markdown', content: '# Hi' };

describe('outsideSideboardChat', () => {
  it('is true only when no Sideboard chat or orchestrator id is set', () => {
    expect(outsideSideboardChat({})).toBe(true);
    expect(outsideSideboardChat({ SIDEBOARD_THREAD_ID: 'abc' })).toBe(false);
    expect(outsideSideboardChat({ SIDEBOARD_ORCHESTRATOR_THREAD_ID: 'orch' })).toBe(false);
    expect(outsideSideboardChat({ SIDEBOARD_THREAD_ID: '  ' })).toBe(true);
  });
});

describe('Sideboard cards over MCP', () => {
  it('outside Sideboard: tools point at their card and the card documents are served', async () => {
    const client = await connect({ outside: true, rendersCards: true });
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(byName.get('present_artifact')?._meta).toMatchObject({ ui: { resourceUri: SIDEBOARD_CARD_URIS.artifact } });
    expect(byName.get('list_board')?._meta).toMatchObject({ ui: { resourceUri: SIDEBOARD_CARD_URIS.board } });
    expect(byName.get('present_schema')?._meta).toBeUndefined();
    expect(byName.get('present_artifact')?.description).toContain('outside Sideboard');

    const read = await client.readResource({ uri: SIDEBOARD_CARD_URIS.artifact });
    const doc = read.contents[0] as unknown as { mimeType: string; text: string; _meta: { ui: { csp: { resourceDomains: string[]; connectDomains?: string[] } } } };
    expect(doc.mimeType).toBe(MCP_APP_MIME);
    expect(doc.text).toContain('data-card="artifact"');
    expect(doc._meta.ui.csp.resourceDomains).toContain('https://cdn.jsdelivr.net');
    expect(doc._meta.ui.csp.connectDomains).toBeUndefined();
  });

  it('tells the model a card showed only when the app said it renders cards', async () => {
    const withCards = await connect({ outside: true, rendersCards: true });
    expect(messageOf(await withCards.callTool({ name: 'present_artifact', arguments: artifactArgs }))).toBe(
      OUTSIDE_SIDEBOARD_TEXT.artifactCard,
    );
    const textOnly = await connect({ outside: true, rendersCards: false });
    expect(messageOf(await textOnly.callTool({ name: 'present_artifact', arguments: artifactArgs }))).toBe(
      OUTSIDE_SIDEBOARD_TEXT.artifactNone,
    );
    expect(
      messageOf(await textOnly.callTool({ name: 'present_schema', arguments: { title: 'Rows', records: [] } })),
    ).toBe(OUTSIDE_SIDEBOARD_TEXT.paneNone);
  });

  it('inside a Sideboard chat: no cards, and the side-column text is unchanged', async () => {
    const client = await connect({ outside: false, rendersCards: true });
    const { tools } = await client.listTools();
    expect(tools.every((t) => !t._meta)).toBe(true);
    const { resources } = await client.listResources().catch(() => ({ resources: [] }));
    expect(resources).toEqual([]);
    expect(messageOf(await client.callTool({ name: 'present_artifact', arguments: artifactArgs }))).toContain(
      'side column',
    );
  });

  it('outside Sideboard, needs_decision says it is not on Needs you instead of "stop and wait"', async () => {
    const client = await connect({ outside: true, rendersCards: false });
    const artifact = messageOf(
      await client.callTool({ name: 'present_artifact', arguments: { ...artifactArgs, needs_decision: true } }),
    );
    expect(artifact).toBe(OUTSIDE_SIDEBOARD_TEXT.artifactNone + OUTSIDE_SIDEBOARD_TEXT.decisionNote);
    expect(artifact).not.toContain('Needs you list until');
    const schema = messageOf(
      await client.callTool({ name: 'present_schema', arguments: { title: 'Form', needs_decision: true } }),
    );
    expect(schema).toBe(OUTSIDE_SIDEBOARD_TEXT.paneNone + OUTSIDE_SIDEBOARD_TEXT.decisionNote);
  });

  it('outside Sideboard, ask_user never stamps or wakes a chat (no cwd guess)', async () => {
    const asked: unknown[] = [];
    const client = await connect({ outside: true, rendersCards: true, asked });
    const { tools } = await client.listTools();
    expect(tools.find((t) => t.name === 'ask_user')?._meta).toMatchObject({
      ui: { resourceUri: SIDEBOARD_CARD_URIS.question },
    });
    const questions = [{ question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }];
    const text = messageOf(await client.callTool({ name: 'ask_user', arguments: { questions } }));
    expect(text).toBe(OUTSIDE_SIDEBOARD_TEXT.questionCard);
    expect(asked).toEqual([]);
  });

  it('inside a Sideboard chat, ask_user stamps Needs you and wakes the parent as before', async () => {
    const asked: unknown[] = [];
    const client = await connect({ outside: false, rendersCards: true, asked });
    const questions = [{ question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }];
    const text = messageOf(await client.callTool({ name: 'ask_user', arguments: { questions } }));
    expect(text).toContain('Sideboard’s composer');
    expect(asked).toEqual([questions]);
  });
});
