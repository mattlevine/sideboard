/**
 * "Continue in cloud when the Mac is closed" for a prompt automation, as the
 * app's renderer sees it (docs/system/cloud-automations-mac.md). Types only.
 */
import type { InventoryAnswers } from '../cloud/automation/inventory/asks.js';

export type CloudPromptState =
  | 'off'
  /** Approved, and not yet with the host. */
  | 'waiting'
  /** The host has it and it is not armed: its trial run is owed or going. */
  | 'trial'
  | 'ready'
  | 'paused'
  /** Changed since it was approved. The cloud keeps running what was approved. */
  | 'changed'
  | 'not-ready'
  | 'unreached'
  | 'stopping';

export interface CloudPromptView {
  id: string;
  state: CloudPromptState;
  /** One or two short sentences under the switch. */
  status: string;
  /** The job runs on Claude, which also prepares the list. */
  claude: boolean;
  /** The line in the list; null: nothing to say. */
  line: string | null;
  approvedAt: number | null;
  /** What differs from the approval, in words. */
  changes: string[];
}

export interface CloudPromptPick {
  id: string;
  name: string;
  selected: boolean;
}

export interface CloudPromptFile {
  path: string;
  why: string;
}

/** The approval screen: what one cloud run would use, before anything is sent. */
export interface CloudPromptReview {
  /** Names what was shown; `approve` takes it. */
  token: string;
  id: string;
  name: string;
  when: string;
  agent: string;
  prompt: string;
  attachments: string[];
  /** What leaves the Mac, then the main risk. Also what the confirmation says. */
  leaves: string[];
  risk: string;
  project: string | null;
  source: CloudPromptFile[];
  /** Instruction and memory files from the job's own folders. */
  instructions: CloudPromptFile[];
  /** Instruction and memory files from outside them: each can be left out. */
  outside: CloudPromptFile[];
  /** Left out by the person; each can be put back. */
  without: string[];
  state: CloudPromptFile[];
  /** Sealed: the only sites it reaches besides its connections'. Open: the whole web. */
  open: boolean;
  sites: string[];
  tools: string[];
  mcp: string[];
  keys: string[];
  command: string | null;
  /** What each connection may be asked. */
  limits: string[];
  queries: Array<{ project: string; text: string }>;
  unchecked: Array<{ id: string; what: string; accepted: boolean }>;
  functions: Array<{ name: string; allowed: boolean; queries: string[] }>;
  vercel: {
    teams: Array<{ id: string; name: string }>;
    teamId: string | null;
    projects: CloudPromptPick[];
    /** The most a run takes: no more may be picked. */
    max: number;
    /** The list was cut. */
    more: boolean;
  } | null;
  supabase: {
    /** Named by its code: always included. */
    found: Array<{ id: string; name: string }>;
    /** The account's, to say the one its code does not name; null: it names them all. */
    choose: CloudPromptPick[] | null;
  } | null;
  postsTo: { chatId: string; title: string } | null;
  /** To pick the chat it posts to, when that could not be told. */
  postChoices: Array<{ id: string; title: string }>;
  cannotFollow: string[];
  notCovered: string[];
  /** Why it cannot be switched on; empty: it can. */
  blockers: string[];
  /** As they were used, to send back with a change. */
  answers: InventoryAnswers;
}

export interface CloudPromptApi {
  /** Null: the host takes no prompt automations, and nothing about them shows. */
  getCloudPrompt(id: string): Promise<CloudPromptView | null>;
  /** The list line of each one that has something to say, by id. */
  listCloudPromptLines(): Promise<Record<string, string>>;
  /**
   * Works out what a run uses, sending the job's prompt and files to Claude for
   * that: call it only once the person has gone on. Nothing goes to the cloud.
   */
  reviewCloudPrompt(id: string, answers?: InventoryAnswers): Promise<CloudPromptReview>;
  /** Asks the person once more in a native dialog; false: they said no. */
  approveCloudPrompt(token: string): Promise<boolean>;
  /** Switches it off; the cloud's copy is deleted. */
  stopCloudPrompt(id: string): Promise<void>;
}
