/**
 * What the alerts keep of one run (docs/system/cloud-automations-alerts.md):
 * the words of a command automation's, and what a prompt automation's history
 * row and last words wait on.
 */
import { cutMiddle } from '../../orchestrator/command-outbox.js';
import type { PromptAutomationSpec } from '../automation/prompt-types.js';
import type { AutomationRunResult } from '../automation/types.js';
import { ALERT_TEXT_BYTES, type AlertIndex } from './host-alert-store.js';

/** What a run printed, as plain text. */
export function runText(result: AutomationRunResult): string {
  const blocks = [
    ...result.attempts.map((a, i) => `Attempt ${i + 1} (${a.status}):\n${a.output.replace(/\n$/, '')}`),
    ...result.notifications.map((n) => `Notification:\n${n}`),
    ...(result.refused.length ? [`Your cloud refused these requests:\n${result.refused.join('\n')}`] : []),
  ];
  return cutMiddle(blocks.join('\n\n'), ALERT_TEXT_BYTES, 'the rest was not kept');
}

const KEPT = 200;

function keep<T>(map: Map<string, T>, run: string, value: T): void {
  map.set(run, value);
  if (map.size > KEPT) map.delete(map.keys().next().value!);
}

/** By prompt run, in this process. What it found may be told before its end is recorded, or after. */
export class PromptRunNotes {
  /** Its history row, once its end is recorded, and whether that pushed. */
  private readonly ended = new Map<string, { row: string; pushed: boolean }>();
  private readonly found = new Map<string, string>();
  private readonly replies = new Map<string, { spec: PromptAutomationSpec; text: string }>();

  /** A run that found something is not quiet, and its row leads to the alert. */
  link(index: AlertIndex, run: string, alertId: string): void {
    const key = this.ended.get(run)?.row;
    const row = index.runs.find((r) => r.run === key);
    if (row) Object.assign(row, { alertId, quiet: false });
    else keep(this.found, run, alertId);
  }

  /** The alert of what it found, told before its row was made. */
  foundBy(run: string): string | undefined {
    return this.found.get(run);
  }

  record(run: string, row: string): void {
    keep(this.ended, run, { row, pushed: false });
  }

  pushedAtEnd(run: string, pushed: boolean): void {
    keep(this.ended, run, { row: this.ended.get(run)!.row, pushed });
  }

  /** Whether its recorded end pushed; undefined while it is not recorded. */
  pushed(run: string): boolean | undefined {
    return this.ended.get(run)?.pushed;
  }

  hold(run: string, spec: PromptAutomationSpec, text: string): void {
    keep(this.replies, run, { spec, text });
  }

  held(run: string): { spec: PromptAutomationSpec; text: string } | undefined {
    const reply = this.replies.get(run);
    this.replies.delete(run);
    return reply;
  }
}
