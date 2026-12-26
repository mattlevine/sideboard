import { sha256B64url, utf8 } from './encoding.js';
import type { MessagePart } from '../types/thread.js';

/**
 * What a cloud chat presented to its person, and what it told its orchestrator
 * (docs/system/self-hosted-cloud.md §26.1). Neither is stored apart: each is
 * the tool call in the chat's transcript, which the Mac and the phone already
 * read from the cloud host, so its title and text are kept and deleted as the
 * chat is. The host's journal gets an id only. No Node APIs: the phone and the
 * Mac's window import this.
 *
 * Cloud text is shown, never run: HTML and SVG in a page that runs no script
 * and loads nothing, React as its source, and no `$file:` reference is read.
 */

export type CloudDocKind = 'artifact' | 'schema';
export type CloudDocType = 'html' | 'svg' | 'markdown' | 'react' | 'text';
/** What a chat's row, and so the host's journal, holds: no title and no text. */
export type CloudRowDoc = { id: string; kind: CloudDocKind };
export type CloudRowNote = { id: string; reason: 'blocked' | 'input-required' };
export type CloudDocRef = CloudRowDoc & { title: string };
/** `log`: an append-only buffer. `append`: this call added to the document rather than replacing it. */
export type CloudDoc = CloudDocRef & { type: CloudDocType; content: string; log?: true; append?: true };
export type CloudNote = CloudRowNote & { message: string };

const record = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** FNV-1a: one short name for the same title or message, on every device. */
export function shortHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(36);
}

/**
 * Harnesses name an MCP tool their own way (`mcp__sideboard__x`, `sideboard_x`,
 * `sideboard-x`, `x (sideboard MCP Server)`), and some nest the arguments.
 */
const NAMED = /(?:^|[^a-z0-9])(present_artifact|present_schema|notify_orchestrator)(?![a-z0-9_])/i;

function toolCall(tool: string, raw: unknown): { name: string; input: Record<string, unknown> } {
  let input = record(raw);
  const inner = str(input.toolName ?? input.ToolName ?? input.tool_name, 200);
  const args = record(input.args ?? input.Arguments ?? input.arguments);
  if (Object.keys(args).length && (inner || input.providerIdentifier || input.ServerName)) input = args;
  return { name: (NAMED.exec(tool)?.[1] ?? NAMED.exec(inner)?.[1] ?? '').toLowerCase(), input };
}

/** Whether a tool call shows the person something: its input is the document or the note. */
export const isShownCall = (tool: string, input: unknown): boolean => toolCall(tool, input).name !== '';

/**
 * A document's id as the journal, and so a chat's row, holds it. The agent
 * chooses the words of an id, so only their hash goes there.
 */
export const rowDocId = (id: string): string => `${id.slice(0, id.indexOf(':'))}:${sha256B64url(utf8(id)).slice(0, 22)}`;

/** The id a tool's result returned, wherever the harness wrapped it. */
function resultId(result: unknown, key: string, depth = 0): string {
  if (depth > 5) return '';
  if (typeof result === 'string') {
    if (!/^\s*[[{]/.test(result)) return '';
    try {
      return resultId(JSON.parse(result), key, depth + 1);
    } catch {
      return '';
    }
  }
  if (Array.isArray(result)) return result.reduce<string>((found, item) => found || resultId(item, key, depth + 1), '');
  const fields = record(result);
  return str(fields[key], 64) || ['data', 'value', 'result', 'content', 'text'].reduce((found, field) => found || resultId(fields[field], key, depth + 1), '');
}

const cell = (v: unknown) => (v === undefined || v === null ? '' : (typeof v === 'object' ? JSON.stringify(v) : String(v)).replace(/\|/g, '\\|').replace(/\s+/g, ' ').slice(0, 200));

/**
 * A schema pane as a document: its record as fields, or its records as a table.
 * Null when there is nothing to draw: the records are in Brightsy, which only
 * the Mac reads, or the call carries no fields.
 */
function schemaMarkdown(input: Record<string, unknown>): string | null {
  if (input.datasource === 'brightsy') return null;
  const schema = record(record(input.resource).schema);
  const properties = record(schema.properties);
  const data = record(record(input.record).data);
  const records = Array.isArray(input.records) ? input.records.slice(0, 50).map((r) => record(record(r).data ?? r)) : [];
  const columns = (Object.keys(properties).length ? Object.keys(properties) : Object.keys(records[0] ?? data)).slice(0, 12);
  if (columns.length === 0) return null;
  const label = (name: string) => cell(record(properties[name]).title ?? name);
  if (records.length > 0 && input.mode !== 'form') {
    return [`| ${columns.map(label).join(' | ')} |`, `| ${columns.map(() => '---').join(' | ')} |`, ...records.map((r) => `| ${columns.map((c) => cell(r[c])).join(' | ')} |`)].join('\n');
  }
  return ['| Field | Value |', '| --- | --- |', ...columns.map((c) => `| ${label(c)} | ${cell(data[c])} |`)].join('\n');
}

/** The document a presenting tool call describes, or null. */
export function cloudDocOf(tool: string, raw: unknown, result?: unknown): CloudDoc | null {
  const { name, input } = toolCall(tool, raw);
  const title = str(input.title, 200).replace(/\s+/g, ' ');
  if (name === 'present_artifact') {
    const content = typeof input.content === 'string' ? input.content : '';
    if (!title || !content) return null;
    const type = input.type === 'html' || input.type === 'svg' || input.type === 'react' || input.type === 'markdown' ? input.type : 'text';
    // An update names the id an earlier call returned; with none, the title is the document's name.
    const id = str(input.artifact_id, 64) || resultId(result, 'artifact_id') || shortHash(title);
    const append = input.mode === 'append' || (input.type === 'log' && input.mode !== 'replace');
    return { id: `artifact:${id}`, kind: 'artifact', title, type, content, ...(input.type === 'log' ? { log: true as const } : {}), ...(append ? { append: true as const } : {}) };
  }
  if (name === 'present_schema') {
    const content = title ? schemaMarkdown(input) : null;
    if (content === null) return null;
    const id = str(input.pane_id, 64) || resultId(result, 'pane_id') || shortHash(title);
    return { id: `schema:${id}`, kind: 'schema', title, type: 'markdown', content };
  }
  return null;
}

/** The note a `notify_orchestrator` call carries, or null. */
export function cloudNoteOf(tool: string, raw: unknown): CloudNote | null {
  const { name, input } = toolCall(tool, raw);
  const message = typeof input.message === 'string' ? input.message.slice(0, 1500) : '';
  if (name !== 'notify_orchestrator' || !message) return null;
  const reason = input.reason === 'input-required' ? 'input-required' : 'blocked';
  return { id: shortHash(`${reason}\n${message}`), reason, message };
}

type Messages = ReadonlyArray<{ parts?: MessagePart[] | undefined }>;

const toolParts = (messages: Messages) => messages.flatMap((m) => (m.parts ?? []).flatMap((p) => (p.type === 'tool' && p.status !== 'error' ? [p] : [])));

/** As the Mac's own log pane adds a chunk (lib/artifacts.ts). */
export function appended(prev: string, next: string): string {
  if (next.startsWith(prev)) return next;
  const chunk = next.replace(/^\n+/, '');
  if (!chunk || prev.endsWith(chunk)) return prev;
  return `${prev.endsWith('\n') ? prev : `${prev}\n`}${chunk}`;
}

/**
 * Which of a turn's calls a device still shows: each document's latest
 * revision, with what was appended to it, and each note once. A replaced
 * revision is `superseded`: nothing reads it.
 */
export function shownParts(parts: ReadonlyArray<MessagePart>): { live: Map<MessagePart, 'doc' | 'note'>; superseded: Set<MessagePart> } {
  const chains = new Map<string, { kind: 'doc' | 'note'; content: string; parts: MessagePart[] }>();
  const superseded = new Set<MessagePart>();
  for (const part of parts) {
    if (part.type !== 'tool' || part.status === 'error') continue;
    const doc = cloudDocOf(part.name, part.input, part.result);
    const note = doc ? null : cloudNoteOf(part.name, part.input);
    const key = doc ? doc.id : note ? `note:${note.id}` : null;
    if (!key) continue;
    const prev = chains.get(key);
    const content = doc?.content ?? '';
    // An append that resends all of it replaces what came before, as `appended` reads it.
    if (prev && doc?.append && !content.startsWith(prev.content)) {
      prev.parts.push(part);
      prev.content = appended(prev.content, content);
      continue;
    }
    for (const old of prev?.parts ?? []) superseded.add(old);
    chains.set(key, { kind: doc ? 'doc' : 'note', content, parts: [part] });
  }
  return { live: new Map([...chains.values()].flatMap((c) => c.parts.map((p) => [p, c.kind] as const))), superseded };
}

/** Every document in these messages, one per id: replaced, or added to by an append. */
export function cloudDocsIn(messages: Messages): CloudDoc[] {
  const docs = new Map<string, CloudDoc>();
  for (const part of toolParts(messages)) {
    const doc = cloudDocOf(part.name, part.input, part.result);
    if (!doc) continue;
    const prev = docs.get(doc.id);
    docs.delete(doc.id);
    docs.set(doc.id, prev && doc.append ? { ...doc, content: appended(prev.content, doc.content) } : doc);
  }
  return [...docs.values()];
}

/** Every note in these messages, the newest last. */
export function cloudNotesIn(messages: Messages): CloudNote[] {
  const notes = new Map<string, CloudNote>();
  for (const part of toolParts(messages)) {
    const note = cloudNoteOf(part.name, part.input);
    if (!note) continue;
    notes.delete(note.id);
    notes.set(note.id, note);
  }
  return [...notes.values()];
}

/** No script, no request, no navigation: what a cloud document may do on this device. */
const STATIC_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'";

export function staticDocPage(content: string): string {
  return `<meta http-equiv="Content-Security-Policy" content="${STATIC_CSP}"><meta name="viewport" content="width=device-width, initial-scale=1">\n${content}`;
}

/** React, and anything else that is only source, as a fenced block. */
export function docMarkdown(doc: CloudDoc): string {
  if (doc.type === 'markdown') return doc.content;
  const fence = '`'.repeat(Math.max(3, ...[...doc.content.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `${fence}${doc.type === 'react' ? 'tsx' : ''}\n${doc.content}\n${fence}`;
}
