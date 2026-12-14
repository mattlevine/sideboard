import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateSync } from 'node:zlib';
import { branchPath, commentBody, repoFromRemote } from './upload.mjs';

test('repoFromRemote reads https and ssh GitHub remotes', () => {
  assert.equal(repoFromRemote('https://github.com/acme/app.git'), 'acme/app');
  assert.equal(repoFromRemote('git@github.com:acme/app.git\n'), 'acme/app');
  assert.equal(repoFromRemote('https://github.com/acme/app'), 'acme/app');
  assert.equal(repoFromRemote('https://gitlab.com/acme/app.git'), null);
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
  const body = evidenceCommentBody('acme/app', 'c0ffee', 'Review tab: before and after', ['pr-4/a.png', 'pr-4/b.png'], 'review-tab');
  assert.match(body, /\n\n<!-- sideboard-evidence:review-tab -->\n$/);
  assert.match(body, /^\*\*Review tab: before and after\*\*\n\n\| Before \| After \|\n\| --- \| --- \|\n/);
  assert.match(body, /\| !\[Before\]\(https:\/\/github\.com\/acme\/app\/blob\/c0ffee\/pr-4\/a\.png\?raw=true\) \| !\[After\]\(.*pr-4\/b\.png\?raw=true\) \|/);
});

/** A real RGBA PNG: `paint(x, y)` → [r, g, b]. */
function encodePng(width, height, paint) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = paint(x, y);
      raw.set([r, g, b, 255], y * (width * 4 + 1) + 1 + x * 4);
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    return Buffer.concat([len, Buffer.from(type, 'ascii'), data, Buffer.alloc(4)]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

test('a pair is a UI change only when more than a blinking caret differs', async () => {
  const { visibleChange } = await import('./evidence.mjs');
  const grey = () => [30, 30, 30];
  const before = encodePng(200, 120, grey);
  assert.equal(visibleChange(before, encodePng(200, 120, grey)).changed, false);
  // A 2×37 caret, like the one in the composer.
  const caret = visibleChange(before, encodePng(200, 120, (x, y) => (x >= 60 && x < 62 && y >= 40 && y < 77 ? [220, 220, 220] : grey())));
  assert.deepEqual([caret.changed, caret.pixels, caret.box], [false, 74, { x: 60, y: 40, width: 2, height: 37 }]);
  // A new 40×12 badge, and a 1px border along a row.
  assert.equal(visibleChange(before, encodePng(200, 120, (x, y) => (x < 40 && y < 12 ? [0, 120, 255] : grey()))).changed, true);
  assert.equal(visibleChange(before, encodePng(200, 120, (x, y) => (y === 50 ? [90, 90, 90] : grey()))).changed, true);
  assert.equal(visibleChange(before, encodePng(210, 120, grey)).changed, true);
  assert.equal(visibleChange(Buffer.from('a'), Buffer.from('b')), null);
});

test('a new pair for a label edits that label\'s comment: one comment per label', async () => {
  const { evidenceMarker, pickEvidenceComment } = await import('./evidence.mjs');
  const marker = evidenceMarker('Review Tab');
  assert.equal(marker, '<!-- sideboard-evidence:review-tab -->');
  const comments = [
    { id: 10, user: 'me', body: `old\n${marker}` },
    { id: 12, user: 'me', body: `newer\n${marker}` },
    { id: 13, user: 'someone', body: `quoted\n${marker}` },
    { id: 14, user: 'me', body: `other\n${evidenceMarker('proof-tab')}` },
  ];
  assert.equal(pickEvidenceComment(comments, marker, 'me')?.id, 12);
  assert.equal(pickEvidenceComment(comments, evidenceMarker('card'), 'me'), null);
});

test('imageSize reads GIF, JPEG, and WebP headers; assertWindowCapture refuses a display-sized or unreadable image', async () => {
  const { assertWindowCapture, imageSize } = await import('./evidence.mjs');
  const gif = Buffer.concat([Buffer.from('GIF89a'), Buffer.from([0x40, 0x06, 0xb0, 0x04])]);
  assert.deepEqual(imageSize(gif), { width: 1600, height: 1200 });
  // SOI, an APP0 segment, then SOF0 with height 982 and width 1512.
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x03, 0xd6, 0x05, 0xe8, 0x03]);
  assert.deepEqual(imageSize(jpeg), { width: 1512, height: 982 });
  const webp = Buffer.alloc(30);
  webp.write('RIFF', 0, 'ascii');
  webp.write('WEBPVP8X', 8, 'ascii');
  webp.writeUIntLE(1511, 24, 3);
  webp.writeUIntLE(981, 27, 3);
  assert.deepEqual(imageSize(webp), { width: 1512, height: 982 });
  const screen = [{ width: 1512, height: 982 }];
  assert.throws(() => assertWindowCapture('shot.jpg', jpeg, screen), /size of a whole display/);
  assert.throws(() => assertWindowCapture('shot.webp', webp, screen), /size of a whole display/);
  assert.deepEqual(assertWindowCapture('shot.gif', gif, screen), { width: 1600, height: 1200 });
  assert.throws(() => assertWindowCapture('x.png', Buffer.from('nope'), screen), /cannot read its size/);
});
