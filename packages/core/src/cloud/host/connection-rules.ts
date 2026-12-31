import { optionalServiceSpec, type OptionalServiceId } from '../../integrations/optional-services.js';

/**
 * What the cloud host will not carry for a connected Vercel or Supabase account
 * (docs/system/self-hosted-cloud.md §28.4). Pure: it reads a request and says
 * forward or refuse, and what has to be read first. Two sets of rules:
 *
 * - **Nothing deletes or moves a project**, whoever's token the request
 *   carries. A delete goes through only on a route listed here, so one a vendor
 *   adds later is refused until someone has read what it does.
 * - **Nothing hands the sandbox a token or a database password**, on a request
 *   that would go out with the person's connected token: the routes that answer
 *   with one are refused, and the token in an env pull is taken out.
 *
 * Later rules (asking first, taking secrets out of answers, reads only) are
 * more outcomes and hooks on {@link ConnectionVerdict}, not another layer.
 */

export type ConnectionRequest = {
  service: OptionalServiceId;
  method: string;
  /** The vendor path as sent, without the query. */
  path: string;
  query: URLSearchParams;
  /** It carries the connection's placeholder: it would go out with the person's token. */
  shared: boolean;
};

/** A GET to the same vendor with the credential the request would use. */
export type VendorRead = (path: string) => Promise<{ status: number; body: unknown }>;

export type ConnectionVerdict =
  | { kind: 'refuse'; reason: string }
  | {
      kind: 'forward';
      /** Judges the JSON body before anything is sent: a string refuses the request. */
      body?: (json: unknown) => string | null;
      /** Asks the vendor something before anything is sent: a string refuses the request. */
      first?: (read: VendorRead) => Promise<string | null>;
      /** Rewrites a successful JSON answer before the sandbox sees it. */
      answer?: (json: unknown) => unknown;
    };

const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const READS = new Set(['GET', 'HEAD', 'OPTIONS']);

const NOT_PLAIN = 'the path is not in its plain form';
const NO_DELETE = 'your cloud cannot delete a project, team or account';
const NO_MOVE = 'your cloud cannot move a project to someone else';
const NO_TOKEN = 'that would put a token in the workspace';
const NO_PASSWORD = 'that would put a database password in the workspace';

/**
 * The path's segments, read the two ways a server might: split then decoded, and
 * decoded then split (an encoded slash). Lower case, and empty segments dropped,
 * as a forgiving router reads them. Null for anything a server could read as a
 * third way: a rule that holds for both readings holds for what is sent.
 */
export function pathForms(path: string): [string[], string[]] | null {
  if (!path.startsWith('/') || !/^[\x21-\x7e]*$/.test(path) || /[\\#;?]/.test(path)) return null;
  // A broken escape, or one that decodes to `%`, `#`, `?`, `;`, `\` or a control character.
  if (/%(?![0-9a-f]{2})/i.test(path) || /%(25|23|3f|3b|5c|[01][0-9a-f]|7f)/i.test(path)) return null;
  const clean = (segments: string[]) => segments.filter(Boolean).map((s) => s.toLowerCase());
  try {
    const forms: [string[], string[]] = [clean(path.split('/').map(decodeURIComponent)), clean(decodeURIComponent(path).split('/'))];
    return forms.some((f) => f.some((s) => s === '.' || s === '..')) ? null : forms;
  } catch {
    return null;
  }
}

/** `*` is one segment; a last `**` is one or more. */
function matches(segments: string[], pattern: string): boolean {
  const parts = pattern.split('/');
  const rest = parts.at(-1) === '**';
  if (rest ? segments.length < parts.length : segments.length !== parts.length) return false;
  return parts.every((p, i) => p === '*' || p === '**' || p === segments[i]);
}

const any = (segments: string[], patterns: readonly string[]) => patterns.some((p) => matches(segments, p));

/** Vercel routes with their version (and the old `api`, `now`) taken off. */
function vercelRoute(segments: string[]): string[] {
  const at = segments.findIndex((s) => !/^(api|now|v\d+)$/.test(s));
  return at < 0 ? [] : segments.slice(at);
}

/** Supabase's Management API is `/v1` and `/v2`; anything else (`/platform`) is its dashboard's. */
function supabaseRoute(segments: string[]): string[] | null {
  return segments[0] === 'v1' || segments[0] === 'v2' ? segments.slice(1) : null;
}

/** Every delete Vercel may be asked for. None of these removes a project, a team or an account. */
const VERCEL_DELETES = [
  'access-groups/*',
  'access-groups/*/projects/*',
  'ai-gateway/**',
  'aliases/*',
  'artifacts',
  'bulk-redirects',
  'certs/*',
  'connect/connectors/**',
  'connect/networks/*',
  'deployments/*',
  'dev-tunnel/aliases/*',
  'domains/*',
  'domains/*/records/*',
  'drains/*',
  'drives/**',
  'edge-config/**',
  'env',
  'global-config/**',
  'installations/*/resources/*/experimentation/items/*',
  'integrations/log-drains/*',
  'kms/**',
  'log-drains/*',
  'networking/**',
  'observability/metrics/metadata',
  'organizations/*/dsync/groups/*',
  'perimeters/*',
  'projects/*/alias',
  'projects/*/avatar',
  'projects/*/checks/*',
  'projects/*/custom-environments/*',
  'projects/*/deploy-hooks/*',
  'projects/*/domains/*',
  'projects/*/env',
  'projects/*/env/*',
  // Takes back a scheduled deletion (`vercel project keep`).
  'projects/*/expiration',
  'projects/*/feature-flags/**',
  'projects/*/link',
  'projects/*/members/*',
  'projects/*/protection-bypass',
  'projects/*/rolling-release/config',
  'projects/*/routes',
  'sandboxes/**',
  'security/**',
  'storage/stores/*/connections',
  'storage/stores/*/connections/*',
  'storage/stores/blob/*',
  'teams/*/invites/*',
  'teams/*/members/*',
  'teams/*/microfrontends/*',
  'teams/*/request/*',
  'toolbar/**',
  // A token, not an account: the shared one's own revoke is refused below.
  'user/tokens/*',
  'vcr/repository/**',
  'webhooks/*',
] as const;

/** Every delete Supabase may be asked for (`branches/*` is checked first: see {@link notAProject}). */
const SUPABASE_DELETES = [
  'branches/*',
  'organizations/*/members/**',
  'organizations/*/webhooks/**',
  'projects/*/analytics/**',
  'projects/*/api-keys/*',
  'projects/*/billing/addons/*',
  'projects/*/branches',
  'projects/*/claim-token',
  'projects/*/cli/login-role',
  'projects/*/compute/*',
  'projects/*/config/**',
  'projects/*/custom-hostname',
  'projects/*/database/**',
  'projects/*/environments/**',
  'projects/*/functions',
  'projects/*/functions/*',
  'projects/*/network-bans',
  'projects/*/notebooks/*',
  'projects/*/private-link/**',
  'projects/*/secrets',
  'projects/*/vanity-subdomain',
  'projects/*/warehouse',
  'projects/*/webhooks/**',
] as const;

/** Why this reading of the request would delete or move a project, or null. */
function destroys(service: OptionalServiceId, method: string, segments: string[]): string | null {
  const route = service === 'vercel' ? vercelRoute(segments) : supabaseRoute(segments);
  if (!route) return `${optionalServiceSpec(service).label}’s dashboard API is not open to your cloud`;
  if (READS.has(method)) return null;
  const moves = route.some((s) => s.startsWith('transfer'));
  if (service === 'vercel') {
    // Uninstalling an integration deletes what it made, a Supabase project among them.
    if (route.includes('uninstall')) return NO_DELETE;
    if (route.includes('projects') && moves) return NO_MOVE;
    if (method === 'DELETE') return any(route, VERCEL_DELETES) ? null : NO_DELETE;
    if (matches(route, 'projects/*/expiration')) return NO_DELETE;
    return null;
  }
  // A preview of a transfer moves nothing.
  if (moves && (route[0] === 'projects' || route[0] === 'organizations') && route.at(-1) !== 'previews') return NO_MOVE;
  if (method === 'DELETE') return any(route, SUPABASE_DELETES) ? null : NO_DELETE;
  // A claim token hands a project to whoever holds it.
  if (route.includes('claim-token') || route.includes('project-claim')) return NO_MOVE;
  return null;
}

/** Calls Vercel answers with a token it has just made. */
const VERCEL_TOKEN_WRITES = [
  'connect/token/**',
  'installations/*/credentials/**',
  'integrations/resources/*/token',
  'integrations/sso/token',
  'kms/issuers/*/sign/token',
  'projects/*/token',
  'projects/traces/session',
] as const;
const VERCEL_TOKEN_READS = ['edge-config/*/token', 'edge-config/*/token/**', 'edge-config/*/tokens', 'global-config/*/token', 'global-config/*/token/**', 'global-config/*/tokens'] as const;

/** A project's env as Vercel sends it to be pulled holds a token to act as that project. */
function withoutOidcToken(json: unknown, depth = 0): unknown {
  if (!json || typeof json !== 'object' || depth > 8) return json;
  if (Array.isArray(json)) return json.map((v) => withoutOidcToken(v, depth + 1));
  return Object.fromEntries(Object.entries(json).flatMap(([k, v]) => (k.toUpperCase() === 'VERCEL_OIDC_TOKEN' ? [] : [[k, withoutOidcToken(v, depth + 1)]])));
}

/** Why the answer would hold a token or a database password, or null. */
function handsOver(service: OptionalServiceId, method: string, segments: string[]): string | null {
  const route = (service === 'vercel' ? vercelRoute(segments) : supabaseRoute(segments)) ?? [];
  const writes = !READS.has(method);
  if (service === 'vercel') {
    // The delete is `vercel logout`: it would end the person's own token, the Mac's with it.
    if (writes && (matches(route, 'user/tokens') || matches(route, 'user/tokens/*'))) return method === 'DELETE' ? 'that would revoke your Vercel token' : NO_TOKEN;
    if (method === 'DELETE') return null;
    // Edge Config's read tokens come back from a read too.
    if (any(route, VERCEL_TOKEN_READS)) return NO_TOKEN;
    if (!writes) return null;
    if (route[0] === 'login' || route[0] === 'oauth' || route[0] === 'anonymous' || route[0] === 'api-keys') return NO_TOKEN;
    return any(route, VERCEL_TOKEN_WRITES) ? NO_TOKEN : null;
  }
  if (writes && method !== 'DELETE' && (route[0] === 'oauth' || matches(route, 'projects/*/oauth/**'))) return NO_TOKEN;
  if (writes && method !== 'DELETE' && any(route, ['projects/*/cli/login-role', 'projects/*/database/password'])) return NO_PASSWORD;
  // A branch's details carry its database password and JWT secret.
  if (!writes && matches(route, 'branches/*')) return NO_PASSWORD;
  return null;
}

/** A body that would schedule a project's own deletion: `expiration`, at any depth. */
function schedulesDeletion(json: unknown, depth = 0): boolean {
  if (!json || typeof json !== 'object' || depth > 8) return false;
  return Object.entries(json).some(([key, value]) => key.toLowerCase() === 'expiration' || schedulesDeletion(value, depth + 1));
}

/** An integration's installation or a resource of one (a database among them), uninstalled by its status. */
function uninstalls(json: unknown): boolean {
  return String((json as { status?: unknown } | null | undefined)?.status).toLowerCase() === 'uninstalled';
}

/** `mode: link` moves a team that exists under a Marketplace organization. */
function linksTeam(json: unknown): boolean {
  return String((json as { mode?: unknown } | null | undefined)?.mode).toLowerCase() === 'link';
}

/**
 * A branch is deleted by its ref or id, and the default one's is the project
 * itself. Forwarded only when the database behind it is not one of the
 * account's projects; anything the host cannot find out refuses it.
 */
function notAProject(branch: string): (read: VendorRead) => Promise<string | null> {
  return async (read) => {
    const unsure = 'the host could not tell that this is not a project’s own database';
    const detail = await read(`/v1/branches/${encodeURIComponent(branch)}`);
    const ref = (detail.body as { ref?: unknown } | null)?.ref;
    if (detail.status !== 200 || typeof ref !== 'string' || !ref) return unsure;
    const listed = await read('/v1/projects');
    if (listed.status !== 200 || !Array.isArray(listed.body)) return unsure;
    const mine = new Set((listed.body as { id?: unknown; ref?: unknown }[]).flatMap((p) => [p?.id, p?.ref]).filter((v): v is string => typeof v === 'string').map((v) => v.toLowerCase()));
    return mine.has(ref.toLowerCase()) || mine.has(branch.toLowerCase()) ? NO_DELETE : null;
  };
}

export function judgeConnection(request: ConnectionRequest): ConnectionVerdict {
  const { service, method, path, query, shared } = request;
  const refuse = (reason: string): ConnectionVerdict => ({ kind: 'refuse', reason });
  if (!METHODS.has(method)) return refuse('that method is not carried');
  if ([...query.keys()].some((k) => k.toLowerCase() === '_method')) return refuse(NOT_PLAIN);
  const forms = pathForms(path);
  // eslint-disable-next-line no-control-regex
  if (!forms || (!READS.has(method) && forms.some((f) => f.some((s) => /[^\x00-\x7f]/.test(s))))) return refuse(NOT_PLAIN);
  for (const segments of forms) {
    const why = destroys(service, method, segments) ?? (shared ? handsOver(service, method, segments) : null);
    if (why) return refuse(why);
  }
  const verdict: Extract<ConnectionVerdict, { kind: 'forward' }> = { kind: 'forward' };
  /** What the body must not say; every reading of the path adds its own. */
  const checks: ((json: unknown) => string | null)[] = [];
  for (const segments of forms) {
    if (service === 'vercel') {
      const route = vercelRoute(segments);
      // A new project can be given a date to delete itself, and so might an old one.
      const writes = !READS.has(method) && method !== 'DELETE';
      if (writes && (matches(route, 'projects') || matches(route, 'projects/*'))) checks.push((json) => (schedulesDeletion(json) ? NO_DELETE : null));
      if (writes && (matches(route, 'installations/*') || matches(route, 'installations/*/resources/*'))) checks.push((json) => (uninstalls(json) ? NO_DELETE : null));
      if (writes && matches(route, 'organizations/*/teams')) checks.push((json) => (linksTeam(json) ? NO_MOVE : null));
      if (shared && matches(route, 'env/pull/**')) verdict.answer = (json) => withoutOidcToken(json);
    } else {
      const route = supabaseRoute(segments)!;
      if (method === 'DELETE' && matches(route, 'branches/*')) verdict.first = notAProject(route[1]!);
    }
  }
  if (checks.length > 0) verdict.body = (json) => checks.map((check) => check(json)).find((why) => why !== null) ?? null;
  return verdict;
}
