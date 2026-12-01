import { useRef, useState } from 'react';
import type { WorktreeSortMode } from '@sideboard/home-board';
import { WORKTREE_SORT_OPTIONS } from '../lib/worktree-sort';
import { FloatingMenu } from './FloatingMenu';

/** Quiet "Sort: Created" toolbar button with the shared menu (Board header). */
export function WorktreeSortSelect({
  value,
  onChange,
  className,
}: {
  value: WorktreeSortMode;
  onChange: (mode: WorktreeSortMode) => void;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const currentLabel = WORKTREE_SORT_OPTIONS.find((opt) => opt.value === value)?.label ?? value;

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={`toolbar-ghost-btn${open ? ' active' : ''}${className ? ` ${className}` : ''}`}
        aria-label={`Sort workspaces (${currentLabel})`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="toolbar-ghost-label">Sort</span>
        {currentLabel}
        <span className="toolbar-ghost-chevron" aria-hidden>
          ▾
        </span>
      </button>
      <FloatingMenu
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={btnRef}
        align="right"
        placement="down"
        minWidth={168}
        className="worktree-sort-menu"
      >
        {WORKTREE_SORT_OPTIONS.map((opt) => {
          const selected = opt.value === value;
          return (
            <button
              key={opt.value}
              type="button"
              className={selected ? 'selected' : undefined}
              onClick={() => {
                onChange(opt.value);
                setOpen(false);
              }}
            >
              <span className="menu-item-label">{opt.label}</span>
              {selected ? <span className="worktree-sort-check">✓</span> : null}
            </button>
          );
        })}
      </FloatingMenu>
    </>
  );
}
