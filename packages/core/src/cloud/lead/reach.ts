import { elapsedSince, type Stamp } from './fence.js';

/**
 * Whether an attempt to reach the cloud host has failed since this Mac last
 * woke or the app launched (docs/system/self-hosted-cloud.md §25.3, "Keep
 * working here"). Only then does a message typed here choose to work without
 * the cloud: before it, the cloud has not had the chance to say it took over.
 */

/** Right after a launch or a wake the network is still coming up: a failure then says nothing. */
const SETTLE_MS = 10_000;
/** Attempts repeat while the cloud is out of reach, so an older failure says nothing about now. */
const FRESH_MS = 60_000;
/** A longer gap between ticks was a sleep this process was not told of. */
const SLEPT_MS = 20_000;

export class Reach {
  private since: Stamp;
  private ticked: Stamp;
  private failedAt: Stamp | null = null;
  private heardSince: Stamp | null = null;

  constructor(
    private readonly now: () => Stamp,
    private readonly settleMs = SETTLE_MS,
  ) {
    this.since = this.ticked = now();
  }

  /** A launch, a sleep notice or a wake: what failed before says nothing any more. */
  restart(): void {
    this.since = this.ticked = this.now();
    this.failedAt = this.heardSince = null;
  }

  tick(): void {
    if (elapsedSince(this.now(), this.ticked) >= SLEPT_MS) this.restart();
    this.ticked = this.now();
  }

  answered(): void {
    this.failedAt = null;
    this.heardSince ??= this.now();
  }

  /** How long the host has been answering without a break. */
  heardFor(): number {
    this.tick();
    return this.heardSince ? elapsedSince(this.now(), this.heardSince) : 0;
  }

  failed(): void {
    this.tick();
    this.heardSince = null;
    if (elapsedSince(this.now(), this.since) >= this.settleMs) this.failedAt = this.now();
  }

  outOfReach(): boolean {
    this.tick();
    return this.failedAt !== null && elapsedSince(this.now(), this.failedAt) < FRESH_MS;
  }
}
