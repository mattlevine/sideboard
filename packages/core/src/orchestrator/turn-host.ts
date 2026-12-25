import type { SpawnTurnHandle } from '../agents/stream-turn.js';
import type { AgentTurnInput } from '../agents/turn-input.js';
import type { AgentEvent, Thread } from '../types/thread.js';

/**
 * Where a turn runs when this process must not touch the checkout: a cloud
 * workspace, where the runner is one user and the checkout and the harness
 * belong to another (docs/system/self-hosted-cloud.md §26.1).
 *
 * With one set, the runner reads and runs nothing in the checkout (no git,
 * settings, @files, plan file, run scripts or PR reads), since a file or git
 * config there is the agent's to choose and would act with the runner's rights.
 * The thread record, queue, stop, retries and message parts are unchanged.
 */
export interface IsolatedTurnHost {
  /** Start this turn's harness. Once `stopped()` is true, start nothing. */
  spawnTurn(
    thread: Thread,
    input: AgentTurnInput,
    onEvent: (event: AgentEvent) => void,
    stopped: () => boolean,
  ): Promise<SpawnTurnHandle>;
}
