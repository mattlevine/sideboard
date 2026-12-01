import { describe, expect, it } from 'vitest';
import type { MessagePart } from '../types/thread.js';
import {
  artifactHint,
  parseOpenArtifact,
  phoneArtifactDocuments,
  phoneArtifactReply,
  phoneArtifactText,
  phoneListDecision,
  pickArtifactMatch,
  PHONE_ARTIFACT_MAX_CHARS,
} from './phone-artifact.js';

const html = `<!DOCTYPE html>
<html><head><title>Dashboard</title></head>
<body><p>Hello from the artifact.</p></body></html>`;

describe('phoneListDecision', () => {
  it('adds the acknowledge prompt and keeps schema fields', () => {
    expect(
      phoneListDecision({
        kind: 'artifact',
        id: 'notes',
        title: 'Notes',
        summary: 'Ship it.',
      }),
    ).toEqual({
      kind: 'artifact',
      id: 'notes',
      title: 'Notes',
      summary: 'Ship it.',
      text: 'Acknowledged the artifact "Notes".',
    });
    expect(
      phoneListDecision({
        kind: 'schema',
        id: 'post',
        title: 'Publish post',
        fields: [{ name: 'title', label: 'Title', required: true, value: 'Hello' }],
      }).fields,
    ).toEqual([{ name: 'title', label: 'Title', required: true, value: 'Hello' }]);
    expect(
      phoneListDecision({
        kind: 'schema',
        id: 'post',
        title: 'Publish post',
        fields: [{ name: 'title', label: 'Title', required: true, value: 'Hello' }],
        omitted: ['Slug'],
      }).omitted,
    ).toEqual(['Slug']);
  });
});

describe('phoneArtifactText', () => {
  it('replaces a document fence with a chip and leaves code fences alone', () => {
    const text = `See this.\n\n\`\`\`html\n${html}\n\`\`\`\n\n\`\`\`ts\nconst n = 1;\n\`\`\``;
    const out = phoneArtifactText(text);
    expect(out).toContain('```sb-artifact\nDashboard\n');
    expect(out).toContain('```ts\nconst n = 1;');
    expect(out).not.toContain('```html');
  });

  it('keeps a short html snippet in the chat', () => {
    const text = '```html\n<p>Hi</p>\n```';
    expect(phoneArtifactText(text)).toBe(text);
  });

  it('adds a chip for present_artifact when the body is not already fenced', () => {
    const parts: MessagePart[] = [
      {
        type: 'tool',
        id: 't1',
        name: 'mcp__sideboard__present_artifact',
        status: 'done',
        input: { title: 'Notes', type: 'markdown', content: '# Notes\n\nA longer document for the side column.' },
      },
    ];
    const out = phoneArtifactText('Done.', parts);
    expect(out).toContain('```sb-artifact\nNotes\n');
    expect(out.startsWith('Done.')).toBe(true);
  });
});

describe('plans and show_plan on the phone', () => {
  const plan: MessagePart = {
    type: 'tool',
    id: 'p1',
    name: 'mcp__sideboard__present_plan',
    status: 'done',
    input: { title: 'Answer from the phone', content: '# Answer from the phone\n\n1. Send the pick as a user turn.' },
  };
  const shown: MessagePart = {
    type: 'tool',
    id: 's1',
    name: 'mcp__sideboard__show_plan',
    status: 'done',
    input: {},
    result: JSON.stringify({
      ok: true,
      artifacts: [{ title: 'Polish pass', type: 'html', content: html }],
    }),
  };

  it('adds a chip for the presented plan and for each show_plan document', () => {
    const out = phoneArtifactText('The plan is open in the side column.', [plan, shown]);
    expect(out).toContain('```sb-artifact\nAnswer from the phone\n');
    expect(out).toContain('```sb-artifact\nPolish pass\n');
  });

  it('opens the same documents the chips name', () => {
    const docs = phoneArtifactDocuments([{ text: '', parts: [plan, shown] }]);
    expect(docs.map((doc) => [doc.title, doc.kind])).toEqual([
      ['Answer from the phone', 'markdown'],
      ['Polish pass', 'html'],
    ]);
    const reply = phoneArtifactReply(docs, { title: 'Polish pass', hint: artifactHint(html) });
    expect(reply?.content).toBe(html);
  });

  it('skips a failed show_plan', () => {
    const failed: MessagePart = { ...shown, status: 'error', result: 'Plan not found' } as MessagePart;
    expect(phoneArtifactText('Done.', [failed])).toBe('Done.');
  });
});

describe('component fences', () => {
  it('leaves a TSX snippet as code and opens a default-exported module', () => {
    const snippet = '```tsx\n<button className="brand-create-btn" onClick={onCreate}>New</button>\n```';
    expect(phoneArtifactText(snippet)).toBe(snippet);
    const module = '```tsx\nexport default function Card() {\n  return <div className="card">Hello there</div>;\n}\n```';
    expect(phoneArtifactText(module)).toContain('```sb-artifact\nCard\n');
  });
});

describe('parseOpenArtifact', () => {
  it('requires a title and keeps an optional hint', () => {
    expect(parseOpenArtifact({ title: 'Dashboard', hint: '<!DOCTYPE html>' }, 'chat-1')).toEqual({
      op: 'open-artifact',
      chatId: 'chat-1',
      title: 'Dashboard',
      hint: '<!DOCTYPE html>',
    });
    expect(parseOpenArtifact({ title: '  ' }, 'chat-1')).toBe('invalid');
  });
});

const sharedHead =
  '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">';

describe('pickArtifactMatch', () => {
  it('prefers a content hint over a shared title, newest first', () => {
    const items = [
      { title: 'HTML artifact', content: '<p>older document that is long enough</p>' },
      { title: 'HTML artifact', content: '<p>newer document that is long enough</p>' },
    ];
    expect(pickArtifactMatch(items, { title: 'HTML artifact', hint: '<p>older' })).toBe(items[0]);
    expect(pickArtifactMatch(items, { title: 'HTML artifact', hint: artifactHint(items[0]!.content) })).toBe(items[0]);
    expect(pickArtifactMatch(items, { title: 'HTML artifact' })).toBe(items[1]);
  });

  it('does not open a later document that only shares opening boilerplate', () => {
    expect(sharedHead.length).toBeGreaterThan(80);
    const items = [
      { title: 'HTML artifact', content: `${sharedHead}<body><p>older unique body</p></body></html>` },
      { title: 'HTML artifact', content: `${sharedHead}<body><p>newer unique body</p></body></html>` },
    ];
    expect(pickArtifactMatch(items, { title: 'HTML artifact', hint: artifactHint(items[0]!.content) })).toBe(items[0]);
  });

  it('uses the title when a shared prefix would match a later pane', () => {
    const items = [
      { title: 'Dashboard', content: `${sharedHead}<body>older</body></html>` },
      { title: 'Settings', content: `${sharedHead}<body>newer</body></html>` },
    ];
    expect(pickArtifactMatch(items, { title: 'Dashboard', hint: sharedHead.slice(0, 80) })).toBe(items[0]);
  });
});

describe('phoneArtifactDocuments', () => {
  it('returns the fence body a chip would open', () => {
    const text = `See this.\n\n\`\`\`html\n${html}\n\`\`\``;
    const docs = phoneArtifactDocuments([{ text }]);
    const reply = phoneArtifactReply(docs, { title: 'Dashboard', hint: artifactHint(html) });
    expect(reply?.kind).toBe('html');
    expect(reply?.content).toContain('Hello from the artifact');
    expect(reply?.truncated).toBe(false);
  });

  it('returns a titled markdown artifact', () => {
    const content = `# Notes\n\n${'A longer document for the side column. '.repeat(6)}`;
    const parts: MessagePart[] = [
      {
        type: 'tool',
        id: 't1',
        name: 'present_artifact',
        status: 'done',
        input: { title: 'Notes', type: 'markdown', content },
      },
    ];
    const reply = phoneArtifactReply(phoneArtifactDocuments([{ text: 'Done.', parts }]), {
      title: 'Notes',
      hint: artifactHint(content),
    });
    expect(reply?.kind).toBe('markdown');
    expect(reply?.content).toBe(content);
  });

  it('truncates a document that would not fit in one phone frame', () => {
    const content = 'x'.repeat(PHONE_ARTIFACT_MAX_CHARS + 20);
    const reply = phoneArtifactReply([{ title: 'Big', content, kind: 'text' }], { title: 'Big' });
    expect(reply?.truncated).toBe(true);
    expect(reply?.content.length).toBe(PHONE_ARTIFACT_MAX_CHARS);
  });
});
