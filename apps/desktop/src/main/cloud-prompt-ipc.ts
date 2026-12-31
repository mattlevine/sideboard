/**
 * "Continue in cloud when the Mac is closed" from the window
 * (docs/system/cloud-automations-mac.md). The window shows what a run uses;
 * approving asks once more in a native dialog drawn here, which no computer-use
 * click answers. Agents and the CLI have no path to any of this.
 */
import { ipcMain, type BrowserWindow } from 'electron';
import type { InventoryAnswers, MacCloudAgent } from '@sideboard-ai/core';
import { confirmWithPerson } from './command-automation-ipc';

type Prompts = MacCloudAgent['cloudRuns']['prompts'];
type Review = NonNullable<ReturnType<Prompts['reviewed']>>['review'];

/** The dialog's words come from what would be signed, not from the window. */
export function promptApprovalDetail(review: Review): string {
  return [
    ...review.leaves,
    review.risk,
    review.open ? 'Sites: the whole web.' : `Sites: ${review.sites.join(', ') || 'none besides its connections’'}.`,
    ...(review.postsTo ? [`It posts to the chat “${review.postsTo.title}”.`] : []),
    'A trial run comes first. It does not run on its own until that passes.',
  ].join('\n\n');
}

export function registerCloudPromptIpc(agent: () => MacCloudAgent | null, window: () => BrowserWindow | null): void {
  const prompts = (): Prompts => {
    const runs = agent()?.cloudRuns;
    if (!runs) throw new Error('No cloud host on this Mac.');
    return runs.prompts;
  };
  ipcMain.handle('getCloudPrompt', (_e, id: unknown) => agent()?.cloudRuns.prompts.view(String(id)) ?? null);
  ipcMain.handle('listCloudPromptLines', () => agent()?.cloudRuns.prompts.lines() ?? {});
  ipcMain.handle('reviewCloudPrompt', (_e, id: unknown, answers?: InventoryAnswers) => prompts().review(String(id), answers));
  ipcMain.handle('approveCloudPrompt', async (_e, token: unknown): Promise<boolean> => {
    const runs = prompts();
    const prepared = runs.reviewed(String(token));
    if (!prepared) throw new Error('Review it again');
    const approved = await confirmWithPerson({
      window: window(),
      message: `Continue “${prepared.review.name}” in your cloud when this Mac is closed?`,
      detail: promptApprovalDetail(prepared.review),
      action: 'Approve',
    });
    if (approved) runs.approve(String(token));
    return approved;
  });
  ipcMain.handle('stopCloudPrompt', (_e, id: unknown) => prompts().stop(String(id)));
}
