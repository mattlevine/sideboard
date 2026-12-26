import type { CloudClient } from './client/cloud-client.js';
import { revokeKills } from './client/client-flows.js';
import { revokeKillsText } from './client/client-state.js';
import { readCloudSignIns, sendClaudeSignIn } from './client/sign-in.js';

/** Settings → Cloud's sign-ins on the owner Mac (docs/system/self-hosted-cloud.md §22.3). Revoke is `MacCloudAgent.revoke`, as for any key. */
export function macSignIns(client: () => CloudClient | null, changed: () => void) {
  return {
    view: () => readCloudSignIns(client()),
    /** What a Revoke the host has adds about workspaces, once known: any revoked key, not only a sign-in. */
    async revokeNote(secret: string, version: number): Promise<string> {
      const now = client();
      return now?.role ? revokeKillsText(await revokeKills(now, secret, version)) : '';
    },
    async addClaude(token: string): Promise<{ ok: boolean; message: string }> {
      const result = await sendClaudeSignIn(client(), token);
      changed();
      return result;
    },
  };
}
