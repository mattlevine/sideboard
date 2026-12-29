/**
 * The responder: what an AI in the person's cloud may do about a run that was
 * not quiet. Types only.
 */
export type ResponderValueType = 'address' | 'account' | 'key';

/** A request the person fixed. `{value}` is the only slot the model fills. */
export interface ResponderRequest {
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  url: string;
  headers: Record<string, string>;
  body: string | null;
}

export interface ResponderAction {
  /** What the model calls it. */
  name: string;
  description: string;
  value: ResponderValueType;
  run: ResponderRequest;
  /** May also use `{result.<field>}` from the run response. Null: it cannot be undone. */
  undo: ResponderRequest | null;
  /** The responder's own key, never one the automation's run gets. */
  keyName: string;
  maxPerAlert: number;
  maxPerDay: number;
}

/** A read-only request the person fixed. */
export interface ResponderLookup {
  name: string;
  description: string;
  value: ResponderValueType;
  run: ResponderRequest;
  keyName: string;
  maxPerAlert: number;
}

export interface ResponderConfig {
  model: string;
  actions: ResponderAction[];
  lookups: ResponderLookup[];
  /** Never acted on. Addresses may be CIDR ranges. */
  protected: { addresses: string[]; accounts: string[]; keys: string[] };
  maxCallsPerDay: number;
  /** `ask`: every action waits for the person. */
  mode: 'act' | 'ask';
}

export interface ResponderActionRecord {
  id: string;
  action: string;
  value: string;
  reason: string;
  at: number;
  state: 'done' | 'asking' | 'refused' | 'failed' | 'undone';
  /** Why it was refused or failed. */
  detail: string | null;
  canUndo: boolean;
}

export interface ResponderReport {
  verdict: 'got-in' | 'attempted' | 'benign' | 'watch-failing' | 'unsure';
  /** No model wrote this: the host's own word that there is no response, and why. */
  noResponse?: true;
  summary: string;
  recommendations: string[];
  actions: ResponderActionRecord[];
}

/** What the model call is given to act with. The host implements it. */
export interface ResponderTools {
  lookup(name: string, value: string): Promise<{ ok: boolean; text: string }>;
  act(name: string, value: string, reason: string): Promise<ResponderActionRecord>;
}
