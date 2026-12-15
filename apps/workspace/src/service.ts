import { startEgressFromEnv, startWorkspaceHostFromEnv } from '@sideboard-ai/core';

/**
 * The supervisor starts this as uid `egress` (`service.js egress`) or uid
 * `sideboard` (`service.js host`), each in a mount namespace with /.fly hidden.
 */
const which = process.argv[2];
if (which === 'egress') {
  startEgressFromEnv().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
} else if (which === 'host') {
  const host = startWorkspaceHostFromEnv();
  process.once('SIGTERM', () => void host.stop().then(() => process.exit(0)));
} else {
  console.error('usage: service.js egress|host');
  process.exit(2);
}
