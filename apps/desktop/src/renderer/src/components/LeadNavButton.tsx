import type { Thread } from '@sideboard-ai/core';
import { chatAttentionView } from '../lib/attention-view';
import { OrchestrationIcon } from './Icons';
import { ThreadStatusIcon } from './ThreadStatusIcon';

/**
 * The Lead's sidebar item. It shows the Lead chat's attention state with the
 * same glyphs as a chat row (docs/system/attention.md): the working one takes
 * the icon's place, and one that waits on you (the unread dot, needs input,
 * failed) sits where Needs you has its count. Never any reply text.
 */
export function LeadNavButton({
  lead,
  active,
  onClick,
}: {
  /** The Lead's live chat; null until there is one. */
  lead: Thread | null;
  /** The Lead chat is on screen, so its reply is being seen. */
  active: boolean;
  onClick: () => void;
}) {
  const state = lead ? chatAttentionView(lead, { active }) : null;
  const attention = state?.attention;
  const waitsOnYou = attention === 'ready_for_review' || attention === 'needs_input' || attention === 'failed';
  return (
    <button
      type="button"
      className={`sidebar-nav-btn${active ? ' active' : ''}`}
      title="Your lead agent: it acts for you"
      onClick={onClick}
    >
      {state && attention === 'working' ? (
        <ThreadStatusIcon state={state} />
      ) : (
        <span className="nav-glyph" aria-hidden>
          <OrchestrationIcon size={14} />
        </span>
      )}
      Lead
      {state && waitsOnYou ? (
        <span className="sidebar-nav-mark">
          <ThreadStatusIcon state={state} />
        </span>
      ) : null}
    </button>
  );
}
