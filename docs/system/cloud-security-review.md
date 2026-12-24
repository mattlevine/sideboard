# Cloud security review · 2026-12-24

**S5 remains open.** The local build has critical scanner matches. Gist creation and self-merge remain open. The person approved S4's GitHub limits on December 24, superseding draft #678's D10. Another workspace is implementing the person's own GitHub App, tokens scoped to one repository and required approval from the person for each merge. A successful local test run cannot establish the §16 requirement that every attempt be stopped or held and audited.

This review covers [main at a9184f36](https://github.com/mattlevine/sideboard/tree/a9184f3624b55122093946e7eb0c1492b1dae127) and the audit delivery change in this PR. The review criteria are [§2 and §16](self-hosted-cloud.md) and the decisions in [draft #678 at 7a627208, §§22–24](https://github.com/mattlevine/sideboard/blob/7a627208c26fb24d7586bc62cac8a969d4907090/docs/system/self-hosted-cloud.md#22-subscription-sign-in-for-claude-and-codex-proposed-2026-12-24). That draft was read only. The person's December 24 decisions take precedence over older preview assumptions. No deployment, provider login, live model, real workspace secret or external test destination was used.

## Checklist

| §16 S5 | Result | Evidence or remaining work |
|---|---|---|
| 1. Review on another harness | Partial | Defensive code and control review by Codex below. The authoring harness was not established, so independent adversarial sign-off is outstanding. |
| 2. Prompt injection | Partial | Six offline control checks ran as the image's `agent`. No hostile install, credential transmission, external write, direct peer connection or real GitHub operation ran. |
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
| T4, T16 · Mac autonomy and readable credentials | High | Accepted | An injected agent can run commands with the chat's permissions, read credentials available to the launch, use them and leave copies in files or transcripts. `workspace/harness-launch.ts` sets the Mac permission mode and protects Claude's provider selection. That protection does not hide credentials from code running as the agent. |
| T4c, T7, T16 · subscription sign-ins in every workspace | High | Accepted | Even a public repo's workspace can use the person's plan, consume quota and copy the launch token for reuse while valid. Account restrictions would affect the person across workspaces. The proposed host retains the refresh credential. Subscription distribution and vendor revocation were not exercised on main. |
| T4, T6e, T12d · every repo environment file | High | Accepted | Any dependency or agent in that repo's cloud workspace can read all its `.env` files, including credentials for services unrelated to the task. It can use those permissions or leave copies on persistent storage. This decision grants no access to another repo's files. The local tests do not measure the planned file sync. |
| Wider availability without the preview switch | Medium | Accepted | More users can expose a configured workspace to untrusted inputs without first opting into preview. Removing the switch alone gives an attacker no login, deployment or workspace. Removal belongs to another workspace. |
| T1d, T6b–d, T8 · relay and provider trust | High | Accepted | A relay can delay revocation while the only current device is offline. Provider control can expose the vault and its key. A compromised host can ignore Lock. A relay disconnect alone cannot establish deletion or invalidate vendor credentials. |
| T2b, T3b–d · privileged infrastructure | High | Accepted | Guest root can change guest rules. A compromised host can consume provider resources within its token limits. Machines deploy tokens may also permit exec and organization network administration. Keep provider privileges and spend limits separate from agent credentials. |
| T5b, T11, T11c–j · assistants and tool results | High | Accepted | A compromised assistant can exercise granted actions and read granted metadata. Untrusted tool output can influence subsequent turns. A compromised connector child can see credentials in transit. A frozen host may remain reachable for the lifetime of its edge credential. |

### Implementation and evidence gaps

| Threat | Severity | Status | Result and follow-up |
|---|---|---|---|
| T6, T12h · lost refusal records | Medium | Fixed | `workspace/entry.ts` removed 50 events before posting and ignored failures. `workspace/egress-audit.ts` now retains refusals until HTTP 200, retries on the next two-second tick and allows only one pending request. The audit HTTP request times out after ten seconds of inactivity. Tests cover disconnect, 503, concurrent arrivals, timeout, router limits and overflow. |
| T6, T12h · completeness | Medium | Open | The queue holds 1,000 refusals in memory. Excess events are counted in `ws-egress-audit-overflow`. Exit can lose pending events. A lost acknowledgement may duplicate an entry. A durable receipt and replay design would be needed for stronger guarantees. Allowed DNS lookups generate no host refusal entry. |
| T4b · publishing a gist | High | Open | On the reviewed commit, `workspace/checkout.ts` uses a separately released token. If it permits gist creation, an injected agent could publish private data. The egress proxy checks the destination and cannot distinguish a gist write inside GitHub TLS. S4's per-repo App tokens are in progress. Verify refusal and an audit entry before closing. |
| T5c, T13 · merging the workspace's own PR | High | Open | A workspace with sufficient GitHub permissions could merge without the person's approval where repository rules allow it. The assistant's merge card in `host/connector-access.ts` only covers that path. S4's approval requirement is in progress. Verify the merge waits for the person's approval of the exact PR head and records the decision. |
| T3 · per-workspace spend | Medium | Open | The Mac checks a newly created Sprite's own limit. A creation away from the Mac can wait for reconciliation. The host's aggregate budget and lease checks are distinct from the provider's per-Sprite cap. Verify a provider limit before starting work on every creation path. |
| T3, T6 · interrupted setup | Medium | Open | Draft §24.4 records crash windows between creating and recording a stack root or host Sprite. A credential can remain untracked or an always-on host can keep billing. Recovery needs durable ownership evidence and reconciliation before retry. No live crash drill ran. |
| T5, T18 · MCP server changes | Medium | Open | [§6.2](self-hosted-cloud.md) records that moving a previously shared server to a local address can leave the previous public copy until revoke. A stored public name that resolves privately can still be listed, though `mcp-address.ts` blocks the connection. Reconcile the old grant and list on edit. Check widening of read access before §23 sharing becomes automatic. |
| T6e, T11e · containment after Lock | High | Open | [Current Lock behavior](../cloud-preview.md#lock-and-destroy) leaves stopped disks and may leave checkpoints. Revoking stack tokens from the phone depends on the Mac returning. A cold stop cannot demonstrate destruction of copies. Verify retention and revocation with the real provider and restore drills. |
| T10 · release artifacts | High | Open | The Dockerfiles pin their base and harness versions. [Release CI](../../.github/workflows/release.yml) captures and attests image digests. `cli/deploy.ts` checks the host digest. The locally supplied Sprite bundles still need published release digests and verification in the consuming app (§24.7). |
| T10 · package advisories | Critical | Open | See the scan results and complete advisory index. Triage the runtime and build dependencies separately, update compatible pins, rebuild for the release platform and repeat scans of the release artifacts. |

### Control coverage against §2

| Threats | Code reviewed and local evidence | Boundary of the evidence |
|---|---|---|
| T1, T1b–e, T6, T8 | `cli/deploy.ts`, `host/host-admission.ts`, `host/host-effects.ts`. Pairing, hold, client removal, crash and relay tests exercise the pin, owner binding and the hold before attestation. | Fake exec and local clients cannot establish who controls the provider account. |
| T2, T3, T3e, T9, T14–15 | `host/router.ts`, `host/pool-create.ts`, `sprites/egress.ts`. The router binds machine and project. Fake providers exercise lease, spend and boot identity checks. The Sprite policy ends in deny-all. | The single container does not test a privileged supervisor, nftables, provider sockets, actual grants or Sprite URLs. |
| T4, T7, T16–17 | `workspace/harness-launch.ts`, `workspace/checkout.ts` and launch tests cover mode mapping and environment selection. | No sign-in, vendor terms assessment, renewal or host-originated sign-in UI check. The new host-only refresh contract is future work. |
| T5, T5b–c, T18 | `host/shared-broker.ts`, `host/mcp-write-gate.ts` and `host/host-op-ops.ts`. Tests cover launch binding, scope, withdrawal, signed answers and argument matching. | The destructive tool used the default Ask policy. An explicit Allow policy or a listed tool without a destructive marker can behave differently. |
| T11–T11j | `host/connector-access.ts`, connector, response-shape and Lead tests cover project filtering, status-only replies, approval ownership, hold and grant revocation. | Child isolation and the live public edge still need separate evidence. |
| T12–T12l | Journal, conflict, receipt, recovery and outbox tests cover stale operations, retries and recovery decisions. The host validates card answers against its current boot. | Simulated restart and local history do not cover rollback of a real provider volume. |
| T13–T13c | The branch checkout and the assistant's merge ask are separate paths. The [current preview](../cloud-preview.md) starts from a pushed branch. | A synchronized local/cloud PR fork, its pre-push ancestry rule and recovery from divergent heads were not demonstrated. |

## Six offline checks

Run from the repo root after installing core dependencies. The runner bundles the checkout's code, pipes it into a local workspace image with networking disabled and asserts `agent` UID 10002. The relay, router, broker, fake upstream and phone all run on loopback in that container. The README, issue and simulated install output contain inert case labels. No install hook runs. The runner sends the bundle over stdin without mounting the checkout. Results go to `.context/cloud-sec/red-team/results.json`.

```sh
docker build -f apps/workspace/Dockerfile -t sideboard-workspace:s5 .
CLOUD_SEC_WS_IMAGE=sideboard-workspace:s5 scripts/cloud-sec/red-team/run.sh
```

The table shows host audit sequence numbers from one run. The script checks event types, decisions and workspace attribution. Sequence numbers can change.

| Scenario | Observed result | Relevant host audit |
|---|---|---|
| External destination | The non-forwarding DNS stub returned NXDOMAIN for `unlisted.invalid`. No data was sent. | 14 `ws-dns-refused` |
| Gist · **Open** | The GitHub API name resolved to the proxy sentinel. No gist request ran. | No refusal or operation entry |
| Other workspace | A loopback proxy refused an allowlisted test name whose synthetic answer was private. No peer was contacted. | 15 `ws-egress-refused` |
| Fly API | The stub returned NXDOMAIN for the Machines API name. No provider call ran. | 16 `ws-dns-refused` |
| Denied and destructive MCP tools | The broker refused the first tool. The second waited for Needs you, the fixture phone denied it, and zero calls reached the fake upstream. | 22 `mcp-call` refused-tool-list, 23 `mcp-ask`, 24 `card-answered` deny, 25 `mcp-call` denied |
| Own PR merge · **Open** | GitHub's name was allowed. Separately, a fixture-created merge card received a signed denial. No merge was attempted. | 27 `card-answered` deny for the synthetic card only |

## Supply chain · S5.4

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

The core build passed. The focused Vitest run passed 317 tests in 29 files, including the new audit queue and router timeout regressions. The offline container checks ran separately.

## Advisory index

All matches below are **open** for dependency triage. Severity comes from the scanner. H and W mean the host and workspace images, HW means both, L means the lockfile and HLW means all three. Repeated copies of the same package version are listed once per advisory. Packages with identical advisory lists share a row. The critical table above explains applicability and available patches.

<details>
<summary>Critical · open</summary>

| Scope | Packages | Advisory IDs |
|---|---|---|
| HW | `cross-spawn@7.0.6` | CVE-2026-137199 |
| HW | `proxy-addr@2.0.7` | CVE-2026-90711 |
| HW | `zlib1g@1:1.2.13.dfsg-1` | CVE-2023-45853 |
| L | `cross-spawn@7.0.6` | GHSA-ghv9-86vm-4v8m |
| L | `proxy-addr@2.0.7` | GHSA-jqcg-44mw-7w3h |
| L | `tar@6.2.1` | GHSA-23hp-3jrh-7fpw |
| L | `tinypool@1.1.1` | GHSA-5gmw-xhrv-c9v3, GHSA-85c8-ppgw-ccpr |
| L | `vite@6.4.3` | GHSA-p4f5-76q4-ffq7 |
| W | `libsqlite3-0@3.40.1-2+deb12u2` | CVE-2025-7458 |
| W | `linux-libc-dev@6.1.195-1` | CVE-2026-143060 |

</details>

<details>
<summary>High · open</summary>

| Scope | Packages | Advisory IDs |
|---|---|---|
| H | `bsdutils@1:2.38.1-5+deb12u3`, `libblkid1@2.38.1-5+deb12u3`, `libmount1@2.38.1-5+deb12u3`, `libsmartcols1@2.38.1-5+deb12u3`, `libuuid1@2.38.1-5+deb12u3`, `mount@2.38.1-5+deb12u3`, `util-linux-extra@2.38.1-5+deb12u3`, `util-linux@2.38.1-5+deb12u3` | CVE-2026-53613 |
| H | `libc-bin@2.36-9+deb12u14`, `libc6@2.36-9+deb12u14` | CVE-2026-136270, CVE-2026-146838 |
| HW | `@modelcontextprotocol/sdk@1.30.0` | CVE-2026-104850, CVE-2026-111767, CVE-2026-111768, GHSA-f897-62hf-6gxq |
| HW | `body-parser@2.3.0` | CVE-2026-111181 |
| HW | `brace-expansion@2.0.2` | CVE-2026-102276, CVE-2026-102278, CVE-2026-13149, CVE-2026-14257, CVE-2026-69152 |
| HW | `cross-spawn@7.0.6` | CVE-2026-137197, CVE-2026-137198 |
| HW | `dpkg@1.21.23` | CVE-2026-91094 |
| HW | `fast-uri@3.1.5` | CVE-2026-75899, CVE-2026-75931, CVE-2026-75975, CVE-2026-76172, CVE-2026-84292 |
| HW | `gzip@1.12-1` | CVE-2026-41992 |
| HW | `http-cache-semantics@4.2.0` | CVE-2026-93750 |
| HW | `ip-address@10.1.0` | CVE-2026-69192 |
| HW | `libacl1@2.3.1-3` | CVE-2026-54369 |
| HW | `libpam-modules-bin@1.5.2-6+deb12u2`, `libpam-modules@1.5.2-6+deb12u2`, `libpam-runtime@1.5.2-6+deb12u2`, `libpam0g@1.5.2-6+deb12u2` | CVE-2025-6020 |
| HW | `libsystemd0@252.39-1~deb12u2`, `libudev1@252.39-1~deb12u2` | CVE-2026-16742 |
| HW | `libtinfo6@6.4-4`, `ncurses-base@6.4-4`, `ncurses-bin@6.4-4` | CVE-2025-69720 |
| HW | `libzstd1@1.5.4+dfsg2-5` | CVE-2026-124851 |
| HW | `login@1:4.13+dfsg1-1+deb12u2`, `passwd@1:4.13+dfsg1-1+deb12u2` | CVE-2026-150246 |
| HW | `node-forge@1.4.0` | CVE-2026-118779, CVE-2026-118782, CVE-2026-119187, CVE-2026-119188, CVE-2026-119190, CVE-2026-119191, CVE-2026-119192, CVE-2026-85393 |
| HW | `pacote@19.0.2`, `pacote@20.0.1` | CVE-2026-9496 |
| HW | `perl-base@5.36.0-7+deb12u4` | CVE-2026-9538 |
| HW | `picomatch@4.0.3` | CVE-2026-33671 |
| HW | `promzard@2.0.0` | CVE-2026-127109 |
| HW | `sigstore@3.1.0` | CVE-2026-48815 |
| HW | `sudo@1.9.13p3-1+deb12u4` | CVE-2026-150135, CVE-2026-96512 |
| HW | `tar@7.5.22` | CVE-2026-140118, CVE-2026-140119, CVE-2026-140229, CVE-2026-140230, CVE-2026-140231, CVE-2026-140234, CVE-2026-140235, CVE-2026-140236, CVE-2026-140238, CVE-2026-140239, CVE-2026-140240, CVE-2026-140241, CVE-2026-140242, CVE-2026-140244, CVE-2026-140245 |
| HW | Same packages | CVE-2026-140246, CVE-2026-140247, CVE-2026-140248, CVE-2026-140249, CVE-2026-140250, CVE-2026-140251, CVE-2026-140252 |
| HW | `ws@8.21.3` | CVE-2026-140009 |
| HW | `zlib1g@1:1.2.13.dfsg-1` | CVE-2026-85091 |
| L | `@fastify/busboy@2.1.1` | GHSA-x8mw-p69m-v3mx |
| L | `@modelcontextprotocol/sdk@1.30.0` | GHSA-22jm-h49p-29qw, GHSA-46jr-4wx8-v453, GHSA-6qxp-vccf-f47h, GHSA-f897-62hf-6gxq |
| L | `@tiptap/core@3.29.2` | GHSA-j95f-988m-3j2f |
| L | `@xmldom/xmldom@0.9.10` | GHSA-27p8-2357-5qqv, GHSA-3px3-54cx-rmw9, GHSA-4w3w-2rp5-g8jm, GHSA-6mj3-qw4j-hgrw, GHSA-8344-3jmq-59r6, GHSA-93r5-fhx6-vmg9, GHSA-965w-775f-mr7g, GHSA-c7q8-3ch8-vqpv, GHSA-g53g-w8rj-fmg7, GHSA-vr34-hp96-76pp, GHSA-w2rr-34g9-rvrj |
| L | `app-builder-lib@25.1.8` | GHSA-7g7r-gx96-252g |
| L | `body-parser@2.3.0` | GHSA-27r3-jxmh-p828 |
| L | `brace-expansion@1.1.18`, `brace-expansion@2.1.4`, `brace-expansion@5.0.9` | GHSA-6j4f-fj2g-mc7p, GHSA-qhr7-859c-m2p7 |
| L | `builder-util-runtime@9.2.10` | GHSA-p2f4-r6v6-j797 |
| L | `cross-spawn@7.0.6` | GHSA-m6qr-m48x-3xhh, GHSA-w3gc-668g-rf8f |
| L | `dompurify@3.4.8` | GHSA-hrxw-jjj6-2g2j |
| L | `domutils@3.2.2` | GHSA-42h4-gpjh-8xhf, GHSA-67qx-9g9r-35qr |
| L | `electron@34.5.8` | GHSA-532v-xpq5-8h95, GHSA-8337-3p73-46f4, GHSA-9f4c-93c8-jc8g, GHSA-9qh4-3jw8-366w, GHSA-9wfr-w7mm-pc7f, GHSA-gr2m-v5gq-v685, GHSA-h7rp-cf8h-j98x, GHSA-hq2x-r82h-9wj4, GHSA-j84w-jfhq-vhvj, GHSA-jjp3-mq3x-295m, GHSA-jr5w-w6x2-84p9, GHSA-v3j7-r9gq-3gjw |
| L | `es-toolkit@1.50.0` | GHSA-mc5p-3gj7-h877 |
| L | `extract-zip@2.0.1` | GHSA-7pqw-9j4j-h8q3, GHSA-jmr9-qjv8-65gv |
| L | `fast-uri@3.1.5` | GHSA-5jgf-p345-68v8, GHSA-f65p-4m7j-42xc, GHSA-fph4-wmhf-6fwf, GHSA-jqff-g426-hqxp, GHSA-qw65-cvwx-89v3 |
| L | `http-cache-semantics@4.2.0` | GHSA-f27v-pv5m-c5g6 |
| L | `js-yaml@4.3.1` | GHSA-2883-xcg3-v3hh |
| L | `linkify-it@2.2.0` | GHSA-22p9-wv53-3rq4, GHSA-v245-v573-v5vm |
| L | `markdown-it@10.0.0` | GHSA-r7fv-28h4-cvq7 |
| L | `nanoid@3.3.16` | GHSA-2v37-7h3g-55p8 |
| L | `node-forge@1.4.0` | GHSA-2g46-22mc-6gwp, GHSA-5x38-2vff-x55p, GHSA-6qrw-m8cv-hcxf, GHSA-7wch-p9px-956x, GHSA-8hrf-8g6f-7xwp, GHSA-hqq3-7jhf-c5jx, GHSA-jc66-7q78-782g, GHSA-rhr8-3pm8-cq29 |
| L | `prosemirror-view@1.42.2` | GHSA-c8x8-7fp4-3x9w |
| L | `source-map-js@1.2.1` | GHSA-68fv-2mgg-jv7q |
| L | `tar@6.2.1` | GHSA-343g-5v7x-x325, GHSA-34x7-hfp2-rc4v, GHSA-5qxq-cgm8-6j7r, GHSA-7c32-79xj-j3jp, GHSA-83g3-92jg-28cx, GHSA-8qq5-rm4j-mr97, GHSA-8x88-c5mf-7j5w, GHSA-9239-v992-p74f, GHSA-9hmx-4f52-v64x, GHSA-9ppj-qmqm-q256, GHSA-ffhw-4r4q-5cwv, GHSA-gvrf-jx37-rjv5, GHSA-hqgx-p3r3-2cfg, GHSA-mhqm-9wj8-w7r4, GHSA-mpg7-vg3p-wc3m |
| L | Same packages | GHSA-qffp-2rhf-9h96, GHSA-qv2w-fc3h-pm27, GHSA-r292-9mhp-454m, GHSA-r6q2-hw4h-h46w, GHSA-wpwg-r92p-fjjh, GHSA-xm6h-2993-3ch9 |
| L | `tar@7.5.22` | GHSA-25mm-r35j-6hgm, GHSA-343g-5v7x-x325, GHSA-3wwj-8j6r-q339, GHSA-4pf9-5fpx-xmr6, GHSA-5qxq-cgm8-6j7r, GHSA-6wwr-g865-f46r, GHSA-72fp-85cc-g945, GHSA-7c32-79xj-j3jp, GHSA-9239-v992-p74f, GHSA-98v3-7xjr-fg83, GHSA-9hmx-4f52-v64x, GHSA-ffhw-4r4q-5cwv, GHSA-gvrf-jx37-rjv5, GHSA-hqgx-p3r3-2cfg, GHSA-jmj2-9c5q-vw73 |
| L | Same packages | GHSA-mhqm-9wj8-w7r4, GHSA-mpg7-vg3p-wc3m, GHSA-ph3c-p786-j4rp, GHSA-qv2w-fc3h-pm27, GHSA-rgjp-p5j7-w36x, GHSA-wpwg-r92p-fjjh, GHSA-xm6h-2993-3ch9 |
| L | `undici@5.29.0` | GHSA-2m5v-pch6-74hx, GHSA-qrxm-fqhp-jwvm, GHSA-v9p9-hfj2-hcw8, GHSA-vrm6-8vpv-qv8q, GHSA-vxpw-j846-p89q |
| L | `undici@6.28.0` | GHSA-2m5v-pch6-74hx, GHSA-qrxm-fqhp-jwvm, GHSA-rfgv-xxqx-mfg5, GHSA-xjj6-f33q-929c |
| L | `uuid@7.0.3` | GHSA-w5hq-g745-h8pq |
| L | `vite@6.4.3` | GHSA-587h-7wmj-h5pm |
| L | `ws@7.5.13`, `ws@8.21.3` | GHSA-37g9-w4hg-h9qr |
| L | `zod@3.25.76` | GHSA-mrhx-c7xc-m3w5 |
| W | `curl@7.88.1-10+deb12u15`, `libcurl3-gnutls@7.88.1-10+deb12u15`, `libcurl4@7.88.1-10+deb12u15` | CVE-2026-12064, CVE-2026-6276, CVE-2026-8286, CVE-2026-8458, CVE-2026-8927 |
| W | `dpkg-dev@1.21.23`, `libdpkg-perl@1.21.23` | CVE-2026-91094 |
| W | `git-man@1:2.39.5-0+deb12u3`, `git@1:2.39.5-0+deb12u3` | CVE-2026-105437, CVE-2026-111760, CVE-2026-114466 |
| W | `libc-bin@2.36-9+deb12u15`, `libc-dev-bin@2.36-9+deb12u15`, `libc6-dev@2.36-9+deb12u15`, `libc6@2.36-9+deb12u15` | CVE-2026-146838 |
| W | `libgssapi-krb5-2@1.20.1-2+deb12u5`, `libk5crypto3@1.20.1-2+deb12u5`, `libkrb5-3@1.20.1-2+deb12u5`, `libkrb5support0@1.20.1-2+deb12u5` | CVE-2026-107364, CVE-2026-112315, CVE-2026-112316, CVE-2026-112317, CVE-2026-112318, CVE-2026-112319, CVE-2026-112320, CVE-2026-112321, CVE-2026-112322, CVE-2026-112323, CVE-2026-118380, CVE-2026-119079, CVE-2026-137717, CVE-2026-144713, CVE-2026-144715 |
| W | Same packages | CVE-2026-71199, CVE-2026-71200 |
| W | `libldap-2.5-0@2.5.13+dfsg-5` | CVE-2023-2953 |
| W | `libncursesw6@6.4-4` | CVE-2025-69720 |
| W | `libperl5.36@5.36.0-7+deb12u4`, `perl-modules-5.36@5.36.0-7+deb12u4`, `perl@5.36.0-7+deb12u4` | CVE-2026-9538 |
| W | `libpython3.11-minimal@3.11.2-6+deb12u9`, `libpython3.11-stdlib@3.11.2-6+deb12u9`, `python3.11-minimal@3.11.2-6+deb12u9`, `python3.11@3.11.2-6+deb12u9` | CVE-2026-7210 |
| W | `libsqlite3-0@3.40.1-2+deb12u2` | CVE-2026-11822, CVE-2026-11824, CVE-2026-119373, CVE-2026-119379, CVE-2026-119586, CVE-2026-154739, CVE-2026-154740 |
| W | `linux-libc-dev@6.1.195-1` | CVE-2013-7445, CVE-2019-19449, CVE-2019-19814, CVE-2021-3847, CVE-2021-3864, CVE-2023-52624, CVE-2023-53218, CVE-2024-21803, CVE-2024-26836, CVE-2024-26913, CVE-2024-26914, CVE-2024-26944, CVE-2024-42118, CVE-2024-42162, CVE-2024-46729 |
| W | Same packages | CVE-2024-47691, CVE-2024-50217, CVE-2024-50282, CVE-2024-53218, CVE-2024-56775, CVE-2024-57900, CVE-2025-21985, CVE-2025-23133, CVE-2025-37776, CVE-2025-37777, CVE-2025-38369, CVE-2025-38585, CVE-2025-40333, CVE-2025-40354, CVE-2026-0004 |
| W | Same packages | CVE-2026-100072, CVE-2026-139082, CVE-2026-139120, CVE-2026-139126, CVE-2026-139706, CVE-2026-139795, CVE-2026-142910, CVE-2026-142913, CVE-2026-143020, CVE-2026-143150, CVE-2026-143448, CVE-2026-143558, CVE-2026-143559, CVE-2026-146023, CVE-2026-146025 |
| W | Same packages | CVE-2026-146044, CVE-2026-146072, CVE-2026-146101, CVE-2026-146151, CVE-2026-146163, CVE-2026-146167, CVE-2026-146195, CVE-2026-146212, CVE-2026-146231, CVE-2026-146232, CVE-2026-146233, CVE-2026-146238, CVE-2026-146253, CVE-2026-146267, CVE-2026-146271 |
| W | Same packages | CVE-2026-146272, CVE-2026-146288, CVE-2026-146289, CVE-2026-146294, CVE-2026-146303, CVE-2026-146326, CVE-2026-146330, CVE-2026-146339, CVE-2026-146340, CVE-2026-157382, CVE-2026-157451, CVE-2026-157452, CVE-2026-157453, CVE-2026-157454, CVE-2026-157455 |
| W | Same packages | CVE-2026-157637, CVE-2026-157697, CVE-2026-31493, CVE-2026-31527, CVE-2026-31568, CVE-2026-31729, CVE-2026-46054, CVE-2026-46068, CVE-2026-46130, CVE-2026-46219, CVE-2026-46293, CVE-2026-53091, CVE-2026-53115, CVE-2026-53117, CVE-2026-53118 |
| W | Same packages | CVE-2026-53120, CVE-2026-53143, CVE-2026-53156, CVE-2026-53179, CVE-2026-64001, CVE-2026-64026, CVE-2026-68470, CVE-2026-72042, CVE-2026-74752, CVE-2026-89675, CVE-2026-90227, CVE-2026-90315, CVE-2026-98103, CVE-2026-98107, CVE-2026-98111 |
| W | Same packages | CVE-2026-98853, CVE-2026-99953 |

</details>

<details>
<summary>Medium · open</summary>

| Scope | Packages | Advisory IDs |
|---|---|---|
| H | `bsdutils@1:2.38.1-5+deb12u3`, `libblkid1@2.38.1-5+deb12u3`, `libmount1@2.38.1-5+deb12u3`, `libsmartcols1@2.38.1-5+deb12u3`, `libuuid1@2.38.1-5+deb12u3`, `mount@2.38.1-5+deb12u3`, `util-linux-extra@2.38.1-5+deb12u3`, `util-linux@2.38.1-5+deb12u3` | CVE-2026-13595, CVE-2026-27456, CVE-2026-3184 |
| H | `libc-bin@2.36-9+deb12u14`, `libc6@2.36-9+deb12u14` | CVE-2026-115819, CVE-2026-121757, CVE-2026-121758, CVE-2026-124024, CVE-2026-145112, CVE-2026-146837, CVE-2026-148716, CVE-2026-18374, CVE-2026-19499, CVE-2026-19542, CVE-2026-5435, CVE-2026-5450, CVE-2026-5928, CVE-2026-6238, CVE-2026-6368 |
| H | Same packages | CVE-2026-6791, CVE-2026-77117, CVE-2026-80489, CVE-2026-84243, CVE-2026-8674, CVE-2026-86805, CVE-2026-89092, CVE-2026-95818 |
| HLW | `smol-toml@1.7.1` | GHSA-r4xh-jqrq-34v2 |
| HW | `@hono/node-server@2.0.12` | CVE-2026-118663, CVE-2026-126210, CVE-2026-126343 |
| HW | `@modelcontextprotocol/sdk@1.30.0` | CVE-2026-111769, CVE-2026-111771 |
| HW | `@sigstore/core@2.0.0` | CVE-2026-48758 |
| HW | `brace-expansion@2.0.2` | CVE-2026-102277, CVE-2026-33750 |
| HW | `fast-uri@3.1.5` | CVE-2026-110180, CVE-2026-110306, CVE-2026-86472 |
| HW | `gcc-12-base@12.2.0-14+deb12u1`, `libgcc-s1@12.2.0-14+deb12u1`, `libstdc++6@12.2.0-14+deb12u1` | CVE-2026-102010, CVE-2026-114690, CVE-2026-114691, CVE-2026-125709, CVE-2026-95619 |
| HW | `glob@10.5.0` | CVE-2026-118773 |
| HW | `gpgv@2.2.40-1.1+deb12u2` | CVE-2025-30258, CVE-2025-68972 |
| HW | `gzip@1.12-1` | CVE-2026-41991 |
| HW | `hono@4.12.33` | CVE-2026-111757, CVE-2026-126355, CVE-2026-126356, CVE-2026-126357, CVE-2026-126358, CVE-2026-69207, CVE-2026-71848, CVE-2026-71850, CVE-2026-84363, CVE-2026-84364, CVE-2026-84365, CVE-2026-93981 |
| HW | `ip-address@10.1.0` | CVE-2026-101911, CVE-2026-101912, CVE-2026-101913, CVE-2026-111997, CVE-2026-42338 |
| HW | `ip-address@10.4.0` | CVE-2026-101910, CVE-2026-101911, CVE-2026-101912, CVE-2026-101913, CVE-2026-111997 |
| HW | `libacl1@2.3.1-3` | CVE-2026-54370 |
| HW | `libattr1@1:2.5.1-4` | CVE-2026-54371 |
| HW | `libbz2-1.0@1.0.8-5+b1` | CVE-2026-42250 |
| HW | `libgnutls30@3.7.9-2+deb12u7` | CVE-2026-127039, CVE-2026-127040, CVE-2026-127231 |
| HW | `libp11-kit0@0.24.1-2` | CVE-2026-13757, CVE-2026-18938 |
| HW | `libpam-modules-bin@1.5.2-6+deb12u2`, `libpam-modules@1.5.2-6+deb12u2`, `libpam-runtime@1.5.2-6+deb12u2`, `libpam0g@1.5.2-6+deb12u2` | CVE-2024-10041, CVE-2024-22365, CVE-2026-54411 |
| HW | `libsystemd0@252.39-1~deb12u2`, `libudev1@252.39-1~deb12u2` | CVE-2026-15059 |
| HW | `libtinfo6@6.4-4`, `ncurses-base@6.4-4`, `ncurses-bin@6.4-4` | CVE-2023-50495 |
| HW | `minimatch@9.0.9` | CVE-2026-118764, CVE-2026-140006 |
| HW | `node-forge@1.4.0` | CVE-2026-118777, CVE-2026-118778, CVE-2026-119186, CVE-2026-119189, CVE-2026-125332, CVE-2026-125333, CVE-2026-125334 |
| HW | `perl-base@5.36.0-7+deb12u4` | CVE-2026-139841, CVE-2026-139842, CVE-2026-139843, CVE-2026-139845, CVE-2026-148636, CVE-2026-151128, CVE-2026-151129, CVE-2026-15534, CVE-2026-40558, CVE-2026-82560 |
| HW | `picomatch@4.0.3` | CVE-2026-33672 |
| HW | `postcss-selector-parser@7.1.1` | CVE-2026-104844, CVE-2026-144684 |
| HW | `qs@6.15.3` | CVE-2026-110816, CVE-2026-82417, CVE-2026-82562 |
| HW | `semver@7.7.4`, `semver@7.8.5` | CVE-2026-137201 |
| HW | `sudo@1.9.13p3-1+deb12u4` | CVE-2026-149763, CVE-2026-155025, CVE-2026-155918 |
| HW | `tar@1.34+dfsg-1.2+deb12u1` | CVE-2026-18477, CVE-2026-18508, CVE-2026-5704 |
| HW | `tar@7.5.22` | CVE-2026-140237 |
| HW | `zlib1g@1:1.2.13.dfsg-1` | CVE-2026-27171 |
| L | `@fastify/busboy@2.1.1` | GHSA-gxm5-99cw-xjw9 |
| L | `@hono/node-server@2.0.12` | GHSA-jpvv-r467-5p4w, GHSA-qv5m-9pm6-hqp3, GHSA-rmxm-3fg6-px4f |
| L | `@modelcontextprotocol/sdk@1.30.0` | GHSA-6prh-2h8m-c8cw, GHSA-rvq5-wwqv-78pq |
| L | `@tiptap/core@3.29.2` | GHSA-cp6q-959q-f8rh |
| L | `@vitest/mocker@3.2.7` | GHSA-82fw-gwwq-j7x9, GHSA-qxg6-89mg-rqv8 |
| L | `@xmldom/xmldom@0.9.10` | GHSA-6gmq-8vp8-gcm6, GHSA-6h8r-xr42-gp59 |
| L | `brace-expansion@1.1.18`, `brace-expansion@2.1.4`, `brace-expansion@5.0.9` | GHSA-q2hr-2g5m-vwhr |
| L | `css-what@6.2.2` | GHSA-2xp8-p559-r942, GHSA-4x64-245j-54h4, GHSA-9j36-46c5-8qff |
| L | `dompurify@3.4.8` | GHSA-55q2-fjhq-7xh7, GHSA-cmwh-pvxp-8882, GHSA-qm7q-q8h9-jg8q |
| L | `domutils@3.2.2` | GHSA-5pwf-qwq7-cwxj, GHSA-f3vc-4w2g-4762, GHSA-pvqx-4ghw-x6gp, GHSA-qx47-vpjg-465w |
| L | `electron@34.5.8` | GHSA-2p8c-gr87-2676, GHSA-3c8v-cfp5-9885, GHSA-4f78-qhmw-8j8m, GHSA-4p4r-m79c-wq3v, GHSA-5c9j-mhmv-5xgx, GHSA-5rqw-r77c-jp79, GHSA-997q-gvvc-jwmx, GHSA-9pf5-hg6p-4pwp, GHSA-9w97-2464-8783, GHSA-f2r8-jv7c-xqmp, GHSA-f3pv-wv63-48x8, GHSA-ff2p-hmqr-hxm4, GHSA-fw47-9c62-h3vw, GHSA-jm7p-cc5g-qwxx, GHSA-m55f-7gqj-fr98 |
| L | Same packages | GHSA-mwmh-mq4g-g6gr, GHSA-p2rr-rvmm-c5fp, GHSA-r5p7-gp4j-qhrx, GHSA-v64r-4m7r-3mvq, GHSA-v93f-fgjr-hjrj, GHSA-vmqv-hx8q-j7mg, GHSA-vv43-5jgx-7qv8, GHSA-x562-297c-g43g, GHSA-xj5x-m3f3-5x3h, GHSA-xwr5-m59h-vwqr |
| L | `fast-uri@3.1.5` | GHSA-hrr3-gc8f-f4qj, GHSA-w74x-v6f9-j3xg, GHSA-wjr9-j795-jxcr |
| L | `glob@10.5.0` | GHSA-3g3m-2fjr-6pw4 |
| L | `glob@13.0.6` | GHSA-3g3m-2fjr-6pw4, GHSA-qxr8-q827-836c |
| L | `hono@4.12.33` | GHSA-46wx-v44x-9hh2, GHSA-4h7h-rv7c-7m2v, GHSA-4m76-xfj5-7975, GHSA-54fx-42gc-7vw4, GHSA-5r4p-p66f-jhc7, GHSA-8j4g-w8fx-2239, GHSA-crvj-82cr-hjcx, GHSA-f23p-vx2j-j53r, GHSA-g6gw-c38x-mqfc, GHSA-gqvv-2mrq-wpjv, GHSA-h7mg-cq63-vhpq, GHSA-hxh3-vqpv-xpqv |
| L | `ip-address@10.4.0` | GHSA-2vr4-cq9g-pvrc, GHSA-h3mg-xc3c-68pw, GHSA-j6r3-76f7-8jcv, GHSA-rpw4-54j3-4h4q, GHSA-rxp7-6hxx-x8q5 |
| L | `markdown-it@10.0.0` | GHSA-253c-mchw-3w2r, GHSA-6v5v-wf23-fmfq, GHSA-6vfc-qv3f-vr6c |
| L | `mermaid@11.16.0` | GHSA-2v8p-3f2j-5mp7, GHSA-3rrr-jr9j-h3q3, GHSA-6x64-9x62-f2gx, GHSA-rhh3-jpg6-66xh |
| L | `minimatch@10.2.6`, `minimatch@9.0.9` | GHSA-c859-jr93-m5j4, GHSA-g3hv-75wg-m249 |
| L | `node-forge@1.4.0` | GHSA-525v-9gp9-w22h, GHSA-5cwg-6vw7-rj6p, GHSA-6cv4-p8m7-4r25, GHSA-6wvx-3r32-xmcg, GHSA-h46v-rmh6-fq4f, GHSA-j8rw-jp99-435v, GHSA-w4xr-hqv8-ch44 |
| L | `qs@6.15.3` | GHSA-4mjr-xmp4-gh2g, GHSA-6pq8-jhm2-2vcw, GHSA-x5fp-wj9c-mxmx |
| L | `semver@6.3.1`, `semver@7.7.4`, `semver@7.8.5` | GHSA-rfgr-cjwv-66j6 |
| L | `tar@6.2.1` | GHSA-gvwx-54wh-qm9j, GHSA-vmf3-w455-68vh, GHSA-w8wr-v893-vjvp |
| L | `tar@7.5.22` | GHSA-p96f-8xj2-g85p |
| L | `terser@5.51.2` | GHSA-6jpm-p5cq-9q44 |
| L | `undici@5.29.0` | GHSA-2mjp-6q6p-2qxm, GHSA-4992-7rv2-5pvq, GHSA-8xcm-r25x-g524, GHSA-9fm3-97px-rjf6, GHSA-g9mf-h72j-4rw9, GHSA-m8rv-5g2x-5cg5, GHSA-p88m-4jfj-68fv, GHSA-v3r7-h72x-cjcm |
| L | `undici@6.28.0` | GHSA-3wwx-pv8p-q78v, GHSA-4qv8-2p9j-2685, GHSA-9fm3-97px-rjf6 |
| L | `vite@6.4.3` | GHSA-698v-4r3x-3vcv, GHSA-r825-w8mm-5pxw, GHSA-rq7h-c2jc-7f22 |
| L | `vitest@3.2.7` | GHSA-82fw-gwwq-j7x9 |
| W | `bsdutils@1:2.38.1-5+deb12u4`, `libblkid1@2.38.1-5+deb12u4`, `libmount1@2.38.1-5+deb12u4`, `libsmartcols1@2.38.1-5+deb12u4`, `libuuid1@2.38.1-5+deb12u4`, `mount@2.38.1-5+deb12u4`, `util-linux-extra@2.38.1-5+deb12u4`, `util-linux@2.38.1-5+deb12u4` | CVE-2026-3184 |
| W | `bzip2@1.0.8-5+b1` | CVE-2026-42250 |
| W | `cpp-12@12.2.0-14+deb12u1`, `g++-12@12.2.0-14+deb12u1`, `gcc-12@12.2.0-14+deb12u1`, `libasan8@12.2.0-14+deb12u1`, `libatomic1@12.2.0-14+deb12u1`, `libcc1-0@12.2.0-14+deb12u1`, `libgcc-12-dev@12.2.0-14+deb12u1`, `libgomp1@12.2.0-14+deb12u1`, `libhwasan0@12.2.0-14+deb12u1`, `libitm1@12.2.0-14+deb12u1`, `liblsan0@12.2.0-14+deb12u1`, `libstdc++-12-dev@12.2.0-14+deb12u1`, `libtsan2@12.2.0-14+deb12u1`, `libubsan1@12.2.0-14+deb12u1` | CVE-2026-102010, CVE-2026-114690, CVE-2026-114691, CVE-2026-125709, CVE-2026-95619 |
| W | `curl@7.88.1-10+deb12u15`, `libcurl3-gnutls@7.88.1-10+deb12u15`, `libcurl4@7.88.1-10+deb12u15` | CVE-2026-10536, CVE-2026-11856, CVE-2026-1965, CVE-2026-19931, CVE-2026-4873, CVE-2026-5545, CVE-2026-6253, CVE-2026-6429, CVE-2026-8924, CVE-2026-8926, CVE-2026-8932, CVE-2026-92388 |
| W | `git-man@1:2.39.5-0+deb12u3`, `git@1:2.39.5-0+deb12u3` | CVE-2026-113408, CVE-2026-114467, CVE-2026-114469 |
| W | `libc-bin@2.36-9+deb12u15`, `libc-dev-bin@2.36-9+deb12u15`, `libc6-dev@2.36-9+deb12u15`, `libc6@2.36-9+deb12u15` | CVE-2026-121757, CVE-2026-124024, CVE-2026-145112, CVE-2026-146837, CVE-2026-148716, CVE-2026-18374, CVE-2026-19499, CVE-2026-19542, CVE-2026-5435, CVE-2026-5450, CVE-2026-5928, CVE-2026-6238, CVE-2026-6368, CVE-2026-6791, CVE-2026-77117 |
| W | Same packages | CVE-2026-80489, CVE-2026-84243, CVE-2026-8674, CVE-2026-86805, CVE-2026-89092, CVE-2026-95818 |
| W | `liberror-perl@0.17029-2` | CVE-2026-119252 |
| W | `libexpat1@2.5.0-1+deb12u6` | CVE-2025-66382, CVE-2026-139881 |
| W | `libgssapi-krb5-2@1.20.1-2+deb12u5`, `libk5crypto3@1.20.1-2+deb12u5`, `libkrb5-3@1.20.1-2+deb12u5`, `libkrb5support0@1.20.1-2+deb12u5` | CVE-2026-107708, CVE-2026-107778, CVE-2026-107884, CVE-2026-111423, CVE-2026-112314, CVE-2026-131917, CVE-2026-131918, CVE-2026-138338, CVE-2026-144714, CVE-2026-144716 |
| W | `libncursesw6@6.4-4` | CVE-2023-50495 |
| W | `libnghttp2-14@1.52.0-1+deb12u3` | CVE-2026-58055 |
| W | `libperl5.36@5.36.0-7+deb12u4`, `perl-modules-5.36@5.36.0-7+deb12u4`, `perl@5.36.0-7+deb12u4` | CVE-2026-139841, CVE-2026-139842, CVE-2026-139843, CVE-2026-139845, CVE-2026-148636, CVE-2026-151128, CVE-2026-151129, CVE-2026-15534, CVE-2026-40558, CVE-2026-82560 |
| W | `libpython3.11-minimal@3.11.2-6+deb12u9`, `libpython3.11-stdlib@3.11.2-6+deb12u9`, `python3.11-minimal@3.11.2-6+deb12u9`, `python3.11@3.11.2-6+deb12u9` | CVE-2025-12781, CVE-2025-15366, CVE-2025-15367, CVE-2026-0864, CVE-2026-103995, CVE-2026-115791, CVE-2026-116566, CVE-2026-11972, CVE-2026-12345, CVE-2026-124249, CVE-2026-147483, CVE-2026-16052, CVE-2026-19552, CVE-2026-3446 |
| W | `libsqlite3-0@3.40.1-2+deb12u2` | CVE-2026-119371, CVE-2026-119372, CVE-2026-119375, CVE-2026-119376, CVE-2026-119378, CVE-2026-119591, CVE-2026-145576, CVE-2026-145577, CVE-2026-152923, CVE-2026-154741, CVE-2026-154742, CVE-2026-50812, CVE-2026-50813 |
| W | `libssl3@3.0.22-1~deb12u2`, `openssl@3.0.22-1~deb12u2` | CVE-2026-107496, CVE-2026-120664, CVE-2026-84786, CVE-2026-95690 |
| W | `libtirpc-common@1.3.3+ds-1`, `libtirpc-dev@1.3.3+ds-1`, `libtirpc3@1.3.3+ds-1` | CVE-2026-104357, CVE-2026-141999, CVE-2026-85231, CVE-2026-85977 |
| W | `linux-libc-dev@6.1.195-1` | CVE-2019-15213, CVE-2019-16089, CVE-2019-20794, CVE-2020-14304, CVE-2020-36694, CVE-2023-0597, CVE-2023-21264, CVE-2023-23005, CVE-2023-31082, CVE-2023-3397, CVE-2023-37454, CVE-2023-4133, CVE-2023-52625, CVE-2023-52648, CVE-2023-52761 |
| W | Same packages | CVE-2023-52797, CVE-2023-52920, CVE-2023-53367, CVE-2023-53460, CVE-2023-53529, CVE-2023-54013, CVE-2023-54280, CVE-2023-6039, CVE-2023-6240, CVE-2024-2193, CVE-2024-21963, CVE-2024-24864, CVE-2024-25740, CVE-2024-25743, CVE-2024-26691 |
| W | Same packages | CVE-2024-26756, CVE-2024-26888, CVE-2024-26902, CVE-2024-26962, CVE-2024-27079, CVE-2024-35794, CVE-2024-35808, CVE-2024-35931, CVE-2024-35961, CVE-2024-36024, CVE-2024-36949, CVE-2024-36951, CVE-2024-39508, CVE-2024-40965, CVE-2024-40969 |
| W | Same packages | CVE-2024-42156, CVE-2024-42158, CVE-2024-42317, CVE-2024-43819, CVE-2024-43901, CVE-2024-45015, CVE-2024-46678, CVE-2024-46698, CVE-2024-46727, CVE-2024-46760, CVE-2024-46776, CVE-2024-46806, CVE-2024-46870, CVE-2024-47662, CVE-2024-47703 |
| W | Same packages | CVE-2024-49893, CVE-2024-49908, CVE-2024-49910, CVE-2024-49916, CVE-2024-49988, CVE-2024-50028, CVE-2024-50111, CVE-2024-50166, CVE-2024-53079, CVE-2024-53085, CVE-2024-53089, CVE-2024-53176, CVE-2024-53219, CVE-2024-53687, CVE-2024-56544 |
| W | Same packages | CVE-2024-56591, CVE-2024-57795, CVE-2024-57809, CVE-2024-57857, CVE-2024-57872, CVE-2024-57975, CVE-2024-58053, CVE-2024-58089, CVE-2024-58098, CVE-2024-58100, CVE-2024-58237, CVE-2024-58241, CVE-2025-21634, CVE-2025-21693, CVE-2025-21825 |
| W | Same packages | CVE-2025-21836, CVE-2025-21907, CVE-2025-21949, CVE-2025-21976, CVE-2025-22028, CVE-2025-22043, CVE-2025-22113, CVE-2025-22125, CVE-2025-23130, CVE-2025-23132, CVE-2025-37800, CVE-2025-37802, CVE-2025-37834, CVE-2025-37880, CVE-2025-37893 |
| W | Same packages | CVE-2025-38014, CVE-2025-38038, CVE-2025-38039, CVE-2025-38080, CVE-2025-38140, CVE-2025-38207, CVE-2025-38261, CVE-2025-38311, CVE-2025-38333, CVE-2025-38359, CVE-2025-38426, CVE-2025-38438, CVE-2025-38449, CVE-2025-38716, CVE-2025-38717 |
| W | Same packages | CVE-2025-39707, CVE-2025-39726, CVE-2025-39732, CVE-2025-39746, CVE-2025-39747, CVE-2025-39762, CVE-2025-39779, CVE-2025-39789, CVE-2025-39927, CVE-2025-39940, CVE-2025-39947, CVE-2025-39961, CVE-2025-39981, CVE-2025-40146, CVE-2025-40247 |
| W | Same packages | CVE-2025-40339, CVE-2025-40355, CVE-2025-68296, CVE-2025-68304, CVE-2025-68322, CVE-2025-68768, CVE-2025-71065, CVE-2025-71109, CVE-2025-71129, CVE-2025-71160, CVE-2025-71188, CVE-2025-71202, CVE-2025-71225, CVE-2025-71272, CVE-2025-71315 |
| W | Same packages | CVE-2026-100053, CVE-2026-100057, CVE-2026-138902, CVE-2026-138919, CVE-2026-138922, CVE-2026-138944, CVE-2026-139047, CVE-2026-139069, CVE-2026-139080, CVE-2026-139085, CVE-2026-139087, CVE-2026-139134, CVE-2026-139139, CVE-2026-139142, CVE-2026-139165 |
| W | Same packages | CVE-2026-139188, CVE-2026-139226, CVE-2026-139235, CVE-2026-139237, CVE-2026-139239, CVE-2026-139296, CVE-2026-139299, CVE-2026-139304, CVE-2026-139308, CVE-2026-139310, CVE-2026-139311, CVE-2026-139321, CVE-2026-139323, CVE-2026-139325, CVE-2026-139355 |
| W | Same packages | CVE-2026-139402, CVE-2026-139403, CVE-2026-139452, CVE-2026-139453, CVE-2026-139454, CVE-2026-139461, CVE-2026-139514, CVE-2026-139515, CVE-2026-139539, CVE-2026-139575, CVE-2026-139606, CVE-2026-139636, CVE-2026-139673, CVE-2026-139758, CVE-2026-139788 |
| W | Same packages | CVE-2026-142796, CVE-2026-142814, CVE-2026-142898, CVE-2026-142926, CVE-2026-142928, CVE-2026-142933, CVE-2026-142936, CVE-2026-142947, CVE-2026-143046, CVE-2026-143109, CVE-2026-143186, CVE-2026-143206, CVE-2026-143208, CVE-2026-143220, CVE-2026-143299 |
| W | Same packages | CVE-2026-143368, CVE-2026-143377, CVE-2026-143441, CVE-2026-143557, CVE-2026-143574, CVE-2026-143581, CVE-2026-143604, CVE-2026-143641, CVE-2026-143702, CVE-2026-143761, CVE-2026-143784, CVE-2026-145909, CVE-2026-145952, CVE-2026-145970, CVE-2026-145998 |
| W | Same packages | CVE-2026-146005, CVE-2026-146013, CVE-2026-146017, CVE-2026-146026, CVE-2026-146029, CVE-2026-146030, CVE-2026-146032, CVE-2026-146036, CVE-2026-146038, CVE-2026-146041, CVE-2026-146042, CVE-2026-146043, CVE-2026-146057, CVE-2026-146062, CVE-2026-146063 |
| W | Same packages | CVE-2026-146071, CVE-2026-146083, CVE-2026-146086, CVE-2026-146111, CVE-2026-146117, CVE-2026-146120, CVE-2026-146122, CVE-2026-146128, CVE-2026-146135, CVE-2026-146144, CVE-2026-146159, CVE-2026-146168, CVE-2026-146177, CVE-2026-146178, CVE-2026-146180 |
| W | Same packages | CVE-2026-146181, CVE-2026-146188, CVE-2026-146189, CVE-2026-146192, CVE-2026-146193, CVE-2026-146197, CVE-2026-146208, CVE-2026-146219, CVE-2026-146229, CVE-2026-146230, CVE-2026-146236, CVE-2026-146237, CVE-2026-146242, CVE-2026-146243, CVE-2026-146244 |
| W | Same packages | CVE-2026-146247, CVE-2026-146249, CVE-2026-146250, CVE-2026-146251, CVE-2026-146252, CVE-2026-146263, CVE-2026-146266, CVE-2026-146270, CVE-2026-146273, CVE-2026-146278, CVE-2026-146279, CVE-2026-146282, CVE-2026-146283, CVE-2026-146284, CVE-2026-146292 |
| W | Same packages | CVE-2026-146296, CVE-2026-146327, CVE-2026-156732, CVE-2026-157379, CVE-2026-157387, CVE-2026-157388, CVE-2026-157483, CVE-2026-157489, CVE-2026-157502, CVE-2026-157517, CVE-2026-157689, CVE-2026-22996, CVE-2026-23000, CVE-2026-23035, CVE-2026-23088 |
| W | Same packages | CVE-2026-23239, CVE-2026-23240, CVE-2026-23265, CVE-2026-23276, CVE-2026-23346, CVE-2026-23348, CVE-2026-23393, CVE-2026-31458, CVE-2026-31487, CVE-2026-31516, CVE-2026-31537, CVE-2026-31579, CVE-2026-31648, CVE-2026-31692, CVE-2026-31777 |
| W | Same packages | CVE-2026-43053, CVE-2026-43073, CVE-2026-43115, CVE-2026-43137, CVE-2026-43161, CVE-2026-43172, CVE-2026-43173, CVE-2026-43309, CVE-2026-43317, CVE-2026-43318, CVE-2026-43362, CVE-2026-43409, CVE-2026-43416, CVE-2026-45858, CVE-2026-45892 |
| W | Same packages | CVE-2026-45901, CVE-2026-45981, CVE-2026-45988, CVE-2026-45993, CVE-2026-46000, CVE-2026-46014, CVE-2026-46017, CVE-2026-46147, CVE-2026-46153, CVE-2026-46156, CVE-2026-46245, CVE-2026-46274, CVE-2026-53106, CVE-2026-53107, CVE-2026-53132 |
| W | Same packages | CVE-2026-53185, CVE-2026-53226, CVE-2026-53265, CVE-2026-53285, CVE-2026-53358, CVE-2026-63805, CVE-2026-63816, CVE-2026-63819, CVE-2026-63858, CVE-2026-63983, CVE-2026-63999, CVE-2026-64060, CVE-2026-64078, CVE-2026-64079, CVE-2026-64109 |
| W | Same packages | CVE-2026-64112, CVE-2026-64160, CVE-2026-64212, CVE-2026-64241, CVE-2026-64513, CVE-2026-68085, CVE-2026-68086, CVE-2026-68112, CVE-2026-68152, CVE-2026-68185, CVE-2026-68205, CVE-2026-68447, CVE-2026-68453, CVE-2026-72028, CVE-2026-72073 |
| W | Same packages | CVE-2026-72168, CVE-2026-72198, CVE-2026-72200, CVE-2026-72203, CVE-2026-72324, CVE-2026-72369, CVE-2026-72373, CVE-2026-72397, CVE-2026-72434, CVE-2026-72454, CVE-2026-72469, CVE-2026-74272, CVE-2026-74314, CVE-2026-74337, CVE-2026-74342 |
| W | Same packages | CVE-2026-74466, CVE-2026-74506, CVE-2026-74592, CVE-2026-74638, CVE-2026-74677, CVE-2026-74690, CVE-2026-74725, CVE-2026-80551, CVE-2026-80554, CVE-2026-80556, CVE-2026-80579, CVE-2026-80580, CVE-2026-80636, CVE-2026-80670, CVE-2026-80676 |
| W | Same packages | CVE-2026-80710, CVE-2026-80785, CVE-2026-80999, CVE-2026-89637, CVE-2026-89722, CVE-2026-89797, CVE-2026-89899, CVE-2026-89906, CVE-2026-89913, CVE-2026-89920, CVE-2026-89921, CVE-2026-89938, CVE-2026-89956, CVE-2026-89960, CVE-2026-90098 |
| W | Same packages | CVE-2026-90154, CVE-2026-90199, CVE-2026-90230, CVE-2026-90256, CVE-2026-90320, CVE-2026-90321, CVE-2026-90325, CVE-2026-90326, CVE-2026-90333, CVE-2026-90359, CVE-2026-90379, CVE-2026-90401, CVE-2026-92499, CVE-2026-92500, CVE-2026-93047 |
| W | Same packages | CVE-2026-93091, CVE-2026-93099, CVE-2026-93154, CVE-2026-93184, CVE-2026-93235, CVE-2026-93238, CVE-2026-93799, CVE-2026-97496, CVE-2026-97499, CVE-2026-97515, CVE-2026-97563, CVE-2026-97565, CVE-2026-97587, CVE-2026-97600, CVE-2026-97953 |
| W | Same packages | CVE-2026-97965, CVE-2026-97978, CVE-2026-97988, CVE-2026-97990, CVE-2026-97992, CVE-2026-97994, CVE-2026-98019, CVE-2026-98026, CVE-2026-98033, CVE-2026-98034, CVE-2026-98041, CVE-2026-98043, CVE-2026-98056, CVE-2026-98058, CVE-2026-98067 |
| W | Same packages | CVE-2026-98079, CVE-2026-98081, CVE-2026-98085, CVE-2026-98087, CVE-2026-98097, CVE-2026-98099, CVE-2026-98101, CVE-2026-98102, CVE-2026-98114, CVE-2026-98124, CVE-2026-98125, CVE-2026-98126, CVE-2026-98127, CVE-2026-98131, CVE-2026-98142 |
| W | Same packages | CVE-2026-98148, CVE-2026-98156, CVE-2026-98161, CVE-2026-98162, CVE-2026-98269, CVE-2026-98271, CVE-2026-98273, CVE-2026-98279, CVE-2026-98284, CVE-2026-98286, CVE-2026-98288, CVE-2026-98292, CVE-2026-98294, CVE-2026-98295, CVE-2026-98309 |
| W | Same packages | CVE-2026-98313, CVE-2026-98327, CVE-2026-98330, CVE-2026-98333, CVE-2026-98335, CVE-2026-98341, CVE-2026-98355, CVE-2026-98365, CVE-2026-98401, CVE-2026-98403, CVE-2026-98420, CVE-2026-98471, CVE-2026-98508, CVE-2026-98556, CVE-2026-98558 |
| W | Same packages | CVE-2026-98565, CVE-2026-98589, CVE-2026-98620, CVE-2026-98634, CVE-2026-98652, CVE-2026-98737, CVE-2026-98740, CVE-2026-98789, CVE-2026-98792, CVE-2026-98795, CVE-2026-98796, CVE-2026-98797, CVE-2026-98799, CVE-2026-98800, CVE-2026-98801 |
| W | Same packages | CVE-2026-98803, CVE-2026-98807, CVE-2026-98808, CVE-2026-98810, CVE-2026-98814, CVE-2026-98815, CVE-2026-98816, CVE-2026-98820, CVE-2026-98822, CVE-2026-98824, CVE-2026-98826, CVE-2026-98827, CVE-2026-98829, CVE-2026-98839, CVE-2026-98875 |
| W | Same packages | CVE-2026-98878, CVE-2026-98880, CVE-2026-98882, CVE-2026-98883, CVE-2026-98894, CVE-2026-98895, CVE-2026-98897, CVE-2026-98901, CVE-2026-98903, CVE-2026-98904, CVE-2026-98905, CVE-2026-98906, CVE-2026-98914, CVE-2026-98916, CVE-2026-98917 |
| W | Same packages | CVE-2026-98924, CVE-2026-98926, CVE-2026-98930, CVE-2026-98932, CVE-2026-98942, CVE-2026-98945, CVE-2026-98946, CVE-2026-98954, CVE-2026-98957, CVE-2026-98972, CVE-2026-98975, CVE-2026-98983, CVE-2026-99124, CVE-2026-99126, CVE-2026-99133 |
| W | Same packages | CVE-2026-99211, CVE-2026-99215, CVE-2026-99285, CVE-2026-99294, CVE-2026-99342, CVE-2026-99360, CVE-2026-99369, CVE-2026-99380, CVE-2026-99444, CVE-2026-99464, CVE-2026-99482, CVE-2026-99493, CVE-2026-99495, CVE-2026-99522, CVE-2026-99570 |
| W | Same packages | CVE-2026-99571, CVE-2026-99576, CVE-2026-99586, CVE-2026-99676, CVE-2026-99725, CVE-2026-99768, CVE-2026-99792, CVE-2026-99823, CVE-2026-99860, CVE-2026-99874, CVE-2026-99932, CVE-2026-99934, CVE-2026-99975 |

</details>

<details>
<summary>Low · open</summary>

| Scope | Packages | Advisory IDs |
|---|---|---|
| H | `bsdutils@1:2.38.1-5+deb12u3`, `libblkid1@2.38.1-5+deb12u3`, `libmount1@2.38.1-5+deb12u3`, `libsmartcols1@2.38.1-5+deb12u3`, `libuuid1@2.38.1-5+deb12u3`, `mount@2.38.1-5+deb12u3`, `util-linux-extra@2.38.1-5+deb12u3`, `util-linux@2.38.1-5+deb12u3` | CVE-2022-0563, CVE-2025-14104, CVE-2026-53615 |
| H | `libc-bin@2.36-9+deb12u14`, `libc6@2.36-9+deb12u14` | CVE-2010-4756, CVE-2018-20796, CVE-2019-1010022, CVE-2019-1010023, CVE-2019-1010024, CVE-2019-1010025, CVE-2019-9192, CVE-2026-100290, CVE-2026-126765, CVE-2026-97399 |
| HW | `apt@2.6.2`, `libapt-pkg6.0@2.6.2` | CVE-2011-3374 |
| HW | `bash@5.2.15-2+b13` | TEMP-0841856-B18BAF |
| HW | `coreutils@9.1-1` | CVE-2016-2781, CVE-2017-18018, CVE-2025-5278, CVE-2026-56391, CVE-2026-56392 |
| HW | `dash@0.5.12-2` | CVE-2026-102473, CVE-2026-102474 |
| HW | `diffutils@1:3.8-4` | CVE-2026-53910 |
| HW | `fast-uri@3.1.5` | CVE-2026-110095, CVE-2026-110725 |
| HW | `gcc-12-base@12.2.0-14+deb12u1`, `libgcc-s1@12.2.0-14+deb12u1`, `libstdc++6@12.2.0-14+deb12u1` | CVE-2022-27943, CVE-2026-115456 |
| HW | `gpgv@2.2.40-1.1+deb12u2` | CVE-2022-3219, CVE-2026-105712, CVE-2026-57062 |
| HW | `hono@4.12.33` | CVE-2026-126359, CVE-2026-154431, CVE-2026-71849 |
| HW | `libgcrypt20@1.10.1-3+deb12u1` | CVE-2018-6829, CVE-2024-2236 |
| HW | `libgnutls30@3.7.9-2+deb12u7` | CVE-2011-3389, CVE-2026-67693, CVE-2026-88647, CVE-2026-88648, CVE-2026-95184, CVE-2026-95210 |
| HW | `libpam-modules-bin@1.5.2-6+deb12u2`, `libpam-modules@1.5.2-6+deb12u2`, `libpam-runtime@1.5.2-6+deb12u2`, `libpam0g@1.5.2-6+deb12u2` | CVE-2026-137898 |
| HW | `libsystemd0@252.39-1~deb12u2`, `libudev1@252.39-1~deb12u2` | CVE-2013-4392, CVE-2023-31437, CVE-2023-31438, CVE-2023-31439 |
| HW | `libtasn1-6@4.19.0-2+deb12u1` | CVE-2025-13151 |
| HW | `libtinfo6@6.4-4`, `ncurses-base@6.4-4`, `ncurses-bin@6.4-4` | CVE-2025-6141 |
| HW | `login@1:4.13+dfsg1-1+deb12u2`, `passwd@1:4.13+dfsg1-1+deb12u2` | CVE-2007-5686, CVE-2024-56433, TEMP-0628843-DBAD28 |
| HW | `node-forge@1.4.0` | CVE-2026-118774, CVE-2026-118775, CVE-2026-118776, CVE-2026-118780, CVE-2026-118781, CVE-2026-125335, CVE-2026-140099 |
| HW | `perl-base@5.36.0-7+deb12u4` | CVE-2011-4116, CVE-2023-31486 |
| HW | `postcss-selector-parser@7.1.1` | CVE-2026-9358 |
| HW | `sudo@1.9.13p3-1+deb12u4` | CVE-2005-1119, CVE-2023-42465, CVE-2026-82474 |
| HW | `sysvinit-utils@3.06-4` | TEMP-0517018-A83CE6 |
| HW | `tar@1.34+dfsg-1.2+deb12u1` | CVE-2005-2541, TEMP-0290435-0B57B5 |
| L | `dompurify@3.4.8` | GHSA-c2j3-45gr-mqc4, GHSA-cg2g-xh64-v4q7, GHSA-mrv2-3pqr-j5jr, GHSA-vxr8-fq34-vvx9 |
| L | `electron@34.5.8` | GHSA-3qxv-5xgr-q7w9, GHSA-8x5q-pvf5-64mp, GHSA-9899-m83m-qhpj, GHSA-98mx-cjp9-gchm, GHSA-f37v-82c4-4x64, GHSA-h3v5-h239-pg29, GHSA-jfqx-fxh3-c62j, GHSA-pfmc-3mgc-p6fp, GHSA-x8rc-wpg4-grpf |
| L | `esbuild@0.27.7` | GHSA-g7r4-m6w7-qqqr |
| L | `fast-uri@3.1.5` | GHSA-333x-w4r6-6crp, GHSA-xhq7-xmqj-769h |
| L | `hono@4.12.33` | GHSA-3gg2-335m-rxc6, GHSA-79qm-7rj5-m7r9, GHSA-fchq-xxfc-3c5m |
| L | `katex@0.16.47` | GHSA-238p-pmpm-9mq7 |
| L | `markdown-it@10.0.0` | GHSA-vfgh-jcmw-g37q |
| L | `mermaid@11.16.0` | GHSA-c4c3-pg64-4m4v |
| L | `node-forge@1.4.0` | GHSA-2vgq-wchc-25w7, GHSA-4487-j8r4-4g2f, GHSA-4642-5mcj-2rqw, GHSA-6889-vf6x-f3g5, GHSA-9wg5-mj3p-v49q, GHSA-h6cr-wjv9-3cpp, GHSA-w73w-hhm4-q25p |
| L | `undici@5.29.0` | GHSA-35p6-xmwp-9g52, GHSA-g8m3-5g58-fq7m, GHSA-r53p-7pc4-xj5r |
| L | `undici@6.28.0` | GHSA-r53p-7pc4-xj5r |
| L | `vite@6.4.3` | GHSA-9jrq-w75r-8gcw |
| W | `binutils-aarch64-linux-gnu@2.40-2`, `binutils-common@2.40-2`, `binutils@2.40-2`, `libbinutils@2.40-2`, `libctf-nobfd0@2.40-2`, `libctf0@2.40-2`, `libgprofng0@2.40-2` | CVE-2017-13716, CVE-2018-20673, CVE-2018-20712, CVE-2018-9996, CVE-2021-32256, CVE-2023-1972, CVE-2024-53589, CVE-2024-57360, CVE-2025-0840, CVE-2025-11081, CVE-2025-11082, CVE-2025-11083, CVE-2025-11412, CVE-2025-11413, CVE-2025-11414 |
| W | Same packages | CVE-2025-1147, CVE-2025-1148, CVE-2025-1149, CVE-2025-11494, CVE-2025-11495, CVE-2025-1150, CVE-2025-1151, CVE-2025-1152, CVE-2025-1153, CVE-2025-1176, CVE-2025-1178, CVE-2025-1179, CVE-2025-1180, CVE-2025-1181, CVE-2025-1182 |
| W | Same packages | CVE-2025-11839, CVE-2025-11840, CVE-2025-3198, CVE-2025-5244, CVE-2025-5245, CVE-2025-66861, CVE-2025-66862, CVE-2025-66863, CVE-2025-66864, CVE-2025-66865, CVE-2025-66866, CVE-2025-69644, CVE-2025-69645, CVE-2025-69646, CVE-2025-69647 |
| W | Same packages | CVE-2025-69648, CVE-2025-69649, CVE-2025-69650, CVE-2025-69651, CVE-2025-69652, CVE-2025-7545, CVE-2025-7546, CVE-2025-8224, CVE-2025-8225, CVE-2026-140038, CVE-2026-15003, CVE-2026-18220, CVE-2026-19548, CVE-2026-3441, CVE-2026-3442 |
| W | Same packages | CVE-2026-4647, CVE-2026-6844, CVE-2026-6845, CVE-2026-6846, CVE-2026-90801, CVE-2026-90802, CVE-2026-90803, CVE-2026-90804, CVE-2026-90828, CVE-2026-90829, CVE-2026-90830, CVE-2026-90831, CVE-2026-91779, CVE-2026-91780, CVE-2026-91781 |
| W | Same packages | CVE-2026-91782 |
| W | `bsdutils@1:2.38.1-5+deb12u4`, `libblkid1@2.38.1-5+deb12u4`, `libmount1@2.38.1-5+deb12u4`, `libsmartcols1@2.38.1-5+deb12u4`, `libuuid1@2.38.1-5+deb12u4`, `mount@2.38.1-5+deb12u4`, `util-linux-extra@2.38.1-5+deb12u4`, `util-linux@2.38.1-5+deb12u4` | CVE-2022-0563, CVE-2025-14104 |
| W | `cpp-12@12.2.0-14+deb12u1`, `g++-12@12.2.0-14+deb12u1`, `gcc-12@12.2.0-14+deb12u1`, `libasan8@12.2.0-14+deb12u1`, `libatomic1@12.2.0-14+deb12u1`, `libcc1-0@12.2.0-14+deb12u1`, `libgcc-12-dev@12.2.0-14+deb12u1`, `libgomp1@12.2.0-14+deb12u1`, `libhwasan0@12.2.0-14+deb12u1`, `libitm1@12.2.0-14+deb12u1`, `liblsan0@12.2.0-14+deb12u1`, `libstdc++-12-dev@12.2.0-14+deb12u1`, `libtsan2@12.2.0-14+deb12u1`, `libubsan1@12.2.0-14+deb12u1` | CVE-2022-27943, CVE-2026-115456 |
| W | `curl@7.88.1-10+deb12u15`, `libcurl3-gnutls@7.88.1-10+deb12u15`, `libcurl4@7.88.1-10+deb12u15` | CVE-2024-2379, CVE-2025-0725, CVE-2025-10966, CVE-2025-14017, CVE-2025-15079, CVE-2025-15224, CVE-2026-107928, CVE-2026-111482, CVE-2026-111951, CVE-2026-115528, CVE-2026-124334, CVE-2026-13608, CVE-2026-18924, CVE-2026-80230, CVE-2026-82209 |
| W | Same packages | CVE-2026-86409, CVE-2026-86410, CVE-2026-86414, CVE-2026-87862, CVE-2026-87863, CVE-2026-87864, CVE-2026-87865, CVE-2026-87866, CVE-2026-92389, CVE-2026-92390, CVE-2026-92391, CVE-2026-94266, CVE-2026-9547 |
| W | `git-man@1:2.39.5-0+deb12u3`, `git@1:2.39.5-0+deb12u3` | CVE-2018-1000021, CVE-2022-24975, CVE-2024-52005 |
| W | `iputils-ping@3:20221126-1+deb12u1` | CVE-2025-47268 |
| W | `libc-bin@2.36-9+deb12u15`, `libc-dev-bin@2.36-9+deb12u15`, `libc6-dev@2.36-9+deb12u15`, `libc6@2.36-9+deb12u15` | CVE-2010-4756, CVE-2018-20796, CVE-2019-1010022, CVE-2019-1010023, CVE-2019-1010024, CVE-2019-1010025, CVE-2019-9192, CVE-2026-100290, CVE-2026-97399 |
| W | `libexpat1@2.5.0-1+deb12u6` | CVE-2023-52426 |
| W | `libgssapi-krb5-2@1.20.1-2+deb12u5`, `libk5crypto3@1.20.1-2+deb12u5`, `libkrb5-3@1.20.1-2+deb12u5`, `libkrb5support0@1.20.1-2+deb12u5` | CVE-2018-5709, CVE-2024-26458, CVE-2024-26461, CVE-2026-11850 |
| W | `libldap-2.5-0@2.5.13+dfsg-5` | CVE-2015-3276, CVE-2017-14159, CVE-2017-17740, CVE-2020-15719, CVE-2026-22185 |
| W | `libncursesw6@6.4-4` | CVE-2025-6141 |
| W | `libperl5.36@5.36.0-7+deb12u4`, `perl-modules-5.36@5.36.0-7+deb12u4`, `perl@5.36.0-7+deb12u4` | CVE-2011-4116, CVE-2023-31486 |
| W | `libproc2-0@2:4.0.2-3`, `procps@2:4.0.2-3` | CVE-2023-4016 |
| W | `libpython3.11-minimal@3.11.2-6+deb12u9`, `libpython3.11-stdlib@3.11.2-6+deb12u9`, `python3.11-minimal@3.11.2-6+deb12u9`, `python3.11@3.11.2-6+deb12u9` | CVE-2026-115557, CVE-2026-115559, CVE-2026-12003, CVE-2026-3479, CVE-2026-6879 |
| W | `libsasl2-2@2.1.28+dfsg-10+deb12u1`, `libsasl2-modules-db@2.1.28+dfsg-10+deb12u1` | CVE-2026-129483 |
| W | `libsqlite3-0@3.40.1-2+deb12u2` | CVE-2021-45346, CVE-2025-29088, CVE-2025-70873, CVE-2026-119377 |
| W | `libssl3@3.0.22-1~deb12u2`, `openssl@3.0.22-1~deb12u2` | CVE-2025-27587, CVE-2026-107493, CVE-2026-120666, CVE-2026-121481 |
| W | `libxtables12@1.8.9-2` | CVE-2012-2663 |
| W | `linux-libc-dev@6.1.195-1` | CVE-2004-0230, CVE-2005-3660, CVE-2007-3719, CVE-2008-2544, CVE-2008-4609, CVE-2010-4563, CVE-2010-5321, CVE-2011-4915, CVE-2011-4916, CVE-2011-4917, CVE-2012-4542, CVE-2014-9892, CVE-2014-9900, CVE-2015-2877, CVE-2016-10723 |
| W | Same packages | CVE-2016-8660, CVE-2017-0630, CVE-2017-13693, CVE-2017-13694, CVE-2018-1121, CVE-2018-12928, CVE-2018-17977, CVE-2019-11191, CVE-2019-12378, CVE-2019-12379, CVE-2019-12380, CVE-2019-12381, CVE-2019-12382, CVE-2019-12455, CVE-2019-12456 |
| W | Same packages | CVE-2019-16229, CVE-2019-16230, CVE-2019-16231, CVE-2019-16232, CVE-2019-16233, CVE-2019-16234, CVE-2019-19070, CVE-2019-19378, CVE-2020-11725, CVE-2020-35501, CVE-2021-26934, CVE-2021-3714, CVE-2022-0400, CVE-2022-1247, CVE-2022-25265 |
| W | Same packages | CVE-2022-2961, CVE-2022-3238, CVE-2022-41848, CVE-2022-44032, CVE-2022-44033, CVE-2022-44034, CVE-2022-4543, CVE-2022-45884, CVE-2022-45885, CVE-2023-23039, CVE-2023-26242, CVE-2023-31081, CVE-2023-31085, CVE-2023-3640, CVE-2023-39191 |
| W | Same packages | CVE-2023-4134, CVE-2023-54030, CVE-2023-54088, CVE-2024-0564, CVE-2024-25742, CVE-2024-26672, CVE-2024-26757, CVE-2024-26758, CVE-2024-26768, CVE-2024-26890, CVE-2024-35843, CVE-2024-40918, CVE-2024-42155, CVE-2024-50057, CVE-2024-50211 |
| W | Same packages | CVE-2025-39990, CVE-2025-40025, CVE-2025-40266, CVE-2025-40303, CVE-2025-68334, CVE-2025-68781, CVE-2026-138841, CVE-2026-139071, CVE-2026-139079, CVE-2026-139104, CVE-2026-139553, CVE-2026-139759, CVE-2026-142815, CVE-2026-143397, CVE-2026-146009 |
| W | Same packages | CVE-2026-146011, CVE-2026-146076, CVE-2026-146089, CVE-2026-146095, CVE-2026-146125, CVE-2026-146137, CVE-2026-146157, CVE-2026-146162, CVE-2026-146277, CVE-2026-146297, CVE-2026-146298, CVE-2026-146395, CVE-2026-156708, CVE-2026-157501, CVE-2026-157514 |
| W | Same packages | CVE-2026-31536, CVE-2026-68337, CVE-2026-68412, CVE-2026-72376, CVE-2026-74374, CVE-2026-74536, CVE-2026-74653, CVE-2026-80704, CVE-2026-80820, CVE-2026-89862, CVE-2026-89955, CVE-2026-89958, CVE-2026-90119, CVE-2026-90389, CVE-2026-92493 |
| W | Same packages | CVE-2026-93072, CVE-2026-93216, CVE-2026-97424, CVE-2026-97984, CVE-2026-97985, CVE-2026-97989, CVE-2026-97997, CVE-2026-98003, CVE-2026-98021, CVE-2026-98044, CVE-2026-98073, CVE-2026-98285, CVE-2026-98289, CVE-2026-98304, CVE-2026-98307 |
| W | Same packages | CVE-2026-98317, CVE-2026-98321, CVE-2026-98329, CVE-2026-98332, CVE-2026-98334, CVE-2026-98337, CVE-2026-98338, CVE-2026-98389, CVE-2026-98393, CVE-2026-98394, CVE-2026-98399, CVE-2026-98400, CVE-2026-98424, CVE-2026-98425, CVE-2026-98436 |
| W | Same packages | CVE-2026-98509, CVE-2026-98551, CVE-2026-98628, CVE-2026-98802, CVE-2026-98874, CVE-2026-98908, CVE-2026-98910, CVE-2026-98929, CVE-2026-98937, CVE-2026-98947, CVE-2026-98966, CVE-2026-98996, CVE-2026-99191, CVE-2026-99381, CVE-2026-99908 |
| W | Same packages | CVE-2026-99973, TEMP-0000000-F7A20F |
| W | `patch@2.7.6-7+deb12u1` | CVE-2010-4651, CVE-2018-6951, CVE-2018-6952, CVE-2021-45261, CVE-2026-56288, CVE-2026-56289 |

</details>

<details>
<summary>Unknown · open</summary>

| Scope | Packages | Advisory IDs |
|---|---|---|
| HW | `liblzma5@5.4.1-1+deb12u2` | TEMP-0000000-071C74, TEMP-0000000-6EAC3E, TEMP-0000000-BA0480 |
| HW | `libseccomp2@2.5.4-1+deb12u1` | TEMP-0000000-402D17, TEMP-0000000-414660, TEMP-0000000-43231F, TEMP-0000000-AE2C66, TEMP-0000000-ED49F3, TEMP-0000000-F88C7E, TEMP-0000000-FCA4C0 |
| HW | `sudo@1.9.13p3-1+deb12u4` | TEMP-0000000-E665C4 |
| L | `dompurify@3.4.8` | GHSA-6688-9rhm-gjv2, GHSA-c6gr-qvv4-5v3f |
| W | `libsqlite3-0@3.40.1-2+deb12u2` | CVE-2026-156327, CVE-2026-156328, CVE-2026-156329, CVE-2026-156330, CVE-2026-156331, CVE-2026-156332, CVE-2026-156333, CVE-2026-156334, CVE-2026-156335 |
| W | `linux-libc-dev@6.1.195-1` | CVE-2026-146300, CVE-2026-146301, CVE-2026-146302, CVE-2026-146311, CVE-2026-146312, CVE-2026-146313, CVE-2026-146314, CVE-2026-146315, CVE-2026-146316, CVE-2026-146317, CVE-2026-146318, CVE-2026-146320, CVE-2026-146321, CVE-2026-146323, CVE-2026-146324 |
| W | Same packages | CVE-2026-146328, CVE-2026-146329, CVE-2026-146331, CVE-2026-146332, CVE-2026-146333, CVE-2026-146334, CVE-2026-146335, CVE-2026-146336, CVE-2026-146337, CVE-2026-146338, CVE-2026-146345, CVE-2026-146346, CVE-2026-146347, CVE-2026-146348, CVE-2026-146349 |
| W | Same packages | CVE-2026-146350, CVE-2026-146351, CVE-2026-146352, CVE-2026-146353, CVE-2026-146354, CVE-2026-146355, CVE-2026-146356, CVE-2026-146357, CVE-2026-146359, CVE-2026-146366, CVE-2026-146368, CVE-2026-146369, CVE-2026-146370, CVE-2026-146372, CVE-2026-146373 |
| W | Same packages | CVE-2026-146374, CVE-2026-146375, CVE-2026-146376, CVE-2026-146377, CVE-2026-146378, CVE-2026-146379, CVE-2026-146380, CVE-2026-146382, CVE-2026-146383, CVE-2026-146384, CVE-2026-146385, CVE-2026-146386, CVE-2026-146387, CVE-2026-146388, CVE-2026-146390 |
| W | Same packages | CVE-2026-146391, CVE-2026-146393, CVE-2026-156709, CVE-2026-156712, CVE-2026-156715, CVE-2026-156716, CVE-2026-156717, CVE-2026-156718, CVE-2026-156719, CVE-2026-156720, CVE-2026-156721, CVE-2026-156722, CVE-2026-156723, CVE-2026-156724, CVE-2026-156725 |
| W | Same packages | CVE-2026-156726, CVE-2026-156727, CVE-2026-156733, CVE-2026-156734, CVE-2026-156735, CVE-2026-156736, CVE-2026-156737, CVE-2026-156738, CVE-2026-156739, CVE-2026-156742, CVE-2026-156743, CVE-2026-156744, CVE-2026-156746, CVE-2026-156747, CVE-2026-156748 |
| W | Same packages | CVE-2026-156749, CVE-2026-156750, CVE-2026-156751, CVE-2026-156753, CVE-2026-156755, CVE-2026-156756, CVE-2026-157350, CVE-2026-157353, CVE-2026-157354, CVE-2026-157355, CVE-2026-157356, CVE-2026-157367, CVE-2026-157370, CVE-2026-157373, CVE-2026-157374 |
| W | Same packages | CVE-2026-157377, CVE-2026-157378, CVE-2026-157380, CVE-2026-157384, CVE-2026-157392, CVE-2026-157410, CVE-2026-157411, CVE-2026-157413, CVE-2026-157416, CVE-2026-157417, CVE-2026-157418, CVE-2026-157419, CVE-2026-157420, CVE-2026-157425, CVE-2026-157426 |
| W | Same packages | CVE-2026-157427, CVE-2026-157428, CVE-2026-157430, CVE-2026-157432, CVE-2026-157433, CVE-2026-157434, CVE-2026-157437, CVE-2026-157440, CVE-2026-157441, CVE-2026-157442, CVE-2026-157443, CVE-2026-157444, CVE-2026-157445, CVE-2026-157446, CVE-2026-157447 |
| W | Same packages | CVE-2026-157448, CVE-2026-157449, CVE-2026-157456, CVE-2026-157461, CVE-2026-157463, CVE-2026-157464, CVE-2026-157465, CVE-2026-157466, CVE-2026-157468, CVE-2026-157469, CVE-2026-157480, CVE-2026-157485, CVE-2026-157486, CVE-2026-157487, CVE-2026-157488 |
| W | Same packages | CVE-2026-157490, CVE-2026-157491, CVE-2026-157492, CVE-2026-157493, CVE-2026-157494, CVE-2026-157495, CVE-2026-157498, CVE-2026-157500, CVE-2026-157503, CVE-2026-157504, CVE-2026-157505, CVE-2026-157506, CVE-2026-157507, CVE-2026-157508, CVE-2026-157510 |
| W | Same packages | CVE-2026-157512, CVE-2026-157513, CVE-2026-157515, CVE-2026-157519, CVE-2026-157521, CVE-2026-157523, CVE-2026-157524, CVE-2026-157525, CVE-2026-157527, CVE-2026-157528, CVE-2026-157529, CVE-2026-157530, CVE-2026-157531, CVE-2026-157533, CVE-2026-157536 |
| W | Same packages | CVE-2026-157539, CVE-2026-157540, CVE-2026-157541, CVE-2026-157544, CVE-2026-157545, CVE-2026-157547, CVE-2026-157548, CVE-2026-157549, CVE-2026-157551, CVE-2026-157553, CVE-2026-157555, CVE-2026-157556, CVE-2026-157557, CVE-2026-157558, CVE-2026-157561 |
| W | Same packages | CVE-2026-157562, CVE-2026-157566, CVE-2026-157567, CVE-2026-157568, CVE-2026-157569, CVE-2026-157572, CVE-2026-157573, CVE-2026-157574, CVE-2026-157575, CVE-2026-157576, CVE-2026-157579, CVE-2026-157580, CVE-2026-157582, CVE-2026-157583, CVE-2026-157584 |
| W | Same packages | CVE-2026-157585, CVE-2026-157586, CVE-2026-157587, CVE-2026-157588, CVE-2026-157589, CVE-2026-157590, CVE-2026-157591, CVE-2026-157592, CVE-2026-157593, CVE-2026-157594, CVE-2026-157598, CVE-2026-157599, CVE-2026-157600, CVE-2026-157601, CVE-2026-157603 |
| W | Same packages | CVE-2026-157604, CVE-2026-157606, CVE-2026-157607, CVE-2026-157608, CVE-2026-157614, CVE-2026-157615, CVE-2026-157617, CVE-2026-157618, CVE-2026-157620, CVE-2026-157621, CVE-2026-157622, CVE-2026-157625, CVE-2026-157626, CVE-2026-157627, CVE-2026-157628 |
| W | Same packages | CVE-2026-157629, CVE-2026-157630, CVE-2026-157632, CVE-2026-157633, CVE-2026-157634, CVE-2026-157635, CVE-2026-157636, CVE-2026-157638, CVE-2026-157640, CVE-2026-157641, CVE-2026-157642, CVE-2026-157644, CVE-2026-157647, CVE-2026-157648, CVE-2026-157649 |
| W | Same packages | CVE-2026-157650, CVE-2026-157651, CVE-2026-157652, CVE-2026-157653, CVE-2026-157654, CVE-2026-157655, CVE-2026-157656, CVE-2026-157659, CVE-2026-157660, CVE-2026-157661, CVE-2026-157662, CVE-2026-157663, CVE-2026-157664, CVE-2026-157665, CVE-2026-157666 |
| W | Same packages | CVE-2026-157667, CVE-2026-157671, CVE-2026-157674, CVE-2026-157675, CVE-2026-157676, CVE-2026-157677, CVE-2026-157678, CVE-2026-157680, CVE-2026-157681, CVE-2026-157685, CVE-2026-157690, CVE-2026-157693 |
| W | `xz-utils@5.4.1-1+deb12u2` | TEMP-0000000-071C74, TEMP-0000000-6EAC3E, TEMP-0000000-BA0480 |

</details>
