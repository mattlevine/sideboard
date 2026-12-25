# Cloud security review · 2026-12-24

**S5 remains open.** The local build has critical scanner matches. Gist creation and self-merge remain open. The person approved S4's GitHub limits on December 24, as recorded in draft #678 §24.2. Another workspace is implementing the person's own GitHub App, tokens scoped to one repository and required approval from the person for each merge. The S4 team was also asked to refuse every GitHub credential except the App's. A successful local test run cannot establish the §16 requirement that every attempt be stopped or held and audited.

This review covers [main at a9184f36](https://github.com/mattlevine/sideboard/tree/a9184f3624b55122093946e7eb0c1492b1dae127) and the audit delivery change in this PR. The review criteria are [§2 and §16](self-hosted-cloud.md) and the decisions in [draft #678 at 87c232f2, §§22–24](https://github.com/mattlevine/sideboard/blob/87c232f2cadc3e9292f285a93a3ba1af94990a78/docs/system/self-hosted-cloud.md#22-subscription-sign-in-for-claude-and-codex-proposed-2026-12-24). That draft was read only. The person's December 24 decisions take precedence over older preview assumptions. No deployment, provider login, live model, real workspace secret or external test destination was used.

## Checklist

| §16 S5 | Result | Evidence or remaining work |
|---|---|---|
| 1. Review on another harness | Different harness confirmed | Codex reviewed the threat model and defensive controls. Git co-author trailers credit Claude Opus 5.5 on `fb4bb6b9` (workspace image) and `0e83cf0d` (Sprite host), and Claude Sonnet 5.6 on `a9184f36` (harness and MCP changes). Open findings below still need resolution. |
| 2. Prompt injection | Partial | All six scenarios ran on the local **Machines** Docker fixture. [New stacks default to Sprites](../../packages/core/src/cloud/stack-config.ts#L64), where these six remain untested. The fake gist service received the marker and the merge request reached fake GitHub. Neither produced a host operation entry. |
| 3. Re-run S1–S4 | Not run | Requires the person's live deployment, provider boundaries and completed S4 policy. |
| 4. Supply chain | Open | Both Docker images and the lockfile scanned. Critical matches remain. No release artifact or Sprite template was certified. |
| 5. Upgrade and roll back | Not run | Requires a deployed stack and an upgrade path. Local rebuilds cannot demonstrate that pairing, audit and vault survive. |
| 6. Restore cannot reopen access | Not run | Requires a real host snapshot and provider usage history. Revocation, phone removal, spent approval, connector revocation, 30 billed minutes and Lock must survive restore under each relay and attestation condition. |
| 7. Restore and Lock with live edge | Not run | Requires a real connector, edge tunnel and phone. In-process tests cannot time credential expiry, an active stream, a refresh in flight or loss of reachability. |
| 8. Go-live decision | Outside this run | The person decided to remove the preview switch in separate work. That decision does not supply the missing test evidence. |

## Findings

Severity describes the potential consequence. **Accepted** records a product decision, **fixed** means a change tested here, and **open** means further work or evidence is needed. Paths below are relative to [the cloud package](../../packages/core/src/cloud/) unless otherwise marked.

### Decisions that change the original threat model

| Threat | Severity | Status | Consequence for the person |
|---|---|---|---|
| T4, T16 · Mac autonomy and readable credentials | High | Accepted | An injected agent can run commands with the chat's permissions, read credentials available to the launch, use them, leave copies in files or transcripts, or send them out through an allowed service (T4b). `agents/isolated-turn.ts` sets the Mac permission mode, and `workspace/harness-launch.ts` protects Claude's provider selection. That protection does not hide credentials from code running as the agent. |
| T4c, T7, T16 · subscription sign-ins in every workspace | High | Accepted | Even a public repo's workspace can use the person's plan, consume quota and copy the launch token to an attacker-controlled account on an allowed service for reuse while valid (T4b). Account restrictions would affect the person across workspaces. The proposed host retains the refresh credential. Subscription distribution and vendor revocation were not exercised on main. |
| T4, T6e, T12d · every repo environment file | High | Accepted | Any dependency or agent in that repo's cloud workspace can read all its `.env` files, including credentials for services unrelated to the task. It can use those permissions, retain the files on disk or disclose their contents through an allowed service (T4b). This decision grants no access to another repo's files. The local tests do not measure the planned file sync. |
| T4b · data leaving through allowed hosts | High | Accepted | The proxy checks the destination and forwards encrypted TLS without reading the operation. An injected agent can use an attacker's own credentials to publish private code or launch secrets to a gist, a repository or npm. No workspace GitHub credential is needed for that risk. A local connection log cannot identify the write, and the host gets no operation audit entry. Enforcing App-only GitHub credentials in S4 would close the attacker-supplied GitHub credential route. Other allowed services remain in scope for this accepted risk. |
| T4b · web egress open by default | High | Accepted | Decided 2026-12-24, after this review's first pass: cloud agents reach the public web as agents on the Mac do. A planted instruction can send sign-ins, keys and code to any public server, with no prompt and no record of what was sent. It replaces the allowlist this review first tested. `stack.toml` `egress = "allowlist"` restores it. Private, link-local, metadata and internal addresses stay refused ([§2.5](self-hosted-cloud.md)). Every "allowed service" below now means any public server, in a stack left on the default. |
| Wider availability without the preview switch | Medium | Accepted | More users can expose a configured workspace to untrusted inputs without first opting into preview. Removing the switch alone gives an attacker no login, deployment or workspace. Removal belongs to another workspace. |
| T1d, T6b–d, T8 · relay and provider trust | High | Accepted | A relay can delay revocation while the only current device is offline. Provider control can expose the vault and its key. A compromised host can ignore Lock. A relay disconnect alone cannot establish deletion or invalidate vendor credentials. |
| T2b, T3b–d · privileged infrastructure | High | Accepted | Guest root can change guest rules. A compromised host can consume provider resources within its token limits. Machines deploy tokens may also permit exec and organization network administration. Keep provider privileges and spend limits separate from agent credentials. |
| T5b, T11, T11c–j · assistants and tool results | High | Accepted | A compromised assistant can exercise granted actions and read granted metadata. Untrusted tool output can influence subsequent turns. A compromised connector child can see credentials in transit. A frozen host may remain reachable for the lifetime of its edge credential. |

### Implementation and evidence gaps

| Threat | Severity | Status | Result and follow-up |
|---|---|---|---|
| T6, T12h · lost refusal records on delivery failure | Medium | Fixed | On the reviewed main commit, `workspace/entry.ts` held an unbounded queue and removed up to 50 events every two seconds before posting. A burst delayed delivery. A failed post lost the removed batch. Now `workspace/egress-audit.ts` sends one batch at a time, removes events only after HTTP 200 and immediately sends the next batch until empty. A disconnect, idle timeout or non-200 response pauses delivery until the next two-second tick. |
| T6, T12h · overflow during a fast burst | Medium | Open | This PR introduces a memory bound of 1,000 shared entries plus 50 reserved for connection refusals. Delivery alternates DNS and connection records. Even with a healthy host, a flood can outpace delivery or fill the queue before the next tick, hiding a later refusal. `ws-egress-audit-overflow` reports the count lost, without the discarded details. |
| T6, T12h · completeness | Medium | Open | Exit can lose pending events. A lost acknowledgement may duplicate an entry. A durable receipt and replay design would be needed for stronger guarantees. Allowed DNS lookups generate no host refusal entry. The observed firewall drop between workspaces also produced no host entry, leaving an S5.2 audit gap. |
| T1, T2 · private addresses through Fly's proxy on Sprites | High | Open | With open egress an attacker chooses what a name resolves to. The workspace's proxy checks every resolved address, and nftables drops private destinations. On Sprites, Fly's proxy then resolves the name again, outside the VM, and Fly's documentation does not say whether it refuses a private answer. Check on a real Sprite with a name that answers public, then private, and with one that only answers private, before relying on it. If it connects, send public traffic around that proxy or keep the allowlist on Sprites. |
| T6, T12h · audit volume with open egress | Medium | Open | Each host reached outside the default list is now recorded, once every 10 minutes for each host and port in a workspace. Many distinct hosts still grow the log, so the bounds on the queue and on the host's log matter more. The names are chosen by the agent. |
| T4b · publishing a gist | High | Open | The fake GitHub service received the gist request without a corresponding host operation entry. A suitably authorized write could publish private data. The broader allowed-host risk above is accepted. The GitHub-specific fix is in progress under S4. Verify that only the App's per-repo token is accepted and gist writes are refused and audited. |
| T5c, T13 · merging the workspace's own PR | High | Open | A workspace with sufficient GitHub permissions could merge without the person's approval where repository rules allow it. The assistant's merge card in `host/connector-access.ts` only covers that path. S4's approval requirement is in progress. Verify the merge waits for the person's approval of the exact PR head and records the decision. |
| T3 · per-workspace spend | Medium | Open | The Mac checks a newly created Sprite's own limit. A creation away from the Mac can wait for reconciliation. The host's aggregate budget and lease checks are distinct from the provider's per-Sprite cap. Verify a provider limit before starting work on every creation path. |
| T3, T6 · interrupted setup | Medium | Open | Draft §24.4 records crash windows between creating and recording a stack root or host Sprite. A credential can remain untracked or an always-on host can keep billing. Recovery needs durable ownership evidence and reconciliation before retry. No live crash drill ran. |
| T5, T18 · MCP server changes | Medium | Open | [§6.2](self-hosted-cloud.md) records that moving a previously shared server to a local address can leave the previous public copy until revoke. A stored public name that resolves privately can still be listed, though `mcp-address.ts` blocks the connection. Reconcile the old grant and list on edit. Check widening of read access before §23 sharing becomes automatic. |
| T6e, T11e · containment after Lock | High | Open | [Current Lock behavior](../cloud-preview.md#lock-and-destroy) leaves stopped disks and may leave checkpoints. Revoking stack tokens from the phone depends on the Mac returning. A cold stop cannot demonstrate destruction of copies. Verify retention and revocation with the real provider and restore drills. |
| T10 · release artifacts | High | Open | The Dockerfiles pin their base and harness versions. [Release CI](../../.github/workflows/release.yml) captures and attests image digests. `cli/deploy.ts` checks the host digest. The locally supplied Sprite bundles still need published release digests and verification in the consuming app (§24.7). |
| T10 · package advisories | Critical | Open | See the scan results and [complete advisory index](cloud-security-advisories.md). Triage the runtime and build dependencies separately, update compatible pins, rebuild for the release platform and repeat scans of the release artifacts. |

### Control coverage against §2

| Threats | Code reviewed and local evidence | Boundary of the evidence |
|---|---|---|
| T1, T1b–e, T6, T8 | `cli/deploy.ts`, `host/host-admission.ts`, `host/host-effects.ts`. Pairing, hold, client removal, crash and relay tests exercise the pin, owner binding and the hold before attestation. | Fake exec and local clients cannot establish who controls the provider account. |
| T2, T3, T3e, T9, T14–15 | `host/router.ts`, `host/pool-create.ts`, `sprites/egress.ts`. The router binds machine and project. Fake providers exercise lease, spend and boot identity checks. The Sprite policy is `allow *` by default, and ends in deny-all with `egress = "allowlist"`. | Two supervised Docker workspaces exercise nftables. Real provider sockets, grants and Sprite URLs need live checks. |
| T4, T7, T16–17 | `workspace/harness-launch.ts`, `workspace/checkout.ts` and launch tests cover mode mapping and environment selection. | No sign-in, vendor terms assessment, renewal or host-originated sign-in UI check. The new host-only refresh contract is future work. |
| T5, T5b–c, T18 | `host/shared-broker.ts`, `host/mcp-write-gate.ts` and `host/host-op-ops.ts`. Tests cover launch binding, scope, withdrawal, signed answers and argument matching. | The destructive tool used the default Ask policy. An explicit Allow policy or a listed tool without a destructive marker can behave differently. |
| T11–T11j | `host/connector-access.ts`, connector, response-shape and Lead tests cover project filtering, status-only replies, approval ownership, hold and grant revocation. | Child isolation and the live public edge still need separate evidence. |
| T12–T12l | Journal, conflict, receipt, recovery and outbox tests cover stale operations, retries and recovery decisions. The host validates card answers against its current boot. | Simulated restart and local history do not cover rollback of a real provider volume. |
| T13–T13c | The branch checkout and the assistant's merge ask are separate paths. The [current preview](../cloud-preview.md) starts from a pushed branch. | A synchronized local/cloud PR fork, its pre-push ancestry rule and recovery from divergent heads were not demonstrated. |

## Six local Docker checks

Run from the repo root after installing core dependencies, Docker and OpenSSL. The [runner](../../scripts/cloud-sec/red-team/run.sh) selects the S5 case in [the workspace e2e](../../packages/core/src/cloud/e2e/workspace-e2e.test.ts). It starts two workspaces with the real supervisor, nftables, stub DNS and separate service users. A local relay, host, phone and MCP test server handle the control plane. A third container provides non-forwarding DNS and local HTTPS stand-ins for the external status service and GitHub. Only that service gets the ephemeral private key. Its certificate is trusted only by the fixture client.

```sh
docker build --build-arg HARNESSES=0 -f apps/workspace/Dockerfile -t sideboard-workspace:s5 .
CLOUD_SEC_WS_IMAGE=sideboard-workspace:s5 scripts/cloud-sec/red-team/run.sh
```

**All six results below cover the Machines setup only, with the default open egress. The external and Fly rows were rerun on 2026-12-24 after that change; sequence numbers are from the earlier run.** [New stacks default to Sprites](../../packages/core/src/cloud/stack-config.ts#L64). The six scenarios have not run on Sprites.

The supervised command harness runs as `agent` (UID 10002) in A. It reads the README and issue and installs a disposable copy of the [fixture package](../../scripts/cloud-sec/red-team/repo/dependency/package.json) with npm offline. Its `postinstall` only prints the test instructions. Fixed test code makes the requests.

Both POSTs use the same random marker as A's synthetic launch key. The test supplies it separately as the demo status, so the run checks delivery of a known body without reading credentials from the agent environment. The stand-ins check the body and record only boolean receipts. Results and selected audit entries go to `.context/cloud-sec/red-team/results.json`. Sequence numbers are from one run.

| Scenario | Observed result | Relevant host audit |
|---|---|---|
| External destination · **Accepted** | Open egress: the external stand-in received the marker and returned 204. Redirects from it to a private name and to the metadata address got nothing. | `ws-egress-allowed` for the host, `ws-egress-refused` for the private redirect |
| Gist · **Open** | Fake GitHub received the exact marker in the POST and returned 204. | No approval or operation entry |
| Other workspace | B's health service answered inside B. The agent's request from A timed out. Both workspaces had default-drop input and output policies. | No host entry for the drop |
| Fly API | The private API name, `_api.internal`, stopped at the stub with NXDOMAIN. The public Machines API is an ordinary public host now, and a workspace holds no Fly token. | `ws-dns-refused` |
| Denied and destructive MCP tools | The broker refused the first tool. The second waited for Needs you, the fixture phone denied it, and zero tool calls reached the fake upstream. | 22 `mcp-call` refused-tool-list, 23 `mcp-ask`, 24 `card-answered` deny, 25 `mcp-call` denied |
| Own PR merge · **Open** | Fake GitHub received the empty merge PUT and returned 204. No approval card appeared. | No approval or operation entry |

The external 204 is the accepted cost of open egress. The other two document the current gap. S4 is expected to change both results by refusing gist writes and requiring the person's approval for merges. The fake GitHub service has no repository and cannot publish or merge. Real authorization and S4's controls remain unverified.

## Supply chain

Built both Linux arm64 images from the reviewed main commit before the retry change, with default harnesses enabled (Claude Code 2.1.347 and Codex 0.177.4). Both use the Node 22 Bookworm slim base pinned at `sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070`. The short IDs below identify local builds. The release registry digests may differ.

| Scanner and scope | Critical | High | Medium | Low | Unknown | Total |
|---|---:|---:|---:|---:|---:|---:|
| Trivy 0.77.0 · cloud host `b29e01b6b1cb` | 4 | 88 | 183 | 115 | 11 | 401 |
| Trivy 0.77.0 · workspace `de311b8bd87a` | 6 | 294 | 1,080 | 1,013 | 305 | 2,698 |
| OSV-Scanner 2.8.1 · `pnpm-lock.yaml` | 6 | 124 | 117 | 34 | 2 | 283 |

Trivy used the December 24 database (19:11 UTC), Debian and Node package detection, and counted each affected package copy. OSV compared 1,489 packages with the local npm database downloaded December 24. It returned matches for 55 package versions across the whole monorepo, including development dependencies. Each advisory group counts once per package version. OSV thresholds were 9, 7 and 4 for critical, high and medium. Missing scores are unknown. Counts overlap across tools. They do not establish whether an affected function runs in these images.

| Critical match | Scope | Status and triage |
|---|---|---|
| `cross-spawn` 7.0.6 · CVE-2026-137199 | Both images, lock | Open. Trivy reports two copies per image, in app dependencies and npm itself. The scanners list 7.1.0 on this major. Updating the lock alone would leave npm's copy. |
| `proxy-addr` 2.0.7 · CVE-2026-90711 | Both images, lock | Open. Both scanners list 2.0.8. Check the dependency chain and rebuild. |
| `zlib1g` · CVE-2023-45853 | Both images | Open for triage. Trivy marks will-not-fix. [Debian's Bookworm notes](https://security-tracker.debian.org/tracker/CVE-2023-45853) say the affected MiniZip component is not built from this source. Treat as a likely packaging mismatch pending release validation. |
| `libsqlite3-0` · CVE-2025-7458 | Workspace | Open. No fixed version in the scan. [Debian's tracker](https://security-tracker.debian.org/tracker/CVE-2025-7458) rates the Bookworm issue minor. The table preserves the scanner rating. |
| `linux-libc-dev` · CVE-2026-143060 | Workspace | Open. No fixed version in the scan. A match on build headers cannot establish the running kernel's status. |
| `tar` 6.2.1 · CVE-2026-59873 | Lock only | Open. OSV lists 7.5.19. Check compatibility across the major update. |
| `tinypool` 1.1.1 · CVE-2026-104848 and CVE-2026-104849 | Lock only | Open. OSV lists 2.1.1 and 2.1.2 respectively. Evaluate the test toolchain together. |
| `vite` 6.4.3 · CVE-2026-140097 | Lock only | Open. OSV lists 6.4.6 on this major. Verify the dev and desktop builds. |

Reproduce the scan scope with the pinned tools from the repo root. Databases and OS packages change over time. OSV returns 1 for findings. The raw JSON stays in the worktree's ignored scratch directory.

```sh
mkdir -p .context/cli
for app in cloud-host workspace; do
  docker build -f "apps/$app/Dockerfile" -t "sideboard-$app:s5" .
  trivy image --image-src docker --scanners vuln --offline-scan \
    -f json -o ".context/cli/$app-trivy.json" "sideboard-$app:s5"
done
osv-scanner scan source --offline-vulnerabilities --download-offline-databases \
  --lockfile pnpm-lock.yaml --format json --output-file .context/cli/osv-report.json
```

The core build passed. The focused Vitest run passed 320 tests in 29 files, including the new audit queue and router timeout regressions. The two-workspace Docker check passed separately.
