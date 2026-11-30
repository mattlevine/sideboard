/**
 * macOS 27.2+ workaround: CSS `-webkit-app-region: drag` never moves the window
 * (`performWindowDragWithEvent:` / WindowServer). Disable CSS drag regions and
 * move the BrowserWindow from pointer events instead.
 */

/** Surfaces that use `-webkit-app-region: drag` in global.css. */
const DRAG_SURFACE =
  [
    '.sidebar-chrome',
    '.sidebar-header .brand',
    '.board-chrome',
    '.board > .panel-header',
    '.thread-chrome',
    '.workspace-chrome',
    '.workspace-chrome-crumb',
    '.chat-tabs',
    '.right-top',
    '.right-column-toolbar',
    '.create-processing',
    '.modal-backdrop:has(.create-processing)',
    '.panel.thread-panel.is-processing',
    '.chat-empty:has(.create-processing)',
  ].join(',');

/** Interactive holes inside drag surfaces (also `-webkit-app-region: no-drag`). */
const NO_DRAG =
  [
    'button',
    'a',
    'input',
    'textarea',
    'select',
    'label',
    'option',
    '[role="button"]',
    '[role="menuitem"]',
    '[role="tab"]',
    '[role="checkbox"]',
    '[role="switch"]',
    '[contenteditable="true"]',
    '.sidebar-toggle',
    '.chat-tab',
    '.chat-tab-input',
    '.chat-tabs-actions',
    '.workspace-chrome-actions',
    '.workspace-back',
    '.workspace-more',
    '.panel-resize-handle',
    '.tool-menu',
    '.floating-menu',
    '.actions',
    '.board-view-toggle',
    '.worktree-ownership-tabs',
    '.caffeinate-badge',
  ].join(',');

function isDragSurfaceTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest(NO_DRAG)) return false;
  return Boolean(target.closest(DRAG_SURFACE));
}

export async function installManualWindowDrag(): Promise<() => void> {
  if (typeof window.sideboard?.needsManualWindowDrag !== 'function') {
    return () => undefined;
  }
  const needed = await window.sideboard.needsManualWindowDrag();
  if (!needed) return () => undefined;

  document.body.classList.add('manual-window-drag');

  let dragging = false;

  const endDrag = () => {
    if (!dragging) return;
    dragging = false;
    document.body.classList.remove('is-window-dragging');
    void window.sideboard.windowDragEnd();
  };

  const onPointerDown = (event: PointerEvent) => {
    if (event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (!isDragSurfaceTarget(event.target)) return;

    if (event.detail >= 2) {
      event.preventDefault();
      event.stopPropagation();
      void window.sideboard.windowDragToggleMaximize();
      return;
    }

    event.preventDefault();
    dragging = true;
    document.body.classList.add('is-window-dragging');
    void window.sideboard.windowDragStart({
      screenX: event.screenX,
      screenY: event.screenY,
    });
  };

  const onPointerMove = (event: PointerEvent) => {
    if (!dragging) return;
    if ((event.buttons & 1) === 0) {
      endDrag();
      return;
    }
    void window.sideboard.windowDragMove({
      screenX: event.screenX,
      screenY: event.screenY,
    });
  };

  const onPointerUp = () => endDrag();

  // Capture so chrome handlers do not swallow the gesture.
  document.addEventListener('pointerdown', onPointerDown, true);
  window.addEventListener('pointermove', onPointerMove, true);
  window.addEventListener('pointerup', onPointerUp, true);
  window.addEventListener('pointercancel', onPointerUp, true);
  window.addEventListener('blur', onPointerUp);

  return () => {
    endDrag();
    document.body.classList.remove('manual-window-drag');
    document.removeEventListener('pointerdown', onPointerDown, true);
    window.removeEventListener('pointermove', onPointerMove, true);
    window.removeEventListener('pointerup', onPointerUp, true);
    window.removeEventListener('pointercancel', onPointerUp, true);
    window.removeEventListener('blur', onPointerUp);
  };
}
