'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const script = path.join(__dirname, 'publish-tigris.sh');

const filesOf = (version) =>
  ['mac.zip', 'mac.zip.blockmap', 'dmg', 'dmg.blockmap'].map((kind) =>
    kind.startsWith('mac') ? `Sideboard-${version}-arm64-${kind}` : `Sideboard-${version}-arm64.${kind}`,
  );

/** Publish `version` with a fake `aws` whose bucket is a folder holding `before`. Returns what it holds after. */
function publish(version, before) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-publish-tigris-'));
  try {
    const [bucket, release, bin] = ['bucket', 'release', 'bin'].map((name) => path.join(dir, name));
    for (const folder of [bucket, release, bin]) fs.mkdirSync(folder);
    for (const name of before) fs.writeFileSync(path.join(bucket, name), 'old');
    for (const name of [...filesOf(version), 'latest-mac.yml']) fs.writeFileSync(path.join(release, name), 'new');
    // `aws s3 cp|ls|rm`, as the script calls them.
    fs.writeFileSync(
      path.join(bin, 'aws'),
      `#!/bin/sh
case "$2" in
  cp) cp "$3" "${bucket}/\${4##*/}" ;;
  ls) ls "${bucket}" | while read -r name; do echo "2027-01-01 00:00:00 3 $name"; done ;;
  rm) rm "${bucket}/\${3##*/}" ;;
  *) exit 2 ;;
esac
`,
      { mode: 0o755 },
    );
    const result = spawnSync('bash', [script, release], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        TIGRIS_ACCESS_KEY_ID: 'made-up',
        TIGRIS_SECRET_ACCESS_KEY: 'made-up',
      },
    });
    assert.equal(result.status, 0, result.stderr);
    return fs.readdirSync(bucket).sort();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const published = (...versions) => [...versions.flatMap(filesOf), 'Sideboard-latest-arm64.dmg', 'latest-mac.yml'].sort();

describe('publish-tigris.sh', () => {
  it('keeps the previous version beside the new one and drops the older ones', () => {
    const before = published('0.1.98', '0.1.99');
    // 0.1.99 sorts after 0.1.100 as text, not as a version.
    assert.deepEqual(publish('0.1.100', before), published('0.1.99', '0.1.100'));
  });

  it('keeps it when the same release is published again', () => {
    assert.deepEqual(publish('0.1.100', published('0.1.99', '0.1.100')), published('0.1.99', '0.1.100'));
  });

  it('publishes into an empty bucket', () => {
    assert.deepEqual(publish('0.1.100', []), published('0.1.100'));
  });
});
