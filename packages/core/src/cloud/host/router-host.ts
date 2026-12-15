import type { CloudHost } from './cloud-host.js';
import { WorkspaceRouter, type MachineRecord } from './router.js';

/**
 * The cloud host's 8791 router (docs/system/self-hosted-cloud.md §2.4),
 * bound to the host: its identity key, audit, admission and machine
 * registry. Launch env and control connections go to whatever S2's workspace
 * manager installed (`launchEnvProvider`, `controlHandler`); until then every
 * launch is refused. `/mcp/` goes to `host.mcp` (S3's broker, a stub before it).
 */
export function createHostRouter(host: CloudHost): WorkspaceRouter {
  return new WorkspaceRouter({
    identity: host.identity,
    now: () => host.now(),
    audit: (event, data) => host.audit(event, data),
    admission: (kind) => host.admission(kind),
    machineByTokenHash: (h): MachineRecord | null => {
      const row = host.machines.byTokenHash(h);
      return row && row.machineId ? { machineId: row.machineId, workspaceId: row.workspaceId, project: row.project, address: row.address ?? null } : null;
    },
    releaseLaunchEnv: (machine, req, launchId) =>
      host.launchEnvProvider ? host.launchEnvProvider(machine, req, launchId) : Promise.resolve({ refused: 'this host releases no launch env yet' }),
    mcpHandle: (req, res, ctx) => host.mcp.handle(req, res, { workspace: ctx.workspace }),
    onControl: (conn) => host.controlHandler?.(conn),
  });
}
