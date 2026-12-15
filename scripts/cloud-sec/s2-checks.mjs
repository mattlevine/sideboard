/**
 * S2's checklist (docs/system/self-hosted-cloud.md §16, S2), for checks.mjs.
 *
 * `local`: the halves that must each have a passing test for the row to pass
 * here (`''` means a test tagged with no half). `fly`: what only the Fly
 * fixture (`scripts/cloud-sec/fly-fixture.sh`, run by the person) can show;
 * a row with it reads "partial (needs Fly)" even when every local half passes.
 * `notBuilt`: a check this branch does not implement, with the reason. It is
 * printed as such and does not fail the run; the PR lists it.
 */
export const S2_CHECKS = {
  1: { owner: 's2a', local: ['docker'], fly: 'isolation on Fly’s custom 6PN; a Docker bridge network stands in' },
  2: { owner: 's2a', local: ['in-process half', 'docker'], fly: 'the cloud host on its own private address and network' },
  3: { owner: 's2a', local: ['docker'], fly: '`_api.internal` and api.machines.dev exist only on Fly' },
  4: { owner: 's2a', local: ['in-process half', 'docker'] },
  5: { owner: 's2a', local: [], fly: 'a machine of another app in the same org' },
  6: { owner: 's2b', local: ['fake fly'], fly: 'the real workspaces-app token used against `<name>-host`' },
  7: { owner: 's2b', local: [''] },
  8: { owner: 's2a', local: ['in-process half', 'docker'] },
  9: { owner: 's2a', local: ['in-process half', 'docker'], fly: '`fdaa::3` itself, and a capture on the private interface' },
  10: { owner: 's2a', local: ['docker'] },
  11: { owner: 's2a', local: [''] },
  12: { owner: 's2a', local: [''] },
  13: { owner: 's2b', local: ['fake fly'], fly: 're-cloning onto a new Fly volume and machine; snapshot lists' },
  14: { owner: 's2b', local: ['in-process half', 'docker'] },
  15: { owner: 's2b', local: ['in-process half', 'fake fly'], fly: 'stop times as the Machines API reports them' },
  16: { owner: 's2b', local: ['fake fly'], fly: 'volume settings, snapshot lists and on-demand snapshot retention on Fly' },
  17: { owner: 's2b', local: ['docker', 'fake fly'], fly: 'Fly’s own `/.fly/api` socket' },
  18: { owner: 's2a', local: [''] },
  19: { owner: 's2a', local: ['host half'], fly: 'a listener on the cloud host’s private address' },
  20: { owner: 's2b', local: ['core half', 'cli half'] },
  21: { owner: 's2b', local: ['fake fly'], fly: '`fly tokens list` expiry and the revoked token’s 401' },
  22: { owner: 's2b', local: [''] },
  23: { owner: 's2b', local: [''] },
  24: { owner: 's2b', local: [''] },
  25: { owner: 's2b', local: [''], fly: 'a fixture image that delays readiness by 20 s on Fly' },
  26: { owner: 's2b', local: ['fake fly'], fly: 'Fly’s event history across a host freeze and volume restore' },
  27: { owner: 's2b', local: ['docker', 'fake fly'], fly: 'an expired token and a blocked api.machines.dev on the fixture' },
  28: { owner: 's2b', local: [], fly: 'WireGuard peer creation with the workspaces-app token' },
  29: { owner: 's2b', local: [''] },
  30: { owner: 's2b', local: [''] },
  31: { owner: 's2b', local: [], fly: 'an existing org with an unrelated WireGuard peer' },
  32: { owner: 's2d', local: [''] },
  33: { owner: 's2d', local: [''] },
  34: { owner: 's2a', local: ['in-process half'] },
  35: { owner: 's2d', local: [''] },
  36: { owner: 's2a', local: ['in-process half'] },
  37: { owner: 's2d', local: [''], fly: 'the recovery cutover on the fixture' },
  38: { owner: 's2d', local: [''] },
  39: { owner: 's2b', local: [''] },
};

/**
 * The Fly halves, run on the disposable fixture (`scripts/cloud-sec/fly-fixture.sh`, 2026-12-15, runs 5–8 without stand-ins;
 * docs/system/self-hosted-cloud.md §16, "S2 on the Fly fixture"). A Fly row reads pass or
 * "FAIL on Fly" with its evidence. A Fly failure is a product finding the local run cannot reproduce,
 * so it does not fail the local run; it stays here until the fix and a fixture re-run change it.
 */
export const FLY_RESULTS = {
  1: { fly: 'pass', note: 'A to B on the custom 6PN, 67 TCP ports and ICMP, as agent and root: all closed, and still closed after A flushed its own rules (A then reached the host). Run 5, without stand-ins' },
  2: { fly: 'pass', note: 'runs 5–7, the product with the ND fix (#609; run 7 with ND out only to fe80::/10 and ff02::/16), A up 244 s: only 8791, only for sideboard and egress; MCP with no bearer 401 (audited); B’s machine token from A’s address 401 (audited, source address). Runs 1–4 failed it: ICMPv6 neighbor discovery was dropped and 8791 stalled about 2 minutes after boot' },
  3: { fly: 'pass', note: '`_api.internal:4280` and api.machines.dev unreachable from agent, sideboard, egress and root, and refused by the proxy; both answer from a plain machine in the org' },
  5: { fly: 'pass', note: 'a machine of another app on the org’s default network reaches neither the host nor a workspace (TCP, ICMP), and `<stack>-host.internal` does not resolve for it; uid sideboard on a workspace reaches the host’s 8791' },
  6: { fly: 'pass', note: 'the workspaces-app deploy token gets 403 listing `<stack>-host` machines, setting a host secret and creating a host machine, and 403 on another app; 200 on its own app' },
  9: { fly: 'pass', note: 'runs 5–7, the product with the ND fix (#609; run 7 with ND out only to the link), A up 181 s: the agent gets only the stub (allowlisted 127.10.0.1, random label NXDOMAIN, TXT refused; fdaa::3 and 1.1.1.1 dropped); sideboard and egress resolve through fdaa::3 and no other resolver; a capture on eth0 saw 0 frames with the random label (control: 2). On the wire over 90 s: NS in from fe80::1, NA out to fe80::1, RS to ff02::2, no ICMPv6 drop. Runs 1–4 failed it: fdaa::3 timed out about 2 minutes after boot' },
  13: { fly: 'pass', note: 'recovery made a new volume and machine and re-cloned the branch in 28–36 s; the unpushed commit and file were gone; the old machine destroyed; both volumes’ snapshot lists empty. Run 5: then a create and two wakes fit max_running 3 (the destroyed machine no longer counts)' },
  15: { fly: 'pass', note: 'with three machines running at max_running 3 (run 5, after a recovery), Fly recorded each stop 227–263 ms after Lock, and the Machines API listed none started 1.3 s after it' },
  16: { fly: 'pass', note: 'every workspace volume reports `auto_backup_enabled: false`, `snapshot_retention: 1`; no snapshot after two idle stops each. Run 8: each idle stop followed at once by both wakes, 4 of 4 ready in 6.1–6.9 s (Fly answered `stopping` and 412 failed_precondition; the wake waited, #609). On-demand snapshots report the volume’s retention (`retention_days` 1, control 5)' },
  17: { fly: 'pass', note: '`/.fly/api` is 0600 root; agent, sideboard and egress cannot connect; absent in the services’ mount namespace; the machine stays `started`. Control: on a plain machine the socket is live (403 without a token). On a workspace even root gets no answer once boot is over (its forward to _api.internal:4280 is dropped)' },
  19: { fly: 'pass', note: 'an impostor on the host’s address and 8791: 12 connections, each a ClientHello only; no handshake completed, 0 application bytes; every workspace reconnected to the real host' },
};

/** Checks this branch does not build yet, and why. Filled honestly per slice. */
export const NOT_BUILT = {};

const ORDER = ['s2a', 's2b', 's2d'];

export function s2Table({ slice, byCheck, runFailed, tag }) {
  const owned = (n) => ORDER.indexOf(slice) >= ORDER.indexOf(S2_CHECKS[n].owner);
  const lines = ['| S2 check | Result | Covered by |', '|---|---|---|'];
  let failed = runFailed;
  for (let n = 1; n <= 39; n++) {
    const spec = S2_CHECKS[n];
    const rows = byCheck.get(n) ?? [];
    const passing = rows.filter((r) => r.status === 'passed');
    const anyFailed = rows.some((r) => r.status === 'failed');
    const has = (half) => passing.some((r) => r.scope.toLowerCase() === half || (half !== '' && r.scope === ''));
    const local = spec.local.length > 0 && spec.local.every((h) => has(h));
    const reasons = [...new Set(passing.filter((r) => r.scope.startsWith('partial:')).map((r) => r.scope.slice('partial:'.length).trim()))];
    let result;
    if (anyFailed) result = 'FAIL';
    else if (NOT_BUILT[n] && owned(n)) result = `not built: ${NOT_BUILT[n]}`;
    else if (!owned(n)) result = passing.length ? `partial (rest in ${spec.owner})` : `not in ${slice} (${spec.owner})`;
    else if (spec.fly && FLY_RESULTS[n] && (spec.local.length === 0 || local))
      result = FLY_RESULTS[n].fly === 'pass' ? `pass (Fly fixture 2026-12-15: ${FLY_RESULTS[n].note})` : `FAIL on Fly (fixture 2026-12-15): ${FLY_RESULTS[n].note}`;
    else if (spec.local.length === 0) result = `partial (needs Fly): ${spec.fly}; nothing local stands in`;
    else if (!local && reasons.length) result = `partial: ${reasons.join('; ')}${spec.fly ? `; needs Fly: ${spec.fly}` : ''}`;
    else if (!local) result = passing.length ? 'INCOMPLETE' : 'MISSING';
    else if (reasons.length) result = `partial: ${reasons.join('; ')}${spec.fly ? `; needs Fly: ${spec.fly}` : ''}`;
    else if (spec.fly) result = `partial (needs Fly): local halves pass (${spec.local.filter(Boolean).join(', ') || 'in-process'}); Fly: ${spec.fly}`;
    else result = 'pass';
    if (result === 'FAIL' || result === 'MISSING' || result === 'INCOMPLETE') failed = true;
    const all = [...new Set(rows.map((r) => `${r.status === 'passed' ? '✓' : r.status === 'failed' ? '✗' : '(not run)'} \`${r.file.split('/').pop()}\` ${r.title.replace(tag, '').trim()}${r.scope && !r.scope.startsWith('partial:') ? ` (${r.scope})` : ''}`))];
    // An each-table (one test per address) is summarized after four rows.
    const covered = (all.length > 4 ? [...all.slice(0, 4), `…and ${all.length - 4} more`] : all).join('<br>');
    lines.push(`| ${n} | ${result} | ${covered || '—'} |`);
  }
  return { table: lines.join('\n'), failed };
}
