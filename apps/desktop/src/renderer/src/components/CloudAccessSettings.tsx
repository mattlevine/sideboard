import { useCallback, useEffect, useState } from 'react';
import { useCloudStatus } from '../lib/cloud-status';

type Client = { publicKey: string; label: string; owner: boolean; removed: boolean };
export type Secret = { id: string; key: string; project: string; version: number; revoke: 'revoked-on-host' | 'recorded-on-relay' | 'not-recorded' | null; cloudOnly: boolean };

const REVOKE_TEXT: Record<NonNullable<Secret['revoke']>, string> = {
  'revoked-on-host': 'Revoked on your cloud host',
  'recorded-on-relay': 'Recorded on the relay, waiting for your cloud host',
  'not-recorded': 'Not recorded yet, retrying',
};

/**
 * One pushed item's row: its status line, and whether "Mark cloud-only"
 * applies. Only a Settings → Environment key can be marked (§2.5): an MCP
 * server's credentials stay on the cloud host and never reach a workspace (S3).
 */
export function secretRowView(s: Secret): { hint: string; markable: boolean } {
  const mcp = s.id.startsWith('mcp:');
  if (s.revoke) return { hint: ` · ${REVOKE_TEXT[s.revoke]}`, markable: false };
  if (mcp) return { hint: ` · MCP server in your cloud (v${s.version})`, markable: false };
  // §28: held on the cloud host, and never marked: a workspace is not given it.
  if (s.id.startsWith('connector:')) return { hint: ` · connection in your cloud (v${s.version})`, markable: false };
  if (s.cloudOnly) return { hint: ` · in your cloud (v${s.version})`, markable: false };
  return { hint: ' · shared with this Mac: cloud workspaces do not get it', markable: true };
}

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
  /** After a revoke: the workspaces stopped for not answering it. */
  const [notes, setNotes] = useState<Record<string, string>>({});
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
    run(s.id, () =>
      window.sideboard.revokeCloudSecret(s.id, s.version).then((state) => {
        if (state !== 'revoked-on-host') return;
        void window.sideboard.getCloudRevokeNote?.(s.id, s.version).then((note) => note && setNotes((n) => ({ ...n, [s.id]: note })));
      }),
    );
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
                {secretRowView(s).hint}
                {notes[s.id] ? `. ${notes[s.id]}` : ''}
              </span>
            </span>
            {secretRowView(s).markable ? (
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
