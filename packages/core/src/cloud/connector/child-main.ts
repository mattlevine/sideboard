import { runConnectorChild } from './child.js';

/**
 * The connector child's entry (docs/system/self-hosted-cloud.md §17.1),
 * bundled on its own (apps/cloud-host/tsup.config.ts → dist/connector-child.cjs)
 * so the child loads only the tunnel, TLS, HTTP front and IPC code. Started
 * only by the host's launcher, with `PATH` and `CONNECTOR_IPC_FD` as its whole
 * environment.
 */
runConnectorChild();
