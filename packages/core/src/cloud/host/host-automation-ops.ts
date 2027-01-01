/**
 * The automation messages on the cloud host
 * (docs/system/cloud-automations-grant.md). Only the owner Mac sends them, and
 * only a host that lists `automations` (`CloudHostOptions.lists`) answers.
 */
import type { AppMessage } from '../channel.js';
import { isPromptCommand, parsePromptCommand, promptSpecHash } from '../automation/prompt-spec.js';
import type { HostPromptRow } from '../automation/prompt-types.js';
import { automationsListed, promptAutomationsListed } from '../automation/sandbox.js';
import { grantHash } from '../automation/grant.js';
import type { AutomationGrant } from '../automation/types.js';
import { MIRROR_PART_CHARS } from '../mirror-wire.js';
import type { AutomationCommand, CloudStateSet, HostAutomationRow } from '../automation/upload-wire.js';
import { isResponderCommand } from '../automation/responder-setup.js';
import { hostListsOf } from './host-options.js';
import type { CloudHost, HostSessionRow } from './cloud-host.js';
import { stopResponding } from './host-automation-respond.js';
import { automationsOf } from './host-automation-run.js';
import { AutomationRefusal, automationStore } from './host-automation-store.js';
import { promptRunsOf } from './host-prompt-automation-run.js';
import { promptStore } from './host-prompt-automation-store.js';
import { applyResponderCommand, removeResponder, responderNewest, responderRows } from './host-responder-setup.js';

/** One command's text: the source and state caps as base64, with room for the rest. */
const COMMAND_MAX_CHARS = 24 * 1024 * 1024;

type Pending = { id: string; parts: string[]; size: number };
const pendings = new WeakMap<HostSessionRow, Pending>();

/** The upload's messages. Named one by one: the firing claims are `automation-*` too, and they pass a draining host. */
export const isCloudRunsOp = (type: string): boolean =>
  type === 'automation-list' || type === 'automation-part' || type === 'automation-state';

/** A state set being read, cut once so its parts belong together. */
const reading = new WeakMap<HostSessionRow, { id: string; text: string }>();

/** A pause, a delete and a changed approval reach a run that is going, and a delete its machine. */
function stopForCommand(host: CloudHost, command: AutomationCommand, before: AutomationGrant | null, row: HostAutomationRow | null): void {
  // The responder too: a pause or a delete stops a call that is going, and drops what is owed.
  if (command.cmd === 'remove') stopResponding(host, String(command.id), true);
  else if (command.cmd === 'pause' && command.paused === true) stopResponding(host, String(command.id));
  else if (command.cmd === 'put' && row?.paused) stopResponding(host, row.id);
  const runner = automationsOf(host);
  if (!runner) return;
  const failed = (err: unknown) => host.say(`automation stop failed: ${err instanceof Error ? err.name : 'error'}`);
  if (command.cmd === 'remove') void runner.destroy(String(command.id)).catch(failed);
  else if (command.cmd === 'pause' && command.paused === true) void runner.stop(String(command.id), 'paused').catch(failed);
  else if (command.cmd === 'put' && row && (row.paused || (before && grantHash(before) !== row.grantHash))) void runner.stop(row.id, row.paused ? 'paused' : 'its approval changed').catch(failed);
}

/** A pause, a delete and a changed approval reach a prompt run that is going, and a delete its workspace. */
function applyPromptCommand(host: CloudHost, raw: unknown): HostPromptRow | null {
  if (!promptAutomationsListed(hostListsOf(host.opts))) throw new AutomationRefusal('your cloud host does not run prompt automations');
  const store = promptStore(host);
  const command = parsePromptCommand(raw);
  const id = command?.cmd === 'prompt-put' ? command.approval.spec.id : (command?.id ?? '');
  const before = store.spec(id);
  const row = store.apply(raw);
  const runs = promptRunsOf(host);
  if (!runs) return row;
  const failed = (err: unknown) => host.say(`automation stop failed: ${err instanceof Error ? err.name : 'error'}`);
  const trial = runs.trials.going(id);
  if (command?.cmd === 'prompt-remove') void runs.remove(id).catch(failed);
  // A trial runs while its row is paused: only a change of approval ends it from here.
  else if (trial && row && trial.specHash === row.specHash && trial.approvedAt === row.approvedAt) return row;
  else if (trial) void runs.stop(id, 'its approval changed').catch(failed);
  else if (command?.cmd === 'prompt-trial') runs.trials.pump();
  else if (row?.paused) void runs.stop(id, 'paused').catch(failed);
  else if (before && row && promptSpecHash(before) !== row.specHash) void runs.stop(id, 'its approval changed').catch(failed);
  return row;
}

/** The state set of either kind. A command automation's wins: a prompt approval under its id gives way to it. */
const stateSetOf = (host: CloudHost, id: string): CloudStateSet | null =>
  automationStore(host).stateSet(id) ?? (promptAutomationsListed(hostListsOf(host.opts)) ? promptStore(host).stateSet(id) : null);

export function handleCloudRunsOp(host: CloudHost, channel: string, row: HostSessionRow, message: AppMessage): void {
  const fail = (reason: string) => {
    pendings.delete(row);
    host.reply(channel, { type: 'error', op: message.type, message: reason });
  };
  if (!automationsListed(hostListsOf(host.opts))) return fail('unknown operation');
  if (row.client !== host.state.owner) {
    host.audit('op-refused', { op: message.type, client: row.client, reason: 'only the owner Mac sends automations' });
    return fail('only the owner Mac sends automations');
  }
  // An error's kind, never its message: a parse error quotes what it was reading.
  const broke = (err: unknown) => {
    if (err instanceof AutomationRefusal) return fail(err.message);
    host.say(`automation op failed: ${err instanceof Error ? err.name : 'error'}`);
    fail('the automation could not be stored');
  };
  if (message.type === 'automation-list') {
    try {
      const store = automationStore(host);
      const prompts = promptAutomationsListed(hostListsOf(host.opts)) ? promptStore(host) : null;
      const newest = Math.max(store.newest(), responderNewest(host), prompts?.newest() ?? 0);
      host.reply(channel, { type: 'automation-rows', rows: store.rows(), newest, responders: responderRows(host), ...(prompts ? { prompts: prompts.rows() } : {}) });
    } catch (err) {
      broke(err);
    }
    return;
  }
  if (message.type === 'automation-state') {
    const id = typeof message.id === 'string' ? message.id.slice(0, 64) : '';
    const part = Number(message.part);
    try {
      const held = part === 0 ? { id, text: JSON.stringify(stateSetOf(host, id)) } : reading.get(row);
      if (!held || held.id !== id || !Number.isSafeInteger(part) || part < 0) return fail('a part is missing');
      const last = (part + 1) * MIRROR_PART_CHARS >= held.text.length;
      if (last) reading.delete(row);
      else reading.set(row, held);
      const text = held.text.slice(part * MIRROR_PART_CHARS, (part + 1) * MIRROR_PART_CHARS);
      host.reply(channel, { type: 'automation-state', rid: message.rid, id, part, last, text });
    } catch (err) {
      broke(err);
    }
    return;
  }
  if (message.type !== 'automation-part') return fail('unknown operation');
  const id = typeof message.id === 'string' ? message.id.slice(0, 64) : '';
  const part = Number(message.part);
  const pending = part === 0 ? { id, parts: [], size: 0 } : pendings.get(row);
  if (!pending || pending.id !== id || pending.parts.length !== part || typeof message.text !== 'string') {
    return fail('a part is missing');
  }
  pending.parts.push(message.text);
  pending.size += message.text.length;
  if (pending.size > COMMAND_MAX_CHARS) return fail('too large to send');
  if (message.last !== true) {
    pendings.set(row, pending);
    host.reply(channel, { type: 'automation-ok', id, part });
    return;
  }
  pendings.delete(row);
  try {
    const command = JSON.parse(pending.parts.join('')) as AutomationCommand;
    const before = command.cmd === 'put' ? automationStore(host).grant(String(command.approval?.grant?.id)) : null;
    let result;
    if (isPromptCommand(command)) result = applyPromptCommand(host, command);
    else if (isResponderCommand(command)) {
      result = applyResponderCommand(host, command);
      // No row after it: the responder was turned off.
      if (!result) stopResponding(host, String((command as { id?: unknown }).id));
    }
    else {
      const row = automationStore(host).apply(command);
      stopForCommand(host, command, before, row);
      // A removed automation takes its responder with it.
      if (command.cmd === 'remove') removeResponder(host, String(command.id), command.at);
      result = row;
    }
    host.reply(channel, { type: 'automation-ok', id, part, result });
  } catch (err) {
    broke(err);
  }
}
