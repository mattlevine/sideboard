import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  AcpHarnessId,
  AdvancedAppSettings,
  AgentDoneSound,
  AgentKind,
  AgentSetupActionResult,
  AgentStatus,
  Autonomy,
  BrightsySession,
  CliAgentKind,
  ProjectProfilePatch,
  PublicAppSettings,
  ThinkingEffort,
  Thread,
  Workspace,
} from '@sideboard-ai/core';
import { isUsageOnLimit, resolveUsageOnLimit } from '@sideboard/usage-on-limit';
import {
  HISTORY_MAX_COUNT_DEFAULT,
  HISTORY_MAX_COUNT_MAX,
  HISTORY_MAX_COUNT_MIN,
  HISTORY_MAX_DAYS_MAX,
  planHistoryAgePurge,
} from '@sideboard/history-retention';
import { ORCHESTRATOR_AGENT_KINDS } from '@sideboard/orchestrator-capable';
import {
  DEFAULT_OUTBOUND_POLICY,
  normalizeOutboundPolicy,
  outboundPolicyFor,
  type OutboundDraftKind,
  type OutboundPolicies,
  type OutboundPolicy,
} from '@sideboard/outbound-autonomy';
import {
  AGENT_DONE_SOUND_OPTIONS,
  isAgentDoneSound,
  playAgentDoneSound,
} from '../lib/agent-done-sound';
import {
  CHAT_TEXT_SCALE_OPTIONS,
  isChatTextScale,
  resolveChatTextScale,
} from '../lib/chat-text-scale';
import { emptyPublicIntegrations } from '../lib/optional-services';
import { agentKindLabel, isAcpHarness } from '../lib/agent-kind-label';
import { orchestratorDefaultsFromSettings } from '../lib/thread-defaults';
import { SettingsSwitchRow } from './SettingsSwitchRow';
import { TicketAssignSetting } from './TicketAssignSetting';
import { RepoListenersSetting } from './RepoListenersSetting';
import { ConnectorsSettings } from './ConnectorsSettings';
import { GitSettings, type GitSettingsPanel } from './GitSettings';
import { GitSettingsNav } from './GitSettingsNav';
import { IssuesSettings } from './IssuesSettings';
import { ManagedAccountsPanel } from './ManagedAccountsPanel';
import { CollaborationSettings } from './CollaborationSettings';
import { SettingsNumberField } from './SettingsNumberField';
import { RemoteSettings } from './RemoteSettings';
import { AgentOptionsPicker } from './AgentOptionsPicker';
import { SettingsHistorySearch } from './SettingsHistorySearch';
import { parseThinkingEffort, thinkingEffortLabel } from './ThinkingEffortChip';
import {
  envKeyProject,
  OUTBOUND_POLICY_LABELS,
  projectDialOverrides,
  projectDialSummary,
  projectEnvKeys,
  projectEnvPrefix,
  samePath,
  withProjectPaths,
} from './project-settings-scope';

export type SettingsNavId =
  | 'agents'
  | 'projects'
  | 'git'
  | 'issues'
  | 'remote'
  | 'collaboration'
  | 'connectors'
  | 'environment'
  | 'advanced'
  | 'history';

const SETTINGS_NAV_TITLES: Record<Exclude<SettingsNavId, 'agents'>, string> = {
  projects: 'Projects',
  git: 'Git',
  issues: 'Issues',
  remote: 'Remote',
  collaboration: 'Collaboration',
  connectors: 'Connectors',
  environment: 'Environment',
  advanced: 'Advanced',
  history: 'History',
};
type NavId = SettingsNavId;
type AgentPanel = 'claude' | 'codex' | 'opencode' | 'cursor' | 'brightsy' | AcpHarnessId;

const CLI_PATH_AGENTS = new Set<AgentPanel>(['claude', 'codex', 'opencode', 'brightsy']);

function isCliPathAgent(id: AgentPanel | null): id is CliAgentKind {
  return id != null && CLI_PATH_AGENTS.has(id);
}

const CLI_PATH_LABELS: Record<CliAgentKind, { title: string; bin: string; systemLabel: string }> = {
  claude: {
    title: 'Claude Code executable path',
    bin: 'claude',
    systemLabel: 'Use system Claude Code',
  },
  codex: {
    title: 'Codex executable path',
    bin: 'codex',
    systemLabel: 'Use system Codex',
  },
  opencode: {
    title: 'OpenCode executable path',
    bin: 'opencode',
    systemLabel: 'Use system OpenCode',
  },
  brightsy: {
    title: 'Brightsy executable path',
    bin: 'brightsy',
    systemLabel: 'Use system Brightsy',
  },
};

function emptyAppSettings(): PublicAppSettings {
  return {
    environment: {},
    claude: {},
    codex: {},
    opencode: {},
    brightsy: {},
    integrations: emptyPublicIntegrations(),
    defaults: {},
    projects: {},
    advanced: {},
    accounts: { accounts: [], activeClaudeAccountId: null, activeCodexAccountId: null },
  };
}

function storedExecutablePath(settings: PublicAppSettings, agent: CliAgentKind): string {
  if (agent === 'claude') return settings.claude?.executablePath ?? '';
  if (agent === 'codex') return settings.codex?.executablePath ?? '';
  if (agent === 'opencode') return settings.opencode?.executablePath ?? '';
  return settings.brightsy?.executablePath ?? '';
}

function normalizeSettings(next: PublicAppSettings): PublicAppSettings {
  return {
    environment: next.environment ?? {},
    claude: next.claude ?? {},
    codex: next.codex ?? {},
    opencode: next.opencode ?? {},
    brightsy: next.brightsy ?? {},
    integrations: {
      ...emptyPublicIntegrations(),
      ...next.integrations,
    },
    defaults: next.defaults ?? {},
    projects: next.projects ?? {},
    advanced: next.advanced ?? {},
    accounts: next.accounts ?? {
      accounts: [],
      activeClaudeAccountId: null,
      activeCodexAccountId: null,
    },
  };
}

/** The autonomy dial for each enforced kind: label, then a hint for each choice. */
const OUTBOUND_FIELDS: Record<OutboundDraftKind, { label: string } & Record<OutboundPolicy, string>> = {
  merge: {
    label: 'Merges',
    allow: 'Agents merge pull requests without asking, including when an orchestrator tells them to.',
    never: 'Agents never merge, even when you ask. Merge on GitHub yourself.',
    ask: 'A merge you ask for (the Merge button, or typing “merge” in the chat or its orchestrator) goes straight through. A merge an agent starts waits on Needs you with Merge and Don’t merge.',
  },
  post: {
    label: 'Posting to X',
    allow: 'Agents post a ship note after a merge without asking.',
    never: 'Agents record a skip and never post.',
    ask: 'The exact post waits on Needs you with Post and Don’t post. Nothing reaches X until you tap Post.',
  },
  image: {
    label: 'Image uploads',
    allow: 'Agents add screenshots to pull requests without asking.',
    never: 'Agents never upload an image. Pull requests go out with text only.',
    ask: 'The exact images and caption wait on Needs you with Upload and Don’t upload. Nothing reaches GitHub until you tap Upload.',
  },
};

function OutboundPolicyField({
  kind,
  policy,
  busy,
  onChange,
  onReset,
}: {
  kind: OutboundDraftKind;
  policy: OutboundPolicy;
  busy?: boolean;
  onChange: (policy: OutboundPolicy) => void;
  /** Return this kind to the default every project starts with. */
  onReset: () => void;
}) {
  const field = OUTBOUND_FIELDS[kind];
  const overridden = policy !== DEFAULT_OUTBOUND_POLICY;
  return (
    <div className="settings-dial-field">
      <label className="settings-field">
        <span className="settings-dial-label">
          {field.label}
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
          <option value="ask">Ask first{policy === 'ask' ? '' : ' (default)'}</option>
          <option value="allow">Allow</option>
          <option value="never">Never</option>
        </select>
      </label>
      <p className="settings-hint">
        {field[policy]}
        {overridden ? (
          <>
            {' '}
            <button type="button" className="settings-link" disabled={busy} onClick={onReset}>
              Reset to {OUTBOUND_POLICY_LABELS[DEFAULT_OUTBOUND_POLICY]}
            </button>
          </>
        ) : null}
      </p>
    </div>
  );
}

/** Settings → Projects → one project: everything that applies only to this repo. */
function ProjectProfileCard({
  workspace,
  notesDraft,
  reviewLabelDraft,
  accountNotes,
  envKeys,
  busy,
  onNotesChange,
  onNotesFocus,
  onNotesBlur,
  onReviewLabelChange,
  onReviewLabelFocus,
  onReviewLabelBlur,
  outbound,
  onOutboundChange,
  onOpenAgents,
  onOpenEnvironment,
}: {
  workspace: Workspace;
  notesDraft: string;
  reviewLabelDraft: string;
  /** Account context (Settings → Agents), which project context adds to. */
  accountNotes: string;
  /** This project's `PREFIX_` env keys. */
  envKeys: string[];
  busy?: boolean;
  outbound: OutboundPolicies | undefined;
  /** A policy sets that kind; `null` returns it to the default. */
  onOutboundChange: (patch: Partial<Record<OutboundDraftKind, OutboundPolicy | null>>) => void;
  onNotesChange: (notes: string) => void;
  onNotesFocus: () => void;
  onNotesBlur: () => void;
  onReviewLabelChange: (label: string) => void;
  onReviewLabelFocus: () => void;
  onReviewLabelBlur: () => void;
  onOpenAgents: () => void;
  onOpenEnvironment: () => void;
}) {
  const overrides = projectDialOverrides({ outbound }).length;
  return (
    <>
      <div className="settings-section settings-section-card">
        <div className="settings-section-title">Autonomy</div>
        <p className="settings-hint">
          What agents in this project may do without asking. Every project starts at{' '}
          {OUTBOUND_POLICY_LABELS[DEFAULT_OUTBOUND_POLICY]}.
          {overrides > 0 ? (
            <>
              {' '}
              <button
                type="button"
                className="settings-link"
                disabled={busy}
                onClick={() =>
                  onOutboundChange(
                    Object.fromEntries(projectDialOverrides({ outbound }).map((o) => [o.kind, null])),
                  )
                }
              >
                Reset all to {OUTBOUND_POLICY_LABELS[DEFAULT_OUTBOUND_POLICY]}
              </button>
            </>
          ) : null}
        </p>
        {(Object.keys(OUTBOUND_FIELDS) as OutboundDraftKind[]).map((kind) => (
          <OutboundPolicyField
            key={kind}
            kind={kind}
            policy={outboundPolicyFor(outbound, kind)}
            busy={busy}
            onChange={(policy) => onOutboundChange({ [kind]: policy })}
            onReset={() => onOutboundChange({ [kind]: null })}
          />
        ))}
      </div>
      <div className="settings-section settings-section-card">
        <div className="settings-section-title">Project context</div>
        <p className="settings-hint">
          Agents read this after your account context
          {accountNotes ? <> (“{accountNotes.length > 80 ? `${accountNotes.slice(0, 80)}…` : accountNotes}”)</> : null}
          .{' '}
          <button type="button" className="settings-link" onClick={onOpenAgents}>
            Edit account context
          </button>
        </p>
        <textarea
          className="settings-history-search"
          rows={3}
          maxLength={2000}
          aria-label={`Project context for ${workspace.name}`}
          placeholder="Roles, tickets, and review queues for this repo"
          value={notesDraft}
          disabled={busy}
          onFocus={onNotesFocus}
          onChange={(e) => onNotesChange(e.target.value)}
          onBlur={onNotesBlur}
          style={{ marginTop: '0.65rem' }}
        />
        <label className="settings-field" style={{ marginTop: '0.85rem' }}>
          Ready-for-review label
          <input
            type="text"
            className="settings-history-search"
            maxLength={50}
            placeholder="eng-review"
            spellCheck={false}
            value={reviewLabelDraft}
            disabled={busy}
            onFocus={onReviewLabelFocus}
            onChange={(e) => onReviewLabelChange(e.target.value)}
            onBlur={onReviewLabelBlur}
          />
        </label>
        <p className="settings-hint">
          GitHub label that marks a PR ready for coworkers (sidebar shows this tag). Leave
          empty if this repo does not use a ready-for-review label.
        </p>
      </div>
      <div className="settings-section settings-section-card">
        <div className="settings-section-title">Project environment</div>
        <p className="settings-hint">
          Keys named <code>{projectEnvPrefix(workspace.name)}…</code> belong to this project.
          Agents save project secrets that way (<code>set_env scope=project</code>).{' '}
          <button type="button" className="settings-link" onClick={onOpenEnvironment}>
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
      </div>
    </>
  );
}

const DEFAULT_AGENT_LABELS: Record<AgentKind, string> = {
  claude: 'Claude',
  codex: 'Codex',
  opencode: 'OpenCode',
  cursor: 'Grok Build',
  brightsy: 'Brightsy',
  acp: 'ACP',
};

const CLAUDE_DEFAULT_MODEL_LABELS: Record<string, string> = {
  fable: 'Fable',
  opus: 'Opus',
  sonnet: 'Sonnet',
  haiku: 'Haiku',
};

function defaultAgentModelLabel(
  agent: AgentKind,
  model: string | null,
  effort: ThinkingEffort,
  fast = false,
  autonomy: Autonomy = 'full',
  acpHarness?: AcpHarnessId | null,
): string {
  const agentLabel = agent === 'acp' ? agentKindLabel('acp', acpHarness ?? 'gemini') : (DEFAULT_AGENT_LABELS[agent] ?? agent);
  const thinking = thinkingEffortLabel(effort);
  const fastSuffix = agent === 'cursor' && fast ? ' · Fast' : '';
  const autonomyLabel = autonomy === 'full' ? 'Full autonomy' : 'Default permissions';
  let modelLabel = 'Auto';
  if (agent === 'claude') {
    if (model) modelLabel = CLAUDE_DEFAULT_MODEL_LABELS[model] ?? model;
  } else if (agent === 'cursor') {
    const m = (model ?? '').trim().toLowerCase();
    if (m && m !== 'default' && m !== 'auto') modelLabel = model ?? 'Auto';
  } else if (model) {
    modelLabel = model;
  }
  return `${agentLabel} · ${modelLabel} · ${thinking}${fastSuffix} · ${autonomyLabel}`;
}

interface Props {
  onClose: () => void;
  /** Initial sidebar section (e.g. Issues from Create-from Linear setup). */
  initialNav?: NavId;
  /** Open straight to Settings → Projects → this repo path (sidebar project gear). */
  initialProject?: string | null;
  /** Project paths the sidebar shows, so Settings → Projects lists the same projects. */
  sidebarProjectPaths?: string[];
  /** Archived threads for Settings → History. */
  archived?: Thread[];
  onRestoreArchived?: (id: string) => void;
  onOpenArchived?: (id: string) => void;
  onPurgeArchived?: (id: string) => void;
  onClearOlderArchived?: (days: number) => Promise<{ purged: number } | void>;
  /** Fired when settings are loaded or saved (so the board can react to Advanced toggles). */
  onSettingsChange?: (settings: PublicAppSettings) => void;
}

const CLAUDE_CHROME_DOCS = 'https://code.claude.com/docs/en/chrome';
const CLAUDE_CHROME_EXTENSION =
  'https://chromewebstore.google.com/detail/claude/fcoeoabgfenejglbffodgkkbkcdhcgfn';

const AGENT_PANELS: Array<{
  id: AgentPanel;
  label: string;
  envKey: string | null;
  blurb: string;
  docsUrl: string;
  /** True when this agent authenticates with an API key (no CLI login). */
  hideLogin?: boolean;
}> = [
  {
    id: 'claude',
    label: 'Claude Code',
    envKey: 'ANTHROPIC_API_KEY',
    blurb: 'Uses the Claude CLI on your PATH, or ANTHROPIC_API_KEY for API billing.',
    docsUrl: 'https://code.claude.com/docs/en/install',
  },
  {
    id: 'codex',
    label: 'Codex',
    envKey: 'CODEX_API_KEY',
    blurb: 'Uses the Codex CLI on your PATH, or CODEX_API_KEY for API auth.',
    docsUrl: 'https://github.com/openai/codex',
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    envKey: null,
    blurb: 'Uses the OpenCode CLI. Provider API keys are managed via OpenCode auth or Environment.',
    docsUrl: 'https://opencode.ai/docs',
  },
  {
    id: 'cursor',
    label: 'Grok Build',
    envKey: 'CURSOR_API_KEY',
    blurb:
      'Grok Build is the new name for Cursor. Install @cursor/sdk with npm (Settings → Install) and add a CURSOR_API_KEY — the SDK and key keep the Cursor name. Sideboard runs the models your plan includes: when a chat’s model, Auto, or a setting is not on your plan, the turn moves to one that is and says so. Updating the SDK does not require a new Sideboard build.',
    docsUrl: 'https://www.npmjs.com/package/@cursor/sdk',
    hideLogin: true,
  },
  {
    id: 'brightsy',
    label: 'Brightsy',
    envKey: null,
    blurb:
      'Hosted chat via the Brightsy CLI (`brightsy login`) — no local file edits. Connect a team below for Brightsy schema and files. The phone (Settings → Remote) is how you reach this Mac.',
    docsUrl: 'https://www.npmjs.com/package/@brightsy/cli',
  },
  { id: 'gemini', label: 'Gemini CLI', envKey: 'GEMINI_API_KEY', blurb: 'ACP harness (`gemini --acp`). Sign in or set GEMINI_API_KEY. No attach — continue the chat in Sideboard.', docsUrl: 'https://geminicli.com/docs/cli/acp-mode/' },
  { id: 'copilot', label: 'Copilot CLI', envKey: null, blurb: 'ACP harness (`copilot --acp`). Sign in with `copilot` or gh. No attach — continue the chat in Sideboard.', docsUrl: 'https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server' },
  { id: 'antigravity', label: 'Antigravity CLI', envKey: null, blurb: 'ACP harness (`agy acp`). Install opens Terminal with Google’s install script. Sign in with `agy acp --login`. No attach — continue the chat in Sideboard.', docsUrl: 'https://antigravity.google/docs/cli/acp/' },
];

const NO_PATHS: string[] = [];

function maskSecret(value: string): string {
  if (!value) return '';
  if (value.length <= 8) return '••••••••';
  return `${value.slice(0, 4)}…${value.slice(-4)}`;
}

function statusFor(statuses: AgentStatus[], id: AgentPanel): AgentStatus | undefined {
  if (isAcpHarness(id)) {
    return statuses.find((s) => s.agent === 'acp' && s.acpHarness === id);
  }
  return statuses.find((s) => s.agent === id);
}

export function SettingsModal({
  onClose,
  initialNav = 'agents',
  initialProject = null,
  sidebarProjectPaths = NO_PATHS,
  archived = [],
  onRestoreArchived,
  onOpenArchived,
  onPurgeArchived,
  onClearOlderArchived,
  onSettingsChange,
}: Props) {
  const [nav, setNav] = useState<NavId>(initialProject ? 'projects' : initialNav);
  /** Settings → Projects: the open project's repo path, or null for the list. */
  const [projectPath, setProjectPath] = useState<string | null>(initialProject);
  const [agentPanel, setAgentPanel] = useState<AgentPanel | null>(null);
  const [gitPanel, setGitPanel] = useState<GitSettingsPanel | null>(null);
  const [gitHostReady, setGitHostReady] = useState({ github: false, cursor: false, entire: false });
  const [settings, setSettings] = useState<PublicAppSettings>(emptyAppSettings);
  const [statuses, setStatuses] = useState<AgentStatus[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [maxConcurrentDraft, setMaxConcurrentDraft] = useState('5');
  const [maxOrchThreadsDraft, setMaxOrchThreadsDraft] = useState('5');
  const [historyMaxCountDraft, setHistoryMaxCountDraft] = useState(String(HISTORY_MAX_COUNT_DEFAULT));
  const [historyMaxDaysDraft, setHistoryMaxDaysDraft] = useState('0');
  const [clearOlderDaysDraft, setClearOlderDaysDraft] = useState('365');
  const [draftKey, setDraftKey] = useState('');
  const [draftValue, setDraftValue] = useState('');
  const [editingEnvKey, setEditingEnvKey] = useState<string | null>(null);
  const [showSecret, setShowSecret] = useState(false);
  const [cliPathDraft, setCliPathDraft] = useState('');
  const [systemCliPath, setSystemCliPath] = useState<string | null>(null);
  const [brightsySession, setBrightsySession] = useState<BrightsySession | null>(null);
  const [defaultsPickerOpen, setDefaultsPickerOpen] = useState(false);
  const [orchDefaultsPickerOpen, setOrchDefaultsPickerOpen] = useState(false);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [accountNotesDraft, setAccountNotesDraft] = useState('');
  const [projectNotesDrafts, setProjectNotesDrafts] = useState<Record<string, string>>({});
  const [projectReviewLabelDrafts, setProjectReviewLabelDrafts] = useState<
    Record<string, string>
  >({});
  const accountNotesFocused = useRef(false);
  const projectNotesFocused = useRef<string | null>(null);
  const projectReviewLabelFocused = useRef<string | null>(null);
  const [setupBusy, setSetupBusy] = useState<'install' | 'login' | null>(null);
  const [setupLog, setSetupLog] = useState<string | null>(null);
  const loginAbortRef = useRef<AbortController | null>(null);

  async function reload() {
    const [s, agents, session, listed] = await Promise.all([
      window.sideboard.getAppSettings(),
      window.sideboard.detectAgents(),
      window.sideboard.getBrightsySession().catch(() => null),
      window.sideboard.listWorkspaces().catch(() => [] as Workspace[]),
    ]);
    const next = normalizeSettings(s);
    setSettings(next);
    setMaxConcurrentDraft(String(s.advanced?.maxConcurrent ?? 5));
    setMaxOrchThreadsDraft(String(s.advanced?.maxOrchThreads ?? 5));
    setStatuses(agents);
    setBrightsySession(session);
    setWorkspaces(listed);
    if (!accountNotesFocused.current) {
      setAccountNotesDraft(next.defaults?.notes ?? '');
    }
    setProjectNotesDrafts((prev) => {
      const drafts: Record<string, string> = {};
      for (const ws of listed) {
        drafts[ws.path] =
          projectNotesFocused.current === ws.path
            ? (prev[ws.path] ?? next.projects?.[ws.path]?.notes ?? '')
            : (next.projects?.[ws.path]?.notes ?? '');
      }
      return drafts;
    });
    setProjectReviewLabelDrafts((prev) => {
      const drafts: Record<string, string> = {};
      for (const ws of listed) {
        drafts[ws.path] =
          projectReviewLabelFocused.current === ws.path
            ? (prev[ws.path] ?? next.projects?.[ws.path]?.reviewLabel ?? '')
            : (next.projects?.[ws.path]?.reviewLabel ?? '');
      }
      return drafts;
    });
  }

  useEffect(() => {
    void reload().catch((err) =>
      setError(err instanceof Error ? err.message : String(err)),
    );
  }, []);

  useEffect(() => {
    if (!isCliPathAgent(agentPanel)) {
      setCliPathDraft('');
      setSystemCliPath(null);
      return;
    }
    setCliPathDraft(storedExecutablePath(settings, agentPanel));
    void window.sideboard
      .resolveSystemAgentPath(agentPanel)
      .then(setSystemCliPath)
      .catch(() => setSystemCliPath(null));
  }, [agentPanel]);

  useEffect(() => {
    setSetupLog(null);
    setSetupBusy(null);
  }, [agentPanel]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => {
    return () => {
      loginAbortRef.current?.abort();
      // Cancel in-flight OAuth only when Settings closes — not when switching
      // sidebar items, which unmount Issues/Remote while the browser flow is open.
      void window.sideboard.cancelLinearOAuth?.();
      void window.sideboard.cancelPosthogOAuth?.();
      void window.sideboard.cancelSlackOAuth?.();
    };
  }, []);

  const envKeys = useMemo(
    () => Object.keys(settings.environment).sort((a, b) => a.localeCompare(b)),
    [settings.environment],
  );

  const projectList = useMemo(
    () =>
      withProjectPaths(workspaces, [initialProject, ...sidebarProjectPaths], (path, name) => ({
        path,
        name,
        addedAt: '',
      })),
    [workspaces, initialProject, sidebarProjectPaths],
  );
  const activeProject = projectPath
    ? (projectList.find((ws) => samePath(ws.path, projectPath)) ?? null)
    : null;
  /** Environment rows: the project each `PREFIX_` key was stored for. */
  const envKeyOwner = useMemo(
    () => new Map(envKeys.map((key) => [key, envKeyProject(key, projectList)?.name ?? null])),
    [envKeys, projectList],
  );

  const activeAgent = agentPanel
    ? AGENT_PANELS.find((a) => a.id === agentPanel) ?? null
    : null;
  const activeStatus = agentPanel ? statusFor(statuses, agentPanel) : undefined;
  const hasActiveEnv =
    activeAgent?.envKey != null &&
    Object.prototype.hasOwnProperty.call(settings.environment, activeAgent.envKey);

  function formatSetupResult(result: AgentSetupActionResult): string {
    const parts = [result.message];
    if (result.stdout?.trim()) parts.push(result.stdout.trim());
    if (result.stderr?.trim()) parts.push(result.stderr.trim());
    return parts.filter(Boolean).join('\n\n');
  }

  async function runInstall() {
    if (!activeAgent || setupBusy) return;
    setSetupBusy('install');
    setSetupLog(null);
    setError(null);
    try {
      const result = await window.sideboard.installAgent(activeAgent.id);
      setSetupLog(formatSetupResult(result));
      if (!result.ok) setError(result.message);
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSetupBusy(null);
    }
  }

  async function runLogin() {
    if (!activeAgent || setupBusy) return;
    const agentId = activeAgent.id;
    loginAbortRef.current?.abort();
    const ac = new AbortController();
    loginAbortRef.current = ac;
    setSetupBusy('login');
    setSetupLog(null);
    setError(null);
    try {
      const result = await window.sideboard.loginAgent(agentId);
      if (ac.signal.aborted) return;
      setSetupLog(
        [
          formatSetupResult(result),
          'Finish signing in in that Terminal window (browser / ChatGPT). Sideboard will refresh when login completes.',
        ]
          .filter(Boolean)
          .join('\n\n'),
      );
      if (!result.ok) {
        setError(result.message);
        return;
      }
      if (!result.openedTerminal) return;
      const deadline = Date.now() + 120_000;
      while (Date.now() < deadline) {
        if (ac.signal.aborted) {
          setSetupLog((prev) => `${prev ?? ''}\n\nCancelled — click Log in again when you want to retry.`);
          return;
        }
        await new Promise<void>((resolve) => {
          const t = window.setTimeout(resolve, 2_000);
          ac.signal.addEventListener(
            'abort',
            () => {
              window.clearTimeout(t);
              resolve();
            },
            { once: true },
          );
        });
        if (ac.signal.aborted) {
          setSetupLog((prev) => `${prev ?? ''}\n\nCancelled — click Log in again when you want to retry.`);
          return;
        }
        const agents = await window.sideboard.detectAgents();
        setStatuses(agents);
        const st = statusFor(agents, agentId);
        if (st?.installed && st?.authenticated) {
          setSetupLog((prev) => `${prev ?? ''}\n\nDetected ${agentId} — authenticated.`);
          return;
        }
      }
      setSetupLog(
        (prev) =>
          `${prev ?? ''}\n\nStill waiting — click Refresh after the Terminal login finishes.`,
      );
    } catch (err) {
      if (!ac.signal.aborted) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (loginAbortRef.current === ac) loginAbortRef.current = null;
      setSetupBusy(null);
    }
  }
  async function saveEnvPatch(patch: Record<string, string | null>) {
    setBusy(true);
    setError(null);
    try {
      const next = await window.sideboard.updateAppEnvironment(patch);
      applySettings(next);
      const agents = await window.sideboard.detectAgents();
      setStatuses(agents);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function saveClaudePatch(patch: { chromeEnabled?: boolean }) {
    setBusy(true);
    setError(null);
    try {
      const next = await window.sideboard.updateClaudeSettings(patch);
      applySettings(next);
      const agents = await window.sideboard.detectAgents();
      setStatuses(agents);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function saveCliExecutablePath(agent: CliAgentKind, executablePath: string | null) {
    setBusy(true);
    setError(null);
    try {
      const next = await window.sideboard.updateAgentExecutable(agent, executablePath);
      applySettings(next);
      setCliPathDraft(storedExecutablePath(next, agent));
      const agents = await window.sideboard.detectAgents();
      setStatuses(agents);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  function applySettings(next: PublicAppSettings) {
    const normalized = normalizeSettings(next);
    setSettings(normalized);
    setMaxConcurrentDraft(String(next.advanced?.maxConcurrent ?? 5));
    setMaxOrchThreadsDraft(String(next.advanced?.maxOrchThreads ?? 5));
    setHistoryMaxCountDraft(String(next.advanced?.historyMaxCount ?? HISTORY_MAX_COUNT_DEFAULT));
    setHistoryMaxDaysDraft(String(next.advanced?.historyMaxDays ?? 0));
    if (!accountNotesFocused.current) {
      setAccountNotesDraft(normalized.defaults?.notes ?? '');
    }
    onSettingsChange?.(normalized);
  }

  async function saveDefaultsPatch(patch: {
    agent?: AgentKind | null;
    acpHarness?: AcpHarnessId | null;
    model?: string | null;
    effort?: ThinkingEffort | null;
    fast?: boolean | null;
    autonomy?: Autonomy | null;
    notes?: string | null;
    orchestrator?: {
      agent?: AgentKind | null;
      model?: string | null;
      effort?: ThinkingEffort | null;
      fast?: boolean | null;
      autonomy?: Autonomy | null;
    } | null;
  }) {
    setBusy(true);
    setError(null);
    try {
      const next = await window.sideboard.updateDefaultsSettings(patch);
      applySettings(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function saveProjectPatch(
    repoPath: string,
    patch: ProjectProfilePatch,
  ) {
    setBusy(true);
    setError(null);
    try {
      const next = await window.sideboard.updateProjectProfileSettings(repoPath, patch);
      applySettings(next);
      if (projectNotesFocused.current !== repoPath) {
        setProjectNotesDrafts((prev) => ({
          ...prev,
          [repoPath]: next.projects?.[repoPath]?.notes ?? '',
        }));
      }
      if (projectReviewLabelFocused.current !== repoPath) {
        setProjectReviewLabelDrafts((prev) => ({
          ...prev,
          [repoPath]: next.projects?.[repoPath]?.reviewLabel ?? '',
        }));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function saveAdvancedPatch(patch: Partial<AdvancedAppSettings>) {
    // Optimistic UI so the sound select does not snap back while IPC runs (or if
    // the main process is briefly on a stale core build).
    if (patch.agentDoneSound != null || 'agentDoneCustomSoundName' in patch) {
      setSettings((prev) => ({
        ...prev,
        advanced: {
          ...prev.advanced,
          ...('agentDoneSound' in patch ? { agentDoneSound: patch.agentDoneSound } : {}),
          ...('agentDoneCustomSoundName' in patch
            ? {
                agentDoneCustomSoundName:
                  patch.agentDoneCustomSoundName === '' ||
                  patch.agentDoneCustomSoundName == null
                    ? undefined
                    : patch.agentDoneCustomSoundName,
              }
            : {}),
        },
      }));
    }
    setBusy(true);
    setError(null);
    try {
      const next = await window.sideboard.updateAdvancedSettings(patch);
      if (
        patch.agentDoneSound != null &&
        next.advanced?.agentDoneSound !== patch.agentDoneSound
      ) {
        setError(
          'Could not save that sound (desktop main process needs a restart). Quit and reopen the Sideboard dev window, then try again.',
        );
        // Keep the optimistic selection visible until reload succeeds.
        return;
      }
      applySettings(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      void reload().catch(() => {
        /* ignore */
      });
    } finally {
      setBusy(false);
    }
  }

  /** Opens the native file picker; returns true if a custom sound was imported. */
  async function importCustomAgentDoneSound(): Promise<boolean> {
    setError(null);
    try {
      const next = await window.sideboard.importAgentDoneSound();
      if (next) {
        applySettings(next);
        return true;
      }
      return false;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  async function saveBrightsyPatch(patch: { injectWorktreeMcp?: boolean }) {
    setBusy(true);
    setError(null);
    try {
      const next = await window.sideboard.updateBrightsySettings(patch);
      applySettings(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const advanced = settings.advanced ?? {};
  const autoRenameOn = advanced.autoRenameBranch !== false;
  const defaultAgent: AgentKind = settings.defaults?.agent ?? 'claude';
  const defaultModel = settings.defaults?.model?.trim() || null;
  const defaultEffort: ThinkingEffort = parseThinkingEffort(settings.defaults?.effort);
  const defaultFast = settings.defaults?.fast === true;
  const defaultAutonomy: Autonomy = settings.defaults?.autonomy === 'default' ? 'default' : 'full';
  const hasOrchDefaults = Boolean(settings.defaults?.orchestrator);
  const orchDefaults = orchestratorDefaultsFromSettings(settings);
  const orchAgent = orchDefaults.agent;
  const orchModel = orchDefaults.model;
  const orchEffort = orchDefaults.effort;
  const orchFast = orchDefaults.fast;
  const orchAutonomy = orchDefaults.autonomy;
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal settings-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="settings-shell">
          <aside className="settings-nav">
            <div className="settings-nav-title" id="settings-title">
              Settings
            </div>
            <button
              type="button"
              className={`settings-nav-btn${nav === 'agents' && !agentPanel ? ' active' : ''}`}
              onClick={() => {
                setNav('agents');
                setAgentPanel(null);
              }}
            >
              Agents
            </button>
            {nav === 'agents' && (
              <div className="settings-nav-sub">
                {AGENT_PANELS.map((a) => {
                  const st = statusFor(statuses, a.id);
                  const ready = Boolean(st?.installed && st.authenticated);
                  return (
                    <button
                      key={a.id}
                      type="button"
                      className={`settings-nav-sub-btn${agentPanel === a.id ? ' active' : ''}`}
                      onClick={() => {
                        setNav('agents');
                        setAgentPanel(a.id);
                        setShowSecret(false);
                      }}
                    >
                      <span>{a.label}</span>
                      {ready ? (
                        <span className="settings-dot ok" title="Installed and signed in" />
                      ) : null}
                    </button>
                  );
                })}
              </div>
            )}
            <button
              type="button"
              className={`settings-nav-btn${nav === 'projects' && !activeProject ? ' active' : ''}`}
              onClick={() => {
                setNav('projects');
                setAgentPanel(null);
                setProjectPath(null);
              }}
            >
              Projects
            </button>
            {nav === 'projects' && projectList.length > 0 && (
              <div className="settings-nav-sub">
                {projectList.map((ws) => {
                  const changed = projectDialOverrides(settings.projects?.[ws.path]).length > 0;
                  return (
                    <button
                      key={ws.path}
                      type="button"
                      className={`settings-nav-sub-btn${activeProject?.path === ws.path ? ' active' : ''}`}
                      title={ws.path}
                      onClick={() => setProjectPath(ws.path)}
                    >
                      <span className="settings-nav-sub-label">{ws.name}</span>
                      {changed ? (
                        <span
                          className="settings-dot changed"
                          title="Autonomy differs from the default"
                        />
                      ) : null}
                    </button>
                  );
                })}
              </div>
            )}
            <GitSettingsNav
              active={nav === 'git'}
              panel={gitPanel}
              ready={gitHostReady}
              onOpenList={() => {
                setNav('git');
                setAgentPanel(null);
                setGitPanel(null);
              }}
              onOpenPanel={(id) => {
                setNav('git');
                setAgentPanel(null);
                setGitPanel(id);
              }}
            />
            {(
              [
                ['issues', 'Issues'],
                ['remote', 'Remote'],
                ['collaboration', 'Collaboration'],
                ['connectors', 'Connectors'],
                ['environment', 'Environment'],
                ['advanced', 'Advanced'],
                ['history', 'History'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                className={`settings-nav-btn${nav === id ? ' active' : ''}`}
                onClick={() => {
                  setNav(id);
                  setAgentPanel(null);
                }}
              >
                {label}
              </button>
            ))}
          </aside>

          <div className="settings-main">
            <div className="settings-main-header">
              <div className="settings-main-title">
                <h3>
                  {nav === 'agents'
                    ? activeAgent
                      ? activeAgent.label
                      : 'Agents'
                    : nav === 'projects' && activeProject
                      ? activeProject.name
                      : SETTINGS_NAV_TITLES[nav]}
                </h3>
                <span
                  className={`settings-scope${nav === 'projects' ? ' project' : ''}`}
                  title={
                    nav === 'projects'
                      ? 'These settings apply to one project each'
                      : 'These settings apply to every project'
                  }
                >
                  {nav === 'projects'
                    ? activeProject
                      ? 'This project only'
                      : 'Per project'
                    : 'All projects'}
                </span>
              </div>
              <button type="button" className="icon-btn" title="Close" onClick={onClose}>
                ✕
              </button>
            </div>

            {error && <div className="settings-error">{error}</div>}

            {nav === 'projects' && !activeProject && (
              <div className="settings-body">
                <p className="settings-lead">
                  Each project can change its autonomy, context, review label, and secrets.
                  Every other page in Settings applies to all projects.
                </p>
                {projectList.length === 0 ? (
                  <p className="settings-hint">
                    No projects yet. Add one from the sidebar (+ beside Projects).
                  </p>
                ) : (
                  <div className="settings-project-list">
                    {projectList.map((ws) => {
                      const profile = settings.projects?.[ws.path];
                      const changed = projectDialOverrides(profile).length > 0;
                      return (
                        <button
                          key={ws.path}
                          type="button"
                          className="settings-project-row"
                          onClick={() => setProjectPath(ws.path)}
                        >
                          <span className="settings-project-row-text">
                            <span className="settings-project-row-name">{ws.name}</span>
                            <span className={`settings-project-row-summary${changed ? ' changed' : ''}`}>
                              {projectDialSummary(profile)}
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
            )}

            {nav === 'projects' && activeProject && (
              <div className="settings-body">
                <p className="settings-lead settings-project-path" title={activeProject.path}>
                  {activeProject.path}
                </p>
                <ProjectProfileCard
                  key={activeProject.path}
                  workspace={activeProject}
                  notesDraft={projectNotesDrafts[activeProject.path] ?? ''}
                  reviewLabelDraft={projectReviewLabelDrafts[activeProject.path] ?? ''}
                  accountNotes={settings.defaults?.notes ?? ''}
                  envKeys={projectEnvKeys(envKeys, activeProject, projectList)}
                  busy={busy}
                  onNotesChange={(notes) =>
                    setProjectNotesDrafts((prev) => ({ ...prev, [activeProject.path]: notes }))
                  }
                  onNotesFocus={() => {
                    projectNotesFocused.current = activeProject.path;
                  }}
                  onNotesBlur={() => {
                    projectNotesFocused.current = null;
                    const next = (projectNotesDrafts[activeProject.path] ?? '').trim();
                    if (next === (settings.projects?.[activeProject.path]?.notes ?? '')) return;
                    void saveProjectPatch(activeProject.path, { notes: next || null });
                  }}
                  onReviewLabelChange={(label) =>
                    setProjectReviewLabelDrafts((prev) => ({ ...prev, [activeProject.path]: label }))
                  }
                  onReviewLabelFocus={() => {
                    projectReviewLabelFocused.current = activeProject.path;
                  }}
                  onReviewLabelBlur={() => {
                    projectReviewLabelFocused.current = null;
                    const next = (projectReviewLabelDrafts[activeProject.path] ?? '').trim();
                    if (next === (settings.projects?.[activeProject.path]?.reviewLabel ?? '')) {
                      return;
                    }
                    void saveProjectPatch(activeProject.path, { reviewLabel: next || null });
                  }}
                  outbound={settings.projects?.[activeProject.path]?.outbound}
                  onOutboundChange={(patch) =>
                    void saveProjectPatch(activeProject.path, { outbound: patch })
                  }
                  onOpenAgents={() => {
                    setNav('agents');
                    setAgentPanel(null);
                  }}
                  onOpenEnvironment={() => {
                    setNav('environment');
                    setAgentPanel(null);
                  }}
                />
              </div>
            )}

            {nav === 'git' && (
              <GitSettings
                settings={settings}
                panel={gitPanel}
                onOpenPanel={setGitPanel}
                onHostStatus={setGitHostReady}
                applySettings={applySettings}
                busy={busy}
                setBusy={setBusy}
                setError={setError}
              />
            )}

            {nav === 'issues' && (
              <IssuesSettings
                settings={settings}
                applySettings={applySettings}
                busy={busy}
                setBusy={setBusy}
                setError={setError}
              />
            )}

            {nav === 'remote' && (
              <RemoteSettings
                settings={settings}
                applySettings={applySettings}
                busy={busy}
                setBusy={setBusy}
                setError={setError}
              />
            )}

            {nav === 'collaboration' && (
              <CollaborationSettings busy={busy} setBusy={setBusy} setError={setError} />
            )}

            {nav === 'connectors' && (
              <ConnectorsSettings
                settings={settings}
                applySettings={applySettings}
                busy={busy}
                setBusy={setBusy}
                setError={setError}
              />
            )}

            {nav === 'agents' && !activeAgent && (
              <div className="settings-body">
                <p className="settings-lead">
                  Which agent starts each chat, and how agents find your work.
                </p>
                <div className="settings-section settings-section-card">
                  <div className="settings-toggle-row">
                    <div>
                      <div className="settings-section-title">Default agent</div>
                      <p className="settings-hint">For new workspaces and chat tabs.</p>
                      <p className="settings-status-text" style={{ marginTop: 8 }}>
                        {defaultAgentModelLabel(defaultAgent, defaultModel, defaultEffort, defaultFast, defaultAutonomy, settings.defaults?.acpHarness)}
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setDefaultsPickerOpen(true)}
                    >
                      Change
                    </button>
                  </div>
                </div>
                <div className="settings-section settings-section-card">
                  <div className="settings-toggle-row">
                    <div>
                      <div className="settings-section-title">Orchestrator agent</div>
                      <p className="settings-hint">
                        For orchestrations and Slack coordinators. Unset uses the default agent.
                      </p>
                      <p className="settings-status-text" style={{ marginTop: 8 }}>
                        {hasOrchDefaults
                          ? defaultAgentModelLabel(orchAgent, orchModel, orchEffort, orchFast, orchAutonomy)
                          : `Same as default (${defaultAgentModelLabel(orchAgent, orchModel, orchEffort, orchFast, orchAutonomy)})`}
                      </p>
                    </div>
                    <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
                      {hasOrchDefaults ? (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            void saveDefaultsPatch({ orchestrator: null });
                          }}
                        >
                          Reset
                        </button>
                      ) : null}
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => setOrchDefaultsPickerOpen(true)}
                      >
                        Change
                      </button>
                    </div>
                  </div>
                </div>
                <div className="settings-section settings-section-card">
                  <div className="settings-section-title">Account context</div>
                  <p className="settings-hint">
                    How agents find your tickets and PRs to review: roles, assignee rules,
                    labels, boards. Agents ask before they change it.
                  </p>
                  <textarea
                    className="settings-history-search"
                    rows={4}
                    maxLength={2000}
                    aria-label="Account context"
                    placeholder="Engineering and design. Unassigned billing tickets; eng-review PRs"
                    value={accountNotesDraft}
                    disabled={busy}
                    onFocus={() => {
                      accountNotesFocused.current = true;
                    }}
                    onChange={(e) => setAccountNotesDraft(e.target.value)}
                    onBlur={() => {
                      accountNotesFocused.current = false;
                      const next = accountNotesDraft.trim();
                      if (next === (settings.defaults?.notes ?? '')) return;
                      void saveDefaultsPatch({ notes: next || null });
                    }}
                    style={{ marginTop: '0.65rem' }}
                  />
                </div>
                <div className="settings-section settings-section-card">
                  <div className="settings-section-title">Follow-up behavior</div>
                  <p className="settings-hint">What happens when you send while an agent is working.</p>
                  <div className="settings-key-row" style={{ marginTop: '0.5rem', gap: '0.75rem' }}>
                    <label className="settings-hint" htmlFor="follow-up-behavior">
                      Default
                    </label>
                    <select
                      id="follow-up-behavior"
                      value={advanced.followUpBehavior ?? 'steer'}
                      disabled={busy}
                      onChange={(e) => {
                        const v = e.target.value;
                        if (v !== 'steer' && v !== 'queue') return;
                        void saveAdvancedPatch({ followUpBehavior: v });
                      }}
                    >
                      <option value="steer">Steer — send now, skip the queue</option>
                      <option value="queue">Queue — wait for the current turn</option>
                    </select>
                  </div>
                </div>
                <div className="settings-agent-list">
                  {AGENT_PANELS.map((a) => {
                    const st = statusFor(statuses, a.id);
                    const ready = Boolean(st?.installed && st.authenticated);
                    const connectedCount =
                      a.id === 'brightsy'
                        ? (brightsySession?.connectedTeams ?? []).length
                        : 0;
                    const meta =
                      a.id === 'brightsy' && ready
                        ? connectedCount > 0
                          ? `Ready · ${connectedCount} team${connectedCount === 1 ? '' : 's'} connected`
                          : 'Ready · connect a team for schema and files'
                        : ready
                          ? 'Ready'
                          : st?.reason ||
                            (st?.installed
                              ? 'Needs auth'
                              : 'Not installed');
                    return (
                      <button
                        key={a.id}
                        type="button"
                        className="settings-agent-row"
                        onClick={() => {
                          setAgentPanel(a.id);
                          setShowSecret(false);
                        }}
                      >
                        <div>
                          <div className="settings-agent-name">{a.label}</div>
                          <div className="settings-agent-meta">{meta}</div>
                        </div>
                        <span
                          className={`settings-dot${ready ? ' ok' : ''}`}
                          title={ready ? 'Installed and signed in' : meta}
                        />
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {nav === 'agents' && activeAgent && (
              <div className="settings-body">
                <p className="settings-lead">{activeAgent.blurb}</p>
                <div className="settings-status-card">
                  <div>
                    <div className="settings-label">Status</div>
                    <div className="settings-status-text">
                      {activeStatus?.installed && activeStatus.authenticated
                        ? 'Authenticated'
                        : activeStatus?.reason || 'Not ready'}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={busy || setupBusy != null}
                    onClick={() => void reload()}
                  >
                    Refresh
                  </button>
                </div>

                <div className="settings-section">
                  <div className="settings-section-title">Setup</div>
                  <p className="settings-hint">
                    {activeAgent.hideLogin
                      ? 'Install (or update) @cursor/sdk with npm — Sideboard does not ship it. Then paste a CURSOR_API_KEY below. Install always runs npm so you can pick up a newer SDK without a new Sideboard build.'
                      : 'Install installs or updates the CLI, then Log in. Claude / Codex / OpenCode use `claude update`, `codex update`, or `opencode upgrade` when already on PATH (including Conductor’s copy). Brightsy always runs `npm i -g`. Log in opens Terminal — finish it there, then status updates.'}
                  </p>
                  <div className="settings-actions">
                    <button
                      type="button"
                      className="primary"
                      disabled={busy || setupBusy != null}
                      onClick={() => void runInstall()}
                    >
                      {setupBusy === 'install' ? 'Installing…' : 'Install'}
                    </button>
                    {!activeAgent.hideLogin && (
                      <button
                        type="button"
                        disabled={busy || setupBusy != null}
                        onClick={() => void runLogin()}
                      >
                        {setupBusy === 'login' ? 'Waiting for login…' : 'Log in'}
                      </button>
                    )}
                    {setupBusy === 'login' ? (
                      <button
                        type="button"
                        onClick={() => {
                          loginAbortRef.current?.abort();
                        }}
                      >
                        Cancel
                      </button>
                    ) : null}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void window.sideboard.openExternal(activeAgent.docsUrl)}
                    >
                      Docs
                    </button>
                  </div>
                  {setupLog && (
                    <pre className="settings-setup-log" tabIndex={0}>
                      {setupLog}
                    </pre>
                  )}
                </div>

                {activeAgent.id === 'claude' && (
                  <>
                    <div className="settings-section">
                      <div className="settings-toggle-row">
                        <div>
                          <div className="settings-section-title">Use Claude Code with Chrome</div>
                          <p className="settings-hint">
                            Passes <code>--chrome</code> on Sideboard Claude turns and auto-approves
                            browser tools. Requires the{' '}
                            <button
                              type="button"
                              className="settings-link"
                              onClick={() => void window.sideboard.openExternal(CLAUDE_CHROME_EXTENSION)}
                            >
                              Claude in Chrome extension
                            </button>{' '}
                            and a claude.ai login (not API-key-only).{' '}
                            <button
                              type="button"
                              className="settings-link"
                              onClick={() => void window.sideboard.openExternal(CLAUDE_CHROME_DOCS)}
                            >
                              View the docs
                            </button>
                            .
                          </p>
                        </div>
                        <button
                          type="button"
                          className={`settings-switch${settings.claude?.chromeEnabled ? ' on' : ''}`}
                          role="switch"
                          aria-checked={Boolean(settings.claude?.chromeEnabled)}
                          disabled={busy}
                          onClick={() =>
                            void saveClaudePatch({
                              chromeEnabled: !settings.claude?.chromeEnabled,
                            })
                          }
                        >
                          <span className="settings-switch-knob" />
                        </button>
                      </div>
                    </div>

                    <div className="settings-section settings-section-card">
                      <div className="settings-claude-settings-row">
                        <div>
                          <div className="settings-section-title">Claude settings</div>
                          <code className="settings-path">~/.claude/settings.json</code>
                        </div>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            void window.sideboard.openClaudeUserSettings().catch((err) =>
                              setError(err instanceof Error ? err.message : String(err)),
                            );
                          }}
                        >
                          Open
                        </button>
                      </div>
                    </div>
                  </>
                )}

                {(activeAgent.id === 'claude' || activeAgent.id === 'codex') && (
                  <ManagedAccountsPanel
                    kind={activeAgent.id}
                    settings={settings}
                    busy={busy}
                    onApply={applySettings}
                    onError={setError}
                  />
                )}

                {(() => {
                  if (!isCliPathAgent(activeAgent.id)) return null;
                  const pathAgent = activeAgent.id;
                  const labels = CLI_PATH_LABELS[pathAgent];
                  return (
                    <div className="settings-section">
                      <label
                        className="settings-section-title"
                        htmlFor={`${pathAgent}-executable-path`}
                      >
                        {labels.title}
                      </label>
                      <p className="settings-hint">
                        Override the executable. Leave empty to use the system{' '}
                        <code>{labels.bin}</code>
                        {systemCliPath ? ` (${systemCliPath})` : ' on PATH'} (recommended).
                      </p>
                      <div className="settings-key-row">
                        <input
                          id={`${pathAgent}-executable-path`}
                          type="text"
                          autoComplete="off"
                          spellCheck={false}
                          placeholder={systemCliPath || labels.bin}
                          value={cliPathDraft}
                          onChange={(e) => setCliPathDraft(e.target.value)}
                        />
                        <button
                          type="button"
                          title="Browse"
                          disabled={busy}
                          onClick={() => {
                            void window.sideboard.pickAgentExecutable(pathAgent).then((path) => {
                              if (!path) return;
                              setCliPathDraft(path);
                              void saveCliExecutablePath(pathAgent, path);
                            });
                          }}
                        >
                          …
                        </button>
                      </div>
                      <div className="settings-actions">
                        <button
                          type="button"
                          className="primary"
                          disabled={
                            busy ||
                            cliPathDraft.trim() === storedExecutablePath(settings, pathAgent)
                          }
                          onClick={() =>
                            void saveCliExecutablePath(pathAgent, cliPathDraft.trim() || null)
                          }
                        >
                          Save path
                        </button>
                        <button
                          type="button"
                          disabled={busy || !storedExecutablePath(settings, pathAgent)}
                          onClick={() => void saveCliExecutablePath(pathAgent, null)}
                        >
                          {labels.systemLabel}
                        </button>
                      </div>
                    </div>
                  );
                })()}

                {activeAgent.envKey && (
                  <div className="settings-field">
                    <label className="settings-label" htmlFor="harness-api-key">
                      {activeAgent.envKey}
                    </label>
                    <div className="settings-key-row">
                      <input
                        id="harness-api-key"
                        type={showSecret ? 'text' : 'password'}
                        autoComplete="off"
                        spellCheck={false}
                        placeholder={
                          hasActiveEnv
                            ? 'Saved on this Mac — paste to replace'
                            : `Paste ${activeAgent.envKey}`
                        }
                        value={draftValue}
                        onChange={(e) => setDraftValue(e.target.value)}
                      />
                      <button
                        type="button"
                        onClick={() => setShowSecret((v) => !v)}
                        title={showSecret ? 'Hide' : 'Show'}
                      >
                        {showSecret ? 'Hide' : 'Show'}
                      </button>
                    </div>
                    <div className="settings-actions">
                      <button
                        type="button"
                        className="primary"
                        disabled={busy || !draftValue.trim()}
                        onClick={() => {
                          void saveEnvPatch({
                            [activeAgent.envKey!]: draftValue.trim(),
                          }).then(() => setDraftValue(''));
                        }}
                      >
                        Save key
                      </button>
                      {hasActiveEnv && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            void saveEnvPatch({ [activeAgent.envKey!]: null }).then(() =>
                              setDraftValue(''),
                            );
                          }}
                        >
                          Clear
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => void window.sideboard.openExternal(activeAgent.docsUrl)}
                      >
                        Get API key
                      </button>
                    </div>
                    <p className="settings-hint">
                      Saving updates Settings → Environment. Shell env vars still take precedence
                      when already set.
                    </p>
                  </div>
                )}

                {activeAgent.id === 'brightsy' && (
                  <div className="settings-section">
                    <div className="settings-section-title">Brightsy teams</div>
                    <p className="settings-hint">
                      Uses <code>brightsy teams</code> / <code>switch</code>. Connected teams
                      unlock hosted Brightsy chat and the Brightsy schema/files datasource. The phone
                      (Settings → Remote) is how you reach this Mac.
                    </p>
                    {!brightsySession?.connected ? (
                      <p className="settings-hint">
                        {brightsySession?.reason || 'Not logged in — run `brightsy login`.'}
                      </p>
                    ) : (
                      <>
                        <div className="settings-check-list">
                          {brightsySession.accounts.map((account) => {
                            const connected = (brightsySession.connectedTeams ?? []).some(
                              (t) => t.id === account.id,
                            );
                            const active = account.id === brightsySession.accountId;
                            const setTeam = (next: boolean) => {
                              setBusy(true);
                              setError(null);
                              void (
                                next
                                  ? window.sideboard.connectBrightsyTeam(account.id)
                                  : window.sideboard.disconnectBrightsyTeam(account.id)
                              )
                                .then((session) => {
                                  setBrightsySession(session);
                                  return window.sideboard.detectAgents();
                                })
                                .then((agents) => setStatuses(agents))
                                .catch((err) =>
                                  setError(err instanceof Error ? err.message : String(err)),
                                )
                                .finally(() => setBusy(false));
                            };
                            return (
                              <label key={account.id} className="settings-check-row">
                                <input
                                  type="checkbox"
                                  disabled={busy}
                                  checked={connected}
                                  onChange={(e) => setTeam(e.target.checked)}
                                />
                                <span>
                                  {account.name}
                                  {account.slug ? (
                                    <span className="settings-hint"> @{account.slug}</span>
                                  ) : null}
                                  {account.is_personal_account ? (
                                    <span className="settings-hint"> · personal</span>
                                  ) : null}
                                  {connected && active ? (
                                    <span className="settings-hint"> · active</span>
                                  ) : null}
                                  {connected && !active ? (
                                    <>
                                      {' '}
                                      <button
                                        type="button"
                                        className="settings-inline-btn"
                                        disabled={busy}
                                        onClick={(e) => {
                                          e.preventDefault();
                                          e.stopPropagation();
                                          setTeam(true);
                                        }}
                                      >
                                        Make active
                                      </button>
                                    </>
                                  ) : null}
                                </span>
                              </label>
                            );
                          })}
                        </div>
                        <p className="settings-hint">
                          {(brightsySession.connectedTeams ?? []).length === 0
                            ? 'Select at least one team to use Brightsy from agents.'
                            : `${(brightsySession.connectedTeams ?? []).length} connected · active ${brightsySession.accountSlug || brightsySession.accountId} · ${brightsySession.endpoint}`}
                        </p>
                      </>
                    )}
                  </div>
                )}

                {!activeAgent.envKey &&
                  activeAgent.id !== 'brightsy' &&
                  activeAgent.id !== 'claude' && (
                  <p className="settings-hint">
                    Auth for this harness is handled by its CLI. Use Settings → Environment for any
                    extra provider keys.
                  </p>
                )}
              </div>
            )}

            {nav === 'advanced' && (
              <div className="settings-body">
                <p className="settings-lead">
                  Power-user preferences. Repo scripts live in{' '}
                  <code>.sideboard/settings.toml</code>.
                </p>

                <div className="settings-section">
                  <div className="settings-toggle-row">
                    <div>
                      <div className="settings-section-title">Brightsy tools in every chat</div>
                      <p className="settings-hint">
                        When off, workspace chats get Brightsy only after you ask for it.
                        Orchestrations always have it.
                      </p>
                    </div>
                    <button
                      type="button"
                      className={`settings-switch${settings.brightsy?.injectWorktreeMcp ? ' on' : ''}`}
                      role="switch"
                      aria-checked={Boolean(settings.brightsy?.injectWorktreeMcp)}
                      disabled={busy}
                      onClick={() =>
                        void saveBrightsyPatch({
                          injectWorktreeMcp: !settings.brightsy?.injectWorktreeMcp,
                        })
                      }
                    >
                      <span className="settings-switch-knob" />
                    </button>
                  </div>
                </div>

                <div className="settings-section">
                  <div className="settings-toggle-row">
                    <div>
                      <div className="settings-section-title">Rename new branches</div>
                      <p className="settings-hint">
                        On the first turn the agent names the branch after the task, using your
                        Git prefix.
                      </p>
                    </div>
                    <button
                      type="button"
                      className={`settings-switch${autoRenameOn ? ' on' : ''}`}
                      role="switch"
                      aria-checked={autoRenameOn}
                      disabled={busy}
                      onClick={() =>
                        void saveAdvancedPatch({ autoRenameBranch: !autoRenameOn })
                      }
                    >
                      <span className="settings-switch-knob" />
                    </button>
                  </div>
                </div>

                <div className="settings-section">
                  <div className="settings-toggle-row">
                    <div>
                      <div className="settings-section-title">Auto-run after setup</div>
                      <p className="settings-hint">
                        Start the default run script when a new workspace finishes setup.
                      </p>
                    </div>
                    <button
                      type="button"
                      className={`settings-switch${advanced.autoRunAfterSetup ? ' on' : ''}`}
                      role="switch"
                      aria-checked={Boolean(advanced.autoRunAfterSetup)}
                      disabled={busy}
                      onClick={() =>
                        void saveAdvancedPatch({
                          autoRunAfterSetup: !advanced.autoRunAfterSetup,
                        })
                      }
                    >
                      <span className="settings-switch-knob" />
                    </button>
                  </div>
                </div>

                <div className="settings-section">
                  <div className="settings-section-title">Agent done sound</div>
                  <p className="settings-hint">Play a sound when an agent finishes a turn.</p>
                  <div className="settings-key-row" style={{ marginTop: '0.5rem', gap: '0.75rem' }}>
                    <label className="settings-hint" htmlFor="agent-done-sound">
                      Sound
                    </label>
                    <select
                      id="agent-done-sound"
                      value={
                        isAgentDoneSound(advanced.agentDoneSound)
                          ? advanced.agentDoneSound
                          : 'none'
                      }
                      onChange={(e) => {
                        const v = e.target.value;
                        if (!isAgentDoneSound(v)) return;
                        const current = isAgentDoneSound(advanced.agentDoneSound)
                          ? advanced.agentDoneSound
                          : 'none';
                        if (v === 'custom' && !advanced.agentDoneCustomSoundName) {
                          // Keep the previous selection until a file is chosen.
                          e.currentTarget.value = current;
                          void importCustomAgentDoneSound();
                          return;
                        }
                        void saveAdvancedPatch({ agentDoneSound: v });
                      }}
                    >
                      {AGENT_DONE_SOUND_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                          {opt.value === 'custom' && advanced.agentDoneCustomSoundName
                            ? ` — ${advanced.agentDoneCustomSoundName}`
                            : ''}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="settings-inline-btn"
                      onClick={() => {
                        void importCustomAgentDoneSound();
                      }}
                    >
                      Import…
                    </button>
                    <button
                      type="button"
                      className="settings-inline-btn"
                      disabled={
                        !isAgentDoneSound(advanced.agentDoneSound) ||
                        advanced.agentDoneSound === 'none' ||
                        (advanced.agentDoneSound === 'custom' &&
                          !advanced.agentDoneCustomSoundName)
                      }
                      onClick={() => {
                        const sound: AgentDoneSound = isAgentDoneSound(advanced.agentDoneSound)
                          ? advanced.agentDoneSound
                          : 'none';
                        playAgentDoneSound(sound);
                      }}
                    >
                      Preview
                    </button>
                    {advanced.agentDoneCustomSoundName ? (
                      <button
                        type="button"
                        className="settings-inline-btn"
                        onClick={() => {
                          void (async () => {
                            setError(null);
                            try {
                              const next = await window.sideboard.clearAgentDoneCustomSound();
                              applySettings(next);
                            } catch (err) {
                              setError(err instanceof Error ? err.message : String(err));
                            }
                          })();
                        }}
                      >
                        Clear custom
                      </button>
                    ) : null}
                  </div>
                </div>

                <div className="settings-section">
                  <div className="settings-toggle-row">
                    <div>
                      <div className="settings-section-title">
                        Caffeinate while agents are running
                      </div>
                      <p className="settings-hint">Keep the Mac awake while any agent is working.</p>
                    </div>
                    <button
                      type="button"
                      className={`settings-switch${advanced.caffeinateWhileRunning ? ' on' : ''}`}
                      role="switch"
                      aria-checked={Boolean(advanced.caffeinateWhileRunning)}
                      disabled={busy}
                      onClick={() =>
                        void saveAdvancedPatch({
                          caffeinateWhileRunning: !advanced.caffeinateWhileRunning,
                        })
                      }
                    >
                      <span className="settings-switch-knob" />
                    </button>
                  </div>
                </div>

                <div className="settings-section">
                  <div className="settings-toggle-row">
                    <div>
                      <div className="settings-section-title">
                        Caffeinate while the phone remote is armed
                      </div>
                      <p className="settings-hint">
                        Also stay awake while the remote waits for a phone to join. A connected
                        phone always keeps the Mac awake.
                      </p>
                    </div>
                    <button
                      type="button"
                      className={`settings-switch${advanced.caffeinateWhileSlackListen ? ' on' : ''}`}
                      role="switch"
                      aria-checked={Boolean(advanced.caffeinateWhileSlackListen)}
                      disabled={busy}
                      onClick={() =>
                        void saveAdvancedPatch({
                          caffeinateWhileSlackListen: !advanced.caffeinateWhileSlackListen,
                        })
                      }
                    >
                      <span className="settings-switch-knob" />
                    </button>
                  </div>
                </div>

                <div className="settings-section">
                  <div className="settings-toggle-row">
                    <div>
                      <div className="settings-section-title">
                        Caffeinate while automations are enabled
                      </div>
                      <p className="settings-hint">
                        Keep the Mac awake so automations fire on time. Turns on when you create
                        one.
                      </p>
                    </div>
                    <button
                      type="button"
                      className={`settings-switch${advanced.caffeinateWhileSchedules ? ' on' : ''}`}
                      role="switch"
                      aria-checked={Boolean(advanced.caffeinateWhileSchedules)}
                      disabled={busy}
                      onClick={() =>
                        void saveAdvancedPatch({
                          caffeinateWhileSchedules: !advanced.caffeinateWhileSchedules,
                        })
                      }
                    >
                      <span className="settings-switch-knob" />
                    </button>
                  </div>
                </div>

                <div className="settings-section">
                  <div className="settings-toggle-row">
                    <div>
                      <div className="settings-section-title">
                        Wake orchestrator on CI / review-requested
                      </div>
                      <p className="settings-hint">
                        A failing check or new review request on an opted-in workspace sends its
                        orchestrator a note. Workspaces opt in from Checks. Nothing merges on its
                        own.
                      </p>
                    </div>
                    <button
                      type="button"
                      className={`settings-switch${advanced.wakeOrchestratorOnGithubEdges ? ' on' : ''}`}
                      role="switch"
                      aria-checked={Boolean(advanced.wakeOrchestratorOnGithubEdges)}
                      disabled={busy}
                      onClick={() => void saveAdvancedPatch({ wakeOrchestratorOnGithubEdges: !advanced.wakeOrchestratorOnGithubEdges })}
                    >
                      <span className="settings-switch-knob" />
                    </button>
                  </div>
                </div>

                <TicketAssignSetting on={Boolean(advanced.ticketAssignOpensWorkspace)} busy={busy} setBusy={setBusy} setError={setError} applySettings={applySettings} />

                <RepoListenersSetting busy={busy} setBusy={setBusy} setError={setError} />

                <div className="settings-section">
                  <div className="settings-toggle-row">
                    <div>
                      <div className="settings-section-title">Delete branch on purge</div>
                      <p className="settings-hint">Purging a workspace also deletes its branch.</p>
                    </div>
                    <button
                      type="button"
                      className={`settings-switch${advanced.deleteBranchOnPurge ? ' on' : ''}`}
                      role="switch"
                      aria-checked={Boolean(advanced.deleteBranchOnPurge)}
                      disabled={busy}
                      onClick={() =>
                        void saveAdvancedPatch({
                          deleteBranchOnPurge: !advanced.deleteBranchOnPurge,
                        })
                      }
                    >
                      <span className="settings-switch-knob" />
                    </button>
                  </div>
                </div>

                <div className="settings-section">
                  <div className="settings-toggle-row">
                    <div>
                      <div className="settings-section-title">Cowboy mode</div>
                      <p className="settings-hint">
                        Lets a new chat work in the project folder on the default branch, with no
                        worktree. Pick it from Create → ⋯.
                      </p>
                    </div>
                    <button
                      type="button"
                      className={`settings-switch${advanced.cowboyMode ? ' on' : ''}`}
                      role="switch"
                      aria-checked={Boolean(advanced.cowboyMode)}
                      disabled={busy}
                      onClick={() =>
                        void saveAdvancedPatch({
                          cowboyMode: !advanced.cowboyMode,
                        })
                      }
                    >
                      <span className="settings-switch-knob" />
                    </button>
                  </div>
                </div>

                <div className="settings-section">
                  <div className="settings-section-title">Chat text size</div>
                  <p className="settings-hint">Chat and composer text, relative to the sidebar.</p>
                  <div className="settings-key-row" style={{ marginTop: '0.5rem', gap: '0.75rem' }}>
                    <label className="settings-hint" htmlFor="chat-text-scale">
                      Size
                    </label>
                    <select
                      id="chat-text-scale"
                      value={String(resolveChatTextScale(advanced.chatTextScale))}
                      disabled={busy}
                      onChange={(e) => {
                        const v = Number(e.target.value);
                        if (!isChatTextScale(v)) return;
                        void saveAdvancedPatch({ chatTextScale: v });
                      }}
                    >
                      {CHAT_TEXT_SCALE_OPTIONS.map((opt) => (
                        <option key={opt.value} value={String(opt.value)}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
                <SettingsSwitchRow
                  title="Computer use"
                  hint="Let an agent screenshot, click, and type on this Mac to test a running app, including how the screen looks. Off by default. Turning this on asks macOS to allow Sideboard to control this Mac and record the screen. Allow Sideboard. This is not design mode."
                  on={Boolean(advanced.computerUse)}
                  disabled={busy}
                  onToggle={() => void saveAdvancedPatch({ computerUse: !advanced.computerUse })}
                />
                <SettingsSwitchRow
                  title="Review on a different agent"
                  hint="Review runs on another installed, signed-in agent than the one that wrote the changes (Claude → Codex, others → Claude). With no other agent, it stays on the same one and says so. On by default."
                  on={advanced.crossAgentReview !== false}
                  disabled={busy}
                  onToggle={() => void saveAdvancedPatch({ crossAgentReview: advanced.crossAgentReview === false })}
                />

                <div className="settings-section">
                  <div className="settings-toggle-row">
                    <div>
                      <div className="settings-section-title">Show cost (when available)</div>
                      <p className="settings-hint">
                        Show dollar cost next to token counts when the agent reports it.
                      </p>
                    </div>
                    <button
                      type="button"
                      className={`settings-switch${advanced.showCost ? ' on' : ''}`}
                      role="switch"
                      aria-checked={Boolean(advanced.showCost)}
                      disabled={busy}
                      onClick={() =>
                        void saveAdvancedPatch({
                          showCost: !advanced.showCost,
                        })
                      }
                    >
                      <span className="settings-switch-knob" />
                    </button>
                  </div>
                </div>

                <div className="settings-section">
                  <div className="settings-toggle-row">
                    <div>
                      <div className="settings-section-title">Auto-archive on merge</div>
                      <p className="settings-hint">Archive a workspace when its pull request merges.</p>
                    </div>
                    <button
                      type="button"
                      className={`settings-switch${advanced.autoArchiveOnMerge ? ' on' : ''}`}
                      role="switch"
                      aria-checked={Boolean(advanced.autoArchiveOnMerge)}
                      disabled={busy}
                      onClick={() =>
                        void saveAdvancedPatch({
                          autoArchiveOnMerge: !advanced.autoArchiveOnMerge,
                        })
                      }
                    >
                      <span className="settings-switch-knob" />
                    </button>
                  </div>
                </div>

                <div className="settings-section">
                  <div className="settings-toggle-row">
                    <div>
                      <div className="settings-section-title">Limit archived history</div>
                      <p className="settings-hint">
                        Keep Settings → History from growing forever. Newest archived chats stay;
                        older ones lose their transcript, then the row. Off disables automatic
                        cleanup — Delete and Clear older than still work. Configure the cap on
                        History.
                      </p>
                    </div>
                    <button
                      type="button"
                      className={`settings-switch${advanced.autoCleanupHistory !== false ? ' on' : ''}`}
                      role="switch"
                      aria-checked={advanced.autoCleanupHistory !== false}
                      disabled={busy}
                      onClick={() =>
                        void saveAdvancedPatch({
                          autoCleanupHistory: advanced.autoCleanupHistory === false,
                        })
                      }
                    >
                      <span className="settings-switch-knob" />
                    </button>
                  </div>
                </div>

                <div className="settings-section">
                  <div className="settings-toggle-row">
                    <div>
                      <div className="settings-section-title">Auto-clean orphan worktrees</div>
                      <p className="settings-hint">
                        Remove Sideboard worktrees with no thread record when over the machine max
                        (Cursor-style cleanup).
                      </p>
                    </div>
                    <button
                      type="button"
                      className={`settings-switch${advanced.autoCleanupOrphans ? ' on' : ''}`}
                      role="switch"
                      aria-checked={Boolean(advanced.autoCleanupOrphans)}
                      disabled={busy}
                      onClick={() =>
                        void saveAdvancedPatch({
                          autoCleanupOrphans: !advanced.autoCleanupOrphans,
                        })
                      }
                    >
                      <span className="settings-switch-knob" />
                    </button>
                  </div>
                </div>

                <div className="settings-section">
                  <div className="settings-section-title">On usage / session limit</div>
                  <p className="settings-hint">
                    When a Claude Code plan window is exhausted, or a worktree or orchestration
                    turn hits a provider session/usage limit (not context size). Applies to every
                    agent.
                  </p>
                  <div className="settings-key-row" style={{ marginTop: '0.5rem', gap: '0.75rem' }}>
                    <label className="settings-hint" htmlFor="usage-on-limit">
                      When over the limit
                    </label>
                    <select
                      id="usage-on-limit"
                      value={resolveUsageOnLimit(advanced)}
                      disabled={busy}
                      onChange={(e) => {
                        const v = e.target.value;
                        if (!isUsageOnLimit(v)) return;
                        void saveAdvancedPatch({ usageOnLimit: v });
                      }}
                    >
                      <option value="keep_going">Nothing — keep going</option>
                      <option value="confirm">Confirm with me</option>
                      <option value="switch_account">Switch Claude/Codex account</option>
                      <option value="switch_agent">Switch agent</option>
                      <option value="wait_reset">Stop until the window resets</option>
                    </select>
                  </div>
                  {resolveUsageOnLimit(advanced) === 'switch_agent' && (
                    <div
                      className="settings-key-row"
                      style={{ marginTop: '0.5rem', gap: '0.75rem' }}
                    >
                      <label className="settings-hint" htmlFor="usage-limit-fallback">
                        Fallback agent
                      </label>
                      <select
                        id="usage-limit-fallback"
                        value={advanced.orchestrationQuotaFallbackAgent ?? 'cursor'}
                        disabled={busy}
                        onChange={(e) => {
                          const v = e.target.value as AgentKind;
                          if (!(ORCHESTRATOR_AGENT_KINDS as readonly string[]).includes(v)) {
                            return;
                          }
                          void saveAdvancedPatch({ orchestrationQuotaFallbackAgent: v });
                        }}
                      >
                        {ORCHESTRATOR_AGENT_KINDS.map((id) => (
                          <option key={id} value={id}>
                            {DEFAULT_AGENT_LABELS[id]}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                </div>

                <SettingsNumberField
                  id="max-concurrent-agents"
                  title="Max concurrent agents"
                  hint="Cap how many agent turns can run at once across the global orchestrator."
                  value={maxConcurrentDraft}
                  saved={advanced.maxConcurrent ?? 5}
                  busy={busy}
                  onChange={setMaxConcurrentDraft}
                  onError={setError}
                  invalidMessage="Max concurrent must be a number"
                  onSave={(n) => void saveAdvancedPatch({ maxConcurrent: n })}
                />
                <SettingsNumberField
                  id="max-orch-threads"
                  title="Max orchestration threads"
                  hint="Cap how many child workspaces one orchestration chat can create. Chats forked onto an existing checkout do not count. Default 5."
                  value={maxOrchThreadsDraft}
                  saved={advanced.maxOrchThreads ?? 5}
                  busy={busy}
                  onChange={setMaxOrchThreadsDraft}
                  onError={setError}
                  invalidMessage="Max orchestration threads must be a number"
                  onSave={(n) => void saveAdvancedPatch({ maxOrchThreads: n })}
                />
              </div>
            )}

            {nav === 'environment' && (
              <div className="settings-body">
                <p className="settings-lead">
                  Environment variables injected into agent runs and hooks (for example{' '}
                  <code>CURSOR_API_KEY</code>). Keys added under Agents show up here too.
                </p>

                <div className="settings-env-table">
                  {envKeys.length === 0 && (
                    <div className="settings-empty">No environment variables yet.</div>
                  )}
                  {envKeys.map((key) => (
                    <div key={key} className="settings-env-row">
                      {editingEnvKey === key ? (
                        <>
                          <code className="settings-env-key">{key}</code>
                          <input
                            className="settings-env-input"
                            type="password"
                            value={draftValue}
                            autoFocus
                            spellCheck={false}
                            placeholder="Paste a new value to replace"
                            onChange={(e) => setDraftValue(e.target.value)}
                          />
                          <button
                            type="button"
                            className="primary"
                            disabled={busy || !draftValue.trim()}
                            onClick={() => {
                              void saveEnvPatch({ [key]: draftValue }).then(() => {
                                setEditingEnvKey(null);
                                setDraftValue('');
                              });
                            }}
                          >
                            Save
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setEditingEnvKey(null);
                              setDraftValue('');
                            }}
                          >
                            Cancel
                          </button>
                        </>
                      ) : (
                        <>
                          <code className="settings-env-key">{key}</code>
                          <span className="settings-env-value">
                            {envKeyOwner.get(key) ? (
                              <>
                                <span
                                  className="settings-scope project"
                                  title="Stored for this project by its name prefix"
                                >
                                  {envKeyOwner.get(key)}
                                </span>{' '}
                              </>
                            ) : null}
                            Saved on this Mac
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              setEditingEnvKey(key);
                              setDraftValue('');
                            }}
                          >
                            Replace
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void saveEnvPatch({ [key]: null })}
                          >
                            Remove
                          </button>
                        </>
                      )}
                    </div>
                  ))}
                </div>

                <div className="settings-field">
                  <div className="settings-label">Add variable</div>
                  <div className="settings-key-row">
                    <input
                      placeholder="NAME"
                      spellCheck={false}
                      value={draftKey}
                      onChange={(e) => setDraftKey(e.target.value.toUpperCase())}
                    />
                    <input
                      placeholder="value"
                      spellCheck={false}
                      value={editingEnvKey ? '' : draftValue}
                      disabled={Boolean(editingEnvKey)}
                      onChange={(e) => setDraftValue(e.target.value)}
                    />
                    <button
                      type="button"
                      className="primary"
                      disabled={busy || !draftKey.trim() || !draftValue.trim() || Boolean(editingEnvKey)}
                      onClick={() => {
                        const key = draftKey.trim();
                        const value = draftValue.trim();
                        void saveEnvPatch({ [key]: value }).then(() => {
                          setDraftKey('');
                          setDraftValue('');
                        });
                      }}
                    >
                      Add
                    </button>
                  </div>
                </div>
              </div>
            )}

            {nav === 'history' && (
              <div className="settings-body">
                <p className="settings-lead">
                  Archived chats and workspaces. Restore one to bring it back to the sidebar, or open
                  it read-only from here. Delete removes the record (not the git branch).
                </p>
                <div className="settings-section settings-section-card">
                  <div className="settings-section-title">History cap</div>
                  <p className="settings-hint">
                    Keep at most this many archived chats (newest stay). Older rows lose their
                    transcript first, then the row. Days = 0 means no automatic age delete.
                    Automatic cleanup is the Advanced → Limit archived history switch
                    {advanced.autoCleanupHistory === false ? ' (currently off)' : ''}.
                  </p>
                  <div className="settings-key-row" style={{ marginTop: '0.65rem' }}>
                    <label className="settings-hint" htmlFor="history-max-count">
                      Keep at most
                    </label>
                    <input
                      id="history-max-count"
                      type="number"
                      min={HISTORY_MAX_COUNT_MIN}
                      max={HISTORY_MAX_COUNT_MAX}
                      step={1}
                      value={historyMaxCountDraft}
                      disabled={busy}
                      onChange={(e) => setHistoryMaxCountDraft(e.target.value)}
                    />
                    <button
                      type="button"
                      className="primary"
                      disabled={
                        busy ||
                        !historyMaxCountDraft.trim() ||
                        Number(historyMaxCountDraft) ===
                          (advanced.historyMaxCount ?? HISTORY_MAX_COUNT_DEFAULT)
                      }
                      onClick={() => {
                        const n = Number(historyMaxCountDraft);
                        if (!Number.isFinite(n)) {
                          setError('History cap must be a number');
                          return;
                        }
                        void saveAdvancedPatch({ historyMaxCount: n });
                      }}
                    >
                      Save
                    </button>
                  </div>
                  <div className="settings-key-row" style={{ marginTop: '0.5rem' }}>
                    <label className="settings-hint" htmlFor="history-max-days">
                      Delete after days
                    </label>
                    <input
                      id="history-max-days"
                      type="number"
                      min={0}
                      max={HISTORY_MAX_DAYS_MAX}
                      step={1}
                      value={historyMaxDaysDraft}
                      disabled={busy}
                      onChange={(e) => setHistoryMaxDaysDraft(e.target.value)}
                    />
                    <button
                      type="button"
                      className="primary"
                      disabled={
                        busy ||
                        historyMaxDaysDraft.trim() === '' ||
                        Number(historyMaxDaysDraft) === (advanced.historyMaxDays ?? 0)
                      }
                      onClick={() => {
                        const n = Number(historyMaxDaysDraft);
                        if (!Number.isFinite(n)) {
                          setError('History days must be a number');
                          return;
                        }
                        void saveAdvancedPatch({ historyMaxDays: n });
                      }}
                    >
                      Save
                    </button>
                  </div>
                  <div className="settings-key-row" style={{ marginTop: '0.5rem' }}>
                    <label className="settings-hint" htmlFor="history-clear-older">
                      Clear older than
                    </label>
                    <input
                      id="history-clear-older"
                      type="number"
                      min={1}
                      max={HISTORY_MAX_DAYS_MAX}
                      step={1}
                      value={clearOlderDaysDraft}
                      disabled={busy}
                      onChange={(e) => setClearOlderDaysDraft(e.target.value)}
                    />
                    <button
                      type="button"
                      className="settings-history-delete"
                      disabled={busy || !clearOlderDaysDraft.trim()}
                      onClick={() => {
                        const days = Number(clearOlderDaysDraft);
                        if (!Number.isFinite(days) || days < 1) {
                          setError('Clear-older days must be at least 1');
                          return;
                        }
                        const count = planHistoryAgePurge(archived, days).length;
                        if (count === 0) {
                          setError(null);
                          return;
                        }
                        if (
                          !window.confirm(
                            `Delete ${count} archived chat${count === 1 ? '' : 's'} older than ${days} days? This cannot be undone.`,
                          )
                        ) {
                          return;
                        }
                        void Promise.resolve(onClearOlderArchived?.(days)).catch((err: unknown) => {
                          setError(err instanceof Error ? err.message : String(err));
                        });
                      }}
                    >
                      Clear
                    </button>
                  </div>
                </div>
                <SettingsHistorySearch
                  archived={archived}
                  onOpenArchived={onOpenArchived}
                  onRestoreArchived={onRestoreArchived}
                  onPurgeArchived={onPurgeArchived}
                  onError={setError}
                />
              </div>
            )}
          </div>
        </div>
      </div>
      <AgentOptionsPicker
        open={defaultsPickerOpen}
        value={{
          agent: defaultAgent,
          acpHarness: settings.defaults?.acpHarness,
          model: defaultModel,
          autonomy: defaultAutonomy,
          effort: defaultEffort,
          fast: defaultFast,
        }}
        title="Default agent, model, effort & autonomy"
        confirmLabel="Save"
        onClose={() => setDefaultsPickerOpen(false)}
        onLiveChange={(next) => {
          void saveDefaultsPatch({
            autonomy: next.autonomy,
            effort: next.effort,
            fast: next.agent === 'cursor' ? next.fast : false,
          });
        }}
        onApply={(next) => {
          void saveDefaultsPatch({
            agent: next.agent,
            acpHarness: next.agent === 'acp' ? (next.acpHarness ?? 'gemini') : null,
            model: next.model,
            autonomy: next.autonomy,
            effort: next.effort,
            fast: next.agent === 'cursor' ? next.fast : false,
          });
        }}
      />
      <AgentOptionsPicker
        open={orchDefaultsPickerOpen}
        value={{
          agent: orchAgent,
          model: orchModel,
          autonomy: orchAutonomy,
          effort: orchEffort,
          fast: orchFast,
        }}
        title="Default orchestrator agent, model, effort & autonomy"
        confirmLabel="Save"
        allowedAgents={ORCHESTRATOR_AGENT_KINDS}
        onClose={() => setOrchDefaultsPickerOpen(false)}
        onLiveChange={(next) => {
          void saveDefaultsPatch({
            orchestrator: {
              agent: next.agent,
              model: next.model,
              autonomy: next.autonomy,
              effort: next.effort,
              fast: next.agent === 'cursor' ? next.fast : false,
            },
          });
        }}
        onApply={(next) => {
          void saveDefaultsPatch({
            orchestrator: {
              agent: next.agent,
              model: next.model,
              autonomy: next.autonomy,
              effort: next.effort,
              fast: next.agent === 'cursor' ? next.fast : false,
            },
          });
        }}
      />
    </div>
  );
}
