import type { AgentDecision } from '../types/agent-block.js';
import type { MessagePart } from '../types/thread.js';
import { isPresentPlanToolName } from '../plan/plan-present.js';
import { phoneArtifactAckText, phoneSchemaSubmitText } from './phone-outbound.js';

/** Phone tap: ask the Mac for this document and show it on the phone. */
export type PhoneOpenArtifact = {
  op: 'open-artifact';
  chatId: string;
  title: string;
  hint?: string;
};

export type PhoneOpenArtifactRequest = {
  threadId: string;
  title: string;
  hint?: string;
};

const FENCE_RE = /```([a-zA-Z0-9_+-]*)[^\n]*\n([\s\S]*?)(?:```|$)/g;
const DOC_LANGS = new Set(['html', 'htm', 'xhtml', 'svg', 'markdown', 'md', 'mdx', 'jsx', 'tsx', 'react']);
const MIN_FENCE_CHARS = 40;
const MIN_MD_CHARS = 120;

function oneLine(value: string, max: number): string {
  return value.replace(/[`\r\n]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'string') {
    try {
      return asRecord(JSON.parse(value));
    } catch {
      return undefined;
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  return undefined;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function normalizedBody(content: string): string {
  return content.trim().replace(/\s+/g, ' ');
}

/** Full-body id. A leading slice collides: HTML and React documents share their opening boilerplate. */
export function artifactHint(content: string): string {
  const body = normalizedBody(content);
  if (!body) return '';
  return fnv1a32(body).toString(36);
}

function fnv1a32(value: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function looksLikeHtml(content: string): boolean {
  const head = content.trim().slice(0, 200).toLowerCase();
  return head.startsWith('<!doctype') || head.startsWith('<html') || head.startsWith('<svg');
}

function kindFor(language: string, content: string): 'html' | 'svg' | 'markdown' | 'react' | null {
  const lang = language.toLowerCase();
  if (!lang) {
    if (!looksLikeHtml(content) || content.trim().length < MIN_FENCE_CHARS) return null;
    return content.trim().toLowerCase().startsWith('<svg') ? 'svg' : 'html';
  }
  if (!DOC_LANGS.has(lang)) return null;
  const min = lang === 'markdown' || lang === 'md' || lang === 'mdx' ? MIN_MD_CHARS : MIN_FENCE_CHARS;
  if (content.trim().length < min) return null;
  if (lang === 'svg') return 'svg';
  if (lang === 'markdown' || lang === 'md' || lang === 'mdx') return 'markdown';
  // A component snippet is code to read. Only a module with a default export renders.
  if (lang === 'jsx' || lang === 'tsx') return /export\s+default\b/.test(content) ? 'react' : null;
  if (lang === 'react') return 'react';
  return 'html';
}

function titleFor(kind: 'html' | 'svg' | 'markdown' | 'react', content: string): string {
  if (kind === 'html' || kind === 'svg') {
    const title = /<title[^>]*>([^<]+)<\/title>/i.exec(content)?.[1]?.trim();
    if (title) return oneLine(title, 80);
  }
  if (kind === 'markdown') {
    const heading = /^#\s+(.+)$/m.exec(content)?.[1]?.trim();
    if (heading) return oneLine(heading, 80);
  }
  if (kind === 'react') {
    const name = /export\s+default\s+(?:function|class)\s+([A-Za-z_$][\w$]*)/.exec(content)?.[1];
    if (name) return name;
  }
  if (kind === 'svg') return 'SVG artifact';
  if (kind === 'markdown') return 'Document';
  if (kind === 'react') return 'React artifact';
  return 'HTML artifact';
}

function marker(title: string, hint: string): string {
  return hint ? `\`\`\`sb-artifact\n${title}\n${hint}\n\`\`\`` : `\`\`\`sb-artifact\n${title}\n\`\`\``;
}

function toolContent(input: Record<string, unknown> | undefined): string {
  if (!input) return '';
  const direct = input.content;
  if (typeof direct === 'string') return direct;
  const nested = asRecord(direct);
  if (!nested) return '';
  for (const key of ['html', 'markup', 'text', 'source', 'content', 'code']) {
    if (typeof nested[key] === 'string') return nested[key];
  }
  return '';
}

function isArtifactTool(name: string): boolean {
  const short = name.split('__').pop() ?? name;
  return /^(present_artifact|create_artifact|update_artifact)$/i.test(short);
}

function isPlanTool(name: string): boolean {
  return isPresentPlanToolName(name) || /^exitplanmode$/i.test(name.split('__').pop() ?? name);
}

function isShowPlanTool(name: string): boolean {
  return /^show_plan$/i.test(name.split('__').pop() ?? name);
}

function docKind(type: string, content: string): PhoneArtifactKind {
  const t = type.toLowerCase();
  if (t === 'html' || t === 'svg' || t === 'markdown' || t === 'react') return t;
  if (t === 'md') return 'markdown';
  return kindFor('', content) ?? 'text';
}

/**
 * Documents a tool call left in the chat: present_artifact bodies, the
 * presented plan, and the documents show_plan opened in the desktop side
 * column. The phone has no side column, so each one becomes a chip.
 */
function toolDocuments(part: MessagePart): PhoneArtifactDocument[] {
  if (part.type !== 'tool' || part.parentId) return [];
  const input = asRecord(part.input);
  if (isArtifactTool(part.name)) {
    const content = toolContent(input);
    const typed = kindFor(str(input?.type), content) ?? kindFor('', content);
    const title = oneLine(str(input?.title), 80) || (typed ? titleFor(typed, content) : 'Artifact');
    if (!str(input?.title) && content.trim().length < MIN_FENCE_CHARS) return [];
    return [{ title, content, kind: typed ?? 'text' }];
  }
  if (isPlanTool(part.name)) {
    const content = str(input?.content) || str(input?.plan) || str(input?.markdown);
    if (!content.trim()) return [];
    return [{ title: oneLine(str(input?.title), 80) || 'Plan', content: content.trim(), kind: 'markdown' }];
  }
  if (isShowPlanTool(part.name) && part.status !== 'error') {
    const result = asRecord(part.result);
    if (!result || result.ok === false) return [];
    const listed = Array.isArray(result.artifacts) ? result.artifacts.map(asRecord) : [result];
    const docs: PhoneArtifactDocument[] = [];
    for (const doc of listed) {
      const content = str(doc?.content);
      if (!content.trim()) continue;
      docs.push({
        title: oneLine(str(doc?.title), 80) || 'Plan',
        content,
        kind: docKind(str(doc?.type), content),
      });
    }
    return docs;
  }
  return [];
}

/**
 * Replace document fences with a short chip, and append chips for present_artifact
 * tools whose body is not already in the text. Code fences stay in the chat.
 */
export function phoneArtifactText(text: string, parts?: MessagePart[], limit = Number.POSITIVE_INFINITY): string {
  const hints = new Set<string>();
  const body = text.replace(new RegExp(FENCE_RE.source, 'g'), (full, language: string, content: string) => {
    const kind = kindFor(language, content);
    if (!kind) return full;
    const hint = artifactHint(content);
    hints.add(hint);
    return marker(titleFor(kind, content), hint);
  });
  const extras: string[] = [];
  for (const part of parts ?? []) {
    for (const doc of toolDocuments(part)) {
      const hint = artifactHint(doc.content);
      if (hint && hints.has(hint)) continue;
      if (hint) hints.add(hint);
      extras.push(marker(doc.title, hint));
    }
  }
  const tail = extras.join('\n\n');
  const room = tail ? Math.max(0, limit - tail.length - 2) : limit;
  const prose = body.length > room ? `${body.slice(0, Math.max(0, room - 1))}…` : body;
  if (!tail) return prose;
  return prose ? `${prose}\n\n${tail}` : tail;
}

export function parseOpenArtifact(value: unknown, chatId: string): PhoneOpenArtifact | 'invalid' {
  const record = asRecord(value);
  if (!record) return 'invalid';
  const title = oneLine(str(record.title), 200);
  if (!title) return 'invalid';
  const hint = oneLine(str(record.hint), 200);
  return { op: 'open-artifact', chatId, title, ...(hint ? { hint } : {}) };
}

export type PhoneArtifactKind = 'html' | 'svg' | 'markdown' | 'react' | 'text';

export type PhoneArtifactDocument = {
  title: string;
  content: string;
  kind: PhoneArtifactKind;
};

export type PhoneFileReply = {
  op: 'file';
  chatId: string;
  path: string;
  /** The `path` of the `open-file` this answers, which `path` may not resemble. */
  requested?: string;
  content: string;
  encoding: 'utf8' | 'base64';
  binary?: boolean;
  directory?: boolean;
  truncated?: boolean;
  mime?: string;
  startLine?: number;
  endLine?: number;
  /** Unified patch, the same view the desktop opens from Changes. */
  view?: 'diff';
};

export type PhoneArtifactReply = {
  op: 'artifact';
  chatId: string;
  title: string;
  kind: PhoneArtifactKind;
  content: string;
  truncated?: boolean;
};

export type PhoneShownReply = PhoneFileReply | PhoneArtifactReply;

/** Keep a phone frame small enough to cross the relay. */
export const PHONE_ARTIFACT_MAX_CHARS = 180_000;

/**
 * Documents a phone chip can open. Fences match `phoneArtifactText`.
 * Tool chips use the tool title, then the same body hash.
 */
export function phoneArtifactDocuments(
  sources: Array<{ text: string; parts?: MessagePart[] }>,
): PhoneArtifactDocument[] {
  const docs: PhoneArtifactDocument[] = [];
  for (const source of sources) {
    const hints = new Set<string>();
    for (const match of source.text.matchAll(new RegExp(FENCE_RE.source, 'g'))) {
      const language = match[1] ?? '';
      const content = match[2] ?? '';
      const kind = kindFor(language, content);
      if (!kind) continue;
      const hint = artifactHint(content);
      if (hint) hints.add(hint);
      docs.push({ title: titleFor(kind, content), content, kind });
    }
    for (const part of source.parts ?? []) {
      for (const doc of toolDocuments(part)) {
        const hint = artifactHint(doc.content);
        if (hint && hints.has(hint)) continue;
        if (hint) hints.add(hint);
        docs.push(doc);
      }
    }
  }
  return docs;
}

export function phoneArtifactReply(
  docs: PhoneArtifactDocument[],
  request: { title: string; hint?: string },
): { title: string; kind: PhoneArtifactKind; content: string; truncated: boolean } | null {
  const match = pickArtifactMatch(docs, request);
  if (!match) return null;
  const truncated = match.content.length > PHONE_ARTIFACT_MAX_CHARS;
  return {
    title: match.title,
    kind: match.kind,
    content: truncated ? match.content.slice(0, PHONE_ARTIFACT_MAX_CHARS) : match.content,
    truncated,
  };
}

function newest<T>(items: T[]): T | null {
  return items.length ? (items[items.length - 1] ?? null) : null;
}

/**
 * Newest matching document. `items` is oldest first.
 * A full-body hint identifies one document. A shared prefix matches only when the title agrees,
 * so a later pane with the same HTML or React boilerplate does not win.
 */
export function pickArtifactMatch<T extends { title: string; content?: string }>(
  items: T[],
  request: { title: string; hint?: string },
): T | null {
  const hint = request.hint?.trim();
  const title = request.title.trim();
  if (hint) {
    const exact = items.filter((item) => item.content && artifactHint(item.content) === hint);
    const exactTitled = title ? exact.filter((item) => item.title === title) : [];
    const exactMatch = newest(exactTitled.length ? exactTitled : exact);
    if (exactMatch) return exactMatch;
    if (title) {
      for (let i = items.length - 1; i >= 0; i--) {
        const item = items[i];
        if (!item?.content || item.title !== title) continue;
        if (normalizedBody(item.content).startsWith(hint)) return item;
      }
    }
  }
  if (!title) return null;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i]?.title === title) return items[i] ?? null;
  }
  return null;
}

/** One schema field the Needs you row can edit. */
export interface PhoneDecisionField {
  name: string;
  label: string;
  value?: string;
  required?: boolean;
  type?: string;
  options?: string[];
}

/**
 * Payload for a Needs you row. `text` is the prompt for an artifact
 * acknowledge, or for a schema form that has no fields to fill in.
 */
export interface PhoneListDecision {
  kind: 'artifact' | 'schema';
  id: string;
  title: string;
  summary?: string;
  text: string;
  fields?: PhoneDecisionField[];
  /** Scalar fields that did not fit on this row. */
  omitted?: string[];
}

/** Shape an agent decision for the phone list. Drops empty optional bits. */
export function phoneListDecision(decision: AgentDecision): PhoneListDecision {
  const fields = decision.fields
    ?.map((field) => ({
      name: field.name,
      label: field.label,
      ...(field.value ? { value: field.value } : {}),
      ...(field.required ? { required: true } : {}),
      ...(field.type ? { type: field.type } : {}),
      ...(field.options?.length ? { options: field.options } : {}),
    }))
    .filter((field) => field.name && field.label);
  const omitted = decision.omitted?.map((label) => label.trim()).filter(Boolean);
  const text =
    decision.kind === 'artifact'
      ? phoneArtifactAckText(decision.title)
      : phoneSchemaSubmitText(decision.title, [], omitted);
  return {
    kind: decision.kind,
    id: decision.id,
    title: decision.title,
    ...(decision.summary?.trim() ? { summary: decision.summary.trim() } : {}),
    text,
    ...(fields?.length ? { fields } : {}),
    ...(omitted?.length ? { omitted } : {}),
  };
}
