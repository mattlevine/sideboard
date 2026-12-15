import { describe, expect, it } from 'vitest';
import { secretRowView, type Secret } from './CloudAccessSettings';

const row = (over: Partial<Secret>): Secret => ({ id: 'env::GH_TOKEN', key: 'GH_TOKEN', project: '', version: 1, revoke: null, cloudOnly: false, ...over });

describe('Settings → Remote → what your cloud host holds', () => {
  it('offers Mark cloud-only for a key shared with this Mac, never for an MCP server (fourth review of #600, #3)', () => {
    expect(secretRowView(row({}))).toEqual({ hint: ' · shared with this Mac: cloud workspaces do not get it', markable: true });
    expect(secretRowView(row({ cloudOnly: true, version: 2 }))).toEqual({ hint: ' · in your cloud (v2)', markable: false });
    // An MCP server's credentials stay on the cloud host: no mark, and not "shared with this Mac".
    expect(secretRowView(row({ id: 'mcp:abc123', key: 'linear', version: 3 }))).toEqual({ hint: ' · MCP server in your cloud (v3)', markable: false });
    expect(secretRowView(row({ revoke: 'revoked-on-host' }))).toEqual({ hint: ' · Revoked on your cloud host', markable: false });
  });
});
