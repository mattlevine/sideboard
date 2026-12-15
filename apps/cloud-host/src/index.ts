import { startCloudHostFromEnv } from '@sideboard-ai/core';

/**
 * The cloud host image's entrypoint: the same code as `sideboard serve --cloud`
 * (docs/system/self-hosted-cloud.md §13), without the rest of the CLI.
 * Configured only by env (Fly secrets on the host app); see serve-cloud.ts.
 */
let handle: ReturnType<typeof startCloudHostFromEnv>;
try {
  handle = startCloudHostFromEnv();
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
const stop = () => {
  handle.stop();
  process.exit(0);
};
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
