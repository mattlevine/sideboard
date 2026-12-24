/**
 * The allowlisted settings, one row each, with a pure transform per row
 * (registry.ts explains why). Pane labels and descriptions match Settings.
 */
import { sanitizeGitBranchPrefix } from '../git/branch-prefix.js';
import { AGENT_DONE_SOUNDS, notificationPrefs, type AppSettings } from '../store/app-settings.js';
import { resolveOrchestratorDefaults } from '../store/thread-option-defaults.js';
import { APP_THEMES, resolveAppTheme } from '../store/app-theme.js';
import type { AgentKind, Autonomy } from '../types/thread.js';
import { THINKING_EFFORTS, type ThinkingEffort } from '../types/thinking-effort.js';
import type { SettingDef, SettingSection, SettingsPane } from './setting-types.js';

const adv = (s: AppSettings, patch: Partial<AppSettings['advanced']>): AppSettings => ({ ...s, advanced: { ...s.advanced, ...patch } });
const integ = (s: AppSettings, patch: Partial<AppSettings['integrations']>): AppSettings => ({
  ...s,
  integrations: { ...s.integrations, ...patch },
});
const defs = (s: AppSettings, patch: Partial<AppSettings['defaults']>): AppSettings => {
  const defaults = { ...s.defaults, ...patch };
  for (const k of Object.keys(defaults) as Array<keyof typeof defaults>) if (defaults[k] === undefined) delete defaults[k];
  return { ...s, defaults };
};

/** What the agent picker resets when the agent changes (AgentOptionsPicker `selectAgent`). */
const modelAfterAgentSwitch = (agent: string): string | undefined => (agent === 'cursor' ? 'default' : undefined);

function bool(
  key: string,
  section: SettingSection,
  pane: SettingsPane,
  label: string,
  short: string,
  description: string,
  read: (s: AppSettings) => boolean,
  apply: (s: AppSettings, v: boolean) => AppSettings,
  risk?: SettingDef['risk'],
): SettingDef {
  return { key, section, pane, label, short, description, kind: 'boolean', writable: true, read, apply: (s, v) => apply(s, v === true), risk };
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
const PUBLIC_ADDRESS_RISK =
  'Opens a public internet address to Sideboard on this Mac. Only sign-ins you approve get in, but anyone can reach the address, and an approved cloud assistant can start agents as you.';
const FULL_AUTONOMY_RISK =
  'Full autonomy: new chats run commands, edit files, and use the network without asking you first.';

export const SETTINGS_REGISTRY: readonly SettingDef[] = [
  // Appearance
  {
    key: 'appearance.theme',
    section: 'appearance',
    pane: 'appearance',
    label: 'Theme',
    short: 'window colors',
    description: 'Light, Dark, or System (follow macOS). Applies to every Sideboard window at once.',
    kind: 'enum',
    values: APP_THEMES,
    writable: true,
    read: (s) => resolveAppTheme(s.advanced.theme),
    apply: (s, v) => adv(s, { theme: resolveAppTheme(v) }),
  },
  {
    key: 'appearance.chatTextScale',
    section: 'appearance',
    pane: 'appearance',
    label: 'Chat text size',
    short: 'chat text size',
    description: 'Chat text relative to the left nav: 1.2 (default) or 1.4.',
    kind: 'enum',
    values: ['1.2', '1.4'],
    writable: true,
    read: (s) => String(s.advanced.chatTextScale ?? 1.2),
    apply: (s, v) => adv(s, { chatTextScale: Number(v) === 1.4 ? 1.4 : 1.2 }),
  },
  // Notifications
  bool(
    'notifications.needsInput',
    'notifications',
    'notifications',
    'A chat needs input',
    'macOS notification when a chat waits on you',
    'A macOS notification when a chat waits on you (a question, a plan, a permission).',
    (s) => notificationPrefs(s).needsInput,
    (s, v) => adv(s, { notifyNeedsInput: v }),
  ),
  bool(
    'notifications.failed',
    'notifications',
    'notifications',
    'A chat failed',
    'macOS notification when an agent or CI fails',
    'A macOS notification when an agent turn errors or CI on its pull request fails.',
    (s) => notificationPrefs(s).failed,
    (s, v) => adv(s, { notifyFailed: v }),
    whenTurnedOff('You will not be told when an agent or CI fails, so a broken run can sit unnoticed.'),
  ),
  bool(
    'notifications.finished',
    'notifications',
    'notifications',
    'A turn finished',
    'macOS notification when a turn ends in the background',
    'A macOS notification when a turn finishes while Sideboard is in the background.',
    (s) => notificationPrefs(s).finished,
    (s, v) => adv(s, { notifyFinished: v }),
  ),
  {
    key: 'notifications.doneSound',
    section: 'notifications',
    pane: 'notifications',
    label: 'Sound when an agent finishes',
    short: 'sound at the end of a turn',
    description: 'A sound when a turn finishes. "none" is silent. A custom sound is imported on the pane.',
    kind: 'enum',
    values: AGENT_DONE_SOUNDS.filter((s) => s !== 'custom'),
    writable: true,
    read: (s) => s.advanced.agentDoneSound ?? 'none',
    apply: (s, v) => adv(s, { agentDoneSound: v as (typeof AGENT_DONE_SOUNDS)[number] }),
  },
  // Agents and defaults
  {
    key: 'agents.defaultAgent',
    section: 'agents',
    pane: 'agents',
    label: 'Default agent',
    short: 'agent new chats start with',
    description: 'The coding agent new chats start with. Switching resets the model to Auto, as the agent picker does.',
    kind: 'enum',
    values: DEFAULT_AGENT_VALUES,
    writable: true,
    read: (s) => s.defaults.agent ?? 'claude',
    explicit: (s) => s.defaults.agent !== undefined,
    apply: (s, v) => {
      const agent = v as AgentKind;
      if ((s.defaults.agent ?? 'claude') === agent) return defs(s, { agent });
      return defs(s, {
        agent,
        model: modelAfterAgentSwitch(agent),
        acpHarness: agent === 'acp' ? (s.defaults.acpHarness ?? 'gemini') : undefined,
        fast: agent === 'cursor' ? s.defaults.fast : undefined,
      });
    },
  },
  {
    key: 'agents.defaultModel',
    section: 'agents',
    pane: 'agents',
    label: 'Default model',
    short: 'model new chats use',
    description: 'Model id for new chats. Empty means Auto (the agent picks).',
    kind: 'text',
    writable: true,
    read: (s) => s.defaults.model ?? '',
    apply: (s, v) => defs(s, { model: String(v).trim() || undefined }),
  },
  {
    key: 'agents.defaultFast',
    section: 'agents',
    pane: 'agents',
    label: 'Default Fast',
    short: 'Cursor fast variant',
    description: 'Cursor’s faster model variant for new chats. Changes only with the default agent.',
    kind: 'boolean',
    writable: false,
    read: (s) => s.defaults.fast === true,
    apply: (s) => s,
  },
  {
    key: 'agents.defaultAcpHarness',
    section: 'agents',
    pane: 'agents',
    label: 'Default ACP CLI',
    short: 'which ACP CLI',
    description: 'Which ACP CLI new chats use when the default agent is ACP. Changes only with the default agent.',
    kind: 'text',
    writable: false,
    read: (s) => (s.defaults.agent === 'acp' ? (s.defaults.acpHarness ?? 'gemini') : ''),
    apply: (s) => s,
  },
  {
    key: 'agents.defaultEffort',
    section: 'agents',
    pane: 'agents',
    label: 'Default thinking',
    short: 'how hard new chats think',
    description: 'How hard new chats think before answering. Higher is slower and costs more.',
    kind: 'enum',
    values: THINKING_EFFORTS,
    writable: true,
    read: (s) => s.defaults.effort ?? 'high',
    apply: (s, v) => defs(s, { effort: v as ThinkingEffort }),
  },
  {
    key: 'agents.defaultAutonomy',
    section: 'agents',
    pane: 'agents',
    label: 'Default permissions',
    short: 'whether new chats ask first',
    description: '"full": new chats act without asking. "default": the agent asks before risky tools.',
    kind: 'enum',
    values: ['full', 'default'],
    writable: true,
    read: (s) => s.defaults.autonomy ?? 'full',
    explicit: (s) => s.defaults.autonomy !== undefined,
    apply: (s, v) => defs(s, { autonomy: (v === 'default' ? 'default' : 'full') as Autonomy }),
    risk: (from, to) => (from !== 'full' && to === 'full' ? FULL_AUTONOMY_RISK : null),
  },
  {
    key: 'agents.orchestratorAgent',
    section: 'agents',
    pane: 'agents',
    label: 'Orchestrator agent',
    short: 'agent the Lead uses',
    description:
      'The agent the Lead and other orchestrator chats use. "inherit" follows the default agent, model, and Fast. Choosing one resets the orchestrator model to Auto, as the picker does.',
    kind: 'enum',
    values: ['inherit', ...ORCH_AGENT_VALUES],
    writable: true,
    read: (s) => s.defaults.orchestrator?.agent ?? 'inherit',
    apply: (s, v) => {
      const current = s.defaults.orchestrator?.agent ?? 'inherit';
      if (current === v) return s;
      // "Same as default" in Settings clears the whole override.
      if (v === 'inherit') return defs(s, { orchestrator: undefined });
      const agent = v as AgentKind;
      const was = resolveOrchestratorDefaults(s);
      // The picker starts from the effective values, so effort and permissions carry over.
      return defs(s, {
        orchestrator: {
          ...(s.defaults.orchestrator ?? { effort: was.effort, autonomy: was.autonomy }),
          agent,
          model: modelAfterAgentSwitch(agent),
          // The picker stores Fast off for any agent but Cursor; unset would fall back to the account's Fast.
          fast: agent === 'cursor' ? was.fast : false,
        },
      });
    },
  },
  {
    key: 'agents.orchestratorModel',
    section: 'agents',
    pane: 'agents',
    label: 'Orchestrator model (in effect)',
    short: 'model the Lead uses',
    description: 'The model orchestrator chats use, inherited or chosen. Empty means Auto. Changes with the orchestrator or default agent.',
    kind: 'text',
    writable: false,
    read: (s) => resolveOrchestratorDefaults(s).model ?? '',
    apply: (s) => s,
  },
  {
    key: 'agents.orchestratorFast',
    section: 'agents',
    pane: 'agents',
    label: 'Orchestrator Fast (in effect)',
    short: 'Cursor fast variant for the Lead',
    description: 'Whether orchestrator chats use Cursor’s fast variant, inherited or chosen. Changes with the orchestrator or default agent.',
    kind: 'boolean',
    writable: false,
    read: (s) => resolveOrchestratorDefaults(s).fast,
    apply: (s) => s,
  },
  {
    key: 'agents.orchestratorEffort',
    section: 'agents', pane: 'agents',
    label: 'Orchestrator thinking (in effect)',
    short: 'how hard the Lead thinks',
    description: 'How hard orchestrator chats think, inherited or chosen. Changes with the orchestrator agent (inherit uses the default).',
    kind: 'enum', writable: false,
    values: THINKING_EFFORTS,
    read: (s) => resolveOrchestratorDefaults(s).effort,
    apply: (s) => s,
  },
  {
    key: 'agents.orchestratorAutonomy',
    section: 'agents', pane: 'agents',
    label: 'Orchestrator permissions (in effect)',
    short: 'whether the Lead asks first',
    description: 'Whether orchestrator chats act without asking ("full") or ask before risky tools ("default"), inherited or chosen. Changes with the orchestrator agent.',
    kind: 'enum', writable: false,
    values: ['full', 'default'],
    read: (s) => resolveOrchestratorDefaults(s).autonomy,
    apply: (s) => s,
    risk: (from, to) => (from !== 'full' && to === 'full' ? FULL_AUTONOMY_RISK : null),
  },
  bool(
    'agents.orchestratorsAnswerAsks',
    'agents',
    'agents',
    "Orchestrators answer their workers' questions",
    'orchestrators answer workers for you',
    "An orchestrator may answer its own workers' plain questions for you. Plan approvals and questions marked for you stay yours.",
    (s) => s.defaults.orchestratorsAnswerAsks === true,
    (s, v) => defs(s, { orchestratorsAnswerAsks: v ? true : undefined }),
    whenTurnedOn('Agents decide some questions without you; you see them only afterward in the transcript.'),
  ),
  // Git
  bool(
    'git.autoRenameBranch',
    'git',
    'git',
    'Rename the placeholder branch on first send',
    'agent names new branches',
    'The agent renames a new workspace’s placeholder branch to match the task.',
    (s) => s.advanced.autoRenameBranch !== false,
    (s, v) => adv(s, { autoRenameBranch: v }),
  ),
  {
    key: 'git.branchPrefix',
    section: 'git',
    pane: 'git',
    label: 'Branch prefix',
    short: 'first part of branch names',
    description: 'First segment of renamed branches, such as "matt" in matt/fix-login. Empty means none.',
    kind: 'text',
    writable: true,
    read: (s) => s.advanced.branchPrefix ?? '',
    normalize: (text) => sanitizeGitBranchPrefix(text) ?? '',
    apply: (s, v) => adv(s, { branchPrefix: sanitizeGitBranchPrefix(String(v)) ?? undefined }),
  },
  bool(
    'git.autoArchiveOnMerge',
    'git',
    'git',
    'Archive chats when their PR merges',
    'merged work moves to History',
    'When a workspace’s pull request merges, its chats move to History.',
    (s) => s.advanced.autoArchiveOnMerge === true,
    (s, v) => adv(s, { autoArchiveOnMerge: v }),
  ),
  // Advanced
  {
    key: 'advanced.followUpBehavior',
    section: 'advanced',
    pane: 'advanced',
    label: 'Sending while an agent works',
    short: 'interrupt or wait',
    description: '"steer": a new message interrupts and redirects the turn. "queue": it waits for the turn to end.',
    kind: 'enum',
    values: ['steer', 'queue'],
    writable: true,
    read: (s) => s.advanced.followUpBehavior ?? 'steer',
    apply: (s, v) => adv(s, { followUpBehavior: v === 'queue' ? 'queue' : 'steer' }),
  },
  bool(
    'advanced.showCost',
    'advanced',
    'advanced',
    'Show cost',
    'USD on chips and totals',
    'Show USD on model chips and chat totals.',
    (s) => s.advanced.showCost === true,
    (s, v) => adv(s, { showCost: v }),
  ),
  bool(
    'advanced.crossAgentReview',
    'advanced',
    'advanced',
    'Review on a different agent',
    'reviews use another agent',
    'A review runs on a different agent than the one that wrote the change.',
    (s) => s.advanced.crossAgentReview !== false,
    (s, v) => adv(s, { crossAgentReview: v }),
  ),
  bool(
    'advanced.caffeinateWhileRunning',
    'advanced',
    'advanced',
    'Keep the Mac awake while agents run',
    'no sleep during a turn',
    'Holds macOS sleep off while any agent turn is running.',
    (s) => s.advanced.caffeinateWhileRunning === true,
    (s, v) => adv(s, { caffeinateWhileRunning: v }),
  ),
  {
    key: 'advanced.maxConcurrent',
    section: 'advanced',
    pane: 'advanced',
    label: 'Agents running at once',
    short: 'turns at the same time',
    description: 'How many agent turns may run at the same time. Orchestrator turns do not count, and a message you send starts without waiting.',
    kind: 'number',
    min: 1,
    max: 32,
    writable: true,
    read: (s) => s.advanced.maxConcurrent ?? 5,
    apply: (s, v) => adv(s, { maxConcurrent: Number(v) }),
  },
  {
    key: 'advanced.maxOrchThreads',
    section: 'advanced',
    pane: 'advanced',
    label: 'Max orchestration threads',
    short: 'workspaces per orchestrator',
    description: 'How many workspaces one orchestrator chat may create.',
    kind: 'number',
    min: 1,
    max: 32,
    writable: true,
    read: (s) => s.advanced.maxOrchThreads ?? 5,
    apply: (s, v) => adv(s, { maxOrchThreads: Number(v) }),
  },
  bool(
    'advanced.computerUse',
    'advanced',
    'advanced',
    'Computer use',
    'agents drive apps on this Mac',
    'Agents may screenshot, click, and type in apps they started on this Mac.',
    (s) => s.advanced.computerUse === true,
    (s, v) => adv(s, { computerUse: v }),
    whenTurnedOn('Agents can see and control windows on this Mac (screenshots, clicks, typing).'),
  ),
  bool(
    'advanced.cowboyMode',
    'advanced',
    'advanced',
    'Cowboy mode',
    'chats on the default branch',
    'Allows chats that work straight in the project folder on the default branch, with no worktree.',
    (s) => s.advanced.cowboyMode === true,
    (s, v) => adv(s, { cowboyMode: v }),
    whenTurnedOn('A cowboy chat commits and pushes straight to your default branch, with no pull request.'),
  ),
  bool(
    'advanced.deleteBranchOnPurge',
    'advanced',
    'advanced',
    'Delete the branch on purge',
    'purge deletes the branch',
    'Purging a chat from History also deletes its git branch.',
    (s) => s.advanced.deleteBranchOnPurge === true,
    (s, v) => adv(s, { deleteBranchOnPurge: v }),
    whenTurnedOn('Purging a chat deletes its branch; unpushed commits on it are lost.'),
  ),
  // Cloud
  bool(
    'cloud.workspacesPreview',
    'cloud',
    'cloud',
    'Cloud workspaces (preview)',
    'workspaces on your Fly account',
    'Shows Settings → Cloud and lets you run workspaces on a cloud host in your own Fly account (docs/cloud-preview.md).',
    (s) => s.advanced.cloudWorkspacesPreview === true,
    (s, v) => adv(s, { cloudWorkspacesPreview: v }),
    whenTurnedOn(
      'Preview: agents can run on machines in your Fly account that hold copies of the keys you send there, and those machines cost money.',
    ),
  ),
  // AI assistants (Settings → Remote → Assistants). Public address is on only with Assistants on (mcp-http-settings.ts).
  bool(
    'assistants.localConnector',
    'assistants',
    'remote',
    'Assistants (MCP over HTTP)',
    'an approved assistant drives Sideboard',
    'Lets an AI assistant you approve drive Sideboard: list and read chats, start workspaces, send messages. Only this Mac can reach it unless Public address is on.',
    (s) => s.integrations.mcpHttpEnabled === true,
    (s, v) => integ(s, { mcpHttpEnabled: v }),
    whenTurnedOn('An assistant you approve on this Mac can start agents and send them messages as you.'),
  ),
  bool(
    'assistants.publicAddress',
    'assistants',
    'remote',
    'Public address',
    'the stored switch',
    'The stored Public address switch. It gives Assistants an internet address for claude.ai, ChatGPT, and other cloud assistants, but only while Assistants is on (see the row below). Turning it on turns Assistants on.',
    (s) => s.integrations.mcpEdgeEnabled === true,
    (s, v) => integ(s, v ? { mcpHttpEnabled: true, mcpEdgeEnabled: true } : { mcpEdgeEnabled: false }),
    whenTurnedOn(PUBLIC_ADDRESS_RISK),
  ),
  {
    key: 'assistants.publicAddressLive',
    section: 'assistants',
    pane: 'remote',
    label: 'Public address (in effect)',
    short: 'reachable from the internet now',
    description: 'Whether the Public address is open: its switch and Assistants are both on. Changes with either switch.',
    kind: 'boolean',
    writable: false,
    read: (s) => s.integrations.mcpHttpEnabled === true && s.integrations.mcpEdgeEnabled === true,
    apply: (s) => s,
    risk: whenTurnedOn(PUBLIC_ADDRESS_RISK),
  },
];

