import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CLOUD_GLYPHS } from '../../packages/core/src/cloud/cloud-glyphs';
import { PHONE_CHAT_NOTE, phoneCloudLines, phonePanelHeights } from './phone-cloud-lines';

describe('a cloud chat’s icons on the phone', () => {
  it('has none for a chat that reads as it is', () => {
    expect(phoneCloudLines({ saved: false, stoppedAsOf: null, macNote: null, note: null })).toEqual([]);
  });

  it('keeps each sentence, under a name and a glyph of its own', () => {
    const lines = phoneCloudLines({ saved: true, stoppedAsOf: '14:05', macNote: 'Was working on your Mac. To stop it, open it with your Mac on.', note: PHONE_CHAT_NOTE.unreachable });
    expect(lines.map((l) => l.text)).toEqual(['Saved on this phone.', 'Workspace stopped. As of 14:05.', 'Was working on your Mac. To stop it, open it with your Mac on.', 'Your cloud host is not reachable.']);
    expect(new Set(lines.map((l) => l.icon)).size).toBe(4);
    expect(new Set(lines.map((l) => l.key)).size).toBe(4);
    for (const line of [...lines, ...Object.values(PHONE_CHAT_NOTE)]) expect(CLOUD_GLYPHS[line.icon]).toBeDefined();
  });

  it('leaves the composer on screen, and the buttons under a long message', () => {
    for (const screen of [667, 844, 956]) {
      const { panel, message } = phonePanelHeights(screen);
      expect(panel).toBeLessThan(screen / 3);
      expect(message).toBeLessThan(panel / 2);
    }
    // No React Native renderer runs here: this only holds the views to those bounds.
    const source = (name: string) => readFileSync(join(__dirname, name), 'utf8');
    expect(source('phone-cloud-icons.tsx')).toContain('<ScrollView style={{ maxHeight: panel');
    expect(source('phone-cloud-unsent-view.tsx')).toContain('<ScrollView style={{ maxHeight: message');
  });
});
