import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { RelayAccountStore } from '../../relay/accounts.js';
import { enrollRemoteCloudHost } from '../../relay/cloud-http.js';
import { startRelayServer } from '../../relay/server.js';
import { bootstrapKeyPair, generateOwnerSecret } from '../keys.js';
import { startCloudHostFromEnv } from '../host/serve-cloud.js';
import { updateMacCloudState } from '../mac-state.js';
import { defaultStackConfig, writeStackConfig } from '../stack-config.js';

/**
 * A local cloud stack for looking at the desktop UI (not a check): a relay on
 * 127.0.0.1, a cloud host on a temp volume, and the state `deploy` would leave
 * in the dev app's cloud dir. Prints the relay URL and an account token for
 * the dev store. Canary values only.
 *
 *   node <bundle> --dir <scratch> --cloud-dir <dev store>/cloud --port 47920 [--sprites-org <slug>] [--assistants [--runner-file <path>]]
 *
 * With `--sprites-org`, the stack runs its workspaces on Sprites (§21), as a new stack does.
 * `--assistants` (S3b): the connector's HTTP front on 127.0.0.1:<port + 1>,
 * in-process (no edge, no child), so Settings → Cloud → Assistants and the
 * consent row can be looked at. A Mac has no isolated launcher, so the demo
 * lifts that refusal for itself.
 */
const args = process.argv.slice(2);
const arg = (n: string) => args[args.indexOf(n) + 1]!;
const spritesOrg = args.includes('--sprites-org') ? arg('--sprites-org') : null;
const dir = arg('--dir');
const cloudDir = arg('--cloud-dir');
const port = Number(arg('--port'));
mkdirSync(dir, { recursive: true });
const accountsPath = join(dir, 'accounts.sqlite');
await startRelayServer({ skipSocketMode: true, port, host: '127.0.0.1', accountsPath, onLog: () => {} });
const origin = `http://127.0.0.1:${port}`;
const relayUrl = `ws://127.0.0.1:${port}/remote`;
const accounts = new RelayAccountStore(accountsPath);
const macToken = accounts.signIn({ issuer: 'https://github.com', subject: 'demo', email: 'demo@example.com', emailVerified: true }).credential;
const ownerSecret = generateOwnerSecret();
const enrollment = await enrollRemoteCloudHost({ accountToken: macToken, origin, label: 'demo', bootstrapKey: bootstrapKeyPair(ownerSecret).publicKey });
const data = join(dir, 'host-data');
const served = startCloudHostFromEnv(
  {
    SIDEBOARD_CLOUD_VAULT_KEY: randomBytes(32).toString('hex'),
    SIDEBOARD_CLOUD_RELAY_URL: relayUrl,
    SIDEBOARD_CLOUD_DEVICE_ID: enrollment.deviceId,
    SIDEBOARD_CLOUD_ENROLL_TOKEN: enrollment.enrollToken,
    SIDEBOARD_CLOUD_OWNER_SECRET: ownerSecret,
    SIDEBOARD_CLOUD_LABEL: 'demo',
    SIDEBOARD_CLOUD_DATA_DIR: data,
  },
  () => {},
);
while (!existsSync(join(data, 'identity.pub'))) await new Promise((r) => setTimeout(r, 50));
writeStackConfig(defaultStackConfig({ name: 'demo', release: '0.1.392', org: 'demo-stack', ...(spritesOrg ? { provider: 'sprites' as const, spritesOrg } : { provider: 'machines' as const }) }), cloudDir);
updateMacCloudState(
  (s) => ({ ...s, relay: { deviceId: enrollment.deviceId, relayUrl, origin }, execKey: readFileSync(join(data, 'identity.pub'), 'utf8').trim(), ownerSecret, ownerSecretState: 'set' }),
  cloudDir,
);
writeFileSync(join(dir, 'demo.json'), JSON.stringify({ relayUrl, macToken }));
console.log(JSON.stringify({ relayUrl, ready: true }));
if (args.includes('--assistants')) {
  const { createConnectorFront } = await import('../connector/front.js');
  const front = createConnectorFront((req) => served.host.connector.handle({ ...req, reqId: 1 }));
  await new Promise<void>((r) => front.server.listen(port + 1, '127.0.0.1', () => r()));
  served.host.connector.setOrigin(`http://127.0.0.1:${port + 1}`);
  served.host.connector.launchBlocked = null;
  // The demo host has no workspaces or pushed keys yet: two fixed projects so a consent can be raised.
  const { projectRef } = await import('../connector/policy.js');
  served.host.connector.knownProjects = () => new Map(['/demo/alpha', '/demo/beta'].map((p) => [projectRef(p), p]));
  // `--runner-file <path>`: what the connector child reports, read on every status, so the Address row's line can be looked at
  // in each state. The file holds `{ "state": "serving" | "starting" | "certificate" | "error", "error"?: string }`.
  const runnerFile = args.includes('--runner-file') ? arg('--runner-file') : null;
  if (runnerFile) {
    served.host.connector.runnerStatus = () => {
      try {
        const r = JSON.parse(readFileSync(runnerFile, 'utf8')) as { state: 'serving' | 'starting' | 'certificate' | 'error'; error?: string };
        return { state: r.state, error: r.state === 'error' ? (r.error ?? 'the connector stopped') : null, tunnel: r.state === 'serving' ? 'connected' : null };
      } catch {
        return null;
      }
    };
  }
  console.log(JSON.stringify({ assistants: `http://127.0.0.1:${port + 1}/mcp` }));
}
