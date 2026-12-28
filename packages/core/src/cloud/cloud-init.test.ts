import { afterEach, describe, expect, it } from 'vitest';
import { init } from './cli/manage.js';
import { cloudStackView } from './mac-stack-view.js';
import { updateMacCloudState } from './mac-state.js';
import { readStackConfig } from './stack-config.js';
import { startCliStack, type CliStack } from './testing/cli-stack.js';
import { startFakeSprites, type FakeSpritesServer } from './testing/fake-sprites-http.js';
import { mintOrgToken, SpritesHttp } from './sprites/sprites-http.js';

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

// The orgs the person does not have to find (the first real setup: `--org personal` was refused, and the
// Sprites slug was looked for in a dashboard).
describe('sideboard cloud init works out the orgs', () => {
  const REAL = 'sam-personal-123';
  let stack: CliStack;
  let server: FakeSpritesServer | null = null;
  afterEach(async () => {
    await server?.close();
    server = null;
    await stack?.close();
  });

  /** `fly orgs list` calls the personal org "personal"; the token lists its real slug. */
  const fly = (orgs: string[], personal: string | null = REAL) => ({ whoami: async () => ({ orgs }), personalOrgSlug: async () => personal });
  const sprites = (s: FakeSpritesServer) => ({
    flyLoginToken: async () => s.fake.flyLogin,
    mintOrgToken: (_fly: string, org: string, description: string) => mintOrgToken(s.fake.flyLogin, org, description, s.url),
    api: (token: string) => new SpritesHttp(token, s.url),
    bundle: async () => Buffer.from(''),
  });

  it('maps --org personal to the real slug, and still warns about the personal org', async () => {
    stack = await startCliStack();
    await init({ ...stack.deps, identity: fly([REAL, 'work']) }, { name: 'trial', org: 'personal', release: '0.1.400' });
    expect(readStackConfig(stack.deps.dir)?.fly.org).toBe(REAL);
    expect(stack.out).toContain(`Fly org: ${REAL}.`);
    expect(stack.out.join('\n')).toMatch(/Warning: "personal" is a shared org/);
  });

  it('takes the only org, and checks that Sprites has it with a token it revokes', async () => {
    stack = await startCliStack();
    server = await startFakeSprites();
    await init({ ...stack.deps, identity: fly(['solo']), sprites: sprites(server) }, { name: 'trial', release: '0.1.400' });
    const config = readStackConfig(stack.deps.dir);
    expect([config?.fly.org, config?.sprites.org]).toEqual(['solo', 'solo']);
    expect(stack.out).toContain('Sprites org: solo.');
    const tokens = await new SpritesHttp(server.fake.orgToken('check'), server.url).listTokens();
    expect(tokens.filter((t) => t.description.startsWith('sideboard trial init') && !t.revoked)).toEqual([]);
    expect(stack.out.at(-1)).toMatch(/^Next: sideboard cloud deploy --workspaces/);
  });

  it('writes no Sprites org Sprites refused, and says how to find it', async () => {
    stack = await startCliStack();
    server = await startFakeSprites();
    const refused = { ...sprites(server), mintOrgToken: async () => Promise.reject(new Error('organization not found')) };
    await init({ ...stack.deps, identity: fly(['solo']), sprites: refused }, { name: 'trial', release: '0.1.400' });
    expect(readStackConfig(stack.deps.dir)?.sprites.org).toBe('');
    expect(stack.out.join('\n')).toMatch(/Could not check for a Sprites org "solo": organization not found/);
    expect(stack.out.at(-1)).toMatch(/fly sprites api -o <fly-org> \/v1\/sprites/);
  });

  it('warns even when the personal-org lookup fails, and says it could not check', async () => {
    stack = await startCliStack();
    await init({ ...stack.deps, identity: fly([REAL], null) }, { name: 'trial', org: REAL, release: '0.1.400' });
    expect(stack.out.join('\n')).toContain(`Warning: could not check whether "${REAL}" is your personal org`);
  });

  it('never guesses: several orgs need --org, and "personal" needs the lookup', async () => {
    stack = await startCliStack();
    await expect(init({ ...stack.deps, identity: fly(['a', 'b']) }, { name: 'trial', release: '0.1.400' })).rejects.toThrow('Pass --org <slug>. Your Fly token can use: a, b.');
    await expect(init({ ...stack.deps, identity: fly(['work'], null) }, { name: 'trial', org: 'personal', release: '0.1.400' })).rejects.toThrow('Your Fly token cannot use org "personal". Orgs: work');
    // The stack this Mac had is untouched.
    expect(readStackConfig(stack.deps.dir)?.name).toBe('matt');
  });
});
