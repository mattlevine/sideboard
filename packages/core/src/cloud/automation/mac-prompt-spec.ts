/**
 * The spec a Mac signs for one automation
 * (docs/system/cloud-automations-mac.md): the automation as saved, with what
 * the inventory found it uses. And what about the automation has changed since,
 * which waits for the person.
 */
import { scheduleProjectPath } from '../../store/schedule-project.js';
import type { ScheduledTask } from '../../store/schedule-types.js';
import { formatScheduleWhen, type ScheduleWhen } from '../../store/schedule-when.js';
import type { Thread } from '../../types/thread.js';
import { canonicalJson, sha256B64url, utf8 } from '../encoding.js';
import type { CloudHarnessId } from '../harnesses.js';
import { listProjectId } from '../list-ids.js';
import { parsePromptSpec } from './prompt-spec.js';
import { PROMPT_SPEC_VERSION, type PromptAttachment, type PromptAutomationSpec, type PromptCloudRecord, type PromptProject } from './prompt-types.js';
import type { RunUses } from './run-uses.js';
import { zonedWhen } from './schedule-zone.js';

/** Without the thumbnail, which a run has no use for. */
export const promptAttachments = (task: Pick<ScheduledTask, 'attachments'>): PromptAttachment[] =>
  task.attachments.map(({ id, name, kind, content, path }) => ({ id, name, kind, content, ...(path ? { path } : {}) }));

const zoneOf = (when: ScheduleWhen): string | undefined => (when.kind === 'cron' || when.kind === 'weekly' ? when.tz : undefined);

export interface SpecParts {
  project: PromptProject | null;
  uses: RunUses;
}

/** Null when it cannot be sent as it is: a name, prompt, path or list is past what a spec takes. */
export function promptSpecFrom(task: ScheduledTask, parts: SpecParts, opts: { home: string; agent: CloudHarnessId }): PromptAutomationSpec | null {
  return parsePromptSpec(
    // Drops `undefined` members, so it signs and compares the same after a save.
    JSON.parse(
      JSON.stringify({
        v: PROMPT_SPEC_VERSION,
        id: task.id,
        name: task.name,
        when: zonedWhen(task.when),
        prompt: task.prompt,
        attachments: promptAttachments(task),
        chatId: task.threadId,
        project: parts.project,
        uses: parts.uses,
        agent: opts.agent,
        model: task.model,
        effort: task.effort,
        fast: task.fast,
        planMode: task.planMode,
        autonomy: task.autonomy,
        archiveChat: task.archiveChat,
        home: opts.home,
      } satisfies PromptAutomationSpec),
    ),
  );
}

/**
 * What the automation says now that the approval does not, in words. Any of
 * these waits for the person, whoever made the edit.
 */
export function promptSpecChanges(approved: PromptAutomationSpec, task: ScheduledTask, chat: (id: string) => Thread | null): string[] {
  const repoPath = scheduleProjectPath(task, chat);
  const when = zonedWhen(task.when, zoneOf(approved.when));
  const rows: Array<[string, boolean]> = [
    ['Name', task.name !== approved.name],
    [`Schedule: ${formatScheduleWhen(approved.when)} → ${formatScheduleWhen(when)}`, canonicalJson(when) !== canonicalJson(approved.when)],
    ['Prompt', task.prompt !== approved.prompt],
    ['Attachments', canonicalJson(promptAttachments(task)) !== canonicalJson(approved.attachments)],
    ['Chat', task.threadId !== approved.chatId],
    ['Project', (repoPath ? listProjectId(repoPath) : null) !== (approved.project?.projectId ?? null)],
    // One left to the default keeps the agent it was approved with.
    ['Agent', task.agent !== null && task.agent !== approved.agent],
    ['Model', task.model !== approved.model],
    ['Effort', task.effort !== approved.effort],
    ['Fast mode', task.fast !== approved.fast],
    ['Plan mode', task.planMode !== approved.planMode],
    ['Permissions', task.autonomy !== approved.autonomy],
    ['Archiving its chats', task.archiveChat !== approved.archiveChat],
  ];
  return rows.flatMap(([label, changed]) => (changed ? [label] : []));
}

/**
 * What the app's seal covers: the signature, and what an edit is judged
 * against. An edited `seen` could otherwise let a file that reaches further
 * follow on its own.
 */
export function sealedText(sig: string, record: Pick<PromptCloudRecord, 'seen' | 'answers'>): string {
  // As the record file holds them: written and read, a field that was undefined is gone.
  const judged = JSON.parse(JSON.stringify([record.seen ?? null, record.answers ?? null])) as unknown;
  return `${sig}.${sha256B64url(utf8(canonicalJson(judged)))}`;
}
