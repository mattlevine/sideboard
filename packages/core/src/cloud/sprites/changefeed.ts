import { workspacePrefix } from './naming.js';
import type { Sprite, SpritesApi } from './sprites-api.js';

/**
 * Pins follow the platform, not only this host (docs/system/self-hosted-cloud.md
 * §21.3, "Invalidation and resume"). A Sprite can stop without the host: idle
 * (warm), a spend limit (cold), the in-VM self-stop (cold), a suspend. Each
 * workspace's changefeed (`GET /v1/sprites/{name}/changefeed`, which the host
 * token may follow) reports it; the watcher then forgets that boot's pin, so a
 * Sprite that resumes holds only credentials the router refuses until the
 * host re-keys it. A feed lasts at most an hour; the watcher reconnects, and
 * the list of Sprites to follow is refreshed on each `sync`.
 */

export type ChangeWatcherOptions = {
  api: SpritesApi;
  stack: string;
  onStopped: (sprite: string, status: Sprite['status']) => void;
  retryMs?: number;
};

export class ChangeWatcher {
  private readonly follows = new Map<string, AbortController>();
  private closed = false;

  constructor(private readonly o: ChangeWatcherOptions) {}

  /** Follow every workspace Sprite this host knows; stop following the rest. */
  async sync(): Promise<void> {
    if (this.closed) return;
    const names = new Set((await this.o.api.listSprites()).map((s) => s.name).filter((n) => n.startsWith(workspacePrefix(this.o.stack))));
    for (const [name, ctl] of this.follows) if (!names.has(name)) (ctl.abort(), this.follows.delete(name));
    for (const name of names) if (!this.follows.has(name)) this.follow(name);
  }

  get following(): string[] {
    return [...this.follows.keys()];
  }

  private follow(name: string): void {
    const ctl = new AbortController();
    this.follows.set(name, ctl);
    const loop = async () => {
      while (!ctl.signal.aborted && !this.closed) {
        await this.o.api
          .followChanges(name, (s) => s.status !== 'running' && this.o.onStopped(name, s.status), ctl.signal)
          .catch(() => {});
        if (!ctl.signal.aborted) await new Promise((r) => setTimeout(r, this.o.retryMs ?? 5_000));
      }
    };
    void loop();
  }

  close(): void {
    this.closed = true;
    for (const ctl of this.follows.values()) ctl.abort();
    this.follows.clear();
  }
}
