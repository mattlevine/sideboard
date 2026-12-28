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

/** The command in a file's `NOPASSWD:` line, word for word: what sudo compares. */
const allowed = (text: string): string[] => {
  const rules = [...text.matchAll(/sideboard ALL=\(agent\) NOPASSWD: ([^'\n]+)'/g)];
  expect(rules).toHaveLength(1);
  return rules[0]![1]!.split(' ');
};
const RULES = {
  'the Sprite template': () => templateSetupScript({ path: '/tmp/x.tgz', sha256: bundleDigest(Buffer.from('b')) }),
  'the workspace image': () => readFileSync(new URL('../../../../../apps/workspace/Dockerfile', import.meta.url), 'utf8'),
};

describe('the agent helper’s sudo rule', () => {
  it.each(Object.entries(RULES))('allows, word for word, the command the host runs: %s', (_name, text) => {
    spawned.length = 0;
    new SudoAgentSpawner().spawn({ argv: ['git', '--version'], env: {}, cwd: '/' });
    expect(spawned).toEqual([['sudo', '-n', '-u', 'agent', '--', ...allowed(text())]]);
  });

  // `process.execPath` is the file a link resolves to: on a Sprite, mise's Node, which no rule names.
  it('names Node by the link, not by the path this process resolved', () => {
    expect(AGENT_COMMAND).toContain('/usr/local/bin/node');
    expect(AGENT_COMMAND).not.toContain(process.execPath);
  });
});
