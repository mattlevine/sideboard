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
import { fileConnectorStateStore } from '../mcp/http/connector-store.js';
import { loadAppSettings } from '../store/app-settings.js';
import { appDataDir } from '../store/paths.js';
import { writePrivateFile } from '../store/private-file.js';
import { CLOUD_GUIDE, cloudSnapshot } from './guide-cloud.js';
import {
  done,
  todo,
  type ConnectorStatusSnapshot,
  type GuideAction,
  type GuideContext,
  type SetupGuide,
  type StepCheck,
  type StepStatus,
} from './guide-types.js';
import { settingsPaneLink } from './registry.js';

export * from './guide-types.js';
export { CLOUD_GUIDE, cloudSnapshot, localModelKeyHint } from './guide-cloud.js';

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
