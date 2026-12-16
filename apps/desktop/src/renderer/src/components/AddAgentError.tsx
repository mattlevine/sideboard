/**
 * Inline, retryable error for Add agent (+) when the default agent could not
 * be loaded. No chat is created until Retry succeeds.
 */
export function AddAgentError({
  message,
  label,
  onRetry,
  className,
}: {
  message: string;
  /** Shorter visible text where space is tight (sidebar row); the full message stays in the tooltip. */
  label?: string;
  onRetry: () => void;
  className?: string;
}) {
  return (
    <span className={`add-agent-error${className ? ` ${className}` : ''}`} role="alert" title={message}>
      <span className="add-agent-error-text">{label ?? message}</span>
      <button
        type="button"
        className="add-agent-error-retry"
        onClick={(e) => {
          // The sidebar row underneath selects the workspace on click.
          e.stopPropagation();
          onRetry();
        }}
      >
        Retry
      </button>
    </span>
  );
}
