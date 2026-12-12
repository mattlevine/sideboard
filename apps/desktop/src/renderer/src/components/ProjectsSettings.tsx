/**
 * Settings → Projects: the project list, one page per project, and its sub-nav.
 * Everything here applies to one repo; every other Settings page applies to all.
 * Overrides of the default show Changed with a reset (docs/system/conventions.md).
 */
import { useEffect, useRef, useState } from 'react';
import type { ProjectProfilePatch, PublicAppSettings, Workspace } from '@sideboard-ai/core';
import {
  DEFAULT_OUTBOUND_POLICY,
  normalizeOutboundPolicy,
  outboundPolicyFor,
  type OutboundDraftKind,
  type OutboundPolicy,
} from '@sideboard/outbound-autonomy';
import {
  OUTBOUND_DIAL_KINDS,
  OUTBOUND_DIAL_LABELS,
  OUTBOUND_POLICY_LABELS,
  projectDialOverrides,
  projectDialSummary,
  projectEnvPrefix,
} from './project-settings-scope';

/** The autonomy dial: a hint for each choice of each enforced kind. */
const OUTBOUND_HINTS: Record<OutboundDraftKind, Record<OutboundPolicy, string>> = {
  merge: {
    allow: 'Agents merge pull requests without asking, including when an orchestrator tells them to.',
    never: 'Agents never merge, even when you ask. Merge on GitHub yourself.',
    ask: 'A merge you ask for (the Merge button, or typing “merge” in the chat or its orchestrator) goes straight through. A merge an agent starts waits on Needs you with Merge and Don’t merge.',
  },
  post: {
    allow: 'Agents post a ship note after a merge without asking.',
    never: 'Agents record a skip and never post.',
    ask: 'The exact post waits on Needs you with Post and Don’t post. Nothing reaches X until you tap Post.',
  },
  image: {
    allow: 'Agents add screenshots to pull requests without asking.',
    never: 'Agents never upload an image. Pull requests go out with text only.',
    ask: 'The exact images and caption wait on Needs you with Upload and Don’t upload. Nothing reaches GitHub until you tap Upload.',
  },
};

const DEFAULT_LABEL = OUTBOUND_POLICY_LABELS[DEFAULT_OUTBOUND_POLICY];

function OutboundPolicyField({
  kind,
  policy,
  busy,
  onChange,
}: {
  kind: OutboundDraftKind;
  policy: OutboundPolicy;
  busy?: boolean;
  /** A policy sets this kind; `null` returns it to the default. */
  onChange: (policy: OutboundPolicy | null) => void;
}) {
  const overridden = policy !== DEFAULT_OUTBOUND_POLICY;
  return (
    <div className="settings-dial-field">
      <label className="settings-field">
        <span className="settings-dial-label">
          {OUTBOUND_DIAL_LABELS[kind]}
          {overridden ? (
            <span className="settings-override-tag" title="This project differs from the default">
              Changed
            </span>
          ) : null}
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
          {(Object.entries(OUTBOUND_POLICY_LABELS) as Array<[OutboundPolicy, string]>).map(
            ([value, label]) => (
              <option key={value} value={value}>
                {label}
                {overridden && value === DEFAULT_OUTBOUND_POLICY ? ' (default)' : ''}
              </option>
            ),
          )}
        </select>
      </label>
      <p className="settings-hint">
        {OUTBOUND_HINTS[kind][policy]}
        {overridden ? (
          <>
            {' '}
            <button type="button" className="settings-link" disabled={busy} onClick={() => onChange(null)}>
              Reset to {DEFAULT_LABEL}
            </button>
          </>
        ) : null}
      </p>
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
  envKeys,
  busy,
  onSave,
  onOpenNav,
}: {
  workspace: Workspace;
  settings: PublicAppSettings;
  /** This project's `PREFIX_` keys; null when it is not registered (no project env). */
  envKeys: string[] | null;
  busy?: boolean;
  onSave: (patch: ProjectProfilePatch) => void;
  onOpenNav: (nav: 'agents' | 'environment') => void;
}) {
  const profile = settings.projects?.[workspace.path];
  const outbound = profile?.outbound;
  const overrides = projectDialOverrides(profile);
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
      <div className="settings-section settings-section-card">
        <div className="settings-section-title">Autonomy</div>
        <p className="settings-hint">
          What agents in this project may do without asking. Every project starts at {DEFAULT_LABEL}.
          {overrides.length > 0 ? (
            <>
              {' '}
              <button
                type="button"
                className="settings-link"
                disabled={busy}
                onClick={() =>
                  onSave({ outbound: Object.fromEntries(overrides.map((o) => [o.kind, null])) })
                }
              >
                Reset all to {DEFAULT_LABEL}
              </button>
            </>
          ) : null}
        </p>
        {OUTBOUND_DIAL_KINDS.map((kind) => (
          <OutboundPolicyField
            key={kind}
            kind={kind}
            policy={outboundPolicyFor(outbound, kind)}
            busy={busy}
            onChange={(policy) => onSave({ outbound: { [kind]: policy } })}
          />
        ))}
      </div>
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
            Add this project (+ beside Projects in the sidebar) to keep secrets for it. Until
            then its agents use the keys every project shares.
          </p>
        ) : (
          <>
            <p className="settings-hint">
              Keys named <code>{projectEnvPrefix(workspace.name)}…</code> belong to this project.
              Agents save project secrets that way (<code>set_env scope=project</code>).{' '}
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
  projects,
  active,
  activeEnvKeys,
  busy,
  onOpenProject,
  onSave,
  onOpenNav,
}: {
  settings: PublicAppSettings;
  /** Same projects as the sidebar (registered or not). */
  projects: Workspace[];
  active: Workspace | null;
  /** The open project's `PREFIX_` env keys; null when it is not registered. */
  activeEnvKeys: string[] | null;
  busy?: boolean;
  onOpenProject: (path: string) => void;
  onSave: (repoPath: string, patch: ProjectProfilePatch) => void;
  onOpenNav: (nav: 'agents' | 'environment') => void;
}) {
  if (active) {
    return (
      <ProjectPage
        key={active.path}
        workspace={active}
        settings={settings}
        envKeys={activeEnvKeys}
        busy={busy}
        onSave={(patch) => onSave(active.path, patch)}
        onOpenNav={onOpenNav}
      />
    );
  }
  return (
    <div className="settings-body">
      <p className="settings-lead">
        Each project can change its autonomy, context, review label, and secrets. Every other
        page in Settings applies to all projects.
      </p>
      {projects.length === 0 ? (
        <p className="settings-hint">No projects yet. Add one from the sidebar (+ beside Projects).</p>
      ) : (
        <div className="settings-project-list">
          {projects.map((ws) => {
            const overrides = projectDialOverrides(settings.projects?.[ws.path]);
            const changed = overrides.length > 0;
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
                    {projectDialSummary(overrides)}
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

/** Settings nav: Projects, then one row per project (a dot when its autonomy differs). */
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
              {projectDialOverrides(settings.projects?.[ws.path]).length > 0 ? (
                <span className="settings-dot changed" title="Autonomy differs from the default" />
              ) : null}
            </button>
          ))}
        </div>
      )}
    </>
  );
}
