import { InlineMarkdown } from './InlineMarkdown';

/** One line in the Needs you index: kind, where, what, when. Enter or double-click opens the chat. */
export function NeedsYouIndexItem({
  kind,
  tone,
  title,
  subtitle,
  markdown = false,
  time,
  selected,
  onSelect,
  onOpen,
}: {
  kind: string;
  /** The row's attention state: its kind label takes that state's color. */
  tone: 'needs_input' | 'failed' | 'ready_for_review';
  title: string;
  subtitle: string;
  /** The subtitle is an agent's ask: draw its markdown on the one line. */
  markdown?: boolean;
  time?: string;
  selected: boolean;
  onSelect: () => void;
  onOpen: () => void;
}) {
  return (
    <button
      type="button"
      className={`needs-you-item${selected ? ' is-selected' : ''}`}
      aria-current={selected ? 'true' : undefined}
      onClick={onSelect}
      onDoubleClick={onOpen}
    >
      <span className="needs-you-item-head">
        <span className={`needs-you-kind is-${tone}`}>{kind}</span>
        <span className="needs-you-item-title">{title}</span>
        {time ? <span className="needs-you-item-time">{time}</span> : null}
      </span>
      {subtitle && subtitle !== title ? (
        <span className="needs-you-item-sub">
          {markdown ? <InlineMarkdown text={subtitle} flat links="text" /> : subtitle}
        </span>
      ) : null}
    </button>
  );
}
