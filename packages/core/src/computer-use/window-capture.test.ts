import { describe, expect, it, vi } from 'vitest';
import {
  parseDisplayState,
  windowCaptureError,
  windowCaptureMessage,
  type ListedWindow,
} from './computer-use.js';

const NO_IMAGE = new Error(
  'Command failed: screencapture -x -o -l 2770 /tmp/sideboard-window-x/window.png\ncould not create image from window\n',
);
const listed: ListedWindow[] = [{ id: 2770, x: 224, y: 83, width: 1280, height: 840, owner: 'Electron', pid: 7 }];

function probe(display: { asleep: boolean; locked: boolean } | null, windows: ListedWindow[] = listed) {
  return { displayState: vi.fn(async () => display), listWindows: vi.fn(async () => windows) };
}

describe('window capture failures', () => {
  it('says the display is off when the lid is closed or the Mac is asleep, the 2026-12-19 cause', async () => {
    const err = await windowCaptureError(2770, NO_IMAGE, probe({ asleep: true, locked: false }));
    expect((err as Error).message).toBe(
      "Could not capture window 2770: this Mac's display is off (lid closed or asleep), so macOS draws no window to capture. Retrying will not help. Ask the person to wake and unlock the Mac, then take a new screenshot. Until then, say the visual pass was not seen.",
    );
    const locked = await windowCaptureError(2770, NO_IMAGE, probe({ asleep: false, locked: true }));
    expect((locked as Error).message).toMatch(/display is locked/);
  });

  it('says the window closed when it is no longer listed', async () => {
    const err = await windowCaptureError(2770, NO_IMAGE, probe({ asleep: false, locked: false }, []));
    expect((err as Error).message).toMatch(/window 2770: it closed or left the screen/);
  });

  it('names the likely causes when the probes cannot tell, and keeps other errors as is', async () => {
    const failing = {
      displayState: vi.fn(async () => {
        throw new Error('osascript failed');
      }),
      listWindows: vi.fn(async () => {
        throw new Error('osascript failed');
      }),
    };
    const err = await windowCaptureError(2770, NO_IMAGE, failing);
    expect((err as Error).message).toMatch(/display is off or locked, or the window is minimized or on another Space/);
    expect(windowCaptureMessage(1, { asleep: false, locked: false }, listed.map((w) => ({ ...w, id: 1 })))).toMatch(
      /macOS returned no image/,
    );
    const other = new Error('Allow Sideboard to record the screen, then try again.');
    const unrelated = probe({ asleep: true, locked: false });
    expect(await windowCaptureError(2770, other, unrelated)).toBe(other);
    expect(unrelated.displayState).not.toHaveBeenCalled();
  });

  it('parses the display probe', () => {
    expect(parseDisplayState('{"asleep":true,"locked":false}\n')).toEqual({ asleep: true, locked: false });
    expect(parseDisplayState('')).toBeNull();
  });
});
