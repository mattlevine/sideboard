/**
 * What only the person can say, for the approval screen to ask, and what they
 * said. Taking the inventory again with the answers fills in what was missing.
 */

export type InventoryAsk =
  /**
   * The Vercel team and projects a run may read, to pick or confirm against the
   * connected account, which resolves `teamSlug` and `allProjects`. Ids found.
   */
  | { kind: 'vercel'; why: string; teamId: string | null; projects: string[]; teamSlug: string | null; allProjects: boolean }
  /** The Supabase project its queries go to. */
  | { kind: 'supabase-project'; why: string }
  /** The chat a run posts to. */
  | { kind: 'post-chat'; why: string }
  /** Queries left out only because they call functions of the project's own. */
  | { kind: 'functions'; why: string; queries: Array<{ project: string | null; text: string; calls: string[] }> }
  /** Queries the run cannot send, so it loses what they check. To accept, by `id`. */
  | { kind: 'unchecked'; why: string; queries: Array<{ id: string; what: string }> };

export interface InventoryAnswers {
  vercel?: { teamId: string; projects: string[] };
  supabaseProject?: string;
  postChatId?: string;
  /** Functions the person allows a listed query to call. */
  functions?: string[];
  /** Ids of the queries the person accepts the cloud run goes without. */
  accepted?: string[];
  /** Instruction files from outside the job's folder to leave out. */
  without?: string[];
}
