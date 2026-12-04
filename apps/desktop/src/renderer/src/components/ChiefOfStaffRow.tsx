import { useState } from 'react';
import { sidebarRowAgentBlock } from '@sideboard/home-board';
import type { Thread } from '@sideboard-ai/core';
import { orgRollupBadge, type OrgTreeNode } from '../lib/org-chart';
import { isGroupUnread } from '../lib/unread-worktrees';
import { useTopChatLabel } from '../lib/top-chat-label';
import { ThreadStatusIcon } from './ThreadStatusIcon';

/** Count + most urgent status for an orchestrator (sidebar rows). */
export function OrgRollupBadge({ node }: { node: OrgTreeNode | null | undefined }) {
  const badge = orgRollupBadge(node);
  if (!badge) return null;
  return (
    <span className={`org-rollup is-${badge.urgency}`} title={badge.title}>
      {badge.text}
    </span>
  );
}

/**
 * Pinned at the top of the sidebar's Orchestrators section. Opens the singleton
 * top chat (Chief of Staff by default; name from useTopChatLabel), creating it on first click. No archive control here —
 * archive from the chat (asks first).
 */
export function ChiefOfStaffRow({
  thread,
  node,
  selectedId,
  active,
  onSelect,
}: {
  thread: Thread | null;
  node: OrgTreeNode | null;
  selectedId: string | null;
  active: boolean;
  onSelect: (id: string, multi: boolean) => void;
}) {
  const [opening, setOpening] = useState(false);
  const label = useTopChatLabel();
  const unread = thread ? isGroupUnread([thread], { activeChatId: active ? selectedId : null }) : false;
  const block = thread ? sidebarRowAgentBlock([thread], { active, selectedId }) : null;
  const reports = node?.orchestrators.length ?? 0;
  const meta = !thread
    ? 'Open to start · delegates to orchestrators'
    : reports > 0
      ? `${reports} report${reports === 1 ? '' : 's'}`
      : 'Delegates to orchestrators';

  function open(multi: boolean) {
    if (thread) {
      onSelect(thread.id, multi);
      return;
    }
    if (opening) return;
    setOpening(true);
    void window.sideboard
      .ensureChiefOfStaff()
      .then((created) => onSelect(created.id, false))
      .catch((err: unknown) => window.alert(err instanceof Error ? err.message : String(err)))
      .finally(() => setOpening(false));
  }

  return (
    <div className="worktree-block chief-of-staff-block">
      <div className="worktree-card">
        <div
          className={`thread-item worktree-parent chief-of-staff-row${active ? ' active' : ''}${
            unread ? ' unread' : ''
          }${block ? ' is-blocked' : ''}`}
          role="button"
          tabIndex={0}
          aria-busy={opening}
          title={`${label} — knows the whole fleet and delegates to orchestrators`}
          onClick={(e) => open(e.metaKey || e.ctrlKey || e.shiftKey)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              open(false);
            }
          }}
        >
          <div className="worktree-parent-main">
            <ThreadStatusIcon
              status={thread?.status ?? 'idle'}
              unread={unread}
              blockedReason={block?.reason}
            />
            <div className="thread-item-body">
              <div className="thread-title" title={label}>
                <span className="thread-title-text">{label}</span>
                <OrgRollupBadge node={node} />
              </div>
              {block ? (
                <div className="thread-blocked-reason" title={block.reason}>
                  {block.reason}
                </div>
              ) : null}
              <div className="worktree-agents-row">
                <div className="thread-meta">{opening ? 'Starting…' : meta}</div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
