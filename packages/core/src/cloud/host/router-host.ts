import type { CloudHost } from './cloud-host.js';
import { automationMachineByToken } from './host-automation-machines.js';
import { learnProject } from './project-ids.js';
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
    refused: (event, data) => host.store.tell(event, data),
    admission: (kind) => host.admission(kind),
    machineByTokenHash: (h): MachineRecord | null => {
      const automation = automationMachineByToken(host, h);
      if (automation) return automation;
      const found = host.machines.byTokenHash(h);
      if (!found || !found.machineId) return null;
      const row = learnProject(host, found); // C11: a phone's create named its project by id
      const rec: MachineRecord = { machineId: row.machineId, workspaceId: row.workspaceId, project: row.project, address: row.address ?? null };
      // A Sprites row carries `bootKey` from its create on (null until the first rekey): the router then demands that key (§21.3).
      if (row.bootKey !== undefined) rec.bootKey = row.bootKey;
      if (row.promptAutomation) rec.run = true;
      return rec;
    },
    releaseLaunchEnv: (machine, req, launchId) =>
      host.launchEnvProvider ? host.launchEnvProvider(machine, req, launchId) : Promise.resolve({ refused: 'this host releases no launch env yet' }),
    mcpHandle: (req, res, ctx) => host.mcp.handle(req, res, { workspace: ctx.workspace }),
    onControl: (conn) => host.controlHandler?.(conn),
  });
}
