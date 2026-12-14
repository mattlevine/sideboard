/**
 * Settings → Projects: the project list, one page per project, and its sub-nav.
 * Everything here applies to one repo; every other Settings page applies to all.
 * Overrides of the default show Changed with a reset (docs/system/conventions.md).
 */
import { useEffect, useRef, useState } from 'react';
import type { ProjectProfilePatch, ProjectProfileSettings, PublicAppSettings, Workspace } from '@sideboard-ai/core';
import { ownProfile, projectEnvPrefix, projectEnvSlug } from './project-settings-scope';

/** One line for the project list: what this project sets for itself, or that it uses the defaults. */
function projectSummary(profile: ProjectProfileSettings | undefined): string {
  const parts = [profile?.notes ? 'Context' : '', profile?.reviewLabel ? `Review label: ${profile.reviewLabel}` : ''].filter(Boolean);
  return parts.length ? parts.join(' · ') : 'No project context';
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
  envSharers,
  busy,
  onSave,
  onOpenNav,
}: {
  workspace: Workspace;
  settings: PublicAppSettings;
  /** This project's `PREFIX_` keys; null when it is not registered (no project env). */
  envKeys: string[] | null;
  /** Other registered projects with the same env prefix: then no agent gets these keys. */
  envSharers: Workspace[];
  busy?: boolean;
  onSave: (patch: ProjectProfilePatch) => void;
  onOpenNav: (nav: 'agents' | 'environment') => void;
}) {
  const profiles = settings.projects ?? {};
  const path = workspace.path;
  const profile = ownProfile(profiles, path);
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
            {!projectEnvSlug(workspace.name.trim()) ? (
              <p className="settings-hint">
                This project's name has no letters or digits, so it has no env prefix. Rename it to
                give it keys of its own; shared keys still reach its agents.
              </p>
            ) : envSharers.length > 0 ? (
              <div className="settings-error" style={{ margin: 0 }}>
                {envSharers.map((p) => p.path).join(', ')} also gets the prefix{' '}
                <code>{projectEnvPrefix(workspace.name)}</code>, so new keys can't be named for this
                project, and Settings saves them as Ambiguous. Rename one of the projects.
              </div>
            ) : (
              <p className="settings-hint">
                Only this project's agents, run scripts, and terminals get keys named{' '}
                <code>{projectEnvPrefix(workspace.name)}…</code> (<code>set_env scope=project</code>).
                Other projects and Global chats do not.{' '}
                <button type="button" className="settings-link" onClick={() => onOpenNav('environment')}>
                  Manage in Environment
                </button>
              </p>
            )}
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
  activeEnvSharers,
  busy,
  onOpenProject,
  onSave,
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
  /** Other registered projects with the open project's env prefix. */
  activeEnvSharers: Workspace[];
  busy?: boolean;
  onOpenProject: (path: string) => void;
  onSave: (repoPath: string, patch: ProjectProfilePatch) => void;
  onOpenNav: (nav: 'agents' | 'environment') => void;
}) {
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
        envKeys={activeEnvKeys}
        envSharers={activeEnvSharers}
        busy={busy}
        onSave={(patch) => onSave(active.path, patch)}
        onOpenNav={onOpenNav}
      />
    );
  }
  return (
    <div className="settings-body">
      <p className="settings-lead settings-project-list-hint">
        Each project can change its context and review label, and names its own env keys. Every
        other page in Settings applies to all projects.
      </p>
      {projects.length === 0 ? (
        <p className="settings-hint">No projects yet. Add one from the sidebar (+ beside Projects).</p>
      ) : (
        <div className="settings-project-list">
          {projects.map((ws) => {
            const profile = ownProfile(settings.projects ?? {}, ws.path);
            return (
              <button
                key={ws.path}
                type="button"
                className="settings-project-row"
                onClick={() => onOpenProject(ws.path)}
              >
                <span className="settings-project-row-text">
                  <span className="settings-project-row-name">{ws.name}</span>
                  <span className={`settings-project-row-summary${profile ? ' changed' : ''}`}>
                    {projectSummary(profile)}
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

/** Settings nav: Projects, then one row per project (a dot when it sets its own context or review label). */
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
              {ownProfile(settings.projects ?? {}, ws.path) ? (
                <span className="settings-dot changed" title="Context or review label set for this project" />
              ) : null}
            </button>
          ))}
        </div>
      )}
    </>
  );
}
