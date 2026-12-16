import { useEffect, useMemo, useState } from 'react';
import { issueSourceLabel } from '@sideboard/issue-source-labels';
import type {
  BranchInfo,
  IssueInfo,
  IssueSource,
  ListIssuesResult,
  PrInfo,
  Thread,
  Workspace,
} from '@sideboard-ai/core';
import {
  defaultTicketScope,
  findLiveThreadForCreateSource,
  issueInTicketScope,
  type TicketScope,
} from '../lib/home-board';

export type CreateFromTab = 'prs' | 'branches' | 'issues';

export type CreateFromSelection =
  | { kind: 'branch'; ref: string; title?: string }
  | { kind: 'pr'; ref: string; title: string; url?: string; headRefName?: string; author?: string; isCrossRepository?: boolean }
  | {
      kind: 'ticket';
      ref: string;
      title: string;
      url?: string;
      labels?: string[];
      provider?: IssueInfo['provider'];
      assignee?: string;
      cycle?: string;
    };

interface Props {
  open: boolean;
  repoPath: string;
  linearConnected: boolean;
  hasSelection?: boolean;
  workspaces?: Workspace[];
  onRepoChange?: (path: string) => void;
  onAddProject?: () => void;
  banner?: string | null;
  closeOnSelect?: boolean;
  onClose: () => void;
  onSelect: (selection: CreateFromSelection) => void;
  onClear?: () => void;
  onOpenIssues?: () => void;
}

export function CreateFromPicker({
  open,
  repoPath,
  linearConnected,
  hasSelection = false,
  workspaces,
  onRepoChange,
  onAddProject,
  banner,
  closeOnSelect = true,
  onClose,
  onSelect,
  onClear,
  onOpenIssues,
}: Props) {
  const [tab, setTab] = useState<CreateFromTab>('prs');
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [prs, setPrs] = useState<PrInfo[]>([]);
  const [liveThreads, setLiveThreads] = useState<Thread[]>([]);
  const [branches, setBranches] = useState<BranchInfo[]>([]);
  const [issues, setIssues] = useState<IssueInfo[]>([]);
  const [issueSource, setIssueSource] = useState<IssueSource>('github');
  const [preferredSource, setPreferredSource] = useState<IssueSource>('github');
  const [linearOk, setLinearOk] = useState(linearConnected);
  const [abletimeOk, setAbletimeOk] = useState(false);
  const [creatingTask, setCreatingTask] = useState(false);
  const [ticketScope, setTicketScope] = useState<TicketScope>('assigned');
  const [viewerLogin, setViewerLogin] = useState('');
  const [issuesUnavailable, setIssuesUnavailable] = useState<string | null>(null);
  const applyIssueResult = (result: ListIssuesResult) => {
    setIssues(result.issues);
    setIssueSource(result.source);
    setPreferredSource(result.preferredSource);
    setLinearOk(result.linearConnected);
    setAbletimeOk(result.abletimeConnected);
    setViewerLogin(result.viewer?.login || result.viewer?.name || '');
    setIssuesUnavailable(result.unavailableReason ?? null);
  };
  const loadIssues = async (assignee?: string) => {
    setLoading(true);
    setError(null);
    try {
      const result = await window.sideboard.listIssues(
        repoPath,
        assignee ? { assignee } : undefined,
      );
      applyIssueResult(result);
      return result;
    } catch (err) {
      setIssues([]);
      setIssuesUnavailable(null);
      setError(err instanceof Error ? err.message : String(err));
      return null;
    } finally {
      setLoading(false);
    }
  };
  const setLinearScope = (scope: TicketScope) => {
    setTicketScope(scope);
    const assignee =
      scope === 'unassigned' ? 'unassigned' : scope === 'all' || scope === 'cycle' ? 'all' : 'me';
    void loadIssues(assignee);
  };
  useEffect(() => {
    if (!open || !repoPath) return;
    let cancelled = false;
    setQuery('');
    setError(null);
    setLoading(true);
    setPrs([]);
    setBranches([]);
    setIssues([]);
    setIssuesUnavailable(null);
    void (async () => {
      try {
        const threads = await window.sideboard.getThreads(false);
        if (!cancelled) {
          setLiveThreads(threads);
        }
        if (tab === 'prs') {
          const list = await window.sideboard.listPrs(repoPath);
          if (!cancelled) setPrs(list);
        } else if (tab === 'branches') {
          const [list, openPrs] = await Promise.all([
            window.sideboard.listBranches(repoPath, {
              unmergedOnly: true,
            }),
            window.sideboard.listPrs(repoPath).catch(() => [] as PrInfo[]),
          ]);
          if (!cancelled) {
            setBranches(list.filter((b) => !b.name.startsWith('thread/')));
            setPrs(openPrs);
          }
        } else {
          const result = await window.sideboard.listIssues(repoPath);
          if (!cancelled) {
            applyIssueResult(result);
            setTicketScope(defaultTicketScope(result.source));
          }
        }
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
        if (tab === 'prs') setPrs([]);
        else if (tab === 'branches') setBranches([]);
        else setIssues([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, repoPath, tab]);

  const q = query.trim().toLowerCase();

  const filteredPrs = useMemo(() => {
    if (!q) return prs;
    return prs.filter(
      (p) =>
        String(p.number).includes(q) ||
        p.title.toLowerCase().includes(q) ||
        p.headRefName.toLowerCase().includes(q),
    );
  }, [prs, q]);

  const filteredBranches = useMemo(() => {
    if (!q) return branches;
    return branches.filter((b) => b.name.toLowerCase().includes(q));
  }, [branches, q]);

  const scopedIssues = useMemo(
    () => issues.filter((i) => issueInTicketScope(i, ticketScope, viewerLogin)),
    [issues, ticketScope, viewerLogin],
  );

  const filteredIssues = useMemo(() => {
    if (!q) return scopedIssues;
    return scopedIssues.filter(
      (i) =>
        i.identifier.toLowerCase().includes(q) ||
        i.title.toLowerCase().includes(q) ||
        i.labels.some((l) => l.toLowerCase().includes(q)),
    );
  }, [scopedIssues, q]);

  function sourceIsOccupied(
    kind: 'ticket' | 'pr' | 'branch',
    ref: string,
    extra?: { title?: string; url?: string; headRefName?: string },
  ): boolean {
    return Boolean(
      findLiveThreadForCreateSource(
        {
          kind,
          ref,
          repoPath,
          title: extra?.title,
          url: extra?.url,
          headRefName: extra?.headRefName,
        },
        liveThreads,
        prs,
      ),
    );
  }

  if (!open) return null;

  const placeholder =
    tab === 'prs'
      ? 'Search by title, number, or author'
      : tab === 'branches'
        ? 'Search by name'
        : 'Search by title, identifier, or label';

  const showLinearSetup =
    tab === 'issues' && preferredSource === 'linear' && !linearOk;
  const showAbleTimeSetup =
    tab === 'issues' && preferredSource === 'abletime' && !abletimeOk;
  const showAbleTimeCreate =
    tab === 'issues' && issueSource === 'abletime' && abletimeOk && !loading && !error;

  return (
    <div
      className="composer-picker-backdrop"
      onClick={(e) => {
        e.stopPropagation();
        onClose();
      }}
    >
      <div
        className="composer-picker create-from-picker"
        role="dialog"
        aria-label="Create from"
        onClick={(e) => e.stopPropagation()}
      >
        <input
          className="composer-picker-search"
          autoFocus
          placeholder={placeholder}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') onClose();
          }}
        />
        {workspaces && workspaces.length > 1 && onRepoChange ? (
          <select
            className="board-toolbar-select"
            value={repoPath}
            onChange={(e) => onRepoChange(e.target.value)}
            aria-label="Workspace"
          >
            {workspaces.map((w) => (
              <option key={w.path} value={w.path}>{w.name}</option>
            ))}
          </select>
        ) : repoPath ? (
          <div className="composer-picker-section-label" title={repoPath}>
            {repoPath.split('/').filter(Boolean).pop() || repoPath}
          </div>
        ) : null}
        {onAddProject ? (
          <div className="composer-picker-section">
            <button
              type="button"
              className="composer-picker-row"
              onClick={onAddProject}
            >
              <span className="composer-picker-icons">
                <span className="picker-folder" aria-hidden />
              </span>
              <span className="composer-picker-main">
                <span className="composer-picker-title">Add project…</span>
                <span className="composer-picker-sub">
                  Register a repo, then pull a ticket, PR, or branch
                </span>
              </span>
            </button>
          </div>
        ) : null}
        {banner ? <div className="composer-picker-empty">{banner}</div> : null}
        {repoPath ? (
        <div className="create-from-tabs">
          {([
            { id: 'prs' as const, label: 'PRs' },
            { id: 'branches' as const, label: 'Branches' },
            { id: 'issues' as const, label: 'Issues' },
          ]).map((t) => (
            <button
              key={t.id}
              type="button"
              className={tab === t.id ? 'active' : ''}
              onClick={() => setTab(t.id)}
            >
              {t.label}
            </button>
          ))}
        </div>
        ) : null}

        {loading && <div className="composer-picker-empty">Loading…</div>}
        {error && !loading && <div className="composer-picker-empty">{error}</div>}
        {!repoPath && !loading && (
          <div className="composer-picker-empty">
            {onAddProject ? 'Add a project to pull work from' : 'Add a workspace first'}
          </div>
        )}

        {!loading && hasSelection && onClear ? (
          <div className="composer-picker-section">
            <button
              type="button"
              className="composer-picker-row"
              onClick={() => {
                onClear();
                onClose();
              }}
            >
              <span className="composer-picker-icons">×</span>
              <span className="composer-picker-main">
                <span className="composer-picker-title">Clear selection</span>
                <span className="composer-picker-sub">
                  Start from the default branch
                </span>
              </span>
            </button>
          </div>
        ) : null}

        {Boolean(repoPath) && !loading && !error && tab === 'prs' && (
          <div className="composer-picker-section">
            {filteredPrs.length === 0 ? (
              <div className="composer-picker-empty">No open PRs</div>
            ) : (
              filteredPrs.slice(0, 50).map((p) => {
                const occupied = sourceIsOccupied('pr', String(p.number), {
                  title: p.title,
                  url: p.url,
                  headRefName: p.headRefName,
                });
                return (
                <button
                  key={p.number}
                  type="button"
                  className={`composer-picker-row${occupied ? ' is-occupied' : ''}`}
                  disabled={occupied}
                  title={occupied ? 'Already has an active workspace' : undefined}
                  onClick={() => {
                    if (occupied) return;
                    onSelect({
                      kind: 'pr',
                      ref: String(p.number),
                      title: p.title,
                      url: p.url,
                      headRefName: p.headRefName, isCrossRepository: p.isCrossRepository,
                      author: p.author?.login,
                    });
                    if (closeOnSelect) onClose();
                  }}
                >
                  <span className="composer-picker-icons">
                    <span className="picker-logo github" aria-hidden />
                  </span>
                  <span className="composer-picker-main">
                    <span className="composer-picker-title">
                      #{p.number} {p.title}
                    </span>
                    <span className="composer-picker-sub">{p.headRefName}</span>
                  </span>
                  <span className="composer-picker-hint">
                    {occupied ? 'Already open' : <>Select <kbd>↵</kbd></>}
                  </span>
                </button>
                );
              })
            )}
          </div>
        )}

        {Boolean(repoPath) && !loading && !error && tab === 'branches' && (
          <div className="composer-picker-section">
            <button
              type="button"
              className="composer-picker-row"
              onClick={() => {
                onSelect({ kind: 'branch', ref: 'default', title: 'default branch' });
                if (closeOnSelect) onClose();
              }}
            >
              <span className="composer-picker-icons">⎇</span>
              <span className="composer-picker-main">
                <span className="composer-picker-title">default branch</span>
              </span>
              <span className="composer-picker-hint">
                Select <kbd>↵</kbd>
              </span>
            </button>
            {filteredBranches.slice(0, 50).map((b) => {
              const occupied = sourceIsOccupied('branch', b.name);
              return (
              <button
                key={b.name}
                type="button"
                className={`composer-picker-row${occupied ? ' is-occupied' : ''}`}
                disabled={occupied}
                title={occupied ? 'Already has an active workspace' : undefined}
                onClick={() => {
                  if (occupied) return;
                  onSelect({ kind: 'branch', ref: b.name });
                  if (closeOnSelect) onClose();
                }}
              >
                <span className="composer-picker-icons">⎇</span>
                <span className="composer-picker-main">
                  <span className="composer-picker-title">
                    {b.current ? '* ' : ''}
                    {b.name}
                  </span>
                </span>
                <span className="composer-picker-hint">
                  {occupied ? 'Already open' : <>Select <kbd>↵</kbd></>}
                </span>
              </button>
              );
            })}
          </div>
        )}

        {Boolean(repoPath) && !loading && !error && tab === 'issues' && (
          <>
            <div className="create-from-tabs" role="group" aria-label="Issue scope">
              {issueSource === 'linear' ? (
                <>
                  <button
                    type="button"
                    className={ticketScope === 'assigned' ? 'active' : ''}
                    onClick={() => setLinearScope('assigned')}
                  >
                    Assigned to me
                  </button>
                  <button
                    type="button"
                    className={ticketScope === 'unassigned' ? 'active' : ''}
                    onClick={() => setLinearScope('unassigned')}
                  >
                    Unassigned
                  </button>
                  <button
                    type="button"
                    className={ticketScope === 'cycle' ? 'active' : ''}
                    onClick={() => setLinearScope('cycle')}
                  >
                    This cycle
                  </button>
                  <button
                    type="button"
                    className={ticketScope === 'all' ? 'active' : ''}
                    onClick={() => setLinearScope('all')}
                  >
                    All open
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className={ticketScope === 'all' ? 'active' : ''}
                    onClick={() => setTicketScope('all')}
                  >
                    All open
                  </button>
                  <button
                    type="button"
                    className={ticketScope === 'assigned' || ticketScope === 'cycle' ? 'active' : ''}
                    onClick={() => setTicketScope('assigned')}
                  >
                    Assigned to me
                  </button>
                </>
              )}
            </div>
            {showLinearSetup && (
              <div className="composer-picker-section">
                <div className="composer-picker-section-label">Setup</div>
                <button
                  type="button"
                  className="composer-picker-row"
                  onClick={() => {
                    onOpenIssues?.();
                    onClose();
                  }}
                >
                  <span className="composer-picker-icons">
                    <span className="picker-logo linear" aria-hidden />
                  </span>
                  <span className="composer-picker-main">
                    <span className="composer-picker-title">Set up Linear</span>
                    <span className="composer-picker-sub">
                      Showing GitHub Issues until Linear is connected
                    </span>
                  </span>
                  <span className="composer-picker-hint">
                    Open <kbd>↵</kbd>
                  </span>
                </button>
              </div>
            )}
            {showAbleTimeSetup && (
              <div className="composer-picker-section">
                <div className="composer-picker-section-label">Setup</div>
                <button
                  type="button"
                  className="composer-picker-row"
                  onClick={() => {
                    onOpenIssues?.();
                    onClose();
                  }}
                >
                  <span className="composer-picker-icons">
                    <span className="picker-logo abletime" aria-hidden />
                  </span>
                  <span className="composer-picker-main">
                    <span className="composer-picker-title">Set up AbleTime</span>
                    <span className="composer-picker-sub">
                      Showing GitHub Issues until AbleTime is connected
                    </span>
                  </span>
                  <span className="composer-picker-hint">
                    Open <kbd>↵</kbd>
                  </span>
                </button>
              </div>
            )}
            {showAbleTimeCreate && (
              <div className="composer-picker-section">
                <button
                  type="button"
                  className="composer-picker-row"
                  disabled={creatingTask}
                  onClick={() => {
                    const title = query.trim() || 'Untitled work';
                    setCreatingTask(true);
                    void window.sideboard
                      .ensureAbleTimeTask({ title })
                      .then((task) => {
                        onSelect({
                          kind: 'ticket',
                          ref: task.identifier,
                          title: task.title,
                          url: task.url,
                          labels: task.labels,
                          provider: 'abletime',
                          assignee: task.assignee,
                        });
                        if (closeOnSelect) onClose();
                      })
                      .catch((err) => {
                        setError(err instanceof Error ? err.message : String(err));
                      })
                      .finally(() => setCreatingTask(false));
                  }}
                >
                  <span className="composer-picker-icons">
                    <span className="picker-logo abletime" aria-hidden />
                  </span>
                  <span className="composer-picker-main">
                    <span className="composer-picker-title">
                      {creatingTask ? 'Creating AbleTime task…' : 'Create task to track against'}
                    </span>
                    <span className="composer-picker-sub">
                      {query.trim()
                        ? `Uses “${query.trim()}” as the title`
                        : 'Creates a new AbleTime task if one does not already match'}
                    </span>
                  </span>
                </button>
              </div>
            )}
            <div className="composer-picker-section">
              {filteredIssues.length === 0 ? (
                <div className="composer-picker-empty">
                  {issuesUnavailable ?? `No ${issueSourceLabel(issueSource)} issues`}
                </div>
              ) : (
                filteredIssues.slice(0, 50).map((issue) => {
                  const occupied = sourceIsOccupied('ticket', issue.identifier, {
                    title: issue.title,
                    url: issue.url,
                  });
                  return (
                  <button
                    key={issue.id || issue.identifier}
                    type="button"
                    className={`composer-picker-row${occupied ? ' is-occupied' : ''}`}
                    disabled={occupied}
                    title={occupied ? 'Already has an active workspace' : undefined}
                    onClick={() => {
                      if (occupied) return;
                      onSelect({
                        kind: 'ticket',
                        ref: issue.identifier,
                        title: issue.title,
                        url: issue.url,
                        labels: issue.labels,
                        provider: issue.provider,
                        assignee: issue.assignee,
                        cycle: issue.cycle?.name,
                      });
                      if (closeOnSelect) onClose();
                    }}
                  >
                    <span className="composer-picker-icons">
                      <span
                        className={`picker-logo ${issue.provider ?? issueSource}`}
                        aria-hidden
                      />
                    </span>
                    <span className="composer-picker-main">
                      <span className="composer-picker-title">
                        {issue.identifier} {issue.title}
                      </span>
                    </span>
                    <span className="composer-picker-hint">
                      {occupied ? 'Already open' : <>Select <kbd>↵</kbd></>}
                    </span>
                  </button>
                  );
                })
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
