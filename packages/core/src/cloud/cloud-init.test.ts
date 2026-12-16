import { afterEach, describe, expect, it } from 'vitest';
import { init } from './cli/manage.js';
import { cloudStackView } from './mac-stack-view.js';
import { updateMacCloudState } from './mac-state.js';
import { readStackConfig } from './stack-config.js';
import { startCliStack, type CliStack } from './testing/cli-stack.js';

// The first run on Sprites (docs/cloud-preview.md): init records the Sprites org slug, so
// `deploy --workspaces` does not stop to ask for a hand edit of stack.toml.
describe('sideboard cloud init on Sprites', () => {
  let stack: CliStack;
  afterEach(async () => {
    await stack?.close();
  });

  it('writes --sprites-org into stack.toml and says the next command', async () => {
    stack = await startCliStack();
    await init(stack.deps, { name: 'trial', org: 'sideboard-stack', release: '0.1.391', spritesOrg: 'my-sprites' });
    const config = readStackConfig(stack.deps.dir);
    expect(config?.workspaces.provider).toBe('sprites');
    expect(config?.sprites.org).toBe('my-sprites');
    expect(stack.out.at(-1)).toBe('Next: sideboard cloud deploy --workspaces, then approve in Needs you on this Mac.');
    // Settings → Cloud shows Sprites' dollar caps, and counts a Connector key as a secret in the cloud.
    expect(cloudStackView(stack.deps.dir)).toMatchObject({ provider: 'sprites', sprites: { maxMonthlyCents: 3000, spendLimitCents: 2000 }, secretsInCloud: 0 });
    updateMacCloudState((s) => ({ ...s, stack: { ...(s.stack ?? {}), sprites: { connectors: { '': [{ kind: 'anthropic', id: 'c1', key: 'ANTHROPIC_API_KEY', revision: 'r1' }] } } } }), stack.deps.dir);
    expect(cloudStackView(stack.deps.dir)?.secretsInCloud).toBe(1);
  });

  it('without it, says how to add it; a bad slug writes nothing', async () => {
    stack = await startCliStack();
    await init(stack.deps, { name: 'trial', org: 'sideboard-stack', release: '0.1.391' });
    expect(stack.out.at(-1)).toMatch(/run init again with --sprites-org <slug>/);
    await expect(init(stack.deps, { name: 'other', org: 'sideboard-stack', release: '0.1.391', spritesOrg: 'Not A Slug' })).rejects.toThrow(/not a Sprites org slug/);
    expect(readStackConfig(stack.deps.dir)?.name).toBe('trial');
  });
});
