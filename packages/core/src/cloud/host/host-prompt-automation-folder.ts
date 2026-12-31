/**
 * A prompt run's files between the cloud host and its workspace, over the
 * control channel (workspace/run-folder-wire.ts): the bundle before the turn,
 * and the return after it. Both wake the workspace. What comes back is the
 * machine's own word, so it is checked against what that run was sent.
 */
import {
  parseRunReturn,
  RUN_PART_CHARS,
  RUN_PARTS_MAX,
  type RunBundle,
  type RunFilesAnswer,
  type RunReturn,
  type RunReturnAnswer,
} from '../workspace/run-folder-wire.js';
import type { CloudHost } from './cloud-host.js';
import type { CarriedBundle } from './host-prompt-automation-files.js';
import { poolOf, reachWorkspace } from './host-takeover.js';

/** Up to 10 MB of files, sent and written. */
const FILES_TIMEOUT_MS = 2 * 60_000;

async function reach(host: CloudHost, workspaceId: string) {
  const attached = poolOf(host);
  const reached = attached && (await reachWorkspace(attached, workspaceId));
  if (!reached) throw new Error('your cloud workspace did not start');
  return { ...reached, workspaces: attached.workspaces };
}

/** Resolves once the workspace says it holds exactly this bundle. */
export async function sendRunFiles(host: CloudHost, workspaceId: string, run: string, { parts, digest }: CarriedBundle): Promise<void> {
  const { conn, machineId, workspaces } = await reach(host, workspaceId);
  const reply = await workspaces.ask(
    machineId,
    (id) => parts.forEach((data, part) => conn.send({ type: 'run-files', id, run, part, parts: parts.length, data })),
    FILES_TIMEOUT_MS,
  );
  const answer = reply.body as RunFilesAnswer | undefined;
  if (answer?.ok !== true) {
    const why = answer && typeof answer.error === 'string' ? `: ${answer.error.slice(0, 200)}` : '';
    throw new Error(`your cloud workspace did not take the run’s files${why}`);
  }
  if (answer.bundle !== digest) throw new Error('your cloud workspace took other files than it was sent');
}

/** What the run left, part by part. */
export async function takeRunReturn(host: CloudHost, workspaceId: string, sent: Pick<RunBundle, 'run' | 'uses'>): Promise<RunReturn> {
  const { conn, machineId, workspaces } = await reach(host, workspaceId);
  const parts: string[] = [];
  let count = 1;
  for (let part = 0; part < count; part++) {
    const reply = await workspaces.ask(machineId, (id) => conn.send({ type: 'run-return', id, run: sent.run, part }));
    const answer = reply.body as RunReturnAnswer | undefined;
    const whole =
      answer?.ok === true &&
      typeof answer.data === 'string' &&
      answer.data.length <= RUN_PART_CHARS &&
      Number.isSafeInteger(answer.parts) &&
      answer.parts >= 1 &&
      answer.parts <= RUN_PARTS_MAX &&
      (part === 0 || answer.parts === count);
    if (!whole) throw new Error('your cloud workspace did not return what the run left');
    count = answer.parts;
    parts.push(answer.data);
  }
  const returned = parseRunReturn(parts.join(''), sent);
  if (!returned) throw new Error('your cloud workspace returned something else than the run was sent');
  return returned;
}
