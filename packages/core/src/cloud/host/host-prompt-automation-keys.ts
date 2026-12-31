/**
 * A prompt run's Vercel and Supabase tokens stay on the cloud host
 * (docs/system/cloud-automations-prompts.md). A launch in the automation's
 * workspace gets a placeholder under each variable; the machine's egress proxy
 * carries each request for a name of the two vendors' APIs here as
 * `/inject/<host><path>`; the host judges it against the approval
 * (host-prompt-automation-rules.ts), counts it, and sends on what it rebuilt
 * with the real token. A connected account's own route (connection-inject.ts)
 * never serves a run, and whatever is not known to be allowed is refused.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { TokenBuckets } from '../../mcp/http/rate-limit.js';
import { CLOUD_KEY_FOR } from '../automation/grant.js';
import { promptSpecHash } from '../automation/prompt-spec.js';
import type { PromptAutomationSpec } from '../automation/prompt-types.js';
import { connectionsOf, type RunConnection } from '../automation/run-uses.js';
import { promptAutomationsListed } from '../automation/sandbox.js';
import { readBody, Refused } from '../github/http.js';
import { RESPONSE_CHAT_PREFIX } from '../workspace/prompt-run-wire.js';
import { hostName, ROUTES, type LaunchEnvRequest } from '../workspace/wire.js';
import { MAX_REQUEST_BODY, parseJson, passOn, reply, send, SENDABLE_KEY, VENDOR_UPSTREAM } from './automation-inject.js';
import { VENDORS } from './automation-rules.js';
import type { CloudHost } from './cloud-host.js';
import { OLD_IMAGE } from './connection-inject.js';
import { judgeRunRequest } from './host-prompt-automation-rules.js';
import { promptStore } from './host-prompt-automation-store.js';
import { queryKey, trialIn } from './host-prompt-automation-trial.js';
import { isRunOf } from './host-prompt-automation-workspace.js';
import { hostListsOf } from './host-options.js';
import type { WorkspaceRow } from './machine-registry.js';
import type { MachineRecord, RouterHost } from './router.js';

/** Calls one machine may make: a burst, then this many a minute, refused ones included. */
const CALL_BURST = 300;
const CALLS_PER_MINUTE = 120;

const serviceOf = (hostname: string): RunConnection | null => (Object.keys(VENDORS) as RunConnection[]).find((v) => VENDORS[v].host === hostname) ?? null;

class RunKeys {
  private readonly budget = new TokenBuckets(CALLS_PER_MINUTE, CALL_BURST);
  /** Requests each run has made. A restart forgets them, and ends every launch with them. */
  private readonly counts = new Map<string, number>();
  /** Which of those each launch counts under, fixed when it was given its stand-ins. */
  private readonly counters = new Map<string, string>();
  private readonly live = new Map<AbortController, string>();

  constructor(private readonly host: CloudHost) {
    host.router.bearers.onEnd((ended) => {
      const gone = new Set(ended.map((b) => b.launchId));
      for (const launchId of gone) this.counters.delete(launchId);
      for (const [abort, launchId] of this.live) if (gone.has(launchId)) abort.abort();
    });
  }

  /** The approval this workspace's run goes under, or null: paused, changed, or not this workspace's. */
  private current(row: WorkspaceRow): PromptAutomationSpec | null {
    const store = promptStore(this.host);
    const id = row.promptAutomation?.id;
    const spec = id ? store.runnable(id, Boolean(trialIn(this.host, row.workspaceId))) : null;
    if (!spec || !isRunOf(row, spec)) return null;
    const note = store.runNote(spec.id);
    if (note?.sentAs !== undefined && note.sentAs !== promptSpecHash(spec)) return null;
    return spec;
  }

  /**
   * What a launch's requests are counted under: the firing it starts under, or
   * itself where there is none (the person writing in the run's chat). Asked
   * once: the host drops a firing's record while its launch may still go on.
   */
  private counterOf(row: WorkspaceRow, spec: PromptAutomationSpec, launchId: string, chatId: string): string {
    const note = promptStore(this.host).runNote(spec.id);
    // The answer to a run's post has an allowance of its own, so the run cannot leave it none.
    const post = chatId.startsWith(RESPONSE_CHAT_PREFIX) ? ' post' : '';
    return `${spec.id} ${note?.workspaceId === row.workspaceId ? `${note.run}${post}` : launchId}`;
  }

  /** A run's launch gets placeholders for the tokens its approval names, and no token of any other kind. */
  addTo(release: RouterHost['releaseLaunchEnv']): RouterHost['releaseLaunchEnv'] {
    return async (machine, req: LaunchEnvRequest, launchId) => {
      const before = this.host.machines.byMachine(machine.machineId);
      if (before?.promptAutomation?.sealed && req.sealing !== true) {
        this.host.audit('launch-withheld', { machine: machine.machineId, workspace: machine.workspaceId, reason: OLD_IMAGE });
        return { refused: OLD_IMAGE };
      }
      const out = await release(machine, req, launchId);
      const row = this.host.machines.byMachine(machine.machineId);
      if ('refused' in out || !row?.promptAutomation) return out;
      for (const name of Object.values(CLOUD_KEY_FOR)) delete out.env[name];
      out.released = out.released.filter((name) => !(Object.values(CLOUD_KEY_FOR) as string[]).includes(name));
      // The repository's setup is not the approved run, and nor is a clone.
      const spec = req.clone || req.harness === 'setup' ? null : this.current(row);
      if (!spec) return out;
      this.counters.set(launchId, this.counterOf(row, spec, launchId, req.chatId ?? ''));
      const names: string[] = [];
      for (const service of connectionsOf(spec.uses)) {
        const name = CLOUD_KEY_FOR[service];
        const value = promptStore(this.host).keyValue(spec.id, name, Boolean(trialIn(this.host, row.workspaceId))) ? this.host.router.bearers.issueConnection(launchId, service) : null;
        if (!value) continue;
        out.env[name] = value;
        out.released.push(name);
        names.push(name);
      }
      if (names.length === 0) return out;
      this.host.audit('run-key-placeholders', { machine: machine.machineId, workspace: machine.workspaceId, automation: spec.id, launch: launchId, names });
      return { ...out, connections: names };
    };
  }

  async handle(req: IncomingMessage, res: ServerResponse, input: { machine: MachineRecord; path: string }): Promise<void> {
    const { machineId, workspaceId } = input.machine;
    const slash = input.path.indexOf('/');
    const hostname = hostName(slash < 0 ? input.path : input.path.slice(0, slash));
    const path = slash < 0 ? '/' : input.path.slice(slash);
    const method = req.method ?? 'GET';
    const what = `${method} ${hostname}${path}`.slice(0, 200);
    let automation: string | null = null;
    const deny = (status: number, reason: string) => {
      req.resume();
      this.host.router.refusals.record(machineId, 'run-key-refused', { machine: machineId, workspace: workspaceId, automation, status, path: what, reason: reason.slice(0, 300) }, { target: what });
      reply(res, status, reason);
    };
    const abort = new AbortController();
    abort.signal.addEventListener('abort', () => res.destroy(), { once: true });
    try {
      if (this.host.locked) return deny(403, 'the cloud is locked');
      const admitted = this.host.admission('workspace-launch');
      if (!admitted.allow) return deny(503, admitted.reason);
      const wait = this.budget.take(machineId, this.host.now());
      if (wait > 0) {
        res.setHeader('retry-after', String(wait));
        return deny(429, 'too many calls; try again shortly');
      }
      const row = this.host.machines.byMachine(machineId);
      if (!row?.promptAutomation || row.workspaceId !== workspaceId || row.state === 'archived' || row.state === 'quarantined') return deny(403, 'this workspace runs no automation');
      automation = row.promptAutomation.id;
      const service = serviceOf(hostname);
      if (!service) return deny(403, `a run reaches Vercel and Supabase only at ${Object.values(VENDORS).map((v) => v.host).join(' and ')}`);

      const credential = /^(?:Bearer|token)\s+(\S+)$/i.exec(req.headers.authorization?.trim() ?? '')?.[1] ?? '';
      const binding = () => {
        const found = this.host.router.bearers.resolveConnection(credential, machineId);
        return found?.service === service ? found.binding : null;
      };
      const launch = binding();
      if (!launch) return deny(401, 'that is not a token this run was given');
      const spec = this.current(row);
      const counter = this.counters.get(launch.launchId);
      if (!spec || !counter) return deny(403, 'this automation is paused, changed or not ready, so its tokens are not used');
      const limits = spec.uses.limits;
      if (!limits?.[service]) return deny(403, `this automation was not approved to use ${VENDORS[service].keyName}`);
      // Counted before anything is awaited, so requests sent together cannot pass the cap together.
      const used = (this.counts.get(counter) ?? 0) + 1;
      this.counts.set(counter, used);
      if (used > limits.maxRequestsPerRun) return deny(403, `over the ${limits.maxRequestsPerRun} requests approved for one run`);

      this.live.set(abort, launch.launchId);
      res.on('close', () => {
        if (!res.writableFinished) abort.abort();
      });
      const url = new URL(req.url ?? '/', 'https://router.invalid');
      // `..`, a backslash, a `#`: the path judged must be the path that was sent.
      if (req.url?.includes('#') || url.pathname !== `${ROUTES.inject}${input.path}`) return deny(404, 'the path is not in its plain form');
      if (req.headers['content-encoding']) return deny(415, 'a compressed request cannot be checked');
      const body = await readBody(req, MAX_REQUEST_BODY);
      const verdict = judgeRunRequest(service, { method, path, query: url.searchParams, body }, { uses: spec.uses, now: this.host.now() });
      if (!verdict.ok) return deny(403, verdict.reason);
      if ('answer' in verdict) return reply(res, 200, verdict.answer);

      // Read at the moment of use: a pause, a new approval or a removed token stops it here.
      const now = this.current(row);
      if (!now || promptSpecHash(now) !== promptSpecHash(spec)) return deny(403, 'this automation is paused, changed or not ready, so its tokens are not used');
      const keyName = CLOUD_KEY_FOR[service];
      const trial = trialIn(this.host, row.workspaceId);
      const key = promptStore(this.host).keyValue(spec.id, keyName, Boolean(trial));
      if (!key) return deny(403, `no ${keyName} is stored for this automation`);
      if (!SENDABLE_KEY.test(key)) return deny(403, `the stored ${keyName} holds a space, a line break or another character that cannot be sent`);
      if (!binding() || this.host.locked || abort.signal.aborted) return deny(401, 'the run ended');

      const asked = verdict.query?.kind === 'sql' ? queryKey(verdict.query) : null;
      if (asked) trial?.attempted.add(asked);
      const upstream = (this.host.opts.connections?.upstream ?? VENDOR_UPSTREAM)[service];
      const answer = await send(`${upstream}${verdict.send.path}${verdict.send.query}`, verdict.send, key, abort.signal);
      if (!binding() || this.host.locked) return void res.destroy();
      const { status } = answer;
      // Who, where and how it ended. Never a query, a body or a token.
      this.host.audit('run-key-call', { machine: machineId, workspace: workspaceId, automation, vendor: service, call: what, status });
      if (status >= 300 && status < 400) return deny(502, 'the vendor answered with a redirect, which is not followed');
      if (answer.encoded) return deny(502, 'the vendor compressed its answer, which cannot be checked');
      if (answer.body.includes(key)) return deny(502, 'the vendor’s answer repeated the token');
      if (asked && status < 300) trial?.answered.add(asked);
      if (!verdict.cut) return passOn(res, answer);
      if (status >= 400) return reply(res, status, `the vendor answered ${status}`);
      const kept = verdict.cut(parseJson(answer.body));
      if (kept === null || kept === undefined) return deny(502, 'the vendor’s answer was not in the expected form');
      return reply(res, status, kept);
    } catch (err) {
      req.resume();
      if (abort.signal.aborted) return void res.destroy();
      if (err instanceof Refused) return deny(err.status, err.message);
      deny(502, `the request failed: ${(err as Error).message}`.slice(0, 200));
    } finally {
      this.live.delete(abort);
    }
  }
}

/**
 * Mount the route on a host that runs prompt automations, and give their
 * launches their placeholders. Any other host releases as before.
 */
export function serveRunKeys(host: CloudHost, release: RouterHost['releaseLaunchEnv']): RouterHost['releaseLaunchEnv'] {
  if (!promptAutomationsListed(hostListsOf(host.opts))) return release;
  const keys = new RunKeys(host);
  host.router.mount('run', (req, res, ctx) => void keys.handle(req, res, ctx));
  return keys.addTo(release);
}
