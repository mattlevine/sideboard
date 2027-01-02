import type { LogEntry } from '../revocation-log.js';
import type { ResolvedMcpServer } from '../../store/mcp-servers.js';
import type { Autonomy } from '../../types/thread.js';
import type { EnvDelivery } from '../env-files/wire.js';
import type { GitIdentity } from '../mirror-wire.js';
import type { CloudHarnessId } from '../harnesses.js';

/**
 * The 8791 contract between workspace machines and the cloud host
 * (docs/system/self-hosted-cloud.md §2.4, §2.5, §6.3, §7, §18.2).
 *
 * 8791 is TLS with the cloud host's identity key (identity-tls.ts). Its whole
 * surface is fixed, and the router refuses anything else (404, audited):
 *
 * | Route                       | Credential                         | What it is                                  |
 * |-----------------------------|------------------------------------|---------------------------------------------|
 * | `GET  /v1/control` (WS)     | machine token                      | operations, ready, idle report, events, lease |
 * | `POST /v1/launch-env`       | machine token                      | the env for one launch, and its bearer      |
 * | `POST /v1/audit`            | machine token                      | append-only audit events, tagged by machine |
 * | `POST /v1/github-issues`    | machine token + launch bearer      | one GitHub issue tool call (github/issue-route.ts) |
 * | `*    /mcp/<server>/…`      | machine token; MCP bearer (broker) | the MCP broker (S3: `host.mcp.handle`)      |
 * | `*    /inject/<host>/…`     | machine token + launch bearer      | secret injection (S4 mounts it)             |
 *
 * For GitHub's and the vendor hosts the credential is a placeholder instead,
 * checked by the proxy mounted for them (github/proxy.ts, host/automation-inject.ts).
 *
 * There is no git, file or blob endpoint: a workspace has nowhere on the cloud
 * host to put data, and nothing of another workspace's to read (T9).
 *
 * Credentials:
 * - The **machine token** is made by the cloud host at create and delivered in
 *   the Machines API `files` field. The router stores only its hash. It binds
 *   every connection and request to one machine, one workspace and one project.
 *   Header: `Authorization: Machine <token>` on control, launch-env and audit;
 *   `X-Sideboard-Machine: <token>` on proxied routes, which the egress proxy
 *   adds (and strips from anything the agent sent).
 * - The **launch MCP bearer** is the broker's (S3, `host.mcp.beginLaunch`):
 *   it comes back with the launch env inside each MCP server's
 *   `Authorization` header, uid `agent` holds it (through the harness's MCP
 *   config), and the broker checks it against the connection's workspace.
 *   The router passes it through unchanged.
 * - The router's own **launch bearer** (`bearer` in the launch env) is for
 *   S4's `/inject/` tunnel, which the egress proxy opens. It never goes into
 *   the agent's env. Both end when the launch ends, the machine disconnects,
 *   its project's keys are revoked, or the host locks.
 * - The source address is checked against the machine's private address when
 *   the router knows it, as a second factor only.
 *
 * Changing these shapes is a `stackProtocol` bump (§9.3).
 */

/**
 * 2 (Sprites, §21.4): a workspace may reach the router through the host's
 * public route (an outer WebSocket with the same pinned TLS inside), and
 * present its per-boot key as the TLS client certificate; the router binds
 * machine tokens to that key instead of a source address. Routes unchanged.
 *
 * 3 (Sprites, §21.24): the host is a Sprite and the public route is gone. A
 * Sprites workspace dials `hostAddress` (the host's `link` grant address)
 * directly, with the same pinned TLS and per-boot client key; `hostUrl` is no
 * longer in the boot. Routes unchanged.
 *
 * 4 (S4): a launch's `GH_TOKEN` is a placeholder, and the egress proxy carries
 * github.com and api.github.com to `/inject/<host>/…`, where the host swaps it
 * and decides what reaches GitHub. An older half of either side would leave a
 * workspace with no way to GitHub, so they are refused to each other.
 *
 * 5 (C4, §25.5): a launch carries the workspace's env files, and the workspace
 * writes them before the turn. An older half of either side would drop them
 * without a word, so they are refused to each other.
 *
 * 6 (C5, §25.9): a workspace journals a `note` for the Mac and takes a `setup`
 * operation. An older host refuses the event and asks for it again for ever.
 *
 * 7 (SL2, §22): a Claude launch needs the person's subscription sign-in, and the
 * workspace reports one the vendor refused. An older host would release an API
 * key in its place and drop the report.
 *
 * 8 (SL3, §22): a Codex launch carries an `auth.json` the workspace writes to
 * its tmpfs, and the host replaces it in running workspaces. An older
 * workspace would leave it in the agent's environment.
 *
 * 9 (F11, §25.3): a workspace that takes over from the Mac is booted with
 * `handoff`, and applies the files and chats the host sends before any turn.
 * An older workspace would start a turn on the branch's last push. It gives
 * them back on `handback`, which an older one would not answer.
 */
export const STACK_PROTOCOL = 9;
/** The first release that speaks it: `cloud upgrade` warns that older workspaces are turned away. Change both together. */
export const STACK_PROTOCOL_SINCE = '0.1.400';
/**
 * What a workspace is when it is not one the person made for a repository. `orchestration`: an
 * orchestration chat (§26.6), with no checkout, no shell and no file tools. `automation`: a prompt
 * automation's workspace on its project's repository (cloud-automations-prompts.md). A workspace
 * host says in `hello` which it knows, and the cloud host releases nothing to one that does not:
 * an older image would run it as a plain workspace. Not a protocol bump, so running workspaces
 * are not turned away.
 */
export type WorkspaceKind = 'orchestration' | 'automation';
export const isWorkspaceKind = (value: unknown): value is WorkspaceKind => value === 'orchestration' || value === 'automation';
/** No checkout, shell or file tools: an orchestration chat. Ask this, not whether there is a kind. */
export const hasNoCheckout = (kind: WorkspaceKind | undefined): boolean => kind === 'orchestration';
/**
 * No repository to clone, and so no GitHub: an orchestration chat, or a prompt
 * automation with no project, which still has a shell and files.
 */
export const hasNoRepo = (row: { kind?: WorkspaceKind; repo: string }): boolean =>
  hasNoCheckout(row.kind) || (row.kind === 'automation' && !row.repo);
/** A workspace or orchestration chat that a prompt automation runs in. */
export type PromptAutomationRef = {
  id: string;
  /** The Mac's checkout path, to link to this checkout; null: none. */
  macPath: string | null;
  /** A sealed run's (`isSealedRun`). One machine is one or the other for good, so nothing one kind left is read by the other. */
  sealed: boolean;
  /** A sealed run's approved sites: the only ones it reaches, besides its vendors and the agent's. */
  hosts?: string[];
};
/**
 * The names a sealed run's agent reaches its own model by
 * (model-gate.ts). An agent not listed cannot run sealed.
 */
export const SEALED_MODEL_HOSTS: Partial<Record<string, readonly string[]>> = {
  claude: ['api.anthropic.com'],
  codex: ['api.openai.com', 'chatgpt.com'],
};

/** What this image says it speaks, in its `hello`. */
export const WORKSPACE_SPEAKS: { stackProtocol: number; features: WorkspaceKind[] } = { stackProtocol: STACK_PROTOCOL, features: ['orchestration', 'automation'] };
/** The two names a launch's placeholder does something on: git, and the API (§2.5). */
export const GITHUB_HOSTS = ['github.com', 'api.github.com'] as const;
/**
 * Every domain where GitHub takes a GitHub credential, or serves from the same
 * front ends. The egress proxy ends TLS for each name in them and carries it to
 * the host, so no credential but the app's reaches GitHub. Nothing here is
 * spliced through.
 */
export const GITHUB_DOMAINS = ['github.com', 'githubusercontent.com', 'githubcopilot.com', 'github.ai', 'ghcr.io', 'ghe.com'] as const;
/** A name as it is compared: DNS takes `api.github.com.` for `api.github.com`, so the dot cannot change the rules. */
export const hostName = (name: string): string => name.toLowerCase().replace(/\.+$/, '');
export function isGithubHost(name: string): boolean {
  const n = hostName(name);
  return GITHUB_DOMAINS.some((d) => n === d || n.endsWith(`.${d}`));
}
/**
 * The vendor hosts an automation machine's egress proxy ends TLS for, so the
 * host can put the real key in (docs/system/cloud-automations-keys.md). Exact
 * names; every other public name goes straight out.
 */
export const VENDOR_HOSTS = ['api.supabase.com', 'api.vercel.com'] as const;
export const isVendorHost = (name: string): boolean => (VENDOR_HOSTS as readonly string[]).includes(hostName(name));
/**
 * §28.4: every name that answers a connected vendor's API. A host that lists `connections` is sent
 * all of them, or its rules are one URL away from being skipped. Vercel answers any `api-*` name.
 */
export function connectionServiceOf(name: string): 'vercel' | 'supabase' | null {
  const host = hostName(name);
  if (host === 'vercel.com' || host === 'api.vercel.com' || host === 'api.zeit.co' || /^api-[a-z0-9-]+\.vercel\.com$/.test(host)) return 'vercel';
  return host === 'api.supabase.com' || host === 'api.supabase.io' ? 'supabase' : null;
}
/** The domains the proxy's certificate for those names may vouch for, each and below it. */
export const CONNECTION_CERT_DOMAINS = ['vercel.com', 'api.zeit.co', 'api.supabase.com', 'api.supabase.io'] as const;
/** What a workspace holds instead of a GitHub token: good for one launch, at the host's proxy only. */
export const PLACEHOLDER_PREFIX = 'sbx_secret_';

export const ROUTER_PORT = 8791;

/** The name the agent uses for the MCP proxy; the egress proxy routes it to the pinned 8791, never to DNS. */
export const MCP_HOSTNAME = 'mcp.sideboard.internal';

export const ROUTES = {
  control: '/v1/control',
  launchEnv: '/v1/launch-env',
  audit: '/v1/audit',
  /** Sideboard's GitHub issue tools, run by the host for a launch (github/issue-route.ts). */
  githubIssues: '/v1/github-issues',
  /** §28: the vendor hosts this machine's proxy is to carry to `inject`, for the connected accounts. */
  mcp: '/mcp/',
  inject: '/inject/',
} as const;

/** §2.4's fixed list, as the inventory test (§16 S2 check 12) compares it. */
export const FIXED_SURFACE = [
  { method: 'GET', path: ROUTES.control, credential: 'machine', upgrade: 'websocket' },
  { method: 'POST', path: ROUTES.launchEnv, credential: 'machine' },
  { method: 'POST', path: ROUTES.audit, credential: 'machine' },
  { method: 'POST', path: ROUTES.githubIssues, credential: 'machine+bearer', mountedBy: 'S4' },
  { method: '*', path: `${ROUTES.mcp}*`, credential: 'machine; the broker checks its bearer', mountedBy: 'S3' },
  { method: '*', path: `${ROUTES.inject}*`, credential: 'machine+bearer', mountedBy: 'S4' },
] as const;

/** One issue tool call. The launch bearer says which launch it is; the host reads the rest from its own row. */
export type GithubIssueRequest = { tool: string; args: Record<string, unknown> };
/** The tool's payload, shaped as on the Mac, or why there is none. An attachment answers with its bytes instead. */
export type GithubIssueReply = { result?: unknown; error?: string };
/** With an attachment's bytes: its file name (URI-encoded) and type, as GitHub gave them. */
export const ATTACHMENT_NAME_HEADER = 'x-sideboard-filename';
export const ATTACHMENT_TYPE_HEADER = 'x-sideboard-content-type';
export const MAX_ISSUE_REQUEST = 512 * 1024;

export const MACHINE_AUTH_SCHEME = 'Machine';
/** Added by the egress proxy on routes the agent reaches (MCP, inject). */
export const MACHINE_HEADER = 'x-sideboard-machine';
export const BEARER_PREFIX = 'sbl_';
export const MACHINE_TOKEN_PREFIX = 'sbm_';

/** Paths inside the workspace image. Root writes `boot/` from the Machines API `files`. */
export const WORKSPACE_PATHS = {
  bootDir: '/run/sideboard/boot',
  hostKey: '/run/sideboard/boot/host.pub',
  machineToken: '/run/sideboard/boot/machine-token',
  workspace: '/run/sideboard/boot/workspace.json',
  /** tmpfs, 0700 `agent`: per-machine harness logins (§6.3). Never on /work. */
  creds: '/run/sideboard/creds',
  /** The signed lease the root watchdog enforces (§2.4). Written by uid `sideboard`; verified by root. */
  lease: '/run/sideboard/lease/lease.json',
  /** §28: there while the cloud host lists `connections`. Written by uid `sideboard`, read by `egress`. */
  connections: '/run/sideboard/lease/connections',
  /** A sealed run's machine: hashes of the sign-ins its launches were given. Written by uid `sideboard`, read by `egress`. */
  signIns: '/run/sideboard/lease/sign-ins',
  /** Written by uid `egress` at each start: the proxy's CA bundle and a git config. Nothing secret. */
  github: '/run/sideboard/github',
  /** An automation machine's CA bundle and extra certificate, in the same directory of uid `egress`. */
  vendorCaBundle: '/run/sideboard/github/vendor-ca-bundle.pem',
  vendorCaExtra: '/run/sideboard/github/vendor-extra-ca.pem',
  /** The volume. The taint marker is in a root-owned directory the agent cannot change (§7). */
  work: '/work',
  taint: '/work/.sideboard/taint',
  store: '/work/.sideboard/host',
  checkout: '/work/checkout',
} as const;

/** `workspace.json` in the Machines API `files`: everything here is non-secret. */
export type WorkspaceBoot = {
  workspaceId: string;
  project: string;
  repo: string;
  branch: string;
  /** The cloud host's private address and port: `<name>-host.internal` on Fly; on Sprites the grant address `link--<stack>-host--default.sprite.internal` (§21.24). */
  hostAddress: string;
  hostPort: number;
  /** Sprites (§21.6): the Connector gateway connections (`<provider>/<id>`) this project's launches may use, through `sbgw`. */
  gateway?: string[];
  /** Absent: a repository's workspace. */
  kind?: WorkspaceKind;
  /** A prompt automation runs here, in a workspace of kind `automation`; `repo` is empty when it has no project. */
  promptAutomation?: PromptAutomationRef;
  stackProtocol: number;
  /** `command`: the image's test hook, which runs as Claude. */
  harness: CloudHarnessId | 'command';
  /** The mode the Mac would give this chat (harness-launch.ts); unset: the app's default, full autonomy. */
  autonomy?: Autonomy;
  /** F11: it takes over from the Mac: the host sends the files and chats before anything runs. */
  handoff?: boolean;
  /**
   * An automation machine: the egress proxy carries {@link VENDOR_HOSTS} to the
   * host, and GitHub is not reached at all. An image that does not know this
   * sends a placeholder straight to the vendor, which refuses it.
   */
  automation?: true;
};

// ── Control channel (WebSocket on /v1/control) ──────────────────────────────

/** A workspace event, journaled by the cloud host under its source id `<workspaceId>:<wgen>:<seq>` (§18.2). */
export type WorkspaceEvent = {
  id: string;
  wgen: string;
  seq: number;
  kind: 'row' | 'turn' | 'ask' | 'ask-resolved' | 'pr' | 'plan' | 'owner' | 'send' | 'archived' | 'note';
  at: number;
  body: Record<string, unknown>;
};

export type IdleReport = { turns: number; scripts: number; terminals: number; clients: number; idleSinceMs: number | null };

/** Workspace → cloud host. */
export type WorkspaceToHost =
  | {
      type: 'hello';
      workspaceId: string;
      stackProtocol: number;
      release: string;
      /** The workspace kinds beyond a repository's that it runs. */
      features?: WorkspaceKind[];
      /** `(wgen, lastSeq)` for the current generation and any earlier one not fully journaled. */
      generations: { wgen: string; lastSeq: number }[];
      /** What root found at `/work/.sideboard/taint` at this boot (§7). */
      taintMarker: 'present' | 'absent' | 'unreadable';
    }
  | { type: 'ready' }
  | ({ type: 'idle' } & IdleReport)
  | { type: 'events'; events: WorkspaceEvent[] }
  | { type: 'op-result'; opId: string; state: string; outcome?: Record<string, unknown> }
  | { type: 'op-status'; id: string; results: { opId: string; owner: string; state: string; outcome?: Record<string, unknown> }[] }
  | { type: 'launch-ended'; launchId: string }
  /** SL2 (§22.3): the vendor refused the sign-in this launch carried. The host asks the person to sign in again. */
  | { type: 'sign-in-rejected'; launchId: string }
  | { type: 'launches-killed'; id: string }
  | { type: 'reply'; id: string; body: Record<string, unknown> };

/** Cloud host → workspace. */
export type HostToWorkspace =
  | { type: 'welcome'; workspaceId: string; project: string; machineId: string; boot: string; journaled: { wgen: string; lastSeq: number }[]; /** F2: the largest ask event this host journals; an older host sends none. */ maxAskBytes?: number; /** §28: the host lists `connections`: the proxy carries the vendors' names to it. */ connections?: true }
  | { type: 'lease'; lease: SignedLease }
  | { type: 'op'; op: Record<string, unknown> }
  /** F11: one part of a takeover's files and chats (handoff-wire.ts). The last is answered with a `reply` to `id`. */
  | { type: 'handoff'; id: string; takeover: string; part: number; parts: number; data: string }
  /** F11: the work going back to the Mac (handback.ts), answered with a `reply` to `id` (handback-wire.ts `HandbackAnswer`). */
  /** `born`: it was created in the cloud for the Mac, so its commits are counted from its clone. */
  | { type: 'handback'; id: string; step: 'build' | 'part' | 'done'; stop?: boolean; born?: boolean; package?: string; part?: number }
  | { type: 'op-status'; id: string; ops: { opId: string; owner: string }[] }
  /** One part of a prompt run's bundle, before its `prompt-run` (run-folder-wire.ts). The last is answered with a `reply` to `id` (`RunFilesAnswer`). */
  | { type: 'run-files'; id: string; run: string; part: number; parts: number; data: string }
  /** One part of what a run leaves, after its turn (`RunReturnAnswer`, a `reply` to `id`). */
  | { type: 'run-return'; id: string; run: string; part: number }
  /** Ask for events the host never journaled (it crashed between commit and journal). */
  | { type: 'replay'; wgen: string; afterSeq: number }
  /** F2: the person's devices, as signed log entries. The workspace checks them itself (device-trust.ts). */
  | { type: 'devices'; bootstrap: string[]; entries: LogEntry[] }
  /** SL3 (§22.3): write Codex's `auth.json` (renewed by the host), or with null delete it (revoked, rejected). */
  | { type: 'sign-in-file'; auth: string | null }
  /** Revoke reached this machine: end every agent process now (§6.3, S2 check 14). */
  /** `id`: the workspace answers `launches-killed` with it, so the host knows the kill ran. */
  | { type: 'kill-launches'; reason: string; id?: string }
  | { type: 'read'; id: string; what: 'row' | 'transcript' | 'freeze' | 'archive-page'; chatId?: string; before?: number; offset?: number }
  | { type: 'error'; message: string };

/**
 * A lease, signed by the cloud host's identity key (`sideboard-cloud/v1/lease`).
 * The root watchdog verifies it against the pinned key and its own machine id,
 * so uid `sideboard` relays it but cannot forge one, and uid `agent` cannot touch it.
 */
export type Lease = { machineId: string; until: number; boot: string };
export type SignedLease = Lease & { sig: string };

export const LEASE_MS = 5 * 60_000;
/** A journaled `ask` is larger than other events: the whole question goes to every device (turn-ask.ts). */
export const MAX_ASK_EVENT_BODY = 64 * 1024;

/** The event kinds a cloud host takes from a workspace. */
export const EVENT_KINDS = new Set<WorkspaceEvent['kind']>(['row', 'turn', 'ask', 'ask-resolved', 'pr', 'plan', 'owner', 'send', 'archived', 'note']);
export const LEASE_RENEW_MS = 60_000;

// ── Launch env (POST /v1/launch-env) ────────────────────────────────────────

export type LaunchEnvRequest = { workspaceId: string; chatId: string; harness: string; /** The `setup` launch that clones: the only one handed `gitIdentity`. */ clone?: true; /** §28: this image can carry the vendors' names to the host. A host that lists `connections` releases nothing to one that cannot. */ connections?: true; /** This image holds a sealed run to its sites. One that does not is released nothing for a sealed run. */ sealing?: true };
export type LaunchEnvResponse = {
  launchId: string;
  env: Record<string, string>;
  /** Names only, for the audit and the approval view. */
  released: string[];
  /**
   * The router's launch bearer: for the egress proxy's `/inject/` tunnel (S4).
   * Never put in the agent's env.
   */
  bearer: string;
  /**
   * This launch's MCP servers from the broker (`beginLaunch`): each
   * `http://mcp.sideboard.internal/mcp/<id>` with `Authorization: Bearer
   * <launch MCP bearer>`. The workspace host hands them to the harness.
   */
  mcpServers: ResolvedMcpServer[];
  /**
   * The env files of the Mac's workspace on this repo and branch (§25.5). Unset
   * when the host holds none for it, which removes nothing; an empty list means
   * the Mac has none.
   */
  envFiles?: EnvDelivery;
  /** A `clone` request: what the Mac commits with in this project (git-identity.ts), written by the clone. */
  gitIdentity?: GitIdentity;
  /** §28: the names in `env` that hold a connected account's placeholder, good at the host's route only. */
  connections?: string[];
};

/** What a launch bearer resolves to. S3's broker reads this; it never reads the token itself. */
export type LaunchBinding = {
  launchId: string;
  machineId: string;
  workspaceId: string;
  project: string;
  issuedAt: number;
};

export function isWorkspaceId(value: unknown): value is string {
  return typeof value === 'string' && /^ws_[A-Za-z0-9_-]{8,40}$/.test(value);
}

/**
 * The Node the sudo rule names, spelled out: `process.execPath` is the resolved
 * file, which on a Sprite is mise's copy behind this link, and sudo refuses it.
 */
export const AGENT_NODE = '/usr/local/bin/node';
export const AGENT_EXEC = '/app/dist/agent-exec.js';
/** The one command the workspace host may run as `agent`: the sudoers rule, in the image and in the Sprite template. */
export const AGENT_COMMAND = ['/usr/bin/setpriv', '--no-new-privs', '--', AGENT_NODE, AGENT_EXEC] as const;
/** Root's work on a prompt run's files, the one command the host may run as `root` (run-folder-job.ts). */
export const RUN_FOLDER_COMMAND = [AGENT_NODE, '/app/dist/run-folder.js'] as const;
