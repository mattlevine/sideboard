/**
 * The program that writes a workspace's env files into its checkout
 * (docs/system/self-hosted-cloud.md §25.5, C4). It runs as uid `agent`, so the
 * files are the agent's and it can write nothing the agent could not. It is
 * source text because it is handed to `node -e`: it uses only Node.
 *
 * In: `{files, prev}` on stdin, `prev` being what was last delivered (path to
 * SHA-256). Out: `{state, written, kept, removed, refused, tracked}`.
 *
 * - A file the Mac has not changed since it was delivered is left as the cloud
 *   has it: that change waits for the person (§25.1).
 * - A file the Mac changed replaces it, and the cloud's edit is saved under
 *   `.context/mirror/local/`.
 * - A file the Mac no longer has is removed.
 */
export const ENV_WRITER = String.raw`
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto'), cp = require('node:child_process');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  const job = JSON.parse(input);
  const root = fs.realpathSync(process.argv[1]);
  const out = { state: {}, written: [], kept: [], removed: [], refused: [], tracked: [] };
  const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
  const fold = (s) => s.normalize('NFKC').toLowerCase().replace(/[. ]+$/, '');
  const okPath = (p) => typeof p === 'string' && p !== '' && !/[\0\n\r\\]/.test(p) &&
    p.split('/').every((s) => s !== '' && s !== '.' && s !== '..' && fold(s) !== '.git') && fold(p.split('/').pop()) !== 'settings.local.toml';
  const git = (args) => cp.spawnSync('git', ['-c', 'core.fsmonitor=false', ...args], { cwd: root, encoding: 'utf8' });
  const tracked = (p) => git(['ls-files', '--error-unmatch', '--', ':(literal)' + p]).status === 0;
  const inside = (p) => (p === root || p.startsWith(root + path.sep)) && !path.relative(root, p).split(path.sep).some((s) => fold(s) === '.git');
  // The folder a path sits in, or null when a link on the way leads out of the checkout.
  const folder = (rel, make) => {
    let dir = root;
    for (const seg of rel.split('/').slice(0, -1)) {
      dir = path.join(dir, seg);
      if (!fs.lstatSync(dir, { throwIfNoEntry: false })) {
        if (!make) return null;
        fs.mkdirSync(dir);
      }
      dir = fs.realpathSync(dir);
      if (!inside(dir) || !fs.statSync(dir).isDirectory()) return null;
    }
    return dir;
  };
  const write = (target, bytes) => {
    const tmp = target + '.sbtmp-' + crypto.randomBytes(4).toString('hex');
    fs.writeFileSync(tmp, bytes, { mode: 0o600, flag: 'wx' });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, target);
  };
  const exclude = (rel) => {
    if (git(['check-ignore', '-q', '--no-index', '--', rel]).status === 0) return;
    const file = path.join(root, '.git', 'info', 'exclude');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, '\n/' + rel.replace(/[*?\[]/g, '\\$&') + '\n');
  };
  const keepCopy = (rel, bytes) => {
    const dir = folder('.context/mirror/local/' + rel, true);
    if (!dir) return;
    exclude('.context/mirror/');
    write(path.join(dir, path.basename(rel)), bytes);
  };
  for (const f of job.files) {
    try {
      if (!okPath(f.path)) { out.refused.push(String(f.path)); continue; }
      if (tracked(f.path)) { out.tracked.push(f.path); continue; }
      const dir = folder(f.path, true);
      if (!dir) { out.refused.push(f.path); continue; }
      const target = path.join(dir, path.basename(f.path));
      const want = Buffer.from(f.data, 'base64');
      const wantSha = sha(want);
      const stat = fs.lstatSync(target, { throwIfNoEntry: false });
      if (stat && !stat.isFile() && !stat.isSymbolicLink()) { out.refused.push(f.path); continue; }
      if (f.ignored) exclude(f.path);
      // Never written through a link: the link goes.
      if (stat && stat.isSymbolicLink()) fs.unlinkSync(target);
      else if (stat) {
        const have = fs.readFileSync(target);
        if (sha(have) === wantSha) {
          fs.chmodSync(target, 0o600);
          out.state[f.path] = wantSha;
          continue;
        }
        if (job.prev[f.path] === wantSha) {
          out.state[f.path] = wantSha;
          out.kept.push(f.path);
          continue;
        }
        if (job.prev[f.path] !== sha(have)) keepCopy(f.path, have);
      }
      write(target, want);
      out.state[f.path] = wantSha;
      out.written.push(f.path);
    } catch {
      out.refused.push(String(f.path));
    }
  }
  const sent = new Set(job.files.map((f) => f.path));
  for (const [rel, was] of Object.entries(job.prev)) {
    if (sent.has(rel)) continue;
    try {
      if (!okPath(rel) || tracked(rel)) continue;
      const dir = folder(rel, false);
      if (!dir) continue;
      const target = path.join(dir, path.basename(rel));
      const stat = fs.lstatSync(target, { throwIfNoEntry: false });
      if (!stat || !stat.isFile()) continue;
      const have = fs.readFileSync(target);
      if (sha(have) !== was) keepCopy(rel, have);
      fs.unlinkSync(target);
      out.removed.push(rel);
    } catch {
      // Still there: tried again at the next launch.
      out.state[rel] = was;
    }
  }
  process.stdout.write(JSON.stringify(out));
});
`;
