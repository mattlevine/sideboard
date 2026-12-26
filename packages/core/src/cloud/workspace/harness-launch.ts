import { permissionMode } from '../../agents/types.js';
import type { Autonomy } from '../../types/thread.js';
import { foreignCredentialNames } from '../harnesses.js';
import { isConnectorRoute } from '../sprites/connectors.js';
import type { WorkspaceBoot } from './wire.js';

/**
 * The env and permission mode a cloud harness starts with
 * (docs/system/self-hosted-cloud.md §22.3, §22.5, slices SL0 and SL1); its
 * command line is core's adapter's (cloud-spawn.ts). The agent gets the
 * permission settings the same chat would get on the Mac
 * ({@link permissionMode}); nothing here narrows them.
 */

/** What a test's or the image's replacement harness command is given. */
export type HarnessContext = {
  boot: Pick<WorkspaceBoot, 'autonomy'>;
  /** The launch's env, already shaped by {@link harnessEnv}. */
  env: Record<string, string>;
  checkoutDir: string;
  /** The harness's MCP flags for this launch, and the servers they name (harness-mcp.ts). */
  mcpArgs: string[];
  mcpNames: string[];
};

export type HarnessCommand = (prompt: string, ctx: HarnessContext) => string[];

/**
 * The autonomy a cloud chat's record takes. A workspace created before the
 * boot carried it gets Default permissions, never more.
 */
export function cloudAutonomy(boot: { autonomy?: Autonomy }): Autonomy {
  return boot.autonomy ?? 'default';
}

/**
 * That chat's mode, mapped as the Mac maps it. Plan mode is refused at create
 * (cloud-create.ts), and a cloud chat is never an orchestrator.
 */
export function cloudPermissionMode(boot: { autonomy?: Autonomy }): ReturnType<typeof permissionMode> {
  return permissionMode({ autonomy: cloudAutonomy(boot), planMode: false, sourceType: 'branch' });
}

/** A subscription sign-in loses to any of these (§22.5 row 2): the harness would send or route with them instead. */
const COMPETES_WITH_SUBSCRIPTION = /^(ANTHROPIC_|OPENAI_|CLAUDE_CODE_USE_|CODEX_API_KEY$)/;

/**
 * Whether this line of Claude's stream says the vendor refused the sign-in
 * (§22.3): the turn's result, an API error with 401, or a revoked token. A
 * reply that only mentions 401 has no `is_error`, and a 403 for another reason
 * is not a sign-in's. Measured with 2.1.347 against a fake API.
 */
export function claudeSignInRejected(line: string): boolean {
  if (!line.startsWith('{') || !line.includes('"api_error_')) return false;
  let event: { type?: unknown; is_error?: unknown; api_error_status?: unknown; api_error?: unknown };
  try {
    event = JSON.parse(line);
  } catch {
    return false;
  }
  return event.type === 'result' && event.is_error === true && (event.api_error_status === 401 || event.api_error === 'token_revoked');
}

export function harnessEnv(harness: string, env: Record<string, string>): Record<string, string> {
  const out = { ...env };
  // H0: only this harness's own credential. The host releases a slot item to its harness alone; this is the
  // second check, for a name that arrived another way (an `env` item) and that no project uses for itself.
  for (const name of foreignCredentialNames(harness)) delete out[name];
  if (harness === 'claude') {
    // A repo's settings file must not choose where the credential is sent (§22.3).
    out.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST = '1';
    if (out.CLAUDE_CODE_OAUTH_TOKEN) {
      for (const name of Object.keys(out)) if (COMPETES_WITH_SUBSCRIPTION.test(name)) delete out[name];
    }
  }
  // Codex does not read OPENAI_API_KEY: without this it answers "Not logged in". A key that goes with a
  // base URL Codex is not given (below) stays unnamed, so it is never sent to OpenAI instead.
  if (harness === 'codex' && out.OPENAI_API_KEY && !out.CODEX_API_KEY && (!out.OPENAI_BASE_URL || isConnectorRoute('openai', out.OPENAI_BASE_URL))) out.CODEX_API_KEY = out.OPENAI_API_KEY;
  return out;
}
