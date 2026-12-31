import type { IncomingMessage, ServerResponse } from 'node:http';
import { McpProxy, type McpLaunch, type McpProxyPolicy, type McpRefusal, type McpRequestInfo, type McpToolCall, type McpToolDecision } from '../../agents/registered-mcp-proxy.js';
import type { McpToolEntry } from '../../agents/mcp-jsonrpc.js';
import { revokeMcpGrantUpstream } from '../../integrations/mcp-server-oauth.js';
import { mcpDestination } from '../../integrations/mcp-server-fetch.js';
import type { McpServerOAuthSecrets } from '../../store/mcp-servers-oauth.js';
import type { McpServerRecord, ResolvedMcpServer } from '../../store/mcp-servers.js';
import type { ApprovalPayload } from '../approvals.js';
import { CLOUD_MCP_WRITE_DEFAULT, cloudMcpPolicyVersion, heldAfterTakeover, mcpArgsSha256, summarizeArgs, toolDestructive, toolListed, type CloudMcpPolicyView, type McpGrantSecrets } from '../mcp-item.js';
import type { CloudHost } from './cloud-host.js';
import { deniedResponse } from './host-admission.js';
import { raiseCard, resolveCard, type CardSpec } from './host-journal-ops.js';
import { CloudVaultBackend } from './mcp-vault.js';
import { trialHolds } from './host-prompt-automation-trial.js';
import { McpWriteGate, MCP_WRITE_ASK_MS, type GateOutcome } from './mcp-write-gate.js';
import { MCP_ID, type CloudMcpBroker, type McpLaunch as BrokerLaunch } from './mcp-broker.js';
import { MCP_HOSTNAME } from '../workspace/wire.js';
import { takeoverLimits } from './machine-registry.js';

/**
 * The shared MCP broker on the cloud host (docs/system/self-hosted-cloud.md
 * §2.6, S3): #579's proxy ({@link McpProxy}) over the cloud vault
 * ({@link CloudVaultBackend}), served on 8791 to workspace machines.
 *
 * - **Launches.** S2's launch path calls {@link beginLaunch} for each agent
 *   launch: a random bearer, stored hashed, bound to the workspace, the launch,
 *   its project and the servers that project may use. The agent's MCP config
 *   names `http://mcp.sideboard.internal/mcp/<server id>` with that bearer and
 *   nothing else; OAuth tokens and header values never leave this host.
 * - **Every request** asks admission first (a host in hold answers 503), then
 *   the proxy checks the bearer, the launch, and the server's switch and scope.
 *   A disable, revoke, re-scope or Lock closes live streams.
 * - **Tool lists** filter `tools/list` (JSON and SSE) and refuse `tools/call`
 *   for an unlisted tool with an MCP error.
 * - **`mcp-write`.** A destructive call (the person's mark, else the server's
 *   `destructiveHint`) follows the project's mode: `allow`, `never`, or `ask`
 *   (the cloud default), which holds it for a device-signed answer
 *   ({@link McpWriteGate}). In a workspace taken over from a silent Mac
 *   (§25.3), every call not declared read-only is held, whatever the mark or
 *   the mode says, except that `never` still refuses it.
 * - **The audit log** records every `tools/call` once with its outcome, every
 *   other request (`mcp-request`, metadata only), every Ask, and every refused request.
 */

/** The name a workspace's stub resolver answers for the broker (§2.5). */
export const MCP_INTERNAL_ORIGIN = `http://${MCP_HOSTNAME}`;

/** What S2's launch path passes for one agent launch. */
/** `only`: the server ids this launch may have (a prompt automation's run); unset, every one of the project's. */
export type CloudMcpLaunchInput = { workspace: string; launch: string; project: string; only?: readonly string[] };

/** What the workspace gets for that launch: the servers as the harness's MCP config takes them, and `end`. */
export type CloudMcpLaunch = { servers: ResolvedMcpServer[]; end: () => void };

/** What the router on 8791 knows about the connection a request came in on (S2). */
export type McpConnection = { workspace: string };

export class SharedMcpBroker implements McpProxyPolicy, CloudMcpBroker {
  readonly backend: CloudVaultBackend;
  readonly proxy: McpProxy;
  readonly gate: McpWriteGate;
  /**
   * Tool annotations seen in `tools/list` answers this boot, per server and
   * per destination (its URL and credential version): a server replaced,
   * re-pushed or revoked starts unknown, so its tools fail closed until the
   * new server lists them (null: listed without annotations).
   */
  private readonly annotations = new Map<string, { destination: string; tools: Map<string, McpToolEntry['annotations'] | null> }>();
  private attached = false;
  /** `id@version` of stored servers already audited as refused (M1). */
  private readonly auditedRefusals = new Set<string>();

  constructor(
    private readonly host: CloudHost,
    opts: { askMs?: number } = {},
  ) {
    this.backend = new CloudVaultBackend(host.store, () => host.now());
    // A revoked or removed server's annotations go with it (a re-push starts unknown either way).
    this.backend.onChanged((list) => {
      this.auditRefused();
      const live = new Set(list.map((s) => s.id));
      for (const id of this.annotations.keys()) if (!live.has(id)) this.annotations.delete(id);
      // Cards and approvals are bound to a destination: a replaced or revoked server's are withdrawn.
      const destinations = new Map(list.map((s) => [s.id, mcpDestination(s)]));
      this.gate.retarget((id) => destinations.get(id) ?? null);
    });
    this.proxy = new McpProxy(this.backend, this, 'sbmcp_');
    this.gate = new McpWriteGate(
      {
        boot: host.boot,
        now: () => host.now(),
        audit: (event, data) => host.audit(event, data),
        raiseCard: (card) => raiseCard(host, card),
        resolveCard: (askId, by) => resolveCard(host, askId, by),
      },
      opts.askMs ?? MCP_WRITE_ASK_MS,
    );
  }

  /**
   * Start watching the vault and refreshing this host's grants. The host calls
   * it when it leaves hold, so nothing is refreshed before a device attests.
   */
  start(): void {
    if (this.attached || this.host.locked) return;
    this.attached = true;
    this.proxy.attach();
    this.auditRefused();
  }

  private auditRefused(): void {
    for (const r of this.backend.refused()) {
      if (this.auditedRefusals.has(`${r.id}@${r.version}`)) continue;
      this.auditedRefusals.add(`${r.id}@${r.version}`);
      this.host.audit('mcp-server-refused', { id: r.id, version: r.version, reason: r.reason });
    }
  }

  /** Lock or stop: every launch ends, every stream closes, every held call fails. */
  endAll(reason: string): void {
    this.gate.endAll();
    this.proxy.endAll();
    this.proxy.detach();
    this.attached = false;
    if (reason !== 'stopped') this.host.audit('mcp-ended', { reason });
  }

  /**
   * One agent launch's MCP servers (S2 calls this per launch, and `end` when
   * the agent process exits). Only servers enabled and allowed for the
   * project, and in `only` where that is said; each points at the broker with this launch's bearer.
   */
  beginLaunch(input: CloudMcpLaunchInput): CloudMcpLaunch & BrokerLaunch {
    if (!MCP_ID.test(input.workspace) || !MCP_ID.test(input.launch)) throw new Error('workspace and launch ids must be ids');
    if (!this.host.admission('mcp').allow) return { servers: [], end: () => {} };
    const servers = this.backend.list().filter((s) => s.enabled && this.backend.allowedFor(s, input.project) && (input.only?.includes(s.id) ?? true));
    if (servers.length === 0) return { servers: [], end: () => {} };
    const { bearer, end } = this.proxy.beginLaunch({
      project: input.project,
      serverIds: new Set(servers.map((s) => s.id)),
      workspace: input.workspace,
      launch: input.launch,
    });
    this.host.audit('mcp-launch', { workspace: input.workspace, launch: input.launch, project: input.project, servers: servers.map((s) => s.id) });
    return {
      servers: servers.map((s) => ({
        id: s.id,
        name: s.name,
        transport: 'http',
        url: `${MCP_INTERNAL_ORIGIN}/mcp/${encodeURIComponent(s.id)}`,
        headers: { Authorization: `Bearer ${bearer}` },
      })),
      end: () => {
        end();
        this.host.audit('mcp-launch-ended', { workspace: input.workspace, launch: input.launch });
      },
    };
  }

  /**
   * One request on 8791 under `/mcp/`. The router passes the connection it
   * came in on; a bearer minted for another workspace is refused (T9).
   */
  handle(req: IncomingMessage, res: ServerResponse, connection: McpConnection): Promise<void> {
    // A bearer minted for another workspace is answered like an unknown one (401): nothing about other workspaces leaks.
    const bind = (launch: McpLaunch) => (launch.workspace === connection.workspace ? null : 'launch of another workspace');
    return this.proxy.handle(req, res, bind, { connection: connection.workspace });
  }

  // ── McpProxyPolicy ───────────────────────────────────────────────────────

  admit(): { status: number; headers: Record<string, string>; body: string } | null {
    const decision = this.host.admission('mcp');
    return decision.allow ? null : deniedResponse(decision, this.host.hostState);
  }

  refused(r: McpRefusal): void {
    this.host.router.refusals.record(`workspace:${r.connection ?? ''}`, 'mcp-refused', {
      status: r.status,
      reason: r.reason.slice(0, 200),
      server: r.serverId,
      connection: r.connection ?? null,
      workspace: r.launch?.workspace ?? null,
      launch: r.launch?.launch ?? null,
      project: r.launch?.project ?? null,
    });
  }

  tools(server: McpServerRecord, _launch: McpLaunch, tools: McpToolEntry[]): McpToolEntry[] {
    const destination = mcpDestination(server);
    let seen = this.annotations.get(server.id);
    if (!seen || seen.destination !== destination) this.annotations.set(server.id, (seen = { destination, tools: new Map() }));
    for (const t of tools) seen.tools.set(t.name, t.annotations ?? null);
    const list = this.backend.policy().servers[server.id]?.tools;
    return tools.filter((t) => toolListed(list, t.name));
  }

  async toolCall(call: McpToolCall, signal: AbortSignal): Promise<McpToolDecision> {
    const { launch, server, tool } = call;
    let argsSha256: string;
    try {
      argsSha256 = mcpArgsSha256(call.args);
    } catch {
      this.host.router.refusals.record(`workspace:${launch.workspace ?? ''}`, 'mcp-call', { server: server.id, tool, project: launch.project ?? '', workspace: launch.workspace ?? null, launch: launch.launch ?? null, outcome: 'refused-invalid' }, { kind: 'refused-invalid', target: `${server.id} ${tool}` });
      return { ok: false, code: -32602, message: 'The tool arguments are not JSON.' };
    }
    const base = {
      server: server.id,
      tool,
      argsSha256,
      project: launch.project ?? '',
      workspace: launch.workspace ?? null,
      launch: launch.launch ?? null,
    };
    const record = (outcome: string, extra: Record<string, string | null> = {}) => this.host.audit('mcp-call', { ...base, outcome, ...extra });
    // Refused without a person: whatever calls can repeat it at will.
    // Each outcome has its own budget, and a destructive tool’s refusal has the write budget (refusal-log.ts).
    const refuse = (outcome: string, write = false) => this.host.router.refusals.record(`workspace:${launch.workspace ?? ''}`, 'mcp-call', { ...base, outcome }, { kind: outcome, write, target: `${server.id} ${tool}` });
    const policy = this.backend.policy();
    const serverPolicy = policy.servers[server.id] ?? {};
    if (!toolListed(serverPolicy.tools, tool)) {
      refuse('refused-tool-list');
      return { ok: false, code: -32602, message: `Tool ${tool} is not allowed on ${server.name} by your Sideboard settings.` };
    }
    const takenOver = this.takenOver(launch);
    const mark = serverPolicy.marks?.[tool];
    const annotation = this.annotationOf(server, tool);
    const destructive = toolDestructive(mark, annotation) || (takenOver && heldAfterTakeover(mark, annotation));
    if (!destructive) {
      record('forwarded');
      return { ok: true };
    }
    // Nobody is asked about a trial run: it changes nothing.
    if (launch.workspace && trialHolds(this.host, launch.workspace)) {
      refuse('refused-trial', true);
      return { ok: false, message: `${tool} changes data, and a trial run changes nothing.` };
    }
    const mode = policy.projects[launch.project ?? ''] ?? CLOUD_MCP_WRITE_DEFAULT;
    if (mode === 'never') {
      refuse('refused-never', true);
      return { ok: false, message: `${tool} changes data, and this project does not allow that (mcp-write: never).` };
    }
    if (mode === 'allow' && !takenOver) {
      record('forwarded-write');
      return { ok: true };
    }
    if (!launch.workspace || !launch.launch) {
      refuse('refused-no-launch', true);
      return { ok: false, message: 'This call needs a person, and this launch cannot ask.' };
    }
    const outcome: GateOutcome = await this.gate.request(
      {
        serverId: server.id,
        serverName: server.name,
        tool,
        argsSha256,
        argsSummary: summarizeArgs(call.args),
        workspace: launch.workspace,
        launch: launch.launch,
        destination: mcpDestination(server),
      },
      signal,
    );
    if (outcome.ok) {
      // The answer covered the call as it was. Whatever changed during the wait decides now (§2.6).
      const changed = this.changedDuringWait(server.id, tool, launch);
      if (changed) {
        record('refused-after-approval', { askId: outcome.askId, nonce: outcome.nonce, reason: changed });
        return { ok: false, message: changed };
      }
      record(outcome.outcome, { askId: outcome.askId, nonce: outcome.nonce });
      return { ok: true };
    }
    record(outcome.outcome, { askId: outcome.askId });
    const message =
      outcome.outcome === 'denied'
        ? `The person did not allow ${tool} on ${server.name}.`
        : outcome.outcome === 'timeout'
          ? `No one answered "Allow ${tool} on ${server.name}?" within 10 minutes.`
          : `${tool} on ${server.name} was not run.`;
    return { ok: false, message };
  }

  /** The cloud took this launch's workspace over from a silent Mac. Read from the row each time. */
  private takenOver(launch: McpLaunch): boolean {
    return Boolean(launch.workspace) && takeoverLimits(this.host.machines.byWorkspace(launch.workspace!));
  }

  strict(launch: McpLaunch): boolean {
    return this.takenOver(launch);
  }

  /**
   * After an approval wait, right before forwarding: is the call still
   * allowed? The server may have been removed, turned off or re-scoped, the
   * tool taken off its list, or the project set to `never` meanwhile.
   */
  private changedDuringWait(serverId: string, tool: string, launch: McpLaunch): string | null {
    const current = this.backend.list().find((s) => s.id === serverId);
    if (!current) return 'This MCP server was removed while the call waited for an answer.';
    if (!current.enabled) return 'This MCP server was turned off while the call waited for an answer.';
    if (!this.backend.allowedFor(current, launch.project)) return "This MCP server stopped being available to this chat's project while the call waited.";
    const policy = this.backend.policy();
    if (!toolListed(policy.servers[serverId]?.tools, tool)) return `Tool ${tool} was taken off ${current.name}'s list while the call waited.`;
    if ((policy.projects[launch.project ?? ''] ?? CLOUD_MCP_WRITE_DEFAULT) === 'never') return `This project stopped allowing ${tool} (mcp-write: never) while the call waited.`;
    return null;
  }

  /** Every request that reached the broker and is not a decided `tools/call` (metadata only). */
  request(r: McpRequestInfo): void {
    this.host.audit('mcp-request', {
      server: r.serverId,
      http: r.httpMethod,
      methods: r.rpcMethods,
      outcome: r.outcome,
      workspace: r.launch.workspace ?? null,
      launch: r.launch.launch ?? null,
      project: r.launch.project ?? null,
    });
  }

  /** What the current server said about this tool; undefined (unknown, fail closed) for any other destination. */
  private annotationOf(server: McpServerRecord, tool: string): McpToolEntry['annotations'] | null | undefined {
    const seen = this.annotations.get(server.id);
    return seen && seen.destination === mcpDestination(server) ? seen.tools.get(tool) : undefined;
  }

  /** The tools the current server last listed (Settings → Cloud's tool list), with their hints. */
  listedTools(server: McpServerRecord): { name: string; destructiveHint: boolean; readOnlyHint: boolean }[] {
    const seen = this.annotations.get(server.id);
    if (!seen || seen.destination !== mcpDestination(server)) return [];
    return [...seen.tools.entries()].map(([name, a]) => ({ name, destructiveHint: a?.destructiveHint === true, readOnlyHint: a?.readOnlyHint === true }));
  }

  /** Servers whose sign-in on this host stopped working (a `status` field): ids only. */
  needsSignIn(): string[] {
    return this.backend.list().filter((s) => s.oauth?.state === 'needs-auth').map((s) => s.id);
  }

  /** Settings → Cloud's view of the broker's policy (a `status` field). */
  policyView(): CloudMcpPolicyView {
    const policy = this.backend.policy();
    const view: Omit<CloudMcpPolicyView, 'version'> = {
      servers: this.backend.list().map((s) => ({
        id: s.id,
        name: s.name,
        project: this.backend.projectOf(s.id) ?? '',
        enabled: s.enabled,
        tools: policy.servers[s.id]?.tools ?? { mode: 'all' },
        marks: policy.servers[s.id]?.marks ?? {},
        listed: this.listedTools(s),
      })),
      projects: { ...policy.projects },
    };
    return { ...view, version: cloudMcpPolicyVersion(view) };
  }

  /** A card answer the owner check accepted and committed (host-op-ops.ts). */
  cardAnswered(card: CardSpec, payload: ApprovalPayload, signer: string): void {
    if (card.kind === 'mcp-write') this.gate.answered(card.askId, payload, signer);
  }

  /**
   * Grants this host no longer holds (a revoked server, a sign-in a new push
   * replaced, Lock): revoked at their authorization server too, best effort
   * (§6.3). The count is audited, never a token.
   */
  grantsDropped(grants: McpGrantSecrets[]): void {
    if (grants.length === 0) return;
    this.host.audit('mcp-grants-revoked-upstream', { count: grants.length });
    for (const g of grants) void revokeMcpGrantUpstream(g as McpServerOAuthSecrets, this.backend.fetch);
  }
}
