import { startCloudHostFromEnv } from '@sideboard-ai/core';

/** `sideboard serve --cloud` (docs/system/self-hosted-cloud.md §13). Runs until SIGTERM. */
export async function serveCloud(): Promise<void> {
  let handle: ReturnType<typeof startCloudHostFromEnv>;
  try {
    handle = startCloudHostFromEnv();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
  await new Promise<void>((resolve) => {
    process.once('SIGTERM', resolve);
    process.once('SIGINT', resolve);
  });
  handle.stop();
  process.exit(0);
}
