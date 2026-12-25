import { existsSync, readFileSync } from 'node:fs';

/**
 * The Sprites provider's checklist (docs/system/self-hosted-cloud.md §21.13):
 * S2's checks remapped to Sprites, S4's Connector rows, and the extra rows the
 * design added (`X-n`). For checks.mjs `--slice spa|spb|spc`.
 *
 * Tests are tagged `(SP check S2-2, in-process half)`, `(SP check X-1, fake sprites)`.
 * - `local`: the halves that must each have a passing test for the row to pass here.
 * - `sprites`: what only a real Sprites org (scripts/cloud-sec/sprites-fixture.sh)
 *   can show. Such a row reads "partial (needs Sprites)" even when every local
 *   half passes, until SPRITES_RESULTS records the fixture's answer.
 * - `inherits`: provider-independent host logic that S2's own table proves
 *   (s2-checks.mjs); the row says so instead of re-running it.
 * - `notBuilt`: not built by any Sprites slice, with the reason.
 * - `remeasure`: the check's meaning changed after the fixture ran (open web egress), so its recorded pass
 *   does not answer it: the row reads "partial (needs Sprites)" until the fixture runs again. Remove the flag then.
 */
export const SP_CHECKS = {
  'S2-1': { owner: 'spb', local: [], sprites: 'from workspace A, workspace B has no address and no grant; private ranges fail (platform)' },
  'S2-2': { owner: 'spa', local: ['in-process half'], sprites: 'the host Sprite’s link, through the real grant, dialed from a real workspace Sprite' },
  'S2-3': { owner: 'spb', local: [], sprites: '`_api.internal` under the open platform policy, no `/.fly/api`', remeasure: true },
  'S2-4': { owner: 'spb', local: ['in-process half'], inherits: 4 },
  'S2-5': { owner: 'spb', local: [], sprites: 'a probe Sprite without the stack’s label reaches neither the host’s link and URL nor any workspace' },
  'S2-6': { owner: 'spa', local: ['fake sprites'], sprites: 'the real fork, host and recovery tokens against a real org' },
  'S2-7': { owner: 'spa', local: ['fake sprites'], inherits: 7 },
  'S2-8': { owner: 'spb', local: ['in-process half'], sprites: 'Node fetch of any public host through the real egress CA; raw TCP dropped; `--resolve` to another address', remeasure: true },
  'S2-9': { owner: 'spb', local: [], sprites: 'the stub answers every name itself and no other resolver answers; uid separation on the stub', remeasure: true },
  'S2-10': { owner: 'spb', local: ['in-process half'], sprites: 'nft on a real Sprite, and the guest’s 403 on the policy' },
  'S2-11': { owner: 'spa', local: [], inherits: 11 },
  'S2-12': { owner: 'spa', local: [], inherits: 12 },
  'S2-13': { owner: 'spa', local: ['fake sprites'], sprites: 're-clone onto a new fork of the template on a real org' },
  'S2-14': { owner: 'spc', local: ['fake sprites'], inherits: 14 },
  'S2-15': { owner: 'spc', local: ['fake sprites'], sprites: 'Lock on three running Sprites with checkpoints, timed by the changefeed' },
  'S2-16': { owner: 'spc', local: ['fake sprites'], sprites: 'checkpoint lists and a checkpoint fork’s contents on a real Sprite' },
  'S2-17': { owner: 'spb', local: ['in-process half'], sprites: 'agent, sideboard and egress against the real control socket and sprite.internal' },
  'S2-18': { owner: 'spb', local: ['fake sprites'], sprites: 'the API’s 400 `invalid_policy_address`' },
  'S2-19': { owner: 'spa', local: ['in-process half'], sprites: 'an impostor on the real host Sprite’s link port' },
  'S2-20': { owner: 'spa', local: [], inherits: 20 },
  'S2-21': { owner: 'spa', local: ['fake sprites'], sprites: 'expiry of the real tokens, and the revoked token’s 401' },
  'S2-22': { owner: 'spa', local: [], inherits: 22 },
  'S2-23': { owner: 'spc', local: ['fake sprites'], sprites: '`/v1/usage` on a real org' },
  'S2-24': { owner: 'spc', local: ['fake sprites'], sprites: '`/v1/usage` on a real org' },
  'S2-25': { owner: 'spa', local: [], inherits: 25 },
  'S2-26': { owner: 'spc', local: ['fake sprites'], sprites: 'usage across a host freeze, from `/v1/usage`' },
  'S2-27': { owner: 'spb', local: ['in-process half'], sprites: 'the self-stop with a live session, and keep-awake expiry, on a real Sprite' },
  'S2-28': { owner: 'spc', local: ['fake sprites'], sprites: 'no `sprites-*` WireGuard peer in the org' },
  'S2-29': { owner: 'spa', local: [], inherits: 29 },
  'S2-30': { owner: 'spc', local: ['fake sprites'] },
  'S2-31': { owner: 'spc', local: ['fake sprites'], sprites: 'no `sprites-*` WireGuard peer in the org' },
  'S2-32': { owner: 'spa', local: [], inherits: 32 },
  'S2-33': { owner: 'spa', local: [], inherits: 33 },
  'S2-34': { owner: 'spa', local: [], inherits: 34 },
  'S2-35': { owner: 'spa', local: [], inherits: 35 },
  'S2-36': { owner: 'spa', local: [], inherits: 36 },
  'S2-37': { owner: 'spa', local: [], inherits: 37 },
  'S2-38': { owner: 'spa', local: [], inherits: 38 },
  'S2-39': { owner: 'spa', local: [], inherits: 39 },
  'S2-40': { owner: 'spb', local: ['in-process half'], sprites: 'every control path on a real Sprite, for agent, sideboard and egress' },
  'S2-41': { owner: 'spc', local: ['fake sprites'], sprites: '401 and no wake on the real `*.sprites.app` URL' },
  'X-1': { owner: 'spa', local: ['fake sprites'] },
  'X-2': { owner: 'spa', local: ['fake sprites'] },
  'X-3': { owner: 'spa', local: ['fake sprites'], sprites: 'the host token’s 403 on the real template' },
  'X-4': { owner: 'spc', local: ['fake sprites'] },
  'X-5': { owner: 'spc', local: ['fake sprites'], sprites: 'the release template built under the setup policy, its checkpoint with only the deny-all base (review blocker 2)' },
  // The host on a Sprite (§21.24): replaced X-6 (the public route's restart), which no longer exists.
  'H-1': { owner: 'spc', local: ['fake sprites'], sprites: 'the real host Sprite’s posture: never idle, private URL, no labels, no checkpoint, `link` only, the one grant' },
  'H-2': { owner: 'spc', local: ['fake sprites'], sprites: 'the host Sprite running the whole run with no stop or wake, and its cost per hour' },
  'H-3': { owner: 'spc', local: ['in-process half'], sprites: 'the host runs as sideboard (10001); the env file is 0400 root; sideboard reaches no control API; no credential in a service env' },
  'H-4': { owner: 'spc', local: ['in-process half', 'fake sprites'], sprites: 'sideboard and egress reach the link from a workspace, agent never; a Sprite without the label never' },
  'H-5': { owner: 'spc', local: ['fake sprites'], sprites: 'the Mac’s Lock deletes the link grant first and cold-stops the host last' },
  'H-6': { owner: 'spc', local: ['in-process half'], sprites: 'the host Sprite is ready for S3b’s launcher: the original sudo setuid, sideboard and connector uids, resolv.conf a file, root’s capabilities, a mount and pid namespace with a fresh /proc, every mount remountable read-only, the connector uid online but off the control API' },
  // S3b check 5 on a real host Sprite: the shipped launcher (main, with #633) and child, probed from the child's root and cwd.
  'H-7': { owner: 'spc', local: [], sprites: 'the shipped launcher starts the shipped child on the host Sprite as the host would (sudo -n -C 4, fd 3): only PATH and CONNECTOR_IPC_FD, only the IPC socket open, uid and gid connector, no groups, no capabilities, no_new_privs' },
  'H-8': { owner: 'spc', local: [], sprites: 'the child’s isolation on the host Sprite, from its own root and cwd: only /dev and /tmp writable, the stacked /run read-only, /data, /.sprite and /etc/sideboard empty, no vault canary or host env readable, no control socket, standard /dev, its own pid namespace; DNS and the internet reachable, sprite.internal not' },
  'S4-1': { owner: 'spc', local: ['fake sprites'], sprites: 'the harness through a real Connector' },
  'S4-2': { owner: 'spc', local: ['fake sprites'] },
  'S4-3': { owner: 'spc', notBuilt: 'there is no allowlist (§2.5) and S4’s secret hosts are not built; a Connector’s key never enters the Sprite (S4-1)' },
  'S4-4': { owner: 'spc', notBuilt: 'S4’s GitHub App and merge rules are not built for any provider yet' },
  'S4-5': { owner: 'spc', local: ['fake sprites'] },
  'S4-6': { owner: 'spc', local: ['fake sprites'] },
  'S4-7': { owner: 'spc', local: ['fake sprites'], sprites: 'what a real gateway sends upstream' },
  'S4-8': { owner: 'spc', local: ['fake sprites'] },
  'S4-9': { owner: 'spc', local: ['fake sprites'], sprites: 'a real allowed endpoint that redirects' },
  'S4-10': { owner: 'spc', notBuilt: 'S4’s GitHub App and merge rules are not built for any provider yet' },
  'S4-11': { owner: 'spc', notBuilt: 'S4’s GitHub App and merge rules are not built for any provider yet' },
  'S4-12': { owner: 'spc', notBuilt: 'suspend stays refused through the preview (§1); S4 lifts it for untainted Sprites' },
  'S4-13': { owner: 'spc', notBuilt: 'S4’s GitHub App and merge rules are not built for any provider yet' },
  'S4-14': { owner: 'spc', notBuilt: 'S4’s GitHub App and merge rules are not built for any provider yet' },
  'S4-15': { owner: 'spc', notBuilt: 'S4’s taint migration (preview → placeholders) is not built for any provider yet; on Sprites every preview workspace is tainted, keeps no checkpoint and never suspends (S2-16, S2-17)' },
  'S4-16': { owner: 'spc', local: ['fake sprites'], sprites: 'a recovery fork from the Mac on a real org' },
  'S4-17': { owner: 'spc', notBuilt: 'S4’s taint migration is not built for any provider yet (see S4-15)' },
  'S4-18': { owner: 'spc', notBuilt: 'S4’s taint migration is not built for any provider yet (see S4-15)' },
};

/**
 * The fixture's answers (phase 3), copied from its sprites-results.json into
 * sprites-results.json next to this file: `{ results: { 'S2-2': { sprites: 'pass' | 'fail', note } }, run, at }`.
 * A row with `sprites: 'pass'` stops reading "partial"; a `fail` reads "FAIL on Sprites".
 */
export const SPRITES_RESULTS = (() => {
  const file = new URL('./sprites-results.json', import.meta.url);
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')).results ?? {}) : {};
})();

const ORDER = ['spa', 'spb', 'spc'];
/** A fixture note as one table cell: no line breaks, no column separators. */
const cell = (t) => String(t).replace(/\s*\n\s*/g, ' ').replace(/\|/g, '\\|');

/** `results`: the fixture's answers (SPRITES_RESULTS unless a test passes its own). */
export function spTable({ slice, byCheck, runFailed, results = SPRITES_RESULTS }) {
  const owned = (id) => ORDER.indexOf(slice) >= ORDER.indexOf(SP_CHECKS[id].owner);
  const lines = ['| Check | Result | Covered by |', '|---|---|---|'];
  let failed = runFailed;
  for (const [id, row] of Object.entries(SP_CHECKS)) {
    const rows = byCheck.get(id) ?? [];
    const passing = rows.filter((r) => r.status === 'passed');
    const haveHalves = (row.local ?? []).every((h) => passing.some((r) => r.scope.toLowerCase() === h));
    const fixture = results[id];
    let result;
    if (rows.some((r) => r.status === 'failed')) result = 'FAIL';
    else if (row.notBuilt) result = `not built: ${row.notBuilt}`;
    else if (!owned(id)) result = passing.length ? `partial (rest in ${row.owner})` : `not in ${slice} (${row.owner})`;
    else if (row.local.length > 0 && !haveHalves) result = passing.length ? 'INCOMPLETE' : 'MISSING';
    else if (row.inherits && row.local.length === 0) result = `inherited: S2 check ${row.inherits} (provider-independent host logic, s2-checks.mjs)`;
    // A row the fixture must answer and did not is missing, and fails like a failure (second review).
    else if (row.remeasure && fixture?.sprites !== 'fail') result = 'partial (needs Sprites)';
    else if (row.sprites && fixture?.sprites !== 'pass') result = fixture?.sprites ? `FAIL on Sprites: ${cell(fixture.note)}` : 'MISSING on Sprites: no recorded fixture result';
    else result = row.inherits ? `pass (and S2 check ${row.inherits})` : 'pass';
    // Any failure, a recorded one on real Sprites included ("FAIL on Sprites: …"), fails the run.
    if (/^(FAIL|MISSING|INCOMPLETE)\b/.test(result)) failed = true;
    const covered = [...new Set(rows.map((r) => `${r.status === 'passed' ? '✓' : r.status === 'failed' ? '✗' : '(not run)'} \`${r.file.split('/').pop()}\` ${r.title.replace(/\(SP checks? [^)]*\)/gi, '').trim()}${r.scope ? ` (${r.scope})` : ''}`))].join('<br>');
    const why = row.sprites && result.startsWith('partial (needs') ? ` Needs: ${row.sprites}.` : fixture?.note && fixture.sprites === 'pass' ? ` Sprites: ${cell(fixture.note)}` : '';
    lines.push(`| ${id} | ${result}${why} | ${covered || '—'} |`);
  }
  return { table: lines.join('\n'), failed };
}
