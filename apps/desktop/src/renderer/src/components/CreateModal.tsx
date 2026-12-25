import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentStatus,
  Thread,
  ThreadAttachment,
  Workspace,
} from '@sideboard-ai/core';
import { retiredDefaultNotice } from '../lib/agent-kind-label';
import { resolveCreateFirstPrompt } from '@sideboard/implied-first-prompt';
import { ORCHESTRATOR_AGENT_KINDS } from '@sideboard/orchestrator-capable';
import {
  applyAutocomplete,
  autocompleteItemsFromQuery,
  ComposerAutocomplete,
  consumeAutocompleteKeyDown,
  getAutocompleteQuery,
  type AutocompleteItem,
  type AutocompleteSkill,
} from './ComposerAutocomplete';
import {
  ComposerAttachmentChips,
  ComposerOptionsToolbar,
  type ComposerDraftOptions,
} from './ComposerOptionsToolbar';
import {
  CreateFromPicker,
  type CreateFromSelection,
} from './CreateFromPicker';
import { CreateProcessingOverlay } from './CreateProcessingOverlay';
import { DictationPermissionDialog } from './DictationPermissionDialog';
import { CreateModalFooterActions } from './CreateModalFooterActions';
import { FloatingMenu } from './FloatingMenu';
import {
  absolutePathsFromFiles,
  buffersFromFiles,
  canAcceptComposerFileDrop,
  preventComposerFileDrag,
  snapshotComposerDrop,
} from '../lib/composer-file-drop';
import { attachmentsFromLargePaste } from '../lib/paste-attachment';
import { GLOBAL_WORKSPACE_ID } from '../lib/global-workspace';
import {
  DEFAULTS_LOAD_ERROR,
  loadOrchestratorDefaults,
  loadThreadDefaults,
} from '../lib/thread-defaults';
import { createModalHasDraft } from '../lib/create-modal-draft';
import { ConfirmDialog } from './ConfirmDialog';
import { useSpeechDictation } from '../lib/use-speech-dictation';
import { CLOUD_NO_PLAN, createInCloud } from '../lib/create-in-cloud';

type Mode = 'create' | 'orchestration';

function coerceOptionsForMode(
  next: ComposerDraftOptions,
  mode: Mode,
): ComposerDraftOptions {
  if (mode !== 'orchestration') return next;
  if ((ORCHESTRATOR_AGENT_KINDS as readonly string[]).includes(next.agent)) {
    return next;
  }
  return { ...next, agent: 'claude', acpHarness: null, model: null };
}

interface Props {
  /** Preselected workspace path (from per-repo +). */
  initialRepoPath?: string | null;
  /** Workspaces already known from the board (threads / app state). */
  knownWorkspaces?: Workspace[];
  initialMode?: 'quick' | 'orchestration';
  /**
   * Sidebar Orchestration +: Orchestration mode creates a top-level
   * orchestrator with the chosen agent and model. Otherwise the goal goes to
   * the Lead.
   */
  newOrchestrator?: boolean;
  /** Open the issue / PR / branch picker immediately (Home Add to Board). */
  initialPickerOpen?: boolean;
  onClose: () => void;
  onCreated: (
    thread: Thread,
    opts?: { stayOpen?: boolean; hasPrompt?: boolean },
  ) => void;
  /**
   * Fired when create starts and the modal will close so progress can move
   * into the chat empty state (non-blocking).
   */
  onCreateStart?: (info: {
    mode: Mode | 'cowboy';
    repoName: string;
    selectionHint: string | null;
  }) => void;
  /** Fired when background create fails after the modal already closed. */
  onCreateFailed?: (message: string) => void;
  /** Called after a workspace is added so the sidebar can refresh. */
  onWorkspacesChanged?: () => void;
  /** Open Settings → Issues (e.g. Linear / AbleTime setup). */
  onOpenIssues?: () => void;
}

function isRealProjectPath(path: string | null | undefined): path is string {
  return Boolean(
    path &&
      path !== '/' &&
      path !== '.' &&
      path !== GLOBAL_WORKSPACE_ID,
  );
}

function dedupeWorkspaces(list: Workspace[]): Workspace[] {
  const byPath = new Map<string, Workspace>();
  for (const w of list) {
    if (!isRealProjectPath(w?.path)) continue;
    byPath.set(w.path, w);
  }
  return [...byPath.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function firstProjectPath(
  list: Workspace[],
  preferred?: string | null,
): string {
  if (isRealProjectPath(preferred) && list.some((w) => w.path === preferred)) {
    return preferred;
  }
  return list[0]?.path ?? '';
}

const DEFAULTS_NOT_LOADED_NOTE = `${DEFAULTS_LOAD_ERROR} Check the agent options before you create.`;

const DEFAULT_OPTIONS: ComposerDraftOptions = {
  agent: 'claude',
  model: null,
  effort: 'high',
  fast: false,
  planMode: false,
  autonomy: 'full',
};

function selectionLabel(sel: CreateFromSelection | null): string {
  if (!sel) return 'Create from…';
  if (sel.kind === 'pr') return `PR #${sel.ref}${sel.title ? ` — ${sel.title}` : ''}`;
  if (sel.kind === 'ticket') return `${sel.ref}${sel.title ? ` — ${sel.title}` : ''}`;
  if (sel.ref === 'default') return 'default branch';
  return sel.ref;
}

export function CreateModal({
  initialRepoPath = null,
  knownWorkspaces = [],
  initialMode = 'quick',
  newOrchestrator = false,
  initialPickerOpen = false,
  onClose,
  onCreated,
  onCreateStart,
  onCreateFailed,
  onWorkspacesChanged,
  onOpenIssues,
}: Props) {
  const [mode, setMode] = useState<Mode>(
    initialMode === 'orchestration' ? 'orchestration' : 'create',
  );
  const [workspaces, setWorkspaces] = useState<Workspace[]>(() =>
    dedupeWorkspaces(knownWorkspaces),
  );
  const [repoPath, setRepoPath] = useState(() =>
    firstProjectPath(dedupeWorkspaces(knownWorkspaces), initialRepoPath),
  );
  const [options, setOptions] = useState<ComposerDraftOptions>(DEFAULT_OPTIONS);
  const [attachments, setAttachments] = useState<ThreadAttachment[]>([]);
  const [statuses, setStatuses] = useState<AgentStatus[]>([]);
  const [agentsLoaded, setAgentsLoaded] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(
    () => initialPickerOpen && initialMode !== 'orchestration',
  );
  const [repoMenuOpen, setRepoMenuOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [selection, setSelection] = useState<CreateFromSelection | null>(null);
  const [linearConnected, setLinearConnected] = useState(false);
  const [abletimeConnected, setAbletimeConnected] = useState(false);
  const [prompt, setPrompt] = useState('');
  const [goal, setGoal] = useState('');
  const [createMore, setCreateMore] = useState(false);
  const [cowboyAllowed, setCowboyAllowed] = useState(false);
  const [cowboy, setCowboy] = useState(false);
  /** Where: This Mac or Cloud (self-hosted-cloud.md §9.4), only once this Mac has approved a cloud host. */
  const [cloudAllowed, setCloudAllowed] = useState(false);
  const [where, setWhere] = useState<'mac' | 'cloud'>('mac');
  const [busy, setBusy] = useState(false);
  const dictation = useSpeechDictation({
    getValue: () => (mode === 'orchestration' ? goal : prompt),
    setValue: (next) => {
      if (mode === 'orchestration') setGoal(next);
      else setPrompt(next);
    },
    resetKey: mode,
    disabled: busy,
  });
  const [createDragOver, setCreateDragOver] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** A finished cloud create: said once, in the hint color, not as an error. */
  const [notice, setNotice] = useState<string | null>(null);
  /** Set when the saved default agent is one Sideboard no longer launches. */
  const [retiredDefault, setRetiredDefault] = useState<string | null>(null);
  const [discardOpen, setDiscardOpen] = useState(false);

  const repoBtnRef = useRef<HTMLButtonElement>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const acOpenRef = useRef(false);
  const [skills, setSkills] = useState<AutocompleteSkill[]>([]);
  const [cursor, setCursor] = useState(0);
  const [acIndex, setAcIndex] = useState(0);
  const [acSuppressed, setAcSuppressed] = useState(false);

  const selectedWorkspace = useMemo(
    () => workspaces.find((w) => w.path === repoPath) ?? null,
    [workspaces, repoPath],
  );
  const repoName =
    mode === 'orchestration'
      ? 'Orchestration'
      : selectedWorkspace?.name ||
        (repoPath ? repoPath.split('/').filter(Boolean).pop() : '') ||
        'Select project';

  async function refreshWorkspaces(preferred?: string | null) {
    // The registered list already includes projects discovered from chats,
    // and it leaves removed projects removed. Re-adding every archived chat's
    // repo here cleared that removal.
    let listed: Workspace[] = [];
    try {
      const fromMain = await window.sideboard.listWorkspaces();
      if (Array.isArray(fromMain)) listed = fromMain;
    } catch (err) {
      console.error('listWorkspaces failed', err);
      listed = knownWorkspaces;
    }

    const list = dedupeWorkspaces(listed);
    setWorkspaces(list);
    setRepoPath((current) => firstProjectPath(list, preferred ?? current));
    return list;
  }

  useEffect(() => {
    setAgentsLoaded(false);
    void window.sideboard
      .detectAgents()
      .then(setStatuses)
      .catch(() => setStatuses([]))
      .finally(() => setAgentsLoaded(true));
    void refreshWorkspaces(initialRepoPath);
    void (
      initialMode === 'orchestration' ? loadOrchestratorDefaults() : loadThreadDefaults()
    ).then((defaults) => {
      setOptions((prev) =>
        coerceOptionsForMode(
          {
            ...prev,
            agent: defaults.agent,
            acpHarness: defaults.agent === 'acp' ? (defaults.acpHarness ?? 'copilot') : null,
            model: defaults.model,
            effort: defaults.effort,
            fast: defaults.fast,
            autonomy: defaults.autonomy,
          },
          initialMode === 'orchestration' ? 'orchestration' : 'create',
        ),
      );
    })
      // Prefill only: keep the chips, but say they are not the person's defaults before Create.
      .catch(() => setError(DEFAULTS_NOT_LOADED_NOTE));
    void window.sideboard
      .getAppSettings()
      .then((s) => {
        setLinearConnected(Boolean(s.integrations?.hasLinearApiKey));
        setAbletimeConnected(Boolean(s.integrations?.hasAbleTimeToken));
        const retired = s.defaults?.retiredDefaultAgent;
        setRetiredDefault(retired ? retiredDefaultNotice(retired, 'claude') : null);
        const allowed = Boolean(s.advanced?.cowboyMode);
        setCowboyAllowed(allowed);
        setCowboy(false);
        setWhere('mac');
      })
      .catch(() => {
        setLinearConnected(false);
        setAbletimeConnected(false);
      });
    void Promise.resolve(window.sideboard.getCloudStack?.())
      .then((stack) => setCloudAllowed(Boolean(stack?.approved)))
      .catch(() => setCloudAllowed(false));
  }, [initialRepoPath]);

  useEffect(() => {
    setSelection(null);
    setPickerOpen(false);
  }, [repoPath]);

  useEffect(() => {
    let cancelled = false;
    void window.sideboard
      .listSkillsForRepo(repoPath)
      .then((list) => {
        if (!cancelled) setSkills(list);
      })
      .catch(() => {
        if (!cancelled) setSkills([]);
      });
    return () => {
      cancelled = true;
    };
  }, [repoPath]);

  const hasDraft = createModalHasDraft({
    mode,
    prompt,
    goal,
    attachmentCount: attachments.length,
    hasSelection: Boolean(selection),
  });

  const requestClose = useCallback(
    (fromBackdrop = false) => {
      if (busy) return;
      if (pickerOpen || repoMenuOpen || moreMenuOpen) return;
      if (!hasDraft) {
        onClose();
        return;
      }
      // Accidental click on the dimmed chrome must not wipe the composer.
      if (fromBackdrop) return;
      setDiscardOpen(true);
    },
    [busy, hasDraft, moreMenuOpen, onClose, pickerOpen, repoMenuOpen],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'u') {
        e.preventDefault();
        void window.sideboard.pickFiles().then((files) => {
          if (files.length) setAttachments((prev) => [...prev, ...files]);
        });
        return;
      }
      if (e.key === 'Escape') {
        if (acOpenRef.current) return;
        if (pickerOpen || repoMenuOpen || moreMenuOpen || discardOpen) return;
        e.preventDefault();
        requestClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [discardOpen, moreMenuOpen, pickerOpen, repoMenuOpen, requestClose]);

  const agentStatus = statuses.find((s) =>
    options.agent === 'acp'
      ? s.agent === 'acp' && s.acpHarness === (options.acpHarness ?? 'copilot')
      : s.agent === options.agent,
  );
  /** Where: Cloud runs the harness on the cloud host, so this Mac's sign-in for it does not gate Create. */
  const inCloud = where === 'cloud' && cloudAllowed && mode !== 'orchestration';
  const agentOk = inCloud || Boolean(agentStatus?.installed && agentStatus.authenticated);

  async function addWorkspace() {
    setError(null);
    setRepoMenuOpen(false);
    setMoreMenuOpen(false);
    const picked = await window.sideboard.pickRepoPath();
    if (!picked) return;
    try {
      await window.sideboard.addWorkspace(picked);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    await refreshWorkspaces(picked);
    onWorkspacesChanged?.();
  }

  function patchOptions(patch: Partial<ComposerDraftOptions>) {
    setOptions((prev) => coerceOptionsForMode({ ...prev, ...patch }, mode));
  }

  function setModeAndCoerce(next: Mode) {
    setMode(next);
    if (next === 'orchestration') setCowboy(false);
    void (next === 'orchestration' ? loadOrchestratorDefaults() : loadThreadDefaults()).then(
      (defaults) => {
        setOptions((prev) =>
          coerceOptionsForMode(
            {
            ...prev,
            agent: defaults.agent,
            acpHarness: defaults.agent === 'acp' ? (defaults.acpHarness ?? 'copilot') : null,
            model: defaults.model,
            effort: defaults.effort,
            fast: defaults.fast,
            autonomy: defaults.autonomy,
          },
          next,
          ),
        );
      },
    ).catch(() => setError(DEFAULTS_NOT_LOADED_NOTE));
  }

  function resetDraft() {
    setPrompt('');
    setGoal('');
    setCursor(0);
    setSelection(null);
    setAttachments([]);
    setError(null);
    setCowboy(false);
    requestAnimationFrame(() => textareaRef.current?.focus());
  }

  async function submit() {
    const dictated = await dictation.stop();
    if (mode !== 'orchestration' && !repoPath) {
      setError('Add a project first');
      return;
    }
    if (mode === 'orchestration' && !goal.trim()) {
      setError('Describe the orchestration goal');
      return;
    }
    setError(null);
    setNotice(null);

    if (inCloud) {
      setBusy(true);
      const made = await createInCloud({ repoPath, selection, prompt: dictated ?? prompt, agent: options.agent, attachments: attachments.length, planMode: options.planMode, autonomy: options.autonomy });
      setBusy(false);
      // A refusal keeps the draft; only a create that carried it clears it.
      if (!made.ok) return void setError(made.error);
      setNotice(made.notice);
      resetDraft();
      return;
    }

    const selectionHint = selection
      ? selection.kind === 'pr'
        ? `PR #${selection.ref}`
        : selection.kind === 'ticket'
          ? selection.ref
          : selection.ref === 'default'
            ? 'default branch'
            : selection.ref
      : null;
    const firstPrompt =
      mode === 'orchestration' ? (dictated ?? goal).trim() : (dictated ?? prompt).trim();
    const hasPrompt = Boolean(
      firstPrompt ||
        (mode !== 'orchestration' &&
          !cowboy &&
          resolveCreateFirstPrompt({
            sourceType: selection?.kind === 'ticket' ? 'ticket' : 'branch',
            prompt: firstPrompt,
          })),
    );

    // Move progress into the chat empty state instead of blocking the modal,
    // unless "create more" keeps the dialog open.
    const moveToChat = !createMore;
    if (moveToChat) {
      onCreateStart?.({
        mode: cowboy ? 'cowboy' : mode,
        repoName,
        selectionHint: cowboy ? 'on main' : selectionHint,
      });
      onClose();
    } else {
      setBusy(true);
    }

    try {
      const draft = {
        agent: options.agent,
        ...(options.agent === 'acp' ? { acpHarness: options.acpHarness ?? 'copilot' } : {}),
        autonomy: options.autonomy,
        model: options.model,
        effort: options.effort,
        fast: options.fast,
        planMode: options.planMode,
        attachments,
      };

      if (mode === 'orchestration') {
        const t = await window.sideboard.startOrchestration({
          goal: goal.trim(),
          ...draft,
          ...(newOrchestrator ? { newOrchestrator: true } : {}),
        });
        if (createMore) {
          onCreated(t, { stayOpen: true, hasPrompt });
          resetDraft();
        } else {
          onCreated(t, { hasPrompt });
        }
        return;
      }

      let sourceType: 'branch' | 'pr' | 'ticket' = 'branch';
      let sourceRef = 'default';
      let title: string | undefined;
      let createAttachments = [...attachments];


      if (cowboy) {
        sourceType = 'branch';
        sourceRef = 'default';
      } else if (selection) {
        if (selection.kind === 'pr') {
          sourceType = 'pr';
          sourceRef = selection.ref;
          title = selection.title;
        } else if (selection.kind === 'ticket') {
          sourceType = 'ticket';
          sourceRef = selection.ref;
          title = selection.title;
          createAttachments = [
            ...createAttachments,
            {
              id: crypto.randomUUID(),
              name: selection.ref,
              kind: 'issue',
              content: [
                `Linked issue: ${selection.ref} — ${selection.title}`,
                selection.url ? `URL: ${selection.url}` : null,
              ]
                .filter(Boolean)
                .join('\n'),
            },
          ];
        } else {
          sourceType = 'branch';
          sourceRef = selection.ref;
        }
      }

      const t = await window.sideboard.createThread({
        sourceType,
        sourceRef,
        repoPath,
        title,
        prompt: prompt.trim() || undefined,
        cowboy: cowboy || undefined,
        ...draft,
        attachments: createAttachments,
      });
      if (createMore) {
        onCreated(t, { stayOpen: true, hasPrompt });
        resetDraft();
      } else {
        onCreated(t, { hasPrompt });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (moveToChat) {
        onCreateFailed?.(message);
      } else {
        setError(message);
      }
    } finally {
      setBusy(false);
    }
  }

  const promptValue = mode === 'orchestration' ? goal : prompt;
  const setPromptValue = mode === 'orchestration' ? setGoal : setPrompt;
  const acQuery = useMemo(
    () => getAutocompleteQuery(promptValue, cursor),
    [promptValue, cursor],
  );
  const acItems: AutocompleteItem[] = useMemo(
    () =>
      autocompleteItemsFromQuery(acQuery, {
        suppressed: acSuppressed,
        skills,
      }),
    [acQuery, acSuppressed, skills],
  );
  acOpenRef.current = acItems.length > 0;

  useEffect(() => {
    setAcIndex(0);
    setAcSuppressed(false);
  }, [acQuery?.kind, acQuery?.query]);

  function pickAutocomplete(item: AutocompleteItem) {
    if (!acQuery) return;
    const next = applyAutocomplete(promptValue, acQuery.start, acQuery.end, item.insert);
    setPromptValue(next.value);
    setCursor(next.cursor);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(next.cursor, next.cursor);
    });
  }

  const canSubmit =
    !busy &&
    agentsLoaded &&
    agentOk &&
    (mode === 'orchestration'
      ? Boolean(goal.trim())
      : Boolean(repoPath));

  async function attachDroppedFiles(files: File[]) {
    if (busy || files.length === 0) return;
    // Always read bytes — macOS screenshot thumbnails have a TemporaryItems
    // path that disappears before the worktree exists.
    const buffers = await buffersFromFiles(files, { includePathed: true });
    const staged =
      buffers.length > 0
        ? await window.sideboard.attachmentsFromBuffers(buffers)
        : await window.sideboard.attachmentsFromPaths(
            absolutePathsFromFiles(files),
          );
    if (staged.length) setAttachments((prev) => [...prev, ...staged]);
  }

  return (
    <>
    <div
      className="modal-backdrop"
      onClick={() => requestClose(true)}
    >
      <div
        className={`modal create-modal${busy ? ' is-creating' : ''}${createDragOver ? ' drag-over' : ''}`}
        role="dialog"
        aria-label="New workspace"
        aria-busy={busy}
        onClick={(e) => e.stopPropagation()}
        onDragEnter={(e) => {
          if (!preventComposerFileDrag(e)) return;
          setCreateDragOver(true);
        }}
        onDragLeave={(e) => {
          const next = e.relatedTarget as Node | null;
          if (next && e.currentTarget.contains(next)) return;
          setCreateDragOver(false);
        }}
        onDragOver={(e) => {
          if (!canAcceptComposerFileDrop(e.dataTransfer)) return;
          e.preventDefault();
          e.stopPropagation();
          e.dataTransfer.dropEffect = 'copy';
          if (!createDragOver) setCreateDragOver(true);
        }}
        onDrop={(e) => {
          if (!preventComposerFileDrag(e)) return;
          setCreateDragOver(false);
          const snap = snapshotComposerDrop(e.dataTransfer);
          requestAnimationFrame(() => textareaRef.current?.focus());
          void attachDroppedFiles(snap.files).catch((err) => {
            setError(err instanceof Error ? err.message : String(err));
          });
        }}
      >
        {busy ? (
          <CreateProcessingOverlay
            mode={cowboy ? 'cowboy' : mode}
            repoName={repoName}
            selectionHint={
              cowboy
                ? 'on main'
                : selection
                ? selection.kind === 'pr'
                  ? `PR #${selection.ref}`
                  : selection.kind === 'ticket'
                    ? selection.ref
                    : selection.ref === 'default'
                      ? 'default branch'
                      : selection.ref
                : null
            }
          />
        ) : null}

        <div className={`create-modal-content${busy ? ' veiled' : ''}`}>
        <div className="create-header">
          <div className="create-header-left">
            <button
              ref={repoBtnRef}
              type="button"
              className="create-repo-trigger"
              disabled={busy}
              onClick={() => {
                setMoreMenuOpen(false);
                setRepoMenuOpen((v) => !v);
              }}
            >
              <span className="workspace-glyph" aria-hidden />
              <span className="create-repo-name">{repoName}</span>
              <span className="create-from-chevron">▾</span>
            </button>
            <button
              ref={moreBtnRef}
              type="button"
              className="create-icon-btn"
              title="More"
              aria-label="More options"
              onClick={() => {
                setRepoMenuOpen(false);
                setMoreMenuOpen((v) => !v);
              }}
            >
              ···
            </button>
            <FloatingMenu
              open={repoMenuOpen}
              onClose={() => setRepoMenuOpen(false)}
              anchorRef={repoBtnRef}
              align="left"
              placement="down"
              minWidth={240}
            >
              {workspaces.length === 0 ? (
                <div className="menu-section">No projects yet</div>
              ) : (
                workspaces.map((w) => (
                  <button
                    key={w.path}
                    type="button"
                    className={w.path === repoPath ? 'selected' : ''}
                    onClick={() => {
                      setRepoPath(w.path);
                      setPickerOpen(false);
                      setRepoMenuOpen(false);
                    }}
                  >
                    <span>
                      {w.path === repoPath ? '✓ ' : ''}
                      {w.name}
                    </span>
                  </button>
                ))
              )}
              <div className="menu-section">Projects</div>
              <button type="button" onClick={() => void addWorkspace()}>
                <span>Add project…</span>
              </button>
            </FloatingMenu>
            <FloatingMenu
              open={moreMenuOpen}
              onClose={() => setMoreMenuOpen(false)}
              anchorRef={moreBtnRef}
              align="left"
              placement="down"
              minWidth={220}
            >
              <button
                type="button"
                className={mode === 'create' ? 'selected' : ''}
                onClick={() => {
                  setModeAndCoerce('create');
                  setMoreMenuOpen(false);
                }}
              >
                <span>{mode === 'create' ? '✓ ' : ''}New workspace</span>
              </button>
              <button
                type="button"
                className={mode === 'orchestration' ? 'selected' : ''}
                onClick={() => {
                  setModeAndCoerce('orchestration');
                  setMoreMenuOpen(false);
                }}
              >
                <span>{mode === 'orchestration' ? '✓ ' : ''}Orchestration</span>
              </button>
              {cloudAllowed ? (
                <>
                  <div className="menu-section">Where</div>
                  {(['mac', 'cloud'] as const).map((w) => (
                    <button
                      key={w}
                      type="button"
                      className={where === w ? 'selected' : ''}
                      disabled={mode === 'orchestration'}
                      onClick={() => {
                        setWhere(w);
                        if (w === 'cloud') setCowboy(false);
                        setMoreMenuOpen(false);
                      }}
                    >
                      <span>{where === w ? '✓ ' : ''}{w === 'mac' ? 'This Mac' : 'Cloud'}</span>
                    </button>
                  ))}
                </>
              ) : null}
              {cowboyAllowed && where !== 'cloud' ? (
                <button
                  type="button"
                  className={cowboy ? 'selected' : ''}
                  disabled={mode === 'orchestration'}
                  onClick={() => {
                    setCowboy((v) => {
                      const next = !v;
                      if (next) setSelection(null);
                      return next;
                    });
                    setMoreMenuOpen(false);
                  }}
                >
                  <span>{cowboy ? '✓ ' : ''}Cowboy (work on main)</span>
                </button>
              ) : null}
              <div className="menu-section">Projects</div>
              <button type="button" onClick={() => void addWorkspace()}>
                <span>Add project…</span>
              </button>
            </FloatingMenu>
          </div>

          <div className="create-header-right">
            <button
              type="button"
              className="create-from-trigger"
              disabled={!repoPath || mode === 'orchestration' || cowboy || busy}
              onClick={() => setPickerOpen(true)}
            >
              <span className="composer-picker-icons" aria-hidden>
                <span className="picker-logo github tiny" />
                {linearConnected ? <span className="picker-logo linear tiny" /> : null}
                {abletimeConnected ? <span className="picker-logo abletime tiny" /> : null}
              </span>
              <span className="create-from-label">
                {cowboy ? 'on main' : selectionLabel(selection)}
              </span>
              <span className="create-from-chevron">▾</span>
            </button>
            <button
              type="button"
              className="create-icon-btn"
              title="Close"
              aria-label="Close"
              disabled={busy}
              onClick={() => requestClose()}
            >
              ×
            </button>
          </div>
        </div>

        <div
          className={`create-body${createDragOver ? ' drag-over' : ''}`}
        >
          {inCloud && (
            <div className="composer-plan-banner">
              Cloud (preview): a new workspace on your cloud host from the pushed branch, with this prompt as its first message. Claude or Codex only; attachments, local changes, chats and env stay on this Mac.
            </div>
          )}
          {cowboy && mode !== 'orchestration' && (
            <div className="composer-plan-banner">
              Cowboy mode edits the project folder on the default branch and can push
              there. Archive will not delete the folder.
            </div>
          )}
          {options.planMode && (
            <div className="composer-plan-banner">
              {inCloud ? CLOUD_NO_PLAN : 'Plan mode stays on until you turn it off (no file edits).'}
            </div>
          )}
          <ComposerAttachmentChips
            attachments={attachments}
            onRemove={(id) =>
              setAttachments((prev) => prev.filter((a) => a.id !== id))
            }
          />
          <div className="create-composer-wrap">
            {acItems.length > 0 && (
              <ComposerAutocomplete
                items={acItems}
                activeIndex={Math.min(acIndex, acItems.length - 1)}
                onHover={setAcIndex}
                onPick={pickAutocomplete}
              />
            )}
            <textarea
              ref={textareaRef}
              className="create-composer-input"
              value={promptValue}
              onChange={(e) => {
                setPromptValue(e.target.value);
                setCursor(e.target.selectionStart);
              }}
              onSelect={(e) => setCursor(e.currentTarget.selectionStart)}
              onClick={(e) => setCursor(e.currentTarget.selectionStart)}
              onKeyUp={(e) => setCursor(e.currentTarget.selectionStart)}
              rows={5}
              autoFocus
              disabled={busy}
              readOnly={busy}
              placeholder={
                mode === 'orchestration'
                  ? 'Coordination goal across threads…'
                  : cowboy
                    ? 'What are you changing on main?'
                    : selection?.kind === 'ticket'
                      ? 'Optional — leave blank to resolve the issue'
                      : 'What do you want to work on? Type / for skills'
              }
              onPaste={(e) => {
                if (busy) return;
                const pasted = e.clipboardData?.files;
                if (pasted && pasted.length > 0) {
                  e.preventDefault();
                  void attachDroppedFiles(Array.from(pasted)).catch((err) => {
                    setError(err instanceof Error ? err.message : String(err));
                  });
                  return;
                }
                void attachmentsFromLargePaste(e, attachments)
                  .then((files) => {
                    if (files?.length) setAttachments((prev) => [...prev, ...files]);
                  })
                  .catch((err) => {
                    setError(err instanceof Error ? err.message : String(err));
                  });
              }}
              onKeyDown={(e) => {
                if (busy) return;
                if (
                  consumeAutocompleteKeyDown(e, {
                    items: acItems,
                    activeIndex: acIndex,
                    onIndex: setAcIndex,
                    onPick: pickAutocomplete,
                    onSuppress: () => setAcSuppressed(true),
                  })
                ) {
                  e.stopPropagation();
                  return;
                }
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  if (canSubmit) void submit();
                }
              }}
            />
          </div>
        </div>

        {(agentsLoaded && !agentOk) || error || notice || retiredDefault ? (
          <div className="create-errors">
            {retiredDefault && mode !== 'orchestration' && (
              <p className="create-notice">{retiredDefault}</p>
            )}
            {agentsLoaded && !agentOk && (
              <p>{agentStatus?.reason ?? 'Agent unavailable'}</p>
            )}
            {error ? <p>{error}</p> : notice ? <p className="create-notice">{notice}</p> : null}
          </div>
        ) : null}

        <div className="create-footer">
          <ComposerOptionsToolbar
            options={options}
            attachments={attachments}
            onPatchOptions={patchOptions}
            onAttachmentsChange={setAttachments}
            repoPath={repoPath || undefined}
            menuPlacement="auto"
            variant="create"
            allowedAgents={
              mode === 'orchestration' ? ORCHESTRATOR_AGENT_KINDS : undefined
            }
            rightSlot={
              <CreateModalFooterActions
                dictation={dictation}
                busy={busy}
                createMore={createMore}
                onToggleCreateMore={() => setCreateMore((v) => !v)}
                canSubmit={canSubmit}
                onSubmit={() => void submit()}
              />
            }
          />
        </div>
        </div>
      </div>

      <CreateFromPicker
        open={pickerOpen && !busy}
        repoPath={repoPath}
        linearConnected={linearConnected}
        hasSelection={Boolean(selection)}
        onClose={() => setPickerOpen(false)}
        onSelect={setSelection}
        onClear={() => setSelection(null)}
        onOpenIssues={onOpenIssues}
      />
    </div>
    <DictationPermissionDialog error={dictation.error} onDismiss={dictation.clearError} />
    {discardOpen ? (
      <ConfirmDialog
        title="Discard draft?"
        message="This composer has text, files, or a selected issue. Close and lose it?"
        confirmLabel="Discard"
        cancelLabel="Keep writing"
        onCancel={() => setDiscardOpen(false)}
        onConfirm={() => {
          setDiscardOpen(false);
          onClose();
        }}
      />
    ) : null}
    </>
  );
}
