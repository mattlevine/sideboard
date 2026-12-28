import { SHIPPED_HARNESSES, type CloudHarnessId } from '../../packages/core/src/cloud/harnesses';
import type { PhoneNewChatInput } from './phone-cloud-new';
import type { ListProject, PhoneAdd } from './phone-one-list';

/**
 * New workspace and New orchestration when the phone is not on a Mac
 * (docs/system/self-hosted-cloud.md §25.7): the same sheet as with the Mac, and
 * what it asked for goes to the cloud host instead. The person never chooses
 * where. No React Native here, so core's tests run it.
 */

export type CreateTarget =
  | { kind: 'orchestration' }
  | { kind: 'project'; repoPath: string; projectId?: string; name: string }
  | { kind: 'worktree'; chatId: string; label: string };

/** What the sheet submits. */
export type CreateBody = {
  text: string;
  files: unknown[];
  links: unknown[];
  cowboy: boolean;
  selection: { kind: string; ref?: string };
  options: { agent: string; planMode?: boolean };
};

export type CreateView = { projects: ListProject[]; offline: boolean; orchestrationAway?: PhoneAdd };

export const MAC_ON_TEXT = 'Your Mac is on. Connect to it to add here.';
export const NEEDS_MAC_TEXT = 'Needs your Mac';

export function phoneCreateRow(target: CreateTarget, projects: ListProject[]): ListProject | undefined {
  if (target.kind !== 'project') return undefined;
  return projects.find((p) => (target.projectId ? p.id === target.projectId : p.path === target.repoPath));
}

/**
 * Who makes it now: undefined is the Mac. Read at each draw and at Start, so a
 * sheet left open follows the Mac going off or coming back.
 */
export function phoneCreateAway(target: CreateTarget, view: CreateView): PhoneAdd | undefined {
  if (target.kind === 'orchestration') return view.orchestrationAway;
  const row = phoneCreateRow(target, view.projects);
  if (row) return row.add;
  return view.offline ? 'needs-mac' : undefined;
}

/** The agent a create without the Mac runs: the chosen one if the cloud runs it, else Claude. */
export function phoneAwayAgent(agent: string): CloudHarnessId {
  return SHIPPED_HARNESSES.has(agent as CloudHarnessId) ? (agent as CloudHarnessId) : 'claude';
}

/** Why it cannot be made without the Mac at all, whatever is typed. */
export function phoneAwayBlocked(target: CreateTarget, away: PhoneAdd): string | null {
  if (away === 'mac-on') return MAC_ON_TEXT;
  if (target.kind === 'worktree') return 'Adding an agent needs your Mac.';
  if (away === 'away') return null;
  return target.kind === 'orchestration' ? 'This needs your Mac. To start one with it off, update your cloud from your Mac.' : 'This project needs your Mac.';
}

/** The request for the cloud host, or why this one needs the Mac. Nothing asked for is dropped unsaid. */
export function phoneAwayCreate(target: CreateTarget, away: PhoneAdd, projects: ListProject[], body: CreateBody): { input: PhoneNewChatInput } | { refuse: string } {
  const blocked = phoneAwayBlocked(target, away);
  if (blocked) return { refuse: blocked };
  if (body.files.length || body.links.length) return { refuse: 'Attachments and linked issues need your Mac. Remove them to start now.' };
  if (body.options.planMode) return { refuse: 'Plan mode needs your Mac. Turn Plan off to start now.' };
  const text = body.text.trim();
  if (!text) return { refuse: 'Say what to work on.' };
  // Claude only: the other harnesses’ shells cannot be taken away (§26.6).
  if (target.kind === 'orchestration') return { input: { kind: 'orchestration', projectId: '', project: '', repo: '', branch: '', harness: 'claude', text } };
  const row = phoneCreateRow(target, projects);
  if (!row?.id) return { refuse: 'This project needs your Mac.' };
  const branch = !body.cowboy && body.selection.kind === 'branch' ? (body.selection.ref ?? '') : '';
  return { input: { projectId: row.id, project: row.name, repo: row.repo ?? '', branch, harness: phoneAwayAgent(body.options.agent), text } };
}
