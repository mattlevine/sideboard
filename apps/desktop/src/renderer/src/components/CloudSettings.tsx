import { useEffect, useState } from 'react';
import type { CloudStackView, MacCloudStatus } from '@sideboard-ai/core';
import { useCloudStatus } from '../lib/cloud-status';
import { CloudMcpPolicy } from './CloudMcpPolicy';
import { CLOUD_PREVIEW_DOCS } from './CloudPreviewSetting';
import { CloudAssistants } from './CloudAssistants';
import { CloudGithubApp } from './CloudGithubApp';

/**
 * Settings → Cloud, read-only (docs/system/self-hosted-cloud.md §9.4, S1c).
 * Shown only while Settings → Advanced → Cloud workspaces (preview) is on. Changes go
 * through `sideboard cloud` in a terminal; Lock my cloud is in Settings → Remote.
 * Below it, the person's GitHub App (CloudGithubApp, S4), the cloud MCP servers' policy (CloudMcpPolicy, S3), which is editable, and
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
  if (stack === null) {
    return (
      <div className="settings-body">
        <div className="settings-section settings-section-card">
          <div className="settings-section-title">My cloud</div>
          <p className="settings-hint">
            No cloud host yet. In a terminal, run <code>sideboard cloud init</code>, then <code>sideboard cloud deploy --workspaces</code>, and approve it in
            Needs you.{' '}
            <button type="button" className="settings-link" onClick={() => void window.sideboard.openExternal(CLOUD_PREVIEW_DOCS)}>
              Try the cloud preview
            </button>{' '}
            has the steps.
          </p>
        </div>
      </div>
    );
  }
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
        <div className="settings-mac-list">
          {rows.map(([label, value]) => (
            <div key={label} className="settings-mac-row">
              <span>{label}</span>
              <span className="settings-hint">{value}</span>
            </div>
          ))}
        </div>
      </div>
      {stack.approved ? <CloudGithubApp /> : null}
      {stack.approved ? <CloudMcpPolicy /> : null}
      {stack.approved ? <CloudAssistants /> : null}
    </div>
  );
}
