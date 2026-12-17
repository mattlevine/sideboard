import type { MessagePart, ThreadMessage } from '@sideboard-ai/core';
import {
  asRecord,
  extractSchemaPanes,
  str,
} from './schema-panes';
import {
  extractArtifacts,
  extractToolArtifacts,
  fenceTurnKey,
  flattenToolInput,
  latestArtifact,
  mergeAppendableArtifact,
  settleLogStatusAfterStream,
  toolShortName,
  unwrapToolResultPayload,
  type ArtifactExtractOptions,
  type ChatArtifact,
} from './artifacts';

export { extractSchemaPanes };
export type { ChatArtifact };

/**
 * Lifecycle states for sendable content (e.g. Brightsy draft → published).
 * When absent / empty, the form is save-only — no Publish/Unpublish UI.
 */
export type SchemaContentState = 'draft' | 'published';

/** Datasource-agnostic schema resource (Brightsy record type is one provider). */
export interface SchemaResource {
  id: string;
  title: string;
  /** Slug or alternate key when the backend needs it (e.g. Brightsy record type slug). */
  slug?: string;
  schema: Record<string, unknown>;
  schemaUi?: Record<string, unknown>;
  /**
   * When set (e.g. `['draft','published']`), Save and Publish are separate
   * actions — matching Brightsy MCP update + publish. Omit for plain records.
   */
  contentStates?: SchemaContentState[];
}

/** True when the resource has a draft/published (or similar) send lifecycle. */
export function resourceHasContentStates(
  resource: SchemaResource | null | undefined,
): boolean {
  const states = resource?.contentStates;
  if (!states?.length) {
    const ui = resource?.schemaUi?.['ui:contentStates'];
    if (Array.isArray(ui) && ui.length > 0) return true;
    return false;
  }
  return states.length > 1 || states.includes('published');
}

export interface SchemaRecord {
  id: string;
  data: Record<string, unknown>;
  publishedAt?: string | null;
  updatedAt?: string | null;
  createdAt?: string | null;
}

export type SchemaPaneMode = 'table' | 'form';
export type SchemaDatasourceKind = 'brightsy' | 'inline';

export interface SchemaPaneContent {
  kind: 'schema';
  id: string;
  title: string;
  mode: SchemaPaneMode;
  datasource: SchemaDatasourceKind;
  resourceId?: string;
  recordId?: string | null;
  /** Inline resource definition when datasource is inline (or prefetched). */
  resource?: SchemaResource;
  /** Inline records for table mode without a live backend. */
  records?: SchemaRecord[];
  /** Inline record for form mode. */
  record?: SchemaRecord;
  source: 'fence' | 'tool';
  /** The tool call that presented this version (a republish is a new call). */
  presentedBy?: string;
  /** Fences: the turn and fence index (see `fenceTurnKey`). */
  anchor?: string;
}

export type FilesDatasourceKind = 'brightsy' | 'memory';

/** Sideboard Files column (CMS file manager), opened via present_files. */
export interface FilesPaneContent {
  kind: 'files';
  id: string;
  title: string;
  datasource: FilesDatasourceKind;
  path?: string;
  source: 'fence' | 'tool';
  /** The tool call that presented this version (a republish is a new call). */
  presentedBy?: string;
}

export type DocumentPaneContent = ChatArtifact & { pane: 'document' };
export type RightPaneContent =
  | (ChatArtifact & { pane?: 'document' })
  | SchemaPaneContent
  | FilesPaneContent;

export function isSchemaPane(content: RightPaneContent | null | undefined): content is SchemaPaneContent {
  return Boolean(content && (content as SchemaPaneContent).kind === 'schema');
}

export function isFilesPane(content: RightPaneContent | null | undefined): content is FilesPaneContent {
  return Boolean(content && (content as FilesPaneContent).kind === 'files');
}

/** The plan diagram tab (`show_plan` returns `artifact_id: 'plan'`); ArtifactPane keeps it live. */
export const PLAN_PANE_ID = 'tool-plan';

export function isDocumentPane(
  content: RightPaneContent | null | undefined,
): content is ChatArtifact {
  return Boolean(content && !isSchemaPane(content) && !isFilesPane(content));
}

/** Open right-column tabs for one chat. */
export interface RightPaneSession {
  tabs: RightPaneContent[];
  activeId: string | null;
}

/** True when two payloads should share one tab (same schema/files target or same document). */
export function sameRightPane(a: RightPaneContent, b: RightPaneContent): boolean {
  if (isSchemaPane(a) && isSchemaPane(b)) {
    return (
      a.resourceId === b.resourceId &&
      a.datasource === b.datasource &&
      (a.recordId ?? null) === (b.recordId ?? null)
    );
  }
  if (isFilesPane(a) && isFilesPane(b)) {
    return a.datasource === b.datasource && (a.path ?? '') === (b.path ?? '');
  }
  if (
    !isSchemaPane(a) &&
    !isSchemaPane(b) &&
    !isFilesPane(a) &&
    !isFilesPane(b)
  ) {
    if (a.kind === 'log' && b.kind === 'log') return a.id === b.id;
    return a.content === b.content && a.title === b.title;
  }
  return false;
}

/** Live tab ids written while streaming (`live`, `schema-live`, `files-live`). */
function isLiveTabId(id: string, kind: RightPaneContent['kind']): boolean {
  if (kind === 'schema') return id.startsWith('schema-live');
  if (kind === 'files') return id.startsWith('files-live');
  return (
    (id === 'live' || id.startsWith('live-') || id.startsWith('live')) &&
    !id.startsWith('schema-live') &&
    !id.startsWith('files-live')
  );
}

/**
 * Which open tab a post-stream persist should rewrite. Prefer same pane /
 * same kind — never the first `live*` tab when a log and an artifact coexist.
 */
export function findLiveTabReplaceIndex(
  tabs: RightPaneContent[],
  settled: RightPaneContent,
): number {
  const same = tabs.findIndex((t) => t.id === settled.id || sameRightPane(t, settled));
  if (same >= 0) return same;
  return tabs.findIndex((t) => isLiveTabId(t.id, settled.kind) && t.kind === settled.kind);
}

/**
 * Insert or merge a right-pane tab.
 * New tabs always become active. Existing-tab updates keep `activeId` unless
 * `activate` is true (user opened this pane) or they were already on this tab.
 * Pass `replaceId` when a live tab is rewriting to a persisted id so a
 * `sameRightPane` miss still updates in place instead of inserting + focusing.
 */
export function upsertRightPaneTab(
  tabs: RightPaneContent[],
  next: RightPaneContent,
  options?: { activate?: boolean; activeId?: string | null; replaceId?: string },
): RightPaneSession {
  const activate = options?.activate ?? true;
  const currentActiveId = options?.activeId ?? null;
  const replaceId = options?.replaceId?.trim() || '';
  const matchIdx = tabs.findIndex(
    (t) => t.id === next.id || (replaceId && t.id === replaceId) || sameRightPane(t, next),
  );
  if (matchIdx < 0) {
    return { tabs: [...tabs, next], activeId: next.id };
  }

  const matchedId = tabs[matchIdx]!.id;
  const prev = tabs[matchIdx]!;
  const merged =
    isDocumentPane(prev) && isDocumentPane(next)
      ? mergeAppendableArtifact(prev, next)
      : next;
  const cleaned = tabs
    .filter((t) => t.id === matchedId || !sameRightPane(t, next))
    .map((t) => (t.id === matchedId ? merged : t));

  if (activate) {
    return { tabs: cleaned, activeId: merged.id };
  }
  if (
    currentActiveId == null ||
    currentActiveId === matchedId ||
    currentActiveId === merged.id
  ) {
    return { tabs: cleaned, activeId: merged.id };
  }
  if (cleaned.some((t) => t.id === currentActiveId)) {
    return { tabs: cleaned, activeId: currentActiveId };
  }
  return { tabs: cleaned, activeId: merged.id };
}


/** Extract Files column payloads from present_files tool parts. */
export function extractFilesPanes(parts: MessagePart[] | undefined): FilesPaneContent[] {
  if (!parts?.length) return [];
  const out: FilesPaneContent[] = [];
  for (const part of parts) {
    if (part.type !== 'tool') continue;
    const rawInput = asRecord(part.input);
    const shortName = toolShortName(part.name, rawInput);
    if (!/present_files$/i.test(shortName)) continue;

    const input = flattenToolInput(rawInput);
    const result = asRecord(unwrapToolResultPayload(part.result));
    const wrapped = asRecord(result?.data) ?? result ?? input;
    const merged = { ...asRecord(wrapped), ...asRecord(input) } as Record<string, unknown>;
    const paneId = str(merged.pane_id) ?? str(merged.id) ?? part.id;
    const title = str(merged.title) ?? 'Files';
    const dsRaw = str(merged.datasource)?.toLowerCase();
    const datasource: FilesDatasourceKind = dsRaw === 'memory' ? 'memory' : 'brightsy';
    out.push({
      kind: 'files',
      id: `files-${paneId}`,
      title,
      datasource,
      path: str(merged.path),
      source: 'tool',
      presentedBy: part.id,
    });
  }
  return out;
}

const SCHEMA_FENCE_RE = /```schema[^\n]*\n([\s\S]*?)(?:```|$)/gi;

/** Id prefix for a turn's ```schema fences, from its document prefix (`fence`, `live`, `msg-N`). */
function schemaFencePrefix(idPrefix: string): string {
  return idPrefix
    .replace(/^fence/, 'schema-fence')
    .replace(/^live$/, 'schema-live')
    .replace(/^msg-/, 'schema-msg-');
}

/** Text a turn's fences are read from: its text parts, else the flat text. */
function fenceText(text: string, parts: MessagePart[] | undefined): string {
  return (
    parts
      ?.filter((p): p is Extract<MessagePart, { type: 'text' }> => p.type === 'text')
      .map((p) => p.text)
      .join('\n\n') || text
  );
}

/** Extract ```schema fences (JSON payload matching present_schema shape). */
export function extractSchemaFencePanes(
  text: string,
  idPrefix = 'schema-fence',
  turnKey?: string,
): SchemaPaneContent[] {
  if (!text || !/```schema/i.test(text)) return [];
  const out: SchemaPaneContent[] = [];
  let match: RegExpExecArray | null;
  const re = new RegExp(SCHEMA_FENCE_RE.source, SCHEMA_FENCE_RE.flags);
  let index = 0;
  while ((match = re.exec(text)) !== null) {
    const raw = (match[1] ?? '').trim();
    if (!raw) {
      index += 1;
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      index += 1;
      continue;
    }
    const fakeParts: MessagePart[] = [
      {
        type: 'tool',
        id: `${idPrefix}-${index}`,
        name: 'present_schema',
        status: 'done',
        input: asRecord(parsed) ?? { title: 'Schema', mode: 'table', datasource: 'inline' },
      },
    ];
    out.push(
      ...extractSchemaPanes(fakeParts).map((p) => ({
        ...p,
        source: 'fence' as const,
        presentedBy: undefined,
        ...(turnKey ? { anchor: `${turnKey}:s${index}` } : {}),
      })),
    );
    index += 1;
  }
  return out;
}

/** Document artifacts + schema + files panes from a turn. */
export function extractRightPaneContents(
  text: string,
  parts?: MessagePart[],
  idPrefix = 'fence',
  options?: ArtifactExtractOptions,
): RightPaneContent[] {
  const toolPanes: RightPaneContent[] = [];
  for (const part of parts ?? []) {
    toolPanes.push(...extractFilesPanes([part]));
    toolPanes.push(...extractSchemaPanes([part]));
  }
  const schemas = [
    ...toolPanes,
    ...extractSchemaFencePanes(fenceText(text, parts), schemaFencePrefix(idPrefix), fenceTurnKey(parts)),
  ];
  const docs = extractArtifacts(text, parts, idPrefix, options);
  return [...schemas, ...docs];
}

/** Documents from the latest `show_plan` call: checkout plan, then the diagram. */
export function showPlanPanes(
  parts: MessagePart[] | undefined,
  options?: ArtifactExtractOptions,
): ChatArtifact[] {
  const calls = (parts ?? []).filter(
    (part) => part.type === 'tool' && /show_plan$/i.test(part.name ?? ''),
  );
  const latest = calls[calls.length - 1];
  if (!latest) return [];
  return extractToolArtifacts([latest], options);
}

/** Stable across a settled tool result so a closed tab is not put back. */
export function showPlanOpenSignature(parts: MessagePart[] | undefined): string {
  const panes = showPlanPanes(parts);
  if (!panes.length) return '';
  return panes
    .map((pane) => `${pane.id}:${pane.content.length}:${pane.content.slice(-32)}`)
    .join('|');
}

/**
 * Add the pane a chat opens with (an orchestration chat's plan). A tab with that
 * id already there (from `show_plan`) stays as it is; a new tab is focused.
 */
export function addOpeningPane(
  session: RightPaneSession | null,
  pane: RightPaneContent,
): RightPaneSession | null {
  if (session?.tabs.some((tab) => tab.id === pane.id)) return session;
  return upsertRightPaneTab(session?.tabs ?? [], pane);
}

/** The header Plan button: open the pane (or focus its tab) whatever was closed before. */
export function focusPane(session: RightPaneSession | null, pane: RightPaneContent): RightPaneSession {
  return upsertRightPaneTab(session?.tabs ?? [], pane, { activate: true });
}

/** A plan retitled by `set_plan`: rename its open tab (the live refresh redraws the body). */
export function renameOpenPane(
  session: RightPaneSession | null,
  pane: RightPaneContent,
): RightPaneSession | null {
  const open = session?.tabs.find((tab) => tab.id === pane.id);
  if (!session || !open || !isDocumentPane(open) || !isDocumentPane(pane) || open.title === pane.title) {
    return session;
  }
  return { ...session, tabs: session.tabs.map((tab) => (tab === open ? { ...open, title: pane.title } : tab)) };
}

/** What one agent turn opens: its `show_plan` documents, then its newest pane. */
export function turnOpeningPanes(message: ThreadMessage, index: number): RightPaneContent[] {
  const latest = latestRightPaneContent(message.text, message.parts, `msg-${index}`);
  const settled = latest ? finalizeRightPaneAfterStream(latest, message.parts) : null;
  return panesForSession(showPlanPanes(message.parts), settled);
}

/** Signature of the newest `show_plan` in a transcript ('' when none), so a refresh does not reopen it. */
export function latestShowPlanSignature(messages: ThreadMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const sig = showPlanOpenSignature(messages[i]?.parts);
    if (sig) return sig;
  }
  return '';
}

/**
 * Tabs a chat opens with when nothing is remembered for it this session: the
 * newest agent turn that presented something (its `show_plan` documents, then
 * its newest pane). Pass the full transcript, not the slim list row.
 */
export function restoredRightPaneSession(messages: ThreadMessage[]): RightPaneSession | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== 'agent') continue;
    const opening = turnOpeningPanes(m, i);
    if (!opening.length) continue;
    let session: RightPaneSession | null = null;
    for (const pane of opening) session = upsertRightPaneTab(session?.tabs ?? [], pane);
    return session;
  }
  return null;
}

/** Plan documents first, then a newer pane from the same turn when it is not one of them. */
export function panesForSession(
  planPanes: RightPaneContent[],
  latest: RightPaneContent | null,
): RightPaneContent[] {
  const out = [...planPanes];
  if (latest && !out.some((pane) => pane.id === latest.id || sameRightPane(pane, latest))) {
    out.push(latest);
  }
  return out;
}

/**
 * `insert` adds every pane (a new show_plan). `update` refreshes panes still
 * open and leaves a tab the user closed where they closed it.
 */
export function applyShownPanes(
  session: RightPaneSession | null,
  panes: RightPaneContent[],
  mode: 'insert' | 'update',
): RightPaneSession | null {
  const list =
    mode === 'insert'
      ? panes
      : panes.filter((pane) =>
          session?.tabs.some((tab) => tab.id === pane.id || sameRightPane(tab, pane)),
        );
  if (!list.length) return session;
  let next = session;
  for (const pane of list) {
    next = upsertRightPaneTab(next?.tabs ?? [], pane, {
      activate: false,
      activeId: next?.activeId ?? null,
    });
  }
  return next;
}

/** Newest right-pane payload (files/schema tools beat document artifacts). */
export function latestRightPaneContent(
  text: string,
  parts?: MessagePart[],
  idPrefix = 'fence',
  options?: ArtifactExtractOptions,
): RightPaneContent | null {
  const toolPanes: RightPaneContent[] = [];
  for (const part of parts ?? []) {
    toolPanes.push(...extractFilesPanes([part]));
    toolPanes.push(...extractSchemaPanes([part]));
  }
  const panes = [
    ...toolPanes,
    ...extractSchemaFencePanes(fenceText(text, parts), schemaFencePrefix(idPrefix), fenceTurnKey(parts)),
  ];
  if (panes.length) return panes[panes.length - 1]!;
  return latestArtifact(text, parts, idPrefix, options);
}

/** Chat stream ended — flip a leftover `working` log pill unless the job is still running. */
export function finalizeRightPaneAfterStream(
  content: RightPaneContent,
  parts?: MessagePart[],
): RightPaneContent {
  if (!isDocumentPane(content) || content.kind !== 'log') return content;
  return settleLogStatusAfterStream(content, parts);
}
