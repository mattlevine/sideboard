import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { isInjectedOrchMcpName, listUserClaudeMcpServerEntries } from '../agents/orch-mcp-isolation.js';
import {
  htmlFromResourceContent,
  mcpUiContentSecurityPolicy,
  parseMcpServerLaunch,
  type McpServerLaunch,
  type McpUiView,
} from './meta.js';
import { claudeAiConnectorEntries, listClaudeAiConnectors } from './claude-connectors.js';
import { agentMcpServerEntries } from './agent-servers.js';
import { registeredMcpServerNames } from '../store/mcp-servers.js';
import { matchAgentMcpTool, pickMatchedTool, type AgentMcpToolMatch, type McpAppAgent } from './app-agents.js';
import { listenMcpUiProxy, type McpUiProxyListen } from './proxy-http.js';
import { openMcpUiSession, type McpUiSession, type McpUiToolInfo } from './session.js';
import { toolVisibleTo } from './visibility.js';

const TOOL_TTL_MS = 5 * 60 * 1000;

function sessionKey(server: string, launch: McpServerLaunch): string {
  return `${server}\n${JSON.stringify(launch)}`;
}
/**
 * A server that failed to open (OAuth-only HTTP, missing env, crashed stdio)
 * is not retried for this long, so remounting a transcript full of its tool
 * rows does not reconnect on every lookup.
 */
export const FAILED_OPEN_TTL_MS = 30 * 1000;

/**
 * MCP Apps host. Claude talks to a loopback proxy (`proxyEntries`) that
 * shares this process's upstream session and hides app-only tools. The
 * iframe uses the same session for `tools/call` / `resources/read`.
 * Codex, Cursor, OpenCode, and ACP chats resolve servers from that agent's
 * own config (`agentMcpServerEntries`) and are not proxied: the card opens
 * its own session, and app-only tools stay visible to that agent.
 */
export class McpUiHost {
  private sessions = new Map<string, Promise<McpUiSession>>();
  private toolLists = new Map<string, { at: number; key: string; tools: McpUiToolInfo[] }>();
  private proxy: Promise<McpUiProxyListen> | undefined;
  private proxyDirs = new Map<string, string[] | undefined>();
  private failedOpens = new Map<string, { at: number }>();
  /** Last tool list any caller (card lookup, Claude's proxy `tools/list`) saw, by `sessionKey`. */
  private seenTools = new Map<string, McpUiToolInfo[]>();
  /** Which session each agent's server name resolved to, per project dirs (`bindingKey`). */
  private bindings = new Map<string, Map<string, string>>();

  constructor(
    private readonly opts: {
      entries: (projectDirs?: string[], agent?: McpAppAgent) => Record<string, Record<string, unknown>>;
      /** claude.ai connectors (`mcp__claude_ai_<name>__*`). Not in `~/.claude.json`; listed from the Claude account. */
      connectorEntries?: () => Promise<Record<string, Record<string, unknown>>>;
      openSession?: (launch: McpServerLaunch) => Promise<McpUiSession>;
      now?: () => number;
    },
  ) {}

  async viewForClaudeTool(toolName: string, projectDirs?: string[]): Promise<McpUiView | null> {
    return this.viewForTool('claude', toolName, projectDirs);
  }

  /** The card for a tool part as `agent` named it in the transcript. */
  async viewForTool(
    agent: McpAppAgent,
    toolName: string,
    projectDirs?: string[],
  ): Promise<McpUiView | null> {
    const entries = await this.userEntries(projectDirs, agent);
    const match = matchAgentMcpTool(agent, toolName, Object.keys(entries));
    if (!match) return null;
    const launch = parseMcpServerLaunch(entries[match.server] ?? {});
    if (!launch) return null;
    this.bind(agent, projectDirs, match.server, launch);
    if (this.recentlyFailed(match.server, launch)) return null;
    try {
      const session = await this.sessionFor(match.server, launch);
      const tools = await this.toolsFor(match.server, launch, session);
      const tool = pickMatchedTool(match, tools);
      if (!tool?.resourceUri) return null;
      const resource = await session.readResource(tool.resourceUri);
      if (!resource) return null;
      const html = htmlFromResourceContent(resource);
      if (!html) return null;
      const csp = resource.csp ?? tool.csp;
      return {
        server: match.server,
        tool: tool.name,
        uri: html.uri,
        mimeType: html.mimeType,
        html: html.html,
        csp: mcpUiContentSecurityPolicy(csp),
      };
    } catch (err) {
      console.error(
        `[mcp-ui] ${match.server}/${match.tool}:`,
        err instanceof Error ? err.message : err,
      );
      return null;
    }
  }

  /**
   * Point Claude at loopback HTTP so it shares this host's upstream session
   * and never sees `visibility: ["app"]` tools.
   */
  async proxyEntries(
    entries: Record<string, Record<string, unknown>>,
    projectDirs?: string[],
  ): Promise<Record<string, Record<string, unknown>>> {
    const names = Object.keys(entries).filter((name) => name.trim());
    if (names.length === 0) return {};
    const dirsKey = dirsKeyFor(projectDirs);
    this.proxyDirs.set(dirsKey, projectDirs);
    try {
      const listen = await this.ensureProxy();
      const out: Record<string, Record<string, unknown>> = {};
      for (const name of names) {
        out[name] = {
          type: 'http',
          url: listen.urlFor(name, dirsKey),
          headers: listen.headers,
        };
      }
      return out;
    } catch (err) {
      console.error('[mcp-ui] proxy:', err instanceof Error ? err.message : err);
      return { ...entries };
    }
  }

  async callTool(
    server: string,
    tool: string,
    args: Record<string, unknown>,
    projectDirs?: string[],
    agent: McpAppAgent = 'claude',
  ): Promise<unknown> {
    const entry = (await this.userEntries(projectDirs, agent))[server];
    if (!entry) throw new Error(`MCP server ${server} is not available`);
    const launch = parseMcpServerLaunch(entry);
    if (!launch) throw new Error(`MCP server ${server} is not available`);
    this.bind(agent, projectDirs, server, launch);
    const session = await this.sessionFor(server, launch);
    const tools = await this.toolsFor(server, launch, session);
    const info = tools.find((item) => item.name === tool);
    if (!info || !toolVisibleTo(info.visibility, 'app')) {
      throw new Error(`Tool ${tool} is not available to the app`);
    }
    return session.callTool(tool, args);
  }

  async readResource(
    server: string,
    uri: string,
    projectDirs?: string[],
    agent: McpAppAgent = 'claude',
  ): Promise<unknown> {
    const session = await this.sessionForName(server, projectDirs, agent);
    if (!session) throw new Error(`MCP server ${server} is not available`);
    const resource = await session.readResource(uri);
    if (!resource) throw new Error(`Resource ${uri} was empty`);
    return {
      contents: [
        {
          uri: resource.uri,
          ...(resource.mimeType ? { mimeType: resource.mimeType } : {}),
          ...(resource.text != null ? { text: resource.text } : {}),
          ...(resource.blob != null ? { blob: resource.blob } : {}),
        },
      ],
    };
  }

  /**
   * True only when a tool list already seen for the server this agent's
   * `toolName` resolves to (in these project dirs) has the tool without a
   * `ui://` card. Unknown servers and tools stay false, so the caller still
   * asks. No I/O: the phone transcript builds on this. Only as fresh as the
   * last `tools/list` of that server (a card lookup, or Claude's proxy at turn
   * start): a card added to a listed tool shows after the next listing.
   */
  knownWithoutCard(agent: McpAppAgent, toolName: string, projectDirs?: string[]): boolean {
    const tools = this.seenToolsFor(agent, toolName, projectDirs);
    if (!tools) return false;
    const tool = pickMatchedTool(tools.match, tools.list);
    return Boolean(tool && !tool.resourceUri);
  }

  /** The server this tool resolves to has been listed (no I/O). */
  hasListedServerFor(agent: McpAppAgent, toolName: string, projectDirs?: string[]): boolean {
    return Boolean(this.seenToolsFor(agent, toolName, projectDirs));
  }

  private seenToolsFor(
    agent: McpAppAgent,
    toolName: string,
    projectDirs?: string[],
  ): { match: AgentMcpToolMatch; list: McpUiToolInfo[] } | null {
    const servers = this.bindings.get(bindingKey(agent, projectDirs));
    if (!servers) return null;
    const match = matchAgentMcpTool(agent, toolName, [...servers.keys()]);
    const key = match ? servers.get(match.server) : undefined;
    const list = key ? this.seenTools.get(key) : undefined;
    return match && list ? { match, list } : null;
  }

  private bind(agent: McpAppAgent, projectDirs: string[] | undefined, server: string, launch: McpServerLaunch): void {
    const key = bindingKey(agent, projectDirs);
    let servers = this.bindings.get(key);
    if (!servers) {
      servers = new Map();
      this.bindings.set(key, servers);
    }
    servers.set(server, sessionKey(server, launch));
  }

  async closeAll(): Promise<void> {
    const pending = [...this.sessions.values()];
    const proxy = this.proxy;
    this.sessions.clear();
    this.toolLists.clear();
    this.seenTools.clear();
    this.bindings.clear();
    this.failedOpens.clear();
    this.proxyDirs.clear();
    this.proxy = undefined;
    await Promise.all([
      ...pending.map((session) => session.then((open) => open.close()).catch(() => undefined)),
      proxy ? proxy.then((listen) => listen.close()).catch(() => undefined) : Promise.resolve(),
    ]);
  }

  private ensureProxy(): Promise<McpUiProxyListen> {
    if (this.proxy) return this.proxy;
    this.proxy = listenMcpUiProxy({
      sessionFor: (server, dirsKey) => {
        if (dirsKey && !this.proxyDirs.has(dirsKey)) return Promise.resolve(null);
        return this.sessionForName(server, this.proxyDirs.get(dirsKey));
      },
    }).catch((err) => {
      this.proxy = undefined;
      throw err;
    });
    return this.proxy;
  }

  private async userEntries(
    projectDirs?: string[],
    agent: McpAppAgent = 'claude',
  ): Promise<Record<string, Record<string, unknown>>> {
    const connectors: Record<string, Record<string, unknown>> =
      agent === 'claude' && this.opts.connectorEntries
        ? await this.opts.connectorEntries().catch(() => ({}))
        : {};
    const out: Record<string, Record<string, unknown>> = {};
    // A registered server (Settings → Connectors → MCP servers) is launched by
    // Sideboard per turn, not from this agent's config: a same-name config
    // entry is a different server. No card for those names until this host
    // opens registered servers itself.
    const registered = registeredMcpServerNames();
    for (const [name, entry] of Object.entries({ ...connectors, ...this.opts.entries(projectDirs, agent) })) {
      if (!name.trim() || isInjectedOrchMcpName(name) || registered.has(name.toLowerCase()) || !entry) continue;
      out[name] = entry;
    }
    return out;
  }

  private async sessionForName(
    server: string,
    projectDirs?: string[],
    agent: McpAppAgent = 'claude',
  ): Promise<McpUiSession | null> {
    const entry = (await this.userEntries(projectDirs, agent))[server];
    if (!entry) return null;
    const launch = parseMcpServerLaunch(entry);
    if (!launch) return null;
    this.bind(agent, projectDirs, server, launch);
    return this.sessionFor(server, launch);
  }

  /**
   * Card lookup skips a server whose open failed within `FAILED_OPEN_TTL_MS`.
   * The Claude proxy and the iframe's own calls still retry right away.
   */
  private recentlyFailed(server: string, launch: McpServerLaunch): boolean {
    const failed = this.failedOpens.get(sessionKey(server, launch));
    return Boolean(failed && (this.opts.now ?? Date.now)() - failed.at < FAILED_OPEN_TTL_MS);
  }

  private sessionFor(server: string, launch: McpServerLaunch): Promise<McpUiSession> {
    const key = sessionKey(server, launch);
    const existing = this.sessions.get(key);
    if (existing) return existing;
    const now = this.opts.now ?? Date.now;
    const open = this.opts.openSession ?? openMcpUiSession;
    const pending = open(launch).then(
      (session): McpUiSession => {
        this.failedOpens.delete(key);
        return {
          ...session,
          listTools: async () => {
            const tools = await session.listTools();
            this.seenTools.set(key, tools);
            return tools;
          },
        };
      },
      (err: unknown) => {
        this.sessions.delete(key);
        this.failedOpens.set(key, { at: now() });
        throw err;
      },
    );
    this.sessions.set(key, pending);
    return pending;
  }

  private async toolsFor(
    server: string,
    launch: McpServerLaunch,
    session: McpUiSession,
  ): Promise<McpUiToolInfo[]> {
    const key = sessionKey(server, launch);
    const cached = this.toolLists.get(key);
    if (cached && cached.key === key && Date.now() - cached.at < TOOL_TTL_MS) return cached.tools;
    const tools = await session.listTools();
    this.toolLists.set(key, { at: Date.now(), key, tools });
    return tools;
  }
}

let singleton: McpUiHost | undefined;

export function getMcpUiHost(): McpUiHost {
  if (!singleton) {
    singleton = new McpUiHost({
      entries: (projectDirs, agent) =>
        !agent || agent === 'claude'
          ? listUserClaudeMcpServerEntries(homedir(), projectDirs)
          : agentMcpServerEntries(agent, projectDirs),
      connectorEntries: async () => claudeAiConnectorEntries(await listClaudeAiConnectors()),
    });
  }
  return singleton;
}

/** Proxied servers for a Claude turn. `connectorServers` came from the claude.ai list (not `~/.claude.json`). */
export type ClaudeUserMcp = {
  entries: Record<string, Record<string, unknown>>;
  connectorServers: string[];
};

/**
 * Orchestrators stay unproxied. Worktree Claude talks to the loopback host.
 * `--strict-mcp-config` stops Claude Code from loading claude.ai connectors,
 * so connected ones go through the same loopback (tools stay
 * `mcp__claude_ai_<name>__*`, app-only tools stay hidden from the model).
 * A `~/.claude.json` / plugin server wins on the same name. Connector names
 * are returned separately: they must not be auto-approved, because the
 * claude.ai tool policy ("Ask each time") does not reach a loopback server.
 */
export async function proxyClaudeUserMcp(
  orchestrator: boolean,
  projectDirs: Array<string | null | undefined>,
): Promise<ClaudeUserMcp> {
  if (orchestrator) return { entries: {}, connectorServers: [] };
  const dirs = projectDirs.filter((d): d is string => typeof d === 'string' && d.length > 0);
  const connectors = claudeAiConnectorEntries(
    await listClaudeAiConnectors().catch(() => []),
  );
  const user = listUserClaudeMcpServerEntries(homedir(), dirs);
  const entries = await getMcpUiHost().proxyEntries({ ...connectors, ...user }, dirs);
  const has = (rec: object, name: string) => Object.prototype.hasOwnProperty.call(rec, name);
  const connectorServers = Object.keys(connectors).filter(
    (name) => !has(user, name) && has(entries, name),
  );
  return { entries, connectorServers };
}

export function closeMcpUiHost(): void {
  const host = singleton;
  singleton = undefined;
  if (host) void host.closeAll();
}

function bindingKey(agent: McpAppAgent, projectDirs?: string[]): string {
  return `${agent}\n${dirsKeyFor(projectDirs)}`;
}

function dirsKeyFor(projectDirs?: string[]): string {
  if (!projectDirs?.length) return '';
  return createHash('sha256').update(projectDirs.join('\0')).digest('hex').slice(0, 16);
}
