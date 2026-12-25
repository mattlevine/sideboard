import { parse as parseToml } from 'smol-toml';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseDevPreview, type DevPreview } from './dev-preview.js';

/**
 * One `settings.toml` (or `settings.local.toml`) as text into its parts. The
 * Mac reads files (settings.ts); a cloud workspace is handed the text by a
 * process that runs as its agent (cloud/workspace/repo-probe.ts).
 */

export type RunMode = 'concurrent' | 'nonconcurrent';

export interface RunScript {
  name: string;
  command: string;
  default?: boolean;
  /** Lucide-style icon name (Conductor-compatible). */
  icon?: string;
  /** Where the script is available: local, cloud, or both. */
  availableIn?: Array<'local' | 'cloud'>;
  /**
   * How agents should use the allocated port. `window` = Electron (native
   * window is the app). Omit to infer from the command / package.json.
   */
  preview?: DevPreview;
  /** Set by a caller that runs this exact command, not the worktree's (C5). */
  pinned?: boolean;
}

export interface RepoSettings {
  /** Which file family was loaded */
  source: 'sideboard' | 'conductor';
  setup?: string;
  /** `scripts.setup_cloud` (§25.9): runs in a cloud workspace instead of `setup`, never on the Mac. */
  setupCloud?: string;
  /** Hosts only the Mac's network reaches (`[network] mac_only`, §25.9). It informs a cloud agent and opens nothing. */
  macOnly?: string[];
  /** Script run before archive/purge tears down the worktree. */
  archive?: string;
  /** concurrent = multiple workspaces may run scripts; nonconcurrent = one at a time. */
  runMode: RunMode;
  filesToCopy?: string[];
  /** Glob patterns from settings (Conductor file_include_globs). */
  fileIncludeGlobs?: string[];
  runScripts: RunScript[];
  /** Optional override for worktree root (supports ~) */
  worktreesRoot?: string;
  /**
   * Gitignored directories symlinked from the primary checkout into each
   * new worktree (for example `node_modules`). Off unless a repo opts in.
   */
  sharedDirectories?: string[];
  editor?: string;
  /** Conductor-compatible agent prompt overrides from `[prompts]`. */
  prompts?: {
    renameBranch?: string;
    createPr?: string;
    general?: string;
    resolveMergeConflicts?: string;
  };
}

/** Parsed file before defaults / merge finalization. */
export interface ParsedSettings {
  source: 'sideboard' | 'conductor';
  setup?: string;
  /** `scripts.setup_cloud`: Linux setup, used in a cloud workspace instead of `setup`. */
  setupCloud?: string;
  archive?: string;
  /** `[network] mac_only`. */
  macOnly?: string[];
  /** Only set when `scripts.run_mode` is present in the file. */
  runMode?: RunMode;
  filesToCopy?: string[];
  fileIncludeGlobs?: string[];
  runScripts: RunScript[];
  worktreesRoot?: string;
  sharedDirectories?: string[];
  editor?: string;
  prompts?: RepoSettings['prompts'];
}

function expandHome(path: string): string {
  if (path.startsWith('~/') || path === '~') {
    return join(homedir(), path.slice(2));
  }
  return path;
}

export type RunSide = 'local' | 'cloud';

/** A list, or one side as a plain string. Nothing recognised means both sides. */
function parseAvailableIn(raw: unknown): RunSide[] | undefined {
  const list = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw : [];
  const out = list.filter((item): item is RunSide => item === 'local' || item === 'cloud');
  return out.length ? out : undefined;
}

/** Whether a run script is offered and run on this side (§25.9). `local` is the Mac. */
export function runsOn(script: Pick<RunScript, 'availableIn'>, side: RunSide): boolean {
  return !script.availableIn?.length || script.availableIn.includes(side);
}

const HOST_NAME = /^(?=.{1,253}$)[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?)*$/;
const CIDR = /^(\d{1,3}\.){3}\d{1,3}\/\d{1,2}$/;
const MAX_MAC_ONLY = 100;

/**
 * One `mac_only` entry: a host name, `*.` before one for everything under it,
 * or an IPv4 range. A URL or `host:port` is cut to its host, so no path or
 * sign-in written there goes further.
 */
function macOnlyHost(entry: unknown): string | null {
  if (typeof entry !== 'string') return null;
  let text = entry.trim().toLowerCase();
  if (CIDR.test(text)) return text;
  const wildcard = text.startsWith('*.');
  if (wildcard) text = text.slice(2);
  try {
    const host = new URL(text.includes('://') ? text : `http://${text}`).hostname.replace(/\.+$/, '');
    return HOST_NAME.test(host) ? `${wildcard ? '*.' : ''}${host}` : null;
  } catch {
    return null;
  }
}

function parseMacOnly(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = [...new Set(raw.map(macOnlyHost).filter((h): h is string => h !== null))];
  return out.length ? out.slice(0, MAX_MAC_ONLY) : undefined;
}

export function parseSettingsText(
  raw: string,
  source: 'sideboard' | 'conductor',
): ParsedSettings {
  const data = parseToml(raw) as Record<string, unknown>;

  const scripts = (data.scripts ?? {}) as Record<string, unknown>;
  const setup = typeof scripts.setup === 'string' ? scripts.setup : undefined;
  const setupCloud = typeof scripts.setup_cloud === 'string' ? scripts.setup_cloud : undefined;
  const network = data.network as { mac_only?: unknown } | undefined;
  const archive = typeof scripts.archive === 'string' ? scripts.archive : undefined;
  const runMode: RunMode | undefined =
    'run_mode' in scripts
      ? scripts.run_mode === 'nonconcurrent'
        ? 'nonconcurrent'
        : 'concurrent'
      : undefined;

  const filesToCopy: string[] = [];
  const files = data.files as { copy?: string[] } | undefined;
  if (Array.isArray(files?.copy)) {
    filesToCopy.push(...files.copy.map(String));
  }
  const copySection = data['files-to-copy'] as { paths?: string[] } | undefined;
  if (Array.isArray(copySection?.paths)) {
    filesToCopy.push(...copySection.paths.map(String));
  }

  const worktree = data.worktree as { shared_directories?: unknown } | undefined;
  const sharedDirectories = Array.isArray(worktree?.shared_directories)
    ? worktree.shared_directories.map(String).map((item) => item.trim()).filter(Boolean)
    : [];

  const fileIncludeGlobs: string[] = [];
  if (Array.isArray(data.file_include_globs)) {
    fileIncludeGlobs.push(...data.file_include_globs.map(String));
  }
  const filesGlobs = files as { include?: string[]; include_globs?: string[] } | undefined;
  if (Array.isArray(filesGlobs?.include)) {
    fileIncludeGlobs.push(...filesGlobs.include.map(String));
  }
  if (Array.isArray(filesGlobs?.include_globs)) {
    fileIncludeGlobs.push(...filesGlobs.include_globs.map(String));
  }

  const runScripts: RunScript[] = [];
  const run = scripts.run as
    | string
    | Record<
        string,
        {
          command?: string;
          default?: boolean;
          icon?: string;
          available_in?: unknown;
          preview?: unknown;
        }
      >
    | undefined;

  // Legacy single-string scripts.run
  if (typeof run === 'string' && run.trim()) {
    runScripts.push({ name: 'dev', command: run, default: true });
  } else if (run && typeof run === 'object') {
    for (const [name, value] of Object.entries(run)) {
      if (value && typeof value.command === 'string') {
        runScripts.push({
          name,
          command: value.command,
          default: Boolean(value.default),
          icon: typeof value.icon === 'string' ? value.icon : undefined,
          availableIn: parseAvailableIn(value.available_in),
          preview: parseDevPreview(value.preview),
        });
      }
    }
  }

  const worktrees = data.worktrees as { root?: string } | undefined;
  const worktreesRoot =
    typeof worktrees?.root === 'string' ? expandHome(worktrees.root) : undefined;

  const editor =
    typeof (data as { editor?: string }).editor === 'string'
      ? String((data as { editor: string }).editor)
      : undefined;

  const promptsRaw = (data.prompts ?? {}) as Record<string, unknown>;
  const prompts = {
    renameBranch:
      typeof promptsRaw.rename_branch === 'string'
        ? promptsRaw.rename_branch
        : undefined,
    createPr:
      typeof promptsRaw.create_pr === 'string' ? promptsRaw.create_pr : undefined,
    general: typeof promptsRaw.general === 'string' ? promptsRaw.general : undefined,
    resolveMergeConflicts:
      typeof promptsRaw.resolve_merge_conflicts === 'string'
        ? promptsRaw.resolve_merge_conflicts
        : undefined,
  };
  const hasPrompts = Boolean(
    prompts.renameBranch ||
      prompts.createPr ||
      prompts.general ||
      prompts.resolveMergeConflicts,
  );

  return {
    source,
    setup,
    setupCloud,
    archive,
    macOnly: parseMacOnly(network?.mac_only),
    runMode,
    filesToCopy: filesToCopy.length ? filesToCopy : undefined,
    fileIncludeGlobs: fileIncludeGlobs.length ? fileIncludeGlobs : undefined,
    runScripts,
    worktreesRoot,
    sharedDirectories: sharedDirectories.length ? sharedDirectories : undefined,
    editor,
    prompts: hasPrompts ? prompts : undefined,
  };
}
