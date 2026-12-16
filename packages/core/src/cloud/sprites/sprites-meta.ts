import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MachineEvent } from '../fly/fly-workspaces.js';

/**
 * What the cloud host keeps about its workspace Sprites, because a restricted
 * token cannot set labels or metadata on a Sprite (docs/system/self-hosted-cloud.md
 * §21.3): the create's labels (op, project, repo, branch, workspace), the
 * Sprite's disk standing in for a volume, and the state transitions this host
 * made or saw, for the meter until SP-c meters dollars from `/v1/usage`.
 *
 * Nothing here is a credential. After a host loss the names themselves carry
 * the stack, project and create (naming.ts), and `--recover` re-adopts from the
 * verified inventory (§18.5).
 */

export type SpriteMeta = { metadata: Record<string, string>; volumeId: string | null; events: MachineEvent[] };

type File = { v: 1; volumes: Record<string, { name: string; sprite: string | null; createdAt: number }>; sprites: Record<string, SpriteMeta> };

const MAX_EVENTS = 200;

export class SpritesMetaStore {
  private data: File = { v: 1, volumes: {}, sprites: {} };
  private readonly path: string | null;

  constructor(dir: string | null) {
    this.path = dir ? join(dir, 'sprites-meta.json') : null;
    if (this.path && existsSync(this.path)) {
      try {
        const f = JSON.parse(readFileSync(this.path, 'utf8')) as File;
        if (f.v === 1 && f.volumes && f.sprites) this.data = f;
      } catch {
        // unreadable: start empty; the names still say what each Sprite is
      }
    }
  }

  private save(): void {
    if (!this.path) return;
    mkdirSync(join(this.path, '..'), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
    renameSync(tmp, this.path);
  }

  addVolume(id: string, name: string, now: number): void {
    this.data.volumes[id] = { name, sprite: null, createdAt: now };
    this.save();
  }

  volumes(): { id: string; name: string; sprite: string | null }[] {
    return Object.entries(this.data.volumes).map(([id, v]) => ({ id, name: v.name, sprite: v.sprite }));
  }

  volumeSprite(id: string): string | null {
    return this.data.volumes[id]?.sprite ?? null;
  }

  dropVolume(id: string): void {
    delete this.data.volumes[id];
    this.save();
  }

  get(name: string): SpriteMeta | null {
    return this.data.sprites[name] ?? null;
  }

  put(name: string, metadata: Record<string, string>, volumeId: string | null): void {
    const prev = this.data.sprites[name];
    this.data.sprites[name] = { metadata: { ...(prev?.metadata ?? {}), ...metadata }, volumeId, events: prev?.events ?? [] };
    if (volumeId && this.data.volumes[volumeId]) this.data.volumes[volumeId].sprite = name;
    this.save();
  }

  setKey(name: string, key: string, value: string): void {
    const m = this.data.sprites[name] ?? { metadata: {}, volumeId: null, events: [] };
    m.metadata[key] = value;
    this.data.sprites[name] = m;
    this.save();
  }

  event(name: string, e: MachineEvent): void {
    const m = this.data.sprites[name] ?? { metadata: {}, volumeId: null, events: [] };
    const last = m.events.at(-1);
    if (last && last.status === e.status && last.timestamp === e.timestamp) return;
    m.events.push(e);
    if (m.events.length > MAX_EVENTS) m.events.splice(0, m.events.length - MAX_EVENTS);
    this.data.sprites[name] = m;
    this.save();
  }

  drop(name: string): void {
    const m = this.data.sprites[name];
    if (m?.volumeId) delete this.data.volumes[m.volumeId];
    delete this.data.sprites[name];
    this.save();
  }
}
