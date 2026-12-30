import type { MessagePart } from '@sideboard-ai/core';
import { resolveWholeFileRef } from '@sideboard/file-ref';
import { resolveCodeLanguage } from './language';
import {
  asRecord,
  inferJobLogStatus,
  parseLogStatus,
  str,
  unwrapToolResultPayload,
  type ArtifactLogStatus,
} from './artifact-record';
import { extractJobLogArtifact, lastCompletedJobPayload } from './artifact-jobs';

export type { ArtifactLogStatus };
export { inferJobLogStatus, parseLogStatus, unwrapToolResultPayload };

export type ArtifactKind = 'html' | 'markdown' | 'svg' | 'react' | 'code' | 'log';

export interface ChatArtifact {
  id: string;
  title: string;
  kind: ArtifactKind;
  /** Original fence language when kind is code (or finer html/svg). */
  language: string;
  content: string;
  source: 'fence' | 'tool';
  /** Log artifacts: working / done / failed (header pill). */
  status?: ArtifactLogStatus;
  /** Log artifacts: short phase label (Signing, Notarizing, …). */
  phase?: string;
  /** Log artifacts: replace the buffer instead of appending. */
  mode?: 'append' | 'replace';
  /** The tool call that presented this version (a republish is a new call). */
  presentedBy?: string;
  /** Fences: the turn and fence index, stable while the fence streams in and after it is stored. */
  anchor?: string;
  /** Log artifacts that hold a held job wait: `content`, in the pieces it was built from. */
  chunks?: LogChunk[];
}

export interface LogChunk {
  text: string;
  /** A held wait: a later chunk with the same id is a newer version of this one. */
  hold?: string;
}

const FENCE_RE = /```([a-zA-Z0-9_+-]*)[^\n]*\n([\s\S]*?)(?:```|$)/g;

const HTML_LANGS = new Set(['html', 'htm', 'xhtml']);
const SVG_LANGS = new Set(['svg']);
const MD_LANGS = new Set(['markdown', 'md', 'mdx']);
/** Skip languages that already have in-chat rendering or aren't pane-worthy. */
const SKIP_LANGS = new Set([
  'mermaid',
  'bash',
  'sh',
  'shell',
  'zsh',
  'console',
  'text',
  'plain',
  'diff',
  'json',
  'jsonc',
  'yaml',
  'yml',
  'toml',
  'ini',
  'env',
  'csv',
]);

const MIN_FENCE_CHARS = 40;
const MIN_MD_CHARS = 120;


function looksLikeHtmlDocument(content: string): boolean {
  const t = content.trim().slice(0, 200).toLowerCase();
  return (
    t.startsWith('<!doctype') ||
    t.startsWith('<html') ||
    t.startsWith('<svg') ||
    (t.startsWith('<') && /<\/(html|body|svg|div|section|main)>/i.test(content))
  );
}

function titleFromContent(kind: ArtifactKind, content: string, fallback: string): string {
  if (kind === 'html' || kind === 'svg') {
    const title = /<title[^>]*>([^<]+)<\/title>/i.exec(content)?.[1]?.trim();
    if (title) return title;
  }
  if (kind === 'markdown') {
    const heading = /^#\s+(.+)$/m.exec(content)?.[1]?.trim();
    if (heading) return heading;
  }
  if (kind === 'react') {
    const name = /export\s+default\s+(?:function|class)\s+([A-Za-z_$][\w$]*)/.exec(content)?.[1];
    if (name) return name;
  }
  return fallback;
}

function kindForLanguage(language: string, content: string): ArtifactKind | null {
  const lang = language.toLowerCase();
  if (!lang) {
    if (looksLikeHtmlDocument(content)) {
      return content.trim().toLowerCase().startsWith('<svg') ? 'svg' : 'html';
    }
    return null;
  }
  if (lang === 'log') return 'log';
  if (HTML_LANGS.has(lang)) return 'html';
  if (SVG_LANGS.has(lang)) return 'svg';
  if (MD_LANGS.has(lang)) return 'markdown';
  if (SKIP_LANGS.has(lang)) return null;
  // React / JSX often shipped as artifact-style previews in Claude — render live.
  if (lang === 'jsx' || lang === 'tsx' || lang === 'react') return 'react';
  // Only promote substantial non-trivial code fences when they look intentional.
  if (content.trim().length >= 200) return 'code';
  return null;
}

function languageLabel(kind: ArtifactKind, language: string): string {
  if (language) return language.toLowerCase();
  if (kind === 'html') return 'html';
  if (kind === 'svg') return 'svg';
  if (kind === 'markdown') return 'markdown';
  if (kind === 'log') return 'log';
  return 'code';
}


/** Leftover working pill stays only while the last wait still says the job is running. */
export function settleLogStatusAfterStream(
  artifact: ChatArtifact,
  parts?: MessagePart[],
): ChatArtifact {
  if (artifact.kind !== 'log' || artifact.status !== 'running') return artifact;
  const payload = lastCompletedJobPayload(parts);
  if (payload?.stillRunning === true) return artifact;
  const inferred = inferJobLogStatus(payload);
  if (inferred && inferred !== 'running') return { ...artifact, status: inferred };
  return { ...artifact, status: 'ok' };
}

export function joinLogChunks(prev: string, next: string): string {
  if (!next) return prev;
  if (!prev) return next;
  const trimmed = next.replace(/^\n+/, '');
  if (!trimmed) return prev;
  if (prev.endsWith(trimmed) || prev.endsWith(next)) return prev;
  const head = prev.endsWith('\n') ? prev : `${prev}\n`;
  return `${head}${trimmed}`;
}

function logChunks(art: ChatArtifact): LogChunk[] {
  return art.chunks ?? (art.content ? [{ text: art.content }] : []);
}

/**
 * The pane sees a turn again on every update, so a chunk it already has must
 * not be added twice.
 */
function mergeLogChunks(prev: LogChunk[], next: LogChunk[]): LogChunk[] {
  const out = [...prev];
  for (const chunk of next) {
    const at = chunk.hold ? out.findIndex((c) => c.hold === chunk.hold) : -1;
    if (at >= 0) out[at] = chunk;
    else if (chunk.hold || !out.some((c) => `\n${c.text}\n`.includes(`\n${chunk.text}\n`))) {
      out.push(chunk);
    }
  }
  return out;
}

/** A chunk that restates everything before it replaces it; anything else appends. */
function joinChunkText(chunks: LogChunk[]): string {
  return chunks.reduce(
    (text, c) => (c.text.startsWith(text) ? c.text : joinLogChunks(text, c.text)),
    '',
  );
}

/** Same-id log tools: append (default) or replace. Other kinds pass through. */
export function coalesceLogArtifacts(arts: ChatArtifact[]): ChatArtifact[] {
  const out: ChatArtifact[] = [];
  const logIndex = new Map<string, number>();
  for (const a of arts) {
    if (a.kind !== 'log') {
      out.push(a);
      continue;
    }
    const idx = logIndex.get(a.id);
    if (idx == null) {
      logIndex.set(a.id, out.length);
      out.push(a);
      continue;
    }
    out[idx] = mergeAppendableArtifact(out[idx]!, a);
  }
  return out;
}

/** Job waits default title to the id; keep a custom present_artifact title. */
function mergeLogTitle(prev: ChatArtifact, next: ChatArtifact): string {
  const jobId = next.id.replace(/^tool-/, '');
  const nextIsDefault = !next.title || next.title === jobId || next.title === next.id;
  if (nextIsDefault && prev.title) return prev.title;
  return next.title || prev.title;
}

/** Merge a later log chunk into the pane already on screen. */
export function mergeAppendableArtifact(prev: ChatArtifact, next: ChatArtifact): ChatArtifact {
  if (prev.kind !== 'log' || next.kind !== 'log' || prev.id !== next.id) return next;
  if (next.mode === 'replace') return next;
  const title = mergeLogTitle(prev, next);
  if (!next.content) {
    return {
      ...prev,
      title,
      status: next.status ?? prev.status,
      phase: next.phase ?? prev.phase,
    };
  }
  if (prev.chunks || next.chunks) {
    const chunks = mergeLogChunks(logChunks(prev), logChunks(next));
    return {
      ...prev,
      title,
      status: next.status ?? prev.status,
      phase: next.phase ?? prev.phase,
      chunks,
      content: joinChunkText(chunks),
    };
  }
  if (next.content === prev.content || next.content.startsWith(prev.content)) {
    return {
      ...prev,
      ...next,
      title,
      content: next.content,
    };
  }
  return {
    ...prev,
    title,
    status: next.status ?? prev.status,
    phase: next.phase ?? prev.phase,
    content: joinLogChunks(prev.content, next.content),
  };
}

/**
 * Which turn a fence belongs to: when its first part started. The same while
 * the turn streams and after it is stored (parts keep `startedAt`), unlike the
 * `live` / `msg-N` id prefixes. Undefined for an old message without parts.
 */
export function fenceTurnKey(parts: MessagePart[] | undefined): string | undefined {
  const started = parts?.find((part) => typeof part.startedAt === 'number')?.startedAt;
  return started == null ? undefined : `t${started}`;
}

/** Extract fenced artifacts from markdown agent text. */
export function extractFenceArtifacts(
  text: string,
  idPrefix = 'fence',
  turnKey?: string,
): ChatArtifact[] {
  if (!text || !text.includes('```')) return [];
  const out: ChatArtifact[] = [];
  let match: RegExpExecArray | null;
  const re = new RegExp(FENCE_RE.source, FENCE_RE.flags);
  let index = 0;
  while ((match = re.exec(text)) !== null) {
    const language = (match[1] ?? '').trim();
    const content = (match[2] ?? '').replace(/\n$/, '');
    if (content.trim().length < MIN_FENCE_CHARS) {
      index += 1;
      continue;
    }
    const kind = kindForLanguage(language, content);
    if (!kind) {
      index += 1;
      continue;
    }
    if (kind === 'markdown' && content.trim().length < MIN_MD_CHARS) {
      index += 1;
      continue;
    }
    const lang =
      kind === 'code'
        ? resolveCodeLanguage(languageLabel(kind, language), content)
        : languageLabel(kind, language);
    const title = titleFromContent(
      kind,
      content,
      kind === 'html'
        ? 'HTML artifact'
        : kind === 'svg'
          ? 'SVG artifact'
          : kind === 'markdown'
            ? 'Document'
            : kind === 'react'
              ? 'React artifact'
              : kind === 'log'
                ? 'Log'
                : `${lang} artifact`,
    );
    out.push({
      id: `${idPrefix}-${index}`,
      title,
      kind,
      language: lang,
      content,
      source: 'fence',
      ...(turnKey ? { anchor: `${turnKey}:${index}` } : {}),
    });
    index += 1;
  }
  return out;
}

function contentFromUnknown(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value;
  const rec = asRecord(value);
  if (!rec) return undefined;
  return (
    str(rec.html) ??
    str(rec.markup) ??
    str(rec.code) ??
    str(rec.text) ??
    str(rec.source) ??
    str(rec.content) ??
    (typeof rec.content === 'object' ? contentFromUnknown(rec.content) : undefined)
  );
}

const CODE_TYPE_LANGS = new Set([
  'code',
  'typescript',
  'ts',
  'tsx',
  'javascript',
  'js',
  'jsx',
  'python',
  'py',
  'ruby',
  'rb',
  'rust',
  'rs',
  'go',
  'java',
  'c',
  'cpp',
  'csharp',
  'cs',
  'php',
  'swift',
  'kotlin',
  'scala',
  'json',
  'css',
  'scss',
  'less',
  'sql',
  'graphql',
  'shell',
  'bash',
  'sh',
]);

function kindFromArtifactType(type: string | undefined, content: string): ArtifactKind {
  const t = (type ?? '').toLowerCase();
  if (t === 'log' || t === 'stream' || t === 'console') return 'log';
  if (t.includes('svg')) return 'svg';
  if (t.includes('markdown') || t === 'md') return 'markdown';
  if (t.includes('react') || t.includes('jsx') || t.includes('tsx')) return 'react';
  if (t.includes('html') || t.includes('page')) return 'html';
  if (CODE_TYPE_LANGS.has(t)) return 'code';
  if (looksLikeHtmlDocument(content)) {
    return content.trim().toLowerCase().startsWith('<svg') ? 'svg' : 'html';
  }
  if (content.trim().startsWith('#')) return 'markdown';
  return 'html';
}

/** Cursor MCP nests tool args under `{ toolName, providerIdentifier, args }`. */
export function flattenToolInput(
  input: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!input) return undefined;
  const nested = asRecord(input.args);
  if (
    nested &&
    (typeof input.toolName === 'string' || typeof input.providerIdentifier === 'string')
  ) {
    return nested;
  }
  return input;
}

export function toolShortName(name: string, input?: Record<string, unknown>): string {
  const fromName = name.replace(/^mcp__[^_]+(?:_[^_]+)*?__/, '').replace(/^mcp__/, '');
  if (fromName && fromName !== 'mcp' && fromName !== 'tool') return fromName;
  if (typeof input?.toolName === 'string' && input.toolName.trim()) return input.toolName.trim();
  return fromName;
}

function matchesPresentTool(shortName: string, suffix: string): boolean {
  return new RegExp(`${suffix}$`, 'i').test(shortName);
}


export type ArtifactExtractOptions = {
  /**
   * Resolve whole-string `$file:/abs` content refs. Defaults to Node `fs` when
   * available (unit tests / main). Renderer relies on message-parts expansion;
   * unresolved refs fail closed with an error body.
   */
  readFile?: (absPath: string) => string;
};

/** Prefer injected reader; otherwise Node `fs` without a static import. */
function artifactFileReader(
  options?: ArtifactExtractOptions,
): (absPath: string) => string {
  if (options?.readFile) return options.readFile;
  return (absPath: string) => {
    // Avoid a static `node:fs` import so the renderer bundle stays browser-safe.
    // Vitest (ESM) has no `require` — use process.getBuiltinModule when present.
    const proc = globalThis as {
      process?: {
        versions?: { node?: string };
        getBuiltinModule?: (name: string) => {
          readFileSync: (path: string, encoding: string) => string;
        };
      };
    };
    const getBuiltin = proc.process?.getBuiltinModule;
    if (typeof getBuiltin === 'function') {
      return getBuiltin('fs').readFileSync(absPath, 'utf8');
    }
    try {
      const req = Function(
        'return typeof require !== "undefined" ? require : null',
      )() as NodeRequire | null;
      if (req) return req('node:fs').readFileSync(absPath, 'utf8') as string;
    } catch {
      // fall through
    }
    throw new Error('No filesystem access to resolve $file: ref');
  };
}

function resolveArtifactContent(
  content: string,
  options?: ArtifactExtractOptions,
): string {
  return resolveWholeFileRef(content, artifactFileReader(options));
}

/** `show_plan` can return both the diagram and the checkout plan. */
function artifactRecords(
  shortName: string,
  resultRec: Record<string, unknown> | undefined,
  wrapped: Record<string, unknown> | undefined,
): Record<string, unknown>[] {
  if (matchesPresentTool(shortName, 'show_plan') && Array.isArray(resultRec?.artifacts)) {
    const list = resultRec.artifacts
      .map((item) => asRecord(item))
      .filter((item): item is Record<string, unknown> => Boolean(item));
    if (list.length) return list;
  }
  return wrapped ? [wrapped] : [];
}

/** Extract artifacts from present_artifact / Brightsy create|update_artifact tool parts. */
export function extractToolArtifacts(
  parts: MessagePart[] | undefined,
  options?: ArtifactExtractOptions,
): ChatArtifact[] {
  if (!parts?.length) return [];
  const out: ChatArtifact[] = [];
  for (const part of parts) {
    if (part.type !== 'tool') continue;
    const rawInput = asRecord(part.input);
    const shortName = toolShortName(part.name, rawInput);
    const input = flattenToolInput(rawInput);
    const result = unwrapToolResultPayload(part.result);
    const jobLog = extractJobLogArtifact(shortName, part, input, result);
    if (jobLog) {
      out.push(jobLog);
      continue;
    }
    if (
      !/^(create|update)_artifact$/i.test(shortName) &&
      !matchesPresentTool(shortName, 'present_artifact') &&
      !matchesPresentTool(shortName, 'show_plan')
    ) {
      continue;
    }

    const resultRec = asRecord(result);
    const wrapped =
      asRecord(resultRec?.data) ??
      asRecord(resultRec?.artifact) ??
      asRecord(resultRec?.plan) ??
      resultRec;
    const records = artifactRecords(shortName, resultRec, wrapped);
    const list = records.length > 0 ? records : input ? [input] : [];
    for (const record of list) {
      const type = str(record.type) ?? str(input?.type);
      const rawContent =
        contentFromUnknown(record.content) ??
        contentFromUnknown(input?.content) ??
        contentFromUnknown(record) ??
        contentFromUnknown(input);
      const resolved = rawContent != null ? resolveArtifactContent(rawContent, options) : '';
      const kind = kindFromArtifactType(type, resolved);
      const content = resolved;
      if (kind !== 'log' && (!content || content.trim().length < MIN_FENCE_CHARS)) continue;

      const artifactId =
        str(record.artifact_id) ??
        str(input?.artifact_id) ??
        str(record.id) ??
        part.id;
      const title =
        str(record.title) ??
        str(input?.title) ??
        titleFromContent(kind, content, kind === 'log' ? 'Log' : 'Artifact');
      const modeRaw = str(record.mode) ?? str(input?.mode);
      const mode = modeRaw === 'replace' ? 'replace' : modeRaw === 'append' ? 'append' : undefined;

      out.push({
        id: `tool-${artifactId}`,
        title,
        kind,
        language:
          kind === 'code'
            ? resolveCodeLanguage(languageLabel(kind, type ?? ''), content)
            : languageLabel(kind, type ?? ''),
        content,
        source: 'tool',
        status: parseLogStatus(record.status) ?? parseLogStatus(input?.status),
        phase: str(record.phase) ?? str(input?.phase),
        mode,
        presentedBy: part.id,
      });
    }
  }
  const streaming = parts.some((p) => p.type === 'tool' && p.status === 'running');
  if (streaming) return out;
  return out.map((art) => settleLogStatusAfterStream(art, parts));
}

/** Collect artifacts from a turn's text + structured parts (tools win on duplicate titles). */
export function extractArtifacts(
  text: string,
  parts?: MessagePart[],
  idPrefix = 'fence',
  options?: ArtifactExtractOptions,
): ChatArtifact[] {
  const fromTools = extractToolArtifacts(parts, options);
  const textSource =
    parts
      ?.filter((p): p is Extract<MessagePart, { type: 'text' }> => p.type === 'text')
      .map((p) => p.text)
      .join('\n\n') || text;
  const fromFences = extractFenceArtifacts(textSource, idPrefix, fenceTurnKey(parts));
  // Prefer tool artifacts; append fence ones that aren't already covered by tool content.
  const toolContents = new Set(fromTools.map((a) => a.content.trim()));
  const fences = fromFences.filter((a) => !toolContents.has(a.content.trim()));
  return coalesceLogArtifacts([...fromTools, ...fences]);
}

/**
 * Wrap a React component module (JSX/TSX, `export default`) into a standalone
 * HTML page that loads React/ReactDOM/Babel from a CDN and renders it client-side.
 * Fed through the same sandboxed iframe pipeline as `html` artifacts.
 */
export function wrapReactArtifactHtml(source: string): string {
  const safeSource = JSON.stringify(source).replace(/<\/script/gi, '<\\/script');
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<style>html,body,#root{height:100%;margin:0;}body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;}
.artifact-react-error{color:light-dark(#b91c1c,#f87171);/* theme-constant: sandboxed page; light-dark() follows its injected theme */padding:16px;white-space:pre-wrap;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;}</style>
<script src="https://unpkg.com/react@18/umd/react.development.js"></script>
<script src="https://unpkg.com/react-dom@18/umd/react-dom.development.js"></script>
<script src="https://unpkg.com/@babel/standalone@7/babel.min.js"></script>
</head>
<body>
<div id="root"></div>
<script>
(function () {
  var source = ${safeSource};
  function showError(err) {
    document.getElementById('root').innerHTML =
      '<div class="artifact-react-error"></div>';
    document.querySelector('.artifact-react-error').textContent =
      (err && err.stack) || String(err);
  }
  try {
    var transformed = Babel.transform(source, {
      presets: [['typescript', { isTSX: true, allExtensions: true }], 'react'],
      plugins: ['transform-modules-commonjs'],
      filename: 'artifact.tsx',
    }).code;
    var moduleObj = { exports: {} };
    function requireShim(name) {
      if (name === 'react') return window.React;
      if (name === 'react-dom' || name === 'react-dom/client') return window.ReactDOM;
      throw new Error('Module not available in Sideboard React preview: ' + name);
    }
    var run = new Function('module', 'exports', 'require', 'React', 'ReactDOM', transformed);
    run(moduleObj, moduleObj.exports, requireShim, window.React, window.ReactDOM);
    var Component = moduleObj.exports.default || moduleObj.exports.App || moduleObj.exports;
    if (typeof Component !== 'function') {
      throw new Error(
        'No default export component found. Export a React component, e.g. export default function App() { ... }',
      );
    }
    var root = ReactDOM.createRoot(document.getElementById('root'));
    root.render(React.createElement(Component));
  } catch (err) {
    showError(err);
  }
})();
</script>
</body>
</html>`;
}

/** Pick the newest artifact worth showing in the side column. */
export function latestArtifact(
  text: string,
  parts?: MessagePart[],
  idPrefix = 'fence',
  options?: ArtifactExtractOptions,
): ChatArtifact | null {
  const list = extractArtifacts(text, parts, idPrefix, options);
  return list.length ? list[list.length - 1]! : null;
}
