import { describe, expect, it } from 'vitest';
import { readRightPaneLedgers, writeRightPaneLedger } from './right-pane-ledger.js';

describe('right-pane-ledger store', () => {
  it('keeps one ledger per chat and forgets one on null', () => {
    writeRightPaneLedger('a', { open: [], closed: [['k', 'v']], active: null, at: 1 });
    writeRightPaneLedger('b', { open: [['k2', 5]], closed: [], active: 'k2', at: 2 });
    expect(Object.keys(readRightPaneLedgers()).sort()).toEqual(['a', 'b']);
    expect(readRightPaneLedgers().a).toEqual({ open: [], closed: [['k', 'v']], active: null, at: 1 });
    writeRightPaneLedger('a', null);
    expect(Object.keys(readRightPaneLedgers())).toEqual(['b']);
  });
});
