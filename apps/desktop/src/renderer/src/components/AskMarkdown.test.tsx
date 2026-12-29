import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PendingPlanQuestions, PlanQuestion } from '@sideboard/plan-ask-user';
import { InlineMarkdown } from './InlineMarkdown';
import { NeedsYouAsk } from './NeedsYouAsk';
import { PlanQuestionsPanel } from './PlanQuestionsPanel';

const noop = () => {};

const question: PlanQuestion = {
  header: 'Pick **one**',
  question: 'Which config should `vite` read?\n\n- `vite.config.ts`\n- *legacy* file',
  options: [
    { label: 'Use `vite.config.ts`', description: 'See [the docs](https://vite.dev) — **recommended**' },
    { label: 'Plain label', description: 'Plain description' },
  ],
};

const pending: PendingPlanQuestions = { id: 't1', signature: 's1', source: 'ask_user', questions: [question] };

describe('ask_user markdown', () => {
  it('leaves plain text looking like plain text', () => {
    const html = renderToStaticMarkup(createElement(InlineMarkdown, { text: 'Plain label' }));
    expect(html).toBe('<span class="md-inline"><span class="md-inline-p">Plain label</span></span>');
  });

  it('renders code, bold, italics, links, and lists as phrasing content', () => {
    const html = renderToStaticMarkup(
      createElement(InlineMarkdown, { text: 'Run `pnpm test` **now**, *maybe*\n\n- a\n- [b](https://x.dev)' }),
    );
    expect(html).toContain('<code>pnpm test</code>');
    expect(html).toContain('<strong>now</strong>');
    expect(html).toContain('<em>maybe</em>');
    expect(html).toMatch(/<span class="md-inline-list">\s*<span class="md-inline-li">a<\/span>/);
    expect(html).toContain('<a href="https://x.dev"');
    // Valid inside a <button>: no block elements.
    expect(html).not.toMatch(/<(p|div|ul|ol|li|pre)\b/);
  });

  it('draws a link as text when the link sits inside a control', () => {
    const html = renderToStaticMarkup(
      createElement(InlineMarkdown, { text: 'See [docs](https://vite.dev)', links: 'text' }),
    );
    expect(html).not.toContain('<a ');
    expect(html).toContain('<span class="md-inline-link" title="https://vite.dev">docs</span>');
  });

  it('renders the composer panel header, question body, and options as markdown', () => {
    const html = renderToStaticMarkup(
      createElement(PlanQuestionsPanel, { pending, onSubmit: noop, onDismiss: noop }),
    );
    expect(html).toContain('<strong>one</strong>');
    // Question body is block markdown: a real list.
    expect(html).toMatch(/<ul>\s*<li><code[^>]*>vite\.config\.ts<\/code><\/li>/);
    expect(html).toContain('<em>legacy</em>');
    // Options keep their numbering; their links never become anchors.
    expect(html).toContain('plan-question-option-num" aria-hidden="true">1</span>');
    expect(html).toContain('<code>vite.config.ts</code>');
    expect(html).toContain('<span class="md-inline-link" title="https://vite.dev">the docs</span>');
    expect(html).toContain('Other…');
    const options = html.split('<button').filter((b) => b.includes('plan-question-option'));
    for (const option of options) expect(option.split('</button>')[0]).not.toContain('<a ');
  });

  it('keeps what the composer row showed, beside Send, while the panel replaces it', () => {
    const corner = createElement('span', { className: 'cloud-lead-icon' });
    const html = renderToStaticMarkup(
      createElement(PlanQuestionsPanel, { pending, onSubmit: noop, onDismiss: noop, corner }),
    );
    expect(html).toMatch(/<div class="plan-questions-actions"><span class="cloud-lead-icon"><\/span><button[^>]*plan-questions-send/);
  });

  it('renders Needs you choices and question text as markdown', () => {
    const single = renderToStaticMarkup(
      createElement(NeedsYouAsk, { questions: [question], busy: false, onSend: noop }),
    );
    expect(single).toContain('<code>vite.config.ts</code>');
    expect(single).toContain('<strong>recommended</strong>');
    expect(single).not.toContain('<a ');

    const form = renderToStaticMarkup(
      createElement(NeedsYouAsk, {
        questions: [question, { ...question, question: 'Second **one**?', header: undefined }],
        busy: false,
        onSend: noop,
      }),
    );
    expect(form).toContain('needs-you-question-header"><span class="md-inline"><span class="md-inline-p">Pick <strong>one</strong>');
    expect(form).toMatch(/<ul>\s*<li><code[^>]*>vite\.config\.ts<\/code><\/li>/);
    expect(form).toContain('Second <strong>one</strong>?');
  });

  it('leaves a single question\'s header and text to the card', () => {
    const multiTap = renderToStaticMarkup(
      createElement(NeedsYouAsk, { questions: [{ ...question, multiSelect: true }], busy: false, onSend: noop }),
    );
    // The Needs you card draws one question's header and body outside any button.
    expect(multiTap).not.toContain('needs-you-question-header');
    expect(multiTap).not.toContain('needs-you-question-text');
  });
});
