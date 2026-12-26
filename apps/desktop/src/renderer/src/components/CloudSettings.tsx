import { useEffect, useState } from 'react';
import type { CloudStackView, MacCloudStatus } from '@sideboard-ai/core';
import { useCloudStatus } from '../lib/cloud-status';
import { CloudMcpPolicy } from './CloudMcpPolicy';
import { CloudAssistants } from './CloudAssistants';
import { CloudMirror } from './CloudMirror';
import { CloudGithubApp } from './CloudGithubApp';
import { CloudSignIns } from './CloudSignIns';

/** The "Try the cloud preview" guide: prerequisites, commands, Lock and destroy, limits. */
export const CLOUD_PREVIEW_DOCS = 'https://github.com/mattlevine/sideboard/blob/main/docs/cloud-preview.md';

function DocsLink({ children }: { children: string }) {
  return (
    <button type="button" className="settings-link" onClick={() => void window.sideboard.openExternal(CLOUD_PREVIEW_DOCS)}>
      {children}
    </button>
  );
}

/** The line every Settings → Cloud view carries: where it runs, and the way to the security limits. */
function PreviewLimits() {
  return (
    <p className="settings-hint">
      Preview. Runs in your own Fly account; see <DocsLink>the docs</DocsLink> for the security limits.
    </p>
  );
}

/** A Mac with no cloud host: what it is, and how to set one up with what ships today. */
function CloudSetup() {
  return (
    <div className="settings-body">
      <div className="settings-section settings-section-card">
        <div className="settings-section-title">My cloud</div>
        <p className="settings-hint">
          Run agents on your own cloud host, so they keep working while your Mac is closed. It is early, and Fly bills you: the host alone is about $12–16 a
          month.
        </p>
        <PreviewLimits />
        <p className="settings-hint cloud-setup-lead">No cloud host yet. Today you set one up from a terminal. You need:</p>
        <ul className="settings-hint cloud-setup-list">
          <li>A Fly account with Sprites, logged in with <code>fly auth login</code></li>
          <li>Sideboard signed in under Settings → Remote</li>
          <li>
            A Claude subscription, for <code>claude setup-token</code>. Codex needs an <code>OPENAI_API_KEY</code> in Settings → Environment
          </li>
          <li>Docker, and a Sideboard checkout at this app’s version to build the cloud bundles and run the CLI</li>
        </ul>
        <p className="settings-hint cloud-setup-lead">Then:</p>
        <ol className="settings-hint cloud-setup-list">
          <li>Build the two bundles (the full steps have the commands)</li>
          <li>
            <code>sideboard cloud init --name &lt;name&gt; --org &lt;fly-org&gt; --sprites-org &lt;sprites-org&gt;</code>
          </li>
          <li>
            <code>sideboard cloud deploy --workspaces</code>
          </li>
          <li>
            Approve it in Needs you; for Codex, check <code>OPENAI_API_KEY</code> on the approval sheet, as every key starts unchecked. Then paste your{' '}
            <code>claude setup-token</code> under Claude, which appears here. New workspace then offers Cloud under ···.
          </li>
        </ol>
        <p className="settings-hint">
          <DocsLink>Full steps</DocsLink>
        </p>
      </div>
    </div>
  );
}

type CloudClientRow = { owner: boolean; removed: boolean };

/** Whether a phone is on the cloud host, and how to add one (§25.7, C8). Every client but this Mac is a phone today. */
export function cloudPhoneText(clients: CloudClientRow[]): string {
  return clients.some((c) => !c.owner && !c.removed)
    ? 'Your phone is added: it can list your cloud workspaces while this Mac is off. Remove it under Settings → Remote.'
    : 'Add your phone now, while this Mac is on. Pair it under Settings → Remote, open this Mac on the phone, then tap Add this phone. It can then list your cloud workspaces with this Mac off.';
}

/** The last step of setup: the offer to add a phone, once the host is approved. */
function CloudPhone({ changed }: { changed: unknown }) {
  const [clients, setClients] = useState<CloudClientRow[] | null>(null);
  useEffect(() => {
    void window.sideboard.listCloudClients?.().then(setClients);
  }, [changed]);
  if (!clients) return null;
  return (
    <div className="settings-section settings-section-card">
      <div className="settings-section-title">Your phone</div>
      <p className="settings-hint">{cloudPhoneText(clients)}</p>
    </div>
  );
}

/**
 * Settings → Cloud, read-only (docs/system/self-hosted-cloud.md §9.4, S1c).
 * With no cloud host it says how to set one up. Changes go
 * through `sideboard cloud` in a terminal; Lock my cloud is in Settings → Remote.
 * Below it, the Claude sign-in (CloudSignIns, SL2), the person's GitHub App (CloudGithubApp, S4), what is copied to the cloud (CloudMirror, F12), the cloud MCP servers' policy (CloudMcpPolicy, S3), which is editable, and
 * Assistants (CloudAssistants, S3b).
 */
/**
 * Health says only what is true now: an approval is asked for only while one is pending
 * (after `init` alone, nothing is deployed yet), and a key mismatch is never "waiting".
 */
export function cloudHealth(stack: Pick<CloudStackView, 'approved' | 'code'>, status: Pick<MacCloudStatus, 'online' | 'hold' | 'view'> | null): string {
  if (stack.approved) return status?.online ? (status.hold ? 'Online, waiting for one of your devices' : 'Online') : 'Offline';
  if (status?.view.kind === 'approve') return 'Waiting for your approval in Needs you';
  if (status?.view.kind === 'mismatch') return 'The key did not match. Do not approve; run sideboard cloud status';
  if (!stack.code) return 'Not deployed. Run sideboard cloud deploy --workspaces in a terminal';
  return 'Deployed; waiting for your cloud host to reach the relay';
}

export function CloudSettings() {
  const [stack, setStack] = useState<CloudStackView | null | undefined>(undefined);
  const status = useCloudStatus();
  useEffect(() => {
    void window.sideboard.getCloudStack?.().then(setStack);
  }, [status]);
  if (stack === undefined) return null;
  if (stack === null) return <CloudSetup />;
  const health = cloudHealth(stack, status);
  const rows: [string, string][] = [
    ['Health', health],
    ['Stack', `${stack.name} · ${stack.org} · ${stack.region}`],
    ['Release', stack.release],
    ['Image', stack.image ?? 'Not deployed'],
    ['Pairing code', stack.code ?? '—'],
    ['Secrets in the cloud', String(stack.secretsInCloud)],
    ['Workspaces', stack.provider === 'sprites' ? 'Fly Sprites' : 'Fly Machines'],
    [
      'Limits',
      stack.sprites
        ? `${stack.limits.maxRunning} running · $${stack.sprites.maxMonthlyCents / 100} a month · $${stack.sprites.spendLimitCents / 100} per workspace, set by this Mac`
        : `${stack.limits.maxRunning} running · ${stack.limits.maxMachines} machines · ${stack.limits.maxMachineHours} machine-hours a month`,
    ],
  ];
  // A scrolling body like every other pane: with Assistants (S3b) the cards outgrow the window.
  return (
    <div className="settings-body">
      <div className="settings-section settings-section-card">
        <div className="settings-section-title">My cloud</div>
        <p className="settings-hint">Your own cloud host on Fly. Change it with sideboard cloud in a terminal.</p>
        <PreviewLimits />
        <div className="settings-mac-list">
          {rows.map(([label, value]) => (
            <div key={label} className="settings-mac-row">
              <span>{label}</span>
              <span className="settings-hint">{value}</span>
            </div>
          ))}
        </div>
      </div>
      {stack.approved ? <CloudPhone changed={status} /> : null}
      {stack.approved ? <CloudSignIns /> : null}
      {stack.approved ? <CloudGithubApp /> : null}
      {stack.approved ? <CloudMirror /> : null}
      {stack.approved ? <CloudMcpPolicy /> : null}
      {stack.approved ? <CloudAssistants /> : null}
    </div>
  );
}
