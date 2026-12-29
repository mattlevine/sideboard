import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { configFromDraft, blankResponderDraft, toolDraftsOf, type ResponderDraft, type ResponderToolDraft } from './responder-draft.js';
import { keyInConfig, keyNamesOf, MODEL_KEY, parseResponderSetup } from './responder-setup.js';

/** F17: what a responder setup has to be before it is signed or stored. */

const custom: ResponderToolDraft = {
  kind: 'action',
  name: 'disable_key',
  description: 'Disable one key.',
  value: 'key',
  keyName: 'ADMIN',
  maxPerAlert: 1,
  maxPerDay: 2,
  run: {
    method: 'PATCH',
    url: 'https://api.example.com/keys/{value}',
    headers: { authorization: 'Bearer {key}' },
    body: '{\n  "disabled": true\n}',
  },
  undo: { method: 'PATCH', url: 'https://api.example.com/keys/{value}', headers: { authorization: 'Bearer {key}' }, body: '{"disabled":false}' },
};

const tools: ResponderToolDraft[] = [
  { kind: 'vercel-block', keyName: 'FIREWALL', projectId: 'prj_example', teamId: 'team_example', hostname: 'app.example.com', maxPerAlert: 3, maxPerDay: 10 },
  { kind: 'supabase-ban', keyName: 'SECRET', projectRef: 'exampleprojectref', legacyServiceRole: true, maxPerAlert: 1, maxPerDay: 5 },
  custom,
  { kind: 'supabase-account', keyName: 'SECRET', projectRef: 'exampleprojectref', legacyServiceRole: false, maxPerAlert: 5 },
  {
    kind: 'lookup',
    name: 'key_owner',
    description: 'Who owns a key.',
    value: 'key',
    keyName: 'ADMIN',
    maxPerAlert: 2,
    run: { method: 'GET', url: 'https://api.example.com/keys/{value}', headers: { authorization: 'Bearer {key}' }, body: '' },
  },
];

const draft = (over: Partial<ResponderDraft> = {}): ResponderDraft => ({ ...blankResponderDraft(), tools, ...over });

function setupOf(over: Partial<ResponderDraft> = {}, ids: Record<string, string> = {}) {
  const config = configFromDraft(draft(over));
  const keys = keyNamesOf(config).map((name) => ({ name, id: ids[name] ?? null }));
  return parseResponderSetup(JSON.parse(JSON.stringify({ id: 'auto1', config, keys })));
}

describe('responder setup', () => {
  it('asks before acting until the person picks, and names the model key with the others', () => {
    expect(blankResponderDraft().mode).toBe('ask');
    expect(configFromDraft(draft({ mode: 'anything' as never })).mode).toBe('ask');
    expect(setupOf().keys.map((k) => k.name)).toEqual(['ADMIN', MODEL_KEY, 'FIREWALL', 'SECRET']);
  });

  it('reads the ready-made tools and the written-out ones back out of the approved config', () => {
    const { config } = setupOf();
    const drafts = toolDraftsOf(config);
    expect(drafts.map((t) => t.kind)).toEqual(['vercel-block', 'supabase-ban', 'action', 'supabase-account', 'lookup']);
    expect(configFromDraft(draft({ tools: drafts }))).toEqual(config);
  });

  it('shows a tool that is no longer the template’s as written out', () => {
    const { config } = setupOf();
    config.actions[0]!.description = 'Something else.';
    expect(toolDraftsOf(config)[0]!.kind).toBe('action');
  });

  it.each([
    ['a protected address that is not one', { protected: { addresses: ['office'], accounts: [], keys: [] } }, /not an address/],
    ['a protected account that is not an id', { protected: { addresses: [], accounts: ['me@example.com'], keys: [] } }, /not a account id/],
    ['a protected key that is not an id', { protected: { addresses: [], accounts: [], keys: ['{key-1}'] } }, /not a key id/],
    ['a model that is not one', { model: 'gpt-x' }, /not a model id/],
    ['no model calls', { maxCallsPerDay: 0 }, /model calls a day/],
    ['a tool that would send the model key', { tools: [{ ...custom, keyName: MODEL_KEY }] }, /model key/],
    ['hidden characters', { tools: [{ ...custom, description: 'Disable\u202eone key.' }] }, /hidden/],
    ['a second line in a description', { tools: [{ ...custom, description: 'Disable.\nMode: ask.' }] }, /line break/],
    ['a plain http URL', { tools: [{ ...custom, run: { ...(custom as { run: object }).run, url: 'http://api.example.com/{value}' } }] }, /https/],
  ] as Array<[string, Partial<ResponderDraft>, RegExp]>)('refuses %s', (_name, over, why) => {
    expect(() => setupOf(over)).toThrow(why);
  });

  it('takes a key’s vendor id only as a strict id', () => {
    expect(setupOf({}, { ADMIN: 'key_0001abc' }).keys[0]).toEqual({ name: 'ADMIN', id: 'key_0001abc' });
    for (const bad of ['my key', 'key_0001abc ', 'adminkey', 'a--1234567']) {
      expect(() => setupOf({}, { ADMIN: bad })).toThrow(/vendor id/);
    }
  });

  it('refuses a key list that is not the one the tools name, and fields nothing reads', () => {
    const good = setupOf();
    expect(() => parseResponderSetup({ ...good, keys: good.keys.slice(1) })).toThrow(/keys/);
    expect(() => parseResponderSetup({ ...good, extra: true })).toThrow(/field/);
  });

  it('notices a key typed into a request', () => {
    const { config } = setupOf({
      tools: [{ ...custom, run: { ...(custom as Extract<ResponderToolDraft, { kind: 'action' }>).run, headers: { authorization: 'Bearer {key}', 'x-extra': 'sk-canary-123456' } } }],
    });
    expect(keyInConfig(config, { ADMIN: 'sk-canary-123456' })).toBe('ADMIN');
    expect(keyInConfig(config, { ADMIN: 'sk-canary-654321' })).toBeUndefined();
  });

  it('gives no agent tool, agent RPC method or CLI command a way in', () => {
    const src = fileURLToPath(new URL('../../', import.meta.url));
    const roots = [join(src, 'mcp'), join(src, 'agent-rpc'), join(src, '../../cli/src')];
    const approval = /approveResponder|prepareResponder|commitResponder|putResponderRecord|setResponderSecrets|signResponder|setResponderKeys/;
    let looked = 0;
    for (const root of roots) {
      for (const name of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
        if (!/\.tsx?$/.test(name) || /\.test\.tsx?$/.test(name)) continue;
        looked += 1;
        expect({ name, hit: approval.exec(readFileSync(join(root, name), 'utf8'))?.[0] }).toEqual({ name, hit: undefined });
      }
    }
    expect(looked).toBeGreaterThan(30);
  });
});
