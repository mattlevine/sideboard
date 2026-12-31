/**
 * Supabase's log reads are SQL too, but of its log store, not the database. The
 * cloud bounds them by the limits, not by the query list, so they are not read
 * as database queries.
 */
import type { SourceFile } from './source-model.js';

export const DATABASE_ENDPOINT = '/database/query';
const LOGS_ENDPOINT = 'analytics/endpoints/logs';

const LOG_TABLES =
  'edge_logs|postgres_logs|function_edge_logs|function_logs|auth_logs|auth_audit_logs|storage_logs|realtime_logs|postgrest_logs|supavisor_logs|pgbouncer_logs|pg_upgrade_logs|pg_cron_logs|multigres_logs';
const LOG_SOURCE = new RegExp(`\\b(?:from|join)\\s+\`?(?:${LOG_TABLES})\\b(?!\\s*\\.)`, 'i');
/** A query over one of the log store's own sources, or its one table of them all. */
export const readsLogSource = (text: string): boolean => LOG_SOURCE.test(text) || /\bfrom\s+logs\b[\s\S]*\bsource\s*(=|in\b)/i.test(text);

/** Whether the tokens from `from` to `to` spell either endpoint, themselves or through a name. */
function spelled(file: SourceFile, from: number, to: number): { database: boolean; logs: boolean } {
  const found = { database: false, logs: false };
  const see = (text: string | null) => {
    if (text?.includes(DATABASE_ENDPOINT)) found.database = true;
    if (text?.includes(LOGS_ENDPOINT)) found.logs = true;
  };
  for (let i = from; i < to && i < file.tokens.length; i += 1) {
    const token = file.tokens[i]!;
    if (token.kind === 'name') see(file.lookup(token.text, i));
    for (const piece of token.pieces ?? []) see('text' in piece ? piece.text : piece.name !== null ? file.lookup(piece.name, i) : null);
  }
  return found;
}

/**
 * Which endpoint the request at token `at` goes to: what its own call names,
 * else its function, else its file. `either`: none, or both, so only the text
 * can say.
 */
export function endpointAt(file: SourceFile, at: number): 'database' | 'logs' | 'either' {
  const calls = file.calls
    .flatMap((call) => (call.args.length && call.args.some((a) => at >= a.from && at < a.to) ? [{ from: call.args[0]!.from, to: call.args[call.args.length - 1]!.to }] : []))
    .sort((a, b) => a.to - a.from - (b.to - b.from));
  const fn = file.functionAt(at);
  for (const range of [...calls, ...(fn ? [fn] : []), { from: 0, to: file.tokens.length }]) {
    const found = spelled(file, range.from, range.to);
    if (found.database !== found.logs) return found.logs ? 'logs' : 'database';
    if (found.database) break;
  }
  return 'either';
}

const spells = (file: SourceFile, endpoint: string) => file.tokens.some((t) => t.pieces?.some((p) => 'text' in p && p.text.includes(endpoint)));
export const spellsDatabase = (file: SourceFile): boolean => spells(file, DATABASE_ENDPOINT);
export const spellsLogs = (file: SourceFile): boolean => spells(file, LOGS_ENDPOINT);
