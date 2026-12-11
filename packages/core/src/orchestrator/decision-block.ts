import type { AgentBlock, AgentDecisionField } from '../types/agent-block.js';
import type { MessagePart } from '../types/thread.js';

const MAX_AGENT_BLOCK_REASON = 240;

function clampBlockReason(raw: string): string {
  const text = raw.replace(/\s+/g, ' ').trim();
  if (!text) return 'Waiting on a decision';
  if (text.length <= MAX_AGENT_BLOCK_REASON) return text;
  return `${text.slice(0, MAX_AGENT_BLOCK_REASON - 1)}…`;
}

function makeAgentBlock(source: 'decision', reason: string, at?: string): AgentBlock {
  return { source, reason: clampBlockReason(reason), at: at ?? new Date().toISOString() };
}

const MAX_DECISION_FIELDS = 6;
const MAX_DECISION_OPTIONS = 6;

export function decisionIdentity(block: AgentBlock | null | undefined): string {
  const decision = block?.decision;
  if (!decision) return '';
  const fields = (decision.fields ?? [])
    .map((field) =>
      [
        field.name,
        field.label,
        field.type ?? '',
        field.required ? '1' : '0',
        field.value ?? '',
        (field.options ?? []).join('\u0002'),
      ].join('\u0001'),
    )
    .join('\u0003');
  return [
    decision.kind,
    decision.id,
    decision.title,
    decision.mode ?? '',
    decision.summary ?? '',
    fields,
    (decision.omitted ?? []).join('\u0002'),
  ].join('\u0001');
}

function presentToolKind(name: string | undefined): 'artifact' | 'schema' | null {
  const short = (name ?? '').split('__').pop() ?? '';
  if (/^present_artifact$/i.test(short)) return 'artifact';
  if (/^present_schema$/i.test(short)) return 'schema';
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function oneLine(value: string, max: number): string {
  const text = value.replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

/** Plain text for the Needs you row. The full document stays off the block. */
function decisionExcerpt(content: string): string {
  const stripped = content
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');
  return oneLine(stripped, 180);
}

function fieldLabel(name: string, spec: Record<string, unknown>): string {
  const title = str(spec.title).trim();
  if (title) return oneLine(title, 40);
  const spaced = name
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .trim();
  if (!spaced) return 'Field';
  return oneLine(spaced.charAt(0).toUpperCase() + spaced.slice(1), 40);
}

function fieldValue(raw: unknown): string {
  if (typeof raw === 'string') return oneLine(raw, 120);
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  if (typeof raw === 'boolean') return raw ? 'true' : 'false';
  return '';
}

function fieldOptions(spec: Record<string, unknown>): string[] | undefined {
  if (!Array.isArray(spec.enum)) return undefined;
  const options: string[] = [];
  for (const item of spec.enum) {
    if (options.length >= MAX_DECISION_OPTIONS) break;
    if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') {
      const label = oneLine(String(item), 40);
      if (label) options.push(label);
    }
  }
  return options.length ? options : undefined;
}

/** An object, or a JSON string of one (models often stringify nested schema). */
function objectOrJson(value: unknown): Record<string, unknown> | null {
  const direct = asRecord(value);
  if (direct) return direct;
  if (typeof value !== 'string' || !value.trim().startsWith('{')) return null;
  try {
    return asRecord(JSON.parse(value));
  } catch {
    return null;
  }
}

/** JSON Schema with properties from the shapes present_schema calls actually send. */
function findSchema(input: Record<string, unknown>): Record<string, unknown> | null {
  const resource = objectOrJson(input.resource);
  const candidates = [
    resource?.schema,
    resource?.json_schema,
    resource?.jsonSchema,
    input.schema,
    input.json_schema,
    input.jsonSchema,
    // The schema itself passed as `resource`.
    resource,
  ];
  for (const raw of candidates) {
    const schema = objectOrJson(raw);
    if (schema && asRecord(schema.properties)) return schema;
  }
  return null;
}

/** Current values: record.data, record.fields, or the record itself. */
function recordValues(input: Record<string, unknown>): Record<string, unknown> {
  const record = objectOrJson(input.record);
  if (!record) return {};
  const nested = objectOrJson(record.data) ?? objectOrJson(record.fields);
  if (nested) return nested;
  const { id: _id, published_at: _published, ...rest } = record;
  return rest;
}

function schemaFields(input: Record<string, unknown>): {
  fields: AgentDecisionField[];
  omitted: string[];
} {
  const schema = findSchema(input);
  const data = recordValues(input);
  const candidates: AgentDecisionField[] = [];
  // Lists and nested values do not fit one line on Needs you. Name them under
  // "Not shown" so the person and the agent know the form has more.
  const nested: string[] = [];
  if (schema) {
    const props = asRecord(schema.properties) ?? {};
    const required = new Set(
      Array.isArray(schema.required)
        ? schema.required.filter((item): item is string => typeof item === 'string')
        : [],
    );
    for (const [name, raw] of Object.entries(props)) {
      const spec = asRecord(raw) ?? {};
      // Nullable fields send ["null", "string"]: the field's type is the non-null one.
      const type = Array.isArray(spec.type) ? str(spec.type.find((t) => t !== 'null')) : str(spec.type);
      if (type === 'object' || type === 'array') {
        nested.push(fieldLabel(name, spec));
        continue;
      }
      const options = fieldOptions(spec);
      const value = fieldValue(data[name]);
      candidates.push({
        name,
        label: fieldLabel(name, spec),
        ...(type ? { type } : {}),
        ...(required.has(name) ? { required: true } : {}),
        ...(value ? { value } : {}),
        ...(options ? { options } : {}),
      });
    }
  } else {
    // No schema came through, but the record says which fields there are.
    for (const [name, raw] of Object.entries(data)) {
      if (raw !== null && typeof raw === 'object') {
        nested.push(fieldLabel(name, {}));
        continue;
      }
      const value = fieldValue(raw);
      candidates.push({
        name,
        label: fieldLabel(name, {}),
        ...(typeof raw === 'number' ? { type: 'number' } : typeof raw === 'boolean' ? { type: 'boolean' } : {}),
        ...(value ? { value } : {}),
      });
    }
  }
  // Required fields stay on the phone when the row is capped.
  const ordered = [
    ...candidates.filter((field) => field.required),
    ...candidates.filter((field) => !field.required),
  ];
  return {
    fields: ordered.slice(0, MAX_DECISION_FIELDS),
    omitted: [...ordered.slice(MAX_DECISION_FIELDS).map((field) => field.label), ...nested],
  };
}

/**
 * Block for a present_artifact / present_schema call that set needs_decision.
 * Returns null when the flag is absent, so a normal pane does not join the list.
 */
export function decisionBlockFromInput(
  kind: 'artifact' | 'schema',
  input: Record<string, unknown>,
  at?: string,
): AgentBlock | null {
  if (input.needs_decision !== true) return null;
  const title = oneLine(str(input.title), 80) || (kind === 'schema' ? 'Schema form' : 'Artifact');
  const explicitId = oneLine(
    str(kind === 'artifact' ? input.artifact_id : input.pane_id) || str(input.resource_id),
    80,
  );
  const id = explicitId || `${kind}:${title}`;
  const mode = oneLine(str(kind === 'artifact' ? input.type : input.mode), 20);
  let summary = '';
  let fields: AgentDecisionField[] | undefined;
  let omitted: string[] | undefined;
  if (kind === 'artifact') {
    summary = decisionExcerpt(str(input.content));
    if (summary.toLowerCase() === title.toLowerCase()) summary = '';
  } else {
    const parsed = schemaFields(input);
    if (parsed.fields.length) fields = parsed.fields;
    if (parsed.omitted.length) omitted = parsed.omitted;
  }
  const reason = kind === 'schema' ? `Complete "${title}"` : `Acknowledge "${title}"`;
  return {
    ...makeAgentBlock('decision', reason, at),
    decision: {
      kind,
      id,
      title,
      ...(mode ? { mode } : {}),
      ...(summary ? { summary } : {}),
      ...(fields ? { fields } : {}),
      ...(omitted ? { omitted } : {}),
    },
  };
}

type PresentedScan =
  | { status: 'absent' }
  | { status: 'plain' }
  | { status: 'marked'; block: AgentBlock };

/** Latest top-level present_artifact / present_schema in this turn. */
export function latestPresentedDecision(parts: MessagePart[] | undefined): PresentedScan {
  if (!parts?.length) return { status: 'absent' };
  let saw = false;
  let marked: AgentBlock | null = null;
  for (const part of parts) {
    if (part.type !== 'tool' || part.parentId) continue;
    const kind = presentToolKind(part.name);
    if (!kind) continue;
    saw = true;
    const block = decisionBlockFromInput(kind, part.input ?? {});
    marked = block;
  }
  if (!saw) return { status: 'absent' };
  if (marked) return { status: 'marked', block: marked };
  return { status: 'plain' };
}

/**
 * Keep the stamped id and time when the transcript tool omitted artifact_id
 * and the title is the same decision. A new title is a new mark.
 */
export function preferDecisionStamp(existing: AgentBlock | null | undefined, built: AgentBlock): AgentBlock {
  if (existing?.source !== 'decision' || !existing.decision || !built.decision) return built;
  if (existing.decision.kind !== built.decision.kind || existing.decision.title !== built.decision.title) {
    return built;
  }
  const generated = /^(artifact|schema):/.test(built.decision.id);
  return {
    ...built,
    at: existing.at,
    decision: {
      ...built.decision,
      id: generated ? existing.decision.id : built.decision.id,
    },
  };
}
