import assert from 'node:assert/strict';
import test from 'node:test';
import {
  branchPath,
  commentBody,
  imageAskPayload,
  imageDraftId,
  imageGate,
  repoFromRemote,
} from './upload.mjs';

test('repoFromRemote reads https and ssh GitHub remotes', () => {
  assert.equal(repoFromRemote('https://github.com/acme/app.git'), 'acme/app');
  assert.equal(repoFromRemote('git@github.com:acme/app.git\n'), 'acme/app');
  assert.equal(repoFromRemote('https://github.com/acme/app'), 'acme/app');
  assert.equal(repoFromRemote('https://gitlab.com/acme/app.git'), null);
});

test('imageGate: allow uploads, never skips, ask waits for Upload', () => {
  assert.equal(imageGate('allow', null).action, 'send');
  assert.equal(imageGate('never', { status: 'approved' }).action, 'skip');
  assert.equal(imageGate('ask', null).action, 'wait');
  assert.equal(imageGate('ask', { status: 'pending' }).action, 'wait');
  assert.equal(imageGate('ask', { status: 'approved' }).action, 'send');
  assert.equal(imageGate('ask', { status: 'declined' }).action, 'skip');
  assert.equal(imageGate('ask', { status: 'uploaded' }).action, 'skip');
});

test('a changed image, caption, PR, or order is a new draft', () => {
  const base = imageDraftId('acme/app', 1, 'Card', ['a', 'b']);
  assert.equal(imageDraftId('acme/app', 1, ' Card ', ['a', 'b']), base);
  assert.notEqual(imageDraftId('acme/app', 1, 'Card', ['a', 'c']), base);
  assert.notEqual(imageDraftId('acme/app', 1, 'Card', ['b', 'a']), base);
  assert.notEqual(imageDraftId('acme/app', 2, 'Card', ['a', 'b']), base);
  assert.notEqual(imageDraftId('acme/app', 1, 'Card.', ['a', 'b']), base);
});

test('the ask is the caption with Upload and Don\'t upload', () => {
  const q = imageAskPayload('acme/app', 4, 'The card', 2).questions[0];
  assert.equal(q.header, 'Upload image');
  assert.equal(q.question, 'The card');
  assert.deepEqual(q.options.map((o) => o.label), ['Upload', "Don't upload"]);
  assert.match(q.options[0].description, /these 2 images to acme\/app/);
});

test('the comment links each image from the commit that holds it', () => {
  const path = branchPath(4, 'abcdef0123456789', '/x/Shot.PNG');
  assert.equal(path, 'pr-4/abcdef012345.png');
  const body = commentBody('acme/app', 'c0ffee', 'The [new] card', [path]);
  assert.match(body, /^The \[new\] card\n\n/);
  assert.match(body, /!\[The  new  card\]\(https:\/\/github\.com\/acme\/app\/blob\/c0ffee\/pr-4\/abcdef012345\.png\?raw=true\)/);
});

test('evidence pairs: the newest pair per label, the same pairing as core', async () => {
  const { latestPairs, pairShots, parseEvidenceName } = await import('./evidence.mjs');
  assert.deepEqual(parseEvidenceName('1765400000000-review-tab-after.png'), { at: 1765400000000, label: 'review-tab', side: 'after' });
  assert.equal(parseEvidenceName('shot.png'), null);
  const shot = (at, label, side) => ({ at, label, side, path: `${at}-${label}-${side}.png` });
  const pairs = latestPairs(
    pairShots([shot(1, 'card', 'before'), shot(2, 'card', 'after'), shot(3, 'card', 'before'), shot(4, 'tab', 'after')]),
  );
  assert.deepEqual(pairs.map((p) => [p.label, p.before?.at ?? null, p.after?.at ?? null]), [
    ['tab', null, 4],
    ['card', 3, null],
  ]);
});

test('evidence refuses a whole-display image by its PNG size', async () => {
  const { matchesDisplay, pngSize } = await import('./evidence.mjs');
  const png = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
  png.write('IHDR', 12, 'ascii');
  png.writeUInt32BE(3024, 16);
  png.writeUInt32BE(1964, 20);
  assert.deepEqual(pngSize(png), { width: 3024, height: 1964 });
  assert.equal(pngSize(Buffer.from('not a png')), null);
  assert.equal(matchesDisplay({ width: 3024, height: 1964 }, [{ width: 3024, height: 1964 }]), true);
  assert.equal(matchesDisplay({ width: 1600, height: 1000 }, [{ width: 3024, height: 1964 }]), false);
});

test('the evidence comment puts before and after side by side under the caption', async () => {
  const { evidenceCaption, evidenceCommentBody } = await import('./evidence.mjs');
  assert.equal(evidenceCaption('review-tab'), 'Review tab: before and after');
  const body = evidenceCommentBody('acme/app', 'c0ffee', 'Review tab: before and after', ['pr-4/a.png', 'pr-4/b.png']);
  assert.match(body, /^\*\*Review tab: before and after\*\*\n\n\| Before \| After \|\n\| --- \| --- \|\n/);
  assert.match(body, /\| !\[Before\]\(https:\/\/github\.com\/acme\/app\/blob\/c0ffee\/pr-4\/a\.png\?raw=true\) \| !\[After\]\(.*pr-4\/b\.png\?raw=true\) \|/);
});

test('only a non-test file under the renderer, the phone, or the site is a UI change', async () => {
  const { isUiPath } = await import('./evidence.mjs');
  assert.equal(isUiPath('apps/desktop/src/renderer/src/components/Card.tsx'), true);
  assert.equal(isUiPath('apps/mobile/app/proof.tsx'), true);
  assert.equal(isUiPath('site/index.html'), true);
  assert.equal(isUiPath('apps/desktop/src/renderer/src/components/Card.test.tsx'), false);
  assert.equal(isUiPath('site/README.md'), false);
  assert.equal(isUiPath('.claude/skills/pr-images/upload.mjs'), false);
  assert.equal(isUiPath('apps/desktop/src/main/index.ts'), false);
});
