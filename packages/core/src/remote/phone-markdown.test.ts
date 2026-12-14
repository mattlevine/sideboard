import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { phoneListMarker, phoneListParent } from '../../../../apps/mobile/markdown-list-marker.ts';
import { preparePhoneMarkdown } from '../../../../apps/mobile/prepare-markdown.ts';
import { tableColumnWidths, tableHidesRight } from '../../../../apps/mobile/markdown-table.ts';
import { taskListPlugin } from '../../../../apps/mobile/task-lists.ts';
import {
  applyStream,
  liveTextTool,
  openedTranscript,
  pushBubble,
  refreshedTranscript,
  settleBubbles,
  type OpenedMessage,
  type TextTool,
} from '../../../../apps/mobile/transcript.ts';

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

const TABLE = [
  "Here's the status you asked for earlier:",
  '',
  '| PR | Where it stands (checked just now) |',
  '|---|---|',
  '| [#584](https://github.com/mattlevine/sideboard/pull/584) **The Lead stays in sync** | All 7 review findings fixed with tests. **Ready to merge.** |',
  '| [#580](https://github.com/mattlevine/sideboard/pull/580) **Orca comparison, docs only** | Waiting on you. |',
].join('\n');

const isTable = (text: string) => parse(text).some((token) => token.type === 'table_open');

/** An older Mac's `opened` rows: no ids, so bubbles are keyed by position. */
const history: OpenedMessage[] = [
  { role: 'user', text: 'Status' },
  { role: 'agent', text: 'Checking the open pull requests now.' },
  { role: 'user', text: 'Sideboard: child worktree Review error before finishing.' },
  { role: 'agent', text: TABLE },
];

/** Text of the bubble painted as raw text (select-text view) instead of markdown. */
function rawBubbles(tool: TextTool, transcript: { bubbles: Array<{ id: string; text: string }>; working: boolean }) {
  const id = liveTextTool(tool, transcript)?.id;
  return transcript.bubbles.filter((bubble) => bubble.id === id).map((bubble) => bubble.text);
}

describe('phone select-text across a live turn', () => {
  it('does not move onto the table reply when a mid-turn refresh renumbers bubbles', () => {
    const opened = openedTranscript('lead', history, 'idle');
    expect(isTable(opened.bubbles[3]!.text)).toBe(true);
    let current = { ...opened, bubbles: pushBubble(settleBubbles(opened.bubbles), 'user', 'Merge'), working: true };
    current = applyStream(current, 'Merging #584 first.', 'Running ask_git');
    const held = current.bubbles[2]!;
    const tool = { id: held.id, text: held.text, working: true };
    expect(rawBubbles(tool, current)).toEqual([held.text]);

    // The Mac's 40-message window slides by one, so every position id shifts.
    const slid = [...history.slice(1), { role: 'user' as const, text: 'Merge' }];
    const refreshed = refreshedTranscript(
      current,
      'lead',
      [...slid, { role: 'agent', text: 'Merging #584 first.', streaming: true }],
      'running',
    );
    expect(refreshed.bubbles[2]).toMatchObject({ id: held.id, text: TABLE });
    expect(rawBubbles(tool, refreshed)).toEqual([]);
    expect(isTable(refreshed.bubbles[2]!.text)).toBe(true);

    const finished = openedTranscript('lead', [...slid, { role: 'agent', text: 'Both PRs are merged.' }], 'idle');
    expect(rawBubbles(tool, finished)).toEqual([]);
    expect(finished.bubbles.filter((bubble) => isTable(bubble.text)).map((bubble) => bubble.text)).toEqual([TABLE]);
  });

  it('keys bubbles by the Mac message id, so a slid window keeps each id on its message', () => {
    const withIds = history.map((message, index) => ({ ...message, id: `t${index}` }));
    const before = openedTranscript('lead', withIds, 'idle');
    const after = openedTranscript('lead', [...withIds.slice(1), { id: 't4', role: 'user', text: 'Merge' }], 'running');
    const table = before.bubbles[3]!;
    expect(after.bubbles.find((bubble) => bubble.id === table.id)?.text).toBe(TABLE);
  });

  it('ends when a turn starts after it was opened, and not on a stream frame of its own turn', () => {
    const opened = openedTranscript('lead', history, 'idle');
    const table = opened.bubbles[3]!;
    const idle = { id: table.id, text: table.text, working: false };
    expect(rawBubbles(idle, opened)).toEqual([TABLE]);
    const sent = { ...opened, bubbles: pushBubble(settleBubbles(opened.bubbles), 'user', 'Merge'), working: true };
    expect(liveTextTool(idle, sent)).toBeNull();
    const during = { ...idle, working: true };
    expect(liveTextTool(during, applyStream(sent, 'Still checking CI.', 'Running gh'))).toBe(during);
  });
});
