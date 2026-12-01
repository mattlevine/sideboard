/** Shared shape for composer agent model pickers. */
export type AgentModelInfo = {
  id: string;
  displayName: string;
  description?: string;
  /** Other ids the vendor accepts for this model (Cursor / Grok Build catalog). */
  aliases?: string[];
};

/** @deprecated Prefer {@link AgentModelInfo} — same shape. */
export type CursorModelInfo = AgentModelInfo;
