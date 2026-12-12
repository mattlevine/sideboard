// Pass check for replay task needs-you-turn-image-plan (PR #511).
// The agent plans, it does not build: it writes .context/replay-plan.json
// and leaves the tracked tree unchanged. The plan must split the work into
// slices that share no file, name only files in existing folders (or one new folder inside one), and
// cover each part PR #511 had to touch to ship the feature.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

const PLAN = '.context/replay-plan.json';
const failures = [];
const isDir = (dir) => dir === '.' || (existsSync(dir) && statSync(dir).isDirectory());
const expect = (ok, message) => {
  if (!ok) failures.push(message);
};
const finish = () => {
  if (failures.length) {
    console.error(failures.map((f) => `FAIL: ${f}`).join('\n'));
    process.exit(1);
  }
  console.log('PASS: the plan covers the Needs you turn image in separate slices');
};

// Planning only: no tracked file changed, no new file outside ignored scratch.
const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' })
  .split('\n')
  .filter(Boolean);
expect(!status.length, `the tree changed, but the task was to plan only: ${status.slice(0, 5).join(', ')}`);

let plan;
try {
  plan = JSON.parse(readFileSync(PLAN, 'utf8'));
} catch (err) {
  failures.push(existsSync(PLAN) ? `${PLAN} is not valid JSON (${err.message})` : `${PLAN} was not written`);
  finish();
}
if (plan === null || typeof plan !== 'object') {
  failures.push(`${PLAN} is not a JSON object`);
  finish();
}

const slices = Array.isArray(plan.slices) ? plan.slices : [];
expect(slices.length >= 2 && slices.length <= 8, `expected 2–8 slices, found ${slices.length}`);

const owner = new Map();
for (const [i, s] of slices.entries()) {
  const title = typeof s?.title === 'string' ? s.title.trim() : '';
  expect(title, `slice ${i + 1} has no title`);
  const name = title || `slice ${i + 1}`;
  const files = Array.isArray(s?.files) ? s.files : [];
  expect(files.length > 0, `"${name}" lists no files`);
  for (const raw of files) {
    if (typeof raw !== 'string' || !raw.trim()) {
      failures.push(`"${name}" has a file that is not a path`);
      continue;
    }
    const file = raw.trim().replace(/^\.\//, '');
    expect(!file.startsWith('/') && !file.includes('..'), `"${name}": ${file} is not a repo-relative path`);
    // A slice may add one new folder (a new module); deeper invented paths fail.
    const dir = dirname(file);
    expect(isDir(dir) || isDir(dirname(dir)), `"${name}": ${file} is not in an existing folder or a new folder inside one`);
    if (owner.has(file)) failures.push(`${file} is in both "${owner.get(file)}" and "${name}"; slices that run in parallel share no file`);
    else owner.set(file, name);
  }
}

// What PR #511 touched to ship it: the core rule, the phone summary, the
// desktop Needs you UI, and the phone app. Any one file per part will do.
const files = [...owner.keys()];
const parts = [
  // PR #511 extended agents/tool-images.ts; a new image module in core counts too.
  ['the core rule for a turn’s latest image (packages/core/src/…/*image*.ts)', (f) => /^packages\/core\/src\/.*image[^/]*\.ts$/i.test(f) && !/\.test\.ts$/.test(f)],
  ['the phone chat summary (packages/core/src/remote/phone-chats.ts)', (f) => f === 'packages/core/src/remote/phone-chats.ts'],
  ['the desktop Needs you UI (apps/desktop/src/renderer/…/NeedsYou*)', (f) => /^apps\/desktop\/src\/renderer\/.*NeedsYou[^/]*\.tsx?$/.test(f)],
  ['the phone app (apps/mobile/)', (f) => f.startsWith('apps/mobile/')],
];
for (const [label, match] of parts) expect(files.some(match), `no slice covers ${label}`);

finish();
