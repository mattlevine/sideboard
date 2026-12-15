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
  32: { owner: 's2b', local: [''] },
  33: { owner: 's2b', local: [''] },
  34: { owner: 's2a', local: ['in-process half'] },
  35: { owner: 's2b', local: [''] },
  36: { owner: 's2a', local: ['in-process half'] },
  37: { owner: 's2b', local: [''], fly: 'the recovery cutover on the fixture' },
  38: { owner: 's2b', local: [''] },
  39: { owner: 's2b', local: [''] },
};

/** Checks this branch does not build yet, and why. Filled honestly per slice. */
export const NOT_BUILT = {
  32: 'the desktop’s catch-up of cloud rows (the board, "Answered on your phone", the Lead’s digest) is not built. The journal carries workspace events by source id (check 34), but no client renders them yet',
  33: 'catch-up at the edges for workspace rows (archived during a multi-page catch-up, refetching a row after a wgen change) is not built on clients. S1’s journal edges pass (S1 checks 25 and 26)',
  37: '`deploy --recover` is not built. Its inputs are in place: S1a’s evidence tombstone (S1 check 34), the ledger’s machine and taint entries, and machines labelled by stack and opId',
};

const ORDER = ['s2a', 's2b'];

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
