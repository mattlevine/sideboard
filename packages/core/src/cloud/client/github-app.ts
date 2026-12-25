import type { GithubAppView, GithubView } from '../github/app.js';
import type { CloudClient } from './cloud-client.js';
import { enqueue, sendOp, QueuedError } from './client-outbox.js';

/** One of the person's GitHub Apps as the cloud host holds it (docs/system/self-hosted-cloud.md §2.5, S4): no key, ever. */
export type CloudGithubApp = GithubAppView;
/** `supported: false` from a host deployed before S4. */
export type CloudGithub = GithubView & { supported: boolean };

/** Null without a session. `check`: have the host ask GitHub now about these repos and the workspaces' (then `checked` is set). */
export async function readGithubApp(client: CloudClient | null, check?: string[]): Promise<CloudGithub | null> {
  if (!client?.role) return null;
  const view = (await client.request({ type: 'status', ...(check ? { githubCheck: check } : {}) }, ['status'], 30_000)).github as GithubView | undefined;
  return { supported: view !== undefined, apps: view?.apps ?? [], missing: view?.missing ?? [], ...(view?.checked ? { checked: view.checked } : {}) };
}

/** The owner Mac hands the host a manifest `code` (the host converts it), or has it forget an owner's app. */
export async function changeGithubApp(client: CloudClient | null, change: { code: string } | { remove: string }): Promise<{ ok: boolean; message: string; app?: CloudGithubApp }> {
  if (!client?.role) return { ok: false, message: 'Your cloud host is not connected.' };
  const item = enqueue(client, 'github-app', change);
  try {
    // Converting the code is a call to GitHub from the host.
    const done = await sendOp(client, item, 30_000);
    if (done.view === 'applied') return { ok: true, message: 'code' in change ? 'GitHub App created.' : 'Your cloud host forgot the GitHub App.', ...(done.outcome?.app ? { app: done.outcome.app as CloudGithubApp } : {}) };
    return { ok: false, message: `Your cloud host refused (${String(done.outcome?.reason ?? done.note ?? done.view)}).` };
  } catch (err) {
    if (err instanceof QueuedError) return { ok: false, message: 'Not delivered yet; it is sent when your cloud host is back.' };
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}
