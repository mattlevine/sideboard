import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * S3b's edge e2e (`scripts/mcp-edge-local-e2e.sh --cloud`, Pebble and a real
 * edge, relay, cloud host, connector child, phone client, MCP SDK client and
 * MCP Inspector) writes result.json. These rows read it so the checks table
 * (`checks.mjs --slice s3b…`) counts that run. Skipped when there is no result.
 *
 *   S3B_EDGE_RESULT=.context/cloud-sec/s3b-edge/cloud/result.json node scripts/cloud-sec/checks.mjs --slice s3b-c …
 */

const FILE = process.env.S3B_EDGE_RESULT ?? '';
const RUN = Boolean(FILE) && existsSync(FILE);
const result = (RUN ? JSON.parse(readFileSync(FILE, 'utf8')) : {}) as Record<string, { ok: boolean; value: unknown }> & { failures?: string[]; error?: string };
const rows = (prefix: string) => Object.entries(result).filter(([k]) => k.startsWith(prefix)) as [string, { ok: boolean }][];

describe.skipIf(!RUN)('S3b edge e2e (Pebble, the edge, the connector child, the MCP Inspector)', () => {
  it('ran to the end', () => {
    expect(result.error).toBeUndefined();
    expect(result.failures).toEqual([]);
  });
  for (const [n, what] of [
    [1, 'steering a cloud workspace with the Mac off, through the edge, with the MCP SDK client and the MCP Inspector, consent on the phone'],
    [7, 'a cold restart with no device online answers 503 over TLS, requests work after the phone attests, and a child with no certificate gets no TLS answer'],
    [8, 'TLS ends on the cloud host: the edge saw TLS records only, the key exists only on the host, the relay wrote only that name’s TXT'],
    [10, '#566’s unauthenticated limits through the edge, per client address'],
    [13, 'off by default: no tunnel and no name until Assistants is turned on'],
  ] as const) {
    it(`(s3b check ${n}) ${what}`, () => {
      const mine = rows(`${n}:`);
      expect(mine.length).toBeGreaterThan(0);
      for (const [, r] of mine) expect(r.ok).toBe(true);
    });
  }
});
