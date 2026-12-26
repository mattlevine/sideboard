import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { findConventionSetup } from './convention-setup.js';
import { hasCursorWorktreeSetup } from './cursor-worktrees.js';
import { parseSettingsText, type ParsedSettings, type RepoSettings, type RunScript } from './settings-parse.js';

export { runsOn, type RepoSettings, type RunMode, type RunScript, type RunSide } from './settings-parse.js';

function parseSettingsFile(
  path: string,
  source: 'sideboard' | 'conductor',
): ParsedSettings | null {
  if (!existsSync(path)) return null;
  return parseSettingsText(readFileSync(path, 'utf8'), source);
}

function mergeRunScripts(base: RunScript[], overlay: RunScript[]): RunScript[] {
  const byName = new Map<string, RunScript>();
  for (const s of base) byName.set(s.name, s);
  for (const s of overlay) byName.set(s.name, s);
  return [...byName.values()];
}

/**
 * Overlay wins for defined scalar fields; run scripts merge by name (overlay wins).
 */
function mergeSettings(
  base: ParsedSettings | null,
  overlay: ParsedSettings | null,
): ParsedSettings | null {
  if (!base) return overlay;
  if (!overlay) return base;

  const prompts = {
    renameBranch: overlay.prompts?.renameBranch ?? base.prompts?.renameBranch,
    createPr: overlay.prompts?.createPr ?? base.prompts?.createPr,
    general: overlay.prompts?.general ?? base.prompts?.general,
    resolveMergeConflicts:
      overlay.prompts?.resolveMergeConflicts ??
      base.prompts?.resolveMergeConflicts,
  };
  const hasPrompts = Boolean(
    prompts.renameBranch ||
      prompts.createPr ||
      prompts.general ||
      prompts.resolveMergeConflicts,
  );

  return {
    source: overlay.source,
    setup: overlay.setup ?? base.setup,
    setupCloud: overlay.setupCloud ?? base.setupCloud,
    macOnly: overlay.macOnly ?? base.macOnly,
    archive: overlay.archive ?? base.archive,
    runMode: overlay.runMode ?? base.runMode,
    filesToCopy: overlay.filesToCopy ?? base.filesToCopy,
    fileIncludeGlobs: overlay.fileIncludeGlobs ?? base.fileIncludeGlobs,
    runScripts: mergeRunScripts(base.runScripts, overlay.runScripts),
    worktreesRoot: overlay.worktreesRoot ?? base.worktreesRoot,
    sharedDirectories: overlay.sharedDirectories ?? base.sharedDirectories,
    editor: overlay.editor ?? base.editor,
    prompts: hasPrompts ? prompts : undefined,
  };
}

function finalizeSettings(parsed: ParsedSettings | null): RepoSettings | null {
  if (!parsed) return null;
  return {
    ...parsed,
    runMode: parsed.runMode ?? 'concurrent',
    runScripts: parsed.runScripts,
  };
}

function familyFiles(
  rootPath: string,
  source: 'sideboard' | 'conductor',
): { toml: string; local: string } {
  const dir = join(rootPath, `.${source}`);
  return {
    toml: join(dir, 'settings.toml'),
    local: join(dir, 'settings.local.toml'),
  };
}

function familyExists(rootPath: string, source: 'sideboard' | 'conductor'): boolean {
  const files = familyFiles(rootPath, source);
  return existsSync(files.toml) || existsSync(files.local);
}

function hasCommittedSettingsToml(rootPath: string): boolean {
  return (
    existsSync(familyFiles(rootPath, 'sideboard').toml) ||
    existsSync(familyFiles(rootPath, 'conductor').toml)
  );
}

/** True if worktree or main repo has `.sideboard/settings.toml` or `.conductor/settings.toml`. */
export function hasWorkspaceSettingsToml(
  worktreePath: string,
  repoPath?: string | null,
): boolean {
  if (hasCommittedSettingsToml(worktreePath)) return true;
  if (
    repoPath &&
    normPath(repoPath) !== normPath(worktreePath) &&
    hasCommittedSettingsToml(repoPath)
  ) {
    return true;
  }
  return false;
}

/** Prefer `.sideboard`, then `.conductor`. */
function detectFamily(rootPath: string): 'sideboard' | 'conductor' | null {
  if (familyExists(rootPath, 'sideboard')) return 'sideboard';
  if (familyExists(rootPath, 'conductor')) return 'conductor';
  return null;
}

function loadCommittedToml(
  rootPath: string,
  source: 'sideboard' | 'conductor',
): ParsedSettings | null {
  return parseSettingsFile(familyFiles(rootPath, source).toml, source);
}

function loadLocalToml(
  rootPath: string,
  source: 'sideboard' | 'conductor',
): ParsedSettings | null {
  return parseSettingsFile(familyFiles(rootPath, source).local, source);
}

/** Any settings.local.toml under .sideboard or .conductor (sideboard wins on conflict). */
function loadAnyLocal(rootPath: string): ParsedSettings | null {
  return mergeSettings(
    loadLocalToml(rootPath, 'conductor'),
    loadLocalToml(rootPath, 'sideboard'),
  );
}

function normPath(p: string): string {
  return p.replace(/\/+$/, '');
}

/**
 * Load settings for a single checkout root.
 * Prefer `.sideboard`, fall back to `.conductor`. Overlay `settings.local.toml`.
 */
export function loadRepoSettings(repoPath: string): RepoSettings | null {
  const family = detectFamily(repoPath);
  if (!family) return null;
  const merged = mergeSettings(
    loadCommittedToml(repoPath, family),
    loadLocalToml(repoPath, family),
  );
  return finalizeSettings(merged);
}

/**
 * Settings for a thread workspace.
 *
 * Scripts always run with cwd = worktree (not the main repo). Config resolution
 * matches Conductor, with inheritance so a worktree snapshot that only defines
 * run scripts still picks up `[scripts] setup` from the main checkout:
 * 1. Committed `settings.toml` from the main repo, then worktree overrides
 * 2. Overlay main-repo `settings.local.toml` (machine-local, applies to all workspaces)
 * 3. Overlay worktree `settings.local.toml` if present
 */
export function loadWorkspaceSettings(
  worktreePath: string,
  repoPath?: string | null,
): RepoSettings | null {
  const wtFamily = detectFamily(worktreePath);
  const repoFamily =
    repoPath && normPath(repoPath) !== normPath(worktreePath)
      ? detectFamily(repoPath)
      : null;

  const wtToml = wtFamily ? loadCommittedToml(worktreePath, wtFamily) : null;
  const repoToml =
    repoPath && repoFamily ? loadCommittedToml(repoPath, repoFamily) : null;

  // Worktree wins on conflict; missing setup / run keys inherit from the repo
  // (including across `.sideboard` vs `.conductor` families).
  let merged: ParsedSettings | null = mergeSettings(repoToml, wtToml);

  // Conductor: project overrides on the main checkout apply to every workspace.
  if (repoPath && normPath(repoPath) !== normPath(worktreePath)) {
    merged = mergeSettings(merged, loadAnyLocal(repoPath));
  }

  // Rare: local overrides inside the worktree itself.
  merged = mergeSettings(merged, loadAnyLocal(worktreePath));

  return finalizeSettings(merged);
}

/** @deprecated use loadRepoSettings */
export function loadConductorSettings(repoPath: string): RepoSettings | null {
  return loadRepoSettings(repoPath);
}

export function hasRepoHook(repoPath: string): boolean {
  return detectFamily(repoPath) !== null;
}

/** True if either the worktree or (optional) main repo has setup/run config. */
export function hasWorkspaceHook(
  worktreePath: string,
  repoPath?: string | null,
): boolean {
  if (hasRepoHook(worktreePath)) return true;
  if (
    repoPath &&
    normPath(repoPath) !== normPath(worktreePath) &&
    hasRepoHook(repoPath)
  ) {
    return true;
  }
  return false;
}

/** @deprecated use hasRepoHook / hasWorkspaceHook */
export function hasConductorHook(
  worktreePath: string,
  repoPath?: string | null,
): boolean {
  return hasWorkspaceHook(worktreePath, repoPath);
}

export function settingsSourceLabel(rootPath: string): string | null {
  const family = detectFamily(rootPath);
  if (!family) return null;
  const files = familyFiles(rootPath, family);
  if (existsSync(files.toml) && existsSync(files.local)) {
    return `.${family}/settings.toml + local`;
  }
  if (existsSync(files.local)) return `.${family}/settings.local.toml`;
  return `.${family}/settings.toml`;
}

/** Label including whether config was found in the worktree vs main repo. */
export function workspaceSettingsSourceLabel(
  worktreePath: string,
  repoPath?: string | null,
): string | null {
  const wt = settingsSourceLabel(worktreePath);
  if (wt) return `${wt} (worktree)`;
  if (repoPath && normPath(repoPath) !== normPath(worktreePath)) {
    const repo = settingsSourceLabel(repoPath);
    if (repo) return `${repo} (main repo)`;
  }
  return null;
}

export interface RepoSetupInfo {
  /** `.sideboard` / `.conductor` settings, Cursor worktrees.json, or a conventional setup script. */
  hasConfig: boolean;
  /** A setup command will run on new worktrees (settings, Cursor json, or script/setup). */
  hasSetupScript: boolean;
  /** Committed `.sideboard/settings.toml` or `.conductor/settings.toml` in worktree or main repo. */
  hasSettingsToml: boolean;
  configLabel: string | null;
  /** `[prompts]` from workspace settings (Create PR / Resolve, etc.). */
  prompts?: RepoSettings['prompts'];
}

/** Setup panel state for a thread worktree (falls back to main repo config). */
export function getRepoSetupInfo(
  worktreePath: string,
  repoPath?: string | null,
): RepoSetupInfo {
  const settings = loadWorkspaceSettings(worktreePath, repoPath);
  const convention = findConventionSetup(worktreePath, repoPath);
  const cursor = hasCursorWorktreeSetup(worktreePath, repoPath);
  const hasSetupScript = Boolean(settings?.setup) || cursor || Boolean(convention);
  let configLabel = workspaceSettingsSourceLabel(worktreePath, repoPath);
  if (!settings?.setup) {
    if (convention) configLabel = convention.source;
    else if (cursor) {
      configLabel = hasCursorWorktreeSetup(worktreePath)
        ? '.cursor/worktrees.json (worktree)'
        : '.cursor/worktrees.json (main repo)';
    }
  }
  return {
    hasConfig: hasWorkspaceHook(worktreePath, repoPath) || cursor || Boolean(convention),
    hasSetupScript,
    hasSettingsToml: hasWorkspaceSettingsToml(worktreePath, repoPath),
    configLabel,
    ...(settings?.prompts ? { prompts: settings.prompts } : {}),
  };
}
