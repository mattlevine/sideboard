/**
 * How many cloud workspaces run at once (`[limits] max_running`, docs/system/self-hosted-cloud.md §2.4).
 * The Mac's parser and both hosts read these, so a value one accepts the others do not replace.
 */
export const DEFAULT_MAX_RUNNING = 6;

/** The most each provider takes. Sprites: the org's `running_limit` (§21.11). */
export const MAX_RUNNING_CEILING = { machines: 20, sprites: 10 } as const;
