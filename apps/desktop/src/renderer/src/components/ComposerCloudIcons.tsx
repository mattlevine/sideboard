import { refreshCloudRows, useCloudRowList, useCloudStatus, type ListedCloudRow } from '../lib/cloud-status';
import { cloudLeadBanner } from '../lib/cloud-lead-banner';
import { chatCloudRows } from './CloudCards';
import { cloudChatBadges, type CloudChat } from './CloudChatStatus';
import { CloudIcons, type CloudBadge } from './CloudIcon';
import { NeedsYouCloudSetup, setupLabel } from './NeedsYouCloudSetup';
import { ReturnActions } from './ReturnActions';

/** Who leads this checkout, when that is worth saying (docs/system/self-hosted-cloud.md §25.3, F11). */
function useLeadBadges(worktreePath: string | null | undefined): CloudBadge[] {
  const strip = (p: string) => p.replace(/\/+$/, '');
  const view = useCloudStatus()?.lead?.find((v) => worktreePath && strip(v.path) === strip(worktreePath));
  if (!view) return [];
  const { text, stopCloud, continueHere, icon, label, needsYou } = cloudLeadBanner(view);
  const returned = view.pending || view.state === 'returned';
  const actions =
    stopCloud || continueHere || (returned && (view.release || !view.pending)) ? (
      <>
        {stopCloud ? (
          <button type="button" className="plan-ready-btn" title="Stops the turns in your cloud and brings the work back" onClick={() => void window.sideboard.moveHereNow(view.path)}>
            Stop cloud and bring it back
          </button>
        ) : null}
        {continueHere ? (
          <button type="button" className="plan-ready-btn" title="Goes on here without waiting for your cloud. If it did work, both histories are kept" onClick={() => void window.sideboard.keepWorkingHere(view.path)}>
            Continue without cloud work
          </button>
        ) : null}
        {returned ? <ReturnActions view={view} /> : null}
      </>
    ) : undefined;
  return [{ key: 'lead', icon, label, needsYou, text, actions }];
}

/** A cloud workspace's version and setup, on the chat it belongs to (§18, §25.4). */
function workspaceBadges(rows: readonly ListedCloudRow[], threadId: string): CloudBadge[] {
  return chatCloudRows(rows, threadId).flatMap(({ row }) => {
    const out: CloudBadge[] = [];
    if (row.upgrade) {
      out.push({
        key: `upgrade-${row.workspaceId}`,
        icon: 'problem',
        label: 'Your cloud needs an upgrade',
        needsYou: true,
        text: (
          <>
            This workspace and your cloud host are on different versions (stack protocol mismatch; upgrade). It cannot run until they match: if your cloud host is the older one, run <code>sideboard cloud upgrade</code> in a terminal on this Mac.
          </>
        ),
      });
    }
    const label = setupLabel(row.setup);
    if (label && row.setup !== 'setup-done') {
      const running = row.setup === 'setup-running';
      out.push({
        key: `setup-${row.workspaceId}`,
        icon: running ? 'waiting' : 'problem',
        label: `Cloud workspace: ${label.toLowerCase()}`,
        needsYou: !running,
        text: `Cloud workspace: ${label.toLowerCase()}`,
        // A machine that stopped while setting up can still be told to start over.
        actions: running && row.machine === 'started' ? undefined : <NeedsYouCloudSetup workspaceId={row.workspaceId} setup={row.setup} machine={row.machine} onDone={refreshCloudRows} bare />,
      });
    }
    return out;
  });
}

/** Everything the cloud has to say about one chat, as icons by its composer. */
export function ComposerCloudIcons({ threadId, worktreePath, cloud, status }: { threadId: string; worktreePath: string | null | undefined; cloud: CloudChat; status: string }) {
  const lead = useLeadBadges(worktreePath);
  const rows = useCloudRowList();
  const hosted = useCloudStatus()?.view.kind === 'none';
  const badges = [...lead, ...cloudChatBadges(threadId, cloud, status), ...(hosted ? workspaceBadges(rows, threadId) : [])];
  return (
    <>
      <CloudIcons badges={badges} />
      {/* An icon that appears says nothing by itself to a screen reader. */}
      <span className="cloud-icons-live" role="status">
        {badges.map((b) => b.label).join('. ')}
      </span>
    </>
  );
}
