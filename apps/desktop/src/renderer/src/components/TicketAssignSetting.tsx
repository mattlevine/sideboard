import type { PublicAppSettings, ScheduledTask } from '@sideboard-ai/core';
import { SiteLink } from './SiteLink';

export function TicketAssignSetting(props: {
  on: boolean;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  setError: (message: string | null) => void;
  applySettings: (settings: PublicAppSettings) => void;
}) {
  async function toggle() {
    const next = !props.on;
    props.setBusy(true);
    props.setError(null);
    try {
      const saved = await window.sideboard.updateAdvancedSettings({
        ticketAssignOpensWorkspace: next,
      });
      props.applySettings(saved);
      const rows = (await window.sideboard.listSchedules()) as ScheduledTask[];
      const mine = rows.filter((row) => row.when.kind === 'ticket-assigned');
      if (next) {
        if (mine.length === 0) {
          await window.sideboard.createSchedule({
            name: 'Ticket assigned',
            prompt: '',
            when: { kind: 'ticket-assigned' },
            planMode: false,
            enabled: true,
            archiveChat: false,
          });
        } else {
          for (const row of mine) {
            if (!row.enabled) await window.sideboard.updateSchedule(row.id, { enabled: true });
          }
        }
      } else {
        for (const row of mine) {
          if (row.enabled) await window.sideboard.updateSchedule(row.id, { enabled: false });
        }
      }
    } catch (err) {
      props.setError(err instanceof Error ? err.message : String(err));
    } finally {
      props.setBusy(false);
    }
  }

  return (
    <div className="settings-section">
      <div className="settings-toggle-row">
        <div>
          <div className="settings-section-title">
            When a ticket is assigned to me, open a workspace
          </div>
          <p className="settings-hint">
            A newly assigned Linear or GitHub issue opens a workspace and starts a turn, “Resolve this issue.” It does
            not merge. Sideboard must be running. <SiteLink page="assignedTickets">What counts as new</SiteLink>
          </p>
        </div>
        <button
          type="button"
          className={`settings-switch${props.on ? ' on' : ''}`}
          role="switch"
          aria-checked={props.on}
          aria-label="When a ticket is assigned to me, open a workspace"
          disabled={props.busy}
          onClick={() => void toggle()}
        >
          <span className="settings-switch-knob" />
        </button>
      </div>
    </div>
  );
}
