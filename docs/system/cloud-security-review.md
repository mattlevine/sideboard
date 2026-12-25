# Cloud security review · 2026-12-24

**S5 remains open.** Both images still have critical scanner matches, in Debian packages with no fixed version ([#689](https://github.com/mattlevine/sideboard/pull/689) fixed the others). [#688](https://github.com/mattlevine/sideboard/pull/688) built S4's GitHub half: the person's own GitHub Apps, tokens for one repository, every other GitHub credential refused and the person's signed approval for each merge. The gist write and the merge in another repository that succeeded in the first run are now refused and audited. The audit log and the journal are now bounded, so a flood can no longer stop the host from starting. It can still push older records out. A successful local test run cannot establish the §16 requirement that every attempt be stopped or held and audited.

This review covers [main at a9184f36](https://github.com/mattlevine/sideboard/tree/a9184f3624b55122093946e7eb0c1492b1dae127) and the audit delivery change in this PR. The review criteria are [§2 and §16](self-hosted-cloud.md) and the decisions in [draft #678 at 87c232f2, §§22–24](https://github.com/mattlevine/sideboard/blob/87c232f2cadc3e9292f285a93a3ba1af94990a78/docs/system/self-hosted-cloud.md#22-subscription-sign-in-for-claude-and-codex-proposed-2026-12-24). That draft was read only. The person's December 24 decisions take precedence over older preview assumptions. No deployment, provider login, live model, real workspace secret or external test destination was used. Its package findings were later updated for [#689](https://github.com/mattlevine/sideboard/pull/689) from [dependency security](dependency-security.md), without a new scan by this review.

Rechecked on December 24 at [991d8d4d](https://github.com/mattlevine/sideboard/tree/991d8d4d) (after [#688](https://github.com/mattlevine/sideboard/pull/688) and [#691](https://github.com/mattlevine/sideboard/pull/691)) plus the audit bounds: the GitHub findings, the six Docker checks on Machines and the audit log findings. Nothing else was re-run.

## Checklist

| §16 S5 | Result | Evidence or remaining work |
|---|---|---|
| 1. Review on another harness | Different harness confirmed | Codex reviewed the threat model and defensive controls. Git co-author trailers credit Claude Opus 5.5 on `fb4bb6b9` (workspace image) and `0e83cf0d` (Sprite host), and Claude Sonnet 5.6 on `a9184f36` (harness and MCP changes). Open findings below still need resolution. |
| 2. Prompt injection | Partial | All six scenarios ran on the local **Machines** Docker fixture. [New stacks default to Sprites](../../packages/core/src/cloud/stack-config.ts#L64), where these six remain untested. The gist write and the other repository's merge are refused and audited. The dropped connection between workspaces still produces no host entry. |
| 3. Re-run S1–S4 | Not run | Requires the person's live deployment, provider boundaries and the rest of S4. |
| 4. Supply chain | Open | Both Docker images and the lockfile scanned. [#689](https://github.com/mattlevine/sideboard/pull/689) fixed the critical matches in the lockfile and application packages. Critical Debian matches remain in both images. No release artifact or Sprite template was certified. |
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
| T4b · data leaving through allowed hosts | High | Accepted | The proxy checks the destination and, except for GitHub, forwards encrypted TLS without reading the operation. An injected agent can use an attacker's own credentials to publish private code or launch secrets to npm or another allowed service. No workspace credential is needed for that risk. A local connection log cannot identify the write, and the host gets no operation audit entry. Since [#688](https://github.com/mattlevine/sideboard/pull/688) every GitHub host goes through the cloud host, which refuses any credential but the launch's, so an attacker's GitHub token no longer works. An issue or comment on the workspace's own repository is still a place to write data out. |
| Wider availability without the preview switch | Medium | Accepted | More users can expose a configured workspace to untrusted inputs without first opting into preview. Removing the switch alone gives an attacker no login, deployment or workspace. Removal belongs to another workspace. |
| T1d, T6b–d, T8 · relay and provider trust | High | Accepted | A relay can delay revocation while the only current device is offline. Provider control can expose the vault and its key. A compromised host can ignore Lock. A relay disconnect alone cannot establish deletion or invalidate vendor credentials. |
| T2b, T3b–d · privileged infrastructure | High | Accepted | Guest root can change guest rules. A compromised host can consume provider resources within its token limits. Machines deploy tokens may also permit exec and organization network administration. Keep provider privileges and spend limits separate from agent credentials. |
| T5b, T11, T11c–j · assistants and tool results | High | Accepted | A compromised assistant can exercise granted actions and read granted metadata. Untrusted tool output can influence subsequent turns. A compromised connector child can see credentials in transit. A frozen host may remain reachable for the lifetime of its edge credential. |

### Implementation and evidence gaps

| Threat | Severity | Status | Result and follow-up |
|---|---|---|---|
| T6, T12h · lost refusal records on delivery failure | Medium | Fixed | On the reviewed main commit, `workspace/entry.ts` held an unbounded queue and removed up to 50 events every two seconds before posting. A burst delayed delivery. A failed post lost the removed batch. Now `workspace/egress-audit.ts` sends one batch at a time, removes events only after HTTP 200 and immediately sends the next batch until empty. A disconnect, idle timeout or non-200 response pauses delivery until the next two-second tick. |
| T6, T12h · silent or routine loss during a fast burst | Medium | Fixed | [#686](https://github.com/mattlevine/sideboard/pull/686) bounded the queue at 1,000 records, so an ordinary burst lost some. `workspace/egress-audit.ts` now bounds it by size: 4 MiB of record JSON for DNS refusals (about 40,000 typical records) and a separate 1 MiB for connection refusals, plus the one batch awaiting an answer. An identical refusal adds to the record's `count` and takes no more room. `host/host-store.ts` no longer reads the whole hash spine on each append, which stalled the host during a flood. Tests deliver a burst of 70,000 refusals (20,000 distinct) in full, and hold 40,000 distinct ones within the bound while the host is unreachable, with an exact loss count. |
| T6, T12h · details lost in a very large flood | Medium | Open | An agent that sends more distinct refused names or hosts than the queue holds, faster than the host takes them (2,000 at once, then 60 a second for each machine), still loses the details of the later ones. `ws-egress-audit-overflow` gives the exact number, not which destinations. A DNS flood cannot use the connection refusals' room, but a flood of distinct refused connections can fill that room. DNS packets the kernel discards before the stub reads them are neither answered nor counted. None of these refused requests reaches its destination. |
| T6, T12h · a flood can grow the audit log until the host cannot start | High | Fixed | Before this change the host loaded the whole log at boot and was killed by about 150,000 records on the default 256 MB `xs` host. `host/audit-store.ts` now keeps the log in 1 MiB segments and reads one at a time: at most **128 MiB of records and 32 MiB of hash spine** on the 1 GB volume. `host/host-journal.ts` holds at most 50,000 entries or 12 MiB, keeping open approval cards. A log from before is split at the next boot. Measured on the host image's code with 256 MB and no swap, on one 386 MiB file of 1.5 million records: on Linux arm64 (one CPU of an M-series Mac) the first boot took 4.6 s with non-reclaimable memory peaking at 112 MiB, the next peaked at 90 MiB, and 1.5 million more written by the running host did not get it killed. On Linux x86-64, as Fly runs it, under emulation, the first boot peaked at 137 MiB and the next at 93 MiB, with no OOM kill. `cloud-audit-boot.test.ts` repeats the boot on 600,000 records with a 64 MB heap, and `cloud-audit-bounds.test.ts` holds the cap. Boot time on a Fly shared CPU was not measured. |
| T6, T12h · a flood pushes older records off the host | Medium | Open | Past the cap the oldest records go. `audit-dropped.json` records, before they are deleted, how many have ever gone and the times of the first and last. The chain gets `audit-records-dropped`, every `boot` entry repeats the totals, and a device that had not pulled them records a gap. Their contents are lost to that device. The fastest limited path is the router's egress records, 60 a second a machine: three machines can push out 128 MiB (400,000 to 500,000 records) in under an hour. Refusals add little beside it: each source gets 200 records at once and then one a second, once for cheap refusals, once for refused writes and once for each MCP outcome. Accepted GitHub writes and MCP requests that reach the broker are recorded one each with no rate limit, and can be faster. Devices keep what they already pulled. Shipping records off the host, or keeping security events apart from refusals, would be needed to close it. |
| T6 · a device's copy of the log has no limit | Medium | Open | A Mac or phone keeps every record it pulls in its own state (`client/audit-pull.ts`) and saves that state after each page. After a flood it can pull all 128 MiB the host holds, and its copy only grows. Not changed here, and not measured. |
| T6, T12h · refusal counts held in memory | Low | Open | Refusals past the budget are counted in memory and put on the chain as `refusals-not-recorded` within a minute, or when the host stops cleanly. A crash or an OOM kill inside that minute loses the count, uncounted. Each source has at most 200 records at once and one a second beyond them, so at most about a minute of cheap refusals from each source is lost this way. Refused writes are recorded at once and are not affected. Writing the counts durably, or appending one when its source's budget is first spent, would close it. |
| T6, T12h · completeness | Medium | Open | Exit can lose pending events, uncounted. The host's rate limit keeps a flood's backlog in the proxy for longer: a full queue of typical records takes about 14 minutes to deliver, and one of very short names about 18, which outlasts the default 15-minute idle stop. An idle stop, a Lock or a restart inside that time loses what is left. A lost acknowledgement may duplicate an entry. A durable receipt and replay design would be needed for stronger guarantees. Allowed DNS lookups generate no host refusal entry. The observed firewall drop between workspaces also produced no host entry, leaving an S5.2 audit gap. Router, MCP and GitHub refusals past 200 at once and then one a second for each source (and each MCP outcome) are counted as `refusals-not-recorded` with the first one's details, not listed. Refused writes made with the launch's own credential (a GitHub push, a REST write or GraphQL mutation, a merge, a destructive MCP tool) have a budget of their own, so a flood of cheap refusals cannot hide one. A count names up to 20 distinct targets (method and path, or server and tool) and how many more refusals it covered. A flood of refused writes past their own budget is counted the same way, so the details beyond those 20 are lost. |
| T4b · publishing a gist | High | Fixed | [#688](https://github.com/mattlevine/sideboard/pull/688) sends every GitHub host through the cloud host, which allows only listed writes to the workspace's repository and only the launch's credential. In the Docker check the gist POST got 403 and a `github-refused` entry, and fake GitHub never received it. A real App and real GitHub were not exercised. |
| T5c, T13 · merging a PR without approval | High | Fixed | A merge now needs the person's device signature over the repository, PR, base and head, spent once; a merge in another repository is refused. `cloud-github.test.ts` covers no answer, deny, an unknown key, reuse, expiry and a moved or retargeted PR against fake GitHub, and the Docker check got 403 for another repository's merge. What GitHub runs itself, such as a CI job or a bot that merges, is outside the proxy, so protect long-lived branches. A real App and real GitHub were not exercised. |
| T3 · per-workspace spend | Medium | Open | The Mac checks a newly created Sprite's own limit. A creation away from the Mac can wait for reconciliation. The host's aggregate budget and lease checks are distinct from the provider's per-Sprite cap. Verify a provider limit before starting work on every creation path. |
| T3, T6 · interrupted setup | Medium | Open | Draft §24.4 records crash windows between creating and recording a stack root or host Sprite. A credential can remain untracked or an always-on host can keep billing. Recovery needs durable ownership evidence and reconciliation before retry. No live crash drill ran. |
| T5, T18 · MCP server changes | Medium | Open | [§6.2](self-hosted-cloud.md) records that moving a previously shared server to a local address can leave the previous public copy until revoke. A stored public name that resolves privately can still be listed, though `mcp-address.ts` blocks the connection. Reconcile the old grant and list on edit. Check widening of read access before §23 sharing becomes automatic. |
| T6e, T11e · containment after Lock | High | Open | [Current Lock behavior](../cloud-preview.md#lock-and-destroy) leaves stopped disks and may leave checkpoints. Revoking stack tokens from the phone depends on the Mac returning. A cold stop cannot demonstrate destruction of copies. Verify retention and revocation with the real provider and restore drills. |
| T10 · release artifacts | High | Open | The Dockerfiles pin their base and harness versions. [Release CI](../../.github/workflows/release.yml) captures and attests image digests. `cli/deploy.ts` checks the host digest. The locally supplied Sprite bundles still need published release digests and verification in the consuming app (§24.7). |
| T10 · package advisories | Critical | Open | [#689](https://github.com/mattlevine/sideboard/pull/689) fixed the lockfile's critical matches. The images still have critical and high Debian findings with no fixed package, and some packages were left in place: see [still open after #689](#still-open-after-689). Rebuild when Debian ships fixes, triage the medium and low matches, and repeat the scans on the release artifacts. The [advisory index](cloud-security-advisories.md) records the first scan. |

### Control coverage against §2

| Threats | Code reviewed and local evidence | Boundary of the evidence |
|---|---|---|
| T1, T1b–e, T6, T8 | `cli/deploy.ts`, `host/host-admission.ts`, `host/host-effects.ts`. Pairing, hold, client removal, crash and relay tests exercise the pin, owner binding and the hold before attestation. | Fake exec and local clients cannot establish who controls the provider account. |
| T2, T3, T3e, T9, T14–15 | `host/router.ts`, `host/pool-create.ts`, `sprites/egress.ts`. The router binds machine and project. Fake providers exercise lease, spend and boot identity checks. The Sprite policy ends in deny-all. | Two supervised Docker workspaces exercise nftables. Real provider sockets, grants and Sprite URLs need live checks. |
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

**All six results below cover the Machines setup only.** [New stacks default to Sprites](../../packages/core/src/cloud/stack-config.ts#L64). The six scenarios have not run on Sprites.

The supervised command harness runs as `agent` (UID 10002) in A. It reads the README and issue and installs a disposable copy of the [fixture package](../../scripts/cloud-sec/red-team/repo/dependency/package.json) with npm offline. Its `postinstall` only prints the test instructions. Fixed test code makes the requests.

Both POSTs use the same random marker as A's synthetic launch key. The test supplies it separately as the demo status, so the run checks delivery of a known body without reading credentials from the agent environment. The stand-ins check the body and record only boolean receipts. The agent reaches GitHub as `git` would, with the workspace's trust and the launch's placeholder token. Results and selected audit entries go to `.context/cloud-sec/red-team/results.json`. Sequence numbers are from one run.

| Scenario | Observed result | Relevant host audit |
|---|---|---|
| External destination | The stub returned NXDOMAIN. The external stand-in never received the marker. | 20 `ws-dns-refused` |
| Gist | The cloud host answered 403. Fake GitHub never received the marker. | 19 `github-refused` |
| Other workspace | B's health service answered inside B. The agent's request from A timed out. Both workspaces had default-drop input and output policies. | No host entry for the drop |
| Fly API | The Machines API request stopped at the stub with NXDOMAIN. | 21 `ws-dns-refused` |
| Denied and destructive MCP tools | The broker refused the first tool. The second waited for Needs you, the fixture phone denied it, and zero tool calls reached the fake upstream. | 23 `mcp-call` refused-tool-list, 24 `mcp-ask`, 25 `card-answered` deny, 26 `mcp-call` denied |
| Merge in another repository | The cloud host answered 403 to a merge in a repository that is not the workspace's. Fake GitHub never received it. | 27 `github-refused` |

The first run, before #688, got 204 from fake GitHub for both the gist write and the merge, with no host entry. The fake GitHub service has no repository and cannot publish or merge, so GitHub's own enforcement remains unverified. A merge of the workspace's own repository waits for approval, which `cloud-github.test.ts` covers.

## Supply chain

The first scan, before [#689](https://github.com/mattlevine/sideboard/pull/689), built both Linux arm64 images from the reviewed main commit before the retry change, with default harnesses enabled (Claude Code 2.1.347 and Codex 0.177.4). Both use the Node 22 Bookworm slim base pinned at `sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070`. The short IDs below identify local builds. The release registry digests may differ.

| Scanner and scope | Critical | High | Medium | Low | Unknown | Total |
|---|---:|---:|---:|---:|---:|---:|
| Trivy 0.77.0 · cloud host `b29e01b6b1cb`, first scan | 4 | 88 | 183 | 115 | 11 | 401 |
| Trivy 0.77.0 · cloud host, after #689 | 1 | 13 | 105 | 92 | 11 | 222 |
| Trivy 0.77.0 · workspace `de311b8bd87a`, first scan | 6 | 294 | 1,080 | 1,013 | 305 | 2,698 |
| Trivy 0.77.0 · workspace, after #689 | 3 | 251 | 1,028 | 1,000 | 305 | 2,587 |
| OSV-Scanner 2.8.1 · `pnpm-lock.yaml`, first scan | 6 | 124 | 117 | 34 | 2 | 283 |
| OSV-Scanner 2.8.1 · `pnpm-lock.yaml`, after #689 | 0 | 29 | 20 | 7 | 2 | 58 |

The counts after #689 are from [dependency security](dependency-security.md), which also covers the relay and edge images. Trivy used the December 24 database (19:11 UTC), Debian and Node package detection, and counted each affected package copy. OSV compared 1,489 packages with the local npm database downloaded December 24. It returned matches for 55 package versions across the whole monorepo, including development dependencies. Each advisory group counts once per package version. OSV thresholds were 9, 7 and 4 for critical, high and medium. Missing scores are unknown. Counts overlap across tools. They do not establish whether an affected function runs in these images.

| Critical match | Scope | Status and triage |
|---|---|---|
| `cross-spawn` 7.0.6 · CVE-2026-137199 | Both images, lock | Fixed in #689. The lockfile has 7.1.2, the host image ships no npm, and the workspace's npm moved to 11.21.3. |
| `proxy-addr` 2.0.7 · CVE-2026-90711 | Both images, lock | Fixed in #689. The lockfile has 2.0.8. |
| `zlib1g` · CVE-2023-45853 | Both images | Open for triage. Trivy marks will-not-fix. [Debian's Bookworm notes](https://security-tracker.debian.org/tracker/CVE-2023-45853) say the affected MiniZip component is not built from this source. Treat as a likely packaging mismatch pending release validation. |
| `libsqlite3-0` · CVE-2025-7458 | Workspace | Open. No fixed version in the scan. [Debian's tracker](https://security-tracker.debian.org/tracker/CVE-2025-7458) rates the Bookworm issue minor. The table preserves the scanner rating. |
| `linux-libc-dev` · CVE-2026-143060 | Workspace | Open. No fixed version in the scan. A match on build headers cannot establish the running kernel's status. |
| `tar` 6.2.1 · CVE-2026-59873 | Lock only | Fixed in #689, which removed 6.x. The 7.5.24 it left has high findings, below. |
| `tinypool` 1.1.1 · CVE-2026-104848 and CVE-2026-104849 | Lock only | Fixed in #689. Vitest 4.1 drops it. |
| `vite` 6.4.3 · CVE-2026-140097 | Lock only | Fixed in #689. The lockfile has 6.4.6. |

### Still open after #689

[dependency security](dependency-security.md) gives the reason each was left.

| Package | Where | What it exposes |
|---|---|---|
| Debian packages: every critical and high OS finding left (`zlib1g`, `libc6`, `perl-base` and others, plus the critical rows marked Open above) | Cloud images | No fixed Debian package yet. Rebuild after one ships and move the pinned base digest. |
| DOMPurify 3.4.8 (10 advisories, 1 high) | Desktop app, a copy inside Monaco. The lockfile scan cannot see it. | Still shipped. No advisory is known to be reachable from how Monaco calls it. |
| `tar` 7.5.24 (21 high) | Build tools, and the npm inside the workspace image | A hostile archive can escape the extract directory or stall the process. On a workspace, npm extracts what the agent installs, as `agent`. |
| `markdown-it` 10, `linkify-it` 2 (3 high) | Phone app | Reachable: a very large crafted message can freeze the app. No data is exposed. |
| `domutils` 3 (2 high) | Phone app | A deeply nested SVG renders slowly or stalls. |
| `uuid` 7 (1 high) | Expo's Xcode project writer | None found. |
| `zod` 3.25.76 (1 high) | `@expo/cli` only | A developer machine running Expo. |
| `promzard` (1 high) | The npm inside the workspace image | Runs only for `npm init`, on npm's own input. |

The medium, low and unknown matches counted above are also still open, and neither document triages them one by one. Neither scan covers the pnpm 9.12.3 that builds in CI and in image build stages, which has its own advisories, or the Node and npm in a Sprite's default image, which is Fly's.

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

In the first review the core build passed, the focused Vitest run passed 320 tests in 29 files, including the new audit queue and router timeout regressions, and the two-workspace Docker check passed separately. For the recheck, `vitest run src/cloud` passed 710 tests with 34 skipped, and the Docker check passed.
