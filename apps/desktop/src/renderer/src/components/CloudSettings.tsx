import { useEffect, useState } from 'react';
import type { CloudStackView } from '@sideboard-ai/core';
import { useCloudStatus } from '../lib/cloud-status';
import { CloudMcpPolicy } from './CloudMcpPolicy';

/**
 * Settings → Cloud, read-only (docs/system/self-hosted-cloud.md §9.4, S1c).
 * Shown only behind the hidden Cloud workspaces (preview) switch. Changes go
 * through `sideboard cloud` in a terminal; Lock my cloud is in Settings → Remote.
 * Below it, the cloud MCP servers' policy (CloudMcpPolicy, S3), which is editable.
 */
export function CloudSettings() {
  const [stack, setStack] = useState<CloudStackView | null | undefined>(undefined);
  const status = useCloudStatus();
  useEffect(() => {
    void window.sideboard.getCloudStack?.().then(setStack);
  }, [status]);
  if (stack === undefined) return null;
  if (stack === null) {
    return (
      <div className="settings-section settings-section-card">
        <div className="settings-section-title">My cloud</div>
        <p className="settings-hint">No cloud host yet. Run sideboard cloud init, then sideboard cloud deploy, in a terminal.</p>
      </div>
    );
  }
  const health = !stack.approved
    ? 'Waiting for approval on this Mac'
    : status?.online
      ? status.hold
        ? 'Online, waiting for one of your devices'
        : 'Online'
      : 'Offline';
  const rows: [string, string][] = [
    ['Health', health],
    ['Stack', `${stack.name} · ${stack.org} · ${stack.region}`],
    ['Release', stack.release],
    ['Image', stack.image ?? 'Not deployed'],
    ['Pairing code', stack.code ?? '—'],
    ['Secrets in the cloud', String(stack.secretsInCloud)],
    ['Limits', `${stack.limits.maxRunning} running · ${stack.limits.maxMachines} machines · ${stack.limits.maxMachineHours} machine-hours a month`],
  ];
  return (
    <>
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
      {stack.approved ? <CloudMcpPolicy /> : null}
    </>
  );
}
