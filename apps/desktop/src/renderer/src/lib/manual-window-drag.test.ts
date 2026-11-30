import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const src = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), 'manual-window-drag.ts'),
  'utf8',
);

describe('manual-window-drag surfaces', () => {
  it('covers sidebar brand and main chrome drag strips', () => {
    for (const needle of [
      '.sidebar-chrome',
      '.sidebar-header .brand',
      '.board-chrome',
      '.board > .panel-header',
      '.thread-chrome',
      '.workspace-chrome',
      '.chat-tabs',
      '.right-top',
    ]) {
      expect(src).toContain(needle);
    }
  });
});
