import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { bundleDigest, templateSetupScript } from '../sprites/template-setup.js';
import { SudoAgentSpawner } from './entry.js';
import { AGENT_COMMAND } from './wire.js';

/**
 * The workspace host runs git and every harness through one sudo rule, which
 * matches its command word for word. On a Sprite `/usr/local/bin/node` is a
 * link to mise's Node, so `process.execPath` is another path: sudo refused
 * every launch, and nothing ever ran in a Sprites workspace (the second
 * lid-close test).
 */

const spawned = vi.hoisted(() => [] as string[][]);
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn: (cmd: string, args: string[]) => {
    spawned.push([cmd, ...args]);
    return Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true });
  },
}));

describe('the agent helper’s sudo rule', () => {
  it('is the command the host runs, naming Node by the path the rule has and not the one this process resolved', () => {
    new SudoAgentSpawner().spawn({ argv: ['git', '--version'], env: {}, cwd: '/' });
    expect(spawned[0]).toEqual(['sudo', '-n', '-u', 'agent', '--', ...AGENT_COMMAND]);
    expect(AGENT_COMMAND).toContain('/usr/local/bin/node');
    expect(spawned[0]).not.toContain(process.execPath);
  });

  it('is the rule in the Sprite template and in the workspace image', () => {
    const rule = `NOPASSWD: ${AGENT_COMMAND.join(' ')}'`;
    expect(templateSetupScript({ path: '/tmp/x.tgz', sha256: bundleDigest(Buffer.from('b')) })).toContain(rule);
    expect(readFileSync(new URL('../../../../../apps/workspace/Dockerfile', import.meta.url), 'utf8')).toContain(rule);
  });
});
