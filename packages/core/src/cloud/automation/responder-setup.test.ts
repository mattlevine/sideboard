import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { configFromDraft, blankResponderDraft, toolDraftsOf, type ResponderDraft, type ResponderToolDraft } from './responder-draft.js';
import { keyInConfig, keyNamesOf, MODEL_KEY, parseResponderSetup, secretsProblem } from './responder-setup.js';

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

  const sends = (url: string, over: Record<string, unknown> = {}): Partial<ResponderDraft> => ({
    tools: [{ ...(custom as Extract<ResponderToolDraft, { kind: 'action' }>), ...over, run: { method: 'POST', url, headers: { authorization: 'Bearer {key}' }, body: '{"k":"{value}"}' }, undo: null }],
  });

  it.each([
    ['a look-alike letter in the host', 'https://ap\u0456.example.net/k'],
    ['a full-width letter in the host', 'https://\uff41pi.example.net/k'],
    ['an encoded dot in the host', 'https://api%2eexample.net/k'],
    ['an ideographic full stop in the host', 'https://api\u3002example.net/k'],
    ['an encoded letter in the host', 'https://%61pi.example.net/k'],
    ['a shortened address', 'https://8.8.2056/k'],
    ['a capital I where a small l reads', 'https://api.exampIe.net/k'],
    ['capitals in the host', 'https://API.Example.net:8443/k'],
    ['capitals in an IPv6 address', 'https://[2606:4700::ABCD]/k'],
    ['a soft hyphen in the host', 'https://exam\u00adple.net/k'],
    ['an unseen character in the path', 'https://api.example.net/k\u{e0041}'],
  ])('refuses a URL that reads as another: %s', (_name, url) => {
    expect(() => setupOf(sends(url))).toThrow(/hidden|name it connects to/);
  });

  it.each([
    'https://api.example.net/open/%2e%2e/shut',
    'https://api.example.net/open/.%2E/shut',
    'https://api.example.net/open/%2e/shut',
    'https://api.example.net/open/../shut',
    'https://api.example.net/open/%2e%2e/{value}',
    'https://api.example.net/open/..',
    'https://api.example.net/caf\u00e9',
  ])('refuses a path that is not the one it connects to: %s', (url) => {
    expect(() => setupOf(sends(url))).toThrow(/path is not written as/);
  });

  it('takes a URL written as it connects', () => {
    for (const url of [
      'https://api.example.net:8443/k',
      'https://xn--bcher-kva.example/k',
      'https://[2606:4700::abcd]/k',
      'https://api.example.net',
      'https://api.example.net?k={value}',
      'https://api.example.net/caf%C3%A9/{value}/v1.2/..x',
    ]) {
      expect(() => setupOf(sends(url)), url).not.toThrow();
    }
  });

  it.each(['\u2063', '\u3164', '\ufe0f', '\u{e0020}', '\u00ad'])('refuses a description holding the unseen character %j', (unseen) => {
    expect(() => setupOf(sends('https://api.example.net/k', { description: `Retire${unseen} one key.` }))).toThrow(/hidden/);
  });

  it('refuses padding that would push the rest of the confirmation out of sight', () => {
    const run = (headers: Record<string, string>, body: string): Partial<ResponderDraft> => ({
      tools: [{ ...(custom as Extract<ResponderToolDraft, { kind: 'action' }>), undo: null, run: { method: 'POST', url: 'https://api.example.net/{value}', headers: { authorization: 'Bearer {key}', ...headers }, body } }],
    });
    expect(() => setupOf(run({ 'x-note': 'a'.repeat(501) }, ''))).toThrow(/longer than 500/);
    expect(() => setupOf(run({ [`x-${'n'.repeat(70)}`]: 'a' }, ''))).toThrow(/header name longer/);
    expect(() => setupOf(run(Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`x-${i}`, 'a'])), ''))).toThrow(/more than 20/);
    for (const body of ['top\n\nend', 'top\n \t\nend', `top${'\n.'.repeat(100)}`, `top${' '.repeat(80)}end`, `top${'\u3000'.repeat(80)}end`]) {
      expect(() => setupOf(run({}, body)), JSON.stringify(body.slice(0, 20))).toThrow(/padded out/);
    }
    expect(() => setupOf(run({ 'x-note': 'a'.repeat(500) }, 'line one\n  line two'))).not.toThrow();
  });

  it('caps what the confirmation shows of the read before an Undo', () => {
    const request = { method: 'GET' as const, url: 'https://api.example.net/held', headers: { authorization: 'Bearer {key}' }, body: null };
    const undone = (list: string, where: Record<string, string>, description = 'Hold one key.'): Partial<ResponderDraft> => ({
      tools: [{ ...(custom as Extract<ResponderToolDraft, { kind: 'action' }>), description, undoFind: { request, list, where } }],
    });
    expect(() => setupOf(undone('held.items', { ref: '{value}' }))).not.toThrow();
    expect(() => setupOf(undone('a'.repeat(201), { ref: '{value}' }))).toThrow(/no list/);
    expect(() => setupOf(undone('held', { ref: 'a'.repeat(201) }))).toThrow(/too long or padded/);
    expect(() => setupOf(undone('held', { [`ref${' '.repeat(80)}`]: 'x' }))).toThrow(/too long or padded/);
    expect(() => setupOf(undone('held', Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`f${i}`, 'x']))))).toThrow(/more than 10/);
    expect(() => setupOf(undone('held', { ref: 'x' }, `Hold.${' '.repeat(80)}Mode: ask.`))).toThrow(/description is padded/);
  });

  it('takes no key as a vendor id, and no model key as a tool’s', () => {
    const setup = setupOf({}, { ADMIN: 'adm_40517stand' });
    const good = { ADMIN: 'adm-secret-51c0de77', [MODEL_KEY]: 'mdl-secret-90ab12cd', FIREWALL: 'fw-secret-33ee01aa', SECRET: 'db-secret-7f00ba11' };
    expect(secretsProblem(setup, good)).toBeNull();
    for (const id of [good.ADMIN, good.FIREWALL, `id_${good[MODEL_KEY]}`, `${good.SECRET}-1`]) {
      expect(secretsProblem(setupOf({}, { ADMIN: id }), good), id).toMatch(/vendor id of ADMIN holds a key/);
    }
    for (const value of [good[MODEL_KEY], `${good[MODEL_KEY]}x`]) {
      expect(secretsProblem(setup, { ...good, FIREWALL: value })).toMatch(/FIREWALL holds the model key/);
    }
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
