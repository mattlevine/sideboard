/**
 * Command automations an agent suggested. A proposal never runs: the person
 * opens it in the editor, and saving goes through the same confirmation as any
 * other command automation.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  checkCommand,
  checkCommandWhen,
  checkFolder,
  checkStateFiles,
  commandName,
} from './command-definition.js';
import { appDataDir } from './paths.js';
import { writePrivateFile } from './private-file.js';
import type { ScheduleWhen } from './schedule-when.js';

/** Oldest are dropped past this. */
const PROPOSAL_LIMIT = 5;

export interface CommandProposal {
  id: string;
  name: string;
  command: string;
  cwd: string;
  stateFiles: string[];
  /** Chat the agent suggests for the output. */
  threadId: string | null;
  when: ScheduleWhen;
  /** Chat that proposed it. */
  proposedBy: string | null;
  createdAt: string;
}

export function commandProposalsPath(): string {
  return join(appDataDir(), 'command-proposals.json');
}

export function listCommandProposals(): CommandProposal[] {
  const path = commandProposalsPath();
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return Array.isArray(parsed)
      ? (parsed as CommandProposal[]).filter((row) => row && typeof row.command === 'string' && row.when)
      : [];
  } catch {
    return [];
  }
}

function writeAll(rows: CommandProposal[]): void {
  writePrivateFile(commandProposalsPath(), `${JSON.stringify(rows, null, 2)}\n`);
}

export function proposeCommandAutomation(input: {
  name?: string | null;
  command: string;
  cwd: string;
  stateFiles?: string[] | null;
  threadId?: string | null;
  when: ScheduleWhen;
  proposedBy?: string | null;
}): CommandProposal {
  const command = checkCommand(input.command);
  const cwd = checkFolder(input.cwd);
  const proposal: CommandProposal = {
    id: randomUUID(),
    name: commandName(input.name, command),
    command,
    cwd,
    stateFiles: checkStateFiles(input.stateFiles, cwd),
    threadId: input.threadId?.trim() || null,
    when: checkCommandWhen(input.when),
    proposedBy: input.proposedBy?.trim() || null,
    createdAt: new Date().toISOString(),
  };
  writeAll([...listCommandProposals(), proposal].slice(-PROPOSAL_LIMIT));
  return proposal;
}

export function removeCommandProposal(id: string): void {
  writeAll(listCommandProposals().filter((row) => row.id !== id));
}
