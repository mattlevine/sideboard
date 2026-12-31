/** A prompt automation that uses nothing: what a spec's `uses` holds when a test is not about it. */
import type { RunUses } from '../automation/run-uses.js';

export const USES_NOTHING: RunUses = {
  folder: null,
  source: [],
  instructions: [],
  state: [],
  limits: null,
  queries: [],
  projectKeys: [],
  mcp: [],
  tools: [],
  network: { mode: 'open' },
  command: null,
  postsTo: null,
};
