import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { MacCloudStatus } from '@sideboard-ai/core';
import { NeedsYouCloud } from './NeedsYouCloud';
import { cloudNeedsYou, needsYouSettledEmpty } from '../lib/cloud-status';

/** S3b (§17.4): an assistant's consent, merge or archive in the Mac's Needs you, answered on the phone. */

const consent = {
  askId: 'ar_1',
  codes: ['AAAA-BBBB', 'CCCC-DDDD', 'EEEE-FFFF'],
  redirectHost: 'claude.ai',
  verification: 'cimd' as const,
  clientName: 'Claude',
  metadataHost: 'claude.ai',
  scopes: ['cloud:read', 'cloud:write'],
  projectNames: ['alpha'],
};
const merge = { askId: 'merge-1', kind: 'merge' as const, title: 'Merge PR #7?', detail: 'acme/app into main', workspace: 'ws_aaaaaaaa', fields: {} };

const status = (patch: Partial<MacCloudStatus>): MacCloudStatus => ({
  configured: true,
  deviceId: 'cloud-1',
  online: true,
  role: 'client',
  hold: false,
  view: { kind: 'none' } as MacCloudStatus['view'],
  error: null,
  lock: null,
  asks: [],
  ...patch,
});

const empty = (cloud: MacCloudStatus) => needsYouSettledEmpty({ reviewsReady: true, reviewsError: null, rows: 0, reviews: 0, connectorPending: 0, mcpSignIns: 0, cloud, cloudRows: [] });

describe('Needs you: assistants on the cloud host (S3b)', () => {
  it('an assistant’s consent alone keeps Needs you from reading empty, and shows the request without any signing control', () => {
    const s = status({ consents: [consent] });
    expect(cloudNeedsYou(s)).toBe(true);
    expect(empty(s)).toBe(false);
    const html = renderToStaticMarkup(createElement(NeedsYouCloud, { status: s }));
    expect(html).toContain('An assistant asks to use your cloud');
    expect(html).toContain('claude.ai');
    expect(html).toContain('(self-reported)');
    expect(html).toContain('Approve or deny on your phone');
    // Phone-only (§17.4): no Allow, Deny or code picker on the Mac, and the browser's code is not shown here.
    expect(html).not.toMatch(/<button/);
    expect(html).not.toContain('AAAA-BBBB');
  });

  it('a merge request alone counts too, again with no signing control', () => {
    const s = status({ writeAsks: [merge] });
    expect(cloudNeedsYou(s)).toBe(true);
    expect(empty(s)).toBe(false);
    const html = renderToStaticMarkup(createElement(NeedsYouCloud, { status: s }));
    expect(html).toContain('Merge PR #7?');
    expect(html).not.toMatch(/<button/);
  });

  it('with nothing open, Needs you is empty', () => {
    expect(cloudNeedsYou(status({ consents: [], writeAsks: [] }))).toBe(false);
    expect(empty(status({}))).toBe(true);
  });
});
