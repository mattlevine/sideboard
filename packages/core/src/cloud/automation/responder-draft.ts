/**
 * What the person types for a responder, and the config it adds up to
 * (docs/system/cloud-automations-responder-setup.md). A tool is a ready-made
 * template with its few fields, or a request written out.
 */
import { ResponderConfigError, type ResponderHostAction, type ResponderHostConfig, type ResponderInForce, type ResponderUndoFind } from './responder-config.js';
import { supabaseAccountBan, supabaseAccountLookup, vercelAddressBlock } from './responder-templates.js';
import type { ResponderConfig, ResponderLookup, ResponderRequest, ResponderValueType } from './responder-types.js';
import { canonicalJson } from '../encoding.js';

export const DEFAULT_RESPONDER_MODEL = 'claude-opus-5-6';

/** A request as typed. An empty body is no body. */
export interface ResponderRequestDraft {
  method: ResponderRequest['method'];
  url: string;
  headers: Record<string, string>;
  body: string;
}

type Caps = { keyName: string; maxPerAlert: number };

export type ResponderToolDraft =
  | (Caps & { kind: 'vercel-block'; maxPerDay: number; projectId: string; teamId: string; hostname: string })
  | (Caps & { kind: 'supabase-ban'; maxPerDay: number; projectRef: string; legacyServiceRole: boolean })
  | (Caps & { kind: 'supabase-account'; projectRef: string; legacyServiceRole: boolean })
  | (Caps & {
      kind: 'action';
      name: string;
      description: string;
      value: ResponderValueType;
      maxPerDay: number;
      run: ResponderRequestDraft;
      /** Null: it cannot be undone. */
      undo: ResponderRequestDraft | null;
      /** Kept from a saved config; the form has no fields for these two. */
      undoFind?: ResponderUndoFind;
      inForce?: ResponderInForce;
    })
  | (Caps & { kind: 'lookup'; name: string; description: string; value: ResponderValueType; run: ResponderRequestDraft });

export interface ResponderKeyDraft {
  /** A new value. Left out keeps the saved one. */
  secret?: string;
  /** The vendor's id of this key, so it is never acted on. */
  vendorId?: string;
  /** `YYYY-MM-DD`. */
  expires: string;
}

export interface ResponderDraft {
  model: string;
  /** `ask` until the person picks `act`. */
  mode: ResponderConfig['mode'];
  maxCallsPerDay: number;
  tools: ResponderToolDraft[];
  protected: { addresses: string[]; accounts: string[]; keys: string[] };
  /** By key name. */
  keys: Record<string, ResponderKeyDraft>;
}

export const blankResponderDraft = (): ResponderDraft => ({
  model: DEFAULT_RESPONDER_MODEL,
  mode: 'ask',
  maxCallsPerDay: 20,
  tools: [],
  protected: { addresses: [], accounts: [], keys: [] },
  keys: {},
});

const text = (value: unknown): string => String(value ?? '').trim();
const lines = (value: unknown): string[] => [...new Set((Array.isArray(value) ? value : []).map(text).filter(Boolean))];

/** JSON is sent compact, so the confirmation shows it on one line. */
function body(typed: string): string | null {
  const raw = text(typed);
  if (!raw) return null;
  try {
    return JSON.stringify(JSON.parse(raw));
  } catch {
    return raw;
  }
}

const request = (draft: ResponderRequestDraft): ResponderRequest => ({
  method: draft?.method,
  url: text(draft?.url),
  headers: { ...draft?.headers },
  body: body(draft?.body),
});

const requestDraft = (run: ResponderRequest): ResponderRequestDraft => ({
  method: run.method,
  url: run.url,
  headers: { ...run.headers },
  body: run.body ?? '',
});

function toolOf(draft: ResponderToolDraft): { action: ResponderHostAction } | { lookup: ResponderLookup } {
  const keyName = text(draft.keyName);
  switch (draft.kind) {
    case 'vercel-block':
      return {
        action: vercelAddressBlock({
          keyName,
          projectId: text(draft.projectId),
          teamId: text(draft.teamId),
          hostname: text(draft.hostname) || undefined,
          maxPerAlert: draft.maxPerAlert,
          maxPerDay: draft.maxPerDay,
        }),
      };
    case 'supabase-ban':
      return {
        action: supabaseAccountBan({
          keyName,
          projectRef: text(draft.projectRef),
          legacyServiceRole: draft.legacyServiceRole === true,
          maxPerAlert: draft.maxPerAlert,
          maxPerDay: draft.maxPerDay,
        }),
      };
    case 'supabase-account':
      return {
        lookup: supabaseAccountLookup({
          keyName,
          projectRef: text(draft.projectRef),
          legacyServiceRole: draft.legacyServiceRole === true,
          maxPerAlert: draft.maxPerAlert,
        }),
      };
    case 'action':
      return {
        action: {
          name: text(draft.name),
          description: text(draft.description),
          value: draft.value,
          keyName,
          maxPerAlert: draft.maxPerAlert,
          maxPerDay: draft.maxPerDay,
          run: request(draft.run),
          undo: draft.undo ? request(draft.undo) : null,
          ...(draft.undoFind && draft.undo ? { undoFind: draft.undoFind } : {}),
          ...(draft.inForce ? { inForce: draft.inForce } : {}),
        },
      };
    case 'lookup':
      return {
        lookup: {
          name: text(draft.name),
          description: text(draft.description),
          value: draft.value,
          keyName,
          maxPerAlert: draft.maxPerAlert,
          run: request(draft.run),
        },
      };
    default:
      throw new ResponderConfigError('a tool is of no known kind');
  }
}

/** Unchecked: `parseResponderSetup` refuses what does not pass. */
export function configFromDraft(draft: ResponderDraft): ResponderHostConfig {
  const tools = (Array.isArray(draft.tools) ? draft.tools : []).map(toolOf);
  return {
    model: text(draft.model),
    mode: draft.mode === 'act' ? 'act' : 'ask',
    maxCallsPerDay: draft.maxCallsPerDay,
    actions: tools.flatMap((t) => ('action' in t ? [t.action] : [])),
    lookups: tools.flatMap((t) => ('lookup' in t ? [t.lookup] : [])),
    protected: {
      addresses: lines(draft.protected?.addresses),
      accounts: lines(draft.protected?.accounts),
      keys: lines(draft.protected?.keys),
    },
  };
}

/**
 * The template that makes exactly this tool, or null. It is read back out of
 * the approved config, so the form never shows more than what was approved.
 */
function templateOf(tool: ResponderHostAction | ResponderLookup, action: boolean): ResponderToolDraft | null {
  const url = tool.run.url;
  const caps = { keyName: tool.keyName, maxPerAlert: tool.maxPerAlert };
  const perDay = action ? (tool as ResponderHostAction).maxPerDay : 0;
  const supabase = /^https:\/\/([a-z0-9]+)\.supabase\.co\//.exec(url)?.[1];
  const legacyServiceRole = 'authorization' in tool.run.headers;
  const candidates: ResponderToolDraft[] = [];
  if (supabase) {
    candidates.push(
      action
        ? { kind: 'supabase-ban', ...caps, maxPerDay: perDay, projectRef: supabase, legacyServiceRole }
        : { kind: 'supabase-account', ...caps, projectRef: supabase, legacyServiceRole },
    );
  }
  const vercel = /^https:\/\/api\.vercel\.com\/v1\/security\/firewall\/config\?projectId=([\w-]+)&teamId=([\w-]+)$/.exec(url);
  if (action && vercel) {
    let hostname = '*';
    try {
      hostname = (JSON.parse(tool.run.body ?? '') as { value: { hostname: string } }).value.hostname;
    } catch {
      // Not the template's body: the comparison below says so.
    }
    candidates.push({ kind: 'vercel-block', ...caps, maxPerDay: perDay, projectId: vercel[1]!, teamId: vercel[2]!, hostname });
  }
  return (
    candidates.find((candidate) => {
      try {
        const made = toolOf(candidate);
        return canonicalJson('action' in made ? made.action : made.lookup) === canonicalJson(tool);
      } catch {
        return false;
      }
    }) ?? null
  );
}

export function toolDraftsOf(config: ResponderHostConfig): ResponderToolDraft[] {
  return [
    ...config.actions.map(
      (a): ResponderToolDraft =>
        templateOf(a, true) ?? {
          kind: 'action',
          name: a.name,
          description: a.description,
          value: a.value,
          keyName: a.keyName,
          maxPerAlert: a.maxPerAlert,
          maxPerDay: a.maxPerDay,
          run: requestDraft(a.run),
          undo: a.undo ? requestDraft(a.undo) : null,
          ...(a.undoFind ? { undoFind: a.undoFind } : {}),
          ...(a.inForce ? { inForce: a.inForce } : {}),
        },
    ),
    ...config.lookups.map(
      (l): ResponderToolDraft =>
        templateOf(l, false) ?? {
          kind: 'lookup',
          name: l.name,
          description: l.description,
          value: l.value,
          keyName: l.keyName,
          maxPerAlert: l.maxPerAlert,
          run: requestDraft(l.run),
        },
    ),
  ];
}
