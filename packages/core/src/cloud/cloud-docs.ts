import type { MessagePart } from '../types/thread.js';

/**
 * What a cloud chat presented to its person, and what it told its orchestrator
 * (docs/system/self-hosted-cloud.md §26.1). A document is not stored apart: it
 * is the presenting tool call in the chat's transcript, which the Mac and the
 * phone already read from the cloud host. No Node APIs: the phone and the Mac's
 * window import this.
 *
 * Cloud text is shown, never run: HTML and SVG in a page that runs no script
 * and loads nothing, React as its source, and no `$file:` reference is read.
 */

export type CloudDocKind = 'artifact' | 'schema' | 'files';
export type CloudDocType = 'html' | 'svg' | 'markdown' | 'react' | 'text';
export type CloudDocRef = { id: string; kind: CloudDocKind; title: string };
/** Where `present_files` asked the person's Files pane to open. */
export type CloudDocFiles = { datasource: 'brightsy' | 'memory'; path?: string };
export type CloudDoc = CloudDocRef & { type: CloudDocType; content: string; files?: CloudDocFiles };
export type CloudNote = { id: string; reason: 'blocked' | 'input-required'; message: string };

export const CLOUD_DOC_TOOLS = ['present_artifact', 'present_schema', 'present_files'] as const;

const record = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** FNV-1a: one short name for the same title or message, on every device. */
export function shortHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(36);
}

const cell = (v: unknown) => (v === undefined || v === null ? '' : (typeof v === 'object' ? JSON.stringify(v) : String(v)).replace(/\|/g, '\\|').replace(/\s+/g, ' ').slice(0, 200));

/** A schema pane as a document: its record as fields, or its records as a table. */
function schemaMarkdown(input: Record<string, unknown>): string {
  if (input.datasource === 'brightsy') return `Records of the Brightsy resource \`${cell(input.resource_id)}\`${input.record_id ? `, record \`${cell(input.record_id)}\`` : ''}. Open it on your Mac.`;
  const schema = record(record(input.resource).schema);
  const properties = record(schema.properties);
  const data = record(record(input.record).data);
  const records = Array.isArray(input.records) ? input.records.slice(0, 50).map((r) => record(record(r).data ?? r)) : [];
  const columns = (Object.keys(properties).length ? Object.keys(properties) : Object.keys(records[0] ?? data)).slice(0, 12);
  const label = (name: string) => cell(record(properties[name]).title ?? name);
  if (records.length > 0 && input.mode !== 'form') {
    return [`| ${columns.map(label).join(' | ')} |`, `| ${columns.map(() => '---').join(' | ')} |`, ...records.map((r) => `| ${columns.map((c) => cell(r[c])).join(' | ')} |`)].join('\n');
  }
  return ['| Field | Value |', '| --- | --- |', ...columns.map((c) => `| ${label(c)} | ${cell(data[c])} |`)].join('\n');
}

/** The document a presenting tool's input describes, or null. */
export function cloudDocOf(tool: string, raw: unknown): CloudDoc | null {
  const name = tool.split('__').pop() ?? tool;
  const input = record(raw);
  const title = str(input.title, 200).replace(/\s+/g, ' ');
  if (name === 'present_artifact') {
    const content = typeof input.content === 'string' ? input.content : '';
    if (!title || !content) return null;
    const type = input.type === 'html' || input.type === 'svg' || input.type === 'react' || input.type === 'markdown' ? input.type : 'text';
    return { id: `artifact:${str(input.artifact_id, 64) || shortHash(title)}`, kind: 'artifact', title, type, content };
  }
  if (name === 'present_schema') {
    if (!title) return null;
    return { id: `schema:${str(input.pane_id, 64) || shortHash(title)}`, kind: 'schema', title, type: 'markdown', content: schemaMarkdown(input) };
  }
  if (name === 'present_files') {
    const path = str(input.path, 500);
    const datasource = input.datasource === 'memory' ? 'memory' : 'brightsy';
    const where = datasource === 'memory' ? 'the session’s demo files' : 'your Brightsy files';
    const content = `The agent asked you to open ${where}${path ? ` at \`${cell(path)}\`` : ''}. The Files pane is on your Mac.`;
    return { id: `files:${str(input.pane_id, 64) || shortHash(title || 'Files')}`, kind: 'files', title: title || 'Files', type: 'markdown', content, files: { datasource, ...(path ? { path } : {}) } };
  }
  return null;
}

/** Every document in these messages, one per id, the newest version of each. */
export function cloudDocsIn(messages: ReadonlyArray<{ parts?: MessagePart[] | undefined }>): CloudDoc[] {
  const docs = new Map<string, CloudDoc>();
  for (const message of messages) {
    for (const part of message.parts ?? []) {
      if (part.type !== 'tool' || part.status === 'error') continue;
      const doc = cloudDocOf(part.name, part.input);
      if (!doc) continue;
      docs.delete(doc.id);
      docs.set(doc.id, doc);
    }
  }
  return [...docs.values()];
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
