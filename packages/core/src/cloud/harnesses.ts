import type { AcpHarnessId, AgentKind } from '../types/thread.js';

/**
 * Every harness a cloud workspace can name, and what each needs there
 * (docs/system/self-hosted-cloud.md §27, slice H0): which adapter runs it,
 * the vault slot its credential travels in, and whether it ships yet. A
 * workspace's chats accept any of them; only the shipped ones run, and the
 * others are refused with the reason (cloudHarnessRefusal).
 */

export const CLOUD_HARNESS_IDS = ['claude', 'codex', 'opencode', 'copilot', 'antigravity', 'cursor', 'brightsy'] as const;
export type CloudHarnessId = (typeof CLOUD_HARNESS_IDS)[number];

export type CloudHarness = {
  id: CloudHarnessId;
  label: string;
  /** The adapter that builds its turns. Copilot and Antigravity are two harnesses of `acp`. */
  agent: AgentKind;
  acpHarness?: AcpHarnessId;
  /** The §27.3 slice that makes it run in the cloud. */
  slice: string;
  /** Why it does not run yet, after the shared sentence. Absent once shipped. */
  waits?: string;
  /**
   * The env names its credential slot may carry: a vault item of kind `harness` bound to this
   * harness is released to this harness's launches and to no other.
   */
  credential: readonly string[];
  /**
   * The names above that a project may also use for its own code (`ANTHROPIC_API_KEY` in an app's
   * tests). An `env` item of that name still reaches every launch, as before H0; a slot item never does.
   * The names not listed here are the harness's alone: no launch of another harness has them.
   */
  shared: readonly string[];
};

export const CLOUD_HARNESSES: Record<CloudHarnessId, CloudHarness> = {
  claude: { id: 'claude', label: 'Claude', agent: 'claude', slice: 'F1', credential: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'], shared: ['ANTHROPIC_API_KEY'] },
  codex: { id: 'codex', label: 'Codex', agent: 'codex', slice: 'F1', credential: ['OPENAI_API_KEY', 'CODEX_API_KEY'], shared: ['OPENAI_API_KEY'] },
  opencode: { id: 'opencode', label: 'OpenCode', agent: 'opencode', slice: 'H1', waits: 'It comes with API-key providers first.', credential: ['OPENCODE_AUTH_CONTENT'], shared: [] },
  copilot: { id: 'copilot', label: 'Copilot CLI', agent: 'acp', acpHarness: 'copilot', slice: 'H2', waits: 'It comes with a fine-grained token made for it.', credential: ['COPILOT_GITHUB_TOKEN'], shared: [] },
  antigravity: { id: 'antigravity', label: 'Antigravity', agent: 'acp', acpHarness: 'antigravity', slice: 'H3', waits: 'It comes with a Gemini API key; its Google sign-in is not built.', credential: ['GEMINI_API_KEY'], shared: ['GEMINI_API_KEY'] },
  cursor: { id: 'cursor', label: 'Cursor', agent: 'cursor', slice: 'H4', waits: 'It needs a real-account test that its store resumes on another machine first.', credential: ['CURSOR_API_KEY'], shared: [] },
  brightsy: { id: 'brightsy', label: 'Brightsy', agent: 'brightsy', slice: 'H5', waits: 'It waits for its sign-in to run without the refresh token.', credential: ['BRIGHTSY_ACCESS_TOKEN', 'BRIGHTSY_ACCOUNT_ID'], shared: ['BRIGHTSY_ACCOUNT_ID'] },
};

/** The agents whose web tools a launch can turn off, so the only ones a sealed automation run may use. */
export const SEALABLE_HARNESSES: ReadonlySet<CloudHarnessId | 'command'> = new Set<CloudHarnessId | 'command'>(['claude', 'codex']);

/** The harnesses that run in the cloud now. A slice adds its harness here, with its own checks. */
export const SHIPPED_HARNESSES: ReadonlySet<CloudHarnessId> = new Set<CloudHarnessId>(['claude', 'codex']);

export function isCloudHarnessId(value: unknown): value is CloudHarnessId {
  return typeof value === 'string' && (CLOUD_HARNESS_IDS as readonly string[]).includes(value);
}

/**
 * Why this harness cannot run in a cloud workspace now, or null. `enabled` is the shipped set; tests
 * pass a wider one to exercise a launch before its slice lands.
 */
export function cloudHarnessRefusal(id: unknown, enabled: ReadonlySet<CloudHarnessId> = SHIPPED_HARNESSES): string | null {
  if (!isCloudHarnessId(id)) return `${typeof id === 'string' && id ? `“${id.slice(0, 40)}”` : 'That agent'} is not an agent Sideboard runs in the cloud.`;
  if (enabled.has(id)) return null;
  const h = CLOUD_HARNESSES[id];
  return `${h.label} does not run in the cloud yet. ${h.waits ?? ''} Until then its chats are read and queued from the phone and run on your Mac.`.replace(/\s+/g, ' ');
}

/** The slot names no project uses for itself: only this harness's launches may hold them. */
export function exclusiveCredentialNames(id: CloudHarnessId): string[] {
  const h = CLOUD_HARNESSES[id];
  return h.credential.filter((n) => !h.shared.includes(n));
}

/** Every name that is another harness's alone, for a launch of `id` to drop from its env. */
export function foreignCredentialNames(id: string): Set<string> {
  const out = new Set<string>();
  for (const other of CLOUD_HARNESS_IDS) if (other !== id) for (const n of exclusiveCredentialNames(other)) out.add(n);
  return out;
}

/** A slot item's owner and name must agree, so a `harness` item cannot carry an arbitrary variable into a launch. */
export function slotAccepts(harness: unknown, name: string): harness is CloudHarnessId {
  return isCloudHarnessId(harness) && CLOUD_HARNESSES[harness].credential.includes(name);
}
