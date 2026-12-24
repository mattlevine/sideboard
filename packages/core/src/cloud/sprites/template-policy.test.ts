import { afterEach, describe, expect, it } from 'vitest';
import { startFakeSprites, type FakeSpritesServer } from '../testing/fake-sprites-http.js';
import { ensureTemplate } from './provision.js';
import { SpritesHttp } from './sprites-http.js';
import { bundleDigest, templateSetupScript } from './template-setup.js';

/**
 * The network a release template is built with (§21.3, §21.5): what its setup
 * script downloads from is reachable while it runs, and nothing is afterwards.
 */

const script = templateSetupScript({ path: '/tmp/x.tgz', sha256: bundleDigest(Buffer.from('b')) });
/** The registry the script's npm install names. */
const registry = new URL(/--registry=(\S+)/.exec(script)?.[1] ?? 'https://registry.npmjs.org').hostname;
const DENY = [{ action: 'deny' as const, domain: '*' }];

describe('the template’s setup network', () => {
  let server: FakeSpritesServer;
  afterEach(() => server?.close());

  async function fake() {
    server = await startFakeSprites();
    return { fake: server.fake, admin: new SpritesHttp(server.fake.orgToken(), server.url) };
  }

  it('reaches the npm registry the pinned CLIs come from, only while the setup runs', async () => {
    const { fake: platform, admin } = await fake();
    const during: boolean[] = [];
    const built = await ensureTemplate(admin, {
      stack: 'sbsp',
      release: '1',
      policy: DENY,
      prepare: async (name) => void during.push(platform.allowsHost(name, registry), platform.allowsHost(name, 'archive.ubuntu.com'), platform.allowsHost(name, 'example.com')),
    });
    expect(script).toContain(`--registry=https://${registry}`);
    expect(during).toEqual([true, true, false]);
    expect(platform.allowsHost(built.name, registry)).toBe(false);
  });

  it('goes back to deny-all when the setup fails', async () => {
    const { fake: platform, admin } = await fake();
    let name = '';
    await expect(
      ensureTemplate(admin, {
        stack: 'sbsp',
        release: '1',
        policy: DENY,
        prepare: async (n) => {
          name = n;
          throw new Error('npm failed');
        },
      }),
    ).rejects.toThrow('npm failed');
    expect(platform.allowsHost(name, registry)).toBe(false);
    expect(platform.allowsHost(name, 'archive.ubuntu.com')).toBe(false);
  });
});
