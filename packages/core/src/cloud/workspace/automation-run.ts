/**
 * One firing, inside an automation's machine: lay out the run folder, run the
 * command the way the Mac does (orchestrator/command-run.ts), and hand back
 * what it printed, what it raised and, from a counted run, its state. No model,
 * no sign-in, no key: `env` holds placeholders (docs/system/cloud-automations-sandbox.md).
 */
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { runCommandAttempt } from '../../orchestrator/command-exec.js';
import { cutMiddle, readOutbox } from '../../orchestrator/command-outbox.js';
import { runCommandAttempts, type CommandRunOutcome } from '../../orchestrator/command-run.js';
import { redactKeys, type Secret } from '../../store/command-keys.js';
import { withAppDataDir } from '../../store/paths.js';
import { ATTEMPT_OUTPUT_BYTES, checkBundle, RESULT_MARKER, SANDBOX, type SandboxRequest, type SandboxResponse } from '../automation/sandbox.js';
import type { AutomationAttempt, AutomationGrant, AutomationRunResult } from '../automation/types.js';
import { collectState, layOut, ownStateFiles, readNotifications, type RunUser } from './automation-files.js';
import { makePin, realVendorNet, takePin, vendorSidecar, type VendorNet } from './automation-keys.js';
import { endUserProcesses, prepareMachine } from './automation-machine.js';

/** What the run needs of the machine. {@link realMachine} is the Sprite's; a test stands in. */
export type SandboxMachine = {
  work: string;
  notifications: string;
  user: RunUser;
  /** Put in front of the command: it takes no new privileges. */
  prefix: string;
  path: string;
  prepare(grant: AutomationGrant): void;
  endUserProcesses(): void;
  checkHome?: (home: string) => void;
};

export const realMachine = (): SandboxMachine => ({
  work: SANDBOX.work,
  notifications: SANDBOX.notifications,
  user: { uid: SANDBOX.uid, gid: SANDBOX.gid },
  prefix: '/usr/bin/setpriv --no-new-privs -- ',
  path: `${SANDBOX.lib}/bin:/usr/local/bin:/usr/bin:/bin`,
  prepare: (grant) => prepareMachine(grant.home),
  endUserProcesses: () => endUserProcesses(),
});

/**
 * The keys proxy stands here (automation-keys.ts): it may add to the run's
 * variables, and stays up until the run ends.
 */
export type SandboxSidecar = (env: Record<string, string>, grant: AutomationGrant) => Promise<{ env: Record<string, string>; close(): Promise<void> | void }>;

function commandEnv(grant: AutomationGrant, env: Record<string, string>, machine: SandboxMachine): NodeJS.ProcessEnv {
  return {
    PATH: machine.path,
    HOME: grant.home,
    USER: SANDBOX.user,
    LOGNAME: SANDBOX.user,
    SHELL: '/bin/sh',
    LANG: 'C.UTF-8',
    PYTHONUNBUFFERED: '1',
    NO_UPDATE_NOTIFIER: '1',
    VERCEL_TELEMETRY_DISABLED: '1',
    SIDEBOARD_NOTIFY_FILE: machine.notifications,
    ...grant.variables,
    ...env,
  };
}

/** Every attempt with what it printed; a note about a silent failure goes on the last. */
export function attemptsOf(id: string, outcome: CommandRunOutcome): { attempts: AutomationAttempt[]; loud: boolean } {
  const outbox = readOutbox(id);
  const note = outbox.find((e) => e.attempt === 0)?.output;
  const attempts = outcome.attempts.map((a, i): AutomationAttempt => {
    const printed = outbox.find((e) => e.attempt === i + 1)?.output ?? a.output ?? '';
    return { status: a.status, output: cutMiddle(printed, ATTEMPT_OUTPUT_BYTES, 'the cloud keeps no more than this') };
  });
  const last = attempts.at(-1);
  if (note && last && !last.output) last.output = note;
  return { attempts, loud: outbox.some((e) => e.output) };
}

export async function runInSandbox(request: SandboxRequest, machine: SandboxMachine = realMachine(), sidecar?: SandboxSidecar): Promise<AutomationRunResult> {
  const { bundle } = request;
  checkBundle(bundle, machine.checkHome ? { home: machine.checkHome } : {});
  const { grant } = bundle;
  machine.prepare(grant);
  layOut(bundle, machine.user);
  const side = sidecar ? await sidecar(request.env, grant) : null;
  try {
    const env = commandEnv(grant, side?.env ?? request.env, machine);
    const secrets: Secret[] = grant.keyNames.map((name) => [name, env[name] ?? '']);
    return await withAppDataDir(join(machine.work, 'store'), async () => {
      const id = 'run';
      const outcome = await runCommandAttempts(
        { id, command: grant.command, cwd: grant.cwd, stateFiles: grant.stateFiles, timeoutMinutes: grant.timeoutMinutes, env, secrets },
        Date.now(),
        {
          signal: new AbortController().signal,
          onStart: () => {},
          attempt: async (opts) => {
            ownStateFiles(grant, machine.user);
            const result = await runCommandAttempt({ ...opts, command: `${machine.prefix}${opts.command}`, uid: machine.user.uid, gid: machine.user.gid });
            // Before anything is read or put back: nothing of this attempt may still be writing.
            machine.endUserProcesses();
            return result;
          },
        },
      );
      const { attempts, loud } = attemptsOf(id, outcome);
      const notifications = readNotifications(machine.notifications).map((n) => redactKeys(n, secrets));
      const counted = outcome.last?.ok === true && !outcome.stateError;
      let quiet = outcome.last?.quiet === true && !loud && notifications.length === 0;
      let state: AutomationRunResult['state'] = null;
      if (counted) {
        const set = collectState(grant, machine.user);
        if ('files' in set) state = set.files;
        else {
          // It ran, but what it remembers cannot be kept: say so rather than report the same things for ever.
          quiet = false;
          const last = attempts.at(-1)!;
          last.output = `${last.output}${last.output && !last.output.endsWith('\n') ? '\n' : ''}The state files were not kept: ${set.problem}.`;
        }
      }
      if (outcome.stateError) attempts.at(-1)!.output += `\n${outcome.stateError}`;
      return { attempts, notifications, quiet, counted, refused: [], state };
    });
  } finally {
    await side?.close();
  }
}

/**
 * `node automation-run.js <request file>`, as root: the file is removed before anything runs, the result is one marked line.
 * `--pin <sprite>` first, when the run holds keys (automation-keys.ts).
 */
export async function automationMain(argv: string[], sidecar?: SandboxSidecar, machine: SandboxMachine = realMachine(), net: VendorNet = realVendorNet()): Promise<void> {
  if (argv[0] === '--pin') {
    process.stdout.write(`${makePin(argv[1] ?? '', net)}\n`);
    return;
  }
  let response: SandboxResponse;
  try {
    const path = argv[0];
    if (!path) throw new Error('no request file');
    const request = JSON.parse(readFileSync(path, 'utf8')) as SandboxRequest;
    rmSync(path, { force: true });
    const pin = takePin(net);
    response = { ok: true, result: await runInSandbox(request, machine, sidecar ?? vendorSidecar(request.link, pin, machine.work, net)) };
  } catch (err) {
    response = { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  process.stdout.write(`\n${RESULT_MARKER}${JSON.stringify(response)}\n`);
}
