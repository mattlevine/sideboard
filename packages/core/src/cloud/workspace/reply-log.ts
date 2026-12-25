import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { applyAgentEvent, finalizeParts } from '../../agents/message-parts.js';
import type { AgentEvent, MessagePart } from '../../types/thread.js';

/**
 * The running turn's output events, appended as they arrive, so a reply cut off
 * by a machine stop is not lost (docs/system/self-hosted-cloud.md §26.1). The
 * log goes when the turn ends; one found at boot is replayed into the record.
 * Appending keeps a long turn linear, and a crash tears at most the last line.
 */
export class ReplyLog {
  /** `dir` is under the host's own folder: the agent cannot read or write it. */
  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  private file(chatId: string): string {
    return join(this.dir, `${chatId}.jsonl`);
  }

  append(chatId: string, event: AgentEvent): void {
    try {
      appendFileSync(this.file(chatId), `${JSON.stringify(event)}\n`, { mode: 0o600 });
    } catch (err) {
      // A full volume costs this copy, not the turn or the host.
      console.error(`[sideboard] reply log ${chatId}: ${(err as Error).message}`);
    }
  }

  clear(chatId: string): void {
    rmSync(this.file(chatId), { force: true });
  }

  /** The chats whose last turn never ended. */
  chats(): string[] {
    return readdirSync(this.dir).flatMap((name) => (name.endsWith('.jsonl') ? [name.slice(0, -'.jsonl'.length)] : []));
  }

  /** The reply as far as it got, and when its last output arrived. */
  read(chatId: string): { parts: MessagePart[]; at: string } {
    let parts: MessagePart[] = [];
    for (const line of readFileSync(this.file(chatId), 'utf8').split('\n')) {
      try {
        if (line) parts = applyAgentEvent(parts, JSON.parse(line) as AgentEvent);
      } catch {
        // The line a crash tore.
      }
    }
    return { parts: finalizeParts(parts), at: statSync(this.file(chatId)).mtime.toISOString() };
  }
}
