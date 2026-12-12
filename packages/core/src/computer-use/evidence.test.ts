import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  EVIDENCE_DIR,
  evidenceFile,
  evidenceLabel,
  listEvidencePairs,
  pairEvidence,
  parseEvidenceFileName,
  threadEvidence,
  type EvidenceShot,
} from './evidence.js';

function shot(at: number, label: string, side: 'before' | 'after'): EvidenceShot {
  return { at, label, side, path: `${EVIDENCE_DIR}/${at}-${label}-${side}.png` };
}

describe('evidence storage', () => {
  it('slugs labels and defaults to window', () => {
    expect(evidenceLabel('Review Tab!')).toBe('review-tab');
    expect(evidenceLabel('  ')).toBe('window');
    expect(evidenceLabel(undefined)).toBe('window');
    expect(evidenceLabel('x'.repeat(60))).toHaveLength(40);
  });

  it('writes under .context/evidence with a name that round-trips', () => {
    const wt = mkdtempSync(join(tmpdir(), 'evidence-'));
    const file = evidenceFile(wt, 'Proof tab', 'before', 1765400000000);
    expect(file.relative).toBe('.context/evidence/1765400000000-proof-tab-before.png');
    expect(file.label).toBe('proof-tab');
    expect(file.absolute).toBe(join(wt, '.context', 'evidence', '1765400000000-proof-tab-before.png'));
    expect(parseEvidenceFileName('1765400000000-proof-tab-before.png')).toEqual({
      at: 1765400000000,
      label: 'proof-tab',
      side: 'before',
    });
    expect(parseEvidenceFileName('computer-use-42.png')).toBeNull();
    expect(parseEvidenceFileName('1765400000000-x-during.png')).toBeNull();
    expect(parseEvidenceFileName('1765400000000--before.png')).toBeNull();
  });
});

describe('pairEvidence', () => {
  it('pairs a before with the next after on the same label, newest pair first', () => {
    const pairs = pairEvidence([
      shot(1, 'sidebar', 'before'),
      shot(2, 'header', 'before'),
      shot(3, 'sidebar', 'after'),
      shot(4, 'header', 'after'),
    ]);
    expect(pairs.map((p) => [p.label, p.before?.at, p.after?.at])).toEqual([
      ['header', 2, 4],
      ['sidebar', 1, 3],
    ]);
  });

  it('a retake replaces the open side; a later before opens a new pair', () => {
    const pairs = pairEvidence([
      shot(1, 'tab', 'before'),
      shot(2, 'tab', 'before'),
      shot(3, 'tab', 'after'),
      shot(4, 'tab', 'after'),
      shot(5, 'tab', 'before'),
    ]);
    expect(pairs.map((p) => [p.before?.at ?? null, p.after?.at ?? null])).toEqual([
      [5, null],
      [2, 4],
    ]);
  });

  it('keeps an after with no before', () => {
    expect(pairEvidence([shot(9, 'tab', 'after')])).toEqual([
      { label: 'tab', before: null, after: shot(9, 'tab', 'after'), at: 9 },
    ]);
  });
});

describe('listEvidencePairs', () => {
  it('reads the folder, skips other files, and caps the list', async () => {
    const wt = mkdtempSync(join(tmpdir(), 'evidence-'));
    expect(await listEvidencePairs(wt)).toEqual([]);
    const dir = join(wt, EVIDENCE_DIR);
    mkdirSync(dir, { recursive: true });
    for (const name of [
      '1765400000000-a-before.png',
      '1765400001000-a-after.png',
      '1765400002000-b-before.png',
      'notes.txt',
      'computer-use-1.png',
    ]) {
      writeFileSync(join(dir, name), '');
    }
    const pairs = await listEvidencePairs(wt);
    expect(pairs.map((p) => p.label)).toEqual(['b', 'a']);
    expect(pairs[1].after?.path).toBe('.context/evidence/1765400001000-a-after.png');
    expect(await listEvidencePairs(wt, 1)).toHaveLength(1);
  });

  it('lists a chat worktree, none for the global workspace, and throws for an unknown chat', async () => {
    const wt = mkdtempSync(join(tmpdir(), 'evidence-'));
    mkdirSync(join(wt, EVIDENCE_DIR), { recursive: true });
    writeFileSync(join(wt, EVIDENCE_DIR, '1765400000000-a-before.png'), '');
    expect(await threadEvidence({ repoPath: '/repo', worktreePath: wt }, 't1')).toHaveLength(1);
    expect(await threadEvidence({ repoPath: '__global__', worktreePath: wt }, 'g')).toEqual([]);
    await expect(threadEvidence(null, 'gone')).rejects.toThrow('Thread not found: gone');
  });
});
