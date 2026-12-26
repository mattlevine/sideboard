import type { KillCount } from '../client/client-state.js';

/** What the cloud host's core calls on its workspace manager (host-workspaces.ts). */
export type WorkspaceHooks = {
  /** `secret`: `id@version` of what was revoked, so its kills can be counted. */
  revoked(items: { project: string; name: string; harness?: string; secret?: string }[]): void;
  lock(): number;
  kills(): Record<string, KillCount>;
  forward(workspaceId: string, op: Record<string, unknown>, wake: boolean): Promise<Record<string, unknown>>;
  opStatus(workspaceId: string, ops: { opId: string; owner: string }[], wake: boolean): Promise<Record<string, unknown>[]>;
  /** Operations the cloud host owns about workspaces (S2b: `create`, `wake`); null when the kind is not one. */
  hostOp(kind: string, op: { opId: string; fp: string; payload: unknown; principal: string }, ctx: { at: number }): Promise<{ state: 'applied' | 'refused' | 'unknown'; outcome: Record<string, unknown> } | null>;
};
