import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { phoneListMarker, phoneListParent } from '../../../../apps/mobile/markdown-list-marker.ts';
import { preparePhoneMarkdown } from '../../../../apps/mobile/prepare-markdown.ts';
import { holdStartsSelect, tableColumnWidths, tableHidesRight } from '../../../../apps/mobile/markdown-table.ts';
import { taskListPlugin } from '../../../../apps/mobile/task-lists.ts';
import {
  applyPhoneTurn,
  applyStream,
  liveTextTool,
  openedTranscript,
  pushBubble,
  settleBubbles,
  startTextTool,
  type OpenedBubble,
  type TextTool,
} from '../../../../apps/mobile/transcript.ts';
import { createEmptyThread } from '../store/thread-store.js';
import type { Thread, ThreadMessage } from '../types/thread.js';
import { listPhoneMessages } from './phone-transcript.js';

const require = createRequire(new URL('../../../../apps/mobile/package.json', import.meta.url));
const MarkdownIt = createRequire(require.resolve('react-native-markdown-display'))('markdown-it');

type Token = {
  type: string;
  content: string;
  nesting: number;
  children?: Token[] | null;
  attrGet?: (name: string) => string | null;
};

/** Same parser options the phone bubble uses. */
function parse(source: string): Token[] {
  const markdown = MarkdownIt({ typographer: true, linkify: true }).use(taskListPlugin);
  return markdown.parse(preparePhoneMarkdown(source), {}) as Token[];
}

function hrefs(source: string): string[] {
  const found: string[] = [];
  const walk = (tokens: Token[]) => {
    for (const token of tokens) {
      if (token.type === 'link_open') {
        const href = token.attrGet?.('href');
        if (href) found.push(href);
      }
      if (token.children) walk(token.children);
    }
  };
  walk(parse(source));
  return found;
}

function tasks(source: string): { task: string | null; text: string }[] {
  const tokens = parse(source);
  const out: { task: string | null; text: string }[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token || token.type !== 'list_item_open') continue;
    const inline = tokens.slice(i + 1).find((entry) => entry.type === 'inline');
    const text = (inline?.children ?? [])
      .filter((child) => child.type === 'text')
      .map((child) => child.content)
      .join('');
    out.push({ task: token.attrGet?.('task') ?? null, text });
  }
  return out;
}

describe('phone markdown', () => {
  it('parses the marks desktop chat renders', () => {
    const tokens = parse(
      [
        '# Title',
        '',
        '**bold** *italic* ~~gone~~',
        '',
        '- item',
        '',
        '1. one',
        '',
        '> quoted',
        '',
        '---',
        '',
        '![shot](https://example.com/a.png)',
        '',
        '`code` and https://example.com/docs',
        '',
        '```ts',
        'https://example.com/hidden',
        '```',
        '',
        '| A | B |',
        '| --- | --- |',
        '| 1 | 2 |',
      ].join('\n'),
    );
    const blocks = tokens.filter((token) => token.nesting === 1).map((token) => token.type);
    expect(blocks).toEqual([
      'heading_open',
      'paragraph_open',
      'bullet_list_open',
      'list_item_open',
      'paragraph_open',
      'ordered_list_open',
      'list_item_open',
      'paragraph_open',
      'blockquote_open',
      'paragraph_open',
      'paragraph_open',
      'paragraph_open',
      'table_open',
      'thead_open',
      'tr_open',
      'th_open',
      'th_open',
      'tbody_open',
      'tr_open',
      'td_open',
      'td_open',
    ]);
    expect(tokens.some((token) => token.type === 'hr')).toBe(true);
    expect(tokens.some((token) => token.children?.some((child) => child.type === 'image'))).toBe(true);
    expect(tokens.some((token) => token.type === 'fence' && token.content.includes('hidden'))).toBe(true);
    const inline = tokens.find((token) => token.children?.some((child) => child.type === 's_open'));
    expect(inline?.children?.some((child) => child.type === 'strong_open')).toBe(true);
    expect(inline?.children?.some((child) => child.type === 'em_open')).toBe(true);
    expect(hrefs('see https://example.com/docs')).toEqual(['https://example.com/docs']);
    expect(hrefs('```\nhttps://example.com\n```')).toEqual([]);
    expect(hrefs('`https://example.com` stays')).toEqual([]);
  });

  it('draws task lists as checkboxes and leaves the label', () => {
    expect(tasks('- [ ] todo\n- [x] done\n- plain')).toEqual([
      { task: 'open', text: 'todo' },
      { task: 'checked', text: 'done' },
      { task: null, text: 'plain' },
    ]);
    expect(tasks('```\n- [ ] not a task\n```')).toEqual([]);
  });

  it('repairs a short table delimiter the way the desktop does', () => {
    const tokens = parse('| Name | Status |\n|---|\n| History | Yes |');
    expect(tokens.some((token) => token.type === 'table_open')).toBe(true);
    expect(tokens.filter((token) => token.type === 'th_open')).toHaveLength(2);
  });

  it('turns Slack mrkdwn into markdown and leaves fenced text alone', () => {
    const prepared = preparePhoneMarkdown('See <https://example.com/a|Docs> please\n• one\n• two');
    expect(prepared).toContain('[Docs](https://example.com/a)');
    expect(prepared).toContain('- one');
    expect(prepared).toContain('- two');
    expect(preparePhoneMarkdown('```\n<https://example.com|docs>\n• stay\n```')).toBe(
      '```\n<https://example.com|docs>\n• stay\n```',
    );
  });

  it('linkifies bare sideboard chats, files, and artifacts', () => {
    expect(preparePhoneMarkdown('see sideboard://chat/abcdef12-3456')).toBe(
      'see [abcdef12](sideboard://chat/abcdef12-3456)',
    );
    expect(preparePhoneMarkdown('see sideboard://thread/abcdef12-3456')).toBe(
      'see [abcdef12](sideboard://chat/abcdef12-3456)',
    );
    expect(preparePhoneMarkdown('[Arsenal](sideboard://chat/abc-123)')).toBe(
      '[Arsenal](sideboard://chat/abc-123)',
    );
    expect(preparePhoneMarkdown('open sideboard://file/apps/desktop/src/App.tsx#L12-L40')).toBe(
      'open [App.tsx:12-40](sideboard://file/apps/desktop/src/App.tsx#L12-L40)',
    );
    expect(preparePhoneMarkdown('see sideboard://artifact/Dashboard')).toBe(
      'see [Dashboard](sideboard://artifact/Dashboard)',
    );
    expect(hrefs('see sideboard://chat/abcdef12-3456')).toEqual(['sideboard://chat/abcdef12-3456']);
  });

  it('gives every row in a column the same width', () => {
    const long = 'History filter keeps the long label';
    expect(
      tableColumnWidths({
        children: [
          {
            children: [
              {
                children: [{ children: [{ content: 'Name' }] }, { children: [{ content: 'Status' }] }],
              },
            ],
          },
          {
            children: [
              {
                children: [{ children: [{ content: long }] }, { children: [{ content: 'Yes' }] }],
              },
            ],
          },
        ],
      }),
    ).toEqual([280, 68]);
  });

  it('knows when a sideways table still hides columns to the right', () => {
    expect(tableHidesRight(0, 600, 0)).toBe(false);
    expect(tableHidesRight(340, 340, 0)).toBe(false);
    expect(tableHidesRight(340, 600, 200)).toBe(true);
    expect(tableHidesRight(340, 600, 260)).toBe(false);
  });

  it('does not let the leaf text style flatten headings', () => {
    const src = readFileSync(new URL('../../../../apps/mobile/markdown-styles.ts', import.meta.url), 'utf8');
    const shared = src.slice(src.indexOf('const shared = {'), src.indexOf('export const agentMarkdown'));
    const textStyle = shared.match(/\n  text: \{([^}]*)\}/);
    expect(textStyle).not.toBeNull();
    expect(textStyle?.[1] ?? '').not.toMatch(/fontSize|fontWeight|lineHeight|letterSpacing|\bcolor\b/);
    const ask = src.slice(src.indexOf('export const askMarkdown'));
    expect(ask).toMatch(/fontWeight: '500'/);
    expect(ask).not.toMatch(/text:\s*\{[^}]*fontWeight/);
    const bubble = readFileSync(new URL('../../../../apps/mobile/markdown.tsx', import.meta.url), 'utf8');
    expect(bubble).toContain('preparePhoneMarkdown');
    expect(bubble).toContain('markdownBlockRules');
  });
});

describe('phone list markers', () => {
  it('follows the immediate list, not an ordered ancestor', () => {
    const ordered = { type: 'ordered_list', attributes: { start: 1 } };
    const bullet = { type: 'bullet_list' };
    const item = { type: 'list_item' };
    const parent = phoneListParent([bullet, item, ordered]);
    expect(parent).toBe(bullet);
    expect(phoneListMarker({ index: 0 }, parent, '\u00B7')).toBe('\u00B7');
    expect(phoneListMarker({ index: 1, markup: '.' }, ordered, '\u00B7')).toBe('2.');
    expect(phoneListMarker({ index: 0, attributes: { task: 'checked' } }, bullet, '\u00B7')).toBe('\u2611');
  });
});

type Turn = { bubbles: OpenedBubble[]; working: boolean; questions: null; activity?: string };

/** The Lead chat around the report: Status (#53) … the table reply (#56), Merge (#57), the next turn (#58). Exact text. */
const LEAD: ThreadMessage[] = JSON.parse(
  readFileSync(new URL('./fixtures/lead-table-turn.json', import.meta.url), 'utf8'),
);
const [, , , REPLY, MERGE, NEXT] = LEAD as [ThreadMessage, ThreadMessage, ThreadMessage, ThreadMessage, ThreadMessage, ThreadMessage];
/** 36 older rows, so the table reply is the 40th and the Mac's window slides on the next messages. */
const OLDER: ThreadMessage[] = Array.from({ length: 36 }, (_, i) => ({
  role: i % 2 ? ('agent' as const) : ('user' as const),
  text: `row ${i}`,
  ts: new Date(Date.UTC(2026, 11, 14, 0, i)).toISOString(),
}));

const isTable = (text: string) => parse(text).some((token) => token.type === 'table_open');

/** What the Mac sends in `opened` for the Lead chat with these messages. */
function macOpened(messages: ThreadMessage[], status: Thread['status'] = 'idle') {
  const thread = createEmptyThread({
    title: 'Lead',
    sourceType: 'branch',
    sourceRef: 'main',
    branchName: 'thread/lead',
    worktreePath: '/tmp/lead-wt',
    repoPath: '/tmp/lead-repo',
    agent: 'claude',
  });
  return listPhoneMessages({ ...thread, status, messages });
}

/** Each bubble's view: `raw` in the select-text view, `table` when its markdown has a table, else `md`. */
function views(tool: TextTool | null, turn: Turn): string[] {
  const raw = liveTextTool(tool, turn)?.id;
  return turn.bubbles.map((bubble) => (bubble.id === raw ? 'raw' : isTable(bubble.text) ? 'table' : 'md'));
}

/** Ancestor types the renderer passes a link rule, outermost last (the order `hasParents` reads). */
function linkParents(text: string): Array<Array<{ type: string }>> {
  const found: Array<Array<{ type: string }>> = [];
  const open: string[] = [];
  for (const token of parse(text)) {
    if (token.nesting === 1) open.push(token.type.replace(/_open$/, ''));
    if (token.nesting === -1) open.pop();
    for (const child of token.children ?? []) {
      if (child.type === 'link_open') found.push([...open].reverse().map((type) => ({ type })));
    }
  }
  return found;
}

describe('the Lead table reply across the next turn on the phone', () => {
  const tail = (bubbles: OpenedBubble[]) => bubbles.slice(-4);

  it('keeps the table rendered from send through the window slide, and select-text on its own message', () => {
    // Open: the Mac's window ends at the table reply.
    let turn: Turn = openedTranscript('lead', macOpened([...OLDER, ...LEAD.slice(0, 4)]), 'idle');
    expect(turn.bubbles).toHaveLength(40);
    expect(views(null, turn).slice(-4)).toEqual(['md', 'md', 'md', 'table']);

    // Hold the reply before the table (#54): only that bubble shows raw text.
    let tool = startTextTool(turn, turn.bubbles[37]!);
    expect(views(tool, turn).slice(-4)).toEqual(['md', 'raw', 'md', 'table']);

    // Composer send "Merge" (phone-outbound sendText): a new turn closes it.
    turn = { ...turn, bubbles: pushBubble(settleBubbles(turn.bubbles), 'user', 'Merge'), working: true };
    expect(liveTextTool(tool, turn)).toBeNull();
    expect(views(tool, turn).slice(-5)).toEqual(['md', 'md', 'md', 'table', 'md']);

    // Stream frames of the next turn (#58).
    const [first] = NEXT.text.split('.Both');
    turn = applyStream(turn, `${first}.`, 'Running ask_git');
    turn = applyStream(turn, NEXT.text, 'Running gh');
    expect(views(tool, turn).slice(-6)).toEqual(['md', 'md', 'md', 'table', 'md', 'md']);

    // Mid-turn: holding a PR link in the table does not start select-text; holding prose does.
    const links = linkParents(REPLY.text);
    expect(links.length).toBeGreaterThan(4);
    expect(links.filter((parents) => holdStartsSelect(parents))).toHaveLength(0);
    expect(holdStartsSelect([{ type: 'paragraph' }, { type: 'body' }])).toBe(true);
    const rules = readFileSync(new URL('../../../../apps/mobile/markdown.tsx', import.meta.url), 'utf8');
    // Prose (`textgroup`) and links both ask before holding opens select-text.
    expect(rules.match(/onLongPress=\{holdStartsSelect\(parent\) \? onLongPress : undefined\}/g)).toHaveLength(2);
    tool = startTextTool(turn, turn.bubbles[37]!);
    expect(tool?.working).toBe(true);

    // Turn completes (`assistant`).
    turn = applyPhoneTurn(turn, { op: 'assistant', text: NEXT.text });
    expect(views(tool, turn).slice(-6)).toEqual(['md', 'raw', 'md', 'table', 'md', 'md']);

    // Reopen (reconnect): the Mac's window slid by two, and every id stays on its message.
    const slid = openedTranscript('lead', macOpened([...OLDER, ...LEAD]), 'idle');
    expect(slid.bubbles).toHaveLength(40);
    expect(slid.bubbles.find((bubble) => bubble.text === REPLY.text)?.id).toBe(turn.bubbles[39]!.id);
    expect(views(tool, slid).slice(-6)).toEqual(['md', 'raw', 'md', 'table', 'md', 'md']);
    expect(tail(slid.bubbles).map((bubble) => bubble.text)).toEqual([LEAD[2]!.text, REPLY.text, 'Merge', NEXT.text]);
  });

  it('never paints the table raw when an older Mac renumbers bubbles by position', () => {
    const noIds = (rows: ReturnType<typeof macOpened>) => rows.map(({ id: _id, ...row }) => row);
    const before = openedTranscript('lead', noIds(macOpened([...OLDER, ...LEAD.slice(0, 4)])), 'idle');
    // Select-text on #54, at position 37.
    const tool = startTextTool(before, before.bubbles[37]!)!;
    const slid = openedTranscript('lead', noIds(macOpened([...OLDER, ...LEAD])), 'idle');
    // The window slid by two, so position 37 is now the table reply. It still renders as a table.
    expect(slid.bubbles[37]).toMatchObject({ id: tool.id, text: REPLY.text });
    expect(views(tool, slid).filter((view) => view === 'raw')).toEqual([]);
    expect(views(tool, slid).filter((view) => view === 'table')).toHaveLength(1);
    // A hold that began on the old message at that position opens nothing.
    expect(startTextTool(slid, { id: tool.id, text: tool.text })).toBeNull();
  });
});
