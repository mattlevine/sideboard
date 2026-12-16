// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { onOpenSettingsRequest, parseSettingsLink, requestOpenSettings } from './settings-link';
import { linkifyThreadUrls, markdownUrlTransform } from './thread-link';

describe('sideboard://settings/<pane>', () => {
  it('parses known panes only', () => {
    expect(parseSettingsLink('sideboard://settings/appearance')).toBe('appearance');
    expect(parseSettingsLink('sideboard://settings/Cloud/')).toBe('cloud');
    expect(parseSettingsLink('sideboard://settings/notifications#x')).toBe('notifications');
    expect(parseSettingsLink('sideboard://settings/secrets')).toBeNull();
    expect(parseSettingsLink('sideboard://chat/abc')).toBeNull();
  });

  it('survives the markdown sanitizer and linkifies when bare', () => {
    expect(markdownUrlTransform('sideboard://settings/remote')).toBe('sideboard://settings/remote');
    expect(linkifyThreadUrls('Open sideboard://settings/appearance now')).toBe(
      'Open [Settings → Appearance](sideboard://settings/appearance) now',
    );
  });

  it('a click reaches the App listener', () => {
    const seen = vi.fn();
    const off = onOpenSettingsRequest(seen);
    requestOpenSettings('notifications');
    off();
    requestOpenSettings('cloud');
    expect(seen.mock.calls).toEqual([['notifications']]);
  });
});
