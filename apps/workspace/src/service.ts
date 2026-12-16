import { startEgressFromEnv, startGatewayFromEnv, startWorkspaceHostFromEnv } from '@sideboard-ai/core';

/**
 * The supervisor starts this as uid `egress` (`service.js egress`), uid
 * `sideboard` (`service.js host`) or, on Sprites, uid `sbgw`
 * (`service.js gateway`, the Connector gateway route), each in a mount
 * namespace with /.fly (Machines) or /.sprite (Sprites) hidden.
 */
const which = process.argv[2];
const fail = (err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
};
if (which === 'egress') {
  startEgressFromEnv().catch(fail);
} else if (which === 'gateway') {
  startGatewayFromEnv().catch(fail);
} else if (which === 'host') {
  const host = startWorkspaceHostFromEnv();
  process.once('SIGTERM', () => void host.stop().then(() => process.exit(0)));
} else {
  console.error('usage: service.js egress|host|gateway');
  process.exit(2);
}
