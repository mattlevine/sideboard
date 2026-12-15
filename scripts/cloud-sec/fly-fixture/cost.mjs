#!/usr/bin/env node
/**
 * What a fixture run cost, from Fly's own records, before `down` removes them:
 * each machine's `started` intervals (its events) times its size's price, and
 * each volume's lifetime times its size. Prints cents and writes <state>/cost.json.
 *
 * Prices: Fly's published list (fly.io/docs/about/pricing, read 2026-12-15),
 * per 30-day month. Fly bills by the second; its invoice for the org is the
 * authoritative figure.
 *
 *   node scripts/cloud-sec/fly-fixture/cost.mjs <state dir>
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2];
const MONTH_S = 30 * 24 * 3600;
// shared-cpu-1x by memory (MB); USD per month.
const MACHINE = { 256: 1.94, 512: 3.19, 1024: 5.7, 2048: 10.7 };
const VOLUME_GB_MONTH = 0.15;
const SNAPSHOT_GB_MONTH = 0.08;

const tokenFile = join(dir, 'ws-token');
if (!existsSync(join(dir, 'state.json')) || !existsSync(tokenFile)) {
  console.log(JSON.stringify({ cents: 0, note: 'no stack state: nothing was created' }));
  process.exit(0);
}
const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
// A deploy token per fixture app; each app's records are read with its own.
const tokens = {};
for (const [app, file] of [
  [state.hostApp, 'host-token'],
  [state.wsApp, 'ws-token'],
  [state.probeApp, 'probe-token'],
]) {
  if (app && existsSync(join(dir, file))) tokens[app] = readFileSync(join(dir, file), 'utf8').trim();
}
const get = async (path) => {
  const token = tokens[path.split('/')[3]];
  if (!token) return [];
  const r = await fetch(`https://api.machines.dev${path}`, {
    headers: {
      Authorization: token.startsWith('FlyV1 ') ? token : `Bearer ${token}`,
    },
  });
  return r.ok ? r.json() : [];
};

const now = Date.now();
const out = { machines: [], volumes: [], usd: 0 };
const resultsFile = join(dir, 'results.json');
const destroyed = existsSync(resultsFile) ? (JSON.parse(readFileSync(resultsFile, 'utf8')).destroyedMachines ?? []) : [];
const listed = [];
for (const app of [state.hostApp, state.wsApp, state.probeApp].filter(Boolean)) {
  for (const m of await get(`/v1/apps/${app}/machines`))
    listed.push({
      app,
      id: m.id,
      memMb: m.config?.guest?.memory_mb ?? 256,
      cpus: m.config?.guest?.cpus ?? 1,
      events: null,
    });
}
for (const { app, id, memMb: mem, cpus, events } of [...listed, ...destroyed]) {
  const price = (MACHINE[mem] ?? (mem / 1024) * 5.7) * cpus;
  let fetched = events;
  if (!fetched) {
    const viaRoute = await get(`/v1/apps/${app}/machines/${id}/events?limit=50`);
    fetched = Array.isArray(viaRoute) && viaRoute.length ? viaRoute : ((await get(`/v1/apps/${app}/machines/${id}`))?.events ?? []);
  }
  const ev = [...fetched].sort((a, b) => a.timestamp - b.timestamp);
  let runningSince = null;
  let seconds = 0;
  for (const e of ev) {
    const up = e.status === 'started' || (e.type === 'start' && e.status === 'started') || e.type === 'launch';
    const down = /exit|stop|destroy/.test(e.type) || e.status === 'stopped';
    if (up && runningSince === null) runningSince = e.timestamp;
    else if (down && runningSince !== null) {
      seconds += (e.timestamp - runningSince) / 1000;
      runningSince = null;
    }
  }
  if (runningSince !== null) seconds += (now - runningSince) / 1000;
  const usd = (price * seconds) / MONTH_S;
  out.machines.push({
    app,
    id,
    memMb: mem,
    cpus,
    seconds: Math.round(seconds),
    usd,
    events: ev.map((e) => `${e.type}/${e.status}`),
  });
  out.usd += usd;
}
for (const app of [state.hostApp, state.wsApp, state.probeApp].filter(Boolean)) {
  for (const v of await get(`/v1/apps/${app}/volumes`)) {
    const seconds = (now - Date.parse(v.created_at)) / 1000;
    const usd = (VOLUME_GB_MONTH * v.size_gb * seconds) / MONTH_S;
    out.volumes.push({
      app,
      id: v.id,
      sizeGb: v.size_gb,
      seconds: Math.round(seconds),
      usd,
    });
    out.usd += usd;
  }
}
// Volumes the run made and already deleted (recovery), and on-demand snapshots (billed after the first 10 GB a month).
out.note = `A recovery's old machine is counted from the events the run kept; the old volume's few minutes are not. Snapshots: at most ${SNAPSHOT_GB_MONTH} USD per GB-month beyond Fly's free 10 GB.`;
out.cents = Math.round(out.usd * 10000) / 100;
writeFileSync(join(dir, 'cost.json'), `${JSON.stringify(out, null, 2)}\n`);
console.log(
  JSON.stringify({
    cents: out.cents,
    machines: out.machines.length,
    volumes: out.volumes.length,
  }),
);
