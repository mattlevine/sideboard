import type { ScheduleThisRequest } from './SchedulesSettings';
import { SchedulesSettings } from './SchedulesSettings';
import { SidebarToggle } from './SidebarToggle';
import { SITE_DOCS } from './SiteLink';

export function AutomationsView({
  leftSidebarOpen,
  onToggleLeftSidebar,
  scheduleRequest,
  onScheduleRequestConsumed,
  onOpenThread,
}: {
  leftSidebarOpen: boolean;
  onToggleLeftSidebar: () => void;
  scheduleRequest?: ScheduleThisRequest | null;
  onScheduleRequestConsumed?: () => void;
  onOpenThread?: (threadId: string) => Promise<void> | void;
}) {
  return (
    <section className="panel board automations-panel">
      {!leftSidebarOpen && (
        <div className="board-chrome">
          <SidebarToggle side="left" open={false} onClick={onToggleLeftSidebar} />
          <div className="board-chrome-spacer" />
        </div>
      )}
      <div className="panel-header">
        <div className="automations-heading">
          <h2>Automations</h2>
          <button
            type="button"
            className="automations-help"
            aria-label="About automations"
            aria-describedby="automations-help-tip"
            onClick={() => void window.sideboard.openExternal(SITE_DOCS.automations)}
          >
            ?
            <span id="automations-help-tip" className="automations-help-tip" role="tooltip">
              Send a prompt or run a command on a schedule. Sideboard must be running, and turning one on keeps this
              Mac awake. Click to read more.
            </span>
          </button>
        </div>
      </div>
      <SchedulesSettings
        scheduleRequest={scheduleRequest}
        onScheduleRequestConsumed={onScheduleRequestConsumed}
        onOpenThread={onOpenThread}
      />
    </section>
  );
}
