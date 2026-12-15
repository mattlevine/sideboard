import { WebSocket } from 'ws';

/** A test socket that records every message and waits for one by type. */
export type Sock = {
  send(message: unknown): void;
  waitFor(type: string, timeoutMs?: number): Promise<Record<string, unknown>>;
  seen(type: string): Record<string, unknown>[];
  closed: Promise<number>;
  close(): void;
  /** Stop reading (a peer that stops draining its socket), and start again. */
  pause(): void;
  resume(): void;
};

export function connect(url: string): Promise<Sock> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const all: Record<string, unknown>[] = [];
    const waiters: Array<{ type: string; from: number; done: (m: Record<string, unknown>) => void }> = [];
    let closedResolve: (code: number) => void = () => {};
    const closed = new Promise<number>((r) => (closedResolve = r));
    ws.on('close', (code) => closedResolve(code));
    ws.on('message', (data) => {
      const msg = JSON.parse(String(data)) as Record<string, unknown>;
      all.push(msg);
      for (const w of [...waiters]) {
        if (msg.type === w.type) {
          waiters.splice(waiters.indexOf(w), 1);
          w.done(msg);
        }
      }
    });
    ws.on('error', reject);
    ws.on('open', () => {
      let cursor = 0;
      resolve({
        send: (message) => ws.send(JSON.stringify(message)),
        waitFor: (type, timeoutMs = 3000) => {
          const idx = all.findIndex((m, i) => i >= cursor && m.type === type);
          if (idx >= 0) {
            cursor = idx + 1;
            return Promise.resolve(all[idx]!);
          }
          return new Promise((done, deny) => {
            const timer = setTimeout(() => deny(new Error(`timed out waiting for ${type}`)), timeoutMs);
            waiters.push({
              type,
              from: cursor,
              done: (m) => {
                clearTimeout(timer);
                cursor = all.length;
                done(m);
              },
            });
          });
        },
        seen: (type) => all.filter((m) => m.type === type),
        closed,
        close: () => ws.close(),
        pause: () => ws.pause(),
        resume: () => ws.resume(),
      });
    });
  });
}
