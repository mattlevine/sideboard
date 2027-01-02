/**
 * The program that saves a downloaded attachment into a workspace's checkout
 * (docs/system/self-hosted-cloud.md "GitHub issue tools"). It runs as uid
 * `agent`, so the file is the agent's and it can write nothing the agent could
 * not. It is source text because it is handed to `node -e`: it uses only Node.
 *
 * argv: the checkout, the folder under it, and the file's wanted name. The
 * bytes are base64 on stdin. Out: `{name}`, the name it was saved under.
 */
export const ATTACHMENT_WRITER = String.raw`
const fs = require('node:fs'), path = require('node:path');
const [checkout, folder, wanted, ignore] = process.argv.slice(1);
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  const root = fs.realpathSync(checkout);
  let dir = root;
  for (const seg of folder.split('/')) {
    dir = path.join(dir, seg);
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })) fs.mkdirSync(dir);
    dir = fs.realpathSync(dir);
    // A link on the way may not lead out of the checkout.
    if (!dir.startsWith(root + path.sep)) process.exit(3);
  }
  try { fs.writeFileSync(path.join(dir, '.gitignore'), ignore, { flag: 'wx' }); } catch {}
  const safe = wanted.replace(/[/\\\0]/g, '_').replace(/^\.+/, '') || 'file';
  const ext = path.extname(safe), stem = ext ? safe.slice(0, -ext.length) : safe;
  for (let i = 0; i < 1000; i++) {
    const name = i ? stem + '-' + i + ext : safe;
    try {
      fs.writeFileSync(path.join(dir, name), Buffer.from(input, 'base64'), { flag: 'wx' });
    } catch (err) {
      if (err.code === 'EEXIST') continue;
      throw err;
    }
    process.stdout.write(JSON.stringify({ name }));
    return;
  }
  process.exit(4);
});
`;
