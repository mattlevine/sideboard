import type { ResponderDraft, ResponderRequestDraft, ResponderToolDraft } from '@sideboard-ai/core';

/** The name the model key is kept under. */
export const MODEL_KEY = 'ANTHROPIC_API_KEY';

export type ToolKind = ResponderToolDraft['kind'];

export const TOOL_KINDS: Array<[ToolKind, string]> = [
  ['vercel-block', 'Block an address (Vercel firewall)'],
  ['supabase-ban', 'Ban an account (Supabase Auth)'],
  ['supabase-account', 'Look up an account (Supabase Auth)'],
  ['action', 'Custom action'],
  ['lookup', 'Custom lookup'],
];

export interface RequestForm {
  method: ResponderRequestDraft['method'];
  url: string;
  /** `Name: value`, one per line. */
  headers: string;
  body: string;
}

export interface ToolForm {
  /** For React; never sent. */
  uid: number;
  kind: ToolKind;
  keyName: string;
  maxPerAlert: string;
  maxPerDay: string;
  projectId: string;
  teamId: string;
  hostname: string;
  projectRef: string;
  legacyServiceRole: boolean;
  name: string;
  description: string;
  value: 'address' | 'account' | 'key';
  run: RequestForm;
  canUndo: boolean;
  undo: RequestForm;
  undoFind: Extract<ResponderToolDraft, { kind: 'action' }>['undoFind'];
  inForce: Extract<ResponderToolDraft, { kind: 'action' }>['inForce'];
}

export interface KeyForm {
  secret: string;
  vendorId: string;
  expires: string;
}

export interface ResponderForm {
  model: string;
  mode: ResponderDraft['mode'];
  maxCallsPerDay: string;
  tools: ToolForm[];
  addresses: string;
  accounts: string;
  protectedKeys: string;
  keys: Record<string, KeyForm>;
}

export const blankKey: KeyForm = { secret: '', vendorId: '', expires: '' };

let uid = 0;

const blankRequest = (method: RequestForm['method']): RequestForm => ({
  method,
  url: '',
  headers: 'authorization: Bearer {key}',
  body: '',
});

const DEFAULT_KEY: Record<ToolKind, string> = {
  'vercel-block': 'VERCEL_FIREWALL_TOKEN',
  'supabase-ban': 'SUPABASE_SECRET_KEY',
  'supabase-account': 'SUPABASE_SECRET_KEY',
  action: '',
  lookup: '',
};

const CAPS: Record<ToolKind, [perAlert: number, perDay: number]> = {
  'vercel-block': [3, 10],
  'supabase-ban': [1, 5],
  'supabase-account': [5, 0],
  action: [1, 5],
  lookup: [5, 0],
};

export function newTool(kind: ToolKind): ToolForm {
  return {
    uid: ++uid,
    kind,
    keyName: DEFAULT_KEY[kind],
    maxPerAlert: String(CAPS[kind][0]),
    maxPerDay: String(CAPS[kind][1]),
    projectId: '',
    teamId: '',
    hostname: '*',
    projectRef: '',
    legacyServiceRole: false,
    name: '',
    description: '',
    value: 'address',
    run: blankRequest(kind === 'lookup' ? 'GET' : 'POST'),
    canUndo: false,
    undo: blankRequest('POST'),
    undoFind: undefined,
    inForce: undefined,
  };
}

const requestForm = (r: ResponderRequestDraft): RequestForm => ({
  method: r.method,
  url: r.url,
  headers: Object.entries(r.headers)
    .map(([name, value]) => `${name}: ${value}`)
    .join('\n'),
  body: r.body,
});

function headers(text: string): Record<string, string> {
  return Object.fromEntries(
    text
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const at = line.indexOf(':');
        // A line with no colon stays whole, so the app says what is wrong with it.
        return at < 0 ? [line, ''] : [line.slice(0, at).trim(), line.slice(at + 1).trim()];
      }),
  );
}

const requestDraft = (r: RequestForm): ResponderRequestDraft => ({
  method: r.method,
  url: r.url.trim(),
  headers: headers(r.headers),
  body: r.body,
});

function toolForm(tool: ResponderToolDraft): ToolForm {
  const form = newTool(tool.kind);
  form.keyName = tool.keyName;
  form.maxPerAlert = String(tool.maxPerAlert);
  if ('maxPerDay' in tool) form.maxPerDay = String(tool.maxPerDay);
  if (tool.kind === 'vercel-block') {
    return { ...form, projectId: tool.projectId, teamId: tool.teamId, hostname: tool.hostname };
  }
  if (tool.kind === 'supabase-ban' || tool.kind === 'supabase-account') {
    return { ...form, projectRef: tool.projectRef, legacyServiceRole: tool.legacyServiceRole };
  }
  const written = { ...form, name: tool.name, description: tool.description, value: tool.value, run: requestForm(tool.run) };
  if (tool.kind === 'lookup') return written;
  return {
    ...written,
    canUndo: !!tool.undo,
    undo: tool.undo ? requestForm(tool.undo) : form.undo,
    undoFind: tool.undoFind,
    inForce: tool.inForce,
  };
}

function toolDraft(t: ToolForm): ResponderToolDraft {
  const caps = { keyName: t.keyName.trim(), maxPerAlert: Number(t.maxPerAlert) };
  const maxPerDay = Number(t.maxPerDay);
  const written = { name: t.name.trim(), description: t.description.trim(), value: t.value, run: requestDraft(t.run) };
  switch (t.kind) {
    case 'vercel-block':
      return { kind: t.kind, ...caps, maxPerDay, projectId: t.projectId.trim(), teamId: t.teamId.trim(), hostname: t.hostname.trim() };
    case 'supabase-ban':
      return { kind: t.kind, ...caps, maxPerDay, projectRef: t.projectRef.trim(), legacyServiceRole: t.legacyServiceRole };
    case 'supabase-account':
      return { kind: t.kind, ...caps, projectRef: t.projectRef.trim(), legacyServiceRole: t.legacyServiceRole };
    case 'action':
      return {
        kind: t.kind,
        ...caps,
        ...written,
        maxPerDay,
        undo: t.canUndo ? requestDraft(t.undo) : null,
        ...(t.canUndo && t.undoFind ? { undoFind: t.undoFind } : {}),
        ...(t.inForce ? { inForce: t.inForce } : {}),
      };
    default:
      return { kind: 'lookup', ...caps, ...written };
  }
}

/** The model key and each key a tool names. */
export const keyNames = (form: ResponderForm): string[] => [
  ...new Set([MODEL_KEY, ...form.tools.map((t) => t.keyName.trim()).filter(Boolean)]),
];

export function responderForm(draft: ResponderDraft): ResponderForm {
  return {
    model: draft.model,
    mode: draft.mode,
    maxCallsPerDay: String(draft.maxCallsPerDay),
    tools: draft.tools.map(toolForm),
    addresses: draft.protected.addresses.join('\n'),
    accounts: draft.protected.accounts.join('\n'),
    protectedKeys: draft.protected.keys.join('\n'),
    keys: Object.fromEntries(
      Object.entries(draft.keys).map(([name, k]) => [name, { secret: '', vendorId: k.vendorId ?? '', expires: k.expires }]),
    ),
  };
}

const entries = (text: string) => text.split(/[\s,]+/).filter(Boolean);

/** The app checks every value again. */
export function responderDraft(form: ResponderForm): ResponderDraft {
  return {
    model: form.model.trim(),
    mode: form.mode,
    maxCallsPerDay: Number(form.maxCallsPerDay),
    tools: form.tools.map(toolDraft),
    protected: { addresses: entries(form.addresses), accounts: entries(form.accounts), keys: entries(form.protectedKeys) },
    keys: Object.fromEntries(
      keyNames(form).map((name) => {
        const k = form.keys[name] ?? blankKey;
        return [
          name,
          {
            ...(k.secret.trim() ? { secret: k.secret.trim() } : {}),
            ...(k.vendorId.trim() ? { vendorId: k.vendorId.trim() } : {}),
            expires: k.expires,
          },
        ];
      }),
    ),
  };
}
