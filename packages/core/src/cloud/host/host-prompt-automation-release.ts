/**
 * What a launch in a prompt automation's workspace may have besides the sign-in
 * (docs/system/cloud-automations-prompts.md): the project keys and MCP servers
 * its approval names, and no other. A key that holds a run token stays here,
 * whatever it is called.
 */
import type { CloudHost } from './cloud-host.js';
import { promptStore } from './host-prompt-automation-store.js';
import { isProjectOf } from './host-prompt-automation-workspace.js';
import type { WorkspaceRow } from './machine-registry.js';

// What a run's launch is given of the approval's own tokens: stand-ins, and the path that fills them in.
export { serveRunKeys } from './host-prompt-automation-keys.js';

export type RunAllowance = { projectKeys: readonly string[]; mcp: readonly string[]; holdsToken: (value: string) => boolean };

const NOTHING: RunAllowance = { projectKeys: [], mcp: [], holdsToken: () => false };

/**
 * Null: not an automation's workspace, so nothing is narrowed. One whose
 * approval is gone, or names another project than the workspace is of, gets
 * nothing.
 */
export function runAllowance(host: CloudHost, row: WorkspaceRow): RunAllowance | null {
  if (!row.promptAutomation) return null;
  const store = promptStore(host);
  const spec = store.spec(row.promptAutomation.id);
  if (!spec || !isProjectOf(row, spec)) return NOTHING;
  return { projectKeys: spec.uses.projectKeys, mcp: spec.uses.mcp, holdsToken: (value) => store.files.holdsToken(value) };
}
