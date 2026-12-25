import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Machine } from './resume-rig.js';

/**
 * Claude Code writes some records only when a server-side feature gate is on, and reads its gates from the config file's
 * cache (`cachedGrowthBookFeatures` in `.claude.json`) unless `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` is set, which
 * the rig used to set on every run, so none of them were ever seen against the fake model server. A turn with `gates`
 * (`turnFor`, `sdkTurn`) leaves that variable out, and the machine holds the gate the test needs, as a Mac's CLI does.
 *
 * Without network the CLI cannot refresh its gates (it tries the proxy that is not there, and gives up), so the cache stands.
 */

/**
 * The gate that makes the CLI write `data-flow-records` and `data-flow-incomplete`: found by bisecting the 1,984 gates
 * a Mac's CLI had cached down to this one (2.1.347 and 2.1.358 alike). Its name is a codename; its value is a boolean.
 */
export const DATA_FLOW_GATE = 'tengu_pewter_grebe';

/** Put `gates` in the machine's gate cache, keeping whatever else its config holds (a stored login's account). Call after `signIn`. */
export async function seedFeatureGates(machine: Machine, gates: Record<string, boolean> = { [DATA_FLOW_GATE]: true }): Promise<void> {
  for (const file of [join(machine.claudeHome, '.claude.json'), join(machine.home, '.claude.json')]) {
    const current = await readFile(file, 'utf8').then((text) => JSON.parse(text) as Record<string, unknown>, () => ({ hasCompletedOnboarding: true }));
    await writeFile(file, JSON.stringify({ ...current, cachedGrowthBookFeatures: gates, cachedGrowthBookFeaturesAt: Date.now() }));
  }
}
