import { useRef, useState } from 'react';
import {
  DEFAULT_BOARD_OWNERSHIP,
  type BoardOwnershipFilter,
  type WorktreeSortMode,
} from '@sideboard/home-board';
import { WORKTREE_OWNERSHIP_OPTIONS } from '../lib/worktree-ownership';
import { WORKTREE_SORT_OPTIONS } from '../lib/worktree-sort';
import { FloatingMenu } from './FloatingMenu';
import { ViewOptionsIcon } from './Icons';

/**
 * One sidebar "View" button for Show (mine / reviewing) and Sort, so the
 * Projects header carries one control instead of two unlabeled icons.
 */
export function SidebarViewMenu({
  ownership,
  onOwnershipChange,
  sort,
  onSortChange,
  githubLogin,
}: {
  ownership?: BoardOwnershipFilter;
  onOwnershipChange?: (value: BoardOwnershipFilter) => void;
  sort?: WorktreeSortMode;
  onSortChange?: (value: WorktreeSortMode) => void;
  githubLogin?: string | null;
}) {
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  if (!onOwnershipChange && !onSortChange) return null;

  const filtered = Boolean(ownership && ownership !== DEFAULT_BOARD_OWNERSHIP);
  const showLabel = WORKTREE_OWNERSHIP_OPTIONS.find((o) => o.value === ownership)?.label;
  const sortLabel = WORKTREE_SORT_OPTIONS.find((o) => o.value === sort)?.label;
  const title = ['View', showLabel && `show ${showLabel}`, sortLabel && `sort by ${sortLabel}`]
    .filter(Boolean)
    .join(' · ');

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={`icon-btn${open || filtered ? ' active' : ''}`}
        title={title}
        aria-label={title}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <ViewOptionsIcon />
      </button>
      <FloatingMenu
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={btnRef}
        align="right"
        placement="down"
        minWidth={196}
        className="worktree-sort-menu"
      >
        {onOwnershipChange ? (
          <>
            <div className="menu-section">Show</div>
            {WORKTREE_OWNERSHIP_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className={opt.value === ownership ? 'selected' : undefined}
                title={
                  opt.value === 'all' || githubLogin?.trim()
                    ? opt.hint
                    : `${opt.hint}. Connect GitHub to tell yours from reviews.`
                }
                onClick={() => {
                  onOwnershipChange(opt.value);
                  setOpen(false);
                }}
              >
                <span className="menu-item-label">{opt.label}</span>
                {opt.value === ownership ? <span className="worktree-sort-check">✓</span> : null}
              </button>
            ))}
          </>
        ) : null}
        {onSortChange ? (
          <>
            <div className="menu-section">Sort</div>
            {WORKTREE_SORT_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className={opt.value === sort ? 'selected' : undefined}
                onClick={() => {
                  onSortChange(opt.value);
                  setOpen(false);
                }}
              >
                <span className="menu-item-label">{opt.label}</span>
                {opt.value === sort ? <span className="worktree-sort-check">✓</span> : null}
              </button>
            ))}
          </>
        ) : null}
      </FloatingMenu>
    </>
  );
}
