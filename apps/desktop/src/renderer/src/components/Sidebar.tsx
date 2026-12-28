import { useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  normalizeWorktreePath,
  threadDisplayLabel,
  toggleWorkspaceTagFilter,
  workspaceMatchesTagFilter,
  workspaceSearchText,
  workspaceTagChoices,
  workspaceTagsFromGroup,
  worktreeDisplayLabelForGroup,
} from '@sideboard/worktree-labels';
import {
  DEFAULT_WORKTREE_SORT,
  groupHomeBoardWorktrees,
  reviewLabelForRepo,
  worktreeMatchesOwnership,
  type BoardOwnershipFilter,
  type WorktreeSortMode,
} from '@sideboard/home-board';
import type { Thread } from '@sideboard-ai/core';
import { ComposeIcon, FilterIcon, NeedsYouIcon, OrchestrationIcon, OrgChartIcon, PlusIcon } from './Icons';
import type { AppView } from '../lib/app-view';
import { useNeedsYouCount } from '../lib/needs-you-reviews';
import { SidebarViewMenu, type SidebarGroupBy } from './SidebarViewMenu';
import { GLOBAL_WORKSPACE_ID } from '../lib/global-workspace';
import { isProjectPath } from './project-settings-scope';
import { isGroupUnread } from '../lib/unread-worktrees';
import { pickWorktreeChat } from '../lib/worktree-tabs';
import { useCaffeinateHold } from '../lib/caffeinate-tab';
import { BrandMark } from './BrandMark';
import { CaffeinateBadge } from './CaffeinateBadge';
import type { NewChatTabOptions } from './ChatTabs';
import { ProjectsBrowserModal } from './ProjectsBrowserModal';
import { SidebarToggle } from './SidebarToggle';
import { WorktreeSidebarRow } from './WorktreeSidebarRow';
import { SidebarCloudOnly } from './SidebarCloudOnly';
import { OrgRollupBadge } from './OrgChart';
import { buildOrgTree, findOrgNode, nestOrgSidebarChats, orgChainTipOf } from '../lib/org-chart';
import { useLeadAgentId } from '../lib/lead-agent';
import type { CreateRequestMode } from '../lib/create-route';
import { AgentCliUpdateNotice } from './AgentCliUpdates';

interface Props {
  threads: Thread[];
  /** Org tree + Needs you parent lookups: a quota chain's earlier links are archived. */
  archived?: Thread[];
  selectedId: string | null;
  view: AppView;
  multiSelected: Set<string>;
  repoPath: string;
  /** Registered workspaces (show even with zero threads). */
  workspaces?: Array<{ path: string; name: string }>;
  onShowBoard: () => void;
  onShowNeedsYou: () => void;
  onShowOrgChart: () => void;
  onShowAutomations: () => void;
  onSelect: (id: string, multi: boolean) => void;
  /** `orchestration` opens the Lead; `orchestrator` (the Orchestration header +) opens the create-orchestrator dialog. */
  onNew: (repoPath?: string, mode?: CreateRequestMode) => void;
  onPickRepo: () => void;
  onArchive?: (
    threadIds: string[],
    meta: { title: string; removesWorktree: boolean },
  ) => void | Promise<void>;
  /** Thread ids currently being archived (shows progress on those worktree rows). */
  archivingIds?: Set<string>;
  /** Unregister a project workspace (caller archives threads as needed). */
  onRemoveWorkspace?: (repoPath: string) => void | Promise<void>;
  onToggleSidebar: () => void;
  /** Back / Forward between chats, beside the toggle. */
  historyNav?: ReactNode;
  onOpenSettings?: () => void;
  /** Open Settings → Projects at this repo (the gear on a project header). */
  onOpenProjectSettings?: (repoPath: string) => void;
  worktreeSort?: WorktreeSortMode;
  onWorktreeSortChange?: (mode: WorktreeSortMode) => void;
  ownership?: BoardOwnershipFilter;
  onOwnershipChange?: (filter: BoardOwnershipFilter) => void;
  githubLogin?: string | null;
  /** Settings → Projects ready-for-review GitHub labels, keyed by repo path. */
  projectReviewLabels?: Record<string, string>;
  /** Open the in-app PR page for this worktree (not GitHub). */
  onOpenPr?: (threadId: string) => void;
  onMarkUnread?: (thread: Thread) => void;
  onRenameChat?: (id: string, title: string) => void;
  onCloseChat?: (thread: Thread) => void;
  onAddAgent?: (fromThreadId: string, opts: NewChatTabOptions) => void;
  onSetWorkspaceTags?: (threadId: string, tags: string[]) => void;
}

const GROUP_BY_KEY = 'sideboard.sidebar.groupBy';
const UNTAGGED = 'Untagged';

function repoName(repoPath: string): string {
  const parts = repoPath.replace(/\/$/, '').split('/');
  return parts[parts.length - 1] || repoPath;
}


const NO_ARCHIVED: Thread[] = [];

export function Sidebar({
  threads,
  archived = NO_ARCHIVED,
  selectedId,
  view,
  multiSelected,
  repoPath,
  workspaces = [],
  onShowBoard,
  onShowNeedsYou,
  onShowOrgChart,
  onShowAutomations,
  onSelect,
  onNew,
  onPickRepo,
  onArchive,
  archivingIds = new Set(),
  onRemoveWorkspace,
  onToggleSidebar,
  historyNav,
  onOpenSettings,
  onOpenProjectSettings,
  worktreeSort = DEFAULT_WORKTREE_SORT,
  onWorktreeSortChange,
  ownership = 'all',
  onOwnershipChange,
  githubLogin = null,
  projectReviewLabels = {},
  onOpenPr,
  onMarkUnread,
  onRenameChat,
  onCloseChat,
  onAddAgent,
  onSetWorkspaceTags,
}: Props) {
  const caffeinateHold = useCaffeinateHold();
  const needsYouCount = useNeedsYouCount(threads, archived);
  const [filterOpen, setFilterOpen] = useState(false);
  const [projectsOpen, setProjectsOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const [tagFilters, setTagFilters] = useState<string[]>([]);
  const [groupBy, setGroupByState] = useState<SidebarGroupBy>(() =>
    window.localStorage.getItem(GROUP_BY_KEY) === 'tag' ? 'tag' : 'project',
  );
  function setGroupBy(next: SidebarGroupBy) {
    setGroupByState(next);
    window.localStorage.setItem(GROUP_BY_KEY, next);
  }
  const [removeConfirm, setRemoveConfirm] = useState<{
    path: string;
    name: string;
    threadCount: number;
  } | null>(null);

  function toggleTag(tag: string) {
    setTagFilters((current) => toggleWorkspaceTagFilter(current, tag));
  }

  function runArchive(
    ids: string[],
    meta: { title: string; removesWorktree: boolean },
  ) {
    void Promise.resolve(onArchive?.(ids, meta)).catch((err: unknown) => {
      window.alert(err instanceof Error ? err.message : String(err));
    });
  }

  const deferredFilter = useDeferredValue(filter);
  const q = deferredFilter.trim().toLowerCase();

  const orgRoots = useMemo(() => buildOrgTree([...threads, ...archived]), [threads, archived]);
  // Quota chains collapse to one row (the tip); a selected earlier member highlights its tip.
  const chainTipOf = useMemo(() => orgChainTipOf(orgRoots), [orgRoots]);
  const orchSelectedId = (selectedId && chainTipOf.get(selectedId)) || selectedId;

  const leadId = useLeadAgentId(threads);
  const openLead = () =>
    leadId ? onSelect(leadId, false) : void window.sideboard.ensureLeadAgent().then((t) => onSelect(t.id, false));
  // The lead is home: land on it at launch when nothing else is open.
  const landed = useRef(false);
  useEffect(() => {
    if (landed.current || !leadId) return;
    landed.current = true;
    if (!selectedId && view === 'board') onSelect(leadId, false);
  }, [leadId, selectedId, view, onSelect]);

  const globalThreads = useMemo(() => {
    return threads
      .filter((t) => {
        // The lead is home (its own nav item), not one of the orchestrations below.
        if (t.repoPath !== GLOBAL_WORKSPACE_ID || t.id === leadId) return false;
        if (chainTipOf.has(t.id)) return false;
        if (!q) return true;
        const hay = `${t.title} ${t.agent} global orchestration orchestrator`.toLowerCase();
        return hay.includes(q);
      })
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }, [threads, q, chainTipOf, leadId]);

  const byRepo = useMemo(() => {
    const byCheckout = new Map<string, Thread[]>();
    for (const t of threads) {
      if (!isProjectPath(t.repoPath)) continue;
      const key = normalizeWorktreePath(t.worktreePath);
      const list = byCheckout.get(key) ?? [];
      list.push(t);
      byCheckout.set(key, list);
    }
    const workspaceSearch = new Map<string, string>();
    for (const [path, group] of byCheckout) {
      workspaceSearch.set(path, workspaceSearchText(group).toLowerCase());
    }
    const map = new Map<string, Thread[]>();
    for (const t of threads) {
      if (!isProjectPath(t.repoPath)) continue;
      if (q) {
        const workspace = workspaceSearch.get(normalizeWorktreePath(t.worktreePath)) ?? '';
        const hay =
          `${threadDisplayLabel(t)} ${t.title} ${t.branchName} ${t.agent} ${repoName(t.repoPath)} ${(t.tags ?? []).join(' ')} ${workspace}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      const list = map.get(t.repoPath) ?? [];
      list.push(t);
      map.set(t.repoPath, list);
    }
    // Registered workspaces (and current repo) show even with zero threads
    const ensurePath = (path: string, nameHint?: string) => {
      if (!isProjectPath(path) || map.has(path)) return;
      if (
        q &&
        !repoName(path).toLowerCase().includes(q) &&
        !(nameHint ?? '').toLowerCase().includes(q)
      ) {
        return;
      }
      map.set(path, []);
    };
    for (const ws of workspaces) {
      ensurePath(ws.path, ws.name);
    }
    const repoKey = repoPath.replace(/\/+$/, '');
    if (
      repoKey &&
      workspaces.some((ws) => ws.path.replace(/\/+$/, '') === repoKey)
    ) {
      ensurePath(repoPath);
    }
    return [...map.entries()].sort(([a], [b]) =>
      repoName(a).localeCompare(repoName(b)),
    );
  }, [threads, repoPath, workspaces, q]);

  const groupedByRepo = useMemo(() => {
    return byRepo.map(([path, repoThreads]) => ({
      path,
      repoThreads,
      groups: groupHomeBoardWorktrees(repoThreads, worktreeSort).filter((group) => {
        if (!worktreeMatchesOwnership(group, ownership, githubLogin ?? '')) return false;
        return workspaceMatchesTagFilter(workspaceTagsFromGroup(group), tagFilters);
      }),
    }));
  }, [byRepo, worktreeSort, ownership, githubLogin, tagFilters]);

  const visibleRepos =
    tagFilters.length > 0
      ? groupedByRepo.filter((row) => row.groups.length > 0)
      : groupedByRepo;

  /** Group → Tag: each workspace sits under its first tag, untagged last (Paradev-style tag folders). */
  const tagSections = useMemo(() => {
    if (groupBy !== 'tag') return [];
    const byTag = new Map<string, Array<{ group: Thread[]; path: string }>>();
    for (const { path, groups } of visibleRepos) {
      for (const group of groups) {
        const tag = workspaceTagsFromGroup(group)[0] ?? UNTAGGED;
        const list = byTag.get(tag) ?? [];
        list.push({ group, path });
        byTag.set(tag, list);
      }
    }
    return [...byTag.entries()].sort(([a], [b]) =>
      a === UNTAGGED ? 1 : b === UNTAGGED ? -1 : a.localeCompare(b),
    );
  }, [groupBy, visibleRepos]);

  const tagChoices = useMemo(() => {
    const tags = workspaceTagChoices(threads);
    const extra = tagFilters.filter(
      (selected) => !tags.some((tag) => tag.toLowerCase() === selected.toLowerCase()),
    );
    return extra.length > 0 ? [...extra, ...tags] : tags;
  }, [threads, tagFilters]);

  const orchPrimary = pickWorktreeChat(globalThreads, orchSelectedId, GLOBAL_WORKSPACE_ID);
  const orchActive =
    view === 'thread' && globalThreads.some((t) => t.id === orchSelectedId);
  const orchSelected = globalThreads.some((t) => multiSelected.has(t.id));
  const orchArchiving = globalThreads.some((t) => archivingIds.has(t.id));
  const orchUnread = isGroupUnread(globalThreads, {
    activeChatId: orchActive ? orchSelectedId : null,
  });

  function renderWorktree(group: Thread[], path: string) {
    const primary =
      pickWorktreeChat(group, selectedId) ?? group[0]!;
    const worktreeLabel = worktreeDisplayLabelForGroup(group);
    const active =
      view === 'thread' && group.some((t) => t.id === selectedId);
    const selected =
      group.some((t) => multiSelected.has(t.id));
    const archiving = group.some((t) => archivingIds.has(t.id));
    const unread = isGroupUnread(group, {
      activeChatId: active ? selectedId : null,
    });
    return (
      <div key={primary.worktreePath} className="worktree-block">
        <WorktreeSidebarRow
          primary={primary}
          group={group}
          worktreeLabel={worktreeLabel}
          githubLogin={githubLogin}
          reviewLabel={reviewLabelForRepo(projectReviewLabels, path)}
          active={active}
          selected={selected}
          selectedId={selectedId}
          multiSelected={multiSelected}
          archiving={archiving}
          unread={unread}
          onSelect={onSelect}
          onOpenPr={onOpenPr}
          onMarkUnread={onMarkUnread}
          onRenameChat={onRenameChat}
          onCloseChat={onCloseChat}
          onAddAgent={onAddAgent}
          onSetTags={
            onSetWorkspaceTags
              ? (tags) => onSetWorkspaceTags(primary.id, tags)
              : undefined
          }
          onFilterTag={toggleTag}
          selectedTags={tagFilters}
          showArchive={Boolean(onArchive)}
          onRequestArchive={(chats) =>
            runArchive(
              chats.map((c) => c.id),
              {
                title: worktreeLabel,
                removesWorktree: !primary.cowboy,
              },
            )
          }
        />
      </div>
    );
  }

  return (
    <aside className="sidebar">
      <div className="sidebar-chrome">
        <SidebarToggle side="left" open onClick={onToggleSidebar} />
        {historyNav}
      </div>
      <div className="sidebar-header">
        <div className="brand">
          <BrandMark size="sm" />
          <span className="brand-name">Sideboard</span>
          <button
            type="button"
            className="icon-btn brand-create-btn"
            title="Create a workspace"
            aria-label="Create a workspace"
            onClick={() => onNew(repoPath || undefined)}
          >
            <ComposeIcon size={15} />
          </button>
        </div>
        <nav className="sidebar-nav">
          <button
            type="button"
            className={`sidebar-nav-btn${view === 'thread' && leadId && selectedId === leadId ? ' active' : ''}`}
            title="Your lead agent: it acts for you"
            onClick={openLead}
          >
            <span className="nav-glyph" aria-hidden>
              <OrchestrationIcon size={14} />
            </span>
            Lead
          </button>
          <button
            type="button"
            className={`sidebar-nav-btn${view === 'board' ? ' active' : ''}`}
            onClick={onShowBoard}
          >
            <span className="nav-glyph board" aria-hidden>
              <span className="nav-glyph-col">
                <i />
                <i />
              </span>
              <span className="nav-glyph-col">
                <i />
              </span>
              <span className="nav-glyph-col">
                <i />
                <i />
                <i />
              </span>
            </span>
            Board
          </button>
          <button
            type="button"
            className={`sidebar-nav-btn${view === 'needs-you' ? ' active' : ''}`}
            onClick={onShowNeedsYou}
          >
            <span className="nav-glyph" aria-hidden>
              <NeedsYouIcon />
            </span>
            Needs you
            {needsYouCount > 0 ? (
              <span className="needs-you-count sidebar-nav-count" aria-label={`${needsYouCount} waiting`}>
                {needsYouCount}
              </span>
            ) : null}
          </button>
          <button
            type="button"
            className={`sidebar-nav-btn${view === 'automations' ? ' active' : ''}`}
            onClick={onShowAutomations}
          >
            <span className="nav-glyph clock" aria-hidden />
            Automations
          </button>
        </nav>
      </div>

      <div className="thread-list">
        <div className="sidebar-pinned">
        {(!q ||
          globalThreads.length > 0 ||
          'orchestration'.includes(q) ||
          'orchestrators'.includes(q) ||
          'global'.includes(q)) && (
          <div className="workspace-group sidebar-orchestration">
            {globalThreads.length === 0 || !orchPrimary ? (
              <>
                <div className="workspace-header">
                  <button
                    type="button"
                    className="workspace-name-btn"
                    title="Start an orchestration"
                    onClick={() => onNew(undefined, 'orchestration')}
                  >
                    <span className="orchestration-glyph" aria-hidden>
                      <OrchestrationIcon size={14} />
                    </span>
                    <span className="workspace-name">Orchestration</span>
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    title="New orchestrator"
                    aria-label="New orchestrator"
                    onClick={() => onNew(undefined, 'orchestrator')}
                  >
                    <PlusIcon size={13} />
                  </button>
                </div>
              </>
            ) : (
              <div className="worktree-block">
                <WorktreeSidebarRow
                  primary={orchPrimary}
                  group={globalThreads}
                  worktreeLabel="Orchestration"
                  titleAction={
                    <button
                      type="button"
                      className={`icon-btn sidebar-org-chart-btn${view === 'org-chart' ? ' active' : ''}`}
                      title="Org chart"
                      aria-label="Open the org chart"
                      aria-pressed={view === 'org-chart'}
                      onClick={(e) => {
                        e.stopPropagation();
                        onShowOrgChart();
                      }}
                      onKeyDown={(e) => e.stopPropagation()}
                    >
                      <OrgChartIcon size={13} />
                    </button>
                  }
                  groupKey={GLOBAL_WORKSPACE_ID}
                  nestedChatBadge={(chat) => <OrgRollupBadge node={findOrgNode(orgRoots, chat.id)} />}
                  arrangeNestedChats={(ordered) => nestOrgSidebarChats(ordered, orgRoots)}
                  githubLogin={githubLogin}
                  active={orchActive}
                  selected={orchSelected}
                  selectedId={orchSelectedId}
                  multiSelected={multiSelected}
                  archiving={orchArchiving}
                  unread={orchUnread}
                  onSelect={onSelect}
                  onMarkUnread={onMarkUnread}
                  onRenameChat={onRenameChat}
                  onCloseChat={onCloseChat}
                  onNewOrchestration={() => onNew(undefined, 'orchestrator')}
                  showArchive={false}
                />
              </div>
            )}
          </div>
        )}
        </div>

        {/* Fixed between the two scroll areas: the Projects label, filter and tag chips. */}
        <div className="sidebar-projects-fixed">
        <div className={`projects-header${visibleRepos.length === 0 ? ' is-empty' : ''}`}>
          <button
            type="button"
            className="section-label projects-label"
            title="View all projects"
            aria-haspopup="dialog"
            onClick={() => setProjectsOpen(true)}
          >
            {groupBy === 'tag' ? 'Tags' : 'Projects'}
          </button>
          <div className="projects-actions">
            <button
              type="button"
              className={`icon-btn${filterOpen || tagFilters.length > 0 ? ' active' : ''}`}
              title="Filter projects and tags"
              aria-label="Filter projects and tags"
              onClick={() => setFilterOpen((v) => !v)}
            >
              <FilterIcon />
            </button>
            <SidebarViewMenu
              ownership={ownership}
              onOwnershipChange={onOwnershipChange}
              sort={worktreeSort}
              onSortChange={onWorktreeSortChange}
              groupBy={groupBy}
              onGroupByChange={setGroupBy}
              githubLogin={githubLogin}
            />
            <button
              type="button"
              className="icon-btn"
              title="Add project"
              aria-label="Add project"
              onClick={onPickRepo}
            >
              <PlusIcon />
            </button>
          </div>
        </div>

        {filterOpen && (
          <div className="sidebar-filter">
            <input
              autoFocus
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Filter projects and tags…"
            />
            {tagChoices.length > 0 ? (
              <div
                className="sidebar-tag-choices"
                role="group"
                aria-label="Filter by tags. A workspace must have every selected tag."
              >
                {tagChoices.map((tag) => {
                  const on = tagFilters.some((item) => item.toLowerCase() === tag.toLowerCase());
                  return (
                    <button
                      key={tag.toLowerCase()}
                      type="button"
                      className={`workspace-tag${on ? ' is-selected' : ''}`}
                      aria-pressed={on}
                      onClick={() => toggleTag(tag)}
                    >
                      <span className="workspace-tag-label">{tag}</span>
                    </button>
                  );
                })}
                {tagFilters.length > 0 ? (
                  <button
                    type="button"
                    className="workspace-tag-more"
                    onClick={() => setTagFilters([])}
                  >
                    Clear
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        )}

        {tagFilters.length > 0 && !filterOpen ? (
          <div className="sidebar-tag-filter">
            <span>Tagged</span>
            {tagFilters.map((tag) => (
              <button
                key={tag.toLowerCase()}
                type="button"
                className="workspace-tag is-selected"
                aria-label={`Clear tag ${tag}`}
                onClick={() => toggleTag(tag)}
              >
                <span className="workspace-tag-label">{tag}</span>
                <span className="workspace-tag-remove" aria-hidden>
                  ×
                </span>
              </button>
            ))}
            {tagFilters.length > 1 ? (
              <button
                type="button"
                className="workspace-tag-more"
                onClick={() => setTagFilters([])}
              >
                Clear
              </button>
            ) : null}
          </div>
        ) : null}
        </div>

        <div className="sidebar-projects">
        {visibleRepos.length === 0 && (
          <div className="empty">{q || tagFilters.length > 0 ? 'Nothing matched' : 'No projects yet'}</div>
        )}
        {groupBy === 'tag'
          ? tagSections.map(([tag, rows]) => (
              <div key={tag} className="workspace-group">
                <div className="workspace-header">
                  <div className="workspace-label">
                    <span className="workspace-name-btn workspace-tag-section">
                      <span className="workspace-name">{tag === UNTAGGED ? tag : `#${tag}`}</span>
                    </span>
                  </div>
                </div>
                {rows.map(({ group, path }) => renderWorktree(group, path))}
              </div>
            ))
          : visibleRepos.map(({ path, repoThreads, groups }) => (
          <div key={path} className="workspace-group">
            <div className="workspace-header">
              <div className="workspace-label">
                <button
                  type="button"
                  className="workspace-name-btn"
                  title={`New workspace in ${repoName(path)}`}
                  onClick={() => onNew(path)}
                >
                  <span className="workspace-glyph" aria-hidden />
                  <span className="workspace-name" title={path}>
                    {repoName(path)}
                  </span>
                </button>
                {onOpenProjectSettings && (
                  <button
                    type="button"
                    className="icon-btn workspace-settings-btn"
                    title={`${repoName(path)} settings`}
                    aria-label={`${repoName(path)} settings`}
                    onClick={() => onOpenProjectSettings(path)}
                  >
                    <span className="sidebar-footer-icon gear" aria-hidden />
                  </button>
                )}
                {onRemoveWorkspace && (
                  <button
                    type="button"
                    className="icon-btn workspace-remove-btn"
                    title={`Remove ${repoName(path)}`}
                    aria-label={`Remove ${repoName(path)}`}
                    onClick={() =>
                      setRemoveConfirm({
                        path,
                        name: repoName(path),
                        threadCount: repoThreads.length,
                      })
                    }
                  >
                    ×
                  </button>
                )}
              </div>
              <button
                type="button"
                className="icon-btn"
                title={`New workspace in ${repoName(path)}`}
                aria-label={`New workspace in ${repoName(path)}`}
                onClick={() => onNew(path)}
              >
                <PlusIcon size={13} />
              </button>
            </div>
            {groups.map((group) => renderWorktree(group, path))}
          </div>
        ))}
        {tagFilters.length === 0 ? <SidebarCloudOnly query={q} /> : null}
        </div>
      </div>

      {projectsOpen ? (
        <ProjectsBrowserModal
          repos={visibleRepos}
          selectedId={selectedId}
          view={view}
          multiSelected={multiSelected}
          archivingIds={archivingIds}
          githubLogin={githubLogin}
          projectReviewLabels={projectReviewLabels}
          tagFilters={tagFilters}
          onClose={() => setProjectsOpen(false)}
          onSelect={(id, multi) => {
            onSelect(id, multi);
            if (!multi) setProjectsOpen(false);
          }}
          onNew={(path) => {
            setProjectsOpen(false);
            onNew(path);
          }}
          onOpenPr={onOpenPr}
          onMarkUnread={onMarkUnread}
          onRenameChat={onRenameChat}
          onCloseChat={onCloseChat}
          onAddAgent={onAddAgent}
          onSetWorkspaceTags={onSetWorkspaceTags}
          onFilterTag={toggleTag}
          onRequestArchive={onArchive ? runArchive : undefined}
        />
      ) : null}

      {removeConfirm && onRemoveWorkspace && (
        <div
          className="modal-backdrop"
          onClick={() => setRemoveConfirm(null)}
        >
          <div
            className="modal create-modal merge-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="remove-workspace-title"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="create-modal-content">
              <h3 id="remove-workspace-title" className="merge-modal-title">
                Remove {removeConfirm.name}?
              </h3>
              <p className="confirm-dialog-message">
                {removeConfirm.threadCount > 0
                  ? `Archive ${removeConfirm.threadCount} open thread${removeConfirm.threadCount === 1 ? '' : 's'} and remove this project from the sidebar. Chats stay in Settings → History.`
                  : 'Remove this project from the sidebar. You can add it again later.'}
              </p>
              <div className="row" style={{ justifyContent: 'flex-end', marginBottom: 0 }}>
                <button
                  type="button"
                  onClick={() => setRemoveConfirm(null)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="primary"
                  onClick={() => {
                    const path = removeConfirm.path;
                    setRemoveConfirm(null);
                    void Promise.resolve(onRemoveWorkspace(path)).catch(
                      (err: unknown) => {
                        window.alert(
                          err instanceof Error ? err.message : String(err),
                        );
                      },
                    );
                  }}
                >
                  Remove
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      <AgentCliUpdateNotice onOpenSettings={() => onOpenSettings?.()} />
      <div className="sidebar-footer">
        <button
          type="button"
          className="sidebar-footer-btn"
          title="Sideboard"
          aria-label="Sideboard"
          onClick={() =>
            void window.sideboard.openExternal('https://www.sideboard.build')
          }
        >
          <span className="sidebar-footer-icon help" aria-hidden>
            ?
          </span>
        </button>
        <button
          type="button"
          className="sidebar-footer-btn"
          title="Settings"
          aria-label="Settings"
          onClick={() => onOpenSettings?.()}
        >
          <span className="sidebar-footer-icon gear" aria-hidden />
        </button>
        {caffeinateHold?.appCaffeinated ? <CaffeinateBadge icon className="sidebar-footer-awake" /> : null}
      </div>
    </aside>
  );
}
