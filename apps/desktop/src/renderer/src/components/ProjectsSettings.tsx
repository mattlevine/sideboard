/**
 * Settings → Projects: the project list, one page per project, and its sub-nav.
 * Everything here applies to one repo; every other Settings page applies to all.
 * Overrides of the default show Changed with a reset (docs/system/conventions.md).
 * The list page also holds the autonomy dial for all projects; a project row
 * names where each value comes from (Changed, From a parent, From all projects).
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { ProjectProfilePatch, PublicAppSettings, Workspace } from '@sideboard-ai/core';
import {
  DEFAULT_OUTBOUND_POLICY,
  normalizeOutboundPolicy,
  type OutboundPoliciesPatch,
  type OutboundPolicy,
} from '@sideboard/outbound-autonomy';
import {
  OUTBOUND_DIAL_LABELS,
  OUTBOUND_POLICY_LABELS,
  allProjectsDial,
  allProjectsReset,
  dialAfter,
  dialOrigin,
  ownProfile,
  projectDial,
  projectDialSummary,
  projectEnvPrefix,
  projectSetsDial,
  samePath,
  type DialKind,
  type DialRow,
} from './project-settings-scope';
import { repoBasename } from '../lib/workspace-chrome';

/** The autonomy dial: a hint for each choice of each enforced kind. */
const OUTBOUND_HINTS: Record<DialKind, Record<OutboundPolicy, string>> = {
  merge: {
    allow: 'Agents merge pull requests without asking, including when an orchestrator tells them to.',
    never: 'Agents never merge, even when you ask. Merge on GitHub yourself.',
    ask: 'A merge you ask for (the Merge button, or typing “merge” in the chat or its orchestrator) goes straight through. A merge an agent starts waits on Needs you with Merge and Don’t merge.',
  },
  post: {
    allow: 'Agents post a ship note to X after a merge, and PR and issue comments, without asking.',
    never: 'Agents never post to X or comment on PRs and issues; they give you the text in chat instead.',
    ask: 'The exact post or comment waits on Needs you. Nothing reaches X, GitHub, Linear, or AbleTime until you answer.',
  },
  image: {
    allow: 'Agents add screenshots to pull requests without asking.',
    never: 'Agents never upload an image. Pull requests go out with text only.',
    ask: 'The exact images and caption wait on Needs you with Upload and Don’t upload. Nothing reaches GitHub until you tap Upload.',
  },
};

const DEFAULT_LABEL = OUTBOUND_POLICY_LABELS[DEFAULT_OUTBOUND_POLICY];

const POLICIES = Object.keys(OUTBOUND_POLICY_LABELS) as OutboundPolicy[];

/** A project or parent repo's display name from its profile key. */
function projectNamer(projects: Workspace[]) {
  return (key: string) => projects.find((ws) => samePath(ws.path, key))?.name ?? repoBasename(key);
}

/**
 * The tag beside a dial row's label: Changed for a choice made on this page
 * (`level`), or From … for a value inherited from a parent or all projects.
 */
function DialSourceTag({ row, level, nameOf }: { row: DialRow; level: DialLevel; nameOf: (key: string) => string }) {
  if (row.source === level) {
    return (
      <span className="settings-override-tag" title="Changed from the default on this page">
        Changed
      </span>
    );
  }
  const origin = dialOrigin(row, nameOf);
  if (!origin) return null;
  return (
    <span className="settings-override-tag inherited" title={`Set ${origin.replace(/^from /, 'in ')}`}>
      {origin.charAt(0).toUpperCase() + origin.slice(1)}
    </span>
  );
}

/** The page a dial card edits: one project (`own`) or all projects (`all`). */
type DialLevel = Extract<DialRow['source'], 'own' | 'all'>;

/**
 * One dial row, showing what core enforces: a choice made on this page
 * (Changed), a parent project's or all projects' (From …), or Ask. Reset
 * clears this page's choice and names what then applies.
 */
function OutboundPolicyField({
  row,
  level,
  resetTo,
  nameOf,
  busy,
  onChange,
}: {
  row: DialRow;
  level: DialLevel;
  /** What a reset resolves to. */
  resetTo: () => DialRow;
  nameOf: (key: string) => string;
  busy?: boolean;
  /** A policy sets this kind; `null` clears this page's choice. */
  onChange: (policy: OutboundPolicy | null) => void;
}) {
  const { kind, policy } = row;
  const reset = row.source === level ? resetTo() : null;
  const resetOrigin = reset ? dialOrigin(reset, nameOf) : '';
  return (
    <div className="settings-dial-field">
      <label className="settings-field">
        <span className="settings-dial-label">
          {OUTBOUND_DIAL_LABELS[kind]}
          <DialSourceTag row={row} level={level} nameOf={nameOf} />
        </span>
        <select
          className="settings-post-policy"
          value={policy}
          disabled={busy}
          onChange={(e) => {
            const next = normalizeOutboundPolicy(e.target.value);
            if (next) onChange(next);
          }}
        >
          {POLICIES.map((value) => (
            <option key={value} value={value}>
              {OUTBOUND_POLICY_LABELS[value]}
            </option>
          ))}
        </select>
      </label>
      <p className="settings-hint">
        {OUTBOUND_HINTS[kind][policy]}
        {reset ? (
          <>
            {' '}
            <button type="button" className="settings-link" disabled={busy} onClick={() => onChange(null)}>
              Reset to {OUTBOUND_POLICY_LABELS[reset.policy]}
              {resetOrigin ? ` (${resetOrigin})` : ''}
            </button>
          </>
        ) : null}
      </p>
    </div>
  );
}

/**
 * The autonomy dial card: a lead, Reset all when more than one kind is set on
 * this page, and one row per kind.
 */
function AutonomyCard({
  title = 'Autonomy',
  lead,
  rows,
  level,
  resetTo,
  nameOf,
  busy,
  onSave,
}: {
  title?: string;
  lead: ReactNode;
  rows: DialRow[];
  level: DialLevel;
  resetTo: (kind: DialKind) => DialRow;
  nameOf: (key: string) => string;
  busy?: boolean;
  onSave: (patch: OutboundPoliciesPatch) => void;
}) {
  const setHere = rows.filter((r) => r.source === level);
  return (
    <div className="settings-section settings-section-card">
      <div className="settings-section-title">{title}</div>
      <p className="settings-hint">
        {lead}
        {setHere.length > 1 ? (
          <>
            {' '}
            <button
              type="button"
              className="settings-link"
              disabled={busy}
              onClick={() => onSave(Object.fromEntries(setHere.map((r) => [r.kind, null])))}
            >
              Reset all
            </button>
          </>
        ) : null}
      </p>
      {rows.map((row) => (
        <OutboundPolicyField
          key={row.kind}
          row={row}
          level={level}
          resetTo={() => resetTo(row.kind)}
          nameOf={nameOf}
          busy={busy}
          onChange={(policy) => onSave({ [row.kind]: policy })}
        />
      ))}
    </div>
  );
}

/** A text field that saves on blur and follows the stored value while not being edited. */
function useBlurDraft(stored: string, save: (next: string) => void) {
  const [draft, setDraft] = useState(stored);
  const focused = useRef(false);
  useEffect(() => {
    if (!focused.current) setDraft(stored);
  }, [stored]);
  return {
    value: draft,
    onFocus: () => {
      focused.current = true;
    },
    onChange: (e: { target: { value: string } }) => setDraft(e.target.value),
    onBlur: () => {
      focused.current = false;
      const next = draft.trim();
      if (next !== stored) save(next);
    },
  };
}

/** Settings → Projects → one project: everything that applies only to this repo. */
function ProjectPage({
  workspace,
  settings,
  nameOf,
  envKeys,
  busy,
  onSave,
  onOpenNav,
}: {
  workspace: Workspace;
  settings: PublicAppSettings;
  nameOf: (key: string) => string;
  /** This project's `PREFIX_` keys; null when it is not registered (no project env). */
  envKeys: string[] | null;
  busy?: boolean;
  onSave: (patch: ProjectProfilePatch) => void;
  onOpenNav: (nav: 'agents' | 'environment') => void;
}) {
  const profiles = settings.projects ?? {};
  const path = workspace.path;
  const profile = ownProfile(profiles, path);
  const defaults = settings.defaults?.outbound;
  const rows = projectDial(profiles, path, defaults);
  const parent = rows.find((r) => r.from)?.from ?? null;
  const accountNotes = settings.defaults?.notes ?? '';
  const notes = useBlurDraft(profile?.notes ?? '', (next) => onSave({ notes: next || null }));
  const reviewLabel = useBlurDraft(profile?.reviewLabel ?? '', (next) =>
    onSave({ reviewLabel: next || null }),
  );
  return (
    <div className="settings-body">
      <p className="settings-lead settings-project-path" title={workspace.path}>
        {workspace.path}
      </p>
      <AutonomyCard
        lead={
          <>
            What agents in this project may do without asking. A kind not changed here follows{' '}
            {parent ? <>{nameOf(parent)}, which this repo is inside, then </> : null}
            All projects.
          </>
        }
        rows={rows}
        level="own"
        resetTo={(kind) => dialAfter(profiles, path, { [kind]: null }, kind, defaults)}
        nameOf={nameOf}
        busy={busy}
        onSave={(outbound) => onSave({ outbound })}
      />
      <div className="settings-section settings-section-card">
        <div className="settings-section-title">Project context</div>
        <p className="settings-hint">
          Agents read this after your account context
          {accountNotes ? (
            <> (“{accountNotes.length > 80 ? `${accountNotes.slice(0, 80)}…` : accountNotes}”)</>
          ) : null}
          .{' '}
          <button type="button" className="settings-link" onClick={() => onOpenNav('agents')}>
            Edit account context
          </button>
        </p>
        <textarea
          className="settings-history-search"
          rows={3}
          maxLength={2000}
          aria-label={`Project context for ${workspace.name}`}
          placeholder="Roles, tickets, and review queues for this repo"
          disabled={busy}
          style={{ marginTop: '0.65rem' }}
          {...notes}
        />
        <label className="settings-field" style={{ marginTop: '0.85rem' }}>
          Ready-for-review label
          <input
            type="text"
            className="settings-history-search"
            maxLength={50}
            placeholder="eng-review"
            spellCheck={false}
            disabled={busy}
            {...reviewLabel}
          />
        </label>
        <p className="settings-hint">
          GitHub label that marks a PR ready for coworkers (sidebar shows this tag). Leave
          empty if this repo does not use a ready-for-review label.
        </p>
      </div>
      <div className="settings-section settings-section-card">
        <div className="settings-section-title">Project environment</div>
        {envKeys == null ? (
          <p className="settings-hint">
            Add this project (+ beside Projects in the sidebar) to name env keys for it with{' '}
            <code>set_env scope=project</code>.
          </p>
        ) : (
          <>
            <p className="settings-hint">
              Keys named <code>{projectEnvPrefix(workspace.name)}…</code> are named for this project
              (<code>set_env scope=project</code>). The prefix keeps names apart; every agent on
              this Mac still receives every saved key.{' '}
              <button type="button" className="settings-link" onClick={() => onOpenNav('environment')}>
                Manage in Environment
              </button>
            </p>
            {envKeys.length === 0 ? (
              <p className="settings-hint" style={{ marginTop: '0.5rem' }}>
                None yet.
              </p>
            ) : (
              <div className="settings-project-env">
                {envKeys.map((key) => (
                  <code key={key} className="settings-env-key">
                    {key}
                  </code>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

export function ProjectsSettings({
  settings,
  loaded,
  projects,
  active,
  activeEnvKeys,
  busy,
  onOpenProject,
  onSave,
  onSaveDefaults,
  onOpenNav,
}: {
  settings: PublicAppSettings;
  /** False until the first settings read lands: editable values wait for the saved profile. */
  loaded: boolean;
  /** Same projects as the sidebar (registered or not). */
  projects: Workspace[];
  active: Workspace | null;
  /** The open project's `PREFIX_` env keys; null when it is not registered. */
  activeEnvKeys: string[] | null;
  busy?: boolean;
  onOpenProject: (path: string) => void;
  onSave: (repoPath: string, patch: ProjectProfilePatch) => void;
  /** Save the autonomy dial for all projects (`defaults.outbound`). */
  onSaveDefaults: (outbound: OutboundPoliciesPatch) => void;
  onOpenNav: (nav: 'agents' | 'environment') => void;
}) {
  const nameOf = projectNamer(projects);
  const defaults = settings.defaults?.outbound;
  if (!loaded) {
    return (
      <div className="settings-body">
        <p className="settings-hint">Loading project settings…</p>
      </div>
    );
  }
  if (active) {
    return (
      <ProjectPage
        key={active.path}
        workspace={active}
        settings={settings}
        nameOf={nameOf}
        envKeys={activeEnvKeys}
        busy={busy}
        onSave={(patch) => onSave(active.path, patch)}
        onOpenNav={onOpenNav}
      />
    );
  }
  return (
    <div className="settings-body">
      <AutonomyCard
        title="Autonomy for all projects"
        lead={
          <>
            What agents may do without asking, in every project. A project’s own choice wins. Every
            kind starts at {DEFAULT_LABEL}; Allow here lets agents in all projects act without asking.
          </>
        }
        rows={allProjectsDial(defaults)}
        level="all"
        resetTo={(kind) => allProjectsReset(defaults, kind)}
        nameOf={nameOf}
        busy={busy}
        onSave={onSaveDefaults}
      />
      <div className="settings-section-title settings-project-list-title">Projects</div>
      <p className="settings-hint settings-project-list-hint">
        Each project can change its autonomy, context, and review label, and names its own env
        keys. Every other page in Settings applies to all projects.
      </p>
      {projects.length === 0 ? (
        <p className="settings-hint">No projects yet. Add one from the sidebar (+ beside Projects).</p>
      ) : (
        <div className="settings-project-list">
          {projects.map((ws) => {
            const rows = projectDial(settings.projects ?? {}, ws.path, defaults);
            const changed = rows.some((r) => r.policy !== DEFAULT_OUTBOUND_POLICY);
            return (
              <button
                key={ws.path}
                type="button"
                className="settings-project-row"
                onClick={() => onOpenProject(ws.path)}
              >
                <span className="settings-project-row-text">
                  <span className="settings-project-row-name">{ws.name}</span>
                  <span className={`settings-project-row-summary${changed ? ' changed' : ''}`}>
                    {projectDialSummary(rows, nameOf)}
                  </span>
                </span>
                <span className="settings-project-row-chevron" aria-hidden>
                  ›
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Settings nav: Projects, then one row per project (a dot when it or a parent sets its autonomy). */
export function ProjectsSettingsNav({
  open,
  settings,
  projects,
  active,
  onOpenList,
  onOpenProject,
}: {
  open: boolean;
  settings: PublicAppSettings;
  projects: Workspace[];
  active: Workspace | null;
  onOpenList: () => void;
  onOpenProject: (path: string) => void;
}) {
  return (
    <>
      <button
        type="button"
        className={`settings-nav-btn${open && !active ? ' active' : ''}`}
        onClick={onOpenList}
      >
        Projects
      </button>
      {open && projects.length > 0 && (
        <div className="settings-nav-sub">
          {projects.map((ws) => (
            <button
              key={ws.path}
              type="button"
              className={`settings-nav-sub-btn${active?.path === ws.path ? ' active' : ''}`}
              title={ws.path}
              onClick={() => onOpenProject(ws.path)}
            >
              <span className="settings-nav-sub-label">{ws.name}</span>
              {projectSetsDial(projectDial(settings.projects ?? {}, ws.path)) ? (
                <span className="settings-dot changed" title="Autonomy set for this project or a parent project" />
              ) : null}
            </button>
          ))}
        </div>
      )}
    </>
  );
}
