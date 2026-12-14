import { CloudHost, type CrashPoint } from './cloud-host.js';
import { CloudHostStore, parseVaultKey } from './host-store.js';

/**
 * `sideboard serve --cloud`: the cloud host process (docs/system/self-hosted-cloud.md
 * §1, §6.1). Headless and Linux-first: no caffeinate, no Keychain, no desktop
 * store. Its only outbound connection is the relay; it opens no port.
 *
 * Env (Fly secrets on the host app, set by `deploy`):
 *   SIDEBOARD_CLOUD_VAULT_KEY      32 bytes, hex or base64. Encrypts the vault, identity key, relay secret.
 *   SIDEBOARD_CLOUD_VAULT_KEY_NEXT set only during `rotate vault-key`: re-encrypt with it, then use it.
 *   SIDEBOARD_CLOUD_RELAY_URL      wss://<relay>/remote (the deploying Mac's relay)
 *   SIDEBOARD_CLOUD_DEVICE_ID      cloud-… from `device_enroll`
 *   SIDEBOARD_CLOUD_ENROLL_TOKEN   one-time; spent on the first `host_register`
 *   SIDEBOARD_CLOUD_OWNER_SECRET   one-time; unset by the CLI after the owner commit
 *   SIDEBOARD_CLOUD_DATA_DIR       the volume (default /data)
 *   SIDEBOARD_CLOUD_LABEL          name shown in Settings → Remote
 *
 * Every secret is read once and removed from `process.env`.
 */

const SECRET_ENV = ['SIDEBOARD_CLOUD_VAULT_KEY', 'SIDEBOARD_CLOUD_VAULT_KEY_NEXT', 'SIDEBOARD_CLOUD_ENROLL_TOKEN', 'SIDEBOARD_CLOUD_OWNER_SECRET'] as const;

export type CloudServeHandle = { host: CloudHost; stop: () => void };

export function startCloudHostFromEnv(env: NodeJS.ProcessEnv = process.env, log: (line: string) => void = console.log): CloudServeHandle {
  const need = (key: string) => {
    const value = env[key]?.trim();
    if (!value) throw new Error(`${key} is required for sideboard serve --cloud`);
    return value;
  };
  const vaultKey = parseVaultKey(need('SIDEBOARD_CLOUD_VAULT_KEY'));
  const nextKey = env.SIDEBOARD_CLOUD_VAULT_KEY_NEXT?.trim() ? parseVaultKey(env.SIDEBOARD_CLOUD_VAULT_KEY_NEXT) : null;
  const relayUrl = need('SIDEBOARD_CLOUD_RELAY_URL');
  const deviceId = need('SIDEBOARD_CLOUD_DEVICE_ID');
  const enrollToken = env.SIDEBOARD_CLOUD_ENROLL_TOKEN?.trim() || undefined;
  const ownerSecret = env.SIDEBOARD_CLOUD_OWNER_SECRET?.trim() || undefined;
  const testCrash = env.SIDEBOARD_CLOUD_TEST_HOOKS === '1' ? (env.SIDEBOARD_CLOUD_TEST_CRASH?.trim() as CrashPoint | undefined) : undefined;
  for (const key of SECRET_ENV) delete env[key];

  const store = new CloudHostStore(env.SIDEBOARD_CLOUD_DATA_DIR?.trim() || '/data', vaultKey);
  // `rotate vault-key`, step 1: the next key is set alongside; re-encrypt and use it.
  if (nextKey) store.rotateTo(nextKey);
  else store.publishKeyId();
  const host = new CloudHost({
    store,
    relayUrl,
    deviceId,
    ...(enrollToken ? { enrollToken } : {}),
    ...(ownerSecret ? { ownerSecret } : {}),
    label: env.SIDEBOARD_CLOUD_LABEL?.trim() || 'Cloud',
    log,
    ...(testCrash ? { crashAt: testCrash } : {}),
  });
  log(`cloud host ${host.identity.publicKey} (${host.binding}${host.locked ? ', locked' : ''}); connecting to the relay`);
  host.start();
  return { host, stop: () => host.stop() };
}
