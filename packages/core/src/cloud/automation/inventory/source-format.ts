/** Python's two ways of putting values into a text, when every value is told. */

/** `'a %s' % values`; null when one is missing or one is left over. */
export function percentFormat(template: string, args: ReadonlyArray<string | null>): string | null {
  let used = 0;
  let missing = false;
  const out = template.replace(/%([sd%])|%/g, (_, kind: string | undefined) => {
    if (kind === '%') return '%';
    const arg = kind ? args[used++] : null;
    if (arg === null || arg === undefined) missing = true;
    return arg ?? '';
  });
  return missing || used !== args.length ? null : out;
}

/** `'a {} {name}'.format(…)`; a field with anything more to it is not told. */
export function braceFormat(template: string, placed: ReadonlyArray<string | null>, named: ReadonlyMap<string, string | null>): string | null {
  let at = 0;
  let missing = false;
  const out = template.replace(/\{\{|\}\}|\{([^{}]*)\}|[{}]/g, (all, field: string | undefined) => {
    if (all === '{{') return '{';
    if (all === '}}') return '}';
    const value = field === '' ? placed[at++] : field !== undefined && /^\d+$/.test(field) ? placed[Number(field)] : field !== undefined ? named.get(field) : null;
    if (value === null || value === undefined) missing = true;
    return value ?? '';
  });
  return missing ? null : out;
}
