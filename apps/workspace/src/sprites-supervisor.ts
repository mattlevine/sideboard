import { realSpritesSys, runSpritesSupervisor } from '@sideboard-ai/core';

/** On a Sprite, the `sideboard` service runs this as root (docs/system/self-hosted-cloud.md §21.3); see core's sprites-supervisor.ts. */
runSpritesSupervisor(realSpritesSys()).catch((err: unknown) => {
  console.error(`[supervisor] ${err instanceof Error ? err.message : String(err)}; not starting`);
  process.exit(1);
});
