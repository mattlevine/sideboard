import { useEffect, useState } from 'react';
import type { CommandReport } from '@sideboard-ai/core';
import { formatNext } from '../lib/automation-format';
import { errorText } from '../lib/ipc-error';

/** The output of runs that were not quiet, kept longer than the run history. */
export function CommandReports({ id, lastRunAt }: { id: string; lastRunAt: string | null }) {
  const [open, setOpen] = useState(false);
  const [reports, setReports] = useState<CommandReport[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let live = true;
    window.sideboard
      .listCommandReports(id)
      .then((next) => {
        if (live) setReports(next);
      })
      .catch((err: unknown) => {
        if (live) setError(errorText(err));
      });
    return () => {
      live = false;
    };
  }, [open, id, lastRunAt]);

  return (
    <div className="automation-reports">
      <button type="button" className="automation-run-open" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? 'Hide kept output' : 'Kept output'}
      </button>
      {open && error && <div className="settings-error">{error}</div>}
      {open && reports?.length === 0 && <div className="settings-hint">Every run so far was quiet.</div>}
      {open &&
        reports?.map((report) => (
          <div key={report.id}>
            <div className="settings-hint">
              {formatNext(report.at)} · {report.sentTo ? 'sent to the chat' : report.reason}
            </div>
            <pre className="automation-report-text">{report.text}</pre>
          </div>
        ))}
    </div>
  );
}
