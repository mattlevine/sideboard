import { runSupervisor, supervisorOptionsFromEnv } from '@sideboard-ai/core';

/** PID 1 of a workspace machine, as root (docs/system/self-hosted-cloud.md §2.4, §7); see core's supervisor.ts. */
runSupervisor(supervisorOptionsFromEnv()).catch((err: unknown) => {
  console.error(`[supervisor] ${err instanceof Error ? err.message : String(err)}; not starting`);
  process.exit(1);
});
