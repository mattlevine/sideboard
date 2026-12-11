import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { AgentDecision } from '@sideboard-ai/core';
import { NeedsYouDecision } from './NeedsYouDecision';

function render(decision: AgentDecision): string {
  return renderToStaticMarkup(
    createElement(NeedsYouDecision, { decision, reason: `Complete "${decision.title}"`, busy: false, onSubmit: () => {} }),
  );
}

describe('NeedsYouDecision', () => {
  it('shows one input per schema field', () => {
    const html = render({
      kind: 'schema',
      id: 'signup',
      title: 'Signup',
      fields: [{ name: 'name', label: 'Name', required: true }, { name: 'tier', label: 'Tier', options: ['free', 'pro'] }],
    });
    expect(html).toContain('aria-label="Name"');
    expect(html).toContain('>free<');
    expect(html).not.toContain('did not come through');
  });

  it('asks for a written answer when the form fields did not come through, never a bare Submit', () => {
    const html = render({ kind: 'schema', id: 'x', title: 'Signup' });
    expect(html).toContain('did not come through');
    expect(html).toContain('<textarea');
    // Submit stays disabled until something is written.
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Submit<\/button>/);
  });

  it('keeps an artifact acknowledgement a single button', () => {
    const html = render({ kind: 'artifact', id: 'a', title: 'Notes' });
    expect(html).not.toContain('<textarea');
    expect(html).toContain('>Acknowledge<');
  });
});
