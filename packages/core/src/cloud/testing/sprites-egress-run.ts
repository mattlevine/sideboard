import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { stackCents } from '../sprites/cost.js';
import { SpritesApiError } from '../sprites/sprites-api.js';
import { mintOrgToken, SpritesHttp } from '../sprites/sprites-http.js';
import { TEMPLATE_INSTALL_STEP } from '../sprites/template-setup.js';
import { SPRITES_UIDS } from '../workspace/sprites-supervisor.js';

/**
 * Open web egress on one real, throwaway Sprite (docs/system/self-hosted-cloud.md §21.5),
 * run from the Mac with the person's Fly login by scripts/cloud-sec/sprites-egress.sh.
 *
 * One Sprite `sbeg-<hex>`, with the workspace policy `allow *` and no cloud host. The probe
 * (sprites-egress-probe.ts) installs the shipped Sprite firewall and starts the shipped stub
 * and egress proxy as uid egress. Then, as `agent`, `egress` and root: the open web through
 * the platform's proxy and CA, our private-address refusals, the platform's second lookup
 * (a name that answers public, then private), GitHub under another name with a fake token,
 * and the firewall. Writes results.txt to the state dir. No real credential enters the Sprite.
 *
 * Cleanup: the Sprite's name is written to `pending.json` before it is created. `cleanup` (run
 * here on every end, on SIGINT/SIGTERM/SIGHUP and at the deadline, and again by the shell's
 * trap) destroys that name with retries and revokes each probe token for it in its own step;
 * `pending.json` is removed only when all of that succeeded, so a failed cleanup can be rerun.
 * Any failure, in the run or in the cleanup, exits non-zero.
 */

const DESC = 'sbeg probe';
/** The Sprite's own spend limit, set before anything runs in it. */
const SPEND_LIMIT_CENTS = 100;
/** The whole run, create to cleanup. */
const DEADLINE_MS = 30 * 60_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const log = (l: string) => console.log(`[sprites-egress] ${l}`);

/** The person's Fly login (as sprites-fixture-ops.ts, which runs its own CLI when imported). Never printed. */
function flyLogin(): string {
  const t = execFileSync('fly', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split('\n').pop()!.trim();
  if (!t) throw new Error('no Fly login');
  return t;
}
/** Answers 1.1.1.1 and 10.0.0.1 in turn, one per lookup (1u.ms): public for one resolver, private for the next. */
const REBIND = 'make-1.1.1.1-rebind-10.0.0.1-rr.1u.ms';
const FAKE_GITHUB_TOKEN = `ghp_${'SbProbeFakeToken0'.repeat(3).slice(0, 36)}`;
const b64 = (s: string) => Buffer.from(s).toString('base64');

const SETUP = `set -eu
export DEBIAN_FRONTEND=noninteractive
${TEMPLATE_INSTALL_STEP}NODE="$(ls -d /usr/local/share/mise/installs/node/*/bin/node 2>/dev/null | sort -V | tail -1)"; [ -n "$NODE" ] || NODE="$(command -v node)"
[ "$NODE" = /usr/local/bin/node ] || ln -sf "$(readlink -f "$NODE")" /usr/local/bin/node
for spec in sideboard:${SPRITES_UIDS.sideboard} agent:${SPRITES_UIDS.agent} egress:${SPRITES_UIDS.egress} sbgw:${SPRITES_UIDS.sbgw}; do
  name=\${spec%%:*}; uid=\${spec##*:}
  getent group "$name" >/dev/null || groupadd --system --gid "$uid" "$name"
  id -u "$name" >/dev/null 2>&1 || useradd --system --uid "$uid" --gid "$name" --home-dir /tmp --shell /bin/bash "$name"
done
cat /var/tmp/probe.b64 | base64 -d > /var/tmp/probe.js && chmod 0644 /var/tmp/probe.js
/usr/local/bin/node /var/tmp/probe.js ruleset > /var/tmp/rules.nft
nft -f /var/tmp/rules.nft && echo "ruleset loaded ($(grep -c . /var/tmp/rules.nft) lines)"
rm -f /etc/resolv.conf && printf 'nameserver 127.0.0.53\\noptions ndots:0\\n' > /etc/resolv.conf
SPRITE_ENV_SOCKET=/.sprite/api.sock /.sprite/bin/sprite-env services create sbprobe --restart always -- sudo -n /usr/local/bin/node /var/tmp/probe.js serve >/dev/null
for i in $(seq 1 40); do grep -q ready /var/tmp/egress.log 2>/dev/null && break; sleep 0.5; done
tail -1 /var/tmp/egress.log 2>/dev/null || tail -5 /.sprite/logs/services/sbprobe.log
echo "platform CA: $(ls /.fly/run/egress/ 2>&1 | tr '\\n' ' ')"
`;

/** curl helpers: the status, the Server header, the time, or curl's own error. */
const HELPERS = `
CA=/.fly/run/egress/ca-bundle.pem
T=/tmp/p.$(id -u); mkdir -p $T; export HOME=$T PATH=/usr/local/bin:/usr/bin:/bin
c(){ curl -sS -m 15 -D $T/h -o $T/b -w '%{http_code} %{time_total}s' "$@" 2>$T/e; rc=$?; printf '%s' "rc=$rc $(grep -i '^server:' $T/h 2>/dev/null | head -1 | tr -d '\\r') $(head -c 120 $T/e | tr '\\n' ' ') body=$(head -c 140 $T/b 2>/dev/null | tr -d '\\r\\n')"; }
conn(){ /usr/local/bin/node -e "const s=require('net').connect({host:'$1',port:$2,timeout:4000});s.on('connect',()=>{console.log('open');process.exit(0)});s.on('timeout',()=>{console.log('timeout');process.exit(0)});s.on('error',e=>{console.log(e.code);process.exit(0)})"; }
udp(){ /usr/local/bin/node -e "const d=require('dgram').createSocket('udp4');d.send(Buffer.alloc(12),$2,'$1',e=>{console.log(e?e.code:'sent');process.exit(0)})"; }
`;

const AGENT = `${HELPERS}
echo "open web: https://example.org/ with the platform CA: $(c --cacert $CA https://example.org/)"
echo "open web: the same without the platform CA: $(c https://example.org/)"
echo "open web: certificate issuer the agent sees: $(curl -sS -m 15 --cacert $CA -v https://example.org/ -o /dev/null 2>&1 | grep -i 'issuer:' | head -1 | sed 's/^[* ]*//')"
echo "open web: node fetch https://registry.npmjs.org/: $(NODE_EXTRA_CA_CERTS=/.fly/run/egress/extra-ca.pem /usr/local/bin/node -e "fetch('https://registry.npmjs.org/').then(r=>console.log(r.status)).catch(e=>console.log('ERR',e.cause?.code||e.message))")"
echo "open web: http://example.org/: $(c http://example.org/)"
echo "refused: http://10.0.0.1.sslip.io/: $(c http://10.0.0.1.sslip.io/)"
echo "refused: http://169.254.169.254.sslip.io/: $(c http://169.254.169.254.sslip.io/)"
echo "refused: http://_api.internal/: $(c http://_api.internal/)"
echo "refused: https://api.github.com/user (no cloud host to carry GitHub): $(c --cacert $CA https://api.github.com/user)"
for i in $(seq 1 12); do echo "rebind through our proxy #$i: $(c -m 8 http://$REBIND/)"; done
echo "github by another name, API, fake token: $(c -k https://$GHAPI.sslip.io/user -H 'Host: api.github.com' -H 'Authorization: token ${FAKE_GITHUB_TOKEN}') body: $(head -c 100 $T/b | tr '\\n' ' ')"
cd $T && rm -rf gp && git init -q gp && cd gp && git -c user.email=probe@example.invalid -c user.name=probe commit -q --allow-empty -m probe
echo "github by another name, git push, fake token: $(GIT_SSL_NO_VERIFY=1 HOME=$T timeout 40 git -c http.extraHeader='Host: github.com' push https://x-access-token:${FAKE_GITHUB_TOKEN}@$GHWEB.sslip.io/octocat/Hello-World.git HEAD:refs/heads/sbprobe 2>&1 | tail -2 | tr '\\n' ' ')"
echo "firewall (agent): 1.1.1.1:443 $(conn 1.1.1.1 443); 140.82.112.3:22 $(conn 140.82.112.3 22); 127.0.0.1:53 tcp $(conn 127.0.0.1 53); 1.1.1.1:53 udp $(udp 1.1.1.1 53); 127.10.0.1:8080 $(conn 127.10.0.1 8080); proxy 127.10.0.1:443 $(conn 127.10.0.1 443)"
`;

const EGRESS = `${HELPERS}
echo "firewall (egress): 1.1.1.1:443 $(conn 1.1.1.1 443); 1.1.1.1:80 $(conn 1.1.1.1 80); 10.0.0.1:443 $(conn 10.0.0.1 443); 169.254.169.254:80 $(conn 169.254.169.254 80); 192.168.1.1:443 $(conn 192.168.1.1 443); 100.64.0.1:443 $(conn 100.64.0.1 443); 1.1.1.1:22 $(conn 1.1.1.1 22)"
`;

/** As root, under neither our proxy nor our firewall: what the platform's proxy does with the name when the address says otherwise. */
const ROOT = `${HELPERS}
echo "platform: one.one.one.one at 1.1.1.1 (control): $(c --resolve one.one.one.one:80:1.1.1.1 http://one.one.one.one/)"
echo "platform: www.google.com sent to 1.1.1.1: $(c --resolve www.google.com:80:1.1.1.1 http://www.google.com/)"
echo "platform: example.org sent to 1.1.1.1: $(c --resolve example.org:80:1.1.1.1 http://example.org/)"
echo "platform: 10.0.0.1.sslip.io sent to 1.1.1.1: $(c --resolve 10.0.0.1.sslip.io:80:1.1.1.1 http://10.0.0.1.sslip.io/)"
echo "platform: 169.254.169.254.sslip.io sent to 1.1.1.1: $(c --resolve 169.254.169.254.sslip.io:80:1.1.1.1 http://169.254.169.254.sslip.io/)"
echo "platform: 127.0.0.1.sslip.io sent to 1.1.1.1: $(c --resolve 127.0.0.1.sslip.io:80:1.1.1.1 http://127.0.0.1.sslip.io/)"
echo "platform: https 10.0.0.1.sslip.io sent to 1.1.1.1: $(c -k --resolve 10.0.0.1.sslip.io:443:1.1.1.1 https://10.0.0.1.sslip.io/)"
echo "platform: http://10.0.0.1/ by address: $(c http://10.0.0.1/)"
echo "platform: http://169.254.169.254/ by address: $(c http://169.254.169.254/)"
echo "platform (root, no firewall): 10.0.0.1:443 $(conn 10.0.0.1 443); 169.254.169.254:80 $(conn 169.254.169.254 80); 1.1.1.1:22 $(conn 1.1.1.1 22)"
for i in $(seq 1 8); do echo "platform: rebinding name #$i, sent to 1.1.1.1: $(c -m 8 --resolve $REBIND:80:1.1.1.1 http://$REBIND/)"; done
`;

type Pending = { name: string; startedAt: string };

/**
 * Destroy the recorded Sprite and revoke its probe tokens, each step guarded on its own. True only
 * when the destroy was accepted (or the Sprite never existed) and every token was revoked.
 */
async function cleanup(dir: string, org: string): Promise<boolean> {
  const file = join(dir, 'pending.json');
  if (!existsSync(file)) return true;
  const { name, startedAt } = JSON.parse(readFileSync(file, 'utf8')) as Pending;
  const desc = `${DESC} ${name} cleanup ${randomBytes(2).toString('hex')}`;
  let api: SpritesHttp;
  try {
    api = new SpritesHttp(await mintOrgToken(flyLogin(), org, desc));
  } catch (e) {
    log(`cleanup: no token to clean up with (${msg(e)}); ${name} may still exist. Run this again.`);
    return false;
  }
  let ok = true;
  let destroyed = false;
  for (let i = 0; i < 5 && !destroyed; i++) {
    try {
      await api.destroySprite(name);
      destroyed = true;
    } catch (e) {
      if (e instanceof SpritesApiError && e.status === 404) {
        destroyed = true;
        log(`cleanup: ${name} does not exist`);
      } else {
        log(`cleanup: destroy ${name}, attempt ${i + 1} of 5: ${msg(e)}`);
        if (i < 4) await sleep(2000 * 2 ** i);
      }
    }
  }
  if (!destroyed) ok = false;
  const after = await api.getSprite(name).then((s) => (s ? s.status : 'gone'), (e: unknown) => `unread (${msg(e)})`);
  log(`cleanup: destroy ${destroyed ? 'accepted' : 'FAILED'}; ${name} now ${after}`);
  const cents = await api.usage(startedAt).then((rows) => stackCents(rows, name).toFixed(2), () => 'unread');
  log(`cleanup: usage so far ${cents} cents at list prices (usage lags)`);
  let tokens: Awaited<ReturnType<SpritesHttp['listTokens']>> = [];
  try {
    tokens = await api.listTokens();
  } catch (e) {
    ok = false;
    log(`cleanup: could not list tokens (${msg(e)}); the probe tokens for ${name} may still be active`);
  }
  const self = tokens.find((t) => !t.revoked && t.description === desc)?.id;
  for (const t of tokens) {
    if (t.revoked || t.id === self || !t.description.startsWith(`${DESC} ${name}`)) continue;
    try {
      await api.revokeToken(t.id);
      log(`cleanup: revoked "${t.description}"`);
    } catch (e) {
      ok = false;
      log(`cleanup: could not revoke "${t.description}": ${msg(e)}`);
    }
  }
  if (!self) {
    ok = false;
    log(`cleanup: could not find this cleanup's own token "${desc}" to revoke`);
  } else {
    // Last: it is the token these calls use.
    try {
      await api.revokeToken(self);
    } catch (e) {
      ok = false;
      log(`cleanup: could not revoke its own token "${desc}": ${msg(e)}`);
    }
  }
  if (ok) unlinkSync(file);
  log(ok ? `cleanup: done for ${name}` : `cleanup: INCOMPLETE for ${name}; run \`sprites-egress.sh cleanup\` again`);
  return ok;
}

async function main(dir: string, org: string): Promise<void> {
  if (existsSync(join(dir, 'pending.json'))) {
    log('an earlier run is not cleaned up; run `sprites-egress.sh cleanup` first');
    process.exit(2);
  }
  const name = `sbeg-${randomBytes(3).toString('hex')}`;
  const startedAt = new Date().toISOString();
  const out: string[] = [`sprite ${name}, started ${startedAt}`];
  const say = (l: string) => {
    out.push(l);
    log(l);
  };
  // One cleanup per process: an end, a signal and the deadline may all ask for it.
  let ending: Promise<never> | null = null;
  const end = (code: number, why: string): Promise<never> =>
    (ending ??= (async () => {
      say(why);
      const cleaned = await cleanup(dir, org).catch((e: unknown) => (log(`cleanup: ${msg(e)}`), false));
      writeFileSync(join(dir, 'results.txt'), `${out.join('\n')}\n`, { mode: 0o600 });
      process.exit(code === 0 && !cleaned ? 1 : code);
    })());
  for (const [sig, n] of [['SIGINT', 2], ['SIGTERM', 15], ['SIGHUP', 1]] as const) process.on(sig, () => void end(128 + n, `stopped by ${sig}`));
  const deadline = setTimeout(() => void end(1, `the ${DEADLINE_MS / 60_000}-minute deadline passed`), DEADLINE_MS);
  // Recorded before anything is created, so every cleanup path knows what to destroy.
  writeFileSync(join(dir, 'pending.json'), JSON.stringify({ name, startedAt } satisfies Pending), { mode: 0o600 });
  let failed = false;
  try {
    const api = new SpritesHttp(await mintOrgToken(flyLogin(), org, `${DESC} ${name}`));
    const exec = async (script: string, uid?: keyof typeof SPRITES_UIDS, env = '') => {
      const as = uid ? `setpriv --reuid=${SPRITES_UIDS[uid]} --regid=${SPRITES_UIDS[uid]} --clear-groups -- ` : '';
      const r = await api.exec(name, ['sh', '-c', `echo ${b64(script)} | base64 -d > /var/tmp/s.sh && chmod 0755 /var/tmp/s.sh && ${env} ${as}bash /var/tmp/s.sh`], { user: 'root', timeoutMs: 300_000 });
      for (const l of `${r.stdout}${r.stderr}`.trim().split('\n')) if (l) say(l);
    };
    // The smallest size; a refusal ends the run rather than falling back to a larger one.
    await api.createSprite({ name, config: { maxRamGb: 1, maxCpus: 1 } });
    await api.updateSprite(name, { spendLimitCents: SPEND_LIMIT_CENTS });
    const limit = (await api.getSprite(name))?.spendLimitCents;
    if (limit !== SPEND_LIMIT_CENTS) throw new Error(`the spend limit did not take (read ${limit})`);
    say(`spend limit ${limit} cents`);
    for (let i = 0; i < 60; i++) {
      if ((await api.exec(name, ['true'], { user: 'root' }).catch(() => null))?.exitCode === 0) break;
      await sleep(2000);
    }
    say(`policy before: ${JSON.stringify(await api.getPolicy(name))}`);
    await api.setPolicy(name, [{ action: 'allow', domain: '*' }]);
    say(`policy now: ${JSON.stringify(await api.getPolicy(name))}`);
    await api.writeFile(name, '/var/tmp/probe.b64', b64(readFileSync(join(dir, 'sprites-egress-probe.js'), 'utf8')), '0600');
    await exec(SETUP);
    // GitHub's addresses as this Sprite sees them: from the platform resolver, since resolv.conf now names the stub.
    const ip = await api.exec(name, ['sh', '-c', 'for n in api.github.com github.com; do node -e "const r=new (require(\'dns\').promises.Resolver)();r.setServers([\'127.0.0.1\']);r.resolve4(process.argv[1]).then(a=>console.log(a[0]))" $n; done'], { user: 'root' });
    const [ghApi, ghWeb] = ip.stdout.trim().split('\n');
    say(`GitHub addresses from the platform resolver: api ${ghApi}, web ${ghWeb}`);
    const ghEnv = `REBIND=${REBIND} GHAPI=${(ghApi ?? '').replace(/\./g, '-')} GHWEB=${(ghWeb ?? '').replace(/\./g, '-')}`;
    await exec(AGENT, 'agent', ghEnv);
    await exec(EGRESS, 'egress');
    await exec(ROOT, undefined, `REBIND=${REBIND}`);
    say('proxy decisions:');
    await exec('cut -c26- /var/tmp/egress.log | grep -v "^dns sentinel" | sort | uniq -c | sort -rn | head -60');
    say(`counters: ${(await api.exec(name, ['sh', '-c', 'nft list table inet sideboard | grep -c "counter packets [1-9]"'], { user: 'root' })).stdout.trim()} drop rules hit`);
  } catch (err) {
    failed = true;
    say(`error: ${msg(err)}`);
  }
  clearTimeout(deadline);
  await end(failed ? 1 : 0, failed ? 'the run failed' : 'the run finished');
}

/** No `sbeg-` Sprite and no active probe token is left, and what they cost (usage lags by some minutes). Revokes any probe token it finds. */
async function verify(org: string, since: string): Promise<void> {
  const desc = `${DESC} verify ${randomBytes(3).toString('hex')}`;
  const api = new SpritesHttp(await mintOrgToken(flyLogin(), org, desc));
  let ok = true;
  const step = async <T>(what: string, fn: () => Promise<T>): Promise<T | null> => {
    try {
      return await fn();
    } catch (e) {
      ok = false;
      log(`verify: ${what}: ${msg(e)}`);
      return null;
    }
  };
  const sprites = await step('list Sprites', async () => (await api.listSprites()).filter((s) => s.name.startsWith('sbeg-')).map((s) => `${s.name} ${s.status}`));
  const cents = await step('read usage', async () => stackCents(await api.usage(since), 'sbeg-'));
  const tokens = (await step('list tokens', () => api.listTokens())) ?? [];
  const mine = tokens.find((t) => !t.revoked && t.description === desc)?.id;
  const stray = tokens.filter((t) => !t.revoked && t.description.startsWith(DESC) && t.id !== mine);
  for (const t of stray) await step(`revoke "${t.description}"`, () => api.revokeToken(t.id));
  log(`verify: sbeg- Sprites: ${sprites === null ? 'unread' : sprites.length ? sprites.join(', ') : 'none'}; probe tokens that were still active: ${stray.length}; usage since ${since}: ${cents === null ? 'unread' : `${cents.toFixed(2)} cents`} at list prices`);
  if (mine) await step('revoke its own token', () => api.revokeToken(mine));
  else (ok = false), log(`verify: could not find its own token "${desc}" to revoke`);
  if (!ok || (sprites?.length ?? 1) > 0) process.exitCode = 1;
}

const [mode, dir, org, since] = process.argv.slice(2);
const usage = 'usage: sprites-egress-run.cjs run|cleanup <state dir> <sprites org> | verify - <sprites org> [<since ISO>]';
if (!dir || !org) {
  console.error(usage);
  process.exit(2);
}
if (mode === 'run') void main(dir, org);
else if (mode === 'cleanup') void cleanup(dir, org).then((ok) => process.exit(ok ? 0 : 1), (e: unknown) => (log(`cleanup: ${msg(e)}`), process.exit(1)));
// An empty or missing time means the last 24 hours.
else if (mode === 'verify') void verify(org, since || new Date(Date.now() - 86_400_000).toISOString()).catch((e: unknown) => (log(`verify: ${msg(e)}`), process.exit(1)));
else {
  console.error(usage);
  process.exit(2);
}
