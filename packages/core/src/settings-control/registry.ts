/**
 * The settings an orchestrator (the Lead) may read and, with the person's
 * answer, change (docs/system/safety.md "Settings the Lead changes").
 *
 * Declarative on purpose: one row per setting, each naming its Settings pane,
 * what it does in plain words, how to read it, how to write it, and, when a
 * change widens access or quiets a failure signal, the risk the confirmation
 * card must name. Nothing here reads or writes a secret. Credentials appear
 * only in {@link credentialStatus}, as set / not set.
 */
import {
  AGENT_DONE_SOUNDS,
  loadAppSettings,
  notificationPrefs,
  saveAppSettings,
  updateAdvancedSettings,
  updateDefaultsSettings,
  updateIntegrationsSettings,
  type AppSettings,
} from '../store/app-settings.js';
import { APP_THEMES, resolveAppTheme } from '../store/app-theme.js';
import { THINKING_EFFORTS } from '../types/thinking-effort.js';

/** Settings panes a deep link can open: `sideboard://settings/<pane>`. Matches the desktop's SettingsNavId. */
export const SETTINGS_PANES = [
  'agents',
  'projects',
  'git',
  'issues',
  'remote',
  'notifications',
  'appearance',
  'cloud',
  'collaboration',
  'connectors',
  'environment',
  'advanced',
  'history',
] as const;

export type SettingsPane = (typeof SETTINGS_PANES)[number];

export function isSettingsPane(value: unknown): value is SettingsPane {
  return (SETTINGS_PANES as readonly string[]).includes(value as string);
}

export function settingsPaneLink(pane: SettingsPane): string {
  return `sideboard://settings/${pane}`;
}

/** Sections group settings for `get_settings({ section })`. */
export const SETTING_SECTIONS = ['appearance', 'notifications', 'agents', 'git', 'advanced', 'cloud', 'assistants'] as const;
export type SettingSection = (typeof SETTING_SECTIONS)[number];

export type SettingValue = string | number | boolean;

export type SettingDef = {
  /** Stable id the agent passes (`appearance.theme`). */
  key: string;
  section: SettingSection;
  pane: SettingsPane;
  /** The label on the Settings pane. */
  label: string;
  /** What it does, in plain words. */
  description: string;
  kind: 'boolean' | 'enum' | 'number' | 'text';
  values?: readonly string[];
  min?: number;
  max?: number;
  read: (settings: AppSettings) => SettingValue;
  write: (value: SettingValue) => void;
  /**
   * The risk the card names, when this change widens access, spends money,
   * or quiets a failure signal. Null for an ordinary change.
   */
  risk?: (from: SettingValue, to: SettingValue) => string | null;
};

const onOff = (v: SettingValue) => (v === true ? 'on' : v === false ? 'off' : String(v));

/** A value as the card and the audit log show it. */
export function formatSettingValue(def: SettingDef, value: SettingValue): string {
  if (def.kind === 'boolean') return onOff(value);
  if (def.kind === 'text') return value === '' ? '(empty)' : String(value);
  return String(value);
}

function bool(
  key: string,
  section: SettingSection,
  pane: SettingsPane,
  label: string,
  description: string,
  read: (s: AppSettings) => boolean,
  write: (v: boolean) => void,
  risk?: SettingDef['risk'],
): SettingDef {
  return { key, section, pane, label, description, kind: 'boolean', read, write: (v) => write(v === true), risk };
}

/** Risk only when a switch goes from off to on. */
const whenTurnedOn =
  (text: string): SettingDef['risk'] =>
  (from, to) =>
    from !== true && to === true ? text : null;

const whenTurnedOff =
  (text: string): SettingDef['risk'] =>
  (from, to) =>
    from !== false && to === false ? text : null;

const DEFAULT_AGENT_VALUES = ['claude', 'codex', 'opencode', 'cursor', 'brightsy', 'acp'] as const;
const ORCH_AGENT_VALUES = ['claude', 'codex', 'opencode', 'cursor'] as const;
const FULL_AUTONOMY_RISK =
  'Full autonomy: new chats run commands, edit files, and use the network without asking you first.';

export const SETTINGS_REGISTRY: readonly SettingDef[] = [
  // Appearance
  {
    key: 'appearance.theme',
    section: 'appearance',
    pane: 'appearance',
    label: 'Theme',
    description: 'Light, Dark, or System (follow macOS). Applies to every Sideboard window at once.',
    kind: 'enum',
    values: APP_THEMES,
    read: (s) => resolveAppTheme(s.advanced.theme),
    write: (v) => void updateAdvancedSettings({ theme: resolveAppTheme(v) }),
  },
  {
    key: 'appearance.chatTextScale',
    section: 'appearance',
    pane: 'appearance',
    label: 'Chat text size',
    description: 'Chat text relative to the left nav: 1.2 (default) or 1.4.',
    kind: 'enum',
    values: ['1.2', '1.4'],
    read: (s) => String(s.advanced.chatTextScale ?? 1.2),
    write: (v) => void updateAdvancedSettings({ chatTextScale: Number(v) === 1.4 ? 1.4 : 1.2 }),
  },
  // Notifications
  bool(
    'notifications.needsInput',
    'notifications',
    'notifications',
    'A chat needs input',
    'A macOS notification when a chat waits on you (a question, a plan, a permission).',
    (s) => notificationPrefs(s).needsInput,
    (v) => void updateAdvancedSettings({ notifyNeedsInput: v }),
  ),
  bool(
    'notifications.failed',
    'notifications',
    'notifications',
    'A chat failed',
    'A macOS notification when an agent turn errors or CI on its pull request fails.',
    (s) => notificationPrefs(s).failed,
    (v) => void updateAdvancedSettings({ notifyFailed: v }),
    whenTurnedOff('You will not be told when an agent or CI fails, so a broken run can sit unnoticed.'),
  ),
  bool(
    'notifications.finished',
    'notifications',
    'notifications',
    'A turn finished',
    'A macOS notification when a turn finishes while Sideboard is in the background.',
    (s) => notificationPrefs(s).finished,
    (v) => void updateAdvancedSettings({ notifyFinished: v }),
  ),
  {
    key: 'notifications.doneSound',
    section: 'notifications',
    pane: 'notifications',
    label: 'Sound when an agent finishes',
    description: 'A sound when a turn finishes. "none" is silent. A custom sound is imported on the pane.',
    kind: 'enum',
    values: AGENT_DONE_SOUNDS.filter((s) => s !== 'custom'),
    read: (s) => s.advanced.agentDoneSound ?? 'none',
    write: (v) => void updateAdvancedSettings({ agentDoneSound: v as (typeof AGENT_DONE_SOUNDS)[number] }),
  },
  // Agents and defaults
  {
    key: 'agents.defaultAgent',
    section: 'agents',
    pane: 'agents',
    label: 'Default agent',
    description: 'The coding agent new chats start with.',
    kind: 'enum',
    values: DEFAULT_AGENT_VALUES,
    read: (s) => s.defaults.agent ?? 'claude',
    write: (v) => void updateDefaultsSettings({ agent: v as (typeof DEFAULT_AGENT_VALUES)[number] }),
  },
  {
    key: 'agents.defaultModel',
    section: 'agents',
    pane: 'agents',
    label: 'Default model',
    description: 'Model id for new chats. Empty means Auto (the agent picks).',
    kind: 'text',
    read: (s) => s.defaults.model ?? '',
    write: (v) => void updateDefaultsSettings({ model: String(v).trim() || null }),
  },
  {
    key: 'agents.defaultEffort',
    section: 'agents',
    pane: 'agents',
    label: 'Default thinking',
    description: 'How hard new chats think before answering. Higher is slower and costs more.',
    kind: 'enum',
    values: THINKING_EFFORTS,
    read: (s) => s.defaults.effort ?? 'high',
    write: (v) => void updateDefaultsSettings({ effort: v as (typeof THINKING_EFFORTS)[number] }),
  },
  {
    key: 'agents.defaultAutonomy',
    section: 'agents',
    pane: 'agents',
    label: 'Default permissions',
    description: '"full": new chats act without asking. "default": the agent asks before risky tools.',
    kind: 'enum',
    values: ['full', 'default'],
    read: (s) => s.defaults.autonomy ?? 'full',
    write: (v) => void updateDefaultsSettings({ autonomy: v === 'default' ? 'default' : 'full' }),
    risk: (from, to) => (from !== 'full' && to === 'full' ? FULL_AUTONOMY_RISK : null),
  },
  {
    key: 'agents.orchestratorAgent',
    section: 'agents',
    pane: 'agents',
    label: 'Orchestrator agent',
    description: 'The agent the Lead and other orchestrator chats use. "inherit" follows the default agent.',
    kind: 'enum',
    values: ['inherit', ...ORCH_AGENT_VALUES],
    read: (s) => s.defaults.orchestrator?.agent ?? 'inherit',
    write: (v) =>
      void updateDefaultsSettings({
        orchestrator: { agent: v === 'inherit' ? null : (v as (typeof ORCH_AGENT_VALUES)[number]) },
      }),
  },
  bool(
    'agents.orchestratorsAnswerAsks',
    'agents',
    'agents',
    "Orchestrators answer their workers' questions",
    "An orchestrator may answer its own workers' plain questions for you. Plan approvals and questions marked for you stay yours.",
    (s) => s.defaults.orchestratorsAnswerAsks === true,
    (v) => void updateDefaultsSettings({ orchestratorsAnswerAsks: v }),
    whenTurnedOn('Agents decide some questions without you; you see them only afterward in the transcript.'),
  ),
  // Git
  bool(
    'git.autoRenameBranch',
    'git',
    'git',
    'Rename the placeholder branch on first send',
    'The agent renames a new workspace’s placeholder branch to match the task.',
    (s) => s.advanced.autoRenameBranch !== false,
    (v) => void updateAdvancedSettings({ autoRenameBranch: v }),
  ),
  {
    key: 'git.branchPrefix',
    section: 'git',
    pane: 'git',
    label: 'Branch prefix',
    description: 'First segment of renamed branches, such as "matt" in matt/fix-login. Empty means none.',
    kind: 'text',
    read: (s) => s.advanced.branchPrefix ?? '',
    write: (v) => void updateAdvancedSettings({ branchPrefix: String(v).trim() }),
  },
  bool(
    'git.autoArchiveOnMerge',
    'git',
    'git',
    'Archive chats when their PR merges',
    'When a workspace’s pull request merges, its chats move to History.',
    (s) => s.advanced.autoArchiveOnMerge === true,
    (v) => void updateAdvancedSettings({ autoArchiveOnMerge: v }),
  ),
  // Advanced
  {
    key: 'advanced.followUpBehavior',
    section: 'advanced',
    pane: 'advanced',
    label: 'Sending while an agent works',
    description: '"steer": a new message interrupts and redirects the turn. "queue": it waits for the turn to end.',
    kind: 'enum',
    values: ['steer', 'queue'],
    read: (s) => s.advanced.followUpBehavior ?? 'steer',
    write: (v) => void updateAdvancedSettings({ followUpBehavior: v === 'queue' ? 'queue' : 'steer' }),
  },
  bool(
    'advanced.showCost',
    'advanced',
    'advanced',
    'Show cost',
    'Show USD on model chips and chat totals.',
    (s) => s.advanced.showCost === true,
    (v) => void updateAdvancedSettings({ showCost: v }),
  ),
  bool(
    'advanced.crossAgentReview',
    'advanced',
    'advanced',
    'Review on a different agent',
    'A review runs on a different agent than the one that wrote the change.',
    (s) => s.advanced.crossAgentReview !== false,
    (v) => void updateAdvancedSettings({ crossAgentReview: v }),
  ),
  bool(
    'advanced.caffeinateWhileRunning',
    'advanced',
    'advanced',
    'Keep the Mac awake while agents run',
    'Holds macOS sleep off while any agent turn is running.',
    (s) => s.advanced.caffeinateWhileRunning === true,
    (v) => void updateAdvancedSettings({ caffeinateWhileRunning: v }),
  ),
  {
    key: 'advanced.maxConcurrent',
    section: 'advanced',
    pane: 'advanced',
    label: 'Agents running at once',
    description: 'How many agent turns may run at the same time across all chats.',
    kind: 'number',
    min: 1,
    max: 32,
    read: (s) => s.advanced.maxConcurrent ?? 5,
    write: (v) => void updateAdvancedSettings({ maxConcurrent: Number(v) }),
  },
  {
    key: 'advanced.maxOrchThreads',
    section: 'advanced',
    pane: 'advanced',
    label: 'Max orchestration threads',
    description: 'How many workspaces one orchestrator chat may create.',
    kind: 'number',
    min: 1,
    max: 32,
    read: (s) => s.advanced.maxOrchThreads ?? 5,
    write: (v) => void updateAdvancedSettings({ maxOrchThreads: Number(v) }),
  },
  bool(
    'advanced.computerUse',
    'advanced',
    'advanced',
    'Computer use',
    'Agents may screenshot, click, and type in apps they started on this Mac.',
    (s) => s.advanced.computerUse === true,
    (v) => void updateAdvancedSettings({ computerUse: v }),
    whenTurnedOn('Agents can see and control windows on this Mac (screenshots, clicks, typing).'),
  ),
  bool(
    'advanced.cowboyMode',
    'advanced',
    'advanced',
    'Cowboy mode',
    'Allows chats that work straight in the project folder on the default branch, with no worktree.',
    (s) => s.advanced.cowboyMode === true,
    (v) => void updateAdvancedSettings({ cowboyMode: v }),
    whenTurnedOn('A cowboy chat commits and pushes straight to your default branch, with no pull request.'),
  ),
  bool(
    'advanced.deleteBranchOnPurge',
    'advanced',
    'advanced',
    'Delete the branch on purge',
    'Purging a chat from History also deletes its git branch.',
    (s) => s.advanced.deleteBranchOnPurge === true,
    (v) => void updateAdvancedSettings({ deleteBranchOnPurge: v }),
    whenTurnedOn('Purging a chat deletes its branch; unpushed commits on it are lost.'),
  ),
  // Cloud
  bool(
    'cloud.workspacesPreview',
    'cloud',
    'cloud',
    'Cloud workspaces (preview)',
    'Shows Settings → Cloud and lets you run workspaces on a cloud host in your own Fly account (docs/cloud-preview.md).',
    (s) => s.advanced.cloudWorkspacesPreview === true,
    // Written directly: the preview switch is new, and this keeps one key whatever updateAdvancedSettings learns.
    (v) => {
      const current = loadAppSettings();
      saveAppSettings({ ...current, advanced: { ...current.advanced, cloudWorkspacesPreview: v } });
    },
    whenTurnedOn(
      'Preview: agents can run on machines in your Fly account that hold copies of the keys you send there, and those machines cost money.',
    ),
  ),
  // AI assistants (Settings → Remote → Assistants)
  bool(
    'assistants.localConnector',
    'assistants',
    'remote',
    'Assistants (MCP over HTTP)',
    'Lets an AI assistant you approve drive Sideboard: list and read chats, start workspaces, send messages. Only this Mac can reach it unless Public address is on.',
    (s) => s.integrations.mcpHttpEnabled === true,
    (v) => void updateIntegrationsSettings({ mcpHttpEnabled: v }),
    whenTurnedOn('An assistant you approve on this Mac can start agents and send them messages as you.'),
  ),
  bool(
    'assistants.publicAddress',
    'assistants',
    'remote',
    'Public address',
    'Gives Assistants an internet address for claude.ai, ChatGPT, and other cloud assistants. Needs Assistants on. Works while this Mac is awake.',
    (s) => s.integrations.mcpHttpEnabled === true && s.integrations.mcpEdgeEnabled === true,
    (v) => void updateIntegrationsSettings(v ? { mcpHttpEnabled: true, mcpEdgeEnabled: true } : { mcpEdgeEnabled: false }),
    whenTurnedOn(
      'Opens a public internet address to Sideboard on this Mac. Only sign-ins you approve get in, but anyone can reach the address, and an approved cloud assistant can start agents as you.',
    ),
  ),
];

const BY_KEY = new Map(SETTINGS_REGISTRY.map((d) => [d.key, d]));

export function findSetting(key: string): SettingDef | undefined {
  return BY_KEY.get(key.trim());
}

export type CoercedSetting = { ok: true; value: SettingValue } | { ok: false; error: string };

/** Coerce the agent's value to the setting's type, or say what it takes. */
export function coerceSettingValue(def: SettingDef, raw: unknown): CoercedSetting {
  const fail = (error: string): CoercedSetting => ({ ok: false, error });
  if (def.kind === 'boolean') {
    if (typeof raw === 'boolean') return { ok: true, value: raw };
    const s = String(raw).trim().toLowerCase();
    if (['true', 'on', 'yes', '1'].includes(s)) return { ok: true, value: true };
    if (['false', 'off', 'no', '0'].includes(s)) return { ok: true, value: false };
    return fail(`${def.key} takes true or false.`);
  }
  if (def.kind === 'number') {
    const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
    if (!Number.isFinite(n) || !Number.isInteger(n)) return fail(`${def.key} takes a whole number.`);
    if ((def.min != null && n < def.min) || (def.max != null && n > def.max)) {
      return fail(`${def.key} takes ${def.min}–${def.max}.`);
    }
    return { ok: true, value: n };
  }
  if (def.kind === 'enum') {
    const s = String(raw).trim().toLowerCase();
    const hit = def.values?.find((v) => v.toLowerCase() === s);
    return hit ? { ok: true, value: hit } : fail(`${def.key} takes one of: ${def.values?.join(', ')}.`);
  }
  const text = String(raw ?? '').trim();
  if (text.length > 120 || /[\r\n]/.test(text)) return fail(`${def.key} takes one short line.`);
  return { ok: true, value: text };
}

/**
 * Credentials and connections: whether each is set, never its value. The
 * person enters these on the pane named here, not through an agent.
 */
export type CredentialStatus = { label: string; pane: SettingsPane; status: 'set' | 'not set' };

export function credentialStatus(settings: AppSettings = loadAppSettings()): CredentialStatus[] {
  const i = settings.integrations;
  const has = (v: unknown) => (typeof v === 'string' && v.trim() ? 'set' : 'not set') as 'set' | 'not set';
  return [
    { label: 'Linear', pane: 'issues', status: has(i.linearApiKey) === 'set' || has(i.linearAccessToken) === 'set' ? 'set' : 'not set' },
    { label: 'AbleTime', pane: 'issues', status: has(i.abletimeAccessToken) },
    { label: 'GitHub personal access token', pane: 'git', status: has(i.githubPat) },
    { label: 'Slack app token', pane: 'remote', status: has(i.slackAppToken) },
    { label: 'Vercel token', pane: 'connectors', status: has(i.vercelToken) },
    { label: 'Supabase token', pane: 'connectors', status: has(i.supabaseAccessToken) },
    {
      label: `Environment variables (${Object.keys(settings.environment).length})`,
      pane: 'environment',
      status: Object.keys(settings.environment).length ? 'set' : 'not set',
    },
  ];
}
