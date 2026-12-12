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
