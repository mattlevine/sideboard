import type { CloudClient } from './client/cloud-client.js';
import { readCloudSignIns, sendClaudeSignIn } from './client/sign-in.js';

/** Settings → Cloud's sign-ins on the owner Mac (docs/system/self-hosted-cloud.md §22.3). Revoke is `MacCloudAgent.revoke`, as for any key. */
export function macSignIns(client: () => CloudClient | null, changed: () => void) {
  return {
    view: () => readCloudSignIns(client()),
    async addClaude(token: string): Promise<{ ok: boolean; message: string }> {
      const result = await sendClaudeSignIn(client(), token);
      changed();
      return result;
    },
  };
}
