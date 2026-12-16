/**
 * Setup guides the Lead follows with the person (docs/system/safety.md
 * "Settings the Lead changes"). Declarative: each step says what to do (a
 * person-confirmed setting change, or something the person does: a pane, an
 * approval, a command in their own terminal) and where (a deep link), with a
 * machine check, so the Lead verifies a step instead of assuming it.
 *
 * Guides do not restate product docs. The cloud guide follows
 * docs/cloud-preview.md and the commands in packages/cli/src/cloud-command.ts:
 * `deploy` is human-only there, so the person runs it, never the Lead.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { recordedConnectors } from '../cloud/cli/sprites-connectors.js';
import { cloudStackView } from '../cloud/mac-stack-view.js';
import { macCloudDir, readMacCloudState } from '../cloud/mac-state.js';
import { readStackConfig } from '../cloud/stack-config.js';
import { fileConnectorStateStore } from '../mcp/http/connector-store.js';
import { loadAppSettings, type AppSettings } from '../store/app-settings.js';
import { appDataDir } from '../store/paths.js';
import { writePrivateFile } from '../store/private-file.js';
import type { AgentKind, AgentStatus } from '../types/thread.js';
import { settingsPaneLink } from './registry.js';

export const CLOUD_PREVIEW_DOC = 'docs/cloud-preview.md';

export type StepStatus = 'done' | 'todo' | 'unavailable';
export type StepCheck = { status: StepStatus; detail: string };

export type GuideAction =
  /** Propose with set_setting; the person's answer on the card applies it. */
  | { kind: 'setting'; changes: Array<{ key: string; value: string | number | boolean }> }
  /** The person does it: on a pane or approval sheet (secrets, sign-ins, approvals), or in their own terminal. */
  | { kind: 'person'; link: string; command?: string };

export type GuideStep = {
  id: string;
  title: string;
  how: string;
  action: GuideAction;
  optional?: boolean;
  check: (ctx: GuideContext) => StepCheck | Promise<StepCheck>;
};

export type SetupGuide = {
  id: string;
  title: string;
  summary: string;
  /** The product doc the steps come from, when there is one. */
  source?: string;
  steps: GuideStep[];
};

/** Non-secret connector state the desktop writes on every change (connector-host.ts). */
export type ConnectorStatusSnapshot = {
  at: string;
  state: 'off' | 'starting' | 'listening' | 'error';
  mcpUrl: string | null;
  edge: { state: string; url: string | null };
};

/** A model key the cloud can use: never its value, only where it is and that it is usable. */
export type CloudModelCredential = { key: string; where: 'connector' | 'vault' };

export type CloudSnapshot = {
  configured: boolean;
  deployed: boolean;
  approved: boolean;
  locked: boolean;
  /** Eligible, active, cloud-only model keys (Anthropic / OpenAI). */
  modelKeys: CloudModelCredential[];
  workspaces: number;
};

/** What checks read. Injected so tests need no Fly stack, desktop, or network. */
export type GuideContext = {
  settings: () => AppSettings;
  cloud: () => CloudSnapshot | null;
  connector: () => ConnectorStatusSnapshot | null;
  /** Approved assistant sign-ins: client name and the resource (address) each grant is for. Never tokens. */
  connectorGrants: () => Array<{ clientName: string; resource: string }>;
  agent: (kind: AgentKind) => Promise<Pick<AgentStatus, 'installed' | 'authenticated' | 'reason'>>;
  /** True when the URL answers HTTP at all (any status). */
  reachable: (url: string) => Promise<boolean>;
};

const done = (detail: string): StepCheck => ({ status: 'done', detail });
const todo = (detail: string): StepCheck => ({ status: 'todo', detail });

// --- Connector status snapshot (desktop → file → MCP process) -------------

export function connectorStatusSnapshotPath(): string {
  return join(appDataDir(), 'connector-status.json');
}

export function writeConnectorStatusSnapshot(status: {
  state: ConnectorStatusSnapshot['state'];
  mcpUrl: string | null;
  edge: { state: string; url: string | null };
}): void {
  const snapshot: ConnectorStatusSnapshot = {
    at: new Date().toISOString(),
    state: status.state,
    mcpUrl: status.mcpUrl,
    edge: { state: status.edge.state, url: status.edge.url },
  };
  try {
    writePrivateFile(connectorStatusSnapshotPath(), `${JSON.stringify(snapshot)}\n`);
  } catch {
    /* best-effort: the guide check then reports not reachable */
  }
}

function readConnectorStatusSnapshot(): ConnectorStatusSnapshot | null {
  const path = connectorStatusSnapshotPath();
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as ConnectorStatusSnapshot;
  } catch {
    return null;
  }
}

/** The same resource, ignoring a trailing slash and case in the scheme and host. */
export function sameResource(a: string, b: string): boolean {
  const norm = (u: string) => {
    try {
      const url = new URL(u.trim());
      return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`.toLowerCase();
    } catch {
      return u.trim().replace(/\/+$/, '').toLowerCase();
    }
  };
  return norm(a) === norm(b);
}

const MODEL_KEY_NAMES = new Set(['ANTHROPIC_API_KEY', 'OPENAI_API_KEY']);

/**
 * Where the person is on the key step when nothing usable is in the cloud yet:
 * key names and scope only, never a value.
 */
export function localModelKeyHint(settings: AppSettings): string {
  const names = Object.keys(settings.environment);
  const owners = settings.environmentOwners ?? {};
  const accountScope = names.filter((n) => MODEL_KEY_NAMES.has(n) && !owners[n]);
  if (accountScope.length) {
    return `${accountScope.join(', ')} is in Settings → Environment for all projects but not in the cloud yet: check it on the approval sheet (Needs you → Approve your cloud host), or run sideboard cloud deploy --workspaces again to approve a new key.`;
  }
  const scoped = names.filter((n) => [...MODEL_KEY_NAMES].some((k) => n.endsWith(`_${k}`)) || (MODEL_KEY_NAMES.has(n) && owners[n]));
  if (scoped.length) {
    return `Only a project-scoped key (${scoped.join(', ')}) is set. The cloud needs one named exactly ANTHROPIC_API_KEY, for all projects, in Settings → Environment.`;
  }
  return 'No cloud key yet: add a separate, spend-capped ANTHROPIC_API_KEY for all projects in Settings → Environment.';
}

// --- Guides ---------------------------------------------------------------

const CLOUD_GUIDE: SetupGuide = {
  id: 'cloud-preview',
  title: 'Cloud workspaces (preview)',
  summary: `Run workspaces on a cloud host in the person's own Fly account. ${CLOUD_PREVIEW_DOC} has the details of each step (Fly login, Sprites, the workspace bundle, cost); this guide adds the checks.`,
  source: CLOUD_PREVIEW_DOC,
  steps: [
    {
      id: 'switch',
      title: 'Turn on Cloud workspaces (preview)',
      how: 'Propose the switch with set_setting. The card names the risk; the person answers it.',
      action: { kind: 'setting', changes: [{ key: 'cloud.workspacesPreview', value: true }] },
      check: (ctx) =>
        ctx.settings().advanced.cloudWorkspacesPreview === true
          ? done('The preview switch is on.')
          : todo('The preview switch is off.'),
    },
    {
      id: 'init',
      title: 'Write the stack file',
      how: `The person runs, in their terminal: sideboard cloud init --name <name> --org <fly-org>. It writes ~/.sideboard/cloud/stack.toml and prints the plan and estimate. A Sprites stack also needs its Sprites org in [sprites] org of that file (${CLOUD_PREVIEW_DOC} says how). Before it: Fly login and the workspace bundle.`,
      action: { kind: 'person', link: settingsPaneLink('cloud'), command: 'sideboard cloud init --name <name> --org <fly-org>' },
      check: (ctx) => (ctx.cloud()?.configured ? done('The stack file is written.') : todo('No stack file on this Mac yet.')),
    },
    {
      id: 'deploy',
      title: 'Deploy the cloud host',
      how: 'The person runs, in their own terminal (deploy is human-only; agents cannot run it): sideboard cloud deploy --workspaces. It prints a code and waits for the approval on this Mac.',
      action: { kind: 'person', link: settingsPaneLink('cloud'), command: 'sideboard cloud deploy --workspaces' },
      check: (ctx) => (ctx.cloud()?.deployed ? done('A cloud host is deployed.') : todo('No cloud host deployed from this Mac yet.')),
    },
    {
      id: 'approve',
      title: 'Approve the cloud host on this Mac',
      how: 'The person checks that the code matches and approves it on Needs you ("Approve your cloud host"). The approval sheet is also where the cloud key is chosen (next step).',
      action: { kind: 'person', link: settingsPaneLink('cloud') },
      check: (ctx) =>
        ctx.cloud()?.approved ? done('This Mac approved the cloud host.') : todo('Waiting for the person to approve the host on this Mac.'),
    },
    {
      id: 'key',
      title: 'A spend-capped, cloud-only model key',
      how: 'The person makes a separate, spend-capped Anthropic key, adds it in Settings → Environment for all projects, named exactly ANTHROPIC_API_KEY (a project-scoped key keeps its prefix and the cloud never finds it), and checks it on the approval sheet (Needs you → Approve your cloud host): on a Sprites stack it becomes a Sprites Connector; otherwise they mark it Cloud-only key. Never ask for the key in chat.',
      action: { kind: 'person', link: settingsPaneLink('environment') },
      check: (ctx) => {
        const cloud = ctx.cloud();
        if (cloud?.locked) return todo('The cloud was locked; no key is usable until a new deploy.');
        const keys = cloud?.modelKeys ?? [];
        if (!keys.length) return todo(localModelKeyHint(ctx.settings()));
        return done(
          keys.map((k) => `${k.key} (${k.where === 'connector' ? 'Sprites Connector' : 'cloud-only, in the host vault'})`).join(', ') +
            '. Values not shown.',
        );
      },
    },
    {
      id: 'workspace',
      title: 'Create a cloud workspace',
      how: 'create_workspace with host "cloud", or the person picks New workspace → ⋯ → Where: Cloud. A pushed branch or pull request; Claude or Codex.',
      action: { kind: 'person', link: settingsPaneLink('cloud') },
      check: (ctx) => {
        const n = ctx.cloud()?.workspaces ?? 0;
        return n > 0 ? done(`${n} cloud workspace${n === 1 ? '' : 's'}.`) : todo('No cloud workspace yet.');
      },
    },
  ],
};

const ASSISTANT_GUIDE: SetupGuide = {
  id: 'ai-assistant',
  title: 'AI assistant connector (claude.ai, ChatGPT)',
  summary: 'Let a cloud AI assistant drive Sideboard on this Mac through its Public address.',
  steps: [
    {
      id: 'assistants',
      title: 'Turn on Assistants',
      how: 'Propose assistants.localConnector with set_setting. The card names the risk.',
      action: { kind: 'setting', changes: [{ key: 'assistants.localConnector', value: true }] },
      check: (ctx) =>
        ctx.settings().integrations.mcpHttpEnabled === true ? done('Assistants is on.') : todo('Assistants is off.'),
    },
    {
      id: 'public-address',
      title: 'Turn on Public address',
      how: 'Propose assistants.publicAddress with set_setting. The card names the risk.',
      action: { kind: 'setting', changes: [{ key: 'assistants.publicAddress', value: true }] },
      check: (ctx) => {
        const i = ctx.settings().integrations;
        return i.mcpHttpEnabled === true && i.mcpEdgeEnabled === true
          ? done('Public address is on.')
          : todo('Public address is off.');
      },
    },
    {
      id: 'reachable',
      title: 'Check that the address answers',
      how: 'Sideboard probes the public address. If it does not answer, the person keeps the Mac awake and opens Settings → Remote to see the error.',
      action: { kind: 'person', link: settingsPaneLink('remote') },
      check: async (ctx) => {
        const status = ctx.connector();
        if (!status || status.state !== 'listening') return todo('The Assistants server is not listening on this Mac (is the desktop app open?).');
        const url = status.edge.url;
        if (!url || status.edge.state !== 'connected') return todo(`Public address is ${status.edge.state}.`);
        return (await ctx.reachable(url)) ? done(`Reachable at ${url}`) : todo(`${url} did not answer.`);
      },
    },
    {
      id: 'claude-ai',
      title: 'Add it in claude.ai and approve the sign-in',
      how: 'In claude.ai: Settings → Connectors → Add custom connector, paste the Public address, Connect. Then the person compares the code and approves it on this Mac (Needs you). ChatGPT and others work the same way.',
      action: { kind: 'person', link: settingsPaneLink('remote') },
      check: (ctx) => {
        const url = ctx.connector()?.edge.url;
        if (!url) return todo('No Public address yet, so no sign-in can be for it.');
        const names = ctx.connectorGrants().filter((g) => sameResource(g.resource, url)).map((g) => g.clientName);
        return names.length
          ? done(`Approved for ${url}: ${[...new Set(names)].join(', ')}.`)
          : todo(`No assistant approved for ${url} yet.`);
      },
    },
    {
      id: 'cloud-host',
      title: 'Assistants on the cloud host (Mac off)',
      how: 'With the cloud preview set up, Settings → Cloud gives the cloud host its own assistant address, so an assistant works while this Mac sleeps.',
      action: { kind: 'person', link: settingsPaneLink('cloud') },
      optional: true,
      check: (ctx) =>
        ctx.cloud()?.approved
          ? { status: 'unavailable', detail: 'Not in this build yet (cloud slice S3b). Use the Mac’s Public address for now.' }
          : todo('Needs the cloud preview set up first (guide cloud-preview).'),
    },
  ],
};

/**
 * Agents and defaults. A step that needs a choice is done once the choice is
 * stored; choosing what is already the default still stores it (the registry's
 * `explicit`), so set_setting can always finish the step.
 */
const AGENTS_GUIDE: SetupGuide = {
  id: 'agents',
  title: 'Agents and defaults',
  summary: 'Pick the agent new chats use, make sure it is installed and signed in, and choose how much it may do without asking.',
  steps: [
    {
      id: 'default-agent',
      title: 'Pick the default agent',
      how: 'Ask which agent the person prefers (ask_user), then propose agents.defaultAgent with set_setting, even when it is the current default (the card then reads "claude (default) → claude").',
      action: { kind: 'setting', changes: [{ key: 'agents.defaultAgent', value: 'claude' }] },
      check: (ctx) => {
        const agent = ctx.settings().defaults.agent;
        return agent ? done(`Default agent: ${agent}.`) : todo('Not chosen yet; new chats use Claude by default.');
      },
    },
    {
      id: 'agent-ready',
      title: 'The default agent is installed and signed in',
      how: 'Settings → Agents has Install and Sign in for each agent. The person signs in there; never take a key in chat.',
      action: { kind: 'person', link: settingsPaneLink('agents') },
      check: async (ctx) => {
        const kind = ctx.settings().defaults.agent ?? 'claude';
        const status = await ctx.agent(kind);
        if (!status.installed) return todo(`${kind} is not installed. Settings → Agents → ${kind} → Install.`);
        if (!status.authenticated) return todo(`${kind} is installed but signed out. Settings → Agents → ${kind} → Sign in.`);
        return done(`${kind} is installed and signed in.`);
      },
    },
    {
      id: 'permissions',
      title: 'Choose default permissions',
      how: 'Explain "full" (acts without asking) and "default" (asks before risky tools), then propose agents.defaultAutonomy, even when it is the current default.',
      action: { kind: 'setting', changes: [{ key: 'agents.defaultAutonomy', value: 'default' }] },
      check: (ctx) => {
        const autonomy = ctx.settings().defaults.autonomy;
        return autonomy ? done(`Default permissions: ${autonomy}.`) : todo('Not chosen yet; new chats use full autonomy by default.');
      },
    },
    {
      id: 'context',
      title: 'Account context',
      how: 'Who the person is and where their tickets and reviews live. Propose the text with ask_user, then update_viewer_context.',
      action: { kind: 'person', link: settingsPaneLink('agents') },
      optional: true,
      check: (ctx) =>
        ctx.settings().defaults.notes?.trim() ? done('Account context is set.') : todo('No account context yet.'),
    },
  ],
};

export const SETUP_GUIDES: readonly SetupGuide[] = [CLOUD_GUIDE, ASSISTANT_GUIDE, AGENTS_GUIDE];

export function findSetupGuide(id: string): SetupGuide | undefined {
  return SETUP_GUIDES.find((g) => g.id === id.trim());
}

export type CheckedStep = {
  id: string;
  title: string;
  how: string;
  action: GuideAction;
  optional: boolean;
  status: StepStatus;
  detail: string;
};

export type CheckedGuide = {
  id: string;
  title: string;
  summary: string;
  source?: string;
  steps: CheckedStep[];
  /** The first required step not done; null when every required step is done. */
  next: string | null;
  done: number;
  total: number;
};

/** Run every check in order. A check that throws reports todo with its message. */
export async function checkSetupGuide(guide: SetupGuide, ctx: GuideContext = defaultGuideContext()): Promise<CheckedGuide> {
  const steps: CheckedStep[] = [];
  for (const step of guide.steps) {
    let result: StepCheck;
    try {
      result = await step.check(ctx);
    } catch (err) {
      result = todo(`Check failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    steps.push({
      id: step.id,
      title: step.title,
      how: step.how,
      action: step.action,
      optional: step.optional === true,
      status: result.status,
      detail: result.detail,
    });
  }
  const required = steps.filter((s) => !s.optional);
  return {
    id: guide.id,
    title: guide.title,
    summary: guide.summary,
    ...(guide.source ? { source: guide.source } : {}),
    steps,
    next: required.find((s) => s.status === 'todo')?.id ?? null,
    done: required.filter((s) => s.status === 'done').length,
    total: required.length,
  };
}

async function probe(url: string): Promise<boolean> {
  if (!/^https?:\/\//i.test(url)) return false;
  try {
    await fetch(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(5_000) });
    return true;
  } catch {
    return false;
  }
}

export function defaultGuideContext(): GuideContext {
  return {
    settings: () => loadAppSettings(),
    cloud: () => {
      try {
        return cloudSnapshot();
      } catch {
        return null;
      }
    },
    connector: () => readConnectorStatusSnapshot(),
    connectorGrants: () => {
      try {
        return (fileConnectorStateStore().load()?.grants ?? []).map((g) => ({ clientName: g.clientName, resource: g.resource }));
      } catch {
        return [];
      }
    },
    // A timeout throws, and the step reports "Check failed": it says nothing about install or sign-in.
    agent: async (kind) => (await import('../detect/detect.js')).detectAgent(kind),
    reachable: probe,
  };
}

type LogLike = { kind: string; target?: { secret?: string; version?: number } };

/**
 * The Mac's view of the cloud (~/.sideboard/cloud): never a value. A model key
 * counts only when it is usable by a workspace now: on Sprites, a recorded
 * Connector (cloud-only by design; a revoke deletes the record); otherwise a
 * pushed model key the person marked Cloud-only whose version was not revoked.
 * Lock voids both.
 */
export function cloudSnapshot(dir: string = macCloudDir()): CloudSnapshot | null {
  const config = readStackConfig(dir);
  if (!config) return null;
  const view = cloudStackView(dir);
  const state = readMacCloudState(dir);
  const log = (state.client.log ?? []) as unknown as LogLike[];
  const locked =
    log.some((e) => e.kind === 'lock') || Boolean((state.stack?.sprites as { lockedAt?: number } | undefined)?.lockedAt);
  const modelKeys: CloudModelCredential[] = [];
  if (!locked) {
    if (config.workspaces.provider === 'sprites') {
      for (const list of Object.values(recordedConnectors(dir))) {
        for (const c of list) if (MODEL_KEY_NAMES.has(c.key)) modelKeys.push({ key: c.key, where: 'connector' });
      }
    } else {
      const pushed = (state.stack?.pushed ?? {}) as Record<string, { version: number; cloudOnly?: boolean }>;
      const revoked = new Set(
        log.filter((e) => e.kind === 'revoke-secret' && e.target?.secret).map((e) => `${e.target!.secret}@${e.target!.version}`),
      );
      for (const [id, p] of Object.entries(pushed)) {
        const key = id.startsWith('env:') ? id.slice(id.lastIndexOf(':') + 1) : '';
        if (MODEL_KEY_NAMES.has(key) && p.cloudOnly === true && !revoked.has(`${id}@${p.version}`)) {
          modelKeys.push({ key, where: 'vault' });
        }
      }
    }
  }
  const rows = state.client.rows ?? {};
  return {
    configured: true,
    deployed: Boolean(view?.code || view?.image),
    approved: Boolean(view?.approved),
    locked,
    modelKeys: dedupeKeys(modelKeys),
    workspaces: Object.values(rows).filter((r) => r.lifecycle === 'live').length,
  };
}

function dedupeKeys(keys: CloudModelCredential[]): CloudModelCredential[] {
  const seen = new Set<string>();
  return keys.filter((k) => (seen.has(`${k.key}:${k.where}`) ? false : (seen.add(`${k.key}:${k.where}`), true)));
}

