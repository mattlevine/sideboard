import type { CloudAlert, CloudAlertAct, CloudAlertList, CloudAlertRow } from '../../packages/core/src/cloud/automation/alert-wire';
import type { ResponderActionRecord } from '../../packages/core/src/cloud/automation/responder-types';
import { actOnCloudAlert, alertsAvailable, getCloudAlert, listCloudAlerts } from '../../packages/core/src/cloud/client/alerts-client';
import type { CloudClient } from '../../packages/core/src/cloud/client/cloud-client';
import type { PhoneAlertAction, PhoneCloudAlert } from './phone-cloud-alerts';

/**
 * The cloud host's automation alerts as Needs you cards: the words come over
 * the sealed session, and are shown as plain text. Dismiss hides this raise on
 * every phone, Pause stops the automation's cloud runs, and Approve and Undo
 * are signed with this phone's key. No React Native here, so core's tests run it.
 */

/** Cards shown, newest first; the host keeps the rest. */
const SHOWN = 20;
const TEXT_CHARS = 4000;

const cut = (text: string, max = TEXT_CHARS): string => (text.length > max ? `${text.slice(0, max)}\n… cut here; the rest is in Needs you on your Mac.` : text);

const STATE: Record<ResponderActionRecord['state'], string> = {
  done: 'Done',
  asking: 'Waiting for you',
  refused: 'Refused',
  failed: 'Failed',
  undone: 'Undone',
};

function words(alert: CloudAlert): string {
  if (!alert.report) return cut(alert.text);
  const { summary, recommendations } = alert.report;
  const report = [summary, ...recommendations.map((r) => `• ${r}`)].join('\n');
  // The host's own words: no model wrote them.
  if (alert.report.noResponse) return `${cut(report, 1500)}\n\nOutput:\n${cut(alert.text)}`;
  return `A model’s report, which may repeat an outsider’s words:\n${cut(report, 1500)}\n\nOutput:\n${cut(alert.text)}`;
}

/** What a card shows of a row: when this changes, its words are fetched again. */
const stamp = (row: CloudAlertRow): string => `${row.raised}:${row.hasReport}:${row.kind === 'alert' ? '' : row.at}`;

export class PhoneAutomationAlerts {
  private list: CloudAlertList | null = null;
  private readonly held = new Map<string, { stamp: string; alert: CloudAlert }>();
  private fetching: Promise<boolean> | null = null;

  /**
   * Look at the host again. False when it raises no alerts. A host that cannot
   * say leaves the cards as they were.
   */
  fetch(client: CloudClient | null): Promise<boolean> {
    if (!alertsAvailable(client)) return Promise.resolve(false);
    this.fetching ??= this.read(client)
      .catch(() => undefined)
      .then(() => true)
      .finally(() => (this.fetching = null));
    return this.fetching;
  }

  private async read(client: CloudClient): Promise<void> {
    const list = await listCloudAlerts(client);
    if (!list) return;
    for (const row of list.alerts.filter((r) => !r.dismissed).slice(0, SHOWN)) {
      if (this.held.get(row.id)?.stamp === stamp(row)) continue;
      const alert = await getCloudAlert(client, row.id);
      if (alert) this.held.set(row.id, { stamp: stamp(row), alert });
    }
    this.list = list;
  }

  /** `after` runs once a button has been answered. */
  cards(client: CloudClient | null, after: () => Promise<void>): PhoneCloudAlert[] {
    const list = this.list;
    if (!list || !client) return [];
    const act = (act: CloudAlertAct, label: string, row: CloudAlertRow, record = ''): PhoneAlertAction => ({
      id: act,
      label,
      run: async () => {
        const result = await actOnCloudAlert(client, { act, alertId: row.id, record, raised: act === 'dismiss' ? row.raised : '' });
        await after();
        return result;
      },
    });
    return list.alerts
      .filter((row) => !row.dismissed)
      .slice(0, SHOWN)
      .flatMap((row): PhoneCloudAlert[] => {
        const alert = this.held.get(row.id)?.alert;
        if (!alert) return [];
        const items = row.actions
          .filter((a) => a.state !== 'refused')
          .map((a) => ({
            id: a.id,
            text: `${STATE[a.state]}: ${a.action} ${a.value}${a.detail ? ` (${a.detail})` : ''}${a.reason ? `\n${a.reason}` : ''}`,
            actions: [
              ...(a.state === 'asking' ? [act('approve', 'Approve', row, a.id)] : []),
              ...(a.canUndo ? [act('undo', 'Undo', row, a.id)] : []),
            ],
          }));
        const pausable = list.running.includes(row.automationId);
        return [
          {
            id: `automation-${row.id}`,
            raised: row.raised,
            title: row.title,
            text: words(alert),
            ...(items.length ? { items } : {}),
            ...(pausable ? { actions: [act('pause', 'Pause', row)] } : {}),
            dismiss: act('dismiss', 'Dismiss', row),
          },
        ];
      });
  }
}
