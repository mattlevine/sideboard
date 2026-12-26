/**
 * A frame may not take the keyboard from the app: without this an artifact can
 * call `window.focus()` and read what is being typed. With it, a frame needs a
 * click or key press inside it first (good for about 5 s). Experimental in
 * Chromium, so `frame-focus.electron.test.ts` holds it. Call before `ready`.
 */
export function blockFrameFocusWithoutClick(app: {
  commandLine: { appendSwitch: (name: string, value: string) => void };
}): void {
  app.commandLine.appendSwitch('enable-blink-features', 'BlockingFocusWithoutUserActivation');
}
