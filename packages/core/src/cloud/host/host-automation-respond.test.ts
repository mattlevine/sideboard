import { describe, expect, it } from 'vitest';
import { cutMiddle } from '../../orchestrator/command-outbox.js';
import { wholeWords } from './host-automation-respond.js';

describe('what the responder’s model is given of a run', () => {
  it('keeps no part of a value beside where the machine cut the output', () => {
    const lines = 'a line of the log\n'.repeat(40);
    const long = `${lines}from 203.0.113.77 ${'x'.repeat(4_000)} 198.51.100.25 and on\n${lines}`;
    let halved = 0;
    // Every cut through either address.
    for (let max = 1440; max < 1500; max++) {
      const cut = cutMiddle(long, max, 'see the alert');
      if (/203\.0\.113\.7?\n…|…\n\S*51\.100/.test(cut)) halved += 1;
      const out = wholeWords(cut);
      for (const address of out.match(/\d+(?:\.\d*){1,3}/g) ?? []) expect(['203.0.113.77', '198.51.100.25']).toContain(address);
    }
    expect(halved).toBeGreaterThan(0);
  });

  it('drops the last word of output that was stopped partway, and only then', () => {
    expect(wholeWords('seen 203.0.113.7\nthen 203.0.1', true)).toBe('seen 203.0.113.7\nthen ');
    expect(wholeWords('seen 203.0.113.7\nthen 203.0.1')).toBe('seen 203.0.113.7\nthen 203.0.1');
    expect(wholeWords('seen 203.0.113.7\n', true)).toBe('seen 203.0.113.7\n');
  });
});
