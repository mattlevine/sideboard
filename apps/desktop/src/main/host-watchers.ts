import { armGithubEdgeWatch, armListenerWatch } from '@sideboard-ai/core';

/** Desktop host pollers / runners that must stay armed while Sideboard.app owns the host. */
export function armDesktopHostWatchers(): void {
  armGithubEdgeWatch();
  armListenerWatch();
}
