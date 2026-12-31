/**
 * The approved command of a run, as its own user
 * (docs/system/cloud-automations-prompts.md): without a shell, up to two
 * attempts with the state put back after a crash, the way the Mac runs one
 * (orchestrator/command-run.ts). Root starts it, traced, and records it.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runCommandAttempt } from '../../orchestrator/command-exec.js';
import { runCommandAttempts } from '../../orchestrator/command-run.js';
import { withAppDataDir } from '../../store/paths.js';
import { CLOUD_KEY_FOR } from '../automation/grant.js';
import { OSASCRIPT_STAND_IN, SANDBOX } from '../automation/sandbox.js';
import { ownStateFiles, readNotifications } from './automation-files.js';
import { attemptsOf } from './automation-run.js';
import { commandRecorded, commandTrace, mountRun } from './run-folder-root.js';
import type { RunSys } from './run-folder-sys.js';
import type { RunCommandRecord } from './run-folder-wire.js';

/**
 * What the host may add to the command's environment: this machine's trusted
 * CAs and git settings (github-ca.ts `githubTrustEnv`), and the placeholders
 * that stand for the connections' tokens. Root starts the tracer with this
 * environment, so a name such as `LD_PRELOAD` would run code as root.
 */
const CALLER_ENV = ['CURL_CA_BUNDLE', 'DENO_CERT', 'GIT_CONFIG_SYSTEM', 'GIT_SSL_CAINFO', 'NODE_EXTRA_CA_CERTS', 'REQUESTS_CA_BUNDLE', 'SSL_CERT_FILE', ...Object.values(CLOUD_KEY_FOR)];

const fromCaller = (env: Record<string, string>): Record<string, string> =>
  Object.fromEntries(CALLER_ENV.flatMap((name) => (typeof env[name] === 'string' ? [[name, env[name]]] : [])));

export async function runCommand(sys: RunSys, env: Record<string, string>, signal: AbortSignal): Promise<RunCommandRecord | null> {
  const record = mountRun(sys);
  if (!record?.command) return null;
  // Run once: asked again, the answer is the same.
  if (record.commandRan) return record.commandRan;
  const { command, cwd, timeoutMinutes } = record.command;
  const store = join(sys.dir, 'store');
  mkdirSync(join(store, 'pycache'), { recursive: true, mode: 0o755 });
  // Root's, and first on the command's PATH: a script's notification is kept rather than a crash.
  const bin = join(sys.dir, 'bin');
  mkdirSync(bin, { recursive: true, mode: 0o755 });
  writeFileSync(join(bin, 'osascript'), OSASCRIPT_STAND_IN, { mode: 0o755 });
  const notifications = join(sys.dir, 'trace', 'notifications');
  writeFileSync(notifications, '', { mode: 0o600 });
  sys.chown(notifications, sys.runner.uid, sys.runner.gid);
  const grant = { home: `${sys.root}${record.home}`, stateFiles: record.state.map((p) => `${sys.root}${p}`) };
  const prefix = sys.commandPrefix(commandTrace(sys));
  return withAppDataDir(store, async () => {
    const id = 'run';
    const outcome = await runCommandAttempts(
      {
        id,
        command,
        cwd: `${sys.root}${cwd}`,
        stateFiles: grant.stateFiles,
        timeoutMinutes,
        env: {
          ...fromCaller(env),
          PATH: `${bin}:/usr/local/bin:/usr/bin:/bin`,
          HOME: `${sys.root}${record.home}`,
          USER: SANDBOX.user,
          LOGNAME: SANDBOX.user,
          SHELL: '/bin/sh',
          LANG: 'C.UTF-8',
          PYTHONUNBUFFERED: '1',
          // No compiled file beside a source is read: only what was laid runs.
          PYTHONPYCACHEPREFIX: join(store, 'pycache'),
          SIDEBOARD_NOTIFY_FILE: notifications,
        },
        secrets: [],
      },
      Date.now(),
      {
        signal,
        onStart: () => {},
        attempt: async (opts) => {
          // A state file put back after a crash is root's again.
          ownStateFiles(grant as Parameters<typeof ownStateFiles>[0], sys.runner);
          const result = await runCommandAttempt({ ...opts, command: `${prefix}${opts.command}` });
          // Before anything is read or put back: nothing of this attempt may still be writing.
          sys.endProcesses(sys.runner.uid);
          return result;
        },
      },
    );
    const { attempts, loud } = attemptsOf(id, outcome);
    const raised = readNotifications(notifications);
    const last = attempts.at(-1);
    if (last) {
      for (const note of raised) last.output += `${last.output && !last.output.endsWith('\n') ? '\n' : ''}Notification: ${note}\n`;
      if (outcome.stateError) last.output += `\n${outcome.stateError}`;
    }
    const counted = outcome.last?.ok === true && !outcome.stateError;
    const ran: RunCommandRecord = { attempts, quiet: outcome.last?.quiet === true && !loud && raised.length === 0, counted };
    // A run cut short is not recorded, so it runs again.
    if (!signal.aborted) commandRecorded(sys, ran);
    rmSync(store, { recursive: true, force: true });
    return ran;
  });
}
