import { readFileSync } from 'node:fs';
import { expandFileRefsInValue, resolveWholeFileRef } from './file-ref.js';

export function readAbsoluteFileUtf8(absPath: string): string {
  return readFileSync(absPath, 'utf8');
}

/** Resolve a whole-string `$file:/abs` ref using the local filesystem. */
export function resolveFileRefContent(value: string): string {
  return resolveWholeFileRef(value, readAbsoluteFileUtf8);
}

/** Expand nested whole-value `$file:` refs (tool_use input / CallDynamicTool args). */
export function expandToolInputFileRefs<T>(value: T): T {
  return expandFileRefsInValue(value, readAbsoluteFileUtf8) as T;
}
