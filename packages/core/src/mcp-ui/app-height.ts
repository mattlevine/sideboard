/**
 * Height of an inline MCP App card, on the desktop and the phone. The card
 * takes the height the app reports, so the chat scrolls it instead of the card
 * scrolling inside itself (Claude's apps do the same). Neither host sends a
 * `maxHeight` in `containerDimensions`.
 *
 * An app whose root is `min-height: 100vh` plus padding reports a little more
 * than the card each time it is resized, so it would climb without end. Once
 * the card is a screen tall, a report only a few pixels past the current card
 * is that loop, not new content, and the card stays put. A real long card
 * (Scholar's study plan) reports its full height in one jump. The three-screen
 * ceiling is the backstop for anything else.
 */
export const MCP_APP_MIN_HEIGHT = 120;
export const MCP_APP_VIEWPORTS = 3;
/** Growth at or under this, once the card is a screen tall, is the 100vh loop. */
export const MCP_APP_CREEP_PX = 64;

export function fitMcpAppHeight(reported: number, viewportHeight: number, current?: number): number {
  const viewport = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 800;
  const max = Math.max(MCP_APP_MIN_HEIGHT, Math.ceil(viewport * MCP_APP_VIEWPORTS));
  if (!Number.isFinite(reported)) return MCP_APP_MIN_HEIGHT;
  const next = Math.min(max, Math.max(MCP_APP_MIN_HEIGHT, Math.ceil(reported)));
  if (
    current != null &&
    Number.isFinite(current) &&
    current >= viewport &&
    next > current &&
    next - current <= MCP_APP_CREEP_PX
  ) {
    return current;
  }
  return next;
}
