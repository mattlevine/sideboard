/**
 * Setup guides the Lead follows with the person (docs/system/safety.md
 * "Settings the Lead changes"). Declarative: each step says what to do
 * (a person-confirmed setting change, something the person does on a pane, or
 * a terminal command run only with their consent), where (a deep link), and a
 * machine check, so the Lead verifies a step instead of assuming it.
 *
 * Guides do not restate product docs. The cloud guide's steps come from
 * docs/cloud-preview.md, which stays the source.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentKind, AgentStatus } from '../types/thread.js';
import { loadAppSettings, type AppSettings } from '../store/app-settings.js';
import { appDataDir } from '../store/paths.js';
import { writePrivateFile } from '../store/private-file.js';
import { settingsPaneLink } from './registry.js';
import { cloudStackView } from '../cloud/mac-stack-view.js';
import { readMacCloudState } from '../cloud/mac-state.js';
import { fileConnectorStateStore } from '../mcp/http/connector-store.js';

export const CLOUD_PREVIEW_DOC = 'docs/cloud-preview.md';

export type StepStatus = 'done' | 'todo' | 'unavailable';
export type StepCheck = { status: StepStatus; detail: string };

export type GuideAction =
  /** Propose with set_setting; the person's answer on the card applies it. */
  | { kind: 'setting'; changes: Array<{ key: string; value: string | number | boolean }> }
  /** The person does it on a pane or page (secrets, sign-ins, approvals). */
  | { kind: 'person'; link: string }
  /** A command that uses the person's own logins: they run it, or the Lead runs it in a terminal after asking. */
  | { kind: 'terminal'; command: string; consent: string };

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

export type CloudSnapshot = {
  deployed: boolean;
  approved: boolean;
  secretsInCloud: number;
  workspaces: number;
};

/** What checks read. Injected so tests need no Fly stack, desktop, or network. */
export type GuideContext = {
  settings: () => AppSettings;
  cloud: () => CloudSnapshot | null;
  connector: () => ConnectorStatusSnapshot | null;
  /** Client names of approved assistant sign-ins (never tokens). */
  connectorGrants: () => string[];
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

// --- Guides ---------------------------------------------------------------

const CLOUD_GUIDE: SetupGuide = {
  id: 'cloud-preview',
  title: 'Cloud workspaces (preview)',
  summary: `Run workspaces on a cloud host in the person's own Fly account. Follow ${CLOUD_PREVIEW_DOC} for the details of each step; this guide adds the checks.`,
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
      id: 'deploy',
      title: 'Deploy the cloud host',
      how: `sideboard cloud init (on a Sprites stack, --sprites-org <slug>), then sideboard cloud deploy. These use the person's Fly login. They run it, or you run it in a terminal after they say yes. See ${CLOUD_PREVIEW_DOC}.`,
      action: {
        kind: 'terminal',
        command: 'sideboard cloud init && sideboard cloud deploy',
        consent: "Uses the person's Fly login and creates billable machines in their Fly organization.",
      },
      check: (ctx) => {
        const cloud = ctx.cloud();
        return cloud?.deployed ? done('A cloud host is deployed.') : todo('No cloud host deployed from this Mac yet.');
      },
    },
    {
      id: 'approve',
      title: 'Approve the cloud host on this Mac',
      how: 'The person checks the pairing code and approves it in Settings → Cloud (or the Needs you card).',
      action: { kind: 'person', link: settingsPaneLink('cloud') },
      check: (ctx) =>
        ctx.cloud()?.approved ? done('This Mac approved the cloud host.') : todo('Waiting for the person to approve the host on this Mac.'),
    },
    {
      id: 'key',
      title: 'Add a spend-capped API key',
      how: 'The person creates a key with a spend limit at their model vendor and adds it in Settings → Cloud. Never ask for the key in chat.',
      action: { kind: 'person', link: settingsPaneLink('cloud') },
      check: (ctx) => {
        const n = ctx.cloud()?.secretsInCloud ?? 0;
        return n > 0 ? done(`${n} secret${n === 1 ? '' : 's'} in the cloud (values not shown).`) : todo('No key in the cloud yet.');
      },
    },
    {
      id: 'workspace',
      title: 'Create a cloud workspace',
      how: 'create_workspace with host "cloud", or the person picks Cloud in New workspace.',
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
        const names = ctx.connectorGrants();
        return names.length
          ? done(`Approved: ${[...new Set(names)].join(', ')}.`)
          : todo('No assistant approved yet.');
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

const AGENTS_GUIDE: SetupGuide = {
  id: 'agents',
  title: 'Agents and defaults',
  summary: 'Pick the agent new chats use, make sure it is installed and signed in, and choose how much it may do without asking.',
  steps: [
    {
      id: 'default-agent',
      title: 'Pick the default agent',
      how: 'Ask which agent the person prefers (ask_user), then propose agents.defaultAgent with set_setting.',
      action: { kind: 'setting', changes: [{ key: 'agents.defaultAgent', value: 'claude' }] },
      check: (ctx) => {
        const agent = ctx.settings().defaults.agent;
        return agent ? done(`Default agent: ${agent}.`) : todo('No default chosen; new chats use Claude.');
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
        if (!status.installed) return todo(`${kind} is not installed.`);
        if (!status.authenticated) return todo(`${kind} is not signed in.`);
        return done(`${kind} is installed and signed in.`);
      },
    },
    {
      id: 'permissions',
      title: 'Choose default permissions',
      how: 'Explain "full" (acts without asking) and "default" (asks before risky tools), then propose agents.defaultAutonomy.',
      action: { kind: 'setting', changes: [{ key: 'agents.defaultAutonomy', value: 'default' }] },
      check: (ctx) => {
        const autonomy = ctx.settings().defaults.autonomy;
        return autonomy ? done(`Default permissions: ${autonomy}.`) : todo('Not chosen; new chats use full autonomy.');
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
        return cloudSnapshotSync();
      } catch {
        return null;
      }
    },
    connector: () => readConnectorStatusSnapshot(),
    connectorGrants: () => connectorGrantNames(),
    agent: async (kind) => {
      const { requireAgent } = await import('../detect/detect.js');
      try {
        return await requireAgent(kind);
      } catch (err) {
        return { installed: false, authenticated: false, reason: err instanceof Error ? err.message : String(err) };
      }
    },
    reachable: probe,
  };
}


function cloudSnapshotSync(): CloudSnapshot | null {
  const view = cloudStackView();
  if (!view) return null;
  const rows = readMacCloudState().client.rows ?? {};
  return {
    deployed: Boolean(view.code || view.image),
    approved: view.approved,
    secretsInCloud: view.secretsInCloud,
    workspaces: Object.values(rows).filter((r) => r.lifecycle === 'live').length,
  };
}

function connectorGrantNames(): string[] {
  try {
    return (fileConnectorStateStore().load()?.grants ?? []).map((g) => g.clientName);
  } catch {
    return [];
  }
}
