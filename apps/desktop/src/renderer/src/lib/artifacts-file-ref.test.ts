import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { extractToolArtifacts } from './artifacts';
import type { MessagePart } from '@sideboard-ai/core';

describe('present_artifact $file: content refs', () => {
  let dir: string;
  const readFile = (absPath: string) => readFileSync(absPath, 'utf8');

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('resolves whole-value $file: refs to html/markdown file bodies', () => {
    dir = mkdtempSync(join(tmpdir(), 'sb-artifact-file-ref-'));
    const htmlPath = join(dir, 'page.html');
    const mdPath = join(dir, 'notes.md');
    writeFileSync(htmlPath, '<!DOCTYPE html><html><body><h1>FromFile</h1></body></html>\n');
    writeFileSync(mdPath, '# FromFile\n\n' + ('Markdown body. '.repeat(20)) + '\n');

    const htmlParts: MessagePart[] = [
      {
        type: 'tool',
        id: 't-file-html',
        name: 'present_artifact',
        status: 'done',
        input: {
          artifact_id: 'f1',
          type: 'html',
          title: 'File HTML',
          content: `$file:${htmlPath}`,
        },
      },
    ];
    const htmlArts = extractToolArtifacts(htmlParts, { readFile });
    expect(htmlArts).toHaveLength(1);
    expect(htmlArts[0]!.content).toContain('<h1>FromFile</h1>');
    expect(htmlArts[0]!.content).not.toMatch(/^\$file:/);

    const mdParts: MessagePart[] = [
      {
        type: 'tool',
        id: 't-file-md',
        name: 'mcp__sideboard__present_artifact',
        status: 'done',
        input: {
          artifact_id: 'f2',
          type: 'markdown',
          title: 'File MD',
          content: `$file:${mdPath}`,
        },
      },
    ];
    const mdArts = extractToolArtifacts(mdParts, { readFile });
    expect(mdArts).toHaveLength(1);
    expect(mdArts[0]!.content).toContain('# FromFile');
    expect(mdArts[0]!.kind).toBe('markdown');
  });

  it('leaves non-whole-value content unchanged', () => {
    const content = 'See $file:/tmp/x.html for details — not a whole-value ref.';
    const parts: MessagePart[] = [
      {
        type: 'tool',
        id: 't-embed',
        name: 'present_artifact',
        status: 'done',
        input: {
          artifact_id: 'e1',
          type: 'markdown',
          title: 'Embedded',
          content: `${content}\n\n${'More text. '.repeat(20)}`,
        },
      },
    ];
    const arts = extractToolArtifacts(parts);
    expect(arts).toHaveLength(1);
    expect(arts[0]!.content).toContain('See $file:/tmp/x.html');
  });

  it('uses explicit error content when the file is missing', () => {
    const missing = '/tmp/sideboard-artifact-file-ref-missing.html';
    const parts: MessagePart[] = [
      {
        type: 'tool',
        id: 't-missing',
        name: 'present_artifact',
        status: 'done',
        input: {
          artifact_id: 'm1',
          type: 'html',
          title: 'Missing',
          content: `$file:${missing}`,
        },
      },
    ];
    const arts = extractToolArtifacts(parts, { readFile });
    expect(arts).toHaveLength(1);
    expect(arts[0]!.content).toContain('Error: could not resolve $file: ref');
    expect(arts[0]!.content).toContain(missing);
    expect(arts[0]!.content).not.toMatch(/^\$file:/);
  });
});
