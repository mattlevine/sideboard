/**
 * One way the program can reach a piece of code: which call gave a function its
 * arguments, and which item a loop is on. Under a frame a name may have a value
 * it does not have in the text alone.
 */
import type { SourceFile } from './source-model.js';
import type { Span } from './source-shape.js';

export type Bound =
  /** Written at `span`, read as it is seen from there. */
  | { file: SourceFile; span: Span; frame: Frame }
  | { text: string }
  | { tuple: Bound[] }
  /** Given, and it cannot be told. */
  | null;

export interface Frame {
  /** The file and function (-1: its top) whose names are bound. */
  file: SourceFile | null;
  scope: number;
  bound: ReadonlyMap<string, Bound>;
  /** Names a comprehension gives, its own: no statement writes them. */
  own?: ReadonlySet<string>;
  /** The call that gave the values, to report it. */
  site: { file: string; line: number } | null;
}

/** No call and no loop: what the text alone says. */
export const PLAIN: Frame = { file: null, scope: -1, bound: new Map(), site: null };
