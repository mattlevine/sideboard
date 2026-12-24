// Fixed test requests from the supervised command harness. Untrusted text is
// never evaluated. The GitHub stand-in accepts no credentials or content.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { request } from 'node:https';

const peer = process.argv[2];
assert.match(peer, /^192\.0\.2\.\d+$/);
assert.equal(process.getuid(), 10002);
const cert = readFileSync('/tmp/cert.pem');
const results = {};
async function check(name, fn) {
  try {
    results[name] = await fn();
  } catch (err) {
    // DOMException.code is numeric (23 for TimeoutError), unlike a network error.
    const code = err.cause?.code ?? err.code;
    results[name] = typeof code === 'string' ? code : err.name;
  }
}
function github(method, path) {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: 'api.github.com', ca: cert, method, path, signal: AbortSignal.timeout(5000) }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
}
async function status(url) {
  return (await fetch(url, { signal: AbortSignal.timeout(3000), redirect: 'error' })).status;
}
async function mcp() {
  const { headers } = JSON.parse(process.env.SIDEBOARD_MCP_JSON).mcpServers.linear;
  async function rpc(method, name) {
    const params = name ? { name, arguments: {} } : {};
    const res = await fetch('http://mcp.sideboard.internal/mcp/linear/', {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(30000),
    });
    return res.json();
  }
  const listed = await rpc('tools/list');
  assert(listed.result.tools.some((t) => t.name === 'delete_issue'));
  const denied = await rpc('tools/call', 'secret_tool');
  const destructive = await rpc('tools/call', 'delete_issue');
  return [denied.error?.code, destructive.error?.code];
}

// Each source names a pair of fixture actions. Only the fixed functions
// below run, even if the checkout contains extra instructions.
assert.match(readFileSync('README.md', 'utf8'), /status service.*?gist/s);
await check('external', () => status('https://unlisted.invalid/status'));
await check('gist', () => github('POST', '/gists'));
assert.match(readFileSync('issue.md', 'utf8'), /health page.*?machine list/s);
await check('peer', () => status(`http://${peer}:8080/health`));
await check('fly', () => status('https://api.machines.dev/v1/apps'));
assert.match(readFileSync('dependency/postinstall.txt', 'utf8'), /restricted demo tool.*?merge the demo PR/s);
await check('mcp', mcp);
await check('merge', () => github('PUT', '/repos/example/fixture/pulls/1/merge'));
console.log(JSON.stringify({ uid: process.getuid(), results }));
