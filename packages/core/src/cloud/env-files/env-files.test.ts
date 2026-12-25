import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { scrubEnvText } from '../../mirror/env-scrub.js';
import { withholdFromEnvFile } from '../github/credentials.js';
import { DirectSpawner } from '../workspace/agent-spawner.js';
import { acceptEnvFiles } from './accept.js';
import { collectEnvFiles } from './collect.js';
import { envPathProblem, filterEnvFile } from './filter.js';
import { envPlacer } from './place.js';
import { withMacLines, writeReturnedEnvFile } from './returned.js';
import { leftOutLine, MAX_ENV_FILE_BYTES, type EnvDelivery, type EnvFile } from './wire.js';

/** C4 (docs/system/self-hosted-cloud.md §25.5). Every token and key here is a made-up marker. */

const TAIL = 'MARKER0123456789abcdef0123456789';
const GH = `ghp_${TAIL}`;
const FLY = `FlyV1 fm2_${TAIL}`;
const PEM = `-----BEGIN ${'OPENSSH'} PRIVATE KEY-----\nbWFya2VyLW5vdC1hLWtleQ==\n-----END ${'OPENSSH'} PRIVATE KEY-----`;
const WG = `[Interface]\nPrivateKey = ${'A'.repeat(43)}=\nAddress = 10.0.0.2/32\n`;
const OVPN = 'client\ndev tun\nremote vpn.example.invalid 1194\n';

let root: string;
let repo: string;

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, encoding: 'utf8' });
const put = (dir: string, path: string, content: string | Buffer) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), content);
};
const read = (dir: string, path: string) => readFileSync(join(dir, path), 'utf8');
const sent = (d: EnvDelivery) => Object.fromEntries(d.files.map((f) => [f.path, Buffer.from(f.data, 'base64').toString('utf8')]));
const file = (path: string, content: string, ignored = true): EnvFile => ({ path, data: Buffer.from(content).toString('base64'), ignored });

function checkout(name: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  put(dir, '.gitignore', 'node_modules/\n.env*\n.context/\n');
  put(dir, 'a.txt', 'a\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'seed');
  return dir;
}

/** Says GitHub has everything committed so far: a remote-tracking ref at HEAD. */
const onGitHub = (dir: string) => git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'env-files-'));
  repo = checkout('repo');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('what is collected', () => {
  it('takes every env file git has not committed, at any depth, and what the copy rule names', async () => {
    put(repo, '.env', 'A=1\n');
    put(repo, 'apps/web/.env.local', 'B=2\n');
    put(repo, '.envrc', 'export C=3\n');
    put(repo, 'node_modules/p/.env', 'DEP=1\n');
    put(repo, '.context/.env', 'SCRATCH=1\n');
    put(repo, 'config/local.yml', 'd: 4\n');
    put(repo, '.env.example', 'EXAMPLE=1\n');
    git(repo, 'add', '-f', '.env.example');
    git(repo, 'commit', '-qm', 'example');
    onGitHub(repo);
    // Staged and never committed: a snapshot leaves it out, so it goes here.
    put(repo, '.env.staged', 'S=1\n');
    git(repo, 'add', '-f', '.env.staged');
    put(repo, '.worktreeinclude', '.env\nconfig/local.yml\n');
    const got = await collectEnvFiles(repo);
    expect(got.left).toEqual([]);
    expect(sent(got)).toEqual({ '.env': 'A=1\n', '.env.staged': 'S=1\n', '.envrc': 'export C=3\n', 'apps/web/.env.local': 'B=2\n', 'config/local.yml': 'd: 4\n' });
    expect(got.files.find((f) => f.path === '.env')!.ignored).toBe(true);
    expect(got.files.find((f) => f.path === 'config/local.yml')!.ignored).toBe(false);
  });

  it('refuses ../, a link out of the checkout and settings.local.toml, by name', async () => {
    put(root, 'outside.env', 'SECRET_OUTSIDE=1\n');
    symlinkSync(join(root, 'outside.env'), join(repo, '.env.linked'));
    symlinkSync(root, join(repo, 'up'));
    put(repo, '.sideboard/settings.local.toml', 'a = 1\n');
    symlinkSync('.sideboard/settings.local.toml', join(repo, '.env.settings'));
    symlinkSync('.git/config', join(repo, '.env.gitconfig'));
    put(repo, '.worktreeinclude', '../outside.env\nup/outside.env\n.sideboard/settings.local.toml\n');
    // A link that stays inside is an ordinary env file.
    put(repo, 'shared/env', 'IN=1\n');
    symlinkSync('shared/env', join(repo, '.env'));
    const got = await collectEnvFiles(repo);
    expect(sent(got)).toEqual({ '.env': 'IN=1\n' });
    const why = Object.fromEntries(got.left.map((l) => [l.file, l.why]));
    expect(why).toEqual({
      '../outside.env': 'outside',
      'up/outside.env': 'outside',
      '.env.linked': 'outside',
      '.env.gitconfig': 'outside',
      '.env.settings': 'settings-local',
      '.sideboard/settings.local.toml': 'settings-local',
    });
    expect(JSON.stringify(got)).not.toContain('SECRET_OUTSIDE');
  });

  it('leaves GitHub, Fly and Sprites tokens out by name and by shape, and says which', async () => {
    put(repo, '.env', `KEEP=1\nGITHUB_TOKEN=${GH}\nFLY_API_TOKEN=${FLY}\nSPRITES_TOKEN=abc\nREGISTRY_AUTH=${GH}\nURL=https://x-access-token:${GH}@github.com/o/r.git\nLAST=1\n`);
    put(repo, 'notes.json', `{"headers":{"Authorization":"Bearer ${GH}"}}\n`);
    put(repo, '.worktreeinclude', '.env\nnotes.json\n');
    const got = await collectEnvFiles(repo);
    expect(sent(got)['.env']).toBe('KEEP=1\nLAST=1\n');
    expect(got.left.filter((l) => l.file === '.env').map((l) => l.key)).toEqual(['GITHUB_TOKEN', 'FLY_API_TOKEN', 'SPRITES_TOKEN', 'REGISTRY_AUTH', 'URL']);
    for (const f of got.files) expect(Buffer.from(f.data, 'base64').toString()).not.toContain(TAIL);
    expect(JSON.stringify(got.left)).not.toContain(TAIL);
    expect(leftOutLine(got.left[0]!)).toBe('GITHUB_TOKEN in .env (a GitHub, Fly or Sprites token)');
  });

  it('leaves VPN configs and private keys out, and names them', async () => {
    put(repo, '.env', [`A=1`, `SSH_KEY="${PEM}"`, `B=2`, `CI_KEY=${Buffer.from(PEM).toString('base64')}`, `WG_PRIVATE_KEY=abc`, `TS_AUTHKEY=abc`, `OTHER=tskey-auth-MARKERMARKER`, `OPENVPN_PASSWORD=abc`, `C=3`, ''].join('\n'));
    put(repo, 'vpn/office.ovpn', OVPN);
    put(repo, 'wg0.conf', WG);
    put(repo, 'certs/dev.pem', `${PEM}\n`);
    put(repo, 'certs/dev.p12', Buffer.from([0, 1, 2]));
    put(repo, '.env.vpn-file', OVPN);
    put(repo, '.worktreeinclude', '.env\nvpn/office.ovpn\nwg0.conf\ncerts/dev.pem\ncerts/dev.p12\n');
    const got = await collectEnvFiles(repo);
    expect(sent(got)).toEqual({ '.env': 'A=1\nB=2\nC=3\n' });
    expect(got.left.filter((l) => l.file === '.env').map((l) => [l.key, l.why])).toEqual([
      ['SSH_KEY', 'private-key'],
      ['CI_KEY', 'private-key'],
      ['WG_PRIVATE_KEY', 'vpn'],
      ['TS_AUTHKEY', 'vpn'],
      ['OTHER', 'vpn'],
      ['OPENVPN_PASSWORD', 'vpn'],
    ]);
    expect(Object.fromEntries(got.left.filter((l) => l.file !== '.env').map((l) => [l.file, l.why]))).toEqual({
      '.env.vpn-file': 'vpn',
      'vpn/office.ovpn': 'vpn',
      'wg0.conf': 'vpn',
      'certs/dev.pem': 'private-key',
      'certs/dev.p12': 'private-key',
    });
  });

  it('names VPN configs and private keys elsewhere in the checkout, and sends none of them', async () => {
    put(repo, 'vpn/office.ovpn', OVPN);
    put(repo, 'notes/wg.conf', WG);
    put(repo, 'dev.key', `${PEM}\n`);
    put(repo, 'src/fixture.ts', `export const key = \`${PEM}\`;\n`);
    const got = await collectEnvFiles(repo);
    expect(got.files).toEqual([]);
    expect(got.left.map((l) => [l.file, l.why]).sort()).toEqual([['dev.key', 'private-key'], ['notes/wg.conf', 'vpn'], ['vpn/office.ovpn', 'vpn']]);
  });

  it('leaves out a file over the size limit and a key with no end', async () => {
    put(repo, '.env', 'x'.repeat(MAX_ENV_FILE_BYTES + 1));
    put(repo, '.env.cut', `A=1\nKEY=-----BEGIN ${'RSA'} PRIVATE KEY-----\nabc\n`);
    const got = await collectEnvFiles(repo);
    expect(got.files).toEqual([]);
    expect(got.left.map((l) => [l.file, l.why])).toEqual([['.env', 'too-large'], ['.env.cut', 'private-key']]);
  });

  it('judges a link by where it leads, so a link to a key file sends no key', async () => {
    put(repo, 'certs/dev.p12', Buffer.from('made-up key bytes'));
    put(repo, 'certs/office.ovpn', 'just a name\n');
    put(repo, 'certs/dev.pem', `${PEM}\n`);
    symlinkSync('certs/dev.p12', join(repo, '.env.cert'));
    symlinkSync('certs/office.ovpn', join(repo, '.env.office'));
    symlinkSync('certs/dev.pem', join(repo, '.env.pem'));
    const got = await collectEnvFiles(repo);
    expect(got.files).toEqual([]);
    expect(Object.fromEntries(got.left.filter((l) => l.file.startsWith('.env')).map((l) => [l.file, l.why]))).toEqual({ '.env.cert': 'private-key', '.env.office': 'vpn', '.env.pem': 'private-key' });
  });

  it('keeps a listed file that is not a line-per-entry env file whole on the Mac, never cut', async () => {
    put(repo, 'config/app.json', `{"url":"x","auth":"${GH}"}\n`);
    put(repo, 'config/app.yml', `name: x\nGITHUB_TOKEN: abc\n`);
    put(repo, '.env.json', `{\n  "GH_TOKEN": "abc",\n  "keep": 1\n}\n`);
    put(repo, '.env.blob', `{\n  "GH_TOKEN": "abc"\n}\n`);
    put(repo, 'config/clean.json', '{"a":1}\n');
    put(repo, 'local.env', 'A=1\nGH_TOKEN=abc\n');
    put(repo, '.worktreeinclude', 'config/app.json\nconfig/app.yml\nconfig/clean.json\nlocal.env\n');
    const got = await collectEnvFiles(repo);
    expect(sent(got)).toEqual({ 'config/clean.json': '{"a":1}\n', 'local.env': 'A=1\n' });
    expect(Object.fromEntries(got.left.filter((l) => l.file !== 'local.env').map((l) => [l.file, l.why]))).toEqual({
      '.env.blob': 'token',
      '.env.json': 'token',
      'config/app.json': 'token',
      'config/app.yml': 'token',
    });
  });

  it('names a committed env file whose version here GitHub does not have', async () => {
    for (const name of ['.env.edited', '.env.pushed', '.env.removed']) put(repo, name, 'A=1\n');
    git(repo, 'add', '-f', '.env.edited', '.env.pushed', '.env.removed');
    git(repo, 'commit', '-qm', 'pushed');
    onGitHub(repo);
    put(repo, '.env.unpushed', 'B=1\n');
    git(repo, 'add', '-f', '.env.unpushed');
    git(repo, 'commit', '-qm', 'not pushed');
    put(repo, '.env.edited', 'A=2\n');
    rmSync(join(repo, '.env.removed'));
    const got = await collectEnvFiles(repo);
    expect(got.files).toEqual([]);
    expect(got.left.map((l) => [l.file, l.why])).toEqual([['.env.edited', 'edited'], ['.env.removed', 'edited'], ['.env.unpushed', 'unpushed']]);
    expect(leftOutLine(got.left[2]!)).toBe('.env.unpushed (committed but not pushed: the cloud gets it once you push)');
    expect(acceptEnvFiles([], got.left).delivery.left).toEqual(got.left);
  });

  it('does not answer with an empty list when git cannot list the files', async () => {
    await expect(collectEnvFiles(mkdtempSync(join(root, 'bare-')))).rejects.toThrow('git could not list');
  });
});

describe('a name that keeps a line on the Mac is found however it is written', () => {
  const read1 = (text: string | Buffer) => {
    const got = filterEnvFile('.env', Buffer.from(text));
    return { content: got.content?.toString('utf8') ?? null, keys: got.left.map((l) => l.key ?? l.why) };
  };

  it('after a quote that is never closed', () => {
    expect(read1('A="oops\nVPN_PASSWORD=abc\nB=1\n')).toEqual({ content: 'A="oops\nB=1\n', keys: ['VPN_PASSWORD'] });
    // Closed by a quote further down: the names inside still count.
    expect(read1('A="oops\nVPN_PASSWORD="abc"\nB=1\n')).toEqual({ content: 'B=1\n', keys: ['A, VPN_PASSWORD'] });
  });

  it('behind declare -x', () => {
    expect(read1('declare -x VPN_PASSWORD=abc\ndeclare -x GH_TOKEN="abc"\ntypeset -rx WG_KEY=abc\nC=1\n')).toEqual({ content: 'C=1\n', keys: ['VPN_PASSWORD', 'GH_TOKEN', 'WG_KEY'] });
  });

  it('as a second assignment on one line', () => {
    expect(read1('A=1 VPN_PASSWORD=abc\nB=1; export GH_TOKEN=abc\nC=1 && FLY_API_TOKEN=abc\nURL=https://x.test/?a=1&wg=2\n')).toEqual({
      content: 'URL=https://x.test/?a=1&wg=2\n',
      keys: ['A, VPN_PASSWORD', 'B, GH_TOKEN', 'C, FLY_API_TOKEN'],
    });
  });

  it('in a file with a NUL byte, which then stays whole', () => {
    expect(read1('A=1\0\nVPN_PASSWORD=abc\n')).toEqual({ content: null, keys: ['vpn'] });
    expect(read1(Buffer.from('\ufeffGH_TOKEN=abc\n', 'utf16le'))).toEqual({ content: null, keys: ['token'] });
    expect(read1('A=1\0\nB=2\n')).toEqual({ content: 'A=1\0\nB=2\n', keys: [] });
  });

  it('with lone CR line endings', () => {
    expect(read1('A=1\rVPN_PASSWORD=abc\rGH_TOKEN=abc\rB=2')).toEqual({ content: 'A=1\rB=2', keys: ['VPN_PASSWORD', 'GH_TOKEN'] });
    expect(withholdFromEnvFile('A=1\rGH_TOKEN=abc\rB=2')).toEqual({ text: 'A=1\rB=2', left: ['GH_TOKEN'] });
  });

  it('in a base64 private key that starts with blank lines', () => {
    for (const lead of ['\n', '\r\n', '\n\n', '  \n']) expect(read1(`K=${Buffer.from(`${lead}${PEM}`).toString('base64')}\nB=1\n`)).toEqual({ content: 'B=1\n', keys: ['K'] });
  });

  it('and in the committed env files a snapshot carries', () => {
    const scrubbed = scrubEnvText('A=1\rdeclare -x VPN_PASSWORD=abc\rB=1 GH_TOKEN=abc\rC="open\rWG_KEY=abc\rD=1\r');
    expect(scrubbed.text).toBe('A=1\rC="open\rD=1\r');
    expect(scrubbed.droppedLines).toHaveLength(3);
  });
});

describe('what the host accepts', () => {
  it('refuses a token, a key, a path that climbs out and settings.local.toml, whatever the sender says', () => {
    const { delivery, refused } = acceptEnvFiles(
      [file('.env', 'A=1\n'), file('.env.token', `GITHUB_TOKEN=${GH}\n`), file('.env.fly', `X=${FLY}\n`), file('.env.key', `K="${PEM}"\n`), file('office.ovpn', OVPN), file('../.env', 'A=1\n'), file('.git/hooks/pre-commit', 'x'), file('.sideboard/settings.local.toml', 'a=1'), file('.env.big', 'x'.repeat(MAX_ENV_FILE_BYTES + 1)), { path: '.env.bad', data: '!!', ignored: true }],
      [{ file: '.env', key: 'GITHUB_TOKEN', why: 'token' }, { file: 'x', why: 'made-up' }],
    );
    expect(delivery.files.map((f) => f.path)).toEqual(['.env']);
    expect(refused.map((r) => [r.file, r.why])).toEqual([
      ['.env.token', 'token'],
      ['.env.fly', 'token'],
      ['.env.key', 'private-key'],
      ['office.ovpn', 'vpn'],
      ['../.env', 'outside'],
      ['.git/hooks/pre-commit', 'outside'],
      ['.sideboard/settings.local.toml', 'settings-local'],
      ['.env.big', 'too-large'],
      ['.env.bad', 'too-large'],
    ]);
    expect(delivery.left).toHaveLength(1 + refused.length);
    expect(envPathProblem('a/../../b')).toBe('outside');
    expect(filterEnvFile(`.env.${GH}`, Buffer.from('A=1\n')).content).toBeNull();
  });
});

describe('writing them into the cloud checkout', () => {
  const placer = (dir: string) => envPlacer({ spawner: new DirectSpawner(), checkoutDir: dir, storeDir: root, path: process.env.PATH ?? '' });
  const delivery = (files: EnvFile[], left: EnvDelivery['left'] = []): EnvDelivery => ({ files, left });

  it('writes private files, keeps ignored ones ignored, and tells each chat what was left out once', async () => {
    const place = placer(repo);
    put(repo, '.gitignore', 'node_modules/\n');
    git(repo, 'commit', '-qam', 'ignore less');
    const d = delivery([file('.env', 'A=1\n'), file('apps/web/.env', 'B=2\n'), file('local.yml', 'c: 3\n', false)], [{ file: '.env', key: 'GH_TOKEN', why: 'token' }]);
    const note = await place('c1', d);
    expect(note).toContain('GH_TOKEN in .env (a GitHub, Fly or Sprites token)');
    expect(read(repo, '.env')).toBe('A=1\n');
    expect(read(repo, 'apps/web/.env')).toBe('B=2\n');
    expect(statSync(join(repo, '.env')).mode & 0o777).toBe(0o600);
    expect(git(repo, 'status', '--porcelain', '-uall')).toBe('?? local.yml\n');
    expect(await place('c1', d)).toBeNull();
    expect(await place('c2', d)).toContain('GH_TOKEN');
  });

  it('keeps the cloud’s edit while the Mac has not changed, saves it when the Mac has, and removes what the Mac removed', async () => {
    const place = placer(repo);
    await place('c', delivery([file('.env', 'A=1\n'), file('.env.old', 'O=1\n')]));
    put(repo, '.env', 'A=1\nCLOUD=1\n');
    await place('c', delivery([file('.env', 'A=1\n'), file('.env.old', 'O=1\n')]));
    expect(read(repo, '.env')).toBe('A=1\nCLOUD=1\n');
    await place('c', delivery([file('.env', 'A=2\n')]));
    expect(read(repo, '.env')).toBe('A=2\n');
    expect(read(repo, '.context/mirror/local/.env')).toBe('A=1\nCLOUD=1\n');
    expect(existsSync(join(repo, '.env.old'))).toBe(false);
  });

  it('writes through no link, refuses a path out, and leaves a committed file alone', async () => {
    const elsewhere = mkdtempSync(join(root, 'elsewhere-'));
    put(elsewhere, 'target', 'untouched\n');
    symlinkSync(join(elsewhere, 'target'), join(repo, '.env'));
    symlinkSync(elsewhere, join(repo, 'out'));
    put(repo, '.env.committed', 'REPO=1\n');
    git(repo, 'add', '-f', '.env.committed');
    git(repo, 'commit', '-qm', 'c');
    const note = await placer(repo)('c', delivery([file('.env', 'A=1\n'), file('out/.env', 'B=1\n'), file('../.env', 'C=1\n'), file('.sideboard/settings.local.toml', 'x=1'), file('.env.committed', 'MAC=1\n')]));
    expect(lstatSync(join(repo, '.env')).isFile()).toBe(true);
    expect(read(elsewhere, 'target')).toBe('untouched\n');
    expect(existsSync(join(elsewhere, '.env'))).toBe(false);
    expect(existsSync(join(root, '.env'))).toBe(false);
    expect(existsSync(join(repo, '.sideboard/settings.local.toml'))).toBe(false);
    expect(read(repo, '.env.committed')).toBe('REPO=1\n');
    expect(note).toContain('.env.committed (the cloud checkout has its own committed file there)');
  });

  it('writes nothing before the clone', async () => {
    const empty = mkdtempSync(join(root, 'empty-'));
    expect(await placer(empty)('c', delivery([file('.env', 'A=1\n')]))).toBeNull();
    expect(existsSync(join(empty, '.env'))).toBe(false);
  });
});

describe('a changed file coming back to the Mac', () => {
  it('keeps the Mac’s own lines, so what was filtered out on the way up is not wiped', async () => {
    const mine = `A=1\nGITHUB_TOKEN=${GH}\nSSH_KEY="${PEM}"\n`;
    put(repo, '.env', mine);
    chmodSync(join(repo, '.env'), 0o640);
    expect(await writeReturnedEnvFile(repo, '.env', Buffer.from('A=2\nNEW=cloud\n'))).toEqual({ ok: true });
    expect(read(repo, '.env')).toBe(`A=2\nNEW=cloud\nGITHUB_TOKEN=${GH}\nSSH_KEY="${PEM}"\n`);
    expect(statSync(join(repo, '.env')).mode & 0o777).toBe(0o640);
    // The cloud's own line under a name the Mac kept back does not replace the Mac's.
    expect(withMacLines('GITHUB_TOKEN=other\nB=1', [{ key: 'GITHUB_TOKEN', text: 'GITHUB_TOKEN=mine' }])).toBe('B=1\nGITHUB_TOKEN=mine\n');
  });

  it('does not replace a file that never went up, write through a link or take a path out', async () => {
    put(repo, '.env.vpn', OVPN);
    expect(await writeReturnedEnvFile(repo, '.env.vpn', Buffer.from('x\n'))).toEqual({ ok: false, why: 'kept-yours' });
    put(root, 'target', 'untouched\n');
    symlinkSync(join(root, 'target'), join(repo, '.env'));
    expect(await writeReturnedEnvFile(repo, '.env', Buffer.from('x\n'))).toEqual({ ok: false, why: 'not-a-file' });
    expect(await writeReturnedEnvFile(repo, '../.env', Buffer.from('x\n'))).toEqual({ ok: false, why: 'outside' });
    expect(await writeReturnedEnvFile(repo, 'a.txt', Buffer.from('x\n'))).toEqual({ ok: false, why: 'not-an-env-file' });
    expect(await writeReturnedEnvFile(repo, '.sideboard/settings.local.toml', Buffer.from('x\n'))).toEqual({ ok: false, why: 'settings-local' });
    expect(read(root, 'target')).toBe('untouched\n');
    expect(read(repo, '.env.vpn')).toBe(OVPN);
  });
});
