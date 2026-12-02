import { useEffect, useState } from 'react';

type ListenerRow = Awaited<ReturnType<typeof window.sideboard.listRepoListeners>>[number];

function expireLabel(expiresAt: string | null, nowMs: number): string | null {
  if (!expiresAt) return null;
  const ms = Date.parse(expiresAt);
  if (!Number.isFinite(ms)) return null;
  if (nowMs >= ms) return 'Expired';
  try {
    return `until ${new Date(ms).toLocaleString()}`;
  } catch {
    return `until ${expiresAt}`;
  }
}

function spendLabel(spendLimitUsd: number | null | undefined, spentUsd: number | undefined): string | null {
  if (spendLimitUsd == null || !(spendLimitUsd > 0)) return null;
  const spent = typeof spentUsd === 'number' && Number.isFinite(spentUsd) && spentUsd > 0 ? spentUsd : 0;
  if (spent >= spendLimitUsd) return 'Spent out';
  return `Cap $${spendLimitUsd.toFixed(2)} · Spent $${spent.toFixed(2)}`;
}

/** `3600000` → `Batch 1h`; buffered count only while lines are waiting. */
function batchLabel(batchWindowMs: number | null | undefined, bufferedCount: number | undefined): string | null {
  if (batchWindowMs == null || !(batchWindowMs > 0)) return null;
  const units: Array<[string, number]> = [
    ['d', 86_400_000],
    ['h', 3_600_000],
    ['m', 60_000],
    ['s', 1_000],
  ];
  const unit = units.find(([, size]) => batchWindowMs >= size && batchWindowMs % size === 0);
  const window = unit ? `${batchWindowMs / unit[1]}${unit[0]}` : `${Math.round(batchWindowMs / 1_000)}s`;
  const buffered = typeof bufferedCount === 'number' && bufferedCount > 0 ? bufferedCount : 0;
  return buffered > 0 ? `Batch ${window} · ${buffered} buffered` : `Batch ${window}`;
}

/**
 * Person enables each discovered `.sideboard/listeners/<id>/run`. Agents write
 * the script and optional `expire` / `filter` / `spend` / `batch`; they cannot flip these switches.
 */
export function RepoListenersSetting(props: {
  busy: boolean;
  setBusy: (busy: boolean) => void;
  setError: (message: string | null) => void;
}) {
  const [rows, setRows] = useState<ListenerRow[]>([]);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    void window.sideboard
      .listRepoListeners()
      .then(setRows)
      .catch((err: unknown) => {
        props.setError(err instanceof Error ? err.message : String(err));
      });
    // Mount-only load; toggles refresh via setRepoListenerEnabled.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Settings open
  }, []);

  // Tick so "until …" flips to "Expired" and the buffered count stays current.
  useEffect(() => {
    const id = setInterval(() => {
      setNowMs(Date.now());
      void window.sideboard
        .listRepoListeners()
        .then(setRows)
        .catch(() => {
          // Keep the last rows; the mount load already surfaced errors.
        });
    }, 15_000);
    return () => clearInterval(id);
  }, []);

  async function toggle(row: ListenerRow) {
    props.setBusy(true);
    props.setError(null);
    try {
      const next = await window.sideboard.setRepoListenerEnabled(
        row.repoPath,
        row.id,
        !row.enabled,
      );
      setRows(next);
    } catch (err) {
      props.setError(err instanceof Error ? err.message : String(err));
    } finally {
      props.setBusy(false);
    }
  }

  return (
    <div className="settings-section">
      <div className="settings-section-title">Repo listeners</div>
      <p className="settings-hint">
        Scripts under <code>.sideboard/listeners/&lt;id&gt;/run</code> in a registered
        project. Each stdout line queues an information-only wake on the orchestrator.
        An optional <code>expire</code> file (ISO until) bounds the window — past that
        instant the host stops the script. An optional <code>filter</code> script receives
        each line on stdin; exit 0 keeps, non-zero drops. An optional <code>spend</code> file
        sets a USD cap on wakes the listener starts (missing file = unlimited). An optional{' '}
        <code>batch</code> file (<code>15m</code>, <code>1h</code>) gathers kept lines into one
        wake per window. Only you can
        turn a listener on — agents write the script, they do not enable it. Sideboard must
        be running.
      </p>
      {rows.length === 0 ? (
        <p className="settings-hint">No listeners discovered in registered projects.</p>
      ) : (
        rows.map((row) => {
          const bound = expireLabel(row.expiresAt ?? null, nowMs);
          const hasFilter = Boolean(row.filterPath);
          const spend = spendLabel(row.spendLimitUsd ?? null, row.spentUsd);
          const batch = batchLabel(row.batchWindowMs ?? null, row.bufferedCount);
          return (
            <div className="settings-toggle-row" key={`${row.repoPath}#${row.id}`}>
              {/* minWidth 0 lets a long script path wrap instead of pushing the switch off the row. */}
              <div style={{ minWidth: 0 }}>
                <div className="settings-section-title">
                  {row.workspaceName} / {row.id}
                </div>
                <p className="settings-hint">
                  <code style={{ overflowWrap: 'anywhere' }}>{row.scriptPath}</code>
                  {bound ? (
                    <>
                      {' · '}
                      <span>{bound}</span>
                    </>
                  ) : null}
                  {hasFilter ? (
                    <>
                      {' · '}
                      <span>Filter</span>
                    </>
                  ) : null}
                  {spend ? (
                    <>
                      {' · '}
                      <span>{spend}</span>
                    </>
                  ) : null}
                  {batch ? (
                    <>
                      {' · '}
                      <span>{batch}</span>
                    </>
                  ) : null}
                </p>
              </div>
              <button
                type="button"
                className={`settings-switch${row.enabled ? ' on' : ''}`}
                role="switch"
                aria-checked={row.enabled}
                aria-label={`Enable listener ${row.workspaceName} ${row.id}`}
                disabled={props.busy}
                onClick={() => void toggle(row)}
              >
                <span className="settings-switch-knob" />
              </button>
            </div>
          );
        })
      )}
    </div>
  );
}
