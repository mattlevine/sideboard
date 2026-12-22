import { useCallback, useEffect, useState } from 'react';
import type { CliUpdateId, CliVersionRow, CliVersionsSnapshot } from '@sideboard-ai/core';
import { SettingsSwitchRow } from './SettingsSwitchRow';

/** Installed vs latest agent CLIs. Main caches the npm lookup; this never fetches per render. */
export function useAgentCliVersions(): {
  snapshot: CliVersionsSnapshot | null;
  reload: (opts?: { refresh?: boolean; fresh?: boolean }) => Promise<void>;
} {
  const [snapshot, setSnapshot] = useState<CliVersionsSnapshot | null>(null);
  const reload = useCallback(async (opts?: { refresh?: boolean; fresh?: boolean }) => {
    try {
      const next = await window.sideboard.getAgentCliVersions?.(opts);
      if (next) setSnapshot(next);
    } catch {
      // Versions are a hint; Settings still works without them.
    }
  }, []);
  useEffect(() => {
    void reload();
    const off: unknown = window.sideboard.onAgentCliVersions?.(setSnapshot);
    return typeof off === 'function' ? (off as () => void) : undefined;
  }, [reload]);
  return { snapshot, reload };
}

export function cliRow(snapshot: CliVersionsSnapshot | null, id: string): CliVersionRow | undefined {
  return snapshot?.rows.find((r) => r.id === id);
}

/** `2.1.322 · 2.1.355 available`, `2.1.355 · latest`, or null when the CLI is missing. */
export function cliVersionLine(row: CliVersionRow | undefined): string | null {
  if (!row?.present) return null;
  if (!row.installed) return 'Version unknown';
  if (row.outdated) return `${row.installed} · ${row.latest} available`;
  if (row.latest) return `${row.installed} · latest`;
  return row.lookupError ? `${row.installed} · couldn’t check for updates` : row.installed;
}

function autoUpdateHint(snapshot: CliVersionsSnapshot | null): string {
  const claude = snapshot?.claude;
  switch (claude?.block) {
    case 'claude-setting':
    case 'env':
      return 'Claude Code’s own auto-update is off, so you get an Update notice instead.';
    case 'isolated-store':
      return 'This build uses its own store, so it leaves updates to Sideboard.app. You get an Update notice instead.';
    case 'not-native':
      return 'Only the native install (claude.ai/install.sh) updates itself. Others get an Update notice.';
    case 'failed':
      return `The last update failed (${claude.last?.message ?? 'unknown error'}). You get an Update notice instead.`;
    default:
      return claude?.last?.ok && claude.last.to
        ? `Updated to ${claude.last.to} on ${new Date(claude.last.at).toLocaleDateString()}. Never during a Claude turn.`
        : 'Checks every few hours and updates when no Claude turn is running.';
  }
}

/** Settings → Agents → Claude Code: the idle updater switch. */
export function ClaudeAutoUpdateSetting(props: {
  snapshot: CliVersionsSnapshot | null;
  on: boolean;
  disabled: boolean;
  onToggle: () => void;
}) {
  return (
    <SettingsSwitchRow
      title="Keep Claude Code up to date"
      hint={props.on ? autoUpdateHint(props.snapshot) : 'You get an Update notice when a new version is out.'}
      on={props.on}
      disabled={props.disabled}
      onToggle={props.onToggle}
    />
  );
}

const DISMISSED_KEY = 'sideboard.dismissedCliUpdates';

function noticeSignature(rows: CliVersionRow[]): string {
  return rows.map((r) => `${r.id}@${r.latest}`).join(',');
}

function noticeText(rows: CliVersionRow[]): string {
  if (rows.length === 1) return `${rows[0]!.label} ${rows[0]!.latest} is out`;
  return `${rows.length} agent updates`;
}

function noticeTitle(rows: CliVersionRow[]): string {
  return rows.map((r) => `${r.label} ${r.installed} → ${r.latest}`).join('\n');
}

/** One dismissible line when an agent CLI is behind. A newer version brings it back. */
export function AgentCliUpdateNotice(props: { onOpenSettings: () => void }) {
  const { snapshot } = useAgentCliVersions();
  const [dismissed, setDismissed] = useState(() => {
    try {
      return localStorage.getItem(DISMISSED_KEY) ?? '';
    } catch {
      return '';
    }
  });
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const ids = new Set<CliUpdateId>(snapshot?.notice ?? []);
  const rows = (snapshot?.rows ?? []).filter((r) => ids.has(r.id));
  const signature = noticeSignature(rows);
  if ((!rows.length || signature === dismissed) && !failed) return null;

  const dismiss = () => {
    try {
      localStorage.setItem(DISMISSED_KEY, signature);
    } catch {
      /* ignore */
    }
    setDismissed(signature);
    setFailed(null);
  };
  const update = async () => {
    setBusy(true);
    setFailed(null);
    try {
      const out = await window.sideboard.updateAgentClis(rows.map((r) => r.id));
      if (out.failed.length) {
        const names = out.failed.map((f) => cliRow(out.snapshot, f.id)?.label ?? f.id).join(', ');
        setFailed(`Couldn’t update ${names}.`);
      }
    } catch (err) {
      setFailed(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="cli-update-notice" role="status">
      <span className="cli-update-notice-text" title={failed ?? noticeTitle(rows)}>
        {failed ?? noticeText(rows)}
      </span>
      {failed ? (
        <button type="button" className="cli-update-notice-action" onClick={props.onOpenSettings}>
          Settings
        </button>
      ) : (
        <button type="button" className="cli-update-notice-action" disabled={busy} onClick={() => void update()}>
          {busy ? 'Updating…' : 'Update'}
        </button>
      )}
      <button
        type="button"
        className="update-banner-dismiss"
        title="Dismiss"
        aria-label="Dismiss agent update notice"
        disabled={busy}
        onClick={dismiss}
      >
        ×
      </button>
    </div>
  );
}
