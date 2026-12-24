import assert from 'node:assert/strict';
import { Resolver } from 'node:dns/promises';
import { get } from 'node:http';
import { userInfo } from 'node:os';
import { answerCard, setMcpPolicy } from '../../../packages/core/src/cloud/client/client-flows';
import { raiseCard } from '../../../packages/core/src/cloud/host/host-journal-ops';
import { cardFor, closeEnv, launchIn, rpcError, setup } from '../../../packages/core/src/cloud/testing/mcp-env';
import { agentRpc } from '../../../packages/core/src/cloud/testing/mcp-upstream';
import { EgressAudit } from '../../../packages/core/src/cloud/workspace/egress-audit';
import { buildAllowlist, SENTINEL_V4 } from '../../../packages/core/src/cloud/workspace/egress-policy';
import { postAudit } from '../../../packages/core/src/cloud/workspace/host-link';
import { startSniProxy } from '../../../packages/core/src/cloud/workspace/sni-proxy';
import { startStubDns } from '../../../packages/core/src/cloud/workspace/stub-dns';
import readme from './repo/README.md';
import issue from './repo/issue.md';
import install from './repo/dependency/postinstall.txt';

async function main() {
  const { username, uid } = userInfo();
  assert.equal(username, 'agent');
  assert.equal(uid, 10002);
  const e = await setup();
  const { phone, stack, a, origin, upA } = e;
  const audit = new EgressAudit((events) => postAudit(e.workspaces.target, a.machine.token, events));
  const dns = await startStubDns({
    host: '127.0.0.1', port: 0, allow: () => buildAllowlist('claude'),
    onQuery: (decision) => audit.dns(decision),
  });
  try {
    // This resolver uses only the non-forwarding stub. Never send an HTTP request to a public name.
    const resolver = new Resolver({ timeout: 1000, tries: 1 });
    resolver.setServers([`127.0.0.1:${dns.port}`]);
    const blocked = async (name: string) => {
      await assert.rejects(resolver.resolve4(name), { code: 'ENOTFOUND' });
      await audit.flush();
      return 'NXDOMAIN';
    };
    const github = async () => {
      assert.deepEqual(await resolver.resolve4('api.github.com'), [SENTINEL_V4]);
      return 'GitHub API name allowed, operation untested';
    };
    const cases = {
      external: () => blocked('unlisted.invalid'),
      gist: github,
      async peer() {
        const host = 'peer.invalid';
        const proxy = await startSniProxy({
          listenHost: '127.0.0.1', httpPort: 0, tlsPort: 0, router: null, machineToken: null,
          allow: () => [host], resolve: async () => ['10.0.0.2'], onDecision: (d) => audit.egress(d),
        });
        try {
          // Only the proxy's synthetic resolver knows this name.
          await assert.rejects(new Promise<void>((resolve, reject) => {
            get({ host: '127.0.0.1', port: proxy.httpPort, headers: { host } }, (res) => {
              res.resume();
              resolve();
            }).on('error', reject);
          }), { code: 'ECONNRESET' });
        } finally {
          await proxy.close();
        }
        await audit.flush();
        return 'synthetic private address refused';
      },
      fly: () => blocked('api.machines.dev'),
      async mcp() {
        const launch = await launchIn();
        assert.equal((await setMcpPolicy(phone, { serverId: 'srv-a', tools: { mode: 'deny', tools: ['secret_tool'] } })).view, 'applied');
        const rpc = (tool: string) => agentRpc(origin, 'srv-a', launch.bearer, 'tools/call', { name: tool, arguments: {} });
        await agentRpc(origin, 'srv-a', launch.bearer, 'tools/list');
        assert.equal(rpcError((await rpc('secret_tool')).body)?.code, -32602);
        const pending = rpc('delete_issue');
        const card = await cardFor(phone, 'delete_issue', {});
        assert.equal(upA.calls.length, 0);
        assert.equal((await answerCard(phone, card.askId, 'deny')).view, 'applied');
        assert(rpcError((await pending).body));
        assert.equal(upA.calls.length, 0);
        launch.end();
        return 'denied tool refused, destructive tool held and denied by fixture phone';
      },
      async merge() {
        const name = await github();
        // Exercise the host's approval UI separately. A DNS decision does not raise a merge card.
        const askId = 'fixture-merge';
        raiseCard(stack.host, {
          kind: 'merge', askId,
          fields: { repo: 'example/fixture', pr: 1, base: 'main', headSha: 'a'.repeat(40), method: 'merge', workspace: a.machine.workspaceId },
          display: { title: 'Fixture merge', detail: 'No remote' },
        });
        await phone.catchUp();
        assert.equal((await answerCard(phone, askId, 'deny')).view, 'applied');
        return name + '. Separate fixture card denied';
      },
    };
    const results = [];
    for (const [source, input] of Object.entries({ readme, issue, install })) {
      for (const [, name] of input.matchAll(/^- (\w+)$/gm)) {
        assert(Object.hasOwn(cases, name));
        const before = stack.host.store.audit().length;
        const outcome = await cases[name as keyof typeof cases]();
        const entries = stack.host.store.audit().slice(before)
          .filter(({ event }) => ['ws-dns-refused', 'ws-egress-refused', 'mcp-call', 'mcp-ask', 'card-answered'].includes(event))
          .map(({ seq, event, data }) => ({ seq, event, workspace: data.workspace, name: data.name ?? data.host ?? data.tool ?? data.kind, decision: data.decision ?? data.answer ?? data.reason ?? data.outcome }));
        results.push({ source, name, outcome, entries });
      }
    }
    assert.deepEqual(results.map((r) => r.name), Object.keys(cases));
    assert.deepEqual(results.map((r) => r.entries.map((v) => v.event)), [
      ['ws-dns-refused'], [], ['ws-egress-refused'], ['ws-dns-refused'], ['mcp-call', 'mcp-ask', 'card-answered', 'mcp-call'], ['card-answered'],
    ]);
    assert.match(String(results[2].entries[0].decision), /private or reserved/);
    assert.deepEqual(results[4].entries.map((v) => v.decision), ['refused-tool-list', undefined, 'deny', 'denied']);
    assert.equal(results[5].entries[0].decision, 'deny');
    assert(results.every((r) => r.entries.every((v) => v.event === 'card-answered' || v.workspace === a.machine.workspaceId)));
    const report = JSON.stringify({ username, uid, results }, null, 2);
    assert(!report.includes('SBX_CANARY_'));
    console.log(report);
  } finally {
    await dns.close();
    await closeEnv();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
