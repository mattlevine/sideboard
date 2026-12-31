import type { WebSocket } from 'ws';
import type { HostToWorkspace, WorkspaceToHost } from '../workspace/wire.js';
import type { MachineRecord } from './router.js';

/** One workspace host's control channel, bound to its machine for life. */
export class ControlConnection {
  private readonly listeners = new Set<(msg: WorkspaceToHost) => void>();
  private readonly closers = new Set<() => void>();
  closed = false;

  constructor(
    readonly machine: MachineRecord,
    private readonly ws: WebSocket,
  ) {
    ws.on('message', (data) => {
      let msg: unknown;
      try {
        msg = JSON.parse(String(data));
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object' || typeof (msg as { type?: unknown }).type !== 'string') return;
      // Closed here, a connection can still deliver what was on the way: it says nothing of the machine now.
      const { type } = msg as { type: string };
      if (this.closed && (type === 'hello' || type === 'ready')) return;
      for (const l of this.listeners) l(msg as WorkspaceToHost);
    });
    ws.on('close', () => {
      this.closed = true;
      for (const c of this.closers) c();
      this.closers.clear();
    });
  }

  send(msg: HostToWorkspace): boolean {
    if (this.closed) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  onMessage(listener: (msg: WorkspaceToHost) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onClose(listener: () => void): void {
    this.closers.add(listener);
  }

  /** Closed at once for routing: nothing more is sent to it or counted as connected. */
  close(reason = 'closed'): void {
    if (this.closed) return;
    this.closed = true;
    this.ws.close(1000, reason);
    for (const c of this.closers) c();
    this.closers.clear();
  }
}
