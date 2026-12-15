import { useCallback, useEffect, useState } from 'react';
import { useCloudStatus } from '../lib/cloud-status';

type Client = { publicKey: string; label: string; owner: boolean; removed: boolean };
type Secret = { id: string; key: string; project: string; version: number; revoke: 'revoked-on-host' | 'recorded-on-relay' | 'not-recorded' | null; cloudOnly: boolean };

const REVOKE_TEXT: Record<NonNullable<Secret['revoke']>, string> = {
  'revoked-on-host': 'Revoked on your cloud host',
  'recorded-on-relay': 'Recorded on the relay, waiting for your cloud host',
  'not-recorded': 'Not recorded yet, retrying',
};

/**
 * Who can reach your cloud host, and what it holds (docs/system/self-hosted-cloud.md
 * §2.7, §6.3). Remove signs a removal for a lost phone; its live session is cut
 * at once. Revoke records the revocation; the state shown is one of three,
 * never merged. Shown only on the Mac that owns the cloud host.
 */
export function CloudAccessSettings() {
  const status = useCloudStatus();
  const [clients, setClients] = useState<Client[]>([]);
  const [secrets, setSecrets] = useState<Secret[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const refresh = useCallback(() => {
    void window.sideboard.listCloudClients?.().then(setClients);
    void window.sideboard.listCloudSecrets?.().then(setSecrets);
  }, []);
  useEffect(refresh, [refresh, status]);
  if (!status || status.view.kind !== 'none' || (clients.length === 0 && secrets.length === 0)) return null;

  const run = (key: string, action: () => Promise<unknown>) => {
    setBusy(key);
    void action().finally(() => {
      setBusy(null);
      refresh();
    });
  };
  const remove = (c: Client) => {
    if (!window.confirm(`Remove ${c.label} from your cloud host? It loses access at once. Pair it again to bring it back.`)) return;
    run(c.publicKey, () => window.sideboard.removeCloudClient(c.publicKey));
  };
  const markCloudOnly = (s: Secret) => {
    if (!window.confirm(`Is ${s.key} a separate key used only in the cloud? While cloud workspaces are in preview, only such keys reach a workspace. Say yes only if this Mac does not use the same key.`)) return;
    run(s.id, () => window.sideboard.confirmCloudOnly([s.id]));
  };
  const revoke = (s: Secret) => {
    if (!window.confirm(`Revoke ${s.key} on your cloud host? Revoke it at the vendor too.`)) return;
    run(s.id, () => window.sideboard.revokeCloudSecret(s.id, s.version));
  };
  return (
    <>
      <div className="settings-mac-list">
        {clients.map((c) => (
          <div key={c.publicKey} className="settings-mac-row">
            <span>
              {c.label}
              <span className="settings-hint">{c.owner ? ' · This Mac' : c.removed ? ' · Removed' : ''}</span>
            </span>
            {!c.owner && !c.removed ? (
              <button type="button" disabled={busy !== null} onClick={() => remove(c)}>
                {busy === c.publicKey ? 'Removing…' : 'Remove'}
              </button>
            ) : null}
          </div>
        ))}
      </div>
      <div className="settings-mac-list">
        {secrets.map((s) => (
          <div key={s.id} className="settings-mac-row">
            <span>
              {s.key}
              <span className="settings-hint">
                {s.revoke ? ` · ${REVOKE_TEXT[s.revoke]}` : s.cloudOnly ? ` · in your cloud (v${s.version})` : ' · shared with this Mac: cloud workspaces do not get it'}
              </span>
            </span>
            {s.revoke === null && !s.cloudOnly ? (
              <button type="button" disabled={busy !== null} onClick={() => markCloudOnly(s)}>
                Mark cloud-only
              </button>
            ) : null}
            {s.revoke === null ? (
              <button type="button" disabled={busy !== null} onClick={() => revoke(s)}>
                {busy === s.id ? 'Working…' : 'Revoke'}
              </button>
            ) : null}
          </div>
        ))}
      </div>
    </>
  );
}
