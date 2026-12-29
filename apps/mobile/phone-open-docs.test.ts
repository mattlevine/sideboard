import { describe, expect, it } from 'vitest';
import {
  artifactDocId,
  beginOpenDoc,
  closeOpenDoc,
  docIdForViewer,
  emptyOpenDocs,
  fileDocId,
  openDocLabel,
  selectOpenDoc,
  writeOpenDoc,
  placeOpenReply,
  type PhoneOpenDoc,
} from './phone-open-docs';
import { viewerFromPhoneReply, type PhoneViewerModel } from './phone-viewer-reply';

function file(path: string): PhoneViewerModel {
  return { status: 'file', title: path, path, content: path, encoding: 'utf8' };
}

describe('phone open docs', () => {
  it('labels a path by its file name', () => {
    expect(openDocLabel('apps/mobile/App.tsx')).toBe('App.tsx');
    expect(openDocLabel('Notes')).toBe('Notes');
  });

  it('keeps each opened file and focuses the one just requested', () => {
    let state = emptyOpenDocs();
    state = beginOpenDoc(state, fileDocId('a.ts'), 'a.ts');
    state = writeOpenDoc(state, fileDocId('a.ts'), file('a.ts'), true);
    state = beginOpenDoc(state, fileDocId('dir/b.ts'), 'dir/b.ts');
    state = writeOpenDoc(state, fileDocId('dir/b.ts'), file('dir/b.ts'), true);
    expect(state.docs.map((doc) => doc.id)).toEqual([fileDocId('a.ts'), fileDocId('dir/b.ts')]);
    expect(state.activeId).toBe(fileDocId('dir/b.ts'));
    expect(state.requestedId).toBeNull();
  });

  it('fills an earlier file without leaving the one the user is waiting on', () => {
    let state = beginOpenDoc(emptyOpenDocs(), fileDocId('a.ts'), 'a.ts');
    state = beginOpenDoc(state, fileDocId('b.ts'), 'b.ts');
    state = writeOpenDoc(state, fileDocId('a.ts'), file('a.ts'), true);
    expect(state.activeId).toBe(fileDocId('b.ts'));
    expect(state.requestedId).toBe(fileDocId('b.ts'));
    expect(state.docs[0]?.viewer.status).toBe('file');
    expect(state.docs[1]?.viewer.status).toBe('loading');
  });

  it('does not reopen a file the user already closed', () => {
    let state = beginOpenDoc(emptyOpenDocs(), fileDocId('a.ts'), 'a.ts');
    state = closeOpenDoc(state, fileDocId('a.ts'));
    const next = writeOpenDoc(state, fileDocId('a.ts'), file('a.ts'), true);
    expect(next.docs).toEqual([]);
  });

  it('closes the visible file and selects the one beside it', () => {
    let state = beginOpenDoc(emptyOpenDocs(), fileDocId('a.ts'), 'a.ts');
    state = beginOpenDoc(state, fileDocId('b.ts'), 'b.ts');
    state = beginOpenDoc(state, fileDocId('c.ts'), 'c.ts');
    state = closeOpenDoc(state, fileDocId('a.ts'));
    expect(state.activeId).toBe(fileDocId('c.ts'));
    state = closeOpenDoc(state, fileDocId('c.ts'));
    expect(state.activeId).toBe(fileDocId('b.ts'));
    expect(state.docs.map((doc: PhoneOpenDoc) => doc.id)).toEqual([fileDocId('b.ts')]);
  });

  it('selects another open file without dropping the in-flight request', () => {
    let state = beginOpenDoc(emptyOpenDocs(), fileDocId('a.ts'), 'a.ts');
    state = writeOpenDoc(state, fileDocId('a.ts'), file('a.ts'), true);
    state = beginOpenDoc(state, fileDocId('b.ts'), 'b.ts');
    state = selectOpenDoc(state, fileDocId('a.ts'));
    state = writeOpenDoc(state, fileDocId('b.ts'), file('b.ts'), true);
    expect(state.activeId).toBe(fileDocId('a.ts'));
    expect(state.docs[1]?.viewer.status).toBe('file');
  });

  it('attaches an error reply to the request still in flight', () => {
    const state = beginOpenDoc(emptyOpenDocs(), artifactDocId('Plan'), 'Plan');
    const error: PhoneViewerModel = { status: 'error', title: 'Plan', message: 'missing' };
    expect(docIdForViewer(error, state.requestedId)).toBe(artifactDocId('Plan'));
    expect(docIdForViewer(file('a.ts'), null)).toBe(fileDocId('a.ts'));
  });

  it('puts a reply on the tab that asked, whatever path the Mac resolved it to', () => {
    // The link wrote an absolute path without its slash, so the tab is named by it.
    const requested = 'Users/alex/project/README.md';
    let state = beginOpenDoc(emptyOpenDocs(), fileDocId(requested), requested);
    const decision = viewerFromPhoneReply(
      { op: 'file', chatId: 'c1', path: 'README.md', requested, content: 'hello', encoding: 'utf8' },
      state.docs[0]!.viewer,
      true,
      'c1',
    );
    if (!decision.handled || !decision.viewer) throw new Error('reply was not handled');
    const placed = placeOpenReply(state, decision.viewer);
    expect(placed).toMatchObject({ id: fileDocId('README.md'), replacedId: fileDocId(requested) });
    state = placed!.state;
    expect(state.docs.map((doc) => [doc.id, doc.viewer.status])).toEqual([[fileDocId('README.md'), 'file']]);
    expect(state.activeId).toBe(fileDocId('README.md'));
    expect(state.requestedId).toBeNull();
  });

  it('drops a late reply that names a closed tab, so the pending tab gets its own', () => {
    const pending = '/Users/alex/project/other/src/a.ts';
    let state = beginOpenDoc(emptyOpenDocs(), fileDocId('src/a.ts'), 'src/a.ts');
    state = beginOpenDoc(state, fileDocId(pending), pending);
    state = closeOpenDoc(state, fileDocId('src/a.ts'));
    expect(placeOpenReply(state, { ...file('src/a.ts'), requestedPath: 'src/a.ts' })).toBeNull();
    const placed = placeOpenReply(state, { ...file('other/src/a.ts'), requestedPath: pending });
    expect(placed).toMatchObject({ id: fileDocId('other/src/a.ts'), replacedId: fileDocId(pending) });
  });
});
