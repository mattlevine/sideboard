/**
 * Whether to honour an artifact's request to open a link. The artifact's own
 * script can post the request, so nothing in the message can vouch for a click.
 * `event.userActivation` can: the browser sets it, and it is active only if the
 * sending frame had a click or key press just now. A click elsewhere in the app
 * does not count, and a script cannot forge it.
 */

/** A click stays "active" for about 5 s, long enough for a script to open many tabs. */
const GAP_MS = 1000;

export interface ArtifactLinkRequest {
  source: unknown;
  userActivation?: { isActive: boolean } | null;
}

export function artifactLinkGate(now: () => number = Date.now) {
  let openedAt = -GAP_MS;
  /** The URL to open, or null. `frames` are the pane's own artifact iframes. */
  return (
    event: ArtifactLinkRequest,
    url: unknown,
    frames: ArrayLike<{ contentWindow: unknown }>,
  ): string | null => {
    const link = typeof url === 'string' ? url.trim() : '';
    if (!/^(https?|mailto):/i.test(link)) return null;
    if (!Array.from(frames).some((f) => f.contentWindow && f.contentWindow === event.source)) return null;
    if (!event.userActivation?.isActive) return null;
    if (now() - openedAt < GAP_MS) return null;
    openedAt = now();
    return link;
  };
}
