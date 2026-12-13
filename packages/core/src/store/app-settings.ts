import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { isOrchestratorCapableAgent } from '../agents/orchestrator-capable.js';
import { isAcpHarnessId, type AgentKind, type Autonomy, type AcpHarnessId } from '../types/thread.js';
import { getDefaultAgent, normalizeAutonomy } from './thread-option-defaults.js';
import {
  normalizeOutboundPolicies,
  patchOutboundPolicies,
  resolveOutboundPolicy,
  type OutboundKind,
  type OutboundPolicies,
  type OutboundPoliciesPatch,
  type OutboundPolicy,
} from './outbound-autonomy.js';
import {
  applyProjectProfilePatch,
  findProjectProfileKey,
  normalizeProjects,
  profileRepoKey,
  type ProjectProfilePatch,
  type ProjectProfileSettings,
} from './project-profile.js';
export * from './project-profile.js';
import { normalizeThinkingEffort, type ThinkingEffort } from '../types/thinking-effort.js';
import { stripNestedElectronEnv } from '../hook/nested-electron-env.js';
import {
  foldLegacyRolesIntoNotes,
  normalizeProfileNotes,
  resolveViewerProfile,
} from './account-profile.js';
import { normalizeRemoteRelayUrl, remoteRelayUrl } from '../remote/protocol.js';
import { mergeSlackClientIds } from '../slack/client-ids.js';
import { appDataDir } from './paths.js';
import { normalizeEnvOwners, type EnvKeyOwner } from './env-owners.js';

export type { EnvKeyOwner };
import { chmodOwnerOnly, writePrivateFile } from './private-file.js';
import { markTicketAssignNeedsBaseline } from './ticket-assign-snapshot.js';
import { loadSecretVault, saveSecretVault, type SettingsSecretVault } from './secret-vault.js';
import { sanitizeGitBranchPrefix } from '../git/branch-prefix.js';
import {
  clampHistoryMaxCount,
  clampHistoryMaxDays,
  HISTORY_MAX_COUNT_DEFAULT,
  HISTORY_MAX_DAYS_DEFAULT,
} from './history-retention.js';
import { copyReadAloudFromUnknown, patchReadAloudSettings } from './read-aloud-settings.js';
import {
  isUsageOnLimit,
  resolveUsageOnLimit,
  type UsageOnLimit,
} from './usage-on-limit.js';
import {
  EMPTY_MANAGED_ACCOUNTS,
  ensureManagedAccountDir,
  normalizeManagedAccounts,
  withAddedAccount,
  withRemovedAccount,
  withSelectedAccount,
  type ManagedAccountKind,
  type ManagedAccountsState,
} from './managed-accounts.js';

export {
  isUsageOnLimit,
  resolveUsageOnLimit,
  USAGE_ON_LIMIT_VALUES,
  type UsageOnLimit,
} from './usage-on-limit.js';

/** Well-known env keys managed from Settings → Agents (Conductor-style harnesses). */
export const HARNESS_ENV_KEYS = {
  claude: 'ANTHROPIC_API_KEY',
  codex: 'CODEX_API_KEY',
  cursor: 'CURSOR_API_KEY',
  opencode: null,
  brightsy: null,
} as const;

export type HarnessId = keyof typeof HARNESS_ENV_KEYS;

const DEFAULT_AGENTS = new Set<AgentKind>([
  'claude',
  'codex',
  'opencode',
  'brightsy',
  'cursor',
  'acp',
]);

/**
 * Defaults for Global / Slack / cloud orchestrator chats (Settings → Agents).
 * Presence of this object is a full override: omitted model = Auto.
 * When the object is unset, orchestrator chats inherit account defaults.
 */
export interface OrchestratorDefaultsSettings {
  agent?: AgentKind;
  /** Model id. Empty or omitted = Auto / agent default. */
  model?: string;
  effort?: ThinkingEffort;
  fast?: boolean;
  /**
   * Permission mode for new orchestrator chats.
   * Omitted inherits the account default (`full` when that is also unset).
   */
  autonomy?: Autonomy;
}

/**
 * App-level defaults for Create / new chat tabs (Settings → Agents).
 * Omitted fields fall back to Claude + Auto + High thinking + full autonomy.
 */
export interface DefaultsAppSettings {
  agent?: AgentKind;
  /** Model / Brightsy target id. Empty or omitted = Auto / agent default. */
  model?: string;
  /** Thinking / reasoning effort. Omitted = High. */
  effort?: ThinkingEffort;
  /**
   * Prefer a faster model variant when supported (Cursor `fast` param).
   * Independent of {@link DefaultsAppSettings.effort}.
   */
  fast?: boolean;
  /**
   * Permission mode for new chats. Omitted = full autonomy.
   * `default` is the agent's normal permission prompts.
   */
  autonomy?: Autonomy;
  /** ACP CLI for new chats when `agent` is `acp`. Gemini CLI when omitted. */
  acpHarness?: AcpHarnessId;
  /**
   * Account context (Settings → Agents): roles, tickets, review queues.
   * Project context (Settings → Projects) adds for that repo.
   */
  notes?: string;
  /**
   * The autonomy dial for all projects (Settings → Projects): a project's own
   * or parent's choice wins. Ask is the fallback, so it is not written.
   */
  outbound?: OutboundPolicies;
  /** @deprecated Folded into {@link DefaultsAppSettings.notes} on read. */
  roles?: string[];
  /** @deprecated Folded into {@link DefaultsAppSettings.notes} on read. */
  role?: string;
  /**
   * Orchestrator-only agent / model / effort / autonomy (Global, Slack, cloud).
   * Unset inherits {@link DefaultsAppSettings.agent} / model / effort / autonomy.
   */
  orchestrator?: OrchestratorDefaultsSettings;
}

/** Claude Code harness options (executable override + Chrome). */
export interface ClaudeHarnessSettings {
  /** Absolute path to Claude Code. Empty/omitted = `claude` on PATH. */
  executablePath?: string;
  /** When true, pass `--chrome` on Claude turns. */
  chromeEnabled?: boolean;
}

/** Optional absolute path override for a CLI agent binary. */
export interface CliExecutableSettings {
  /** Absolute path to the CLI. Empty/omitted = default name on PATH. */
  executablePath?: string;
}

/** Local agent that runs the Brightsy cloud coordinator. */
export type BrightsyCloudConnectAgent =
  | 'claude'
  | 'codex'
  | 'opencode'
  | 'cursor';

/** Brightsy cloud remote-orchestrator preferences. */
export interface BrightsyHarnessSettings {
  /** Absolute path to the Brightsy CLI. Empty/omitted = `brightsy` on PATH. */
  executablePath?: string;
  /** When true, desktop app polls Brightsy for Sideboard cloud tasks. */
  cloudConnectEnabled?: boolean;
  /** Local agent used for the cloud coordinator (not Brightsy itself). */
  cloudConnectAgent?: BrightsyCloudConnectAgent;
  /**
   * When true, inject Brightsy MCP on every worktree agent turn (Claude / Codex /
   * Cursor / OpenCode) if logged in. Default off: only when the user asks
   * (“use Brightsy…”) or the thread already used it. Orchestration always injects.
   */
  injectWorktreeMcp?: boolean;
}

/** Preferred issue tracker for Create-from / Link issue / Home Backlog. */
export type IssueSource = 'linear' | 'github' | 'abletime';

export {
  ISSUE_SOURCE_LABELS,
  issueSourceLabel,
} from './issue-source-labels.js';

/**
 * How Sideboard and worktree agents authenticate GitHub git operations.
 * A declared mode so the app and injected prompts agree. Sideboard never
 * uses a third-party GitHub App (including Conductor.build) for git auth.
 * - `auto` (default): HTTPS in the agent process using this Mac’s gh token (no Keychain after app start)
 * - `gh`: same HTTPS rewrite; token warmed into a credential store (not `GH_TOKEN` in agent env)
 * - `ssh`: keep `git@` remotes; batch-mode SSH (no Keychain dialog — fails if agent locked)
 * - `token`: stored PAT warmed into the same credential store + HTTPS rewrite
 */
export type GithubGitAuthMode = 'auto' | 'gh' | 'ssh' | 'token';

export const GITHUB_GIT_AUTH_MODES = ['auto', 'gh', 'ssh', 'token'] as const;

/**
 * Sideboard-owned third-party connections (Account / Integrations).
 * GitHub uses a declared git-auth mode (`gh` / SSH / PAT); Linear uses OAuth
 * (or a stored API key).
 */
export interface IntegrationsSettings {
  /** Linear personal API key (https://linear.app/settings/api). Fallback when OAuth is unused. */
  linearApiKey?: string;
  /** Linear OAuth access token (Settings → Issues → Linear → Connect via browser). */
  linearAccessToken?: string;
  /** Linear OAuth refresh token (rotated on each refresh). */
  linearRefreshToken?: string;
  /** Epoch ms when {@link IntegrationsSettings.linearAccessToken} expires. */
  linearTokenExpiresAt?: number;
  /** Linear OAuth app Client ID override (else baked / env). */
  linearClientId?: string;
  /** Linear OAuth app Client Secret override (optional with PKCE). */
  linearClientSecret?: string;
  /** Display name of the connected Linear user (non-secret). */
  linearViewerName?: string;
  /** Display name of the connected Linear workspace (non-secret). */
  linearOrganizationName?: string;
  /**
   * Preferred issue source for Create-from / Link issue / Home (default: GitHub).
   * When the preferred tracker is not connected, runtime falls back to GitHub Issues.
   */
  issueSource?: IssueSource;
  /** Slack app Client ID for browser OAuth (Settings → Collaboration). */
  slackClientId?: string;
  /**
   * Every company Slack app this Mac can sign in to. One entry per Slack team.
   * `slackClientId` is included when reading older settings.
   */
  slackClientIds?: string[];
  /** Slack app Client Secret for browser OAuth. */
  slackClientSecret?: string;
  /**
   * Slack app-level token (`xapp-…`, `connections:write`) for Socket Mode listen.
   * App-wide — not per workspace.
   */
  slackAppToken?: string;
  /** When true, desktop/CLI listen for Slack DMs and @mentions via Socket Mode. */
  slackListenEnabled?: boolean;
  /**
   * Stable per-Mac id on the relay (Personal vs Work can both stay online).
   * Generated once; do not copy between machines.
   */
  slackDeviceId?: string;
  /** Human label for this Mac destination, e.g. Personal / Work. */
  slackDeviceLabel?: string;
  /** Secret that proves this Mac to the phone relay. Vaulted. */
  remoteHostSecret?: string;
  /** Sideboard account credential for the phone relay. Vaulted. Not a git token. */
  remoteAccountToken?: string;
  /** Email label for the signed-in relay account. */
  remoteAccountEmail?: string;
  /**
   * Phone relay WebSocket URL (`wss://host/remote`). Empty uses
   * {@link remoteRelayUrl} (env, then Sideboard’s hosted relay).
   */
  remoteRelayUrl?: string;
  /**
   * Serve Sideboard's MCP (external profile) over HTTP on 127.0.0.1 with
   * on-Mac OAuth, for assistants that connect over HTTP (Settings → Remote →
   * Assistants). Default off.
   */
  mcpHttpEnabled?: boolean;
  /** Loopback port for {@link mcpHttpEnabled}. Omitted = {@link DEFAULT_MCP_HTTP_PORT}. */
  mcpHttpPort?: number;
  /**
   * How agents and Sideboard git helpers authenticate GitHub.
   * Omitted = {@link getGithubGitAuthMode} default (`auto`).
   */
  githubGitAuthMode?: GithubGitAuthMode;
  /** Fine-grained or classic PAT when mode is `token` (vaulted). */
  githubPat?: string;
  /**
   * AbleTime organization API key (`atk_…`, REST), personal access token
   * (`apt_…`, hosted MCP), or OAuth access token. Vaulted.
   */
  abletimeAccessToken?: string;
  /** AbleTime OAuth refresh token (rotated on each refresh). */
  abletimeRefreshToken?: string;
  /** Epoch ms when {@link IntegrationsSettings.abletimeAccessToken} expires. */
  abletimeTokenExpiresAt?: number;
  /** AbleTime host (default https://track.abletime.com). */
  abletimeHost?: string;
  /** Display name of the connected AbleTime user (non-secret). */
  abletimeViewerName?: string;
  /** Vercel personal token (vaulted). Injected as VERCEL_TOKEN. */
  vercelToken?: string;
  /** Display name of the connected Vercel user (non-secret). */
  vercelViewerName?: string;
  /** Supabase personal access token (vaulted). Injected as SUPABASE_ACCESS_TOKEN. */
  supabaseAccessToken?: string;
  /** Display name of the connected Supabase org (non-secret). */
  supabaseViewerName?: string;
  /** Legacy API key, or vaulted OAuth access/refresh. `posthogTokenExpiresAt` is epoch ms. */
  posthogPersonalApiKey?: string;
  posthogAccessToken?: string;
  posthogRefreshToken?: string;
  posthogTokenExpiresAt?: number;
  /** PostHog API host (default https://us.posthog.com). Not copied onto the agent. */
  posthogHost?: string;
  /** Display name of the connected PostHog user (non-secret). */
  posthogViewerName?: string;
  /** Sentry auth token (vaulted). Injected as SENTRY_AUTH_TOKEN. */
  sentryAuthToken?: string;
  /** Sentry API host (default https://sentry.io). */
  sentryHost?: string;
  /** Display name of the connected Sentry org (non-secret). */
  sentryViewerName?: string;
}

/**
 * Conductor-inspired power-user preferences (Settings → Advanced).
 * Defaults match Conductor where applicable (auto-rename on, others off).
 */
export type OrchestrationQuotaOnLimit = 'switch_agent' | 'wait_reset';

/**
 * How a follow-up send behaves while a turn is already in flight.
 * Conductor: Settings → General → Follow-up behavior (default steer).
 * - `steer` (default): skip the queue — interrupt and start the new prompt now
 * - `queue`: wait behind the current turn (and any already-queued follow-ups)
 */
export type FollowUpBehavior = 'queue' | 'steer';

export const FOLLOW_UP_BEHAVIORS = ['steer', 'queue'] as const;

/**
 * Sound played when an agent turn finishes.
 * - `none` (default): silent
 * - `goal`: sports stadium score cheer (recommended when enabling sound)
 * - `bell`: short bell chime
 * - `level` / `coin` / `fanfare` / `magic` / `rooster` / `whistle`: other bundled clips
 * - `custom`: user-imported audio file ({@link AdvancedAppSettings.agentDoneCustomSoundName})
 */
export type AgentDoneSound =
  | 'none'
  | 'goal'
  | 'bell'
  | 'level'
  | 'coin'
  | 'fanfare'
  | 'magic'
  | 'rooster'
  | 'whistle'
  | 'custom';

export const AGENT_DONE_SOUNDS = [
  'none',
  'goal',
  'bell',
  'level',
  'coin',
  'fanfare',
  'magic',
  'rooster',
  'whistle',
  'custom',
] as const;

export function isAgentDoneSound(value: unknown): value is AgentDoneSound {
  return (AGENT_DONE_SOUNDS as readonly string[]).includes(value as string);
}

/** Chat text size as a multiple of the 13px UI (left nav) size. Default 1.2. */
export type ChatTextScale = 1.2 | 1.4;

export const CHAT_TEXT_SCALES = [1.2, 1.4] as const;

export const CHAT_TEXT_SCALE_DEFAULT: ChatTextScale = 1.2;

export function isChatTextScale(value: unknown): value is ChatTextScale {
  return (CHAT_TEXT_SCALES as readonly unknown[]).includes(value);
}

export interface AdvancedAppSettings {
  /**
   * Ask the agent to rename the temporary soccer-team branch on first send.
   * Conductor: Git → “Auto-rename placeholder branch on send” (default on).
   */
  autoRenameBranch?: boolean;
  /**
   * First segment of renamed task branches (`matt/bb-1234-eng-fix-thing`).
   * Empty / omitted → no prefix.
   */
  branchPrefix?: string;
  /**
   * After workspace setup finishes, start the default run/dev script.
   * Conductor: `scripts.auto_run_after_setup` (default off).
   */
  autoRunAfterSetup?: boolean;
  /**
   * Keep the Mac awake with `caffeinate` while any agent turn is running.
   * Conductor: General → “Caffeinate while agents are running”.
   */
  caffeinateWhileRunning?: boolean;
  /**
   * Also keep the Mac awake while the phone remote is armed and no phone has
   * joined. A connected phone already holds `caffeinate -dimsu` (lid can close
   * on AC; battery may still sleep). Default off.
   */
  caffeinateWhileSlackListen?: boolean;
  /**
   * Keep the Mac awake with `caffeinate` while any automation is enabled
   * (so a due job can fire). Creating or enabling a future automation turns this
   * on. Default off until then.
   */
  caffeinateWhileSchedules?: boolean;
  /**
   * @deprecated Prefer `caffeinateWhileSlackListen`. Still read on load for migration.
   */
  caffeinateWhileCloudConnect?: boolean;
  /**
   * When purging a thread, also delete its git branch.
   * Conductor: `git.delete_branch_on_archive` (default off).
   */
  deleteBranchOnPurge?: boolean;
  /**
   * Allow chats that work in the project folder on the default branch
   * (no `thread/*` worktree). Land is commit+push to that branch.
   * Default off — turn on in Settings → Advanced.
   */
  cowboyMode?: boolean;
  /**
   * Queue an information-only note on the parent orchestrator when CI on a
   * live workspace PR starts failing, or GitHub requests the viewer's review.
   * Default off. The desktop host must be running (same as automations).
   */
  wakeOrchestratorOnGithubEdges?: boolean;
  /** Open a workspace when a ticket is assigned to the viewer. Default off. */
  ticketAssignOpensWorkspace?: boolean;
  /** USD on chips and thread totals. Default off. */
  showCost?: boolean;
  /** Screenshot, click, and type on this Mac. Default off. */
  computerUse?: boolean;
  /** Review runs on a different agent than the one that wrote the changes. Default on. */
  crossAgentReview?: boolean;
  /**
   * Chat text size relative to the left nav.
   * Omitted = {@link CHAT_TEXT_SCALE_DEFAULT} (1.2).
   */
  chatTextScale?: ChatTextScale;
  /**
   * Unified over-limit policy. Default `keep_going`.
   * @see UsageOnLimit
   */
  usageOnLimit?: UsageOnLimit;
  /**
   * @deprecated Prefer {@link AdvancedAppSettings.usageOnLimit} `confirm`.
   * Still read on load for migration.
   */
  confirmClaudeUsageOverLimit?: boolean;
  /**
   * When a linked PR becomes MERGED, archive the worktree’s chats.
   * Conductor: auto-archive on merge (opt-in; default off).
   */
  autoArchiveOnMerge?: boolean;
  /** Max concurrent agent turns across the orchestrator (default 5). */
  maxConcurrent?: number;
  /**
   * Max child workspaces one orchestration chat can create via
   * `create_workspace` (default {@link MAX_ORCH_THREADS_DEFAULT}).
   */
  maxOrchThreads?: number;
  /**
   * Max Sideboard worktrees kept machine-wide before orphan cleanup
   * (Cursor: cursor.worktreeMaxCount, default 25).
   */
  worktreeMaxCount?: number;
  /** Hours between automatic orphan worktree cleanup passes (default 6). */
  worktreeCleanupIntervalHours?: number;
  /** ISO timestamp of last successful orphan cleanup. */
  worktreeLastCleanupAt?: string;
  /** When true, reconcile auto-removes excess orphan worktrees. */
  autoCleanupOrphans?: boolean;
  /**
   * Cap Settings → History. Default on (`!== false`): keep the newest
   * {@link historyMaxCount} archived chats; older rows are stripped then purged.
   */
  autoCleanupHistory?: boolean;
  /** Max archived chats to keep (default 200). */
  historyMaxCount?: number;
  /** Purge archived chats older than this many days. 0 = no age purge (default). */
  historyMaxDays?: number;
  /** Hours between automatic History cleanup passes (default 6). */
  historyCleanupIntervalHours?: number;
  /** ISO timestamp of last successful History cleanup. */
  historyLastCleanupAt?: string;
  /**
   * @deprecated Prefer {@link AdvancedAppSettings.usageOnLimit}.
   * Still read on load for migration.
   */
  orchestrationQuotaOnLimit?: OrchestrationQuotaOnLimit;
  /** Agent to continue on after a session limit (default: cursor). Ignored when equal to the limited agent. */
  orchestrationQuotaFallbackAgent?: AgentKind;
  /**
   * Follow-up send while a turn is running.
   * Omitted = {@link followUpBehavior} default (`steer`).
   */
  followUpBehavior?: FollowUpBehavior;
  /**
   * Sound when an agent turn finishes.
   * Omitted = {@link agentDoneSound} default (`none`).
   * Prefer `goal` (sports score cheer) when enabling a built-in sound.
   * Use `custom` with {@link agentDoneCustomSoundName} after importing a file.
   */
  agentDoneSound?: AgentDoneSound;
  /**
   * Display name of the imported custom agent-done sound (original filename).
   * Audio bytes live under app data `sounds/agent-done.<ext>`.
   */
  agentDoneCustomSoundName?: string;
  readAloudRate?: number;
  readAloudVoiceURI?: string;
}

export interface AppSettings {
  /** Environment variables injected into agent / hook processes (and process.env). */
  environment: Record<string, string>;
  /**
   * Owner of each project env key (a registered repo path), recorded at save
   * time and kept across project changes. No entry: shared. Undefined until
   * the one-time migration in `env-scope.ts` records existing keys.
   */
  environmentOwners?: Record<string, EnvKeyOwner>;
  /** Claude Code–specific harness settings. */
  claude: ClaudeHarnessSettings;
  /** Codex CLI executable override. */
  codex: CliExecutableSettings;
  /** OpenCode CLI executable override. */
  opencode: CliExecutableSettings;
  /** Brightsy cloud connect preferences. */
  brightsy: BrightsyHarnessSettings;
  /** GitHub / Linear connections and issue-source preference. */
  integrations: IntegrationsSettings;
  /** Default agent + model for new chats (Settings → Agents). */
  defaults: DefaultsAppSettings;
  /**
   * Per-workspace viewer context (Settings → Projects), keyed by repo path.
   * Notes add to account context (Settings → Agents).
   */
  projects: Record<string, ProjectProfileSettings>;
  /** Power-user / Conductor-style advanced preferences. */
  advanced: AdvancedAppSettings;
  /** Isolated Claude/Codex logins (Settings → Agents → Accounts). */
  accounts: ManagedAccountsState;
}

/** Integrations fields safe to send to the renderer (no token values). */
export type PublicIntegrationsSettings = Omit<
  IntegrationsSettings,
  | 'linearApiKey'
  | 'linearAccessToken'
  | 'linearRefreshToken'
  | 'linearClientSecret'
  | 'slackClientSecret'
  | 'slackAppToken'
  | 'remoteHostSecret'
  | 'remoteAccountToken'
  | 'githubPat'
  | 'abletimeAccessToken'
  | 'abletimeRefreshToken'
  | 'vercelToken'
  | 'supabaseAccessToken'
  | 'posthogPersonalApiKey'
  | 'posthogAccessToken'
  | 'posthogRefreshToken'
  | 'sentryAuthToken'
> & {
  /** True when Linear is connected (OAuth or API key). */
  hasLinearApiKey: boolean;
  hasLinearOAuth: boolean;
  hasSlackClientSecret: boolean;
  hasSlackAppToken: boolean;
  /** True when a GitHub PAT is stored (token mode). */
  hasGithubPat: boolean;
  /** True when an AbleTime token is stored (OAuth, PAT, or org key). */
  hasAbleTimeToken: boolean;
  hasAbleTimeOAuth: boolean;
  hasVercelToken: boolean;
  hasSupabaseToken: boolean;
  hasPosthogToken: boolean;
  hasSentryToken: boolean;
  /** True when this Mac has a Sideboard relay account credential. */
  hasRemoteAccount: boolean;
};

/** Renderer / empty-state flags (no token values). */
export function emptyPublicIntegrations(): PublicIntegrationsSettings {
  return {
    hasLinearApiKey: false,
    hasLinearOAuth: false,
    hasSlackClientSecret: false,
    hasSlackAppToken: false,
    hasGithubPat: false,
    hasAbleTimeToken: false,
    hasAbleTimeOAuth: false,
    hasVercelToken: false,
    hasSupabaseToken: false,
    hasPosthogToken: false,
    hasSentryToken: false,
    hasRemoteAccount: false,
  };
}

/** Integration secrets stored in the vault, not settings.json. */
const INTEGRATION_VAULT_KEYS = [
  'linearApiKey',
  'linearAccessToken',
  'linearRefreshToken',
  'linearClientSecret',
  'slackClientSecret',
  'slackAppToken',
  'remoteHostSecret',
  'remoteAccountToken',
  'githubPat',
  'abletimeAccessToken',
  'abletimeRefreshToken',
  'vercelToken',
  'supabaseAccessToken',
  'posthogPersonalApiKey',
  'posthogAccessToken',
  'posthogRefreshToken',
  'sentryAuthToken',
] as const;

/** Settings payload for the desktop UI. Secret values are omitted. */
export type PublicAppSettings = Omit<AppSettings, 'integrations'> & {
  integrations: PublicIntegrationsSettings;
};

function hasLinearOAuth(integrations: IntegrationsSettings): boolean {
  return Boolean(
    integrations.linearAccessToken?.trim() || integrations.linearRefreshToken?.trim(),
  );
}

function hasLinearCredentials(integrations: IntegrationsSettings): boolean {
  return Boolean(integrations.linearApiKey?.trim()) || hasLinearOAuth(integrations);
}

export function toPublicAppSettings(settings: AppSettings): PublicAppSettings {
  const environment: Record<string, string> = {};
  for (const key of Object.keys(settings.environment)) {
    if (key.trim()) environment[key] = '';
  }
  const integrations: IntegrationsSettings = { ...settings.integrations };
  for (const key of INTEGRATION_VAULT_KEYS) delete integrations[key];
  return {
    ...settings,
    environment,
    integrations: {
      ...integrations,
      hasLinearApiKey: hasLinearCredentials(settings.integrations),
      hasLinearOAuth: hasLinearOAuth(settings.integrations),
      hasSlackClientSecret: Boolean(settings.integrations.slackClientSecret?.trim()),
      hasSlackAppToken: Boolean(settings.integrations.slackAppToken?.trim()),
      hasGithubPat: Boolean(settings.integrations.githubPat?.trim()),
      hasAbleTimeToken: Boolean(
        settings.integrations.abletimeAccessToken?.trim() ||
          settings.integrations.abletimeRefreshToken?.trim(),
      ),
      hasAbleTimeOAuth: Boolean(settings.integrations.abletimeRefreshToken?.trim()),
      hasVercelToken: Boolean(settings.integrations.vercelToken?.trim()),
      hasSupabaseToken: Boolean(settings.integrations.supabaseAccessToken?.trim()),
      hasPosthogToken: hasPosthogCredentials(settings.integrations),
      hasSentryToken: Boolean(settings.integrations.sentryAuthToken?.trim()),
      hasRemoteAccount: Boolean(settings.integrations.remoteAccountToken?.trim()),
    },
  };
}

export function appSettingsPath(): string {
  return join(appDataDir(), 'settings.json');
}

/** User-level Claude Code settings file (`~/.claude/settings.json`). */
export function claudeUserSettingsPath(): string {
  return join(homedir(), '.claude', 'settings.json');
}

function normalizeClaude(raw: unknown): ClaudeHarnessSettings {
  if (!raw || typeof raw !== 'object') return {};
  const source = raw as Record<string, unknown>;
  const out: ClaudeHarnessSettings = {};
  if (typeof source.executablePath === 'string') {
    const path = source.executablePath.trim();
    if (path && isAbsolute(path)) out.executablePath = path;
  }
  if (typeof source.chromeEnabled === 'boolean') {
    out.chromeEnabled = source.chromeEnabled;
  }
  return out;
}

const CLOUD_CONNECT_AGENTS = new Set<BrightsyCloudConnectAgent>([
  'claude',
  'codex',
  'opencode',
  'cursor',
]);

function normalizeCliExecutable(raw: unknown): CliExecutableSettings {
  if (!raw || typeof raw !== 'object') return {};
  const source = raw as Record<string, unknown>;
  const out: CliExecutableSettings = {};
  if (typeof source.executablePath === 'string') {
    const path = source.executablePath.trim();
    if (path && isAbsolute(path)) out.executablePath = path;
  }
  return out;
}

function absoluteExecutablePath(value: string): string {
  const path = value.trim();
  if (!isAbsolute(path)) {
    throw new Error('Executable path must be absolute. Leave it empty to use the system CLI.');
  }
  return path;
}

function normalizeBrightsy(raw: unknown): BrightsyHarnessSettings {
  if (!raw || typeof raw !== 'object') return {};
  const source = raw as Record<string, unknown>;
  const out: BrightsyHarnessSettings = {};
  if (typeof source.executablePath === 'string') {
    const path = source.executablePath.trim();
    if (path && isAbsolute(path)) out.executablePath = path;
  }
  if (typeof source.cloudConnectEnabled === 'boolean') {
    out.cloudConnectEnabled = source.cloudConnectEnabled;
  }
  if (
    typeof source.cloudConnectAgent === 'string' &&
    CLOUD_CONNECT_AGENTS.has(source.cloudConnectAgent as BrightsyCloudConnectAgent)
  ) {
    out.cloudConnectAgent = source.cloudConnectAgent as BrightsyCloudConnectAgent;
  }
  if (typeof source.injectWorktreeMcp === 'boolean') {
    out.injectWorktreeMcp = source.injectWorktreeMcp;
  }
  return out;
}

const ISSUE_SOURCES = new Set<IssueSource>(['linear', 'github', 'abletime']);
const GIT_AUTH_MODES = new Set<GithubGitAuthMode>(GITHUB_GIT_AUTH_MODES);

function normalizeIntegrations(raw: unknown): IntegrationsSettings {
  if (!raw || typeof raw !== 'object') return {};
  const source = raw as Record<string, unknown>;
  const out: IntegrationsSettings = {};
  if (typeof source.linearApiKey === 'string') {
    const key = source.linearApiKey.trim();
    if (key) out.linearApiKey = key;
  }
  if (typeof source.linearAccessToken === 'string') {
    const token = source.linearAccessToken.trim();
    if (token) out.linearAccessToken = token;
  }
  if (typeof source.linearRefreshToken === 'string') {
    const token = source.linearRefreshToken.trim();
    if (token) out.linearRefreshToken = token;
  }
  if (typeof source.linearTokenExpiresAt === 'number' && Number.isFinite(source.linearTokenExpiresAt)) {
    out.linearTokenExpiresAt = source.linearTokenExpiresAt;
  } else if (typeof source.linearTokenExpiresAt === 'string') {
    const n = Number(source.linearTokenExpiresAt);
    if (Number.isFinite(n)) out.linearTokenExpiresAt = n;
  }
  if (typeof source.linearClientId === 'string') {
    const id = source.linearClientId.trim();
    if (id) out.linearClientId = id;
  }
  if (typeof source.linearClientSecret === 'string') {
    const secret = source.linearClientSecret.trim();
    if (secret) out.linearClientSecret = secret;
  }
  if (typeof source.linearViewerName === 'string') {
    const name = source.linearViewerName.trim().slice(0, 120);
    if (name) out.linearViewerName = name;
  }
  if (typeof source.linearOrganizationName === 'string') {
    const name = source.linearOrganizationName.trim().slice(0, 120);
    if (name) out.linearOrganizationName = name;
  }
  if (
    typeof source.issueSource === 'string' &&
    ISSUE_SOURCES.has(source.issueSource as IssueSource)
  ) {
    out.issueSource = source.issueSource as IssueSource;
  }
  if (typeof source.slackClientId === 'string') {
    const id = source.slackClientId.trim();
    if (id) out.slackClientId = id;
  }
  if (Array.isArray(source.slackClientIds)) {
    const ids = mergeSlackClientIds(
      source.slackClientIds.filter((id): id is string => typeof id === 'string'),
    );
    if (ids.length > 0) out.slackClientIds = ids;
  }
  if (typeof source.slackClientSecret === 'string') {
    const secret = source.slackClientSecret.trim();
    if (secret) out.slackClientSecret = secret;
  }
  if (typeof source.slackAppToken === 'string') {
    const token = source.slackAppToken.trim();
    if (token) out.slackAppToken = token;
  }
  if (typeof source.mcpHttpEnabled === 'boolean') out.mcpHttpEnabled = source.mcpHttpEnabled;
  const mcpPort = clampMcpHttpPort(source.mcpHttpPort);
  if (mcpPort !== null) out.mcpHttpPort = mcpPort;
  if (typeof source.slackListenEnabled === 'boolean') {
    out.slackListenEnabled = source.slackListenEnabled;
  }
  if (typeof source.slackDeviceId === 'string') {
    const id = source.slackDeviceId.trim();
    if (id) out.slackDeviceId = id;
  }
  if (typeof source.slackDeviceLabel === 'string') {
    const label = source.slackDeviceLabel.trim().slice(0, 64);
    if (label) out.slackDeviceLabel = label;
  }
  if (typeof source.remoteHostSecret === 'string') {
    const secret = source.remoteHostSecret.trim();
    if (secret) out.remoteHostSecret = secret;
  }
  if (typeof source.remoteAccountToken === 'string') {
    const token = source.remoteAccountToken.trim();
    if (token) out.remoteAccountToken = token;
  }
  if (typeof source.remoteAccountEmail === 'string') {
    const email = source.remoteAccountEmail.trim().toLowerCase();
    if (email) out.remoteAccountEmail = email;
  }
  if (typeof source.remoteRelayUrl === 'string') {
    const url = normalizeRemoteRelayUrl(source.remoteRelayUrl);
    if (url) out.remoteRelayUrl = url;
  }
  if (
    typeof source.githubGitAuthMode === 'string' &&
    GIT_AUTH_MODES.has(source.githubGitAuthMode as GithubGitAuthMode)
  ) {
    out.githubGitAuthMode = source.githubGitAuthMode as GithubGitAuthMode;
  }
  if (typeof source.githubPat === 'string') {
    const pat = source.githubPat.trim();
    if (pat) out.githubPat = pat;
  }
  if (typeof source.abletimeAccessToken === 'string') {
    const token = source.abletimeAccessToken.trim();
    if (token) out.abletimeAccessToken = token;
  }
  if (typeof source.abletimeRefreshToken === 'string') {
    const token = source.abletimeRefreshToken.trim();
    if (token) out.abletimeRefreshToken = token;
  }
  if (typeof source.abletimeTokenExpiresAt === 'number' && Number.isFinite(source.abletimeTokenExpiresAt)) {
    out.abletimeTokenExpiresAt = source.abletimeTokenExpiresAt;
  } else if (typeof source.abletimeTokenExpiresAt === 'string') {
    const n = Number(source.abletimeTokenExpiresAt);
    if (Number.isFinite(n)) out.abletimeTokenExpiresAt = n;
  }
  if (typeof source.abletimeHost === 'string') {
    const host = source.abletimeHost.trim();
    if (host) out.abletimeHost = host;
  }
  if (typeof source.abletimeViewerName === 'string') {
    const name = source.abletimeViewerName.trim().slice(0, 120);
    if (name) out.abletimeViewerName = name;
  }
  if (typeof source.vercelToken === 'string') {
    const token = source.vercelToken.trim();
    if (token) out.vercelToken = token;
  }
  if (typeof source.vercelViewerName === 'string') {
    const name = source.vercelViewerName.trim().slice(0, 120);
    if (name) out.vercelViewerName = name;
  }
  if (typeof source.supabaseAccessToken === 'string') {
    const token = source.supabaseAccessToken.trim();
    if (token) out.supabaseAccessToken = token;
  }
  if (typeof source.supabaseViewerName === 'string') {
    const name = source.supabaseViewerName.trim().slice(0, 120);
    if (name) out.supabaseViewerName = name;
  }
  if (typeof source.posthogPersonalApiKey === 'string') {
    const key = source.posthogPersonalApiKey.trim();
    if (key) out.posthogPersonalApiKey = key;
  }
  for (const key of ['posthogAccessToken', 'posthogRefreshToken'] as const) {
    const token = typeof source[key] === 'string' ? source[key].trim() : '';
    if (token) out[key] = token;
  }
  const posthogExp = Number(source.posthogTokenExpiresAt);
  if (Number.isFinite(posthogExp)) out.posthogTokenExpiresAt = posthogExp;
  if (typeof source.posthogHost === 'string') {
    const host = source.posthogHost.trim();
    if (host) out.posthogHost = host;
  }
  if (typeof source.posthogViewerName === 'string') {
    const name = source.posthogViewerName.trim().slice(0, 120);
    if (name) out.posthogViewerName = name;
  }
  if (typeof source.sentryAuthToken === 'string') {
    const token = source.sentryAuthToken.trim();
    if (token) out.sentryAuthToken = token;
  }
  if (typeof source.sentryHost === 'string') {
    const host = source.sentryHost.trim();
    if (host) out.sentryHost = host;
  }
  if (typeof source.sentryViewerName === 'string') {
    const name = source.sentryViewerName.trim().slice(0, 120);
    if (name) out.sentryViewerName = name;
  }
  return out;
}

function normalizeOrchestratorDefaults(
  raw: unknown,
): OrchestratorDefaultsSettings | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const source = raw as Record<string, unknown>;
  const out: OrchestratorDefaultsSettings = {};
  if (
    typeof source.agent === 'string' &&
    isOrchestratorCapableAgent(source.agent as AgentKind)
  ) {
    out.agent = source.agent as AgentKind;
  }
  if (typeof source.model === 'string') {
    const model = source.model.trim();
    if (model) out.model = model;
  }
  if (normalizeThinkingEffort(source.effort)) {
    out.effort = normalizeThinkingEffort(source.effort)!;
  }
  if (typeof source.fast === 'boolean') {
    out.fast = source.fast;
  }
  const autonomy = normalizeAutonomy(source.autonomy);
  if (autonomy) out.autonomy = autonomy;
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeDefaults(raw: unknown): DefaultsAppSettings {
  if (!raw || typeof raw !== 'object') return {};
  const source = raw as Record<string, unknown>;
  const out: DefaultsAppSettings = {};
  if (
    typeof source.agent === 'string' &&
    DEFAULT_AGENTS.has(source.agent as AgentKind)
  ) {
    out.agent = source.agent as AgentKind;
  }
  if (isAcpHarnessId(source.acpHarness)) out.acpHarness = source.acpHarness;
  if (typeof source.model === 'string') {
    const model = source.model.trim();
    if (model) out.model = model;
  }
  if (normalizeThinkingEffort(source.effort)) {
    out.effort = normalizeThinkingEffort(source.effort)!;
  }
  if (typeof source.fast === 'boolean') {
    out.fast = source.fast;
  }
  const autonomy = normalizeAutonomy(source.autonomy);
  if (autonomy) out.autonomy = autonomy;
  const notes = foldLegacyRolesIntoNotes(source.roles, source.role, source.notes);
  if (notes) out.notes = notes;
  const orchestrator = normalizeOrchestratorDefaults(source.orchestrator);
  if (orchestrator) out.orchestrator = orchestrator;
  const outbound = normalizeOutboundPolicies(source.outbound, { dropAsk: true });
  if (outbound) out.outbound = outbound;
  return out;
}

function normalizeAdvanced(raw: unknown): AdvancedAppSettings {
  if (!raw || typeof raw !== 'object') return {};
  const source = raw as Record<string, unknown>;
  const out: AdvancedAppSettings = {};
  if (typeof source.autoRenameBranch === 'boolean') {
    out.autoRenameBranch = source.autoRenameBranch;
  }
  if (typeof source.branchPrefix === 'string') {
    const prefix = sanitizeGitBranchPrefix(source.branchPrefix);
    if (prefix) out.branchPrefix = prefix;
  }
  if (typeof source.autoRunAfterSetup === 'boolean') {
    out.autoRunAfterSetup = source.autoRunAfterSetup;
  }
  if (typeof source.caffeinateWhileRunning === 'boolean') {
    out.caffeinateWhileRunning = source.caffeinateWhileRunning;
  }
  if (typeof source.caffeinateWhileSlackListen === 'boolean') {
    out.caffeinateWhileSlackListen = source.caffeinateWhileSlackListen;
  } else if (typeof source.caffeinateWhileCloudConnect === 'boolean') {
    // Migrate former Brightsy cloud-connect toggle.
    out.caffeinateWhileSlackListen = source.caffeinateWhileCloudConnect;
  }
  if (typeof source.caffeinateWhileSchedules === 'boolean') {
    out.caffeinateWhileSchedules = source.caffeinateWhileSchedules;
  }
  if (typeof source.deleteBranchOnPurge === 'boolean') {
    out.deleteBranchOnPurge = source.deleteBranchOnPurge;
  }
  if (typeof source.cowboyMode === 'boolean') {
    out.cowboyMode = source.cowboyMode;
  }
  if (typeof source.wakeOrchestratorOnGithubEdges === 'boolean') {
    out.wakeOrchestratorOnGithubEdges = source.wakeOrchestratorOnGithubEdges;
  }
  if (typeof source.ticketAssignOpensWorkspace === 'boolean') out.ticketAssignOpensWorkspace = source.ticketAssignOpensWorkspace;
  if (typeof source.showCost === 'boolean') out.showCost = source.showCost;
  if (typeof source.computerUse === 'boolean') out.computerUse = source.computerUse;
  if (typeof source.crossAgentReview === 'boolean') out.crossAgentReview = source.crossAgentReview;
  if (isChatTextScale(source.chatTextScale)) {
    out.chatTextScale = source.chatTextScale;
  }
  if (isUsageOnLimit(source.usageOnLimit)) {
    out.usageOnLimit = source.usageOnLimit;
  }
  if (typeof source.confirmClaudeUsageOverLimit === 'boolean') {
    out.confirmClaudeUsageOverLimit = source.confirmClaudeUsageOverLimit;
  }
  if (typeof source.autoArchiveOnMerge === 'boolean') {
    out.autoArchiveOnMerge = source.autoArchiveOnMerge;
  }
  if (typeof source.maxConcurrent === 'number' && Number.isFinite(source.maxConcurrent)) {
    out.maxConcurrent = Math.max(1, Math.min(32, Math.floor(source.maxConcurrent)));
  }
  if (typeof source.maxOrchThreads === 'number' && Number.isFinite(source.maxOrchThreads)) {
    out.maxOrchThreads = clampMaxOrchThreads(source.maxOrchThreads);
  }
  if (typeof source.worktreeMaxCount === 'number' && Number.isFinite(source.worktreeMaxCount)) {
    out.worktreeMaxCount = Math.max(1, Math.min(500, Math.floor(source.worktreeMaxCount)));
  }
  if (
    typeof source.worktreeCleanupIntervalHours === 'number' &&
    Number.isFinite(source.worktreeCleanupIntervalHours)
  ) {
    out.worktreeCleanupIntervalHours = Math.max(
      1,
      Math.min(168, Math.floor(source.worktreeCleanupIntervalHours)),
    );
  }
  if (typeof source.worktreeLastCleanupAt === 'string' && source.worktreeLastCleanupAt.trim()) {
    out.worktreeLastCleanupAt = source.worktreeLastCleanupAt.trim();
  }
  if (typeof source.autoCleanupOrphans === 'boolean') {
    out.autoCleanupOrphans = source.autoCleanupOrphans;
  }
  if (typeof source.autoCleanupHistory === 'boolean') {
    out.autoCleanupHistory = source.autoCleanupHistory;
  }
  if (typeof source.historyMaxCount === 'number' && Number.isFinite(source.historyMaxCount)) {
    out.historyMaxCount = clampHistoryMaxCount(source.historyMaxCount);
  }
  if (typeof source.historyMaxDays === 'number' && Number.isFinite(source.historyMaxDays)) {
    out.historyMaxDays = clampHistoryMaxDays(source.historyMaxDays);
  }
  if (
    typeof source.historyCleanupIntervalHours === 'number' &&
    Number.isFinite(source.historyCleanupIntervalHours)
  ) {
    out.historyCleanupIntervalHours = Math.max(
      1,
      Math.min(168, Math.floor(source.historyCleanupIntervalHours)),
    );
  }
  if (typeof source.historyLastCleanupAt === 'string' && source.historyLastCleanupAt.trim()) {
    out.historyLastCleanupAt = source.historyLastCleanupAt.trim();
  }
  if (
    source.orchestrationQuotaOnLimit === 'switch_agent' ||
    source.orchestrationQuotaOnLimit === 'wait_reset'
  ) {
    out.orchestrationQuotaOnLimit = source.orchestrationQuotaOnLimit;
  }
  if (
    typeof source.orchestrationQuotaFallbackAgent === 'string' &&
    DEFAULT_AGENTS.has(source.orchestrationQuotaFallbackAgent as AgentKind) &&
    source.orchestrationQuotaFallbackAgent !== 'brightsy'
  ) {
    out.orchestrationQuotaFallbackAgent =
      source.orchestrationQuotaFallbackAgent as AgentKind;
  }
  if (source.followUpBehavior === 'queue' || source.followUpBehavior === 'steer') {
    out.followUpBehavior = source.followUpBehavior;
  }
  if (isAgentDoneSound(source.agentDoneSound)) {
    out.agentDoneSound = source.agentDoneSound;
  }
  if (typeof source.agentDoneCustomSoundName === 'string') {
    const name = source.agentDoneCustomSoundName.trim();
    if (name) out.agentDoneCustomSoundName = name.slice(0, 200);
  }
  copyReadAloudFromUnknown(source, out);
  return out;
}

function normalizeSettings(raw: unknown): AppSettings {
  const env: Record<string, string> = {};
  let claude: ClaudeHarnessSettings = {};
  let codex: CliExecutableSettings = {};
  let opencode: CliExecutableSettings = {};
  let brightsy: BrightsyHarnessSettings = {};
  let integrations: IntegrationsSettings = {};
  let defaults: DefaultsAppSettings = {};
  let projects: Record<string, ProjectProfileSettings> = {};
  let advanced: AdvancedAppSettings = {};
  let accounts: ManagedAccountsState = { ...EMPTY_MANAGED_ACCOUNTS };
  let environmentOwners: Record<string, EnvKeyOwner> | undefined;
  if (raw && typeof raw === 'object') {
    if ('environmentOwners' in raw) {
      environmentOwners = normalizeEnvOwners((raw as { environmentOwners?: unknown }).environmentOwners);
    }
    if ('environment' in raw) {
      const source = (raw as { environment?: unknown }).environment;
      if (source && typeof source === 'object') {
        for (const [k, v] of Object.entries(source as Record<string, unknown>)) {
          const key = k.trim();
          if (!key) continue;
          if (typeof v === 'string' && v.length > 0) env[key] = v;
        }
      }
    }
    if ('claude' in raw) {
      claude = normalizeClaude((raw as { claude?: unknown }).claude);
    }
    if ('codex' in raw) {
      codex = normalizeCliExecutable((raw as { codex?: unknown }).codex);
    }
    if ('opencode' in raw) {
      opencode = normalizeCliExecutable((raw as { opencode?: unknown }).opencode);
    }
    if ('brightsy' in raw) {
      brightsy = normalizeBrightsy((raw as { brightsy?: unknown }).brightsy);
    }
    if ('integrations' in raw) {
      integrations = normalizeIntegrations(
        (raw as { integrations?: unknown }).integrations,
      );
    }
    if ('defaults' in raw) {
      defaults = normalizeDefaults((raw as { defaults?: unknown }).defaults);
    }
    if ('projects' in raw) {
      projects = normalizeProjects((raw as { projects?: unknown }).projects);
    }
    if ('advanced' in raw) {
      advanced = normalizeAdvanced((raw as { advanced?: unknown }).advanced);
    }
    if ('accounts' in raw) {
      accounts = normalizeManagedAccounts((raw as { accounts?: unknown }).accounts);
    }
  }
  return {
    environment: env,
    ...(environmentOwners ? { environmentOwners } : {}),
    claude,
    codex,
    opencode,
    brightsy,
    integrations,
    defaults,
    projects,
    advanced,
    accounts,
  };
}

const EMPTY_SETTINGS: AppSettings = {
  environment: {},
  claude: {},
  codex: {},
  opencode: {},
  brightsy: {},
  integrations: {},
  defaults: {},
  projects: {},
  advanced: {},
  accounts: { ...EMPTY_MANAGED_ACCOUNTS },
};

function readSettingsFile(): AppSettings {
  const path = appSettingsPath();
  if (!existsSync(path)) return { ...EMPTY_SETTINGS };
  try {
    chmodOwnerOnly(path);
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return normalizeSettings(parsed);
  } catch {
    return { ...EMPTY_SETTINGS };
  }
}

function diskHoldsSecrets(disk: AppSettings): boolean {
  return (
    INTEGRATION_VAULT_KEYS.some((key) => Boolean(disk.integrations[key])) ||
    Object.keys(disk.environment).length > 0
  );
}

function mergeVault(disk: AppSettings): AppSettings {
  const vault = loadSecretVault();
  const environment = { ...(vault.environment ?? {}), ...disk.environment };
  const integrations = { ...disk.integrations };
  for (const key of INTEGRATION_VAULT_KEYS) {
    const stored = vault[key];
    if (stored && !integrations[key]) integrations[key] = stored;
  }
  return { ...disk, environment, integrations };
}

function persistSplit(settings: AppSettings): void {
  const integrations: IntegrationsSettings = { ...settings.integrations };
  const vault: SettingsSecretVault = { environment: settings.environment };
  for (const key of INTEGRATION_VAULT_KEYS) {
    vault[key] = integrations[key];
    delete integrations[key];
  }
  const previous = loadSecretVault();
  if (previous.remoteHostPrivateKey) vault.remoteHostPrivateKey = previous.remoteHostPrivateKey;
  if (previous.remotePhoneToken) vault.remotePhoneToken = previous.remotePhoneToken;
  writePrivateFile(
    appSettingsPath(),
    `${JSON.stringify({ ...settings, environment: {}, integrations }, null, 2)}\n`,
  );
  saveSecretVault(vault);
}

export function loadAppSettings(): AppSettings {
  const disk = readSettingsFile();
  const merged = mergeVault(disk);
  if (diskHoldsSecrets(disk)) persistSplit(merged);
  return merged;
}

export function saveAppSettings(settings: AppSettings): AppSettings {
  const normalized = normalizeSettings(settings);
  persistSplit(normalized);
  return normalized;
}

export function addManagedAccount(
  kind: ManagedAccountKind,
  label: string,
): AppSettings {
  const current = loadAppSettings();
  const id = randomUUID();
  const configDir = ensureManagedAccountDir(kind, id);
  const trimmed = label.trim().slice(0, 80) || (kind === 'claude' ? 'Claude' : 'Codex');
  const next = withAddedAccount(current.accounts, {
    id,
    kind,
    label: trimmed,
    configDir,
    createdAt: new Date().toISOString(),
  });
  return saveAppSettings({ ...current, accounts: next });
}

export function selectManagedAccount(
  kind: ManagedAccountKind,
  accountId: string | null,
): AppSettings {
  const current = loadAppSettings();
  return saveAppSettings({
    ...current,
    accounts: withSelectedAccount(current.accounts, kind, accountId),
  });
}

export function removeManagedAccount(id: string): AppSettings {
  const current = loadAppSettings();
  return saveAppSettings({
    ...current,
    accounts: withRemovedAccount(current.accounts, id),
  });
}

export function renameManagedAccount(id: string, label: string): AppSettings {
  const current = loadAppSettings();
  const trimmed = label.trim().slice(0, 80);
  if (!trimmed) return current;
  const accounts = current.accounts.accounts.map((a) =>
    a.id === id ? { ...a, label: trimmed } : a,
  );
  return saveAppSettings({
    ...current,
    accounts: { ...current.accounts, accounts },
  });
}

/**
 * Set or delete saved env keys. `owners` records who a set key belongs to
 * (null: shared); a key not named there keeps its record. A deleted key loses it.
 */
export function updateAppEnvironment(
  patch: Record<string, string | null | undefined>,
  owners?: Record<string, EnvKeyOwner | null>,
): AppSettings {
  const current = loadAppSettings();
  const environment = { ...current.environment };
  const environmentOwners = { ...(current.environmentOwners ?? {}) };
  for (const [key, value] of Object.entries(patch)) {
    const k = key.trim();
    if (!k) continue;
    if (value == null || value === '') {
      delete environment[k];
      delete environmentOwners[k];
    } else {
      environment[k] = value;
      const owner = owners?.[k];
      if (owner) environmentOwners[k] = owner;
      else if (owner === null) delete environmentOwners[k];
    }
  }
  return saveAppSettings({
    ...current,
    environment,
    ...(current.environmentOwners || owners ? { environmentOwners } : {}),
  });
}

export function updateClaudeSettings(
  patch: {
    executablePath?: string | null;
    chromeEnabled?: boolean;
  },
): AppSettings {
  const current = loadAppSettings();
  const claude: ClaudeHarnessSettings = { ...current.claude };
  if ('executablePath' in patch) {
    if (patch.executablePath == null || patch.executablePath.trim() === '') {
      delete claude.executablePath;
    } else {
      claude.executablePath = absoluteExecutablePath(patch.executablePath);
    }
  }
  if (typeof patch.chromeEnabled === 'boolean') {
    claude.chromeEnabled = patch.chromeEnabled;
  }
  return saveAppSettings({ ...current, claude });
}

export function updateBrightsySettings(
  patch: {
    executablePath?: string | null;
    cloudConnectEnabled?: boolean;
    cloudConnectAgent?: BrightsyCloudConnectAgent | null;
    injectWorktreeMcp?: boolean;
  },
): AppSettings {
  const current = loadAppSettings();
  const brightsy: BrightsyHarnessSettings = { ...current.brightsy };
  if ('executablePath' in patch) {
    if (patch.executablePath == null || patch.executablePath.trim() === '') {
      delete brightsy.executablePath;
    } else {
      brightsy.executablePath = absoluteExecutablePath(patch.executablePath);
    }
  }
  if (typeof patch.cloudConnectEnabled === 'boolean') {
    brightsy.cloudConnectEnabled = patch.cloudConnectEnabled;
  }
  if ('cloudConnectAgent' in patch) {
    if (patch.cloudConnectAgent == null) {
      delete brightsy.cloudConnectAgent;
    } else if (CLOUD_CONNECT_AGENTS.has(patch.cloudConnectAgent)) {
      brightsy.cloudConnectAgent = patch.cloudConnectAgent;
    }
  }
  if (typeof patch.injectWorktreeMcp === 'boolean') {
    brightsy.injectWorktreeMcp = patch.injectWorktreeMcp;
  }
  return saveAppSettings({ ...current, brightsy });
}

export function updateCodexSettings(
  patch: { executablePath?: string | null },
): AppSettings {
  const current = loadAppSettings();
  const codex: CliExecutableSettings = { ...current.codex };
  if ('executablePath' in patch) {
    if (patch.executablePath == null || patch.executablePath.trim() === '') {
      delete codex.executablePath;
    } else {
      codex.executablePath = absoluteExecutablePath(patch.executablePath);
    }
  }
  return saveAppSettings({ ...current, codex });
}

export function updateOpencodeSettings(
  patch: { executablePath?: string | null },
): AppSettings {
  const current = loadAppSettings();
  const opencode: CliExecutableSettings = { ...current.opencode };
  if ('executablePath' in patch) {
    if (patch.executablePath == null || patch.executablePath.trim() === '') {
      delete opencode.executablePath;
    } else {
      opencode.executablePath = absoluteExecutablePath(patch.executablePath);
    }
  }
  return saveAppSettings({ ...current, opencode });
}

export function updateIntegrationsSettings(
  patch: {
    linearApiKey?: string | null;
    linearClientId?: string | null;
    linearClientSecret?: string | null;
    issueSource?: IssueSource | null;
    slackClientId?: string | null;
    slackClientIds?: string[] | null;
    slackClientSecret?: string | null;
    slackAppToken?: string | null;
    slackListenEnabled?: boolean | null;
    mcpHttpEnabled?: boolean | null;
    mcpHttpPort?: number | null;
    slackDeviceId?: string | null;
    slackDeviceLabel?: string | null;
    remoteHostSecret?: string | null;
    remoteAccountToken?: string | null;
    remoteAccountEmail?: string | null;
    remoteRelayUrl?: string | null;
    githubGitAuthMode?: GithubGitAuthMode | null;
    githubPat?: string | null;
    abletimeAccessToken?: string | null;
    abletimeHost?: string | null;
    abletimeViewerName?: string | null;
    vercelToken?: string | null;
    vercelViewerName?: string | null;
    supabaseAccessToken?: string | null;
    supabaseViewerName?: string | null;
    posthogPersonalApiKey?: string | null;
    posthogHost?: string | null;
    posthogViewerName?: string | null;
    sentryAuthToken?: string | null;
    sentryHost?: string | null;
    sentryViewerName?: string | null;
  },
): AppSettings {
  const current = loadAppSettings();
  const integrations: IntegrationsSettings = { ...current.integrations };
  if ('linearApiKey' in patch) {
    if (patch.linearApiKey == null || patch.linearApiKey.trim() === '') {
      delete integrations.linearApiKey;
    } else {
      integrations.linearApiKey = patch.linearApiKey.trim();
    }
  }
  if ('linearClientId' in patch) {
    if (patch.linearClientId == null || patch.linearClientId.trim() === '') {
      delete integrations.linearClientId;
    } else {
      integrations.linearClientId = patch.linearClientId.trim();
    }
  }
  if ('linearClientSecret' in patch) {
    if (patch.linearClientSecret == null || patch.linearClientSecret.trim() === '') {
      delete integrations.linearClientSecret;
    } else {
      integrations.linearClientSecret = patch.linearClientSecret.trim();
    }
  }
  if ('issueSource' in patch) {
    if (patch.issueSource == null) {
      delete integrations.issueSource;
    } else if (ISSUE_SOURCES.has(patch.issueSource)) {
      integrations.issueSource = patch.issueSource;
    }
  }
  if ('slackClientId' in patch) {
    if (patch.slackClientId == null || patch.slackClientId.trim() === '') {
      delete integrations.slackClientId;
    } else {
      integrations.slackClientId = patch.slackClientId.trim();
    }
  }
  if ('slackClientIds' in patch) {
    const ids = mergeSlackClientIds(patch.slackClientIds ?? []);
    if (ids.length === 0) delete integrations.slackClientIds;
    else integrations.slackClientIds = ids;
  }
  if ('slackClientSecret' in patch) {
    if (patch.slackClientSecret == null || patch.slackClientSecret.trim() === '') {
      delete integrations.slackClientSecret;
    } else {
      integrations.slackClientSecret = patch.slackClientSecret.trim();
    }
  }
  if ('slackAppToken' in patch) {
    if (patch.slackAppToken == null || patch.slackAppToken.trim() === '') {
      delete integrations.slackAppToken;
    } else {
      integrations.slackAppToken = patch.slackAppToken.trim();
    }
  }
  if ('mcpHttpEnabled' in patch) {
    if (patch.mcpHttpEnabled == null) delete integrations.mcpHttpEnabled;
    else integrations.mcpHttpEnabled = Boolean(patch.mcpHttpEnabled);
  }
  if ('mcpHttpPort' in patch) {
    const port = clampMcpHttpPort(patch.mcpHttpPort);
    if (port === null) delete integrations.mcpHttpPort;
    else integrations.mcpHttpPort = port;
  }
  if ('slackListenEnabled' in patch) {
    if (patch.slackListenEnabled == null) {
      delete integrations.slackListenEnabled;
    } else {
      integrations.slackListenEnabled = Boolean(patch.slackListenEnabled);
    }
  }
  if ('slackDeviceId' in patch) {
    if (patch.slackDeviceId == null || patch.slackDeviceId.trim() === '') {
      delete integrations.slackDeviceId;
    } else {
      integrations.slackDeviceId = patch.slackDeviceId.trim();
    }
  }
  if ('slackDeviceLabel' in patch) {
    if (patch.slackDeviceLabel == null || patch.slackDeviceLabel.trim() === '') {
      delete integrations.slackDeviceLabel;
    } else {
      integrations.slackDeviceLabel = patch.slackDeviceLabel.trim().slice(0, 64);
    }
  }
  if ('remoteHostSecret' in patch) {
    if (patch.remoteHostSecret == null || patch.remoteHostSecret.trim() === '') {
      delete integrations.remoteHostSecret;
    } else {
      integrations.remoteHostSecret = patch.remoteHostSecret.trim();
    }
  }
  if ('remoteAccountToken' in patch) {
    if (patch.remoteAccountToken == null || patch.remoteAccountToken.trim() === '') {
      delete integrations.remoteAccountToken;
    } else {
      integrations.remoteAccountToken = patch.remoteAccountToken.trim();
    }
  }
  if ('remoteAccountEmail' in patch) {
    if (patch.remoteAccountEmail == null || patch.remoteAccountEmail.trim() === '') {
      delete integrations.remoteAccountEmail;
    } else {
      integrations.remoteAccountEmail = patch.remoteAccountEmail.trim().toLowerCase();
    }
  }
  if ('remoteRelayUrl' in patch) {
    const previous = remoteRelayUrl(integrations.remoteRelayUrl);
    if (patch.remoteRelayUrl == null || patch.remoteRelayUrl.trim() === '') {
      delete integrations.remoteRelayUrl;
    } else {
      const url = normalizeRemoteRelayUrl(patch.remoteRelayUrl);
      if (!url) {
        throw new Error(
          'Relay URL must be a WebSocket address, for example wss://relay.example.com/remote.',
        );
      }
      integrations.remoteRelayUrl = url;
    }
    const next = remoteRelayUrl(integrations.remoteRelayUrl);
    if (new URL(previous).origin !== new URL(next).origin) {
      delete integrations.remoteAccountToken;
      delete integrations.remoteAccountEmail;
    }
  }
  if ('githubGitAuthMode' in patch) {
    if (patch.githubGitAuthMode == null) {
      delete integrations.githubGitAuthMode;
    } else if (GIT_AUTH_MODES.has(patch.githubGitAuthMode)) {
      integrations.githubGitAuthMode = patch.githubGitAuthMode;
    }
  }
  if ('githubPat' in patch) {
    if (patch.githubPat == null || patch.githubPat.trim() === '') {
      delete integrations.githubPat;
    } else {
      integrations.githubPat = patch.githubPat.trim();
    }
  }
  if ('abletimeAccessToken' in patch) {
    if (patch.abletimeAccessToken == null || patch.abletimeAccessToken.trim() === '') {
      delete integrations.abletimeAccessToken;
      delete integrations.abletimeRefreshToken;
      delete integrations.abletimeTokenExpiresAt;
      delete integrations.abletimeViewerName;
    } else {
      integrations.abletimeAccessToken = patch.abletimeAccessToken.trim();
    }
  }
  if ('abletimeHost' in patch) {
    if (patch.abletimeHost == null || patch.abletimeHost.trim() === '') {
      delete integrations.abletimeHost;
    } else {
      integrations.abletimeHost = patch.abletimeHost.trim();
    }
  }
  if ('abletimeViewerName' in patch) {
    if (patch.abletimeViewerName == null || patch.abletimeViewerName.trim() === '') {
      delete integrations.abletimeViewerName;
    } else {
      integrations.abletimeViewerName = patch.abletimeViewerName.trim().slice(0, 120);
    }
  }
  if ('vercelToken' in patch) {
    if (patch.vercelToken == null || patch.vercelToken.trim() === '') {
      delete integrations.vercelToken;
      delete integrations.vercelViewerName;
    } else {
      integrations.vercelToken = patch.vercelToken.trim();
    }
  }
  if ('vercelViewerName' in patch) {
    if (patch.vercelViewerName == null || patch.vercelViewerName.trim() === '') {
      delete integrations.vercelViewerName;
    } else {
      integrations.vercelViewerName = patch.vercelViewerName.trim().slice(0, 120);
    }
  }
  if ('supabaseAccessToken' in patch) {
    if (patch.supabaseAccessToken == null || patch.supabaseAccessToken.trim() === '') {
      delete integrations.supabaseAccessToken;
      delete integrations.supabaseViewerName;
    } else {
      integrations.supabaseAccessToken = patch.supabaseAccessToken.trim();
    }
  }
  if ('supabaseViewerName' in patch) {
    if (patch.supabaseViewerName == null || patch.supabaseViewerName.trim() === '') {
      delete integrations.supabaseViewerName;
    } else {
      integrations.supabaseViewerName = patch.supabaseViewerName.trim().slice(0, 120);
    }
  }
  if ('posthogPersonalApiKey' in patch) {
    if (patch.posthogPersonalApiKey == null || patch.posthogPersonalApiKey.trim() === '') {
      delete integrations.posthogPersonalApiKey;
      delete integrations.posthogViewerName;
    } else {
      integrations.posthogPersonalApiKey = patch.posthogPersonalApiKey.trim();
    }
  }
  if ('posthogHost' in patch) {
    if (patch.posthogHost == null || patch.posthogHost.trim() === '') {
      delete integrations.posthogHost;
    } else {
      integrations.posthogHost = patch.posthogHost.trim();
    }
  }
  if ('posthogViewerName' in patch) {
    if (patch.posthogViewerName == null || patch.posthogViewerName.trim() === '') {
      delete integrations.posthogViewerName;
    } else {
      integrations.posthogViewerName = patch.posthogViewerName.trim().slice(0, 120);
    }
  }
  if ('sentryAuthToken' in patch) {
    if (patch.sentryAuthToken == null || patch.sentryAuthToken.trim() === '') {
      delete integrations.sentryAuthToken;
      delete integrations.sentryViewerName;
    } else {
      integrations.sentryAuthToken = patch.sentryAuthToken.trim();
    }
  }
  if ('sentryHost' in patch) {
    if (patch.sentryHost == null || patch.sentryHost.trim() === '') {
      delete integrations.sentryHost;
    } else {
      integrations.sentryHost = patch.sentryHost.trim();
    }
  }
  if ('sentryViewerName' in patch) {
    if (patch.sentryViewerName == null || patch.sentryViewerName.trim() === '') {
      delete integrations.sentryViewerName;
    } else {
      integrations.sentryViewerName = patch.sentryViewerName.trim().slice(0, 120);
    }
  }
  return saveAppSettings({ ...current, integrations });
}

export type DefaultsSettingsPatch = {
  agent?: AgentKind | null;
  acpHarness?: AcpHarnessId | null;
  model?: string | null;
  /** Effort level, or Conductor's `normal` (stored as medium). */
  effort?: ThinkingEffort | 'normal' | null;
  fast?: boolean | null;
  /** `null` clears the override (new chats use full autonomy). */
  autonomy?: Autonomy | null;
  notes?: string | null;
  /** All-projects autonomy dial: a policy sets that kind, `null` (or Ask) returns it to Ask. */
  outbound?: OutboundPoliciesPatch;
  /**
   * Orchestrator defaults. `null` clears the override (inherit account defaults).
   * Nested nulls clear that field only.
   */
  orchestrator?: {
    agent?: AgentKind | null;
    model?: string | null;
    effort?: ThinkingEffort | 'normal' | null;
    fast?: boolean | null;
    autonomy?: Autonomy | null;
  } | null;
};

function applyOrchestratorDefaultsPatch(
  current: OrchestratorDefaultsSettings | undefined,
  patch: NonNullable<DefaultsSettingsPatch['orchestrator']>,
): OrchestratorDefaultsSettings | undefined {
  const next: OrchestratorDefaultsSettings = { ...current };
  if ('agent' in patch) {
    if (patch.agent == null) {
      delete next.agent;
    } else if (isOrchestratorCapableAgent(patch.agent)) {
      next.agent = patch.agent;
    }
  }
  if ('model' in patch) {
    if (patch.model == null || patch.model.trim() === '') {
      delete next.model;
    } else {
      next.model = patch.model.trim();
    }
  }
  if ('effort' in patch) {
    if (patch.effort == null) {
      delete next.effort;
    } else {
      const effort = normalizeThinkingEffort(patch.effort);
      if (effort) next.effort = effort;
    }
  }
  if ('fast' in patch) {
    if (patch.fast == null) {
      delete next.fast;
    } else {
      next.fast = Boolean(patch.fast);
    }
  }
  if ('autonomy' in patch) {
    if (patch.autonomy == null) {
      delete next.autonomy;
    } else {
      const autonomy = normalizeAutonomy(patch.autonomy);
      if (autonomy) next.autonomy = autonomy;
    }
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

export function updateDefaultsSettings(patch: DefaultsSettingsPatch): AppSettings {
  const current = loadAppSettings();
  const defaults: DefaultsAppSettings = { ...current.defaults };
  if ('agent' in patch) {
    if (patch.agent == null) {
      delete defaults.agent;
    } else if (DEFAULT_AGENTS.has(patch.agent)) {
      defaults.agent = patch.agent;
    }
  }
  if (isAcpHarnessId(patch.acpHarness)) defaults.acpHarness = patch.acpHarness;
  else if ('acpHarness' in patch) delete defaults.acpHarness;
  if ('model' in patch) {
    if (patch.model == null || patch.model.trim() === '') {
      delete defaults.model;
    } else {
      defaults.model = patch.model.trim();
    }
  }
  if ('effort' in patch) {
    if (patch.effort == null) {
      delete defaults.effort;
    } else {
      const effort = normalizeThinkingEffort(patch.effort);
      if (effort) defaults.effort = effort;
    }
  }
  if ('fast' in patch) {
    if (patch.fast == null) {
      delete defaults.fast;
    } else {
      defaults.fast = Boolean(patch.fast);
    }
  }
  if ('autonomy' in patch) {
    if (patch.autonomy == null) {
      delete defaults.autonomy;
    } else {
      const autonomy = normalizeAutonomy(patch.autonomy);
      if (autonomy) defaults.autonomy = autonomy;
    }
  }
  if ('notes' in patch) {
    const notes = normalizeProfileNotes(patch.notes);
    if (!notes) delete defaults.notes;
    else defaults.notes = notes;
  }
  if (patch.outbound) {
    const outbound = patchOutboundPolicies(defaults.outbound, patch.outbound, { dropAsk: true });
    if (outbound) defaults.outbound = outbound;
    else delete defaults.outbound;
  }
  if ('orchestrator' in patch) {
    if (patch.orchestrator == null) {
      delete defaults.orchestrator;
    } else {
      const orchestrator = applyOrchestratorDefaultsPatch(
        defaults.orchestrator,
        patch.orchestrator,
      );
      if (orchestrator) defaults.orchestrator = orchestrator;
      else delete defaults.orchestrator;
    }
  }
  delete defaults.roles;
  delete defaults.role;
  return saveAppSettings({ ...current, defaults });
}

export function updateProjectProfileSettings(
  repoPath: string,
  patch: ProjectProfilePatch,
): AppSettings {
  const current = loadAppSettings();
  const key = profileRepoKey(repoPath);
  if (!key) return current;
  const projects = { ...current.projects };
  const next = applyProjectProfilePatch(projects[key], patch);
  if (next) projects[key] = next;
  else delete projects[key];
  return saveAppSettings({ ...current, projects });
}

/**
 * The policy for one kind of outbound action (Settings → Projects): the
 * project's own, a parent project's, the all-projects default, or Ask.
 */
export function resolveProjectOutboundPolicy(
  kind: OutboundKind,
  repoPath?: string | null,
  settings: Pick<AppSettings, 'projects' | 'defaults'> = loadAppSettings(),
): OutboundPolicy {
  return resolveOutboundPolicy(settings.projects, settings.defaults?.outbound, repoPath, kind).policy;
}


export {
  getDefaultAgent,
  getDefaultAutonomy,
  getDefaultEffort,
  getDefaultFast,
  getDefaultModel,
  resolveNewOrchestratorOptions,
  resolveNewThreadOptions,
  resolveOrchestratorDefaults,
  resolveThreadDefaults,
  type ResolvedThreadDefaults,
} from './thread-option-defaults.js';

/** Resolved Create / new-chat agent + model + thinking defaults. */
export {
  PROFILE_NOTES_MAX,
  foldLegacyRolesIntoNotes,
  formatAccountProfilePlaybookLine,
  formatProjectProfilePlaybookLines,
  formatViewerContextDirective,
  formatViewerContextReminder,
  formatWorkspaceProfileSuffix,
  resolveAccountProfile,
  resolveViewerProfile,
  type AccountProfile,
  type ResolvedAccountProfile,
  type ResolvedViewerProfile,
  type ViewerProfile,
} from './account-profile.js';

export function resolveAccountProfileFromSettings(
  settings: AppSettings = loadAppSettings(),
) {
  return resolveViewerProfile(settings.defaults);
}

export function resolveViewerProfileForRepo(
  repoPath?: string | null,
  settings: AppSettings = loadAppSettings(),
) {
  const key = findProjectProfileKey(settings.projects, repoPath);
  const project = key ? settings.projects[key] : undefined;
  return resolveViewerProfile(settings.defaults, project);
}

export function readViewerContext(repoPath?: string | null) {
  const settings = loadAppSettings();
  const key = findProjectProfileKey(settings.projects, repoPath);
  const resolved = resolveViewerProfile(
    settings.defaults,
    key ? settings.projects[key] : undefined,
  );
  return {
    account: resolved.accountNotes,
    project: resolved.projectNotes,
    combined: resolved.notes,
    repoPath: key ?? (repoPath?.trim() ? profileRepoKey(repoPath) : null),
  };
}

export type ViewerContextWriteResult =
  | {
      ok: true;
      scope: 'account' | 'project';
      context: string;
      repoPath?: string | null;
    }
  | {
      ok: false;
      error: string;
      message: string;
      current: string;
      proposed: string;
    };

const CONFIRM_ACCOUNT =
  'Show the user the proposed account context, call ask_user (Save this context / Do not save), wait for their answer, then retry with confirmed=true.';
const CONFIRM_PROJECT =
  'Show the user the proposed project context, call ask_user (Save this context / Do not save), wait for their answer, then retry with confirmed=true.';

export function writeViewerContext(input: {
  scope: 'account' | 'project';
  context: string;
  repoPath?: string | null;
  confirmed: boolean;
}): ViewerContextWriteResult {
  const proposed = normalizeProfileNotes(input.context);
  if (input.scope === 'project') {
    const settings = loadAppSettings();
    const key =
      findProjectProfileKey(settings.projects, input.repoPath) ??
      profileRepoKey(input.repoPath ?? '');
    if (!key) {
      return {
        ok: false,
        error: 'repoPath required',
        message: 'Pass repoPath (or run from a registered worktree) when updating project context.',
        current: '',
        proposed,
      };
    }
    const current = resolveViewerProfileForRepo(key, settings).projectNotes;
    if (!input.confirmed) {
      return {
        ok: false,
        error: 'Confirmation required',
        message: CONFIRM_PROJECT,
        current,
        proposed,
      };
    }
    updateProjectProfileSettings(key, { notes: proposed || null });
    return { ok: true, scope: 'project', context: proposed, repoPath: key };
  }
  const current = resolveAccountProfileFromSettings().accountNotes;
  if (!input.confirmed) {
    return {
      ok: false,
      error: 'Confirmation required',
      message: CONFIRM_ACCOUNT,
      current,
      proposed,
    };
  }
  updateDefaultsSettings({ notes: proposed || null });
  return { ok: true, scope: 'account', context: proposed };
}

export function isLinearConnected(
  settings: AppSettings = loadAppSettings(),
): boolean {
  return hasLinearCredentials(settings.integrations);
}

/** Persist Linear OAuth tokens after authorize or refresh. */
export function saveLinearOAuth(input: {
  accessToken: string;
  refreshToken?: string;
  expiresIn?: number;
  viewerName?: string;
  organizationName?: string;
}): AppSettings {
  const current = loadAppSettings();
  const integrations: IntegrationsSettings = { ...current.integrations };
  integrations.linearAccessToken = input.accessToken.trim();
  if (input.refreshToken?.trim()) {
    integrations.linearRefreshToken = input.refreshToken.trim();
  }
  if (typeof input.expiresIn === 'number' && Number.isFinite(input.expiresIn)) {
    integrations.linearTokenExpiresAt = Date.now() + Math.max(0, input.expiresIn) * 1000;
  }
  if (input.viewerName?.trim()) {
    integrations.linearViewerName = input.viewerName.trim().slice(0, 120);
  }
  if (input.organizationName?.trim()) {
    integrations.linearOrganizationName = input.organizationName.trim().slice(0, 120);
  }
  return saveAppSettings({ ...current, integrations });
}

/** Clear Linear OAuth tokens and API key. Does not revoke remotely. */
export function disconnectLinearConnection(): AppSettings {
  const current = loadAppSettings();
  const integrations: IntegrationsSettings = { ...current.integrations };
  delete integrations.linearApiKey;
  delete integrations.linearAccessToken;
  delete integrations.linearRefreshToken;
  delete integrations.linearTokenExpiresAt;
  delete integrations.linearViewerName;
  delete integrations.linearOrganizationName;
  return saveAppSettings({ ...current, integrations });
}

function hasPosthogCredentials(integrations: IntegrationsSettings): boolean {
  return Boolean(
    integrations.posthogAccessToken?.trim() ||
      integrations.posthogRefreshToken?.trim() ||
      integrations.posthogPersonalApiKey?.trim(),
  );
}

/** True when Settings → Connectors has PostHog OAuth or a legacy personal API key. */
export function isPosthogConnected(settings: AppSettings = loadAppSettings()): boolean {
  return hasPosthogCredentials(settings.integrations);
}

/** Persist PostHog OAuth tokens after authorize or refresh. Drops a legacy API key. */
export function savePosthogOAuth(input: {
  accessToken: string;
  refreshToken?: string;
  expiresIn?: number;
  host?: string;
  viewerName?: string;
}): AppSettings {
  const current = loadAppSettings();
  const integrations: IntegrationsSettings = { ...current.integrations };
  integrations.posthogAccessToken = input.accessToken.trim();
  if (input.refreshToken?.trim()) integrations.posthogRefreshToken = input.refreshToken.trim();
  if (typeof input.expiresIn === 'number' && Number.isFinite(input.expiresIn)) {
    integrations.posthogTokenExpiresAt = Date.now() + Math.max(0, input.expiresIn) * 1000;
  }
  if (input.host?.trim()) integrations.posthogHost = input.host.trim();
  if (input.viewerName?.trim()) integrations.posthogViewerName = input.viewerName.trim().slice(0, 120);
  delete integrations.posthogPersonalApiKey;
  return saveAppSettings({ ...current, integrations });
}

/** True when Sideboard has an AbleTime OAuth token, PAT, or org key stored. */
export function isAbleTimeConnected(
  settings: AppSettings = loadAppSettings(),
): boolean {
  return Boolean(
    settings.integrations.abletimeAccessToken?.trim() ||
      settings.integrations.abletimeRefreshToken?.trim(),
  );
}

export function getAbleTimeAccessToken(
  settings: AppSettings = loadAppSettings(),
): string | null {
  const token = settings.integrations.abletimeAccessToken?.trim();
  return token || null;
}

export function getAbleTimeHost(
  settings: AppSettings = loadAppSettings(),
): string {
  return settings.integrations.abletimeHost?.trim() || 'https://track.abletime.com';
}

/** Persist AbleTime PAT / org key / OAuth tokens after a successful connect. */
export function saveAbleTimeConnection(input: {
  accessToken: string;
  refreshToken?: string | null;
  expiresIn?: number;
  host?: string | null;
  viewerName?: string | null;
}): AppSettings {
  const current = loadAppSettings();
  const integrations: IntegrationsSettings = { ...current.integrations };
  integrations.abletimeAccessToken = input.accessToken.trim();
  if (input.refreshToken?.trim()) {
    integrations.abletimeRefreshToken = input.refreshToken.trim();
  }
  if (typeof input.expiresIn === 'number' && Number.isFinite(input.expiresIn)) {
    integrations.abletimeTokenExpiresAt = Date.now() + Math.max(0, input.expiresIn) * 1000;
  }
  if (input.host?.trim()) {
    integrations.abletimeHost = input.host.trim();
  }
  if (input.viewerName?.trim()) {
    integrations.abletimeViewerName = input.viewerName.trim().slice(0, 120);
  }
  return saveAppSettings({ ...current, integrations });
}

/** Clear AbleTime PAT, host, and viewer. Does not revoke remotely. */
export function disconnectAbleTimeConnection(): AppSettings {
  const current = loadAppSettings();
  const integrations: IntegrationsSettings = { ...current.integrations };
  delete integrations.abletimeAccessToken;
  delete integrations.abletimeRefreshToken;
  delete integrations.abletimeTokenExpiresAt;
  delete integrations.abletimeViewerName;
  delete integrations.abletimeHost;
  return saveAppSettings({ ...current, integrations });
}

/** Preferred issue source (default GitHub). */
export function getIssueSource(
  settings: AppSettings = loadAppSettings(),
): IssueSource {
  return settings.integrations.issueSource ?? 'github';
}

/** Declared GitHub git-auth mode (default `auto`). */
export function getGithubGitAuthMode(
  settings: AppSettings = loadAppSettings(),
): GithubGitAuthMode {
  return settings.integrations.githubGitAuthMode ?? 'auto';
}

/** Stored GitHub PAT for `token` mode (null when unset). */
export function getGithubPat(
  settings: AppSettings = loadAppSettings(),
): string | null {
  const pat = settings.integrations.githubPat?.trim();
  return pat || null;
}

/**
 * Whether this preferred source can list issues today.
 */
export function isIssueSourceConnected(
  source: IssueSource,
  settings: AppSettings = loadAppSettings(),
): boolean {
  if (source === 'github') return true;
  if (source === 'linear') return isLinearConnected(settings);
  if (source === 'abletime') return isAbleTimeConnected(settings);
  return false;
}

/**
 * Runtime issue source: honors preference, but falls back to GitHub when
 * the preferred tracker is not connected.
 */
export function resolveEffectiveIssueSource(
  settings: AppSettings = loadAppSettings(),
): IssueSource {
  const preferred = getIssueSource(settings);
  if (isIssueSourceConnected(preferred, settings)) return preferred;
  return 'github';
}

export function getLinearApiKey(
  settings: AppSettings = loadAppSettings(),
): string | null {
  const key = settings.integrations.linearApiKey?.trim();
  return key || null;
}

export function brightsyCloudConnectEnabled(
  settings: AppSettings = loadAppSettings(),
): boolean {
  return Boolean(settings.brightsy.cloudConnectEnabled);
}

export const DEFAULT_MCP_HTTP_PORT = 8790;

/** A usable unprivileged TCP port, or null. */
export function clampMcpHttpPort(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  return value >= 1024 && value <= 65535 ? value : null;
}

/** Settings → Remote → Assistants: serve MCP over HTTP on loopback. Default off. */
export function mcpHttpSettings(settings: AppSettings = loadAppSettings()): { enabled: boolean; port: number } {
  return {
    enabled: settings.integrations.mcpHttpEnabled === true,
    port: settings.integrations.mcpHttpPort ?? DEFAULT_MCP_HTTP_PORT,
  };
}

/** Slack Socket Mode inbound (Settings → Collaboration). Default off. */
export function slackListenEnabled(
  settings: AppSettings = loadAppSettings(),
): boolean {
  return settings.integrations.slackListenEnabled === true;
}

/**
 * App-level token for Slack Socket Mode (`xapp-…`).
 * Env `SIDEBOARD_SLACK_APP_TOKEN` wins over settings.
 */
export function slackAppLevelToken(
  settings: AppSettings = loadAppSettings(),
): string {
  return (
    process.env.SIDEBOARD_SLACK_APP_TOKEN?.trim() ||
    settings.integrations.slackAppToken?.trim() ||
    ''
  );
}

/** Default off — worktree agents only get Brightsy MCP on ask / prior use. */
export function brightsyInjectWorktreeMcpEnabled(
  settings: AppSettings = loadAppSettings(),
): boolean {
  return Boolean(settings.brightsy.injectWorktreeMcp);
}

/**
 * Local agent for the Brightsy cloud coordinator.
 * Prefer Settings → Default orchestrator agent, then Account → Default agent,
 * when that agent can run orchestration (Claude / Cursor / Codex / OpenCode).
 * `cloudConnectAgent` is only a fallback when neither can orchestrate (e.g. Brightsy).
 */
export function brightsyCloudConnectAgent(
  settings: AppSettings = loadAppSettings(),
): BrightsyCloudConnectAgent {
  const fallback =
    settings.brightsy.cloudConnectAgent &&
    CLOUD_CONNECT_AGENTS.has(settings.brightsy.cloudConnectAgent)
      ? settings.brightsy.cloudConnectAgent
      : ('claude' as BrightsyCloudConnectAgent);
  const orchAgent = settings.defaults.orchestrator?.agent;
  if (orchAgent && CLOUD_CONNECT_AGENTS.has(orchAgent as BrightsyCloudConnectAgent)) {
    return orchAgent as BrightsyCloudConnectAgent;
  }
  const preferred = getDefaultAgent(settings);
  if (CLOUD_CONNECT_AGENTS.has(preferred as BrightsyCloudConnectAgent)) {
    return preferred as BrightsyCloudConnectAgent;
  }
  return fallback;
}

export function updateAdvancedSettings(
  patch: Partial<AdvancedAppSettings>,
): AppSettings {
  const current = loadAppSettings();
  const advanced: AdvancedAppSettings = { ...current.advanced };
  if (typeof patch.autoRenameBranch === 'boolean') {
    advanced.autoRenameBranch = patch.autoRenameBranch;
  }
  if (patch.branchPrefix === null || patch.branchPrefix === '') {
    delete advanced.branchPrefix;
  } else if (typeof patch.branchPrefix === 'string') {
    const prefix = sanitizeGitBranchPrefix(patch.branchPrefix);
    if (prefix) advanced.branchPrefix = prefix;
    else delete advanced.branchPrefix;
  }
  if (typeof patch.autoRunAfterSetup === 'boolean') {
    advanced.autoRunAfterSetup = patch.autoRunAfterSetup;
  }
  if (typeof patch.caffeinateWhileRunning === 'boolean') {
    advanced.caffeinateWhileRunning = patch.caffeinateWhileRunning;
  }
  if (typeof patch.caffeinateWhileSlackListen === 'boolean') {
    advanced.caffeinateWhileSlackListen = patch.caffeinateWhileSlackListen;
    delete advanced.caffeinateWhileCloudConnect;
  } else if (typeof patch.caffeinateWhileCloudConnect === 'boolean') {
    advanced.caffeinateWhileSlackListen = patch.caffeinateWhileCloudConnect;
    delete advanced.caffeinateWhileCloudConnect;
  }
  if (typeof patch.caffeinateWhileSchedules === 'boolean') {
    advanced.caffeinateWhileSchedules = patch.caffeinateWhileSchedules;
  }
  if (typeof patch.deleteBranchOnPurge === 'boolean') {
    advanced.deleteBranchOnPurge = patch.deleteBranchOnPurge;
  }
  if (typeof patch.cowboyMode === 'boolean') {
    advanced.cowboyMode = patch.cowboyMode;
  }
  if (typeof patch.wakeOrchestratorOnGithubEdges === 'boolean') {
    advanced.wakeOrchestratorOnGithubEdges = patch.wakeOrchestratorOnGithubEdges;
  }
  if (typeof patch.ticketAssignOpensWorkspace === 'boolean') {
    advanced.ticketAssignOpensWorkspace = patch.ticketAssignOpensWorkspace;
    if (!patch.ticketAssignOpensWorkspace) markTicketAssignNeedsBaseline();
  }
  if (typeof patch.showCost === 'boolean') advanced.showCost = patch.showCost;
  if (typeof patch.computerUse === 'boolean') advanced.computerUse = patch.computerUse;
  if (typeof patch.crossAgentReview === 'boolean') advanced.crossAgentReview = patch.crossAgentReview;
  if (isChatTextScale(patch.chatTextScale)) {
    advanced.chatTextScale = patch.chatTextScale;
  }
  if (isUsageOnLimit(patch.usageOnLimit)) {
    advanced.usageOnLimit = patch.usageOnLimit;
    advanced.confirmClaudeUsageOverLimit = patch.usageOnLimit === 'confirm';
    if (patch.usageOnLimit === 'switch_agent' || patch.usageOnLimit === 'wait_reset') {
      advanced.orchestrationQuotaOnLimit = patch.usageOnLimit;
    }
  } else if (typeof patch.confirmClaudeUsageOverLimit === 'boolean') {
    advanced.confirmClaudeUsageOverLimit = patch.confirmClaudeUsageOverLimit;
    if (patch.confirmClaudeUsageOverLimit) advanced.usageOnLimit = 'confirm';
    else if (advanced.usageOnLimit === 'confirm') advanced.usageOnLimit = 'keep_going';
  }
  if (typeof patch.autoArchiveOnMerge === 'boolean') {
    advanced.autoArchiveOnMerge = patch.autoArchiveOnMerge;
  }
  if (typeof patch.maxConcurrent === 'number' && Number.isFinite(patch.maxConcurrent)) {
    advanced.maxConcurrent = Math.max(1, Math.min(32, Math.floor(patch.maxConcurrent)));
  }
  if (typeof patch.maxOrchThreads === 'number' && Number.isFinite(patch.maxOrchThreads)) {
    advanced.maxOrchThreads = clampMaxOrchThreads(patch.maxOrchThreads);
  }
  if (typeof patch.worktreeMaxCount === 'number' && Number.isFinite(patch.worktreeMaxCount)) {
    advanced.worktreeMaxCount = Math.max(1, Math.min(500, Math.floor(patch.worktreeMaxCount)));
  }
  if (
    typeof patch.worktreeCleanupIntervalHours === 'number' &&
    Number.isFinite(patch.worktreeCleanupIntervalHours)
  ) {
    advanced.worktreeCleanupIntervalHours = Math.max(
      1,
      Math.min(168, Math.floor(patch.worktreeCleanupIntervalHours)),
    );
  }
  if (typeof patch.worktreeLastCleanupAt === 'string') {
    advanced.worktreeLastCleanupAt = patch.worktreeLastCleanupAt;
  }
  if (typeof patch.autoCleanupOrphans === 'boolean') {
    advanced.autoCleanupOrphans = patch.autoCleanupOrphans;
  }
  if (typeof patch.autoCleanupHistory === 'boolean') {
    advanced.autoCleanupHistory = patch.autoCleanupHistory;
  }
  if (typeof patch.historyMaxCount === 'number' && Number.isFinite(patch.historyMaxCount)) {
    advanced.historyMaxCount = clampHistoryMaxCount(patch.historyMaxCount);
  }
  if (typeof patch.historyMaxDays === 'number' && Number.isFinite(patch.historyMaxDays)) {
    advanced.historyMaxDays = clampHistoryMaxDays(patch.historyMaxDays);
  }
  if (
    typeof patch.historyCleanupIntervalHours === 'number' &&
    Number.isFinite(patch.historyCleanupIntervalHours)
  ) {
    advanced.historyCleanupIntervalHours = Math.max(
      1,
      Math.min(168, Math.floor(patch.historyCleanupIntervalHours)),
    );
  }
  if (typeof patch.historyLastCleanupAt === 'string') {
    advanced.historyLastCleanupAt = patch.historyLastCleanupAt;
  }
  if (
    patch.orchestrationQuotaOnLimit === 'switch_agent' ||
    patch.orchestrationQuotaOnLimit === 'wait_reset'
  ) {
    advanced.orchestrationQuotaOnLimit = patch.orchestrationQuotaOnLimit;
  }
  if (
    typeof patch.orchestrationQuotaFallbackAgent === 'string' &&
    DEFAULT_AGENTS.has(patch.orchestrationQuotaFallbackAgent) &&
    patch.orchestrationQuotaFallbackAgent !== 'brightsy'
  ) {
    advanced.orchestrationQuotaFallbackAgent = patch.orchestrationQuotaFallbackAgent;
  }
  if (patch.followUpBehavior === 'queue' || patch.followUpBehavior === 'steer') {
    advanced.followUpBehavior = patch.followUpBehavior;
  }
  if (isAgentDoneSound(patch.agentDoneSound)) {
    advanced.agentDoneSound = patch.agentDoneSound;
  }
  if (patch.agentDoneCustomSoundName === null || patch.agentDoneCustomSoundName === '') {
    delete advanced.agentDoneCustomSoundName;
  } else if (typeof patch.agentDoneCustomSoundName === 'string') {
    const name = patch.agentDoneCustomSoundName.trim();
    if (name) advanced.agentDoneCustomSoundName = name.slice(0, 200);
    else delete advanced.agentDoneCustomSoundName;
  }
  patchReadAloudSettings(patch, advanced);
  return saveAppSettings({ ...current, advanced });
}

/** Conductor default: on. */
export function autoRenameBranchEnabled(
  settings: AppSettings = loadAppSettings(),
): boolean {
  return settings.advanced.autoRenameBranch !== false;
}

/** Saved account prefix, or null when empty (no default). */
export function gitBranchPrefixSetting(
  settings: AppSettings = loadAppSettings(),
): string | null {
  return sanitizeGitBranchPrefix(settings.advanced.branchPrefix);
}

export function autoRunAfterSetupEnabled(settings: AppSettings = loadAppSettings()): boolean {
  return Boolean(settings.advanced.autoRunAfterSetup);
}

export function caffeinateWhileRunningEnabled(settings: AppSettings = loadAppSettings()): boolean {
  return Boolean(settings.advanced.caffeinateWhileRunning);
}

export function caffeinateWhileSlackListenEnabled(settings: AppSettings = loadAppSettings()): boolean {
  return Boolean(settings.advanced.caffeinateWhileSlackListen);
}

export function caffeinateWhileSchedulesEnabled(settings: AppSettings = loadAppSettings()): boolean {
  return Boolean(settings.advanced.caffeinateWhileSchedules);
}

/** @deprecated Use caffeinateWhileSlackListenEnabled. */
export function caffeinateWhileCloudConnectEnabled(
  settings: AppSettings = loadAppSettings(),
): boolean {
  return caffeinateWhileSlackListenEnabled(settings);
}

export function deleteBranchOnPurgeEnabled(settings: AppSettings = loadAppSettings()): boolean {
  return Boolean(settings.advanced.deleteBranchOnPurge);
}

/** Default off. When on, create may use the project checkout on the default branch. */
export function cowboyModeEnabled(settings: AppSettings = loadAppSettings()): boolean {
  return Boolean(settings.advanced.cowboyMode);
}

/** Default off. Host poller no-ops until this is turned on. */
export function wakeOrchestratorOnGithubEdgesEnabled(
  settings: AppSettings = loadAppSettings(),
): boolean {
  return Boolean(settings.advanced.wakeOrchestratorOnGithubEdges);
}

export function ticketAssignOpensWorkspaceEnabled(settings: AppSettings = loadAppSettings()): boolean {
  return Boolean(settings.advanced.ticketAssignOpensWorkspace);
}

/** Settings → Advanced → Show cost (when available) (default off). */
export function showCostEnabled(settings: AppSettings = loadAppSettings()): boolean {
  return Boolean(settings.advanced.showCost);
}

/** Settings → Advanced → Computer use (default off). */
export function computerUseEnabled(settings: AppSettings = loadAppSettings()): boolean {
  return Boolean(settings.advanced.computerUse);
}

/** Settings → Advanced → Review on a different agent (default on). */
export function crossAgentReviewEnabled(settings: AppSettings = loadAppSettings()): boolean {
  return settings.advanced.crossAgentReview !== false;
}

/** Settings → Advanced → Chat text size (default 1.2× the left nav). */
export function chatTextScale(
  settings: AppSettings = loadAppSettings(),
): ChatTextScale {
  return isChatTextScale(settings.advanced.chatTextScale)
    ? settings.advanced.chatTextScale
    : CHAT_TEXT_SCALE_DEFAULT;
}

/** Settings → Advanced → Confirm with user when usage is over the limit. */
export function confirmClaudeUsageOverLimitEnabled(
  settings: AppSettings = loadAppSettings(),
): boolean {
  return usageOnLimit(settings) === 'confirm';
}

/** Conductor-style opt-in — default off. */
export function autoArchiveOnMergeEnabled(
  settings: AppSettings = loadAppSettings(),
): boolean {
  return Boolean(settings.advanced.autoArchiveOnMerge);
}

export function autoCleanupOrphansEnabled(
  settings: AppSettings = loadAppSettings(),
): boolean {
  return Boolean(settings.advanced.autoCleanupOrphans);
}

/** Settings → History cap. Default on so the archive cannot grow forever. */
export function autoCleanupHistoryEnabled(
  settings: AppSettings = loadAppSettings(),
): boolean {
  return settings.advanced.autoCleanupHistory !== false;
}

export function historyMaxCount(
  settings: AppSettings = loadAppSettings(),
): number {
  return clampHistoryMaxCount(settings.advanced.historyMaxCount ?? HISTORY_MAX_COUNT_DEFAULT);
}

export function historyMaxDays(
  settings: AppSettings = loadAppSettings(),
): number {
  return clampHistoryMaxDays(settings.advanced.historyMaxDays ?? HISTORY_MAX_DAYS_DEFAULT);
}

/** Unified over-limit policy (default: keep going). */
export function usageOnLimit(
  settings: AppSettings = loadAppSettings(),
): UsageOnLimit {
  return resolveUsageOnLimit(settings.advanced);
}

/** @deprecated Prefer {@link usageOnLimit}. */
export function orchestrationQuotaOnLimit(
  settings: AppSettings = loadAppSettings(),
): OrchestrationQuotaOnLimit {
  const action = usageOnLimit(settings);
  return action === 'wait_reset' ? 'wait_reset' : 'switch_agent';
}

/** Default fallback agent for orchestration session-limit continue (cursor). */
export function orchestrationQuotaFallbackAgent(
  settings: AppSettings = loadAppSettings(),
): AgentKind {
  const preferred = settings.advanced.orchestrationQuotaFallbackAgent;
  if (preferred && DEFAULT_AGENTS.has(preferred) && preferred !== 'brightsy') {
    return preferred;
  }
  return 'cursor';
}

/** Conductor default: steer — skip the queue and start the follow-up now. */
export function followUpBehavior(
  settings: AppSettings = loadAppSettings(),
): FollowUpBehavior {
  return settings.advanced.followUpBehavior === 'queue' ? 'queue' : 'steer';
}

/** Default: none (silent). Prefer `goal` when the user enables a sound. */
export function agentDoneSound(
  settings: AppSettings = loadAppSettings(),
): AgentDoneSound {
  return isAgentDoneSound(settings.advanced.agentDoneSound)
    ? settings.advanced.agentDoneSound
    : 'none';
}

export function maxConcurrentAgents(
  settings: AppSettings = loadAppSettings(),
): number {
  const n = settings.advanced.maxConcurrent;
  if (typeof n === 'number' && Number.isFinite(n)) {
    return Math.max(1, Math.min(32, Math.floor(n)));
  }
  return 5;
}

/** Default child-workspace cap for one orchestration chat. */
export const MAX_ORCH_THREADS_DEFAULT = 5;
/** Inclusive bounds for {@link AdvancedAppSettings.maxOrchThreads}. */
export const MAX_ORCH_THREADS_MIN = 1;
export const MAX_ORCH_THREADS_MAX = 32;

function clampMaxOrchThreads(n: number): number {
  return Math.max(MAX_ORCH_THREADS_MIN, Math.min(MAX_ORCH_THREADS_MAX, Math.floor(n)));
}

/** Child workspaces one orchestration chat may create (Settings → Advanced). */
export function maxOrchThreads(settings: AppSettings = loadAppSettings()): number {
  const n = settings.advanced.maxOrchThreads;
  if (typeof n === 'number' && Number.isFinite(n)) return clampMaxOrchThreads(n);
  return MAX_ORCH_THREADS_DEFAULT;
}

/** Binary name or absolute path used to spawn Claude Code. */
export function resolveClaudeExecutable(
  settings: AppSettings = loadAppSettings(),
): string {
  return resolveAgentExecutable('claude', settings);
}

/** CLI agents that support a custom executable path override. */
export type CliAgentKind = 'claude' | 'codex' | 'opencode' | 'brightsy';

const DEFAULT_CLI_BIN: Record<CliAgentKind, string> = {
  claude: 'claude',
  codex: 'codex',
  opencode: 'opencode',
  brightsy: 'brightsy',
};

/** Binary name or absolute path for a CLI agent (custom path when set). */
export function resolveAgentExecutable(
  agent: CliAgentKind,
  settings: AppSettings = loadAppSettings(),
): string {
  const fallback = DEFAULT_CLI_BIN[agent];
  if (agent === 'claude') {
    const override = settings.claude.executablePath?.trim();
    return override || fallback;
  }
  if (agent === 'codex') {
    const override = settings.codex.executablePath?.trim();
    return override || fallback;
  }
  if (agent === 'opencode') {
    const override = settings.opencode.executablePath?.trim();
    return override || fallback;
  }
  const override = settings.brightsy.executablePath?.trim();
  return override || fallback;
}

export function updateAgentExecutable(
  agent: CliAgentKind,
  executablePath: string | null,
): AppSettings {
  if (agent === 'claude') {
    return updateClaudeSettings({ executablePath });
  }
  if (agent === 'codex') {
    return updateCodexSettings({ executablePath });
  }
  if (agent === 'opencode') {
    return updateOpencodeSettings({ executablePath });
  }
  return updateBrightsySettings({ executablePath });
}

export function claudeChromeEnabled(settings: AppSettings = loadAppSettings()): boolean {
  return Boolean(settings.claude.chromeEnabled);
}

/**
 * Apply Sideboard-managed environment onto a process env object.
 * Settings → Environment fills gaps only (shell wins). Connected connector
 * tokens overwrite those keys: Settings → Connectors is the source for
 * Vercel, Supabase, and Sentry. PostHog stays in the vault for `posthog_api`;
 * `POSTHOG_PERSONAL_API_KEY` and `POSTHOG_HOST` are removed from the child env.
 *
 * `omitKey` leaves saved keys out (another project's prefixed keys). Process
 * envs go through `env-scope.ts`, which passes it.
 */
export function applyAppEnvironment(
  target: NodeJS.ProcessEnv = process.env,
  settings: AppSettings = loadAppSettings(),
  omitKey?: (key: string) => boolean,
): NodeJS.ProcessEnv {
  for (const [key, value] of Object.entries(settings.environment)) {
    if (!key || value == null || value === '') continue;
    if (omitKey?.(key)) continue;
    if (target[key] == null || target[key] === '') {
      target[key] = value;
    }
  }
  applyOptionalServiceTokens(target, settings.integrations);
  return target;
}

function assignEnv(
  target: NodeJS.ProcessEnv,
  key: string,
  value: string | undefined,
): void {
  const v = value?.trim();
  if (!key || !v) return;
  target[key] = v;
}

const POSTHOG_AGENT_ENV_KEYS = ['POSTHOG_PERSONAL_API_KEY', 'POSTHOG_HOST'];

/** PostHog credentials stay in the vault for `posthog_api`; no child env carries them. */
export function isAgentScrubbedEnvKey(key: string): boolean {
  return POSTHOG_AGENT_ENV_KEYS.includes(key);
}

/** Drop PostHog credentials so a shell export cannot bypass `posthog_api`. */
function scrubPosthogAgentEnv(target: NodeJS.ProcessEnv): void {
  for (const key of POSTHOG_AGENT_ENV_KEYS) delete target[key];
}

/** Connected optional-service tokens overwrite inherited env for those keys. */
function applyOptionalServiceTokens(
  target: NodeJS.ProcessEnv,
  integrations: IntegrationsSettings,
): void {
  assignEnv(target, 'VERCEL_TOKEN', integrations.vercelToken);
  assignEnv(target, 'SUPABASE_ACCESS_TOKEN', integrations.supabaseAccessToken);
  scrubPosthogAgentEnv(target);
  assignEnv(target, 'SENTRY_AUTH_TOKEN', integrations.sentryAuthToken);
  assignEnv(
    target,
    'SENTRY_URL',
    integrations.sentryAuthToken
      ? integrations.sentryHost || 'https://sentry.io'
      : undefined,
  );
}

/**
 * Env for a child process: host env (or `base`) + Sideboard settings (settings
 * fill gaps). Agent spawns call `projectChildEnv` (env-scope.ts), which passes
 * `omitKey` and a `base` without other projects' keys.
 */
export function childEnvWithAppSettings(
  extra?: Record<string, string | undefined>,
  omitKey?: (key: string) => boolean,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const settings = loadAppSettings();
  // Strip host Electron/Chromium keys so Claude Code / Cursor / nested
  // electron-vite do not attach to Sideboard.app's GPU/crashpad.
  // Intentional extras (e.g. ELECTRON_RUN_AS_NODE for asar scripts) re-apply after.
  const env = stripNestedElectronEnv({ ...base });
  applyAppEnvironment(env, settings, omitKey);
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v != null) env[k] = v;
    }
  }
  scrubPosthogAgentEnv(env);
  return env;
}

export function harnessEnvKey(harness: HarnessId): string | null {
  return HARNESS_ENV_KEYS[harness];
}
