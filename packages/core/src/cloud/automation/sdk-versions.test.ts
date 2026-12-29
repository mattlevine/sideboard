/**
 * The responder's model client is a newer `@anthropic-ai/sdk` under its own
 * name. The Claude Agent SDK takes that package as a peer, so it must stay on
 * the version it had: every Claude chat runs on it.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

/** The version `name` resolves to from `from`. */
function version(from: string, name: string): string {
  let dir = dirname(createRequire(from).resolve(name));
  for (;;) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: string; version?: string };
      if (pkg.name === '@anthropic-ai/sdk') return pkg.version!;
    } catch {
      // Not a package folder.
    }
    const up = dirname(dir);
    if (up === dir) throw new Error(`no package.json above ${name}`);
    dir = up;
  }
}

describe('the Anthropic clients', () => {
  const here = import.meta.url;

  it('keeps the Claude Agent SDK on 0.131, and gives the responder its own newer client', () => {
    const agentSdk = createRequire(here).resolve('@anthropic-ai/claude-agent-sdk');
    expect(version(agentSdk, '@anthropic-ai/sdk')).toMatch(/^0\.131\./);
    expect(version(here, '@anthropic-ai/sdk-responder')).toMatch(/^1\./);
  });
});
