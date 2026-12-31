/**
 * "Continue in cloud when the Mac is closed" as the desktop uses it
 * (docs/system/cloud-automations-mac.md): the sync, the run chats, the
 * approval screen and the words under the switch. `macCloudRuns`
 * (mac-automations.ts) holds it beside the command automations.
 */
import { randomUUID } from 'node:crypto';
import type { CloudPromptReview, CloudPromptState, CloudPromptView } from '../../ipc/cloud-prompt-types.js';
import { listThreads } from '../../store/thread-store.js';
import { readConnectorCloudChoices } from '../../store/connector-cloud-choices.js';
import { appDataDir } from '../../store/paths.js';
import { promptCloudRecord, readPromptCloudRecords } from '../../store/schedule-prompt-cloud.js';
import { getSchedule } from '../../store/schedules.js';
import { resolveOrchestratorDefaults } from '../../store/thread-option-defaults.js';
import type { CloudClient } from '../client/cloud-client.js';
import { readConnectionTokens } from '../connection-tokens.js';
import { sha256B64url, utf8 } from '../encoding.js';
import { cloudHostApproved, readMacCloudState } from '../mac-state.js';
import type { MacCloudAlerts } from './mac-alerts.js';
import { macInventoryDeps, type InventoryDeps } from './inventory/inventory-deps.js';
import type { Proposal } from './inventory/agent-pass.js';
import type { InventoryAnswers } from './inventory/asks.js';
import { commitPromptRun, preparePromptRun, stopPromptRun, type PreparedPromptRun, type PromptApprovalDeps } from './mac-prompt-approval.js';
import { promptSpecChanges } from './mac-prompt-spec.js';
import { MacPromptSync, trialPassed, type MacPromptSyncDeps } from './mac-prompt-sync.js';
import { macRunChats } from './mac-run-chats.js';

/** Reviews kept to be approved: the screen holds one at a time. */
const REVIEWS_KEPT = 4;

export interface MacPromptsDeps {
  client: () => CloudClient | null;
  dir: () => string;
  now?: () => number;
  stillMs?: number;
  changed?: () => void;
  alerts: MacCloudAlerts;
  /** The time to sign with, past the newest the host holds. */
  next: () => number;
  /** For tests: the parts of the Mac the approval and the sync read. */
  mac?: Partial<Pick<PromptApprovalDeps, 'inventory' | 'tokens' | 'choices' | 'chats' | 'defaultAgent' | 'copiesHome' | 'fetch'>>;
}

/** A run of it is going here: claimed, or its turn not ended. */
const runningHere = (id: string): boolean => {
  const task = getSchedule(id);
  return Boolean(task?.pendingRun || task?.runs.some((r) => r.running));
};

/** The model's answer for the same files, kept: the screen is taken again at each choice. */
function rememberingAgent(inventory: () => InventoryDeps): () => InventoryDeps {
  const answers = new Map<string, Promise<Proposal>>();
  return () => {
    const deps = inventory();
    return {
      ...deps,
      agent: (input) => {
        const key = sha256B64url(utf8(JSON.stringify(input)));
        let found = answers.get(key);
        if (!found) {
          answers.set(key, (found = deps.agent(input)));
          found.catch(() => answers.delete(key));
        }
        return found;
      },
    };
  };
}

const newestChats = () =>
  listThreads()
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .map((t) => ({ id: t.id, title: t.title || 'Chat' }));

type Words = { state: CloudPromptState; status: string; line: string | null };

const CONTINUES = 'continues in cloud';
const WAITS_FOR_OK = 'cloud: waiting for your OK';
const BROKEN = 'cloud: not working';

export function macPrompts(deps: MacPromptsDeps) {
  const manages = () => cloudHostApproved(deps.dir()) && readMacCloudState(deps.dir()).automationsHome === appDataDir();
  const inventory = rememberingAgent(deps.mac?.inventory ?? macInventoryDeps);
  const approval: PromptApprovalDeps = {
    inventory,
    tokens: deps.mac?.tokens ?? readConnectionTokens,
    choices: deps.mac?.choices ?? readConnectorCloudChoices,
    cloudDir: deps.dir,
    chats: deps.mac?.chats ?? newestChats,
    defaultAgent: deps.mac?.defaultAgent ?? (() => resolveOrchestratorDefaults().agent),
    ...(deps.mac?.fetch ? { fetch: deps.mac.fetch } : {}),
    ...(deps.mac?.copiesHome ? { copiesHome: deps.mac.copiesHome } : {}),
  };
  const chats = macRunChats({ client: deps.client, manages, dir: deps.dir, now: deps.now, changed: deps.changed });
  const syncDeps: MacPromptSyncDeps = {
    client: deps.client,
    dir: deps.dir,
    now: deps.now,
    stillMs: deps.stillMs,
    changed: deps.changed,
    running: runningHere,
    // The cloud's state is written here only once what its runs found is here to read.
    cloudCaughtUp: async (id) => (await deps.alerts.delivered(id)) && (await chats.home(id)),
    followPauses: () => deps.alerts.followPauses(),
    next: deps.next,
    manages,
    inventory: approval.inventory,
    tokens: approval.tokens,
    choices: approval.choices,
  };
  const sync = new MacPromptSync(syncDeps);
  const reviews = new Map<string, PreparedPromptRun>();

  function words(id: string): (Words & { changes: string[] }) | null {
    const task = getSchedule(id);
    if (!task) return null;
    const record = promptCloudRecord(id);
    const spec = record && !record.removed ? (record.approval?.spec ?? null) : null;
    if (!spec) {
      return record?.removed
        ? { state: 'stopping', status: 'Switching off: deleting your cloud’s copy.', line: null, changes: [] }
        : { state: 'off', status: '', line: null, changes: [] };
    }
    const changes = [...promptSpecChanges(spec, task, inventory().chat), ...(sync.waiting.get(id) ?? [])];
    const row = sync.hostRow(id);
    const sent = row && row.approvedAt === record!.approval!.at ? row : null;
    const say = (state: CloudPromptState, status: string, line: string | null) => ({ state, status, line, changes });
    const client = deps.client();
    if (!client?.isOpen() || !client.hostOnline) return say('unreached', 'Cannot reach your cloud.', BROKEN);
    if (changes.length) {
      const still = sent?.ready && !sent.paused ? 'Your cloud keeps running what you approved until you approve again.' : 'Approve again to send it.';
      return say('changed', `Changed since you approved. ${still}`, WAITS_FOR_OK);
    }
    if (!task.enabled) return say('paused', 'Paused, here and in your cloud.', null);
    const problem = sync.problems.get(id);
    if (problem) return say('not-ready', problem, BROKEN);
    if (!sent) return say('waiting', 'Approved. Sending it to your cloud.', null);
    if (sent.missing.length) return say('not-ready', `Your cloud can’t run it yet: ${sent.missing.join('; ')}.`, BROKEN);
    if (!('trial' in sent)) return say('trial', 'Held in your cloud: it cannot make a trial run yet.', BROKEN);
    const trial = sent.trial?.approvedAt === sent.approvedAt && sent.trial.specHash === sent.specHash ? sent.trial : null;
    if (trial?.state === 'failed') return say('not-ready', `The trial run failed${trial.why ? `: ${trial.why}` : ''}. Approve it again to try again.`, BROKEN);
    // Said before it has: the trial runs the approved command for real.
    const runs = spec.uses.command ? ' It runs your command once, as a real run would.' : '';
    if (!trialPassed(sent)) return say('trial', `Making a trial run in your cloud.${runs}`, null);
    if (sent.paused) return say('waiting', 'The trial run passed. Starting.', null);
    if (!sent.ready) return say('paused', 'Paused in your cloud.', null);
    const why = trial!.why ? `: ${trial!.why}` : '';
    const untried = trial!.found === 'not-exercised' ? ` The trial did not try what happens when it finds something${why}.` : why && ` The trial noted${why}.`;
    return say('ready', `On. Your cloud runs it when this Mac can’t.${untried}`, CONTINUES);
  }

  function view(id: string): CloudPromptView | null {
    const shown = words(id);
    if (!shown) return null;
    const record = promptCloudRecord(id);
    const note = shown.state === 'off' ? null : sync.state.note(id);
    return {
      id,
      ...shown,
      claude: (getSchedule(id)?.agent ?? approval.defaultAgent()) === 'claude',
      ...(note ? { status: `${shown.status} ${note}` } : {}),
      approvedAt: record && !record.removed ? (record.approval?.at ?? null) : null,
    };
  }

  return {
    sync,
    chats,
    view,
    /** The list line of each that has one. */
    lines: (): Record<string, string> =>
      Object.fromEntries(
        readPromptCloudRecords().flatMap(({ id }) => {
          const line = words(id)?.line;
          return line ? [[id, line] as const] : [];
        }),
      ),
    async review(id: string, answers?: InventoryAnswers): Promise<CloudPromptReview> {
      const prepared = await preparePromptRun(id, answers ?? promptCloudRecord(id)?.answers ?? {}, approval);
      const token = randomUUID();
      reviews.set(token, prepared);
      for (const old of [...reviews.keys()].slice(0, -REVIEWS_KEPT)) reviews.delete(old);
      return { ...prepared.review, token };
    },
    /** What `approve` would sign, for the confirmation. */
    reviewed: (token: string): PreparedPromptRun | null => reviews.get(token) ?? null,
    commit(token: string, signing: { device: { secretKey: string; publicKey: string }; host: string; now: number }): void {
      const prepared = reviews.get(token);
      if (!prepared) throw new Error('Review it again');
      commitPromptRun(prepared, signing, approval);
      reviews.delete(token);
      sync.problems.delete(prepared.review.id);
      sync.waiting.delete(prepared.review.id);
    },
    stop: (id: string): void => stopPromptRun(id),
  };
}

export type MacPrompts = ReturnType<typeof macPrompts>;
