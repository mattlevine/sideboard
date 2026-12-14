import type { RightPaneContent } from '../lib/right-pane';

/**
 * Chat header action for a chat that owns a plan: always opens (or focuses) the
 * live plan, even after the person closed the column. Navigation alone keeps a
 * close; this is the way back. Draws nothing when the chat owns no plan.
 */
export function PlanHeaderButton({
  plan,
  showing,
  onOpen,
}: {
  plan: RightPaneContent | null | undefined;
  /** The plan tab is the one on screen. */
  showing: boolean;
  onOpen: (plan: RightPaneContent) => void;
}) {
  if (!plan) return null;
  return (
    <button
      type="button"
      className={`toolbar-ghost-btn chat-plan-btn${showing ? ' active' : ''}`}
      aria-pressed={showing}
      title={showing ? 'The plan is open' : 'Open the plan'}
      onClick={() => onOpen(plan)}
    >
      Plan
    </button>
  );
}
