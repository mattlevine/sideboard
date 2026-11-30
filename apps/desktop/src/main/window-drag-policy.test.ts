import { describe, expect, it } from 'vitest';
import { needsManualWindowDrag } from './window-drag-policy';

describe('needsManualWindowDrag', () => {
  it('is off on non-darwin', () => {
    expect(needsManualWindowDrag('27.2.1', {}, 'linux')).toBe(false);
    expect(needsManualWindowDrag('27.2.1', {}, 'win32')).toBe(false);
  });

  it('is off before macOS 27.2', () => {
    expect(needsManualWindowDrag('15.6.0', {}, 'darwin')).toBe(false);
    expect(needsManualWindowDrag('26.1.0', {}, 'darwin')).toBe(false);
    expect(needsManualWindowDrag('27.1.9', {}, 'darwin')).toBe(false);
  });

  it('is on for macOS 27.2+', () => {
    expect(needsManualWindowDrag('27.2.0', {}, 'darwin')).toBe(true);
    expect(needsManualWindowDrag('27.2.1', {}, 'darwin')).toBe(true);
    expect(needsManualWindowDrag('28.0.0', {}, 'darwin')).toBe(true);
  });

  it('honors SIDEBOARD_MANUAL_WINDOW_DRAG', () => {
    expect(
      needsManualWindowDrag('15.0.0', { SIDEBOARD_MANUAL_WINDOW_DRAG: '1' }, 'darwin'),
    ).toBe(true);
    expect(
      needsManualWindowDrag('27.2.1', { SIDEBOARD_MANUAL_WINDOW_DRAG: '0' }, 'darwin'),
    ).toBe(false);
  });
});
