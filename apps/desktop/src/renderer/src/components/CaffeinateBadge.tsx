/**
 * “Keeping this Mac awake” mark — same meaning as the menu-bar caffeinate tray.
 * `icon` is the quiet footer form (a cup); the default is the yellow “awake” pill.
 */
export function CaffeinateBadge({
  className = '',
  icon = false,
}: {
  className?: string;
  icon?: boolean;
}) {
  const classes = `caffeinate-badge${icon ? ' is-icon' : ''}${className ? ` ${className}` : ''}`;
  return (
    <span className={classes} title="Keeping this Mac awake (caffeinate)" aria-label="Keeping this Mac awake" role="img">
      {icon ? (
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3 6h8v4a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3z" />
          <path d="M11 7h1a1.5 1.5 0 0 1 0 3h-1" />
          <path d="M5.5 2.5c-.4.6.4 1 0 1.6M8 2.5c-.4.6.4 1 0 1.6" />
        </svg>
      ) : (
        'awake'
      )}
    </span>
  );
}
