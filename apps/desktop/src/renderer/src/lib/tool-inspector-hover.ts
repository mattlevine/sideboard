import type { MessagePart } from '@sideboard-ai/core';
import { createHoverIntent } from './hover-intent';
import { HOVER_CARD_ATTR, hoverTriggerProps } from './use-hover-intent';

type ToolPart = Extract<MessagePart, { type: 'tool' }>;

export type ToolInspectorPayload = { tool: ToolPart; anchor: HTMLElement; owner: string };

/**
 * One tool-details popover for the whole app (every transcript, Peek), so
 * moving down a list of tool rows — even across messages — switches the
 * popover at once instead of closing one and opening the next.
 */
export const toolInspectorHover = createHoverIntent<ToolInspectorPayload>({
  // A row that unmounted (streaming turn saved, chat switched) is not a live pin.
  isLive: (p) => p.anchor.isConnected,
});

let wheelBound = false;
function bindWheelOnce(): void {
  if (wheelBound || typeof window === 'undefined') return;
  wheelBound = true;
  window.addEventListener(
    'wheel',
    (e) => {
      const t = e.target;
      if (!(t instanceof Element && t.closest(`[${HOVER_CARD_ATTR}]`))) toolInspectorHover.cancelPending();
    },
    { capture: true, passive: true },
  );
}

/** Hover / focus shows the details; click pins them open for copying. */
export function toolInspectorTriggerProps(owner: string, tool: ToolPart) {
  bindWheelOnce();
  const key = `${owner}:${tool.id}`;
  return {
    ...hoverTriggerProps(toolInspectorHover, key, (anchor) => ({ tool, anchor, owner })),
    onClick: (e: { currentTarget: HTMLElement }) =>
      toolInspectorHover.togglePin(key, { tool, anchor: e.currentTarget, owner }),
  };
}
