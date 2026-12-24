import type { GithubAppView } from '../github/app.js';
import type { CloudClient } from './cloud-client.js';
import { enqueue, sendOp, QueuedError } from './client-outbox.js';

/** The person's GitHub App as the cloud host holds it (docs/system/self-hosted-cloud.md §2.5, S4): no key, ever. */
export type CloudGithubApp = GithubAppView;

/** Null without a session; `supported: false` from a host deployed before S4. */
export async function readGithubApp(client: CloudClient | null): Promise<{ supported: boolean; app: CloudGithubApp | null } | null> {
  if (!client?.role) return null;
  const status = await client.request({ type: 'status' }, ['status']);
  return { supported: status.github !== undefined, app: (status.github as CloudGithubApp | null | undefined) ?? null };
}

/** The owner Mac hands the host a manifest `code` (the host converts it), or has it forget the app. */
export async function changeGithubApp(client: CloudClient | null, change: { code: string } | { remove: true }): Promise<{ ok: boolean; message: string; app?: CloudGithubApp }> {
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
