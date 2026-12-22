// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PeerNote } from '@sideboard-ai/core';
import { PeerNoteLine } from './PeerNoteLine';
import { NOOP_CHAT_PREVIEW } from '../lib/chat-preview-context';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const base: PeerNote = { id: 'n1', fromId: 'docs', fromTitle: 'Docs cleanup', text: 'Heads-up: renaming relay.ts', ts: '2026-12-04T10:00:00.000Z' };

let container: HTMLElement;
let root: Root;
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

/** happy-dom has no layout: pretend the note body is `tall` px of content in a 48px clamp. */
function fakeLayout(tall: number) {
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('peer-note-text') ? tall : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
    if (!this.classList.contains('peer-note-text')) return 0;
    return this.classList.contains('expanded') ? tall : Math.min(tall, 48);
  });
}

describe('PeerNoteLine', () => {
  it('names the sender as a link and says whether it was read', () => {
    const html = renderToStaticMarkup(createElement(PeerNoteLine, { note: base, preview: NOOP_CHAT_PREVIEW }));
    expect(html).toContain('Note from');
    expect(html).toContain('Docs cleanup orchestrator');
    expect(html).toContain('Heads-up: renaming relay.ts');
    expect(html).toContain('waiting for the next turn');
    const read = renderToStaticMarkup(
      createElement(PeerNoteLine, { note: { ...base, deliveredAt: '2026-12-04T10:05:00.000Z' }, preview: NOOP_CHAT_PREVIEW }),
    );
    expect(read).toContain('read on its next turn');
  });

  it('renders the body as markdown: bold, a list, and a sideboard://chat link that opens the chat', () => {
    const onOpenThread = vi.fn();
    const text = '**Done:** split the relay\n\n- tests pass\n- PR is up\n\nSee [Relay split](sideboard://chat/child-42).';
    act(() => root.render(createElement(PeerNoteLine, { note: { ...base, text }, preview: NOOP_CHAT_PREVIEW, onOpenThread })));
    const body = container.querySelector('.peer-note-text')!;
    expect(body.querySelector('strong')?.textContent).toBe('Done:');
    expect([...body.querySelectorAll('ul > li')].map((li) => li.textContent)).toEqual(['tests pass', 'PR is up']);
    expect(body.textContent).not.toContain('**');
    expect(body.textContent).not.toContain('](');
    const link = body.querySelector<HTMLAnchorElement>('a.md-thread-link')!;
    expect(link.textContent).toBe('Relay split');
    act(() => link.click());
    expect(onOpenThread).toHaveBeenCalledWith('child-42');
  });

  it('shows no toggle for a short note', () => {
    fakeLayout(16);
    act(() => root.render(createElement(PeerNoteLine, { note: base, preview: NOOP_CHAT_PREVIEW })));
    expect(container.querySelector('.peer-note-toggle')).toBeNull();
    expect(container.querySelector('.peer-note-text.clamped')).toBeNull();
  });

  it('clamps a long note with Show more, and Show less clamps it again', () => {
    fakeLayout(200);
    const text = Array.from({ length: 12 }, (_, i) => `- item ${i + 1}`).join('\n');
    act(() => root.render(createElement(PeerNoteLine, { note: { ...base, text }, preview: NOOP_CHAT_PREVIEW })));
    const toggle = () => container.querySelector<HTMLButtonElement>('.peer-note-toggle')!;
    expect(container.querySelector('.peer-note-text.clamped')).not.toBeNull();
    expect(toggle().textContent).toBe('Show more');
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    act(() => toggle().click());
    expect(container.querySelector('.peer-note-text.clamped')).toBeNull();
    expect(toggle().textContent).toBe('Show less');
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    act(() => toggle().click());
    expect(container.querySelector('.peer-note-text.clamped')).not.toBeNull();
    expect(toggle().textContent).toBe('Show more');
  });
});
