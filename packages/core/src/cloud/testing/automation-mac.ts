import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { commitCommandAutomation, prepareCommandAutomation, setCommandRunHooks, stopCommandRuns } from '../../orchestrator/command-runner.js';
import { setCommandSealKey, type CommandDraft } from '../../store/command-definition.js';
import type { Thread } from '../../types/thread.js';
import type { CloudRunsDraft } from '../automation/mac-grant.js';
import { macCloudRuns } from '../automation/mac-automations.js';
import type { AppMessage } from '../channel.js';
import type { CloudClient } from '../client/cloud-client.js';
import { updateMacCloudState } from '../mac-state.js';
import { canary } from './cloud-stack.js';

/**
 * A Mac for the cloud automation tests (F17): a stand-in script under the test
 * home, a confirmed command automation, and the real sync over a real session.
 * Every message it sends is kept for canary searches. Set `SIDEBOARD_APP_DATA`
 * to a throwaway folder first.
 */
export function automationMac(client: () => CloudClient | null, opts: { send?: (threadId: string, message: string) => Promise<unknown>; command?: string; script?: string } = {}) {
  const appData = mkdtempSync(join(tmpdir(), 'automation-mac-'));
  const previous = process.env.SIDEBOARD_APP_DATA;
  process.env.SIDEBOARD_APP_DATA = join(appData, 'app');
  const cloudDir = join(appData, 'cloud');
  const home = realpathSync.native(homedir());
  const folder = join(home, `scripts-${randomBytes(4).toString('hex')}`);
  mkdirSync(folder, { recursive: true });
  const write = (name: string, content: string) => {
    const path = join(folder, name);
    writeFileSync(path, content);
    return path;
  };
  write('check.py', opts.script ?? 'import helper\nprint("OK")\n');
  write('helper.py', 'VALUE = 1\n');
  write('seen.json', '{"seen":[]}\n');

  setCommandSealKey(randomBytes(32));
  const chat = { id: 'chat-1', title: 'Reports', status: 'idle', repoPath: folder, worktreePath: folder } as Thread;
  const other = { ...chat, id: 'chat-2', title: 'Other' } as Thread;
  setCommandRunHooks({ findThread: (id) => [chat, other].find((t) => t.id === id) ?? null });
  updateMacCloudState((s) => ({ ...s, ownerBound: { entryId: 'entry-1', relayAckAt: 1 } }), cloudDir);

  const token = canary();
  const draft: CommandDraft = {
    name: 'Stand-in check',
    command: opts.command ?? 'python3 -u -I -B check.py',
    cwd: folder,
    threadId: chat.id,
    when: { kind: 'every', every: '5m' },
    stateFiles: ['seen.json'],
    keys: [{ name: 'SUPABASE_ACCESS_TOKEN', value: token }],
  };
  const row = commitCommandAutomation(prepareCommandAutomation(draft));

  /** Added to the real clock, so a test can let 10 seconds go by. */
  const clock = { skew: 0 };
  const now = () => Date.now() + clock.skew;
  /** What the alerts side would answer: whether the cloud's alerts are all in the chat. */
  const alerts: { delivered: boolean | (() => boolean) } = { delivered: false };
  const delivered = () => (typeof alerts.delivered === 'function' ? alerts.delivered() : alerts.delivered);
  // With a stand-in chat, the real alerts side answers.
  const automations = macCloudRuns({ client, dir: () => cloudDir, now, pollMs: 1_000_000_000, ...(opts.send ? { send: opts.send } : { alertsDelivered: delivered }) });

  const sent: AppMessage[] = [];
  /** Throws to lose a command before it leaves. */
  const fault: { drop?: (command: string) => boolean } = {};
  const tap = (mac: CloudClient) => {
    const request = mac.request.bind(mac);
    mac.request = (message, replyTypes, timeoutMs) => {
      const text = typeof message.text === 'string' ? message.text : '';
      if (fault.drop?.(text)) return Promise.reject(new Error('the connection dropped'));
      sent.push(message as AppMessage);
      return request(message, replyTypes, timeoutMs);
    };
  };

  /** The commands the Mac sent, whole. */
  const commands = (): Array<Record<string, unknown>> => {
    const texts: string[] = [];
    let text = '';
    for (const message of sent.filter((m) => m.type === 'automation-part')) {
      text += String(message.text);
      if (message.last) {
        texts.push(text);
        text = '';
      }
    }
    return texts.map((t) => JSON.parse(t) as Record<string, unknown>);
  };

  const cloudDraft: CloudRunsDraft = {
    sourceFiles: ['check.py', 'helper.py'],
    limits: { supabase: { projects: ['exampleprojectref'], settingFields: ['site_url'], maxWindowMinutes: 60 }, maxRequestsPerRun: 10 },
    safeToRunTwice: true,
    keyExpiry: { SUPABASE_ACCESS_TOKEN: '2099-01-01' },
  };

  return {
    folder,
    cloudDir,
    write,
    id: row.id,
    draft,
    cloudDraft,
    token,
    chat,
    other,
    clock,
    now,
    alerts,
    automations,
    sent,
    fault,
    tap,
    commands,
    /** Approve as the person does, with every file already still, and wait for it to arrive. */
    async approve(input: CloudRunsDraft = cloudDraft) {
      clock.skew += 11_000;
      automations.approve(automations.prepare(row.id, input));
      await automations.pass();
    },
    close(): void {
      automations.stop();
      stopCommandRuns();
      setCommandRunHooks(null);
      setCommandSealKey(null);
      if (previous === undefined) delete process.env.SIDEBOARD_APP_DATA;
      else process.env.SIDEBOARD_APP_DATA = previous;
      rmSync(appData, { recursive: true, force: true });
      rmSync(folder, { recursive: true, force: true });
    },
  };
}
