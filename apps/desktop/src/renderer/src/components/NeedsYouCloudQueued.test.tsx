import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { cloudNeedsYou } from '../lib/cloud-status';
import { NeedsYouCloudQueued } from './NeedsYouCloudQueued';

const held = { id: 'a', chatId: 'c', title: 'Fix the login', text: 'ship it', at: Date.parse('2026-12-24T10:00:00Z'), why: 'old' as const };

describe('NeedsYouCloudQueued (C10)', () => {
  it('asks before sending a message that waited more than a day', () => {
    const html = renderToStaticMarkup(createElement(NeedsYouCloudQueued, { queued: [held] }));
    expect(html).toContain('Send this to “Fix the login”?');
    expect(html).toContain('ship it');
    expect(html).toContain('more than a day ago');
    expect(html).toContain('Discard');
    expect(html).toContain('Send');
  });

  it('says to check the chat when it may already have gone, and shows nothing with none', () => {
    expect(renderToStaticMarkup(createElement(NeedsYouCloudQueued, { queued: [{ ...held, why: 'unsure' }] }))).toContain('Check the chat before sending it again');
    expect(renderToStaticMarkup(createElement(NeedsYouCloudQueued, { queued: [] }))).toBe('');
  });

  it('only shows one that was not sent, to be read and dismissed', () => {
    const html = renderToStaticMarkup(createElement(NeedsYouCloudQueued, { queued: [{ ...held, why: 'dropped' }] }));
    expect(html).toContain('Not sent to “Fix the login”');
    expect(html).toContain('ship it');
    expect(html).toContain('Dismiss');
    expect(html).not.toContain('>Send<');
  });

  it('counts as needing the person', () => {
    const status = { view: { kind: 'ready' }, asks: [], queued: [held] } as unknown as Parameters<typeof cloudNeedsYou>[0];
    expect(cloudNeedsYou(status)).toBe(true);
  });
});
