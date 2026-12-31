import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { cloudApprovalSealMatches, sealCloudApproval, setCommandSealKey } from '../../store/command-definition.js';
import { generateSigningKeyPair } from '../keys.js';
import { commitCloudRuns, prepareCloudRuns, type PreparedCloudRuns } from './mac-grant.js';

/** F17 slice 4: no agent tool or CLI command approves cloud runs. */
describe('cloud runs are approved only in the app', () => {
  it('neither shows nor signs a grant without the app’s key', () => {
    setCommandSealKey(null);
    const draft = { sourceFiles: [], limits: { maxRequestsPerRun: 1 }, safeToRunTwice: false, keyExpiry: {} };
    expect(() => prepareCloudRuns('auto-1', draft, { cloudDir: '/nowhere' })).toThrow(/only in Sideboard\.app/);
    const prepared = { grant: { id: 'auto-1' }, keyExpiry: {}, detail: '' } as unknown as PreparedCloudRuns;
    expect(() => commitCloudRuns(prepared, { device: generateSigningKeyPair(), host: 'host' })).toThrow(/only in Sideboard\.app/);
    expect(() => sealCloudApproval('sig')).toThrow(/only in Sideboard\.app/);
  });

  it('seals one approval with one key', () => {
    setCommandSealKey(randomBytes(32));
    const seal = sealCloudApproval('sig');
    expect(cloudApprovalSealMatches('sig', seal)).toBe(true);
    expect(cloudApprovalSealMatches('other', seal)).toBe(false);
    setCommandSealKey(randomBytes(32));
    expect(cloudApprovalSealMatches('sig', seal)).toBe(false);
    setCommandSealKey(null);
    expect(cloudApprovalSealMatches('sig', seal)).toBe(false);
  });

  it('gives no agent tool, agent RPC method or CLI command a way in', () => {
    const src = fileURLToPath(new URL('../../', import.meta.url));
    const roots = [join(src, 'mcp'), join(src, 'agent-rpc'), join(src, '../../cli/src')];
    const approval = /approveCloudRuns|prepareCloudRuns|commitCloudRuns|putCloudRunsRecord|automations\.approve|setCommandSealKey\(|preparePromptRun|commitPromptRun|putPromptCloudRecord|prompts\.approve/;
    let looked = 0;
    for (const root of roots) {
      for (const name of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
        if (!/\.tsx?$/.test(name) || /\.test\.tsx?$/.test(name)) continue;
        looked += 1;
        expect({ name, hit: approval.exec(readFileSync(join(root, name), 'utf8'))?.[0] }).toEqual({ name, hit: undefined });
      }
    }
    expect(looked).toBeGreaterThan(30);
  });
});
