import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { MacCloudStatus } from '@sideboard-ai/core';
import { claudeSignInText } from './CloudSignIns';
import { NeedsYouCloud } from './NeedsYouCloud';
import { cloudNeedsYou } from '../lib/cloud-status';

const status = (signIns: MacCloudStatus['signIns']): MacCloudStatus => ({
  configured: true,
  deviceId: 'cloud-1',
  online: true,
  role: 'owner',
  hold: false,
  view: { kind: 'none' } as MacCloudStatus['view'],
  error: null,
  lock: null,
  asks: [],
  notices: [],
  signIns,
});

const ask = { askId: 'signin-claude', service: 'claude' as const, reason: 'missing' as const, title: 'Sign in to Claude for your cloud', detail: 'Cloud turns do not start until you do.' };

describe('NeedsYouCloudSignIns (SL2)', () => {
  it('shows the host’s request with a Sign in button, and counts as needing the person', () => {
    const html = renderToStaticMarkup(createElement(NeedsYouCloud, { status: status([ask]) }));
    expect(html).toContain('Sign in to Claude for your cloud');
    expect(html).toContain('Cloud turns do not start until you do.');
    expect(html).toContain('>Sign in<');
    expect(renderToStaticMarkup(createElement(NeedsYouCloud, { status: status([]) }))).toBe('');
    expect(cloudNeedsYou(status([ask]))).toBe(true);
    expect(cloudNeedsYou(status([]))).toBe(false);
  });

  it('says in Settings whether Claude is signed in, was rejected, or is not', () => {
    expect(claudeSignInText('none', null)).toBe('Not signed in. Claude turns in the cloud do not start until you are.');
    expect(claudeSignInText('rejected', 1)).toBe('Claude rejected this sign-in. Add a new token.');
    expect(claudeSignInText('signed-in', Date.UTC(2026, 11, 25, 12))).toMatch(/^Signed in\. Added .*2026/);
  });
});
