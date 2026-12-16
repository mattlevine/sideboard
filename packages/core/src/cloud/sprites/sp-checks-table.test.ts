import { describe, expect, it } from 'vitest';

/**
 * The Sprites checklist table (scripts/cloud-sec/sp-checks.mjs), which CI runs
 * as `checks.mjs --slice spc`: a row the fixture recorded as failing on real
 * Sprites must fail the run, not only an exact `FAIL` (review blocker 9).
 */

type Row = { status: 'passed' | 'failed' | 'skipped'; scope: string; file: string; title: string };
const load = async () => (await import(new URL('../../../../../scripts/cloud-sec/sp-checks.mjs', import.meta.url).href)) as {
  SP_CHECKS: Record<string, { owner: string; local?: string[]; sprites?: string }>;
  spTable(o: { slice: string; byCheck: Map<string, Row[]>; runFailed: boolean; results?: Record<string, { sprites: string; note: string }> }): { table: string; failed: boolean };
};

/** Every local half of every row passing, as a complete CI run would have it. */
function allLocalPass(checks: Awaited<ReturnType<typeof load>>['SP_CHECKS']): Map<string, Row[]> {
  const byCheck = new Map<string, Row[]>();
  for (const [id, row] of Object.entries(checks)) byCheck.set(id, (row.local ?? []).map((scope) => ({ status: 'passed', scope, file: 'x.test.ts', title: id })));
  return byCheck;
}

describe('the spc checklist table (review blocker 9)', () => {
  it('a failure recorded on real Sprites fails the run; the same row recorded as a pass does not', async () => {
    const { SP_CHECKS, spTable } = await load();
    const byCheck = allLocalPass(SP_CHECKS);
    const pass = Object.fromEntries(Object.entries(SP_CHECKS).filter(([, r]) => r.sprites).map(([id]) => [id, { sprites: 'pass', note: 'ok' }]));
    expect(spTable({ slice: 'spc', byCheck, runFailed: false, results: pass }).failed).toBe(false);
    const failing = { ...pass, 'S2-15': { sprites: 'fail', note: 'two workspaces, not three' } };
    const t = spTable({ slice: 'spc', byCheck, runFailed: false, results: failing });
    expect(t.table).toMatch(/\| S2-15 \| FAIL on Sprites: two workspaces, not three/);
    expect(t.failed).toBe(true);
  });

  it('a row the fixture must answer with no recorded result fails the run (second review)', async () => {
    const { SP_CHECKS, spTable } = await load();
    const byCheck = allLocalPass(SP_CHECKS);
    const pass = Object.fromEntries(Object.entries(SP_CHECKS).filter(([, r]) => r.sprites).map(([id]) => [id, { sprites: 'pass', note: 'ok' }]));
    const { 'S2-27': _dropped, ...missing } = pass;
    const t = spTable({ slice: 'spc', byCheck, runFailed: false, results: missing });
    expect(t.table).toMatch(/\| S2-27 \| MISSING on Sprites: no recorded fixture result/);
    expect(t.failed).toBe(true);
  });
});
