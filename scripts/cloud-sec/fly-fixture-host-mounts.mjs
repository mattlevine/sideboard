/**
 * S3b check 5 on a real Fly Machine (docs/system/self-hosted-cloud.md §17.1): the cloud host machine's own
 * mount layout, so the connector launcher's rules (visible mounts, stacked points, copies of a hidden path on
 * the same device) can be checked against Fly, not only Docker. Read-only: it records
 * `/proc/self/mountinfo` (to <state>/host-mountinfo.txt) and lists `/.fly-upper-layer/upper/.fly` if it exists.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export async function hostMountLayout({ exec, app, machine, dir, redact }) {
  const mountinfo = await exec(app, machine, ['cat', '/proc/self/mountinfo']);
  const upper = await exec(app, machine, ['sh', '-c', 'if [ -e /.fly-upper-layer/upper/.fly ]; then ls -la /.fly-upper-layer/upper/.fly; else echo absent; fi']);
  writeFileSync(join(dir, 'host-mountinfo.txt'), `${redact(mountinfo.out)}\n`);
  const lines = mountinfo.out.split('\n').filter(Boolean);
  const perPoint = {};
  for (const l of lines) perPoint[l.split(' ')[4]] = (perPoint[l.split(' ')[4]] ?? 0) + 1;
  return {
    result: mountinfo.code === 0 ? 'recorded' : 'ERROR',
    out: {
      mounts: lines.length,
      stackedPoints: Object.fromEntries(Object.entries(perPoint).filter(([, n]) => n > 1)),
      flyUpperLayer: redact(upper.out),
      file: 'host-mountinfo.txt',
    },
  };
}
