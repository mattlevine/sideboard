'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const script = path.join(__dirname, 'docker-build-retry.sh');

// The line CI printed on 2026-12-25 when ECR Public refused the pinned base.
const rateLimited =
  'ERROR: failed to build: failed to solve: public.ecr.aws/docker/library/node:22-bookworm-slim: ' +
  'failed to resolve source metadata for public.ecr.aws/docker/library/node:22-bookworm-slim: ' +
  'failed to copy: httpReadSeeker: failed open: 429 Too Many Requests\ntoomanyrequests: Data limit exceeded';

/** Run the script with a fake `docker` that fails `failures` times, printing `output`. */
function run({ failures, output, attempts = 3, mirror = '', dockerfile = 'Dockerfile' }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-docker-retry-'));
  try {
    fs.writeFileSync(path.join(dir, 'output'), `${output}\n`);
    fs.writeFileSync(
      path.join(dir, 'docker'),
      `#!/bin/sh
echo "$*" >> "${dir}/calls"
[ "$(wc -l < "${dir}/calls")" -gt ${failures} ] && exit 0
cat "${dir}/output" >&2
exit 17
`,
      { mode: 0o755 },
    );
    const result = spawnSync('bash', [script, '-f', dockerfile, '.'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${dir}${path.delimiter}${process.env.PATH}`,
        DOCKER_BUILD_ATTEMPTS: String(attempts),
        DOCKER_BUILD_RETRY_DELAY: '0',
        DOCKER_BUILD_MIRROR: mirror,
      },
    });
    const calls = fs.readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n');
    return { status: result.status, calls, stdout: result.stdout, stderr: result.stderr };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('docker-build-retry', () => {
  it('passes its arguments to docker build once when it succeeds', () => {
    const r = run({ failures: 0, output: '' });
    assert.equal(r.status, 0);
    assert.deepEqual(r.calls, ['build -f Dockerfile .']);
  });

  it('retries a failed pull until it succeeds', () => {
    const r = run({ failures: 2, output: rateLimited });
    assert.equal(r.status, 0);
    assert.equal(r.calls.length, 3);
    assert.match(r.stdout, /Data limit exceeded/);
  });

  it('gives up after the last attempt with the status docker gave', () => {
    const r = run({ failures: 99, output: rateLimited });
    assert.equal(r.status, 17);
    assert.equal(r.calls.length, 3);
    assert.match(r.stderr, /still failed after 3 attempts/);
  });

  it('takes the pinned base image from the mirror on every second try, by the same digest', () => {
    const dockerfile = path.join(__dirname, '..', 'apps', 'cloud-host', 'Dockerfile');
    const ref = fs.readFileSync(dockerfile, 'utf8').match(/^FROM (public\.ecr\.aws\/\S+)/m)[1];
    assert.match(ref, /@sha256:[0-9a-f]{64}$/);
    const override = `--build-context ${ref}=docker-image://mirror.example/library/${ref.split('/library/')[1]}`;
    const r = run({ failures: 3, output: rateLimited, attempts: 4, mirror: 'mirror.example/library', dockerfile });
    assert.equal(r.status, 0);
    // Both stages use the one image, so it is overridden once.
    const [first, second] = [`build -f ${dockerfile} .`, `build ${override} -f ${dockerfile} .`];
    assert.deepEqual(r.calls, [first, second, first, second]);
  });

  it('fails a build error at once, even with the base image named in the log', () => {
    const output = [
      '#2 [internal] load metadata for public.ecr.aws/docker/library/node:22-bookworm-slim',
      '   7 | >>> FROM public.ecr.aws/docker/library/node:22-bookworm-slim AS build',
      'ERROR: failed to build: failed to solve: process "/bin/sh -c pnpm build" did not complete successfully: exit code: 2',
    ].join('\n');
    const r = run({ failures: 99, output });
    assert.equal(r.status, 17);
    assert.equal(r.calls.length, 1);
  });

  it('fails a build step at once when the step prints or names a pull error', () => {
    const phrases =
      'toomanyrequests failed to copy: failed to resolve source metadata for https://public.ecr.aws/v2/';
    const output = [
      `#5 [2/2] RUN echo "${phrases}" && false`,
      `#5 0.101 ${phrases}`,
      `#5 0.102 ERROR: ${phrases}`,
      '------',
      ` > [2/2] RUN echo "${phrases}" && false:`,
      `0.101 ${phrases}`,
      '------',
      `ERROR: failed to build: failed to solve: process "/bin/sh -c echo \\"${phrases}\\" && false" did not complete successfully: exit code: 1`,
    ].join('\n');
    const r = run({ failures: 99, output });
    assert.equal(r.status, 17);
    assert.equal(r.calls.length, 1);
  });
});
