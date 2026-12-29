/**
 * The Mac's side of a responder approval
 * (docs/system/cloud-automations-responder-setup.md): what the person typed is
 * checked and listed in words, then signed with this Mac's device key.
 *
 * Only the desktop app can do it: both steps need the command automations' seal
 * key, which no agent tool or CLI command loads.
 */
import type { CloudResponderView } from '../../ipc/cloud-responder-types.js';
import { plainText } from './responder-report.js';
import { canonicalJson, sha256B64url, utf8 } from '../encoding.js';
import { cloudApprovalSealMatches, hasCommandSealKey, sealCloudApproval } from '../../store/command-definition.js';
import { cloudRunsRecord } from '../../store/schedule-cloud.js';
import {
  putResponderRecord,
  readResponderRecords,
  readResponderSecrets,
  responderRecord,
  setResponderSecrets,
  type ResponderRecord,
} from '../../store/schedule-responder.js';
import type { ResponderInForce, ResponderUndoFind } from './responder-config.js';
import type { ResponderRequest } from './responder-types.js';
import { keyWarningsFor, type CloudKeyWarning } from './mac-grant.js';
import { blankResponderDraft, configFromDraft, toolDraftsOf, type ResponderDraft } from './responder-draft.js';
import {
  keyNamesOf,
  keyValueProblem,
  MODEL_KEY,
  parseResponderSetup,
  secretsProblem,
  signResponder,
  verifyResponder,
  type HostResponderRow,
  type ResponderSetup,
} from './responder-setup.js';

const DAY_MS = 86_400_000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export interface PreparedResponder {
  setup: ResponderSetup;
  /** By key name. Stays in the app's main process. */
  secrets: Record<string, string>;
  keyExpiry: Record<string, string>;
  /** What the confirmation asks, naming the automation. */
  question: string;
  /** Everything being approved, in words, for the confirmation. */
  detail: string;
  /** The approval this one replaces. */
  replaces: string | null;
}

/** What the app's seal covers: the approval, and the keys saved with it. */
const sealed = (signature: string, secrets: Record<string, string>): string =>
  `${signature}:${sha256B64url(utf8(canonicalJson(secrets)))}`;

/**
 * This Mac's saved keys, or none unless they are the ones the person approved: a
 * key swapped in the file is neither sent nor kept by a later approval.
 */
function approvedKeys(record: ResponderRecord | null): Record<string, string> {
  if (!record?.approval) return {};
  const secrets = readResponderSecrets(record.id);
  return cloudApprovalSealMatches(sealed(record.approval.sig, secrets), record.seal) ? secrets : {};
}

/** The approval, when the app made it and neither it nor its keys have changed since. */
export function approvedSetup(record: ResponderRecord | null, expect: { signer: string; host: string }): ResponderSetup | null {
  if (!record?.approval || record.removed || !Object.keys(approvedKeys(record)).length) return null;
  const setup = verifyResponder(record.approval, expect);
  return setup && setup.id === record.id ? setup : null;
}

/** A responder answers cloud runs, so those are approved first. The automation's name as approved for them. */
function requireCloudRuns(id: string): string {
  if (!hasCommandSealKey()) throw new Error('A responder is approved only in Sideboard.app.');
  const cloud = cloudRunsRecord(id);
  if (!cloud?.approval || cloud.removed) throw new Error('Approve its cloud runs first');
  return cloud.approval.grant.name;
}

/** A name stays on one line and hides nothing, so it cannot read as part of the dialog. */
const shownName = (name: string): string =>
  name
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '')
    .trim()
    .slice(0, 100);

const indent = (text: string) => text.replace(/\n/g, '\n      ');

function describeRequest(label: string, request: ResponderRequest): string[] {
  return [
    `    ${label}${request.method} ${request.url}`,
    ...Object.entries(request.headers).map(([name, value]) => `      ${name}: ${value}`),
    ...(request.body ? [`      ${indent(request.body)}`] : []),
  ];
}

/** Which item of the read's answer Undo then acts on. */
function describeFind(find: ResponderUndoFind): string[] {
  const where = Object.entries(find.where).map(([field, value]) => `${JSON.stringify(field)} is ${JSON.stringify(value)}`);
  return [
    ...describeRequest('Before undo, and before sending it again: ', find.request),
    `    Undo acts on the one item of ${JSON.stringify(find.list)} in that answer where ${where.join(' and ')}`,
  ];
}

/** The read made before the same action is called in force or sent again. */
function describeInForce(check: ResponderInForce): string[] {
  return [
    ...describeRequest('Before sending it again: ', check.request),
    `    It is still in force while ${JSON.stringify(check.until)} in that answer is a time to come`,
  ];
}

export function responderDetail(name: string, setup: ResponderSetup, expiry: Record<string, string>): string {
  const { config, keys } = setup;
  const listed = (label: string, entries: string[]) => `${label}: ${entries.join(', ') || 'none'}`;
  return [
    `Automation: “${shownName(name)}”`,
    '',
    'When a cloud run is not quiet, a model reads its output, which can hold text outsiders wrote, and may use only what is listed here.',
    '',
    `Model: ${config.model}, at most ${config.maxCallsPerDay} calls a day`,
    config.mode === 'act'
      ? 'Mode: ACT. It performs the actions below itself, up to their limits. Over a limit, it asks you.'
      : 'Mode: ask. Every action waits for your Approve.',
    '',
    'Actions:',
    ...(config.actions.length ? [] : ['  none']),
    ...config.actions.flatMap((a) => [
      `• ${a.name}, on one ${a.value}: at most ${a.maxPerAlert} per alert and ${a.maxPerDay} per day, key ${a.keyName}`,
      `    ${a.description}`,
      ...describeRequest('', a.run),
      ...(a.undoFind ? describeFind(a.undoFind) : []),
      ...(a.inForce ? describeInForce(a.inForce) : []),
      ...(a.undo ? describeRequest('Undo: ', a.undo) : ['    It cannot be undone.']),
    ]),
    '',
    'Lookups (reads, as far as the requests below only read):',
    ...(config.lookups.length ? [] : ['  none']),
    ...config.lookups.flatMap((l) => [
      `• ${l.name}, about one ${l.value}: at most ${l.maxPerAlert} per alert, key ${l.keyName}`,
      `    ${l.description}`,
      ...describeRequest('', l.run),
    ]),
    '',
    'Never acted on:',
    listed('  Addresses', config.protected.addresses),
    listed('  Accounts', config.protected.accounts),
    listed('  Keys', config.protected.keys),
    '',
    'Keys copied to your cloud host, never into the machine a run happens in:',
    ...keys.map(
      (k) =>
        `• ${k.name}${k.name === MODEL_KEY ? ' (the model)' : ''}: expires ${expiry[k.name]}${k.id ? `, vendor id ${k.id}` : ''}`,
    ),
  ].join('\n');
}

/** Checked as it will be sent, before the person is asked. */
export function prepareResponder(id: string, draft: ResponderDraft, opts: { now?: number } = {}): PreparedResponder {
  const name = requireCloudRuns(id);
  const config = configFromDraft(draft);
  const record = responderRecord(id);
  const saved = approvedKeys(record);
  const savedIds = new Map(record?.approval?.setup?.keys?.map((k) => [k.name, k.id]));
  const names = keyNamesOf(config);
  const secrets: Record<string, string> = {};
  const expiry: Record<string, string> = {};
  const keys = names.map((name) => {
    const typed = draft.keys?.[name];
    const value = String(typed?.secret ?? '').trim();
    const secret = value || saved[name] || '';
    if (!secret) throw new Error(`Add a value for the key ${name}`);
    const problem = keyValueProblem(secret);
    if (problem) throw new Error(`${name} is ${problem}`);
    const date = String(typed?.expires ?? '').trim();
    const at = Date.parse(`${date}T00:00:00`);
    if (!DATE.test(date) || Number.isNaN(at)) throw new Error(`Give the date ${name} expires`);
    if (at + DAY_MS <= (opts.now ?? Date.now())) throw new Error(`${name} expired on ${date}. Add a new key.`);
    const vendorId = String(typed?.vendorId ?? '').trim() || null;
    // A new key pasted as its id, with the value left blank to keep the saved one, matches no value here.
    if (vendorId && !value && vendorId !== savedIds.get(name)) {
      throw new Error(`To set or change the id at the vendor of ${name}, type its value again`);
    }
    secrets[name] = secret;
    expiry[name] = date;
    return { name, id: vendorId };
  });
  // Round trip drops `undefined` members, so it signs and compares the same after a save.
  const setup = parseResponderSetup(JSON.parse(JSON.stringify({ id, config, keys })));
  const problem = secretsProblem(setup, secrets);
  if (problem) throw new Error(problem);
  return {
    setup,
    secrets,
    keyExpiry: expiry,
    question:
      setup.config.mode === 'act'
        ? `Let an AI in your cloud act on the alerts of “${shownName(name)}” by itself?`
        : `Let an AI in your cloud read the alerts of “${shownName(name)}” and ask you to act?`,
    detail: responderDetail(name, setup, expiry),
    replaces: responderRecord(id)?.approval?.sig ?? null,
  };
}

/** The person confirmed `prepared`. Sign it with this Mac's key and keep it. */
export function commitResponder(
  prepared: PreparedResponder,
  signing: { device: { secretKey: string; publicKey: string }; host: string; now?: number },
): void {
  const { setup } = prepared;
  requireCloudRuns(setup.id);
  const previous = responderRecord(setup.id);
  if ((previous?.approval?.sig ?? null) !== prepared.replaces) {
    throw new Error('The responder changed while you were reading. Nothing was approved.');
  }
  // A turn-off the host may not have heard of yet goes with every approval after it.
  const off = Math.max(previous?.offAt ?? 0, previous?.approval?.off ?? 0);
  // Later than any approval or stop before it, even if this Mac's clock went back.
  const at = Math.max(signing.now ?? Date.now(), (previous?.approval?.at ?? 0) + 1, off + 1);
  const approval = signResponder(signing.device, { setup, host: signing.host, at, off });
  setResponderSecrets(setup.id, prepared.secrets);
  const seal = sealCloudApproval(sealed(approval.sig, prepared.secrets));
  putResponderRecord({ id: setup.id, approval, seal, keyExpiry: prepared.keyExpiry, removed: false });
}

/**
 * What turning the responder off gives up, for the person to read first. `row`:
 * what the host said just now; null: it holds no responder; undefined: it could
 * not be asked.
 */
export function turnOffQuestion(name: string, row: HostResponderRow | null | undefined): { question: string; detail: string } {
  const word = (text: string) => plainText(text, 80).replace(/\s+/g, ' ');
  const inForce = row === null ? [] : row?.inForce;
  const held = !inForce
    ? 'Your cloud host could not be asked what is still in force. Whatever is can no longer be undone from Sideboard after this: undo it at the vendor.'
    : inForce.length === 0
      ? 'Your cloud host says nothing it did is waiting for an Undo.'
      : [
          'These actions are still in force, and can no longer be undone from Sideboard after this. Press Cancel to Undo them first, or undo them at the vendor later:',
          ...inForce.map((a) => `• ${word(a.action)} ${word(a.value)}`),
          ...(row?.inForceMore ? [`… and ${row.inForceMore} more`] : []),
        ].join('\n');
  return {
    question: `Turn off the responder of “${shownName(name)}”?`,
    detail: `Its keys are deleted from this Mac and from your cloud host.\n\n${held}`,
  };
}

/** Turn it off: no approval needed. This Mac's keys go now, the host's copy with the next pass. */
export function stopResponder(id: string): void {
  const record = responderRecord(id);
  if (!record) return;
  const offAt = Math.max(Date.now(), record.offAt ?? 0, (record.approval?.at ?? 0) + 1);
  putResponderRecord({ id, approval: null, seal: '', keyExpiry: {}, removed: true, offAt });
  setResponderSecrets(id, {});
}

/** The responders' keys that expire within 14 days, named apart from the automation's own. */
export function responderKeyWarnings(now: number): CloudKeyWarning[] {
  return readResponderRecords().flatMap((record) => {
    const cloud = cloudRunsRecord(record.id);
    if (!record.approval || record.removed || !cloud?.approval || cloud.removed) return [];
    return keyWarningsFor(record.id, cloud.approval.grant.name, record.keyExpiry, now).map((w) => ({ ...w, key: `${w.key} (responder)` }));
  });
}

/** What the app shows of one automation's responder. No key values. */
export function responderView(
  id: string,
  at: { signer: string; host: string; hostRow: HostResponderRow | null; problem: string | undefined; keyRefused?: number; now: number },
): CloudResponderView {
  const record = responderRecord(id);
  const setup = approvedSetup(record, at);
  const base = {
    id,
    approvedAt: record && !record.removed ? (record.approval?.at ?? null) : null,
    draft: blankResponderDraft(),
    savedKeys: Object.keys(approvedKeys(record)).sort(),
    warnings: responderKeyWarnings(at.now).filter((w) => w.id === id),
  };
  if (base.approvedAt === null) {
    const status = record?.removed ? 'Turning it off.' : 'Off. Alerts are pushed to you and nothing responds.';
    return { ...base, state: 'off', status };
  }
  if (!setup) return { ...base, state: 'not-ready', status: 'Not ready. Set it up and approve it again.' };
  const { config } = setup;
  const draft: ResponderDraft = {
    model: config.model,
    mode: config.mode,
    maxCallsPerDay: config.maxCallsPerDay,
    tools: toolDraftsOf(config),
    protected: config.protected,
    keys: Object.fromEntries(
      setup.keys.map((k) => [k.name, { ...(k.id ? { vendorId: k.id } : {}), expires: record!.keyExpiry[k.name] ?? '' }]),
    ),
  };
  const shown = { ...base, draft };
  if (at.problem) return { ...shown, state: 'not-ready', status: `Not ready. ${at.problem}` };
  if (at.hostRow?.approvedAt !== record!.approval!.at) {
    return { ...shown, state: 'waiting', status: 'Approved. Waiting to be sent to your cloud.' };
  }
  if (!at.hostRow.ready) return { ...shown, state: 'not-ready', status: `Not ready. Your cloud has no ${at.hostRow.missing.join(', ')}.` };
  if (at.keyRefused === record!.approval!.at) {
    return { ...shown, state: 'not-ready', status: 'Not working. The model key was refused the last time it was used. Type a new one and approve again.' };
  }
  const mode = config.mode === 'act' ? 'It acts within its limits.' : 'Every action waits for your Approve.';
  return { ...shown, state: 'ready', status: `On. ${mode}` };
}
