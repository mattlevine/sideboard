import { httpFetch } from '../http/fetch.js';
import {
  loadAppSettings,
  saveAppSettings,
  type AppSettings,
  type IntegrationsSettings,
} from '../store/app-settings.js';
import { stampEnvRevisions } from '../store/env-revisions.js';

/**
 * Settings → Connectors CLI tokens. PostHog and Sentry were removed
 * (2026-12-13): register their official MCP under Settings → Connectors →
 * MCP servers instead (docs/system/architecture.md, Registered MCP servers).
 */
export const OPTIONAL_SERVICE_IDS = ['vercel', 'supabase'] as const;

export type OptionalServiceId = (typeof OPTIONAL_SERVICE_IDS)[number];

export interface OptionalServiceSpec {
  id: OptionalServiceId;
  label: string;
  /** One-line why / when to turn this on. */
  hint: string;
  tokenPlaceholder: string;
  tokenDocs: string;
  /** Env key injected into worktree agent runs when connected. */
  envKey: string;
  /** Official CLI agents use (`vercel`, `supabase`). */
  cli: string;
  /** npm package for Settings → Connectors **Install CLI** (`npm i -g`). */
  npmPackage: string;
}

export const OPTIONAL_SERVICES: readonly OptionalServiceSpec[] = [
  {
    id: 'vercel',
    label: 'Vercel',
    hint: 'Deploys and project settings. Agents use the `vercel` CLI (`VERCEL_TOKEN`).',
    tokenPlaceholder: 'token from vercel.com/account/tokens',
    tokenDocs: 'https://vercel.com/account/tokens',
    envKey: 'VERCEL_TOKEN',
    cli: 'vercel',
    npmPackage: 'vercel',
  },
  {
    id: 'supabase',
    label: 'Supabase',
    hint: 'Database and project management. Agents use the `supabase` CLI (`SUPABASE_ACCESS_TOKEN`).',
    tokenPlaceholder: 'sbp_…',
    tokenDocs: 'https://supabase.com/dashboard/account/tokens',
    envKey: 'SUPABASE_ACCESS_TOKEN',
    cli: 'supabase',
    npmPackage: 'supabase',
  },
];

export function optionalServiceSpec(id: OptionalServiceId): OptionalServiceSpec {
  const spec = OPTIONAL_SERVICES.find((s) => s.id === id);
  if (!spec) throw new Error(`Unknown optional service: ${id}`);
  return spec;
}

export function isOptionalServiceId(value: unknown): value is OptionalServiceId {
  return (
    typeof value === 'string' &&
    (OPTIONAL_SERVICE_IDS as readonly string[]).includes(value)
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function firstString(record: Record<string, unknown> | null, keys: string[]): string {
  if (!record) return '';
  for (const key of keys) {
    const value = asString(record[key]);
    if (value) return value;
  }
  return '';
}

async function readJson(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text.trim()) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

async function authorizedGet(url: string, token: string): Promise<unknown> {
  const res = await httpFetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    },
  });
  const body = await readJson(res);
  if (!res.ok) {
    const record = asRecord(body);
    const message =
      firstString(record, ['message', 'error', 'error_description', 'detail']) ||
      (typeof body === 'string' ? body.trim().slice(0, 160) : '');
    throw new Error(
      message
        ? `${res.status}: ${message}`
        : `Request failed (${res.status})`,
    );
  }
  return body;
}

export async function verifyOptionalService(input: {
  id: OptionalServiceId;
  token: string;
}): Promise<{ viewerName: string }> {
  const token = input.token.trim();
  if (!token) throw new Error('A token is required');
  const spec = optionalServiceSpec(input.id);

  try {
    if (input.id === 'vercel') {
      const body = asRecord(await authorizedGet('https://api.vercel.com/v2/user', token));
      const user = asRecord(body?.user) ?? body;
      const name =
        firstString(user, ['username', 'name', 'email']) || 'Vercel user';
      return { viewerName: name };
    }

    const body = await authorizedGet('https://api.supabase.com/v1/organizations', token);
    const list = Array.isArray(body) ? body : [];
    const first = asRecord(list[0]);
    const name = firstString(first, ['name', 'slug']) || 'Supabase';
    return { viewerName: list.length > 1 ? `${name} +${list.length - 1}` : name };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `${spec.label} rejected this token. ${detail} Create a token at ${spec.tokenDocs}`,
    );
  }
}

function applyConnection(
  integrations: IntegrationsSettings,
  id: OptionalServiceId,
  input: { token: string; viewerName?: string },
): void {
  if (id === 'vercel') {
    integrations.vercelToken = input.token;
    if (input.viewerName) integrations.vercelViewerName = input.viewerName.slice(0, 120);
    return;
  }
  integrations.supabaseAccessToken = input.token;
  if (input.viewerName) integrations.supabaseViewerName = input.viewerName.slice(0, 120);
}

function clearConnection(integrations: IntegrationsSettings, id: OptionalServiceId): void {
  if (id === 'vercel') {
    delete integrations.vercelToken;
    delete integrations.vercelViewerName;
    return;
  }
  delete integrations.supabaseAccessToken;
  delete integrations.supabaseViewerName;
}

/** The cloud's name for a connected token, and the key of its local revision (cloud/connection-item.ts). */
export const connectionItemId = (id: OptionalServiceId): string => `connector:${id}`;

/** A new revision before the token changes, so the cloud outbox never takes the new one for the one it queued. */
const stampRevision = (id: OptionalServiceId): void => stampEnvRevisions([connectionItemId(id)]);

const changeListeners = new Set<() => void>();

/** Told after each Connect and Disconnect: the desktop's cloud client sends or takes back the token. */
export function onOptionalServicesChanged(listener: () => void): () => void {
  changeListeners.add(listener);
  return () => void changeListeners.delete(listener);
}

function saveAndTell(settings: AppSettings): AppSettings {
  const saved = saveAppSettings(settings);
  for (const listener of changeListeners) listener();
  return saved;
}

/** Verify a token and persist it (vaulted). */
export async function connectOptionalService(input: {
  id: OptionalServiceId;
  token: string;
}): Promise<AppSettings> {
  if (!isOptionalServiceId(input.id)) {
    throw new Error('Unknown optional service');
  }
  const verified = await verifyOptionalService(input);
  const current = loadAppSettings();
  const integrations: IntegrationsSettings = { ...current.integrations };
  applyConnection(integrations, input.id, {
    token: input.token.trim(),
    viewerName: verified.viewerName,
  });
  stampRevision(input.id);
  return saveAndTell({ ...current, integrations });
}

/** Clear a stored optional-service token. Does not revoke remotely. */
export function disconnectOptionalService(id: OptionalServiceId): AppSettings {
  if (!isOptionalServiceId(id)) {
    throw new Error('Unknown optional service');
  }
  const current = loadAppSettings();
  const integrations: IntegrationsSettings = { ...current.integrations };
  clearConnection(integrations, id);
  stampRevision(id);
  return saveAndTell({ ...current, integrations });
}

export function optionalServiceConnected(
  id: OptionalServiceId,
  integrations: IntegrationsSettings,
): boolean {
  if (id === 'vercel') return Boolean(integrations.vercelToken?.trim());
  return Boolean(integrations.supabaseAccessToken?.trim());
}

export function connectedOptionalServices(
  integrations: IntegrationsSettings,
): OptionalServiceSpec[] {
  return OPTIONAL_SERVICES.filter((spec) => optionalServiceConnected(spec.id, integrations));
}

/** Whether each connector CLI is on PATH. Omit a key when status was not checked. */
export type OptionalCliPresence = Partial<Record<OptionalServiceId, boolean>>;

function cliPresencePhrase(spec: OptionalServiceSpec, cli?: OptionalCliPresence): string {
  if (!cli || !(spec.id in cli)) return '';
  return cli[spec.id]
    ? ' (installed)'
    : ' (not installed — ask the user to press Install CLI in Settings → Connectors)';
}

const AUTH_CAUTION =
  'If a Vercel or Supabase MCP needsAuth, is unauthorized, or failed to start, ignore it and use the CLI; do not sign in to it. Use the Claude connector only when this connection is not set or the CLI call fails.';

/**
 * Fresh-session playbook: use the official CLI with the injected token.
 * Do not add vendor MCPs for these optional services.
 */
export function formatOptionalServicesDirective(
  integrations: IntegrationsSettings,
  cli?: OptionalCliPresence,
): string | null {
  const connected = connectedOptionalServices(integrations);
  if (connected.length === 0) return null;
  const lines = [
    'Connectors (CLI tokens are already in this process env):',
    ...connected.map(
      (spec) =>
        `- ${spec.label}: use \`${spec.cli}\` (\`${spec.envKey}\`)${cliPresencePhrase(spec, cli)}. Do not add a ${spec.label} MCP.`,
    ),
    AUTH_CAUTION,
    'Do not add a vendor MCP. For a missing binary, ask the user to press Install CLI in Settings → Connectors. Write bulky CLI output to `.context/cli/` and read a slice.',
  ];
  return lines.join('\n');
}

/** Short resume reminder when at least one optional service is connected. */
export function formatOptionalServicesReminder(
  integrations: IntegrationsSettings,
  cli?: OptionalCliPresence,
): string | null {
  const connected = connectedOptionalServices(integrations);
  if (connected.length === 0) return null;
  const bits = connected
    .map((spec) => `${spec.label}: \`${spec.cli}\`${cliPresencePhrase(spec, cli)}`)
    .join('. ');
  return `Connectors: CLI tokens are in this process. ${bits}. Use the CLI, not a vendor MCP that needsAuth. Do not add vendor MCPs. CLI dumps go in \`.context/cli/\`; read a slice.`;
}

/** `which` for connected CLI connectors. Skips `npm prefix -g`. */
async function connectedCliPresence(
  integrations: IntegrationsSettings,
): Promise<OptionalCliPresence | undefined> {
  const ids = connectedOptionalServices(integrations).map((spec) => spec.id);
  if (ids.length === 0) return undefined;
  try {
    const { optionalCliPresence } = await import('./optional-cli.js');
    return await optionalCliPresence(ids);
  } catch {
    return undefined;
  }
}

/** Fresh-session playbook plus installed-CLI hints. Safe to call on every turn. */
export async function formatOptionalServicesDirectiveForTurn(
  integrations: IntegrationsSettings,
): Promise<string | null> {
  return formatOptionalServicesDirective(integrations, await connectedCliPresence(integrations));
}

/** Resume reminder plus installed-CLI hints. Safe to call on every turn. */
export async function formatOptionalServicesReminderForTurn(
  integrations: IntegrationsSettings,
): Promise<string | null> {
  return formatOptionalServicesReminder(integrations, await connectedCliPresence(integrations));
}
