import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PlanHeaderButton } from './PlanHeaderButton';
import { PLAN_PANE_ID, type ChatArtifact } from '../lib/right-pane';

const plan: ChatArtifact = { id: PLAN_PANE_ID, title: 'Ship the relay', kind: 'html', language: 'html', content: '<p>plan</p>', source: 'tool' };
const noop = () => {};

describe('PlanHeaderButton', () => {
  it('draws nothing for a chat that owns no plan (or while the board loads)', () => {
    expect(renderToStaticMarkup(createElement(PlanHeaderButton, { plan: null, showing: false, onOpen: noop }))).toBe('');
    expect(renderToStaticMarkup(createElement(PlanHeaderButton, { plan: undefined, showing: false, onOpen: noop }))).toBe('');
  });

  it('offers Plan, pressed while the plan tab is on screen', () => {
    const closed = renderToStaticMarkup(createElement(PlanHeaderButton, { plan, showing: false, onOpen: noop }));
    expect(closed).toContain('>Plan</button>');
    expect(closed).toContain('aria-pressed="false"');
    expect(closed).toContain('Open the plan');
    const open = renderToStaticMarkup(createElement(PlanHeaderButton, { plan, showing: true, onOpen: noop }));
    expect(open).toContain('aria-pressed="true"');
    expect(open).toContain(' active');
  });
});
