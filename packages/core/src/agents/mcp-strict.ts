/**
 * What the cloud's MCP broker lets through besides a judged `tools/call`
 * (docs/system/self-hosted-cloud.md §2.6, §25.3). Only a POST body is judged,
 * so no other method may carry one; and a launch held to the strict rule (its
 * workspace taken over from a silent Mac) may send only MCP's own reads.
 */

/** Streamable HTTP's methods: POST sends, GET listens, DELETE ends the session. */
export const MCP_HTTP_METHODS = new Set(['POST', 'GET', 'HEAD', 'DELETE']);

/** MCP methods that change nothing on a server. `tools/call` is decided on its own. */
const READS = new Set([
  'initialize',
  'ping',
  'tools/list',
  'tools/call',
  'resources/list',
  'resources/read',
  'resources/templates/list',
  'resources/subscribe',
  'resources/unsubscribe',
  'prompts/list',
  'prompts/get',
  'completion/complete',
  'logging/setLevel',
  'tasks/list',
  'tasks/get',
  'tasks/result',
]);

/** The first method a strict launch may not send, or null. A message with no method answers the server's own request. */
export function strictlyRefusedMethod(parsed: unknown): string | null {
  for (const m of Array.isArray(parsed) ? parsed : [parsed]) {
    const method = (m as { method?: unknown } | null)?.method;
    if (method === undefined) continue;
    if (typeof method !== 'string' || !(READS.has(method) || method.startsWith('notifications/'))) return String(method).slice(0, 64);
  }
  return null;
}
