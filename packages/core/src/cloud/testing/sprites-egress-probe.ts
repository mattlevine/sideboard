import { execFileSync } from 'node:child_process';
import { openSync, writeSync } from 'node:fs';
import { SENTINEL_V4, STUB_V4 } from '../workspace/egress-policy.js';
import { flyResolver, startSniProxy } from '../workspace/sni-proxy.js';
import { dnatPort, parseLoopbackListeners, spritesRuleset } from '../workspace/sprites-firewall.js';
import { SPRITES_UIDS } from '../workspace/sprites-supervisor.js';
import { startStubDns } from '../workspace/stub-dns.js';

/**
 * The open-web measurement on one real Sprite (scripts/cloud-sec/sprites-egress.sh,
 * docs/system/self-hosted-cloud.md §21.5). Bundled with esbuild and run as root
 * inside a throwaway Sprite that has no cloud host. It runs the shipped egress
 * code without the supervisor, which needs a host link:
 *
 *   node probe.js ruleset   # print the Sprite firewall (sprites-firewall.ts) for this boot, with no host link
 *   node probe.js serve     # the stub on 127.0.0.53:53 and the proxy on 127.10.0.1:80/443, then drop to uid egress
 *
 * Decisions go to /var/tmp/egress.log, one line each.
 */

function ruleset(): string {
  const run = (cmd: string, args: string[]) => {
    try {
      return execFileSync(cmd, args, { encoding: 'utf8' });
    } catch {
      return '';
    }
  };
  const platformLoopback = parseLoopbackListeners(run('ss', ['-Hltnu']));
  const dial = dnatPort(run('nft', ['list', 'table', 'ip', 's2dial']));
  const fly = dnatPort(run('nft', ['list', 'table', 'ip6', 's2fly']));
  if (fly) platformLoopback.push({ addr: '::1', port: fly, proto: 'tcp' });
  return spritesRuleset({ uids: SPRITES_UIDS, platformLoopback, dialPort: dial, link: null });
}

async function serve(): Promise<void> {
  const log = openSync('/var/tmp/egress.log', 'a', 0o644);
  const line = (s: string) => writeSync(log, `${new Date().toISOString()} ${s}\n`);
  // Bound as root (ports below 1024), then every connection out is made as uid egress, as on a workspace.
  await startStubDns({ host: STUB_V4, port: 53, onQuery: (d) => line(`dns ${d.answer} ${d.type} ${d.name}`) });
  await startSniProxy({
    listenHost: SENTINEL_V4,
    tlsPort: 443,
    httpPort: 80,
    resolve: flyResolver(['127.0.0.1']),
    router: null,
    machineToken: null,
    onDecision: (d) => line(`egress ${d.allowed ? 'allow' : 'refuse'} ${d.port} ${d.host} ${d.address ?? '-'} ${d.reason}`),
  });
  process.setgroups!([]);
  process.setgid!(SPRITES_UIDS.egress);
  process.setuid!(SPRITES_UIDS.egress);
  line(`ready as uid ${process.getuid?.()}`);
}

const mode = process.argv[2];
if (mode === 'ruleset') process.stdout.write(ruleset());
else if (mode === 'serve') void serve();
else {
  console.error('usage: probe.js ruleset|serve');
  process.exit(2);
}
