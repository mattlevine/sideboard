import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CloudMcpAsk, MacCloudStatus } from '@sideboard-ai/core';
import { NeedsYouCloud } from './NeedsYouCloud';
import { NeedsYouCloudAsks } from './NeedsYouCloudAsks';
import { cloudNeedsYou } from '../lib/cloud-status';

const ask: CloudMcpAsk = {
  askId: 'mcp-1',
  title: 'Allow delete_issue on issues?',
  detail: '{"id":1}',
  server: 'srv-a',
  tool: 'delete_issue',
  workspace: 'ws-a',
  launch: 'launch-1',
};

const status = (asks: CloudMcpAsk[]): MacCloudStatus => ({
  configured: true,
  deviceId: 'cloud-1',
  online: true,
  role: 'client',
  hold: false,
  view: { kind: 'none' } as MacCloudStatus['view'],
  error: null,
  lock: null,
  asks,
  notices: [],
  signIns: [],
});

describe('NeedsYouCloudAsks (S3 mcp-write)', () => {
  it('shows the server, tool, argument summary and workspace with Allow and Deny', () => {
    const html = renderToStaticMarkup(createElement(NeedsYouCloudAsks, { asks: [ask] }));
    expect(html).toContain('Allow delete_issue on issues?');
    expect(html).toContain('{&quot;id&quot;:1}');
    expect(html).toContain('ws-a');
    expect(html).toContain('srv-a');
    expect(html).toContain('delete_issue');
    expect(html).toContain('>Allow<');
    expect(html).toContain('>Deny<');
  });

  it('appears in Needs you after host approval, and counts as needing the person', () => {
    expect(renderToStaticMarkup(createElement(NeedsYouCloud, { status: status([ask]) }))).toContain('Allow delete_issue on issues?');
    expect(renderToStaticMarkup(createElement(NeedsYouCloud, { status: status([]) }))).toBe('');
    expect(cloudNeedsYou(status([ask]))).toBe(true);
    expect(cloudNeedsYou(status([]))).toBe(false);
  });

  it('keeps many asks in a bounded, scrolling section, so every Allow and Deny stays reachable (second review, #7)', () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ ...ask, askId: `mcp-${i}` }));
    const html = renderToStaticMarkup(createElement(NeedsYouCloudAsks, { asks: many }));
    expect(html).toContain('class="needs-you-connectors cloud-asks"');
    expect(html.match(/>Allow</g)).toHaveLength(12);
    const css = readFileSync(join(__dirname, '../styles/connectors.css'), 'utf8');
    const rule = /\.cloud-asks\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(rule).toMatch(/max-height:\s*40vh/);
    expect(rule).toMatch(/overflow-y:\s*auto/);
  });
});
