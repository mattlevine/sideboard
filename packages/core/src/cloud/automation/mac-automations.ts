/**
 * Cloud runs as the desktop uses them (docs/system/cloud-automations-grant.md):
 * what the Cloud runs section shows, the person's approval and stop, the sync
 * loop, and the key expiry warnings. Prompt automations go through the same
 * loop (mac-prompts.ts).
 */
import type { CloudRunsView } from '../../ipc/cloud-automation-types.js';
import type { CloudResponderView } from '../../ipc/cloud-responder-types.js';
import { isCommandRunning } from '../../orchestrator/command-runner.js';
import { macCloudAlerts } from './mac-alerts.js';
import { cloudStateHooks, setCloudStateHooks, type CloudStateHooks } from '../../orchestrator/command-state.js';
import { readCloudAlerts } from '../../store/cloud-alerts.js';
import { getCommandAutomation } from '../../store/command-automations.js';
import { appDataDir } from '../../store/paths.js';
import { cloudRunsRecord, putCloudRunsRecord, readCloudRuns } from '../../store/schedule-cloud.js';
import { promptCloudRecord, readPromptCloudRecords } from '../../store/schedule-prompt-cloud.js';
import { macPrompts, type MacPromptsDeps } from './mac-prompts.js';
import type { CloudClient } from '../client/cloud-client.js';
import { cloudHostApproved, updateMacCloudState } from '../mac-state.js';
import {
  commitCloudRuns,
  grantChanges,
  keyWarningsFor,
  prepareCloudRuns,
  stopCloudRuns,
  type CloudKeyWarning,
  type CloudRunsDraft,
  type PreparedCloudRuns,
} from './mac-grant.js';
import type { HostResponderRow } from './responder-setup.js';
import { responderRecord } from '../../store/schedule-responder.js';
import { commitResponder, prepareResponder, responderKeyWarnings, responderView, stopResponder, turnOffQuestion, type PreparedResponder } from './mac-responder.js';
import { MacResponderSync } from './mac-responder-sync.js';
import { recordedCloudAutomations } from './mac-source.js';
import { reachStatus, ranStatus } from './mac-status.js';
import { MacAutomationSync, type MacSyncDeps } from './mac-sync.js';
import { setCloudAutomationSource } from './mac-wiring.js';
import type { ResponderDraft } from './responder-draft.js';
import { isBehind } from './upload-wire.js';
import { PROMPT_AUTOMATIONS_FEATURE } from './prompt-types.js';
import type { CloudNotice } from '../client/mcp-asks.js';

/** How often the named files are looked at. */
const POLL_MS = 2000;

export interface MacAutomationsDeps extends MacSyncDeps {
  pollMs?: number;
  /** For tests: what the prompt automations read of this Mac. */
  mac?: MacPromptsDeps['mac'];
}

const BLANK: CloudRunsDraft = {
  sourceFiles: [],
  limits: { maxRequestsPerRun: 20 },
  safeToRunTwice: false,
  keyExpiry: {},
};

export function macCloudRuns(deps: MacAutomationsDeps) {
  const now = () => deps.now?.() ?? Date.now();
  const alerts = macCloudAlerts(deps);
  const responders = new MacResponderSync({ now, changed: deps.changed });
  /** The responders and the prompt automations ride the command automations' pass. */
  const also: NonNullable<MacSyncDeps['also']> = {
    listed: (rows, promptRows) => {
      responders.listed(rows);
      prompts.sync.listed(promptRows);
    },
    wantsList: () => prompts.sync.wantsList(),
    run: async (client, held, manages) => {
      await responders.run(client, held, manages);
      await prompts.sync.run(client);
    },
    owes: () => responders.owes() || prompts.sync.owes(),
    newest: () => Math.max(responders.newest(), prompts.sync.newest()),
  };
  // The cloud's state is written here only once its alerts are in Needs you.
  const sync: MacAutomationSync = new MacAutomationSync({ running: isCommandRunning, also, alertsDelivered: (id) => alerts.delivered(id), ...deps });
  const prompts = macPrompts({ client: deps.client, dir: deps.dir, now: deps.now, stillMs: deps.stillMs, changed: deps.changed, alerts, next: () => sync.next(), mac: deps.mac });
  setCloudAutomationSource(recordedCloudAutomations);
  let timer: ReturnType<typeof setInterval> | null = null;

  /** What the command runner asks around each run. */
  const hooks: CloudStateHooks = {
    beforeRun: (id) => {
      const record = cloudRunsRecord(id);
      if (record?.approval && !record.removed) return sync.beforeRun(id);
      if (!promptCloudRecord(id)) return Promise.resolve();
      return sync.turn(
        (signal) => prompts.sync.beforeRun(id, signal),
        (err) => prompts.sync.problems.set(id, err instanceof Error ? err.message : String(err)),
      );
    },
    // Each takes only its own.
    counted: (id) => {
      sync.state.counted(id);
      prompts.sync.state.counted(id);
    },
  };
  setCloudStateHooks(hooks);

  const hostKey = (): string | null => {
    const client: CloudClient | null = deps.client();
    return client ? (client.hostKey ?? client.state.pinnedHostKey) : null;
  };

  /** This Mac approved this host, and it said it runs automations. Nothing is shown otherwise. */
  const available = (): boolean => {
    const host = hostKey();
    return host !== null && cloudHostApproved(deps.dir()) && readCloudRuns().supportedHost === host;
  };

  /** The alerts and the run chats look after the sync, whether or not it worked. */
  const both = (): Promise<void> => {
    const synced = sync.pass();
    return synced.finally(() => alerts.pass()).finally(() => prompts.chats.pass());
  };
  const watch = (): void => {
    if (timer) return;
    timer = setInterval(() => void both().catch(() => undefined), deps.pollMs ?? POLL_MS);
    timer.unref?.();
  };
  const pass = (): Promise<void> => {
    setCloudStateHooks(hooks);
    watch();
    return both();
  };
  // Already approved: looked at from the start, so a Mac that never reaches its cloud says so.
  if (readCloudRuns().rows.length || readPromptCloudRecords().length) watch();

  /** None once the host is locked or gone: its keys went with it. */
  const warnings = (): CloudKeyWarning[] =>
    available()
      ? [
          ...readCloudRuns().rows.flatMap((record) =>
            record.approval && !record.removed ? keyWarningsFor(record.id, record.approval.grant.name, record.keyExpiry, now()) : [],
          ),
          ...responderKeyWarnings(now()),
        ]
      : [];

  /** Asked before the dialog, and again once it is answered. */
  function approver(): { client: CloudClient; host: string; at: number } {
    // Only the Mac that approved the host owns it: the host takes an approval from no other.
    if (!cloudHostApproved(deps.dir())) throw new Error('Only the Mac that set up your cloud can approve.');
    const client = deps.client();
    const host = hostKey();
    if (!client || !host || !available()) throw new Error('Your cloud host cannot run automations.');
    const at = sync.signTime();
    if (at === null) throw new Error('Your cloud host has not answered yet. Try again in a moment.');
    return { client, host, at };
  }

  /** Each warning once, for a notification; the list itself stays until the key is replaced. */
  const newWarnings = (): CloudKeyWarning[] =>
    warnings().filter((warning) => {
      const record = cloudRunsRecord(warning.id);
      const key = `${warning.key}:${warning.expires}`;
      if (!record || record.warned.includes(key)) return false;
      putCloudRunsRecord({ ...record, warned: [...record.warned, key] });
      return true;
    });

  /** The host's row of one responder as it is now. Undefined: the host could not be asked. */
  async function responderNow(id: string): Promise<HostResponderRow | null | undefined> {
    const client = deps.client();
    if (!client?.hostKey || !client.isOpen() || !client.hostOnline) return undefined;
    try {
      const reply = await client.request({ type: 'automation-list' }, ['automation-rows', 'held']);
      if (reply.type !== 'automation-rows') return undefined;
      return ((reply.responders as HostResponderRow[] | undefined) ?? []).find((row) => row.id === id) ?? null;
    } catch {
      return undefined;
    }
  }

  /** The view, saying too when the cloud's state was left where it is. */
  function view(id: string): CloudRunsView | null {
    const shown = runsView(id);
    const note = shown && shown.state !== 'off' ? sync.state.note(id) : null;
    return note ? { ...shown!, status: `${shown!.status.replace(/\.?$/, '.')} ${note}` } : shown;
  }

  function runsView(id: string): CloudRunsView | null {
    if (!available()) return null;
    const row = getCommandAutomation(id);
    if (!row || row.id !== id) return null;
    const record = cloudRunsRecord(id);
    const grant = record?.removed ? null : (record?.approval?.grant ?? null);
    const base = {
      id,
      keyNames: row.keyNames,
      stateFiles: row.stateFiles,
      approvedAt: grant ? record!.approval!.at : null,
      draft: grant
        ? { sourceFiles: grant.sourceFiles, limits: grant.limits, safeToRunTwice: grant.safeToRunTwice, keyExpiry: record!.keyExpiry }
        : BLANK,
      changes: grant ? grantChanges(grant, row) : [],
      warnings: grant ? keyWarningsFor(id, row.name, record!.keyExpiry, now()) : [],
    };
    if (!grant) {
      return { ...base, state: 'off', status: record?.removed ? 'Stopping cloud runs.' : 'Not set up. It runs only while this Mac is on.' };
    }
    const client = deps.client();
    const unreached = reachStatus(id, {
      reachable: Boolean(client?.isOpen() && client.hostOnline),
      sent: Boolean(record!.hostGrant),
      safeToRunTwice: grant.safeToRunTwice,
    });
    if (unreached) return { ...base, ...unreached };
    const held = sync.hostRow(id);
    const problem = sync.problems.get(id);
    if (held?.paused) return { ...base, state: 'paused', status: `Paused in your cloud.${problem ? ` ${problem}` : ''}` };
    if (held && isBehind(held)) {
      const why = problem ? ` ${problem}` : ' The newest files have not arrived.';
      return { ...base, state: 'behind', status: `Behind your Mac: your cloud still has an earlier version.${why}` };
    }
    if (problem) return { ...base, state: 'not-ready', status: `Not ready. ${problem}` };
    if (!held) return { ...base, state: 'waiting', status: 'Approved. Waiting to be sent to your cloud.' };
    if (!held.ready) return { ...base, state: 'not-ready', status: `Not ready. Your cloud has no ${held.missing.join(', ')}.` };
    const told = readCloudAlerts().states.find((s) => s.automationId === id && s.grantHash === held.grantHash && s.version === held.version);
    return { ...base, ...ranStatus(told) };
  }

  return {
    pass,
    flush: () => sync.flush(),
    pending: () => sync.pending(),
    /** What the cloud raised: showing it in Needs you, and whether that has happened. */
    alerts,
    /** The host's cards, with the automations it says stopped or are behind among the notices. */
    withAlerts<C extends { notices: CloudNotice[] }>(cards: C): C {
      const raised = alerts.notices().map((n): CloudNotice => ({ askId: `automation-${n.id}`, title: n.title, raised: n.raised, text: n.text }));
      return { ...cards, notices: [...cards.notices, ...raised, ...prompts.chats.notices()] };
    },
    /** The Mac woke: it has not had a chance to reach its cloud yet. */
    wake: (): void => alerts.wake(),
    /** A new session: ask the host again, and keep looking at the named files. */
    reset: (): void => {
      sync.reset();
      prompts.sync.reset();
      prompts.chats.reset();
      alerts.reset();
      void pass().catch(() => undefined);
    },
    stop: (): void => {
      if (timer) clearInterval(timer);
      timer = null;
      if (cloudStateHooks() === hooks) setCloudStateHooks(null);
    },
    /** Locked, or the host was removed. */
    hostGone: () => {
      responders.clear();
      prompts.sync.hostGone();
      sync.hostGone();
    },
    available,
    /** The host also runs prompt automations, so the app shows what one needs for that. */
    promptsAvailable: (): boolean => available() && deps.client()?.hostLists.includes(PROMPT_AUTOMATIONS_FEATURE) === true,
    view,
    /** "Continue in cloud when the Mac is closed". Nothing where the host does not run prompt automations. */
    prompts: {
      view: (id: string) => (available() && deps.client()?.hostLists.includes(PROMPT_AUTOMATIONS_FEATURE) ? prompts.view(id) : null),
      lines: (): Record<string, string> => (available() && deps.client()?.hostLists.includes(PROMPT_AUTOMATIONS_FEATURE) ? prompts.lines() : {}),
      async review(id: string, answers?: Parameters<typeof prompts.review>[1]) {
        approver();
        return prompts.review(id, answers);
      },
      reviewed: prompts.reviewed,
      approve(token: string): void {
        const { client, host, at } = approver();
        if (!client.hostLists.includes(PROMPT_AUTOMATIONS_FEATURE)) throw new Error('Your cloud host cannot run prompt automations.');
        prompts.commit(token, { device: client.device, host, now: at });
        updateMacCloudState((s) => ({ ...s, automationsHome: appDataDir() }), deps.dir());
        void pass().catch(() => undefined);
        deps.changed?.();
      },
      stop(id: string): void {
        prompts.stop(id);
        void pass().catch(() => undefined);
        deps.changed?.();
      },
    },
    warnings,
    newWarnings,
    /** Everything checked and read, for the confirmation the person answers. */
    prepare(id: string, draft: CloudRunsDraft, chatName?: (chatId: string) => string): PreparedCloudRuns {
      approver();
      return prepareCloudRuns(id, draft, { cloudDir: deps.dir(), now: now(), chatName });
    },
    /** The person confirmed: signed with this Mac's device key, then sent. */
    approve(prepared: PreparedCloudRuns): void {
      const { client, host, at } = approver();
      commitCloudRuns(prepared, { device: client.device, host, now: at });
      updateMacCloudState((s) => ({ ...s, automationsHome: appDataDir() }), deps.dir());
      void pass().catch(() => undefined);
      deps.changed?.();
    },
    stopRuns(id: string): void {
      stopCloudRuns(id);
      stopResponder(id);
      void pass().catch(() => undefined);
      deps.changed?.();
    },
    responderView(id: string): CloudResponderView | null {
      const client = deps.client();
      const host = hostKey();
      if (!client || !host || !available() || getCommandAutomation(id)?.id !== id) return null;
      const keyRefused = readCloudAlerts().states.find((s) => s.automationId === id)?.keyRefused;
      const at = { signer: client.device.publicKey, host, hostRow: responders.hostRow(id), problem: responders.problems.get(id), keyRefused, now: now() };
      return responderView(id, at);
    },
    /** Checked, for the confirmation the person answers. */
    prepareResponder(id: string, draft: ResponderDraft): PreparedResponder {
      approver();
      return prepareResponder(id, draft, { now: now() });
    },
    approveResponder(prepared: PreparedResponder): void {
      const { client, host, at } = approver();
      commitResponder(prepared, { device: client.device, host, now: at });
      void pass().catch(() => undefined);
      deps.changed?.();
    },
    /** What to ask before the responder is turned off. Null: it has none. */
    async turnOffQuestion(id: string): Promise<{ question: string; detail: string } | null> {
      if (!responderRecord(id)?.approval) return null;
      return turnOffQuestion(getCommandAutomation(id)?.name ?? id, await responderNow(id));
    },
    stopResponder(id: string): void {
      stopResponder(id);
      void pass().catch(() => undefined);
      deps.changed?.();
    },
  };
}

export type MacCloudRuns = ReturnType<typeof macCloudRuns>;
