/** Which of the @mentions reaching this Mac run, and in what order. */
import { isSlackStopCommand, type SlackInboundMessage } from './socket-mode.js';

/** Serialize send+wait so two replacement turns do not overlap. Interrupt happens before this queue. */
let handleChain: Promise<void> = Promise.resolve();

function enqueueHandle(fn: () => Promise<void>): Promise<void> {
  const run = handleChain.then(fn, fn);
  handleChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export interface SlackTurnOrder {
  /** Unset for a held message: a later one does not replace it. */
  inboundGeneration?: number;
  currentInboundGeneration: () => number;
}

export class SlackInboundOrder {
  private latest = 0;
  /** `stop`s seen per `team:user`; a held mention queued before one does not run. */
  private readonly stops = new Map<string, number>();

  private stopsFor(msg: SlackInboundMessage): number {
    return this.stops.get(`${msg.teamId}:${msg.userId}`) ?? 0;
  }

  /** Call for every message, DMs too, before it is queued or handed on. */
  noteStop(msg: SlackInboundMessage): void {
    if (!isSlackStopCommand(msg.text)) return;
    this.stops.set(`${msg.teamId}:${msg.userId}`, this.stopsFor(msg) + 1);
  }

  /**
   * Queue a channel @mention's turn. A newer one replaces it, except that
   * messages the relay held arrive together and each runs in turn.
   */
  mention(
    msg: SlackInboundMessage,
    run: (turn: SlackTurnOrder) => Promise<void>,
    log: (line: string) => void,
  ): Promise<void> {
    const generation = msg.held ? undefined : ++this.latest;
    const stopsBefore = this.stopsFor(msg);
    return enqueueHandle(async () => {
      const stopped = msg.held && this.stopsFor(msg) !== stopsBefore;
      if (stopped || (generation !== undefined && generation !== this.latest)) {
        log(`skip ${stopped ? 'stopped' : 'superseded'} ${msg.kind} ${msg.ts}`);
        return;
      }
      await run({ inboundGeneration: generation, currentInboundGeneration: () => this.latest });
    });
  }
}
