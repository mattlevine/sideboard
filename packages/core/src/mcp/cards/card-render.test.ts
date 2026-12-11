import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { CARD_BRIDGE_JS } from './card-bridge.js';
import { CARD_RENDER_JS } from './card-render.js';
import { sideboardCardHtml } from './card-html.js';

type SB = {
  esc(s: unknown): string;
  md(s: string): string;
  inline(s: string): string;
  artifact(args: Record<string, unknown>, canExpand?: boolean): string;
  artifactDoc(type: string, content: string): string;
  board(data: unknown): string;
  fleet(data: unknown): string;
  question(args: unknown): string;
  answerText(args: unknown, picks: string[][]): string;
};

function loadSB(): SB {
  const ctx = vm.createContext({});
  vm.runInContext(`${CARD_RENDER_JS}; globalThis.SB = SB;`, ctx);
  return (ctx as { SB: SB }).SB;
}

const SB = loadSB();

describe('card markdown', () => {
  it('escapes raw HTML instead of rendering it', () => {
    const out = SB.md('<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>');
    expect(out).not.toContain('<script');
    expect(out).not.toContain('<img');
    expect(out).toContain('&lt;script&gt;');
  });

  it('links only http(s) URLs and cannot break out of the attribute', () => {
    expect(SB.inline('[x](javascript:alert(1))')).not.toContain('href');
    expect(SB.inline('[x](https://e.com/"onmouseover=alert(1))')).not.toContain('href');
    const ok = SB.inline('[docs](https://example.com/a?b=1&c=2)');
    expect(ok).toContain('href="https://example.com/a?b=1&amp;c=2"');
    expect(ok).toContain('data-href=');
  });

  it('renders the common blocks', () => {
    const out = SB.md(
      [
        '# Title',
        '',
        'Some **bold** and *em* and `code <b>`.',
        '',
        '- one',
        '- [x] done',
        '',
        '1. first',
        '',
        '> quoted',
        '',
        '| a | b |',
        '|---|---|',
        '| 1 | 2 |',
        '',
        '```ts',
        'const x = "<y>";',
        '```',
        '',
        '---',
      ].join('\n'),
    );
    expect(out).toContain('<h1>Title</h1>');
    expect(out).toContain('<strong>bold</strong>');
    expect(out).toContain('<em>em</em>');
    expect(out).toContain('<code>code &lt;b&gt;</code>');
    expect(out).toContain('<ul><li>one</li><li class="task">');
    expect(out).toContain('<ol><li>first</li></ol>');
    expect(out).toContain('<blockquote><p>quoted</p></blockquote>');
    expect(out).toContain('<th>a</th>');
    expect(out).toContain('<td>2</td>');
    expect(out).toContain('<pre><code>const x = &quot;&lt;y&gt;&quot;;</code></pre>');
    expect(out).toContain('<hr>');
  });
});

describe('artifact card', () => {
  it('puts html in a sandboxed frame without same-origin and never inlines it', () => {
    const out = SB.artifact({ type: 'html', title: 'T', content: '<script>top.x=1</script>' }, true);
    expect(out).toContain('sandbox="allow-scripts"');
    expect(out).not.toContain('allow-same-origin');
    expect(out).not.toContain('top.x');
    expect(out).toContain('data-act="expand"');
  });

  it('wraps svg and reports height from the nested document', () => {
    const doc = SB.artifactDoc('svg', '<svg></svg>');
    expect(doc).toContain('<svg></svg>');
    expect(doc).toContain('sbArtifactHeight');
  });

  it('shows logs as escaped text with a status dot and phase', () => {
    const out = SB.artifact({ type: 'log', title: 'Pack', content: '<done>', status: 'ok', phase: 'Signing' });
    expect(out).toContain('<pre class="log">&lt;done&gt;</pre>');
    expect(out).toContain('class="dot ok"');
    expect(out).toContain('Signing');
  });

  it('shows react source instead of running it', () => {
    const out = SB.artifact({ type: 'react', title: 'R', content: 'export default () => <b/>' });
    expect(out).toContain('React artifacts run in Sideboard');
    expect(out).toContain('&lt;b/&gt;');
  });

  it('renders markdown artifacts in the card itself', () => {
    expect(SB.artifact({ type: 'markdown', title: 'M', content: '## Hi' })).toContain('<h2>Hi</h2>');
  });
});

describe('board card', () => {
  const data = {
    columns: {
      backlog: [],
      queued: [],
      running: [
        { kind: 'thread', id: 'a', title: 'Fix login', status: 'running', agent: 'claude', repoPath: '/r/app', prUrl: null, tags: ['auth'] },
      ],
      new: [
        { kind: 'thread', id: 'b', title: 'Pick an API', status: 'idle', agent: 'codex', repoPath: '/r/app', prUrl: null, blockedReason: 'Which API: REST or GraphQL?' },
      ],
      draft: [],
      review: [
        { kind: 'thread', id: 'c', title: 'Cards <b>', status: 'idle', agent: 'claude', repoPath: '/r/side', prUrl: 'https://github.com/o/r/pull/42' },
      ],
      approved: [],
      done: [],
    },
    hidden: { review: 3 },
    totals: {},
  };

  it('lists what needs you first, then stages, and escapes titles', () => {
    const out = SB.board(data);
    expect(out).toContain('1 needs you · 1 running · 3 workspaces');
    expect(out.indexOf('Needs you')).toBeLessThan(out.indexOf('<h3>Running</h3>'));
    expect(out).toContain('Which API: REST or GraphQL?');
    expect(out).toContain('class="row blocked"');
    // The blocked row is listed once, under Needs you, not again under New.
    expect(out).not.toContain('<h3>New</h3>');
    expect(out).toContain('Cards &lt;b&gt;');
    expect(out).toContain('data-href="https://github.com/o/r/pull/42">#42</a>');
    expect(out).toContain('+3 more');
    expect(out).toContain('#auth');
    expect(out).toContain('class="dot running"');
  });

  it('gives workspace rows an Open link to the chat in Sideboard, and nothing else', () => {
    const out = SB.board({
      columns: {
        review: [
          { kind: 'thread', id: 't-1', title: 'Cards' },
          { kind: 'thread', id: 'bad id"><b>', title: 'Odd' },
          { kind: 'pr', number: 7, title: 'PR', url: 'https://github.com/o/r/pull/7' },
        ],
      },
    });
    expect(out).toContain('data-act="open" data-chat-link="sideboard://chat/t-1"');
    expect(out.split('data-act="open"').length - 1).toBe(1);
    expect(out).not.toContain('<b>');
  });

  it('says so when there are no open workspaces', () => {
    expect(SB.board({ columns: {} })).toContain('No open workspaces.');
  });
});

describe('fleet card', () => {
  const data = {
    fleet: [
      {
        id: 'o1', name: 'Relay orchestrator', goal: 'Ship the phone relay', status: 'idle', urgency: 'idle',
        pendingNotes: 2, held: 3, runFrom: 'Claude', you: true,
        workspaces: [
          { id: 'w1', title: 'Login flow', status: 'idle', urgency: 'blocked', blockedReason: 'Pick OAuth or token', chats: 1 },
          { id: 'w2', title: 'Retry backoff', status: 'running', urgency: 'running', chats: 2 },
        ],
      },
      { id: 'o2', name: 'Reviews orchestrator', status: 'error', urgency: 'blocked', blockedReason: 'Crashed', reportsTo: 'o1', depth: 1, workspaces: [] },
    ],
    unowned: [{ id: 'u1', title: 'Fix <b>scroll</b>', status: 'idle', urgency: 'idle', chats: 1, repo: 'sideboard' }],
  };

  it('puts what needs you first, then each orchestrator, then unowned workspaces', () => {
    const out = SB.fleet(data);
    expect(out).toContain('2 need you · 1 running · 2 orchestrators · 3 workspaces');
    const needs = out.indexOf('Needs you');
    expect(needs).toBeGreaterThan(-1);
    expect(needs).toBeLessThan(out.indexOf('org-name'));
    expect(out).toContain('Pick OAuth or token');
    expect(out).toContain('Crashed');
    expect(out).toContain('run from Claude · this chat · 3 held for it · 2 notes waiting');
    expect(out).toContain('↳ Reviews orchestrator');
    expect(out).toContain('Not under an orchestrator');
    expect(out).toContain('Fix &lt;b&gt;scroll&lt;/b&gt;');
    // The blocked workspace is listed once, under Needs you.
    expect(out.split('row-title">Login flow').length - 1).toBe(1);
  });

  it('gives each row an Ask button that only carries an escaped message', () => {
    const out = SB.fleet(data);
    expect(out).toContain('data-act="ask"');
    expect(out).toContain('data-ask="Tell me where the Sideboard chat “Fix &lt;b&gt;scroll&lt;/b&gt;” stands (chat id u1)."');
  });

  it('gives orchestrators and workspaces an Open link next to Ask', () => {
    const out = SB.fleet(data);
    for (const id of ['o1', 'o2', 'w1', 'w2', 'u1']) {
      expect(out).toContain('data-chat-link="sideboard://chat/' + id + '"');
    }
    expect(out.indexOf('data-chat-link="sideboard://chat/u1"')).toBeLessThan(out.indexOf('(chat id u1)'));
  });

  it('says so when there is nothing', () => {
    expect(SB.fleet({ fleet: [] })).toContain('No orchestrators or open workspaces.');
  });
});

describe('question card', () => {
  const args = {
    questions: [
      { header: 'Auth', question: 'Which login?', options: [{ label: 'OAuth', description: 'Browser' }, { label: 'Token' }] },
      { question: 'Ship?', multiSelect: true, options: [{ label: 'Today' }, { label: '"Later"' }] },
    ],
  };

  it('renders radio and checkbox options with an Other field and a disabled Send', () => {
    const out = SB.question(args);
    expect(out).toContain('type="radio" name="q0"');
    expect(out).toContain('type="checkbox" name="q1"');
    expect(out).toContain('value="&quot;Later&quot;"');
    expect(out).toContain('data-other-text="0"');
    expect(out).toContain('data-act="send" disabled');
  });

  it('builds the answer only when every question has one', () => {
    expect(SB.answerText(args, [['OAuth']])).toBe('');
    expect(SB.answerText(args, [['OAuth'], ['  ']])).toBe('');
    expect(SB.answerText(args, [['OAuth'], ['Today', 'Later']])).toBe('Auth: OAuth\nShip?: Today, Later');
    expect(SB.answerText({ questions: [args.questions[0]] }, [['Token']])).toBe('Token');
  });
});

describe('chat links', () => {
  it('builds and accepts only sideboard://chat/<plain id>', () => {
    expect(SB.chatLink('abc_1-2')).toBe('sideboard://chat/abc_1-2');
    expect(SB.chatLink('a/b')).toBe('');
    expect(SB.chatLink('')).toBe('');
    expect(SB.isChatLink('sideboard://chat/abc')).toBe(true);
    expect(SB.isChatLink('sideboard://file/a.ts')).toBe(false);
    expect(SB.isChatLink('sideboard://chat/a?x=1')).toBe(false);
    expect(SB.isChatLink('javascript:alert(1)')).toBe(false);
  });
});

describe('branding', () => {
  it('puts the inline Sideboard mark in every card header', () => {
    const mark = 'aria-label="Sideboard"';
    expect(SB.artifact({ type: 'markdown', title: 'Notes', content: 'x' })).toContain(mark);
    expect(SB.board({ columns: {} })).toContain(mark);
    expect(SB.fleet({ fleet: [] })).toContain(mark);
    expect(SB.question({ questions: [{ question: 'Q?', options: [{ label: 'A' }] }] })).toContain(mark);
    expect(SB.brand()).not.toMatch(/href|src=/);
  });
});

describe('card document', () => {
  it('closes its one script element once, and puts the kind on <html>', () => {
    for (const kind of ['artifact', 'board', 'fleet', 'question'] as const) {
      const html = sideboardCardHtml(kind);
      expect(html).toContain(`data-card="${kind}"`);
      expect(html.match(/<\/script/gi)?.length).toBe(1);
    }
  });

  it('ships JS that parses', () => {
    expect(() => new vm.Script(CARD_RENDER_JS)).not.toThrow();
    expect(() => new vm.Script(CARD_BRIDGE_JS)).not.toThrow();
    expect(CARD_RENDER_JS).not.toContain('${');
    expect(CARD_BRIDGE_JS).not.toContain('${');
  });
});
