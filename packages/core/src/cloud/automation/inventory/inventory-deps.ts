/**
 * What the inventory asks of this Mac, in one place: the automation, its chats,
 * the keys and connections it has, and what the person's cloud already holds.
 */
import { execFile } from 'node:child_process';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';
import { parseRemoteRepo } from '../../../git/remote-forge.js';
import { getSchedule } from '../../../store/schedules.js';
import { loadAppSettings } from '../../../store/app-settings.js';
import { listMcpServers } from '../../../store/mcp-servers.js';
import type { ScheduledTask } from '../../../store/schedule-types.js';
import { findThreadByRef, readThread } from '../../../store/thread-store.js';
import type { Thread } from '../../../types/thread.js';
import { cloudCandidates } from '../../mac-candidates.js';
import { cloudMcpServers } from '../../mac-mcp.js';
import { readPushed } from '../../mac-pushed-state.js';
import { mcpItemId } from '../../mcp-item.js';
import { macCloudDir } from '../../mac-state.js';
import { macHome, privateDirs } from '../mac-grant.js';
import { claudeInventoryAgent, type InventoryAgent } from './agent-pass.js';

const exec = promisify(execFile);

export interface SharedServer {
  id: string;
  name: string;
  /** Already in the person's cloud. */
  shared: boolean;
}

export interface InventoryDeps {
  home: string;
  privateDirs: string[];
  task: (id: string) => ScheduledTask | null;
  chat: (id: string) => Thread | null;
  agent: InventoryAgent;
  /** Values held here as keys, to find in a file's contents. */
  knownKeys: () => string[];
  /** Names of the environment keys saved here. */
  savedKeyNames: () => string[];
  connected: () => { supabase: boolean; vercel: boolean };
  /** Names of the project's keys marked cloud-only and already in the cloud. */
  cloudKeys: (repoPath: string) => string[];
  mcpServers: () => SharedServer[];
  /** `owner/name` of the project's GitHub origin; null when it has none. */
  repoOf: (repoPath: string) => Promise<string | null>;
  /** Of `paths` under the checkout, those git has exactly as they are. */
  unchangedInGit: (repoPath: string, paths: string[]) => Promise<Set<string>>;
}

async function repoOf(repoPath: string): Promise<string | null> {
  try {
    const { stdout } = await exec('git', ['-C', repoPath, 'remote', 'get-url', 'origin']);
    const repo = parseRemoteRepo(stdout.trim());
    return repo && repo.host === 'github.com' ? repo.slug : null;
  } catch {
    return null;
  }
}

async function unchangedInGit(repoPath: string, paths: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (const path of paths) {
    const rel = relative(repoPath, path);
    try {
      await exec('git', ['-C', repoPath, 'ls-files', '--error-unmatch', '--', rel]);
      // Against what the cloud checks out, not what is only committed here.
      await exec('git', ['-C', repoPath, 'diff', '--quiet', 'origin/HEAD', '--', rel]);
      out.add(path);
    } catch {
      // Not tracked, changed, or no repository: it is carried.
    }
  }
  return out;
}

export function macInventoryDeps(): InventoryDeps {
  const cloudDir = macCloudDir();
  return {
    home: macHome(),
    privateDirs: privateDirs(cloudDir),
    task: getSchedule,
    chat: (id) => readThread(id) ?? findThreadByRef(id),
    agent: claudeInventoryAgent,
    knownKeys: () => {
      const settings = loadAppSettings();
      const tokens = Object.entries(settings.integrations)
        .filter(([name, value]) => typeof value === 'string' && /token|key|secret/i.test(name))
        .map(([, value]) => value as string);
      // A saved variable is a key by its name; the rest (a folder, a flag) may well appear in a file.
      const saved = Object.entries(settings.environment)
        .filter(([name]) => /TOKEN|KEY|SECRET|PASSWORD|PASSWD|_DSN|DATABASE_URL/i.test(name))
        .map(([, value]) => value);
      return [...tokens, ...saved].filter(Boolean);
    },
    savedKeyNames: () => Object.keys(loadAppSettings().environment),
    connected: () => {
      const { supabaseAccessToken, vercelToken } = loadAppSettings().integrations;
      return { supabase: Boolean(supabaseAccessToken?.trim()), vercel: Boolean(vercelToken?.trim()) };
    },
    cloudKeys: (repoPath) => cloudCandidates(cloudDir).filter((c) => c.kind === 'env' && c.project === repoPath && c.cloudOnly && c.pushed).map((c) => c.key),
    mcpServers: () => {
      const pushed = readPushed(cloudDir);
      const movable = new Set(cloudMcpServers(cloudDir).map((s) => s.id));
      return listMcpServers().map((s) => {
        const entry = pushed[mcpItemId(s.id)];
        return { id: s.id, name: s.name, shared: movable.has(s.id) && Boolean(entry) && !entry!.unshared };
      });
    },
    repoOf,
    unchangedInGit,
  };
}

/** Where each agent keeps what instructs it, under the home folder. */
export const agentHome = (home: string, agent: string): { file: string; names: string[] } =>
  agent === 'codex'
    ? { file: join(home, '.codex', 'AGENTS.md'), names: ['AGENTS.md'] }
    : { file: join(home, '.claude', 'CLAUDE.md'), names: ['CLAUDE.md', '.claude/CLAUDE.md', 'CLAUDE.local.md'] };
