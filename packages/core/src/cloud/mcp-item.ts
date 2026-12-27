import { sha256B64url, utf8 } from './encoding.js';

/**
 * What the cloud host's MCP broker stores and decides on
 * (docs/system/self-hosted-cloud.md §2.6, §6.2, S3). Pure (no Node APIs), so
 * the Mac, the phone and the host share it.
 *
 * - **The pushed server.** A registered remote server the person marked "Also
 *   in my cloud" is a vault item of kind `mcp`, id `mcp:<server id>`, owned by
 *   its project ('' for every project). Its value is {@link CloudMcpServerValue}:
 *   the URL, static header values, and the cloud host's own OAuth grant (a
 *   second sign-in on the Mac, never the Mac's grant).
 * - **The policy** ({@link CloudMcpPolicyChange}), set from any of the
 *   person's devices with the `mcp-policy` operation: a server on or off, its
 *   tool list (`all | allow [...] | deny [...]`), the person's own marks
 *   (destructive or not), and each project's `mcp-write` mode.
 * - **The exact call** an `mcp-write` approval covers: server, tool,
 *   {@link mcpArgsSha256} of the arguments, workspace and launch (§17.4).
 */

export type McpGrantSecrets = {
  accessToken: string;
  refreshToken?: string;
  tokenType?: string;
  expiresAt?: number;
  scope?: string;
  client: { client_id: string; client_secret?: string; [key: string]: unknown };
  authorizationServerUrl: string;
  metadata?: Record<string, unknown>;
  resource?: string;
};

export type CloudMcpServerValue = {
  v: 1;
  serverId: string;
  name: string;
  url: string;
  /** Static header values (an API key header). */
  headers?: Record<string, string>;
  /** The cloud host's own sign-in, present when this push carries a new one. */
  grant?: McpGrantSecrets;
};

export type McpToolList = { mode: 'all' } | { mode: 'allow'; tools: string[] } | { mode: 'deny'; tools: string[] };
export type McpToolMark = 'destructive' | 'safe';
export type McpWriteMode = 'ask' | 'allow' | 'never';

/** The cloud default for a project with no `mcp-write` choice (§2.6). */
export const CLOUD_MCP_WRITE_DEFAULT: McpWriteMode = 'ask';

export type CloudMcpServerPolicy = { enabled?: boolean; tools?: McpToolList; marks?: Record<string, McpToolMark> };
export type CloudMcpPolicy = { servers: Record<string, CloudMcpServerPolicy>; projects: Record<string, McpWriteMode> };

/** One `mcp-policy` operation: a server's settings, a project's mode, or both. */
export type CloudMcpPolicyChange = {
  serverId?: string;
  enabled?: boolean;
  tools?: McpToolList;
  marks?: Record<string, McpToolMark | null>;
  project?: string;
  mcpWrite?: McpWriteMode;
  /**
   * The policy `version` this change was reviewed against. The host refuses
   * the change when its policy is no longer that version (third review of
   * #600), so a widening the person confirmed can't apply to a policy that
   * moved since. Settings → Cloud always sends it.
   */
  base?: string;
};

/**
 * What Settings → Cloud shows and edits (S3): each server in the cloud with
 * its switch, tool list and marks, the tools the current server last listed
 * (with its own hints), and each project's `mcp-write` mode. Names, never values.
 */
export type CloudMcpPolicyView = {
  servers: {
    id: string;
    name: string;
    /** The owning project ('' for every project). */
    project: string;
    enabled: boolean;
    tools: McpToolList;
    marks: Record<string, McpToolMark>;
    listed: { name: string; destructiveHint: boolean; readOnlyHint: boolean }[];
  }[];
  projects: Record<string, McpWriteMode>;
  /** {@link cloudMcpPolicyVersion} of the rest of this view: what a change's `base` names. */
  version: string;
};

/** A policy view's version: a hash of everything a change is reviewed against (servers, switches, tool lists, marks, listed tools, project modes). */
export function cloudMcpPolicyVersion(view: Omit<CloudMcpPolicyView, 'version'> & { version?: string }): string {
  return mcpArgsSha256({ servers: view.servers, projects: view.projects });
}

export const SERVER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const TOOL_RE = /^[A-Za-z0-9_.-]{1,128}$/;
const HEADER_KEY_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function mcpItemId(serverId: string): string {
  return `mcp:${serverId}`;
}

function parseGrant(raw: unknown): McpGrantSecrets | null {
  if (!isObject(raw) || typeof raw.accessToken !== 'string' || !raw.accessToken) return null;
  if (!isObject(raw.client) || typeof raw.client.client_id !== 'string' || typeof raw.authorizationServerUrl !== 'string') return null;
  return raw as McpGrantSecrets;
}

/** A pushed `mcp` item's value, strictly, or null. */
export function parseCloudMcpServerValue(text: string): CloudMcpServerValue | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(raw) || raw.v !== 1) return null;
  if (typeof raw.serverId !== 'string' || !SERVER_ID_RE.test(raw.serverId)) return null;
  if (typeof raw.name !== 'string' || !raw.name || raw.name.length > 64) return null;
  if (typeof raw.url !== 'string') return null;
  try {
    const url = new URL(raw.url);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  } catch {
    return null;
  }
  let headers: Record<string, string> | undefined;
  if (raw.headers !== undefined) {
    if (!isObject(raw.headers)) return null;
    headers = {};
    for (const [k, v] of Object.entries(raw.headers)) {
      if (!HEADER_KEY_RE.test(k) || typeof v !== 'string') return null;
      headers[k] = v;
    }
  }
  const grant = raw.grant === undefined ? undefined : parseGrant(raw.grant);
  if (grant === null) return null;
  return { v: 1, serverId: raw.serverId, name: raw.name, url: raw.url, ...(headers ? { headers } : {}), ...(grant ? { grant } : {}) };
}

function parseToolList(raw: unknown): McpToolList | null {
  if (!isObject(raw)) return null;
  if (raw.mode === 'all') return { mode: 'all' };
  if ((raw.mode === 'allow' || raw.mode === 'deny') && Array.isArray(raw.tools) && raw.tools.length <= 500) {
    if (!raw.tools.every((t) => typeof t === 'string' && TOOL_RE.test(t))) return null;
    return { mode: raw.mode, tools: [...new Set(raw.tools as string[])] };
  }
  return null;
}

/** An `mcp-policy` payload, strictly, or null. */
export function parseCloudMcpPolicyChange(raw: unknown): CloudMcpPolicyChange | null {
  if (!isObject(raw)) return null;
  const allowed = new Set(['serverId', 'enabled', 'tools', 'marks', 'project', 'mcpWrite', 'base']);
  if (Object.keys(raw).some((k) => !allowed.has(k))) return null;
  const out: CloudMcpPolicyChange = {};
  if (raw.base !== undefined) {
    if (typeof raw.base !== 'string' || raw.base.length > 64) return null;
    out.base = raw.base;
  }
  const serverPart = raw.enabled !== undefined || raw.tools !== undefined || raw.marks !== undefined;
  if (serverPart || raw.serverId !== undefined) {
    if (typeof raw.serverId !== 'string' || !SERVER_ID_RE.test(raw.serverId)) return null;
    out.serverId = raw.serverId;
  }
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== 'boolean') return null;
    out.enabled = raw.enabled;
  }
  if (raw.tools !== undefined) {
    const tools = parseToolList(raw.tools);
    if (!tools) return null;
    out.tools = tools;
  }
  if (raw.marks !== undefined) {
    if (!isObject(raw.marks) || Object.keys(raw.marks).length > 500) return null;
    const marks: Record<string, McpToolMark | null> = {};
    for (const [tool, mark] of Object.entries(raw.marks)) {
      if (!TOOL_RE.test(tool) || (mark !== 'destructive' && mark !== 'safe' && mark !== null)) return null;
      marks[tool] = mark;
    }
    out.marks = marks;
  }
  if (raw.project !== undefined || raw.mcpWrite !== undefined) {
    if (typeof raw.project !== 'string' || raw.project.length > 1024) return null;
    if (raw.mcpWrite !== 'ask' && raw.mcpWrite !== 'allow' && raw.mcpWrite !== 'never') return null;
    out.project = raw.project;
    out.mcpWrite = raw.mcpWrite;
  }
  return out.serverId || out.project !== undefined ? out : null;
}

/** Apply one change to the policy; returns a new policy. */
export function applyCloudMcpPolicyChange(policy: CloudMcpPolicy, change: CloudMcpPolicyChange): CloudMcpPolicy {
  const next: CloudMcpPolicy = { servers: { ...policy.servers }, projects: { ...policy.projects } };
  if (change.serverId) {
    const prior = next.servers[change.serverId] ?? {};
    const marks = { ...(prior.marks ?? {}) };
    for (const [tool, mark] of Object.entries(change.marks ?? {})) {
      if (mark === null) delete marks[tool];
      else marks[tool] = mark;
    }
    next.servers[change.serverId] = {
      ...prior,
      ...(change.enabled !== undefined ? { enabled: change.enabled } : {}),
      ...(change.tools ? { tools: change.tools } : {}),
      ...(Object.keys(marks).length ? { marks } : {}),
    };
    if (!Object.keys(marks).length) delete next.servers[change.serverId]!.marks;
  }
  if (change.project !== undefined && change.mcpWrite) next.projects[change.project] = change.mcpWrite;
  return next;
}

/** Is this tool on the server's list? */
export function toolListed(list: McpToolList | undefined, tool: string): boolean {
  if (!list || list.mode === 'all') return true;
  return list.mode === 'allow' ? list.tools.includes(tool) : !list.tools.includes(tool);
}

/**
 * Is this call destructive? The person's mark is the authority; without one,
 * the server's `destructiveHint: true` (its own claim). A tool the broker has
 * not seen in a `tools/list` this boot has no known annotation and counts as
 * destructive (fail closed). Conflicting hints (`destructiveHint: true` with
 * `readOnlyHint: true`) count as destructive: either claim may be the false one.
 */
export function toolDestructive(mark: McpToolMark | undefined, annotation: { destructiveHint?: unknown; readOnlyHint?: unknown } | null | undefined): boolean {
  if (mark) return mark === 'destructive';
  if (annotation === undefined) return true;
  return annotation !== null && annotation.destructiveHint === true;
}

/**
 * Must a person allow this call once the cloud has taken the workspace over
 * from a silent Mac (§25.3)? Everything but a tool that declares
 * `readOnlyHint` and not `destructiveHint`. The person's `safe` mark does not
 * count here; their `destructive` mark still does.
 */
export function heldAfterTakeover(mark: McpToolMark | undefined, annotation: { destructiveHint?: unknown; readOnlyHint?: unknown } | null | undefined): boolean {
  return mark === 'destructive' || annotation?.readOnlyHint !== true || annotation.destructiveHint === true;
}

/**
 * Canonical JSON of tool arguments (RFC 8785's rules: sorted keys, no
 * whitespace, ECMAScript number text). Unlike the wire's canonical JSON,
 * arguments may hold non-integer numbers, so they get their own form; only
 * the host computes it, and devices sign the hash it shows them.
 */
export function canonicalArgs(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('arguments must be JSON');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalArgs).join(',')}]`;
  if (isObject(value)) {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalArgs(value[k])}`).join(',')}}`;
  }
  throw new Error('arguments must be JSON');
}

/** `argsSha256` of §17.4: SHA-256 of the canonical arguments, base64url. */
export function mcpArgsSha256(args: unknown): string {
  return sha256B64url(utf8(canonicalArgs(args)));
}

/** A short, bounded summary of the arguments for the Needs you card. */
export function summarizeArgs(args: unknown, max = 300): string {
  const text = canonicalArgs(args);
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
