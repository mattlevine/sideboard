/** One line (whitespace collapsed), clipped to `max` characters with an ellipsis. */
export function clipOneLine(text: string | null | undefined, max: number): string {
  const one = (text ?? '').replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}
