/** Sideboard mark: a tilted outline square with an accent plate offset behind it (global.css). */
export function BrandMark({
  className = '',
  size = 'md',
}: {
  className?: string;
  size?: 'sm' | 'md' | 'lg';
}) {
  return (
    <span
      className={`brand-mark brand-mark-${size}${className ? ` ${className}` : ''}`}
      aria-hidden
    >
      <span className="brand-mark-cube" />
    </span>
  );
}
