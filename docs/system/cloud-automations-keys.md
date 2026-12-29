# Cloud automations: keys stay on the cloud host

An automation is a command that runs on a schedule. When it runs in a person's own cloud, the machine it runs on never holds its keys. It holds placeholders; the cloud host puts the real key into each request and lets through only the requests below. This builds on the GitHub placeholder injection in [self-hosted-cloud.md](self-hosted-cloud.md) §2.5.

**Status:** the key path is built and tested in process against fake vendors. Nothing opens a run yet: the machine that runs an automation, the key store and the switch that turns automations on are separate work.

## The path of a request

1. The script calls a vendor with its placeholder as the bearer token.
2. The machine's egress proxy ends TLS for the vendor host with a CA made on that machine, and sends the request over the pinned 8791 connection as `/inject/<host>/…` with the machine token.
3. The host finds the run by the placeholder, judges the request, rebuilds it from the values it checked and sends it on with the real key.

The host sends none of the sandbox's headers, and none of its path or query string as written.

| Code | What |
|---|---|
| `cloud/host/automation-inject.ts` | A run, its placeholders, the cap, forwarding, refusals |
| `cloud/host/automation-rules*.ts` | What each vendor request may be |
| `cloud/workspace/automation-intercept.ts` | The machine's CA and the carrier for the vendor hosts |
| `cloud/automation/types.ts` | Types shared by the Mac, the host and the machine |

## What goes through

| Request | Rule |
|---|---|
| Supabase `POST /v1/projects/{ref}/database/query` | A named project. `read_only: true`. The version's SQL text, exactly. No parameters, no disabled statement timeout |
| Supabase `GET …/config/auth` | A named project. The answer is cut to the approved fields; a failed read passes no body |
| Supabase `GET …/analytics/endpoints/logs` | A named project. The version's `sql`. Both ends of the window, with time zones, no wider than approved |
| Vercel `POST /v2/observability/query` and `POST /metrics/v1` | The approved team. The version's metric, filter, grouping and row limit. The window no wider than approved, except as [below](#time-windows) |
| Vercel lookups the CLI makes first | The team, a project by name or id, a metric's schema. Read only, and cut to the id and name for the team and project |
| Vercel `GET /v2/user` | Answered by the host. No vendor request, so no email or billing details reach the run |
| Anything else | Refused |

- **A version's queries** are what its test run sent. `queries: 'record'` applies every rule above and collects them; a later run is held to the collected list. Matching leaves out the time window and the bucket size, which follows the width of the window. SQL only matches when its text is the same from run to run, so put times in the logs window, not in the SQL.
- **The cap** counts every request the run sends to a vendor host, the CLI's lookups included. One `vercel metrics` command is four or five.
- **Pinning is not a barrier to an edit of the script:** a new version records its own queries. A Vercel team token can also write; what keeps a run from writing is the table above, on the host.

## Time windows

- **Only the width is limited, not the age.** A window may reach as far back as the vendor keeps data. Its end may be at most 5 minutes ahead of the host's clock.
- **`/metrics/v1` may be up to two buckets over,** in width and at its end: the CLI rounds both ends out to whole buckets. A bucket is at most a tenth of the approved window, or 60 seconds if that is more.

## What counts as refused

`close()` returns `refused`; if it is not empty the run does not count, whatever the script printed. It holds:

- every request the host did not send on, including an unknown placeholder, the wrong vendor or machine, over the cap, a path that is not in plain form (`..`, a backslash, a `#`), a key that is missing or cannot be put in a header, and a locked or held host;
- a vendor's 401 or 403, a redirect, a compressed answer, or an answer that repeats the key;
- anything still in flight when the run closed;
- in a test run, any other failed request too, and one the script gave up on before the answer.

Each refusal is also audited (`automation-refused`), without query texts. A request with no run's placeholder counts against the run on that machine; before a run has a machine, against every run that could have sent it.

A request the machine's own proxy turns away (plain HTTP to a vendor, a client that will not accept the certificate) never reaches the host and is not in the list.

## For the code that runs an automation

```ts
provideAutomationKeys(host, { keys });            // once: keys.keyValue(automationId, name)
const run = openAutomationRun(host, { bundle, queries, machineId });
// spawn the command with { ...grant.variables, ...run.env }
const { refused, queries: sent } = run.close();
```

- `run.env` has a placeholder under each of the grant's key names, plus `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE` and `NODE_EXTRA_CA_CERTS`. It goes **over** the grant's variables, so a certificate path written for the Mac does not survive.
- The key names are `SUPABASE_ACCESS_TOKEN` and `VERCEL_TOKEN`. A grant with any other key, or with one of these as a plain variable, does not open: the host has no rules for it.
- `machineId` is optional. Without it the first machine to present a placeholder keeps the run.
- Set `automation: true` in the machine's `WorkspaceBoot`. Its row must have no repository. The egress proxy then carries the two vendor hosts to the host and does not reach GitHub at all.
- The certificate files are written when the egress proxy starts, under `WORKSPACE_PATHS.vendorCaBundle` and `vendorCaExtra`. Start the command after they exist.
- Placeholders stop working at `close()`, or after twice the grant's time limit plus 5 minutes. A time limit counts as 10 minutes at most, so never later than 25 minutes after the run opened.

## The switch

No route answers and no run opens unless the host lists `AUTOMATIONS_FEATURE`: `host.features.automations === true`. No shipped host does. Whoever turns it on must also teach `parseFeatures` in `cloud/channel.ts` the field, and send it only to clients that parse it: the features are covered by the signed handshake, so a client that drops an unknown field rejects the host.

## Placeholders

`sbx_secret_` and 48 hex characters. The Vercel CLI (59.10.0) refuses a token with any non-word character, so base64url does not work.

## Checked, and not

Checked on a Mac, with fake vendors: Python (3.14, strict X.509 checks) and Node accept the machine's CA; `vercel` 59.10.0 with a placeholder `VERCEL_TOKEN` and `NODE_EXTRA_CA_CERTS` runs platform and custom metrics queries through the router, recorded and then pinned.

Not checked, and needing a real token or a Sprite:

- what Vercel answers a **team** token for the team, project and schema lookups, and whether `vercel metrics` needs more than those with one;
- that a scoped Supabase token is accepted on the three calls, and what `read_only: true` allows it to do;
- which project setting a script reads: only the Auth config is allowed;
- that a script's logs call sends both ends of the window, to the `logs` endpoint (`logs.all` now answers 410);
- the CA and the two vendor hosts behind a Sprite's own egress proxy, with Linux's Python and the pinned CLI.
