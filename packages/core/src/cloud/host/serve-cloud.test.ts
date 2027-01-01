import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { generateOwnerSecret } from '../keys.js';
import { automationTemplateName } from '../sprites/naming.js';
import { SpritesHttp } from '../sprites/sprites-http.js';
import { startFakeSprites } from '../testing/fake-sprites-http.js';
import { startCloudHostFromEnv } from './serve-cloud.js';

/**
 * What a served host lists (docs/system/cloud-automations-sandbox.md): automations
 * only where `deploy` left their template and token. No relay answers here.
 */

let cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

const sprites = (extra: Record<string, unknown> = {}) => ({
  SIDEBOARD_CLOUD_SPRITES: JSON.stringify({ stack: 'sbsp', release: '1', templateCheckpoint: 'v1', ...extra }),
  SIDEBOARD_CLOUD_SPRITES_HOST_TOKEN: 'made-up-host-token',
  SIDEBOARD_CLOUD_SPRITES_FORK_TOKEN: 'made-up-fork-token',
});
const automations = { automations: { template: automationTemplateName('sbsp', '1'), checkpoint: 'v1' } };
const token = { SIDEBOARD_CLOUD_SPRITES_AUTOMATION_TOKEN: 'made-up-automation-token' };

async function served(env: Record<string, string>): Promise<readonly string[] | undefined> {
  const server = await startFakeSprites();
  const data = mkdtempSync(join(tmpdir(), 'sb-serve-cloud-'));
  const handle = startCloudHostFromEnv(
    {
      SIDEBOARD_CLOUD_VAULT_KEY: randomBytes(32).toString('hex'),
      SIDEBOARD_CLOUD_RELAY_URL: 'ws://127.0.0.1:9/remote',
      SIDEBOARD_CLOUD_DEVICE_ID: 'made-up-device',
      SIDEBOARD_CLOUD_OWNER_SECRET: generateOwnerSecret(),
      SIDEBOARD_CLOUD_DATA_DIR: data,
      ...env,
    },
    () => {},
    { router: { port: 0, host: '127.0.0.1' }, spritesFor: (t) => new SpritesHttp(t, server.url) },
  );
  cleanup.push(() => rmSync(data, { recursive: true, force: true }), () => server.close(), () => handle.stop());
  return handle.host.opts.lists;
}

describe('serve --cloud: what the host lists', () => {
  it('lists automations on a host deployed with their template and token', async () => {
    expect(await served({ ...sprites(automations), ...token })).toEqual(['automations', 'prompt-automations']);
  });

  it('lists nothing on a host deployed without what a run needs', async () => {
    expect(await served({})).toEqual([]);
    expect(await served(sprites(automations))).toEqual([]);
    expect(await served({ ...sprites(), ...token })).toEqual([]);
  });
});
