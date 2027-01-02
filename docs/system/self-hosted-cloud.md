# Self-hosted cloud workspaces

**Status: approved 2026-12-14.** Proposed 2026-12-13. The person took every recommendation in §15 (decided 2026-12-14). Code slices start from S1. Nothing here has been deployed or billed.

**Amendment proposed 2026-12-15: workspaces on Fly Sprites (§21).** The person decided to move cloud workspaces from Fly Machines to Sprites. §21 holds phase 0's evidence and the design: the cloud host stays a Machine, workspaces become Sprites, the transport becomes a public pinned endpoint, and the S2 and S4 checklists are remapped. Sections 1–20 still describe the Machines provider until §21 is approved.

Product words follow [glossary.md](glossary.md). Related: [architecture.md](architecture.md) (phone remote, MCP over HTTP, the MCP edge), [safety.md](safety.md) (the autonomy dial, secrets), [deploy.md](deploy.md) (Sideboard's relay and edge), [../self-hosted-relay.md](../self-hosted-relay.md).

## The model: one workspace, mirrored

**The person's direction, 2026-12-24; design only.** "the idea for sideboard is that agents, orchestrators and workspaces are neither local or cloud, the chats and workspaces are mirrors and the tooling changes per interface. The cloud really only leads when the makebook is offline".

- **A workspace and a chat exist once.** The Mac has a copy and, with a cloud host, the person's cloud has one. Neither is a "local" or a "cloud" kind.
- **A Mac leads a workspace while it is online:** the one the person last worked on it from. The cloud leads only when that Mac is offline. One side writes at a time.
- **What an agent can do depends on where it is running at that moment.** Mac-only work waits.
- **With no cloud host, nothing changes** and nothing is sent.

§25 is the mechanism (files, sessions, who leads), §26 what the cloud side can and cannot do, and §26.5 the slices. **Reading the rest:** in §1–§24, "cloud workspace" and "workspace machine" mean the machine that runs a workspace's cloud copy while the cloud needs one. It is not a second sort of workspace.

## 1. Decision

**What the stack is.** A person deploys **cloud workspaces, plus their connections to third-party services**, into their **own** cloud account as one unit:
- one `sideboard cloud` CLI;
- one `stack.toml`;
- one Sideboard release;
- one Settings → Cloud page.

Fly.io is the first provider, behind a provider interface. A hosted tier later runs the same stack in Sideboard's account. That is a deployment choice, not a fork.

**What it is not.** The **relay** (phone, accounts) and the **MCP edge** (#578) are not part of the stack. They stay separate services, hosted by Sideboard by default and self-hostable on their own. The stack relies on them through the interfaces in §5.

**The stack has two pieces:**

| Piece | Count | What it is |
|---|---|---|
| **Cloud host** | One per person, always on (shared-cpu-1x 256 MB, $2.34 a month with its volume) | A headless Sideboard host that signs in to the existing relay like a Mac. It holds the **vault**, runs the **#579 broker and MCP proxy**, and **creates, wakes and stops one Fly Machine per cloud workspace** through the Fly Machines API, with a token scoped to the workspaces app. It is the only stack device the relay sees. |
| **Workspace machines** | One per cloud workspace, on demand | The checkout, the harness, and a single-workspace Sideboard host. Agents, terminals, run scripts, diffs and Proof run on the same machine, as they do on a Mac. A workspace machine has **no vault**. It gets only what its project allows, per launch, from the cloud host. It stops when idle. |

**Why this shape.** Core assumes a host and its agents run on one machine. A single-workspace host on each machine keeps that assumption.

The cloud host fronts those machines. It forwards each workspace's operations over an outbound connection that the machine opens, and it keeps a row (title, state, pending ask header) for stopped ones. That means:
- the relay sees one device, not one per workspace;
- clients pin one key;
- the board gains one host, "Cloud" (roadmap 6.1 with two hosts);
- stopped workspaces stay on the board and in Needs you;
- workspace machines need no route to the relay.

Rejected alternatives:
- **Every workspace machine on the relay as its own device:** more relay changes, N keys to pin, clients merging N hosts.
- **A cloud host that runs agents on bare machines:** remote execution would be needed under every core path that touches the agent.
- **The Mac driving cloud machines:** stops when the laptop closes.

**How it compares with Orca's Cloud VM**, an experimental, per-provider `orca.yaml` recipe plus lifecycle scripts that the person writes. Here the stack is specified once in core, and a provider implements a few primitives (§12).

**Addendum, proposed 2026-12-14** (§17–§20):
- **AI assistants with the Mac off.** The cloud host serves its own MCP connector at its own `m-…` address through the edge, off by default. A child process with no authority does TLS and parsing. The trusted host decides scope and project on every call. Responses have fixed shapes per scope, and no transcripts reach assistants before S4. Consent and destructive actions are signed by the phone over the exact request. A cloud-woken Lead turn gets cloud-only tools (§17, slice S3b).
- **Information flow.** Each kind of state has one canonical home. The desktop catches up from a hash-chained journal (generation, `seq` and hash cursors, and consistent snapshots), after the log, attestation and audit steps. Every change carries an `opId` with a durable receipt at its owner. Approvals are retried only as the same signature within the same boot and expiry, and are reconciled before saying anything (§18).
- **The S1 wire contract** (journal, receipts, log kinds, admission, approval payloads, capabilities) is §19.1.
- **Fork to cloud** (§20) is replaced by the mirror: the workspace is already there, unpushed work included (§25).

**Security in one paragraph** (details in §2):
- A compromised relay can deny service and see metadata. It cannot receive secrets or act on workspaces.
- A prompt-injected agent reaches one repo and its own project's allowed keys, not the person's whole user account as on a Mac.
- Until slice S4, those keys sit in the agent's environment, can be sent to any public host (the web is open, decided 2026-12-24), and may persist on the live volume. That is weaker than Claude Code on the web or Codex Cloud, and S4 and S5 are not built (S4's GitHub half is built, §16). Cloud workspaces are not hidden behind a preview switch all the same (decided 2026-12-24, §15.5). Until S4, a launch releases only cloud-only, revocable keys, takes no workspace snapshots, and never suspends.
- From S4, API keys are swapped in at a proxy, bound to one credential field of one authenticated host, and never reach the machine. A Claude `setup-token` and per-machine harness logins remain real values, under preview's rules.
- No credential is ever written to a snapshotted volume, because Fly snapshots cannot be deleted on demand. A rollback of the cloud host cannot reopen access on its own: after any boot it holds until one of the person's devices attests the current revocation log, and the relay's copy can only add revocations. The one gap, stated in §2.7: a malicious relay plus the revoking device offline can delay a revocation.

## 2. Threat model

Every threat below has an **owner slice** that must pass its acceptance checklist (§16), or is an **accepted risk** with the reason. Peer and vendor facts were read 2026-12-13.

### 2.1 Assets and adversaries

**Assets:**
- The vault: API keys, OAuth grants, project env, the GitHub credential.
- Workspace code and transcripts.
- The ability to push, merge, post or call tools as the person.
- The person's Fly bill.
- Their vendor accounts.

**Adversaries, most likely first:**
1. A **prompt-injected agent** inside one workspace: a malicious issue, README, dependency, web page or MCP tool result.
2. A **malicious or compromised relay** (Sideboard's or self-hosted), or an attacker on the path.
3. **One compromised workspace** trying to reach others, the cloud host or Fly.
4. A **bug in the cloud host** reachable from a workspace (the router, the proxy).
5. **Fly**, or anyone holding the person's Fly account.
6. A **lost or stolen phone or Mac**.
7. **Supply chain**: a compromised base image or dependency.

Vendor enforcement of plan terms is listed separately (T7). It is a risk to the account, not a security threat.

### 2.2 Threats, owners and accepted risks

| ID | Threat | Owner | Requirement or reason accepted |
|---|---|---|---|
| T1 | The relay impersonates the cloud host to receive pushed secrets | **S1** | The identity key is checked out of band: a code is shown in `deploy` output and in Needs you (§2.3) |
| T1b | The relay impersonates the owner (a client) to control the cloud host | **S1** | A one-time owner secret is delivered through Fly, not the relay |
| T1c | Replay or reordering of E2E messages | **S1** | Per-message counters within a session, fresh keys per session |
| T1e | A returning client is impersonated, a stale client list is replayed, a removed client keeps its session, or the bootstrap secret is reused | **S1** | Proof of possession of the enrolled key every session, a signed and versioned client list, immediate removal, no plaintext operations, and bootstrap consumption owned by the CLI and kept durably (§2.3) |
| T1d | The relay denies service, delays a revoke, sees metadata | **Accepted** | Any relay can drop traffic. Vendor-side revocation is the backstop for a delayed revoke. Metadata is listed in §2.3 |
| T2 | A workspace reaches another workspace, the cloud host (beyond 8791), other apps in the org, or Fly's API | **S2** | Custom private network, nftables on both sides, credentials on every request, no Fly credential on any machine (§2.4) |
| T2b | A local-root exploit in one workspace removes that machine's outbound rules | **Accepted** | The other side's inbound drop and the credential check on 8791 still hold. A separate Fly org is offered as the stronger option |
| T3 | An over-privileged or long-lived Fly token, or runaway spend | **S2** | App-scoped token tested against the host app; 90-day expiry and rotation; admission with reservations; time from Fly's events; an on-machine lease that stops machines when the host cannot reach Fly. The overrun bound is stated (§2.4) |
| T3b | A compromised cloud host spends up to Fly's own limits within the workspaces app | **Accepted** | Caps live in the cloud host, and we found no hard spend cap in Fly's docs. Recommend a billing alert and a card limit. The hosted tier enforces caps outside the tenant |
| T3c | The token can also exec into workspace machines | **Accepted until Fly offers a narrower caveat** | The cloud host can already reach those machines |
| T3d | Deploy tokens can manage the org's WireGuard tunnels, so a stolen host token might reach the org's private network, and a peer it creates might outlive the token | **S2** (verify, including peer survival and removal); **accepted** unless the stack has its own org | Fly: org-wide features "like managing WireGuard tunnels" are accessible to deploy tokens. The default is a dedicated Fly org for the stack; S2 records what the token can reach |
| T3e | A workspace process uses Fly's local Machines API socket (`/.fly/api`), which needs no token, to suspend itself or change its metadata | **S2** | The socket is hidden from every uid except root (§2.4) |
| T4 | The harness credential and CLI keys in the agent's env are exfiltrated by prompt injection, to any public host | **Accepted (decided 2026-12-24)**; **S4** narrows GitHub | The web is open (§2.5), so nothing on the network stops the send. What limits it: cloud-only spend-capped keys, per-project release, and revoking at the vendor. S4's placeholders would keep a key off the machine; only the GitHub token's is being built |
| T4c | Real values from the environment persist: the agent copies them into `/work` or a transcript, or a suspend saves them in memory and on the rootfs | **Accepted for preview (S2–S3)**, with containment; **S2** disables suspend | Workspace snapshots are off in preview, so nothing is snapshotted. Values copied to the live volume or a transcript last until archive, and vendor revocation is the containment. Only keys marked cloud-only and revocable can be released in preview. Suspend is refused while a machine holds any real credential (§2.5) |
| T4b | Exfiltration of code and files: to any public server, or through GitHub, a package publish or a model call | **Accepted (decided 2026-12-24)** | The web is open (§2.5). Private, link-local and metadata addresses stay blocked, every host reached is audited, and S4 limits the GitHub App to one repo. The audit shows where, not what |
| T5 | MCP tokens used outside their project, or destructive tools called without a person | **S3** | Per-launch, project-bound bearers; per-server tool lists; `mcp-write` Ask (§2.6) |
| T5b | Tool results carry indirect prompt injection | **Accepted** | Content is untrusted input; the proxy does not clean it |
| T5c | An approval is replayed or reused for another operation (another PR, a moved head, other tool arguments), replayed after a host restart or restore, or the head moves between the proxy's check and GitHub's merge | **S4** (GitHub), **S3** (MCP) | Device-signed approvals cover the exact operation and target and **the host's current boot**, expire after 10 minutes, and are single-use within that boot. Only immediate merges are allowed, and each carries GitHub's own head precondition (§2.5) |
| T6 | The cloud host is compromised or exposed | **S1** | Outbound only, no public ports, vault encrypted at rest, hash-chained audit log copied to clients, "Lock my cloud" (§2.7) |
| T6b | Fly, or anyone with the Fly account, reads the vault and its key | **Accepted** | Any cloud provider can. Recommend 2FA or SSO on Fly and no other org members. KMS on AWS later narrows this |
| T6c | A compromised cloud host ignores "Lock my cloud" | **Accepted** | The relay forgets the device independently, and Lock reports a relay-confirmed disconnect separately from a host-confirmed lock. Containment then rests on the vendor-revocation checklist and rotating the Fly token and vault key |
| T6d | A rollback of the cloud host (an upgrade rollback, a volume snapshot restore, or an attacker with the Fly account) revives a revoked secret, a removed client, a consumed bootstrap secret, a spent nonce, an unlocked state, or used budget | **S1** (design and crash tests); **S5** (verify) | A grow-only revocation log signed by the person's devices, merged by set union, plus a host ledger. Both are copied to the relay and to clients. After every boot the host holds until a client attests freshness, and the relay can only add revocations (§2.7). Accepted gap: a malicious relay plus the revoking device offline can delay a revocation |
| T6e | Snapshots keep data after revoke, archive or Lock, including on a volume that held raw preview credentials before its project moved to S4 (Fly snapshots cannot be deleted on demand, and a deleted volume can be restored from its snapshots) | **S2** | No credential is ever written to a snapshotted volume: launch env stays in memory, and harness logins live in tmpfs. Workspace snapshots are off through S3, then at most one idle-stop snapshot with 1-day retention. Host snapshots hold only the encrypted vault, and rotating the vault key makes them unreadable (§7). That is the Fly Machines host: on Sprites the vault key is on the host’s own disk, so a copy of the disk holds it too (§21) |
| T7 | Plan terms for subscription credentials (account action) | **Accepted, non-security**; S2 shows the warning | §8 |
| T8 | A lost phone or Mac keeps access | **S1** | Owner-signed client list; forgetting a device removes it at the cloud host |
| T9 | The router sends one workspace's operations or launch env to another, or a workspace writes or reads data on the cloud host | **S2** | Every forwarded operation and env request is checked against the connection's machine and project. The cloud host stores no workspace data: there is no git or file endpoint on 8791, and recovery uses Fly volume snapshots, not a mirror (§7) |
| T10 | A compromised image or dependency | **S5** (scan); **S1** (pinning) | Image digests pinned per release (S1); image and dependency scan before go-live (S5) |
| T11 | A compromised or malicious assistant (or its vendor account) uses a valid grant | **S3b**; residue **accepted** | Scopes and projects checked by the host on every call; transcripts unavailable before S4; caps; audit; revoke from the phone. **Accepted:** anything inside the granted scope |
| T11b | Prompt injection through assistant input, including through a queued turn | **S3b** (gates) | Grants nothing, no git-button expansion, device-signed approvals for exact requests. It can send out what the turn can read (T4) |
| T11c | Token theft at the edge or in transit | **S3b** | TLS ends on the cloud host and the edge sees ciphertext. Tokens are opaque, resource-bound and hashed, with 1-hour access tokens. **Accepted:** theft at the vendor, or by a compromised child (§17.1) |
| T11d | The connector child is compromised | **S3b** | No authority in the child, which runs in a clean environment with no handles, an edge credential for its one name only, and a host decision on every call. **Accepted:** reading tokens in transit and impersonating the address until the certificate is revoked |
| T11e | A host rollback revives a revoked connector | **S1** (R3); **S3b**; **S5** (verify) | `revoke-connector` applied in hold before any OAuth or tool path |
| T11f | An assistant answers or forges an approval | **S3b** | Device signatures over exact payloads, signed denies, atomic first answer. "Phone-only" is enforced as "not the owner Mac's key". **Accepted:** the owner Mac can add a client key (`add-client`) that then approves, because the owner is the root of trust |
| T11g | The public MCP address is a new inbound path to the cloud host | **S3b**; **accepted** with mitigations | Off by default, outbound-dialed tunnel, #566's unauthenticated-endpoint limits, a child with no authority, counted in the S5 review |
| T11h | Chat content or credentials reach the assistant vendor through metadata or status responses | **S3b** | Fixed response shapes per scope, status-only `wait_for_turn`, no transcripts before S4 or from tainted workspaces. **Accepted:** titles and branch names as bounded metadata |
| T11i | Cloud content reaches the Mac Lead and borrows its local authority, or a cloud-woken turn carries local context out | **S3b** | Structured facts only in the digest. **Changed 2026-12-24 (§26.3):** the Lead may read its own cloud workers, and their finishing or blocking wakes it (restated for the mirror in §26.3). **Accepted:** instructions planted in a repo or web page such a chat read can reach the Lead, which can act on the Mac, also while the person is not watching. Events of every other chat wake only a separate cloud companion session with its own seed, cloud-only inventory, empty working directory and cloud-only tools, and local actions from them need the person. From F11 the cloud side has no call into the Mac, but its text is in the history the Mac's Lead loads (T14b) |
| T11j | After Lock, the assistant address stays reachable through a still-valid edge tunnel | **Accepted**, bounded | At most 10 minutes (the edge credential's lifetime) and only with a frozen or compromised host. The phone reports the exact time |
| T11k | An agent on the Mac with a shell uses the Mac’s device signing key to answer a cloud ask or give another signed approval | **F2** (noted); **unscheduled** | **Accepted (decided 2026-12-25).** The gap predates F2 and affects every signed approval, and a Mac agent with the person’s shell already holds most of their power. Option, not scheduled: Touch ID for each approval, maybe only for high-risk ones such as land and merge (§26.1) |
| T12 | A client acts on a stale view: it answers an ask already answered elsewhere, approves an outdated head, or sends to an archived chat | **S2** | The host checks, not the client's freshness. The first valid answer wins, approvals are bound to the head and the boot, and sends to archived chats are refused (§18.4) |
| T12b | The relay drops, delays or reorders catch-up pages | **S1** | Pages travel inside E2E with per-frame counters, so a gap closes the session. Resume continues from the `(gen, seq, hash)` cursor. **Accepted:** delay, shown as "Last synced" |
| T12c | An approval made while offline is delivered late, after a host restart, or twice | **S1** | Approvals are bound to the boot and expire after 10 minutes. Only the same signature is retried, and the receipt returns the recorded outcome without running it again (§18.3) |
| T12d | Mac workspace content reaches the cloud host | **F12** (reversed) | **Reversed by the mirror (§26.9, T19):** mirrored projects send chats, files, sessions and env. A project kept on this Mac, and a stack before F12, send nothing (S2 check 38) |
| T12e | The journal exposes titles and previews on the cloud host | **Accepted** | The same trust as the cloud host, which already holds the vault. Transcripts are never in the journal, and neither is what a cloud turn asks its person, the words of a note left for the Mac, what an approval card says about a call, merge or archive, or an undelivered first message (§26.1). nor a chat's auto title, which is a message's opening. A title someone gave a chat or workspace is, including one the phone takes from a new chat's first line |
| T12f | A restored host reuses journal sequence numbers, so a client skips or misapplies events | **S1** (R1) | A cursor is `(gen, seq, hash)` over a hash-chained journal. A mismatch means a snapshot. Source event ids are deduplicated and their gaps reconciled (§18.2) |
| T12g | A lost acknowledgement leads to a duplicate effect, or a false "didn't reach" | **S1** (R2); **S2** | Durable receipts at the effect owner, `op-status` reconciliation, `forwarded` and `unknown` states for external effects, idempotent creates through a Fly label |
| T12h | Security state depends on the application feed: missed audit entries, or attestation blocked by the journal | **S1** (R1) | Log merge, attestation and audit run before the journal, independently, with an explicit `audit-gap` |
| T12i | Host-loss recovery admits work while the old host, its address or its outbox can still act, re-adopts an unverified machine, or destroys the evidence it needs | **S1** (R7); **S2** (`--recover`) | Collect, verify and preserve the log and ledger before fencing. Fence (destroy, revoke the token, final `lock`, tombstone). Re-adopt only from a verified inventory. If the chain is unavailable or diverged, quarantine everything for the person to review |
| T12k | The outbox becomes a second credential store | **S1** (R2) | Versioned references only, rebuilt from the vault or the phone's secure storage. No values or value hashes at rest. S1 canary check |
| T12l | A restored or rewritten audit chain is accepted as a retention gap | **S1** (R1) | A permanent hash spine. A gap needs a spine match. Shorter or diverged chains are an `audit-chain-break`, and the session stays restricted until the person decides |
| T12j | Archive deletes a transcript that no device kept | **S2** | The volume is deleted only after a device's durable receipt of the chat record |
| T13 | The two copies of a branch overwrite each other's commits | **F14** | Neither side force-pushes. A pre-push check refuses a push whose remote head is not an ancestor of the pushed commit (§20.4). Diverged commits are kept on a second branch (§25.1) |
| T13c | A PR's text, a repo file or a web page carries prompt injection from one side to the other | **Accepted**, as any repo content (adversary 1) | §26.9 |
| T19–T19g | What mirroring adds: everything up to the cloud, and cloud-written code, files and sessions back to the Mac | **F12**, **F14**, **F15**, **F11** | §26.9 |
| T14 | Mirrored history and memory, which quote work and any printed secret, are read from the cloud host or the Fly account | **F12** | Encrypted like the vault; the person is told before the first upload (or, when the Lead turns it on, confirms its card and is told then, 2026-12-27, §25.7); Lock and Remove delete the cloud copy. **Accepted:** whoever controls the Fly account or the host can read it (T19) |
| T14a | The Mac and the cloud both act as the Lead | **F11** | One lease with a rising number; the host refuses an old one; actions recorded before Sideboard's tools act; with the Mac silent the cloud holds risky actions. **Accepted:** a shell command cut off by sleep, and what an offline Mac does with its own internet access |
| T14b | Text planted in something the cloud side read reaches the Mac's Lead through the shared history or memory, and it acts with its shell and files | **F11** | The cloud side has no call into the Mac; cloud text is labeled; memory changes made there show with Undo. **Accepted** |
| T14c | A compromised cloud host writes into the history or the queue the Mac fetches | **F11** | The queue starts a turn only from a device-signed message of the person, once. History from the cloud is labeled. **Not prevented:** a model may still follow it |
| T14d | With the Mac silent, the cloud side gets a worker to do what it may not do itself | **F11** | The host holds the launch of every turn that side starts: asks before non-read-only MCP calls, a GitHub token that may push and open a PR but whose other writes the proxy refuses (§25.3), no steer. **Accepted:** raw keys in the workspace and the open web, so a shell can post or deploy; turns already running |
| T14f | Planted text makes the cloud side write through a shared connector | **F11** | With the Mac silent, every call not declared read-only is held; otherwise destructive calls ask; audit; per-server off switch. **Residue:** a write not called destructive runs unasked after a clean release, and the read-only claim is the server's |
| T14g | Planted text makes the cloud side send parts of the Lead's history, secrets included, out in a web fetch | **F11** | Web fetch is on and the web is open, as on every machine (§2.5); private and control addresses blocked. **Accepted (decided 2026-12-24):** nothing stops the send |
| T14e | An outside assistant's text reaches the one Lead, which can act on the Mac, or its cloud workspace passes for the Lead's | **C2**, **F11** | **Accepted (decided 2026-12-24):** assistants may write to the Lead, and into chats it may read. Its messages are marked, never count as the person's, and cannot answer an approval. The desktop records who asked for a cloud workspace; only the verified Lead is Lead-started, and assistant-started chats are never read |
| T15 | Names, branches, states and questions of the person's work are read from the cloud host or the Fly account | **F12** | A project kept on this Mac sends nothing; deleted with archive, delete and Lock. The mirror sends far more than these (T19) |
| T15a | A queued message or answer for an offline Mac is forged, replayed, sent by a removed phone, or lands on a changed question | **F12** | Signed by the phone and checked by the Mac, or by the host for one the cloud runs (§25.3); once by id; removed devices dropped; an answer is bound to its question; over 24 hours asks. **Accepted:** a compromised host can show a false directory, or delay or drop an item |

### 2.3 T1 Pairing in detail (S1)

- **The cloud host proves itself out of band.**
  - The cloud host generates its identity keypair at first boot. The private half never leaves it: it is stored on its volume, encrypted with the vault key.
  - `sideboard cloud deploy` reads the public key **over Fly's Machines API**, not the relay. It runs `cat /data/identity.pub` with the exec endpoint (`POST /v1/apps/<name>-host/machines/<id>/exec`, what `fly machine exec` calls), authenticated with the person's own Fly login token, over TLS to Fly. It reads the bytes exec returns. It does not use logs, which are a shared stream the host itself writes to.
  - From those bytes `deploy` prints a 16-character code derived from the key's SHA-256, for example `Approve when your Mac shows 7KQ2-M9XF-3HTA-P4WD`. `sideboard cloud status` re-reads and re-checks the key the same way.
  - **The gate is an automatic comparison on the deploying Mac.** The CLI hands the key it read through exec to the desktop on the same Mac, over a local channel (no relay). The desktop compares it, byte for byte, with the key that arrived **through the relay**.
    - If they differ, Approve is refused and the mismatch is audited, whatever the person taps.
    - If they match, Approve is enabled.
    - `deploy --re-pair` on another Mac does the same on that Mac.
  - **The code is informational.** `deploy` prints it, and Needs you shows the code computed from the relay's key, so a person can see a substitution and later devices can be checked by eye. It is not what the gate depends on.
  - **Before the first approval, any other device only sees information.** A phone, or a Mac that did not run `deploy`, shows an information-only row ("Your cloud host is waiting for approval on the Mac that deployed it") with no Approve button.
- **The owner proves itself to the cloud host.**
  - `deploy` generates a one-time owner secret on the Mac and sets it as a Fly secret on the host app. The Mac keeps its copy only in `~/.sideboard/cloud/state.json` (0600). The secret never travels through the relay or to any other device.
  - The first client must prove it knows that secret inside the E2E handshake (an HMAC over the handshake transcript). So **the first approval must come from the Mac that ran `deploy`**. A phone cannot be the first approver: it has neither the secret nor a Fly login.
  - **If that Mac is offline or lost before approving,** the cloud host stays unapproved. It holds no person-level secrets (§6.1), refuses every client operation, and creates no machines; `status` shows "waiting for approval". Anyone who can log in to the Fly account can run `sideboard cloud deploy --re-pair` from another Mac. That generates a new owner secret on that Mac and replaces the Fly secret (the host restarts to read it), so the old secret no longer works. The new Mac then approves after the same code check.
  - After approval, the cloud host records the owner's public key, unsets the owner secret (`fly secrets unset`), and the Mac deletes its copy.
  - Phones are added by the owner signing their keys, and removed the same way. The cloud host accepts only clients on that signed list.
- **Returning clients prove possession of their enrolled key every session.**
  - Each enrolled client (the owner Mac, phones the owner added) has a long-term signing key. Every E2E session starts with fresh ephemeral keys on both sides. The client signs the handshake transcript (both ephemeral keys, both nonces, the cloud host's identity key, the session's direction) with its enrolled key, and the cloud host signs the same transcript with its identity key.
  - A session token, a captured handshake or a stolen ciphertext stream is not enough to open a session. Possession of the enrolled private key is.
  - Messages inside a session carry a strictly increasing counter in the authenticated data. A replayed, dropped-then-reinserted or reordered message fails and closes the session.
- **The client list comes from the revocation log** (§2.7), a grow-only set of device-signed entries.
  - A client is enrolled while it has an `add-client` entry (signed by the owner) and no `remove-client`. Because the set only grows, no replay of an old copy can bring back a removed client. An "older list" simply lacks entries that the merge already has.
  - **Removal is immediate.** When the cloud host merges a `remove-client`, it closes that client's live sessions at once and refuses its next handshake. S1 measures the time.
- **No plaintext cloud operations.** The cloud host accepts no operation outside an authenticated E2E session: not a status query, not a wake, not a revoke. The relay sees only that a device is online. The only unauthenticated message the cloud host handles is the handshake's first frame.
- **Bootstrap-secret cleanup belongs to the deploying CLI, and consumption is durable.**
  - The cloud host cannot unset its own Fly secrets (it holds no token for its own app), so cleanup is the CLI's job.
  - The owner binding is final only at an off-host commit point: the relay's acknowledgement of the owner Mac's signed `owner-bound` entry. Until then the host serves nothing but the binding. The CLI unsets the Fly secret only after the commit (§2.7). If the CLI stops before the unset, the next `sideboard cloud status` or `deploy` sees the consumed marker and finishes it. That step is idempotent.
- **From the app's setup button (§24, D11, decided 2026-12-24),** a matching comparison approves by itself, with no tap. A mismatch is still refused and audited, and a deploy from the CLI still asks.
- **The one-time secret push** (§6.2) is encrypted to the pinned key. The relay carries ciphertext.
- **What a relay can still do:**
  - drop, delay or refuse traffic;
  - sign the cloud device out;
  - refuse enrollment;
  - delay a revoke sent from the phone;
  - see that the account has a cloud host, when clients connect, their IP addresses, and message sizes and timing.

  It **cannot** read or change messages, pose as the cloud host or a client, receive secrets, or act on workspaces.

### 2.4 T2, T3 and T9: isolation, the Fly token and caps in detail (S2)

- **Network.**
  - Both apps (`<name>-host` and `<name>-workspaces`) are created on a dedicated Fly custom private network (`fly apps create --network <name>-cloud`). Fly: "Apps on separate 6PNs can never communicate unless explicitly configured to do so" ([custom private networks](https://docs.fly.io/networking/custom-private-networks)).
  - The **cloud host** has no Fly `[services]` and no public IPv4 or IPv6, so it has no public port. On the private network it accepts only TCP **8791**.
  - A **workspace machine** accepts **no** inbound connections on the private network. Its private destinations are the cloud host's 8791 and **one exception: Fly's internal DNS resolver (`fdaa::3`, port 53, UDP and TCP)**. Both are allowed **only for uids `sideboard` and `egress`**. Fly's internal API (`_api.internal`) and every other private address are blocked.
  - **Uid `agent` reaches nothing on the network directly.** Its only destinations are two loopback addresses owned by uid `egress`: the stub resolver and the transparent proxy (§2.5). MCP and, from S4, secret-bearing hosts reach 8791 through that proxy. The agent never connects to 8791 itself.
  - **Accepted:** the resolver answers `.internal` names, so a workspace host can learn app and machine names on its network. That is metadata only.
  - The workspace host **dials out** to 8791, and the cloud host sends operations back over that connection, so it never connects in.
  - Rules are installed by root before anything else starts. Uids `sideboard` (the workspace host), `agent` (harnesses, terminals, run scripts) and `egress` (the egress proxy) cannot change them.
  - **Fly's local Machines API socket is hidden.**
    - Every Fly Machine has a Unix socket at `/.fly/api` that reaches the Machines API **without a token**. Fly documents it for a machine suspending itself: "if you're just suspending *your own* machine, you can skip the token and hit the `/.fly/api` Unix socket directly" ([suspend and resume](https://docs.fly.io/reference/suspend-resume)). Fly does not document its full scope or a way to turn it off.
    - The entrypoint, as root, sets the socket to mode 0600 owned by root. It also starts the workspace host and everything it spawns in a mount namespace where `/.fly` is an empty tmpfs.
    - No uid other than root can reach it. The cloud host, which holds the scoped token, is the only thing that stops, starts or suspends a workspace.
- **The workspace authenticates the cloud host before sending anything on 8791.**
  - 8791 is TLS, with the cloud host's identity key as the server key. The cloud host's public key is pinned in the workspace at create time, delivered in the Machines API `files` field next to the machine token.
  - The workspace host and the egress proxy verify that pin before they send the machine token, a launch bearer, an audit event or any request byte. A mismatch closes the connection and is logged locally.
  - So a process that answers on the cloud host's private address, or a spoofed one, receives nothing.
- **Credentials on 8791.** Every request carries either the machine token (control channel, launch env) or a per-launch bearer (MCP, and from S4 secret injection). Both are sent only after the cloud host's pinned key is verified (above).
  - The source address is checked against the machine's private IP from the Machines API, as a second factor only. Fly's docs do not say whether private addresses can be spoofed.
  - The machine token is generated by the cloud host and delivered in the Machines API `files` field. The router binds each connection to one machine and one project (T9).
  - **The whole surface of 8791 is fixed:**
    - the control channel (operations, ready, idle report);
    - the launch-env fetch;
    - append-only audit events, which the cloud host tags with the connection's machine id;
    - the MCP proxy (S3);
    - the secret-injection proxy (S4).

    There is no git, file or blob endpoint, so a workspace has nowhere on the cloud host to write data, and nothing of another workspace's to read.
- **No Fly credential on a workspace machine.**
  - No Fly secrets on the workspaces app: Fly injects app secrets "as environment variables at runtime on every Machine belonging to that Fly App" ([secrets](https://docs.fly.io/apps/secrets)).
  - No flyctl config in the image.
- **The token.** `fly tokens create deploy -a <name>-workspaces --expiry 2160h`. Fly: "App-scoped tokens are limited to managing a single app and its resources" ([tokens](https://docs.fly.io/security/tokens)). It is a Fly secret on the host app only.
  - **Expiry and rotation.** Fly's default lifetime is "20 years (175200h0m0s)". The stack uses 90 days.
    - `status` and Settings → Cloud warn 14 days before expiry.
    - `sideboard cloud rotate fly-token` (on the Mac, with the person's Fly login) creates a new token, sets it, and revokes the old one with `fly tokens revoke`.
    - An expired token fails closed: the cloud host cannot start or create machines and raises Needs you.
  - **WireGuard reach (T3d).** Fly says org-wide features "like managing WireGuard tunnels" are accessible to deploy tokens. A stolen host token might therefore be able to create a WireGuard peer on the org's network.
    - `init` defaults to a **dedicated Fly org** for the stack, so that network holds only the stack. Using an existing org is allowed, and `init` states this risk before proceeding.
    - S2 tests and records whether the token can create a peer and what that peer can reach.
    - **Peer removal.**
      - **In the dedicated stack org** (the default), any peer is unexpected, because the cloud host never needs one. `sideboard cloud status` flags every peer (`fly wireguard list`). Lock's checklist and the incident checklist remove them all (`fly wireguard remove`, with the person's Fly login on the Mac; a phone cannot).
      - **In an existing org,** peers that are not the stack's are left alone. `status` lists the peers, and the checklists ask the person to pick the ones to remove. There is never a blanket removal outside the dedicated org.
      - S2 records whether a peer created with the workspaces-app token survives revoking that token, and checks that removing the peer cuts its access.
- **Caps.** The cloud host enforces these before every Machines API call:
  - `max_running` (6, raised from 3 on 2026-12-28; up to 20 on Machines and 10 on Sprites);
  - `max_machines` (10, including stopped ones);
  - allowed sizes only (no performance or GPU sizes);
  - `max_machine_hours` (300 a month, with Needs you at 80%);
  - `max_creates_per_hour` (6).

  A refusal is audited and raised in Needs you.
- **Caps hold under concurrency, across restarts, and without Fly's API. Or the bound is stated.**
  - **Admission with reservations.** Every start and create goes through one serialized admission step in the cloud host. It counts `started` machines, plus `starting` machines, plus **reservations** for admitted starts that have not reached `started` yet. It records a reservation in the ledger, then calls `start` or `create`. A reservation is released when the machine reaches `started`, or fails to. So ten simultaneous wakes can never put more than `max_running` machines in `started`, even when starts are slow.
  - **Time from Fly's events, not samples.** Metered time is computed from each machine's state-transition events in the Machines API (start, stop, suspend, exit, with timestamps): the sum of `started` intervals. The 60-second tick only triggers a recompute. The ledger checkpoints the last event per machine. After a host restart or restore, the host recomputes from events since the latest checkpoint in the longest ledger chain it can get (hold, §2.7), so a gap in the host's own life is still counted.
  - **Unknown is treated as running.**
    - If a `start` or `create` call times out or returns an ambiguous answer, its reservation is kept until a Machines API read shows the machine's actual state. A machine stuck in `starting` keeps its slot.
    - If a machine's event history is missing or has a gap the host cannot explain, the host renews **no** leases until usage is reconciled. The leases then run out, and machines stop on their own.
  - **Budget.** At 80% of `max_machine_hours`, Needs you. At 100%, an emergency stop: every running machine is stopped, mid-turn ("Monthly machine-hour budget reached"), and nothing starts until the person raises the budget or the month turns.
  - **The fallback when the cloud host cannot reach Fly** (token expired, Machines API down, cloud host down or in hold) is a **lease enforced on each machine**:
    - A workspace machine runs only while it holds a lease from the cloud host. The lease lasts 5 minutes and is renewed every minute over 8791, and only while the budget allows.
    - A root watchdog in the machine ends every process and exits PID 1 when the lease runs out. With `restart: no`, the machine stops. No API call or token is needed.
    - This still works with the token expired, the API down, or the cloud host frozen.
  - **The bound.** While the cloud host is honest, spend past the budget is at most `max_running` × (lease length + one minute). With the defaults that is 6 × 6 = 36 machine-minutes. A compromised cloud host can renew leases and create machines up to Fly's own limits (T3b, accepted).
- **No spend cap at Fly.** We found no official Fly spend cap. A Fly community reply offers refunds for mistakes rather than a cap ([community](https://community.fly.io/t/set-a-billing-cap/24810)). The caps above are therefore the control, and T3b stands.

### 2.5 T4 Keys in the agent's environment in detail (S2 mitigations, S4 fix)

- **The risk.** Through S3, a launch's env holds real values: the harness API key, the project's CLI keys and env, and the GitHub credential. A prompt-injected agent can read them and send them to any host it can reach, or use them in place.

  That is the Mac's exposure today, but unattended. A preview switch hid cloud workspaces for this reason until the person dropped it on 2026-12-24 (§15.5); the exposure stands until S4, and with the web open (below) the person accepted it.
- **What S2 does:**
  - **The public web is open (decided 2026-12-24).** The person: "it should not have tight web access". A cloud agent reaches public web hosts as an agent on the Mac does. **There is no default allowlist.** The person had been told the risk: **a planted instruction can send out their sign-ins, keys and code, including the year-long Claude token. Accepted (T4).** Built: the allowlist is gone from the code. A stack or workspace set up by an earlier release keeps its list until its host and workspace image run this one.
  - **Traffic still passes through the proxy, in transparent mode,** for the audit log, the GitHub limits and the address blocks.
    - **Stub resolver.** `/etc/resolv.conf` points at `127.0.0.53`, a stub resolver run by uid `egress`. It answers every A query with one sentinel address (`127.10.0.1`). AAAA gets an empty answer, and every other record type is refused. It forwards nothing.
    - **Transparent proxy.** The proxy (uid `egress`) listens on `127.10.0.1:443` and `:80`. On 443 it reads the TLS ClientHello's SNI, and on 80 the `Host` header, resolves the real address itself through `fdaa::3`, and splices the bytes through. In S2 it does not terminate TLS, so certificates are verified end to end.
    - **Audit.** Every host reached is recorded as `ws-egress-allowed`, once every 10 minutes for each host and port, so a package install does not flood the log. Every refusal is recorded.
    - **Why transparent rather than explicit proxy env** (`HTTPS_PROXY`, `ALL_PROXY`, `NODE_USE_ENV_PROXY=1`): some clients ignore proxy variables, and the firewall would drop them. Anything that does DNS and then TLS with SNI runs unchanged. The cost is a stub resolver and SNI parsing, which `edge/sni.ts` already does.
    - **What is still refused.** A connection with no SNI, a direct connection to an IP address, ports other than 80 and 443 (git over SSH included: use HTTPS), UDP and other resolvers. These are differences from the Mac (§26.4). For uid `agent` the nftables rules allow only `127.0.0.53:53` and `127.10.0.1:80/443`.
    - **Placeholders still need a CA in S4.** For the secret hosts the proxy hands the connection to the cloud host, which terminates TLS with the stack CA. The launch env sets the CA variables for that (`NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE`, `GIT_SSL_CAINFO`).
    - **The proxy never connects to private, link-local, metadata or reserved addresses.** It enforces this itself on both providers. On Sprites, Fly's proxy outside the VM looks each name up again after our check and refuses a private answer itself (measured 2026-12-25, §21.5).
      - After it resolves a name, it refuses the connection if any resolved address is in:
        - `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16` (link-local and cloud metadata), `172.16.0.0/12`, `192.0.0.0/24`, `192.168.0.0/16`, `198.18.0.0/15` (the Sprite control surface), `224.0.0.0/4`, `240.0.0.0/4`;
        - and for IPv6: `::/128`, `::1/128`, `::ffff:0:0/96` (checked as IPv4), `64:ff9b::/96`, `fc00::/7` (which includes Fly's `fdaa::/16` private network), `fe80::/10`, `ff00::/8`, and the forms that carry an IPv4 address inside them or are not public (`::/96`, `64:ff9b:1::/48`, `2002::/16`, `2001::/32`, `100::/64`, `fec0::/10`).
      - It connects to the address it checked (no second lookup), so DNS rebinding cannot swap in a private address between check and connect. On Fly Machines that is the whole path. On Sprites the platform's proxy makes a second lookup after ours and refuses a private answer, so a name that answers public to us and private to it is refused (measured, §21.5).
      - The one exception is `mcp.sideboard.internal` and, from S4, secret hosts. Those are not resolved at all: they are routed to the cloud host's pinned 8791.
    - **What the GitHub limits no longer cover.** They apply to requests that name a GitHub host. A personal GitHub token that is in a workspace works on GitHub directly: the agent connects under a public name of its own that points at GitHub's addresses (a wildcard DNS name such as one under sslip.io) and sends `Host: api.github.com` inside, and the proxy splices it like any other host (measured in the #694 review, on the Machines Docker fixture: GitHub answered from the API and from `git push`). **On Sprites that route was refused when tried:** on one Sprite (2026-12-25, §21.5) Fly's proxy refused the API request with `403 authority_sni_mismatch` (its `Host` differs from its TLS name), and `git push` the same way got a 403 whose reason was not captured. It can also send the token to another server. Either way the merge approval is skipped, and the audit log shows only the other name. Under the allowlist most such ways out were closed. **Decided 2026-12-24: GitHub tokens are left out of what is sent to a workspace (§25.5),** so this needs a token the filter missed, one already in the repository, or one typed into a chat. The GitHub App's own token is never on the machine, so it cannot be relayed. The direct route was **not put to the person in these words.**
    - **Settings.** `egress = "allowlist"` and `egress_allow` go. `egress = "none"` (only the harness API) stays a designed, unbuilt S4 option that a person could choose.
  - **Separate, spend-capped keys for cloud use.** The approval sheet recommends them and labels each key "cloud-only" or "shared with Mac":
    - an Anthropic Console workspace key with a monthly spend limit (per-workspace limits are documented; the API for them is in early-access preview, [spend limits](https://platform.claude.com/docs/en/api/beta/organization/spend_limits/set));
    - an OpenAI project key with "Enforce a hard limit" (OpenAI notes "Enforcement is not instantaneous", [spend limits](https://developers.openai.com/api/docs/guides/spend-limits));
    - a fine-grained GitHub token limited to the cloud repos. With the GitHub half of S4 (decided 2026-12-24, §24.2) the person's own GitHub App replaces a pasted token and the Mac's `gh` login.
  - **Per-project release.** The vault releases only what that project allows.
  - **Preview persistence is accepted, with containment (T4c).**
    - Real values in the environment can be copied by the agent into `/work`, into a transcript (which is mirrored to the person's devices on archive), or into a file the harness keeps.
    - The alternative, withholding real credentials until S4, would leave preview unable to run a real harness. So preview accepts this, under four conditions:
      1. **Only keys the person marks cloud-only and revocable** can be released in preview. A key shared with the Mac cannot. Project env files are the exception the person decided on 2026-12-24, with GitHub tokens and Fly and Sprites tokens left out (§25.5).
      2. **No workspace snapshots in preview.** Copied values stay on the live volume only, until archive destroys it.
      3. **No suspend while a machine holds any real credential.** Fly's suspend "save[s] its complete state, including memory, to persistent storage" and "**does not** reset the machine's `rootfs`" ([suspend and resume](https://docs.fly.io/reference/suspend-resume)). Workspaces stop instead, which resets the rootfs, and the agent cannot suspend itself (`/.fly/api` is hidden, §2.4).
      4. **Containment is vendor revocation.** Revoke and Lock always put revoking the key at the vendor first, and the keys are spend-capped.
- **The fix (S4): placeholder injection.**
  - The agent's env holds `sbx_secret_…` placeholders. When the transparent proxy sees the SNI of a host that carries a secret, it tunnels that connection to 8791, opening the tunnel with the current launch's bearer, which the agent never handles. The cloud host terminates TLS and swaps in the real value **for that host only**. Bulk package traffic keeps going straight out through the proxy.
  - GitHub moves to per-repo, one-hour GitHub App installation tokens, with default-branch deletion, force pushes, tag pushes and merges refused unless a device-signed grant exists (§4). Built 2026-12-24 (§16, "S4, the GitHub half").
  - `egress = "none"` (only the harness API, through the proxy, after setup) would match Codex Cloud (Legacy)'s default. It is an option, never the default, and is not being built.
  - **What S4 injection is bound to.** A secret rule names exactly one credential field for one authenticated upstream. The proxy swaps a placeholder only when every condition holds:
    - the agent's TLS SNI and the HTTP authority (`Host`, or HTTP/2 `:authority`) both equal the rule's host exactly, on port 443;
    - the cloud host's own upstream connection to that host verifies the certificate against the public roots, for that name;
    - the placeholder is the entire value of the rule's field (for example `x-api-key`, or the token in `Authorization: Bearer`). A placeholder anywhere else (another header, the query string, the body, a cookie) is sent unswapped and the attempt is audited.
  - **Authority changes are not followed.**
    - The proxy never follows redirects. A 3xx goes back to the client unchanged. If the client follows it, the request to the new host is a new request, checked against that host's rules; the original host's secret is never added to it.
    - HTTP/2 connection coalescing is refused: a request on the connection whose `:authority` differs from the SNI is rejected.
    - The upstream connection for a rule is opened per authority and is never reused for another.
  - **Device-signed approvals cover the exact operation.** A person's Merge or `mcp-write` answer (§4) is signed by their enrolled device key over a canonical payload, and the proxy checks every field:
    - **GitHub merge:** `{ kind: "merge", repo, pr, base, head_sha, method, workspace, boot, expires_at, nonce }`.
    - **MCP write:** `{ kind: "mcp-write", server_id, tool, args_sha256 (canonical JSON), workspace, launch, boot, expires_at, nonce }`.
    - **Every approval is bound to one boot of the cloud host.**
      - At each process start, the cloud host draws a random **boot nonce**. It keeps it only in memory and sends it, signed by its identity key, in every session handshake. The device puts it in the approval as `boot`.
      - The host accepts only approvals whose `boot` equals its current boot nonce. So **every outstanding approval becomes invalid on every boot**, whether a restart, a crash or a restore, spent or not.
      - A restored host has a new boot nonce. It cannot accept an approval signed before it started, whatever its ledger or the relay's copy says.
      - Within one boot, the nonce is single-use: the host records it as consumed, in memory and in its ledger for audit, before forwarding the call. A crash ends the boot, so there is nothing left to replay.
      - No off-host acknowledgement is needed before a destructive call, and none is required.
      - Expiry is 10 minutes. An ask still open when the host restarts is raised again in Needs you, under the new boot.
    - Any mismatch is refused and audited: another PR, a head moved since approval, another repo, different arguments, another tool or server, an expired or reused nonce, a key not on the client list.
    - **Only immediate merges, and GitHub enforces the head too, so a race cannot merge a different commit.** The proxy lets through only the two immediate merge routes, and each must carry GitHub's own head precondition set to the approved `head_sha`:
      - **REST** `PUT /repos/{o}/{r}/pulls/{n}/merge` with `sha` ("SHA that pull request head must match to allow merge"; a mismatch returns **409**);
      - **GraphQL** `mergePullRequest` with `expectedHeadOid` ("if omitted, no check is performed").

      `gh pr merge --match-head-commit <sha>` produces the second. The proxy refuses a merge that lacks the precondition or names a different SHA. It never adds one silently, because the call must say what the person approved.

      If the head moves after the proxy checks it, GitHub rejects the merge. Sources: [REST merge](https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request), [GraphQL pulls](https://docs.github.com/en/graphql/reference/pulls), [`gh pr merge`](https://cli.github.com/manual/gh_pr_merge).
    - **Deferred merges are refused.** These merge later, after the approval was checked, and GitHub's docs give no way to hold them to the approved target and head when they run:
      - `enablePullRequestAutoMerge` (what `gh pr merge --auto` calls): its `expectedHeadOid` is documented only as "The expected head OID of the pull request", with no statement that it is checked at merge time. And "Auto-merge is disabled if someone without write permissions pushes new changes to the head branch or switches the base branch", so a push by someone **with** write access leaves it on ([auto-merge](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/incorporating-changes-from-a-pull-request/automatically-merging-a-pull-request)).
      - `includeStack: true` on that mutation: "Enable auto-merge for this pull request and any eligible pull requests below it in the stack". That reaches pull requests the person did not approve.
      - `enqueuePullRequest`, and any merge on a branch that requires a merge queue: GitHub's merge-queue docs list removal reasons (failed checks, conflicts, a timeout, a manual removal), but not what happens when the head moves after queuing ([merge queue](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/incorporating-changes-from-a-pull-request/merging-a-pull-request-with-a-merge-queue)).

      A cloud workspace therefore cannot merge into a branch that requires a merge queue or auto-merge. The person merges those on GitHub. This is revisited only if GitHub documents a deferred route that checks the approved head and target when it executes. Turning auto-merge off and dequeuing (`disablePullRequestAutoMerge`, `dequeuePullRequest`) are allowed, because they only cancel. Any other mutation or bulk API that can merge is refused.
- **What S4 does not fix: real-value credentials.** These are per-machine harness logins (§6.3), the next step after API keys (§15, decided 2026-12-14), and a self-hosted Claude `setup-token` if a later decision ever allows one. The preview does not (§15: API keys, Bedrock or Vertex only). None can be swapped at a proxy without intermediating it (§8). After S4 they are still real values on the machine. Projects that use them keep preview's conditions after S4:
  - cloud-only and revocable only;
  - their volumes are tainted (§7): no snapshots and no suspend, for the life of the volume;
  - vendor revocation as the containment.

  This is one reason the preview uses API keys only.

### 2.6 T5 The MCP proxy in detail (S3)

- **Bearers.** As in #579 (merged, Mac-only): a random bearer per launch, stored hashed, bound to the project and to that launch's servers (`beginRegisteredMcpLaunch(repoRoot, serverIds)`). In a workspace, the agent's MCP config points at `http://mcp.sideboard.internal/mcp/<server-id>`. The stub resolves that name to the transparent proxy, which forwards it to the cloud host's 8791; the agent's bearer travels in the request unchanged.
  - Every request is checked: the launch is live, the server is enabled and in scope.
  - A disable, removal or re-scope aborts live streams (`sweepActive`).
  - OAuth tokens and header values never leave the cloud host.
- **Per-server tool lists.** Each server gets `all | allow [...] | deny [...]`. The proxy parses JSON-RPC: it filters `tools/list` results (JSON and SSE) and refuses `tools/call` for unlisted tools with an MCP error.
- **Destructive tools go through the autonomy dial.**
  - A new outbound kind, **`mcp-write`** (ask, allow or never, per project), defaults to **ask** in the cloud.
  - A tool is destructive if the person marked it, or if the server annotates `destructiveHint: true`. The person's marking is the authority, because annotations are the server's own claim.
  - Under ask, the proxy holds the call for up to 10 minutes and raises Needs you: "Allow `<tool>` on `<server>`?" with the arguments summarized.
  - Only a person's device-signed answer approves; an agent or orchestrator cannot. On timeout the agent gets an error.
  - The signed answer covers the exact call: server, tool, the SHA-256 of the canonical arguments, workspace and launch, the cloud host's current boot, a 10-minute expiry, and a single-use nonce (§2.5, T5c). A call whose arguments differ from the approved ones, or that was approved in an earlier boot, is refused.

### 2.7 T6 and T8 The cloud host in detail (S1)

- **Outbound only.** It dials the relay (WSS), the Fly Machines API, and vendor and MCP APIs. Its only listener is 8791 on the private network.
- **At rest.** The vault is a `secure-file.ts`-format file on its volume, encrypted with `SIDEBOARD_CLOUD_VAULT_KEY` from a Fly secret.
  - Encryption at rest protects against a lost volume or snapshot. It does **not** protect against Fly or the Fly account: Fly can read secrets, volumes and memory, and the account holder can `fly ssh console`.
  - Stated as accepted risk T6b.
- **Audit log.** Append-only JSONL on the volume, **hash-chained**. It records:
  - secrets pushed, synced, rotated, revoked, and released to a launch (name, workspace and launch; never the value);
  - MCP calls and `mcp-write` answers;
  - egress refusals;
  - every Machines API call and cap refusal;
  - client approvals and removals.

  It is bounded (§19.1 R1): the host keeps the newest 128 MiB of entries, counts what it drops, and rate limits the records a machine or a refused caller can add.

  The Mac and phone pull new entries whenever they connect and keep a copy, so a break in the chain shows.
- **Lock my cloud** (phone or Mac, one confirmed action):
  1. Adds a signed `lock` entry to the revocation log and stores it on the relay and on the device (§2.7, below).
  2. Tells the cloud host to stop every workspace machine, cancel launches, revoke OAuth grants upstream where the server supports RFC 7009, delete the vault, and stop answering.
  3. Tells the **relay** to forget the cloud device. This works even if the cloud host does not cooperate.
  4. Shows a checklist:
     - each key's vendor console link;
     - a vendor sign-out for each per-machine harness login;
     - for when the Mac is next open:
       - `sideboard cloud rotate vault-key`, which makes copies of the encrypted vault in host snapshots unreadable;
       - `sideboard cloud rotate fly-token`;
       - WireGuard peers (`fly wireguard list`, then `fly wireguard remove`): every peer in the dedicated stack org, or, in an existing org, only the ones the person picks.
- **Revocation, lock state and the client list survive a restore of the cloud host.** The cloud host's volume can be rolled back: by an upgrade that puts the old release back (§9.3), by restoring one of its Fly volume snapshots (which cannot be deleted on demand, §7), or by an attacker with the Fly account (T6b). The guarantee is stated narrowly below. Where it ends, vendor-side revocation is the backstop.
  - **Two records, two kinds of writer.**
    1. **The revocation log**, written only by the person's devices. It is a grow-only set of entries, each signed by the device that wrote it: `{ id, device, counter, kind, target, time }`.
       - The kinds are `add-client` and `owner-bound` (owner Mac only), `remove-client` (the owner Mac, or a client removing itself), `revoke-secret` (any enrolled client, giving the secret id and version) and `lock` (any enrolled client; Lock is final, and recovery is `destroy` and a new deploy).
       - `revoke-connector` (any enrolled client, target `{grantId}`: an AI assistant's connector grant id, §17.4 in the addendum) is a revocation like `revoke-secret`: once the host has applied it, no later removal takes it back. (Added 2026-12-14 in S1a, §19.1 R3.)
       - **Kinds from a later release.** A holder keeps, merges and syncs an entry of a kind it does not know when an enrolled device signed it. The kind must match `[a-z][a-z0-9-]{0,39}`, and its target must be a JSON object of at most 2 KB. The entry counts toward the effective hash but has no effect on the state. So a new kind needs no relay redeploy, and holders on different releases still agree on the hash. A later kind must therefore be one any enrolled client may write. A kind with stricter writer rules needs every holder to know it first. (Added 2026-12-14 in S1a, §19.1 R3.)
       - **A removed client's later entries do not count.** A `remove-client` entry names the removed device's highest `counter` that the remover had merged, **and the ids of that device's entries it had merged** (up to 4,096). Those entries are kept, revocations included. Any other entry by that device is rejected and audited, whatever counter it claims: a counter alone would let a removed (stolen) phone backdate a `lock` or `revoke-secret` below the cut. (Corrected 2026-12-14 in S1a.)
       - **A rejected entry has no effect.** A removal applies only if it counts itself when applied, owner removals first and then self-removals in counter order, so a removed phone cannot shrink what an earlier removal kept.
       - **Nothing applied is ever un-revoked.** When the cloud host puts a revocation or lock into effect, it records the entry id in its signed ledger (`applied`). Those entries stay in force for every holder that has the ledger, whatever a later removal from a stale copy lists. (Added 2026-12-14 after the S1a review.)
       - `counter` is each device's own monotonic counter.
       - The state is computed from the whole set: a client is enrolled if it has an `add-client` and no `remove-client`; a secret version is revoked if any `revoke-secret` names it; the host is locked if any `lock` exists.
       - **Merging is set union**, so concurrent updates from the Mac and the phone (one adds a phone while the other revokes a key, both offline) can never drop each other. Nothing can be un-revoked by a later write.
    2. **The host ledger**, written only by the cloud host, which signs each entry with its identity key. It is append-only and hash-chained, and holds the state no device signs:
       - spent approval nonces, within the current boot, kept for audit only;
       - metered machine time (§2.4);
       - which workspace volumes are tainted (§7);
       - machine inventory.
  - **Where copies live, outside the cloud host's volume:**
    - the relay stores both as opaque blobs per cloud device;
    - every enrolled client keeps the full log and the ledger's head (the owner Mac in `~/.sideboard/cloud/state.json`, phones in their store), merging what it sees.
    - The relay cannot forge either one, but it can serve a stale copy or none.
  - **The rule on the cloud host: the relay can add revocations, never reopen access.**
    - At every boot the host enters **hold**: it releases no launch env, opens no MCP session, starts no machine and runs no destructive call.
    - In hold it merges every copy it can get: its own, the relay's, and each connecting client's. It applies every revocation, removal and lock at once. For the ledger it takes the longest valid chain; two diverging chains keep it in hold and raise Needs you.
    - It **leaves hold only when an enrolled client attests freshness**. The client signs `{ host's boot nonce, hash of its merged log }` after merging its own copy, the relay's and the host's. A stale relay copy therefore never ends hold by itself. A phone or Mac that is online does this automatically, with no tap.
    - A client whose log lacks entries the host has is sent them first. Attestation only ever adds.
  - **What this guarantees, and what it does not.**
    - A restore cannot reopen a revocation, a removal, a consumed bootstrap secret or a lock that **any** reachable honest holder has: the relay, or any client that connects.
    - It cannot reopen access with no client at all, because hold needs an attestation.
    - It **can** be delayed in one case: the relay withholds the newest entries **and** the only device that holds them stays offline while another, stale client attests. Then a revocation made on that offline device applies only when it comes back. This is the relay's existing power to delay a revoke (T1d). It is accepted, with vendor-side revocation as the backstop.
    - **Cost:** after any host restart, cloud workspaces wait until one of the person's devices is online.
  - **What must be durably acknowledged, and when.**
    - **Destructive calls need no off-host acknowledgement.** Approvals are bound to the host's boot (§2.5), so a restart or restore invalidates every one, and no stale ledger can make a spent approval usable again.
    - **A revoke reports "complete" only with the host's signed acknowledgement** of the log state that contains it. The phone and Mac show three states, never merged:
      - "Recorded on the relay, waiting for your cloud host" (relay acknowledgement only);
      - "Revoked on your cloud host" (host-signed acknowledgement);
      - "Not recorded yet, retrying" (neither; the entry waits in the device's outbox).
  - **Owner binding has an off-host commit point.** The binding is final only when the relay has stored the owner Mac's signed `owner-bound` entry for this cloud host's identity key. The relay keeps the first such entry per cloud device and refuses any later one with a different owner. `deploy --re-pair` rotates the bootstrap secret only **before** that commit; after it, the host refuses every bootstrap secret for good, and recovery is Lock and `destroy`. (Clarified 2026-12-14 in S1a: the earlier "unless a re-pair rotated the secret" contradicted "refuses the bootstrap secret for good".)
    - **`owner-bound` is co-signed by the owner secret.** The entry carries a second signature by a key derived from the owner secret (HKDF). The cloud host records that key's public half at boot while the secret is set. It is not secret, so a restored volume or an unset secret still lets the host check that an `owner-bound` came from whoever held the secret. A relay cannot forge one.
    - **Every holder checks it against an anchor, never a key the claimant chose.** The host uses the key of its own secret; the relay uses the key the deploying Mac sent with `device_enroll` (moved only by a re-pair before approval); clients use the key the owner Mac gives them. A co-signature only proves something when the verifier already knows which key to expect. (Corrected 2026-12-14 after the S1a review: the relay had accepted any co-signing key.)

    In order:
    1. The host checks the owner-secret handshake.
    2. The host writes a **provisional** binding to its ledger. While provisional, it serves nothing but this sequence: no secret push, no workspace, no other client.
    3. The owner Mac signs the `owner-bound` entry and sends it to the relay. **The relay's acknowledgement is the commit point.** The Mac stores the entry and the acknowledgement, then tells the host, and the host marks the binding final.
    4. Only after the commit point does the CLI record `owner_secret: consumed` and run `fly secrets unset`.

    **Bootstrap-secret states on the host:**
    - **Fresh:** no ledger binding, and no `owner-bound` on the relay. The host accepts the owner-secret handshake.
    - **Unconsumed-but-suspect:** the ledger shows a provisional binding, or the host was restored, and the relay has no committed entry. The host refuses all service. It accepts only the owner-secret handshake from a device that then completes the commit, and the relay's first-writer rule decides who that is.
    - **Committed:** the relay has `owner-bound`. The host binds to that owner (whatever its own ledger says), refuses the bootstrap secret for good, and goes into hold (above).

    **What a crash at each point leaves:**
    - Before step 2: the host is fresh, and the Mac retries.
    - Between steps 2 and 3: unconsumed-but-suspect. The same Mac finishes, because the secret is still set.
    - Between steps 3 and 4: committed, and `status` finishes the unset.
    - A host restored to any earlier point: it reads the relay's committed entry at boot and is bound.
    - If the deploying Mac's commit is refused because another device committed first, the Mac shows "Your cloud host was claimed by another device" and offers `destroy`.

    **Accepted:** a malicious relay that hides a committed entry, combined with a leaked bootstrap secret, could let a second party bind a restored host. That needs both the relay and the secret. Unsetting the secret right after the commit keeps the window short.
- **Host-confirmed lock versus relay-confirmed disconnect.** Lock my cloud reports two separate results, and never merges them into one "locked":
  - **Relay-confirmed disconnect.** The relay has forgotten the cloud device and refuses its sessions. This needs only the relay. It cuts the host off from the person's devices, but does not prove the host stopped using what it holds.
  - **Host-confirmed lock.** The cloud host returns a statement signed by its identity key, covering the log state that contains the `lock` entry: machines stopped, vault deleted, upstream revocations attempted, answering stopped. The client verifies the signature and that the log state includes its `lock` entry.
  - If only the first arrives within 10 s, the phone shows "Disconnected, but the cloud host did not confirm. Treat its keys as exposed" and puts the vendor-revocation checklist first.
- **Lost device (T8).** The Mac forgets a lost phone (Settings → Remote), and its `remove-client` entry drops it at the cloud host. A lost Mac is removed from the phone the same way. If the Mac was the owner, the phone's Lock my cloud is the path.

### 2.8 Posture compared

| | Mac today | Cloud, S2–S3 (preview) | Cloud, S4 and later | Claude Code on the web | Codex Cloud (Legacy) |
|---|---|---|---|---|---|
| Who runs the machine | The person | The person (their Fly account) | The person | Anthropic | OpenAI |
| What a prompt-injected agent can read | The person's whole user account: home, other repos, `~/.ssh`, cloud CLI logins | One repo; its project's keys in env. With the GitHub App (§24.2), GitHub only through the proxy, on the repos the app is installed on | One repo; placeholders only | One repo; environment variables are readable ("Anyone who uses the environment can read the values"); network secrets are not | One repo; environment variables are readable; secrets "are removed before the agent phase starts" |
| API keys | Project env | Env; cloud-only, spend-capped keys recommended | Swapped at the proxy, off the machine | "Network secrets", added by Anthropic's proxy outside the VM | Available to setup scripts only |
| Agent network | Full, including VPN and LAN | Open public web, through the proxy; private addresses blocked (decided 2026-12-24) | The same; secret hosts via the proxy | Limited by default; the Anthropic API stays reachable even at None | Off by default during the agent phase; allowlist presets; GET/HEAD/OPTIONS-only option |
| GitHub | The person's full `gh` login | A vault token (fine-grained recommended). With the GitHub half of S4 (built, §16), the next column applies | Per-repo App token; branch and merge rules at the proxy | Proxy: attached repos only; no branch deletion or tags; GraphQL rejected | (not compared) |
| Lateral movement | None needed | Blocked: network, firewall, credentials | Same | Per-session VM | Per-task container |
| Who else sees code and keys | Nobody | Fly, and anyone with the Fly account | Same | Anthropic | OpenAI |
| Who patches it | The person | The person (`upgrade`) | The person | Anthropic | OpenAI |

Sources: [Claude Code on the web](https://code.claude.com/docs/en/claude-code-on-the-web), [cloud environments](https://code.claude.com/docs/en/cloud-environments), [Codex cloud environments](https://learn.chatgpt.com/docs/environments/cloud-environments), [Codex internet access](https://learn.chatgpt.com/docs/cloud/internet-access).

**Codex columns.** The Codex column describes **Codex Cloud (Legacy)**. OpenAI says it "continues to support Code Review and the Linear and GitHub integrations" and that "We plan to deprecate this experience." **Current Codex Cloud** has destination-scoped HTTP secrets: each secret has allowed domains, and "Programs receive a placeholder; the proxy substitutes the real value for allowed destinations" (HTTPS on 443). That is the same model as this stack's S4, run by OpenAI.

**Reading the table:**
- **Against the Mac:** a cloud workspace is more contained. The new surfaces are an always-on host holding the vault, the relay as a dependency, Fly as a trusted party, and agents running unattended.
- **Against hosted peers:**
  - Through S3 the stack is **weaker**: keys in env, and an open web rather than no network.
  - From S4 it is roughly **equal to Claude Code on the web and current Codex Cloud** for API keys (placeholders swapped by a proxy for allowed destinations). It has more usable GitHub handling (GraphQL is parsed, not rejected) and merge rules at the proxy. The Claude `setup-token` and per-machine logins stay real values (§2.5). On network access it is looser than both, by the person's choice.
  - It is **looser than Codex Cloud (Legacy)'s default** (no agent internet).
  - The peers have a security team operating the fleet. This stack has no vendor holding your code or keys, and an audit trail you own.

## 3. Architecture

```mermaid
flowchart LR
  subgraph Devices["The person's devices"]
    Mac["Sideboard desktop<br/>(Mac host, Lead)"]
    Phone["Phone app"]
  end

  subgraph External["Separate services (Sideboard-hosted by default, or self-hosted)"]
    Relay["Relay<br/>routes E2E ciphertext,<br/>never spawns anything"]
    Edge["MCP edge (#578)<br/>cloud connector from S3b"]
  end

  subgraph Stack["Your cloud: one stack.toml, one release (Fly custom private network)"]
    direction TB
    subgraph CH["Cloud host (always on, no public ports)"]
      Router["Host + router"]
      Vault["Vault"]
      Broker["Broker + MCP proxy (#579)<br/>secret injection (S4)"]
      Pool["Machines API client<br/>(workspaces-app token, caps)"]
    end
    subgraph W1["Workspace machine A"]
      HostA["Single-workspace host (uid sideboard)"]
      AgentA["Harness + checkout (uid agent)"]
      Egress["Egress proxy (uid egress)"]
    end
    W2["Workspace machine B (stopped)"]
  end

  Vendors["The public web: GitHub, Anthropic,<br/>OpenAI, MCP servers, registries"]

  Asst["AI assistants<br/>(claude.ai, Duet, ChatGPT, dots)"] -- "HTTPS, TLS ends on the cloud host (S3b)" --> Edge
  Edge -- "outbound tunnel from the cloud host" --> Router
  Mac <-- "E2E, pinned key" --> Relay
  Phone <-- "E2E" --> Relay
  Relay <-- "E2E" --> Router
  HostA -- "dials :8791 (machine token): ops, launch env" --> Router
  AgentA -- "loopback only: stub DNS + transparent proxy" --> Egress
  Egress -- "MCP; secret hosts (S4) via :8791" --> Broker
  Egress -- "public hosts, by name" --> Vendors
  Broker -- "real credentials" --> Vendors
  Pool -- "Machines API" --> W1
  Pool -- "Machines API" --> W2
```

### What each piece can read

| Piece | Can read | Cannot read | Holds |
|---|---|---|---|
| Relay (external) | Account subject, one `cloud` device, ciphertext sizes and timing | Prompts, transcripts, repos, secrets, workspace count | As today |
| Cloud host | The vault; workspace traffic in transit; per workspace: title, repo, branch, state, last activity, pending ask header; the audit log | Transcripts at rest (they stay on workspace volumes) | Vault key, relay identity, workspaces-app token, OAuth grants, API keys, project env |
| Workspace machine, uid `sideboard` | That workspace's chats, transcripts, Needs you, Proof; the launch env for its project | Other projects, the vault, MCP tokens | Machine token; its store (0600, unreadable to `agent`) |
| Workspace machine, uid `agent` | The checkout; through S3, the values its project allows for this launch | The vault, other projects, MCP OAuth tokens and header values, the host's store, any Fly credential | Launch env; a per-launch MCP bearer |
| Fly | Everything on its machines and volumes | | (T6b) |

## 4. How safety rails carry over

- Each workspace host runs the same merge gate, outbound drafts and autonomy dial as a Mac (see [safety.md](safety.md)).
- **One change: a person's answer is signed by the device it came from.** This covers Merge, Post, Upload and `mcp-write` answers, signed with the Mac's or phone's pairing key. The agent shares a machine with the workspace host's store, so the store alone is not trusted to say "the person approved".
- From S4 the proxy checks those signatures before letting a GitHub merge through, so in the cloud the dial is enforced at the network, not only by a cooperating agent.
- `deploy`, `upgrade`, `rotate` and `destroy` are human-only, like land and purge: no MCP tool, only a TTY or the Settings button. They resolve the dial's existing `deploy` kind. **This changes for the guided setup (§24.11, not built):** an agent may drive deploy, update and removal, with the person confirming on a card. `rotate` stays human-only.

## 5. Interfaces outside the stack

### 5.1 Relay

The stack uses whichever relay this Mac uses (Settings → Remote). The relay only routes E2E messages and keeps copies it cannot forge. These additions land in the relay's own code and deploy (S1a, `packages/core/src/relay/cloud-*.ts`):

1. **A `cloud` device kind.** Cloud hosts live in their own table (`cloud_devices`), so they never count toward the 3-Mac `device_cap`. One live cloud host per account.
2. **Delegated enrollment.** During `deploy`, the signed-in Mac asks for a one-time token (`device_enroll`, `POST /remote/cloud/enroll`: 10 minutes, single use, stored hashed). It goes into the cloud host's Fly secrets, and the cloud host runs `host_register` (`kind: "cloud"`, with its identity public key) with it on first boot; later boots present the host secret alone. Forgetting the device (`POST /remote/cloud/forget`, which `destroy` uses) signs it out and keeps its evidence as a tombstone (item 9). `GET /remote/cloud` lists it for Settings → Remote. **The enrollment also carries the public half of the owner secret's bootstrap key**: the relay's anchor for `owner-bound` (item 6). `deploy --re-pair` moves the anchor with `POST /remote/cloud/bootstrap`, only before approval. Every mutating endpoint checks the Mac credential again after reading the request body, and deleting the account deletes its cloud hosts, enrollments, copies and tombstones.
3. **`/health` advertises `features: ["device-kinds", "enroll", "log-kinds-open"]`.** `deploy` refuses against a relay without the first two and says to upgrade the relay first. A relay without accounts advertises none.
   - `log-kinds-open` (`RELAY_FEATURE_LOG_KINDS_OPEN` in `cloud-protocol.ts`) says the relay stores a validly signed entry of a kind it does not know (item 5). A host refuses to turn Assistants on against a relay without it. (Added 2026-12-14, §19.1 R3 (#598).)
4. **One cloud host, several clients.** A client (the Mac in its client role, or a phone) sends `cloud_attach` with the account credential, or a phone session token for a Mac on the same account. The relay gives each attached socket a channel id and routes `cloud_frame` ciphertext between that socket and the cloud host, which runs one E2E session per channel. The cloud host can close one channel (`cloud_close`), which is how a removed client's live session is cut: the channel leaves routing for good, and the client attaches again for a new session. An attachment is checked against the credential that made it on every message and every 30 s, so a signed-out Mac or a replaced phone session loses it. Attaching is only a fence against strangers; the E2E handshake (§2.3) is what admits a client.
5. **Copies the relay keeps (§2.7).** The revocation log, merged by set union: each entry is checked (shape, id, signature, this cloud host's identity key) and stored only if it counts in the state the relay computes from its copy, its enrolled bootstrap anchor and the host ledger's `applied` ids. Nothing is ever replaced or removed. A batch is judged in one pass. Lock, removal and `owner-bound` entries have a reserve of 1,000 beyond the 5,000-entry cap, so a full log never blocks Lock my cloud or removing a lost phone. Both caps count only stored entries that still count after the merge, so once a stolen phone is removed, the entries it stored stop counting and later revocations fit again. Each device other than the owner may hold at most 1,000 counting general entries, so one phone cannot fill the pool even while still enrolled. (Corrected 2026-12-14 from the Claude review of #593.) The host ledger, kept unless the new copy is shorter. New entries a client appends are pushed to the cloud host at once (`cloud_log_added`), only as the relay parsed them.
6. **The owner-binding commit point.** The first `owner-bound` entry stored for a cloud device is the commit; a later one from another owner is refused ("claimed by another device"), and the cloud host's identity key cannot change after it.
7. **Lock's disconnect.** `cloud_forget` names a `lock` entry already in the relay's log. The relay forgets the cloud device only if that entry is valid and signed by an enrolled client (computed from the log it holds), so neither a stranger nor a removed device can trigger it. It carries the device id and the client's own credential, so it works after the host has closed every channel on locking. The relay keeps the forgotten host's copies as a tombstone (item 9).
8. **Bounds on shared work.** `/remote` messages are capped at 8 MiB on arrival; a peer whose send queue passes 32 MiB is cut off; a client socket may make 30 store requests (append, list, attach, forget, evidence challenge and read) per 10 s, and a registered cloud host's socket 300 (ten times a client's, not an exemption, so a compromised host cannot flood the store); a client's `cloud_frame`s are held to 16 MiB per 10 s, and are refused ("busy") while its host's send queue is past 16 MiB, so one client cannot push the host to the 32 MiB cut-off; a store error, in a request or on any one row of the 30 s sweep, is logged and leaves the relay (and the rest of the sweep) running.
9. **A "busy" refusal ends the E2E session.** The refused `cloud_frame` was never delivered, so the session's per-frame counters no longer agree, and a later frame on it would fail. On `error` "cloud host is busy; slow down" (`CLOUD_BUSY`), the client closes that session, waits, and resumes: a new handshake, the journal from its cursor, and the outbox replayed by `opId`, which the host applies at most once (R2). A request waiting on the refused frame fails with a retryable error; it is never left to time out, and the client never keeps using the desynced session. Canonical JSON carries integers only (§19.1), so an entry whose target holds a float does not parse.
9. **Evidence survives forgetting.** (Added 2026-12-14, §19.1 R7 (#598); `cloud-tombstones.ts`, `cloud-evidence.ts`.) A recovery needs the relay's copies after Lock or `destroy` has forgotten the host (§18.5 in #598).
   - **The tombstone.** `forget()` writes `cloud_tombstones {deviceId, accountId, hostKey, ownerKey, enrolledKeys[], log, ledger, forgottenAt, expiresAt}` in the same transaction that deletes the device, its enrollment, log and ledger.
     - `accountId` comes from the device row. `ownerKey` is the committed `owner-bound` key (null if the host was never approved). `enrolledKeys` are the clients enrolled in the relay's computed state at that moment, the owner included.
     - It is kept 30 days, then deleted: on every read and forget, and by the hub's 30 s sweep. An account keeps only its newest 3, so enroll, fill and forget cannot grow the relay's disk.
     - The device row, the enrollment and the account's one cloud-host slot are freed at once. S1 gives a cloud host no edge name, so there is none to free yet.
   - **`cloud_evidence`**, for a live or a tombstoned device, needs **no attachment** (2026-12-14, §19.1 R7 (#598)). After `forget()` there is no device row to `cloud_attach` to, and a phone does not know its `accountId`. Two steps, on one socket:
     1. `cloud_evidence_challenge {deviceId, credential: {accountToken} | {sessionTokens}}`.
        - The relay checks the credential itself, as `cloud_attach` does, with no live device required.
        - It replies `{challenge, accountId, expiresAt}`. `accountId` is the **caller's** account. The challenge is 32 random bytes (base64url), 60 s, single use.
        - It binds `{challenge, deviceId, accountId, credential}` to this socket.
        - A missing credential, one with both fields, or one that does not authenticate gets `{type: "cloud_evidence_challenge", error: "forbidden"}`.
        - Neither reply depends on `deviceId`, so step 1 says nothing about which devices exist.
     2. `cloud_evidence {deviceId, challenge, keyId, sig}`, with no credential of its own. `sig` is Ed25519 by `keyId` over `"sideboard-cloud-evidence/v1\n" ‖ canonicalJson({deviceId, relayOrigin, accountId, challenge, keyId})` (`evidenceSigningBytes`, `LINE_PREFIX.evidence`). `accountId` is step 1's.
   - **The socket's attachment plays no part.** Only what step 1 bound to the challenge authorizes step 2.
   - **`relayOrigin`** is the relay's public origin as `new URL(origin).origin`: `relayPublicOrigin`, else `SIDEBOARD_RELAY_PUBLIC_ORIGIN` (required in production), else `http://127.0.0.1:<port>` in dev. It is the same origin OAuth redirects use. A signature for one relay is useless at another.
   - **The answer** is `{deviceId, status: "live" | "tombstoned", log, ledger, forgottenAt?}` only when all hold:
     - the bound credential still authenticates as the bound account. The relay checks it again at step 2, so a sign-out, a forgotten Mac or a replaced phone session between the steps is refused;
     - the bound `accountId` is the tombstone's or the live device's;
     - `keyId` is the owner key or an enrolled key (a live device's current computed state);
     - the signature verifies over the bound `accountId`;
     - the challenge is unexpired, unused and was issued to this socket for this device.
   - **Refusals** are `{error: "challenge" | "not-found" | "forbidden"}` and nothing else.
     - `challenge`: the challenge is unknown, spent, expired, or another socket's. A presented challenge is spent on any attempt from its own socket.
     - `not-found`: no live device or tombstone, or one the bound account cannot see. Another account cannot learn which device ids exist.
     - `forbidden`: the bound credential no longer authenticates, or the caller's own device with a key that is not enrolled or a bad signature (another `relayOrigin`, for one).
     - `not-found` and `forbidden` do the same work (one credential check, one lookup, one signature check, against a dummy key when the key is not allowed). Every answer waits until 200 ms after the request (`EVIDENCE_ANSWER_MS`), so they take the same time.
   - **Every read is logged** (`cloud evidence read #n: …`) with its outcome, never the log or ledger. The relay never interprets the copies; the CLI verifies them.

### 5.2 MCP edge

From **S3b**, the cloud host uses the edge exactly as a Mac does (§17.1):
- it holds one `m-…` name;
- it dials out to the tunnel, and needs no listener;
- TLS ends on the host, with a certificate it gets itself through ACME DNS-01 (the relay writes only that host's `_acme-challenge` TXT).

The relay change is that a `cloud` device may hold an `mcp_hosts` row. Dev previews or a workspace serving MCP over HTTP could later use the `ws.` zone, after a Public Suffix List entry. A port forward over E2E from a workspace's Dev port to the desktop was the earlier plan and is not built. A private preview link is open (§25.9).

## 6. Credentials

### 6.1 Deploy-time Fly secrets versus relay sync

| Secret | Where | When | Why |
|---|---|---|---|
| Vault key | Fly secret, host app | `deploy` | Survives restarts; not on the volume it encrypts |
| Relay enrollment token, then relay host secret | Fly secret, then the volume | `deploy`, first boot | Signs in without a browser |
| One-time owner secret | Fly secret, host app; unset after approval | `deploy` (made on the Mac) | Proves the first client is the owner, through Fly rather than the relay (T1b) |
| Identity private key | Generated on the cloud host; volume, encrypted | First boot | Never leaves the cloud host (T1) |
| Workspaces-app token | Fly secret, host app | `deploy` | Create, start and stop machines in that app only (T3) |
| API keys, harness credentials, project env, MCP header values, MCP OAuth grants, GitHub credential | **Vault, by relay sync** | Pushed once at approval; changes sync later | Per project; changeable from the Mac or phone without a Fly login. `fly secrets set` restarts the machine and has no notion of a project |
| Per-machine harness login (Codex device sign-in; Claude in-machine sign-in) | **tmpfs on that machine only** (`/run/sideboard/creds`, mounted where the harness expects it). Self-hosted: also a per-machine vault entry, re-delivered at launch | When the person signs in on that machine | Never on a volume, so never in a snapshot (T6e). Never shared between machines. Hosted: tmpfs only, with no copy kept by Sideboard (§8) |
| Anything | **Never a Fly secret on the workspaces app** | — | Fly would inject it into every workspace (T2) |

### 6.2 The one push, and sync

- **Approval.** **Approve your cloud host** (after the code check, §2.3) opens a sheet listing each Settings → Environment key, Connectors key, CLI key and registered MCP server, by project, with "Also in my cloud" switches. Everything defaults to off except the harness credential the person picks.
  - Approve pushes that set once. Each item keeps its project owner, under the same rules as `env-scope.ts` and the registered-MCP owner rule.
  - Nothing is ever pushed per workspace.
- **After the push**, the cloud host needs nothing from the Mac: it creates workspaces from the phone or the Lead, launches agents, and refreshes MCP tokens.
- **Sync.** Items carry versions (like the registered-MCP store's `secretsVersion`). When the Mac is online it sends changes for marked items, and Settings → Cloud shows "in sync" or "N changes waiting".
- **OAuth grants are separate per host.** #579 relies on a rotating refresh token being used once, so a shared grant would sign one host out. "Also in my cloud" runs the sign-in a second time on the Mac and sends that grant to the cloud host only.
- **Codex ChatGPT sign-in is per machine and never pushed** (§8).
- **§23 replaces "defaults to off" for registered MCP servers (built, M2):** they are shared with the cloud unless marked This Mac only.

**Local servers stay on the Mac (as built, slice M1, approved 2026-12-24).** A server at `localhost` or on a private network is reachable only from the Mac; on the cloud host the same address would name the host's own loopback or network (`cloud/mcp-address.ts`).
- The Mac does not offer, sign in for or push one. That covers a private IP literal, a single-label name, `.localhost`, `.local`, `.internal`, `.home.arpa`, `.lan`, a name that resolves to a private address on the Mac, and a sign-in endpoint at any of these.
- The Mac resolves the name again when a push is sent, including one replayed from the outbox after a reconnect or restart. Only a public answer sends it. A failed lookup is not one, so a chosen server waits, across restarts, and is looked up again with backoff (2 s doubling to 60 s). That also holds a later edit of a pushed server, a narrower scope included; Revoke still works.
- The second (cloud) sign-in applies the same policy before it starts and at discovery: the server, the authorization server, every endpoint its metadata names, and the page the browser opens must resolve publicly, and each request, redirects included, connects only to a checked address. Where the browser is redirected after that is outside Sideboard's control. A local sign-in on this Mac is unchanged.
- The host refuses one at push and again when it reads its vault (audit `mcp-server-refused`), so an item stored before M1 reaches no launch.
- The host's requests to a server and its authorization server connect only to public addresses, checked on the address the socket connects to, and follow no redirect.
- A server already pushed and then edited to a local address is revoked on the host (M2, §23.7).
- Known gap: when the host reads its vault it judges an address by its text. A stored server whose name now resolves privately is still listed in launches, and its connection is refused.

### 6.3 Revoke and rotation

Revoke works from the Mac (Settings → Cloud → Secrets) and from the phone (directly to the cloud host, without the Mac). A Mac-side revoke made while the cloud host is unreachable waits and shows as pending.

| Kind | Revoke reaches running machines | Rotation |
|---|---|---|
| MCP server | Immediately: every request is checked, and live streams are aborted. Upstream revoke where supported | Next request |
| Env values (through S3) | Vault entry deleted; that project's running agent processes stopped; the person is prompted to revoke at the vendor too | Next launch (env is fetched per launch); "Rotate now" restarts running turns |
| Placeholder-swapped values (S4) | Next request refused | Next request |
| Per-machine harness login | Its vault entry deleted, and its tmpfs copy wiped if the machine is running (a stopped machine's tmpfs is already gone). Nothing is on the volume or in a snapshot. The person is told to sign out at the vendor | Sign in again |
| Workspaces-app token, vault key | `sideboard cloud rotate` | Same |
| Everything | Lock my cloud (§2.7) | — |

Vault values never go into the Machines API config (`env` and `files` persist there) or onto a volume. The workspace host fetches launch env over 8791 per launch and keeps it in that process tree's memory, so **a stopped machine holds no vault values at rest**.

**§22 (proposed) replaces the per-machine login below:** one sign-in per service, held by the cloud host, which sends each Sprite a per-launch copy that cannot be renewed (§22.3).

**Per-machine harness logins live in tmpfs too.** These are the files a harness writes when the person signs in on that machine (§8), for example Codex's `auth.json` after `codex login --device-auth`.
- The workspace image mounts `/run/sideboard/creds` (tmpfs, mode 0700, owned by `agent`) where each harness expects its login file.
- **Self-hosted:** the workspace host copies a changed login file into the cloud host's vault as a **per-machine entry**, never shared with another machine, and restores it into tmpfs at the next launch.
- **Hosted tier:** no copy is kept (Anthropic's terms, §8), so the person signs in again after each stop, or uses an API key.
- **Revoke** deletes the vault entry and wipes tmpfs.
- **Archive and Lock** delete all of a workspace's entries.
- Because nothing is on the volume, no snapshot can contain a login.
- **Accepted (T4c):** the agent can read and copy the file while it is mounted, as with any real credential. Vendor sign-out is the containment.

## 7. Workspace machines

- **Image.** `sideboard-workspace:<release>`: Debian, git (no `gh`: agents use `git` and the API), Node 22, Python, common build tools, pinned `claude` and `codex` CLIs, and Sideboard core. It runs as three uids (`sideboard`, `agent`, `egress`), and the entrypoint installs nftables as root first (ROADMAP item 7.2: core on Linux, headless).
- **Storage.** A volume per workspace (default 10 GB) at `/work` holds the checkout, `.context/` and the workspace host's store (chats and transcripts). **No credential is ever written there** by Sideboard: launch env is in memory, and harness logins are in tmpfs (§6.3). Fly's rootfs resets on stop and start.
- **What Fly snapshots allow, and the policy.** Fly volume snapshots **cannot be deleted on demand**: "snapshots are only removed at the end of their retention periods". Retention is set per volume, "from 1 to 60 days", "5 days by default", and a change "won't affect existing snapshots" ([snapshots](https://docs.fly.io/volumes/snapshots)). "You can restore data from a deleted volume using a volume snapshot" within retention, given the volume's ID ([manage volumes](https://docs.fly.io/volumes/volume-manage)). So:
  - Every workspace volume is created with `auto_backup_enabled: false` (no scheduled daily snapshots) and `snapshot_retention: 1`, both at creation, because retention changes do not apply to existing snapshots.
  - **Through S3 (preview): no on-demand snapshots either.** Real values may have been copied onto the volume (T4c), so nothing from it is snapshotted.
  - **From S4: at most one on-demand snapshot per idle stop**, only for **untainted** volumes (below). Fly does not say whether on-demand snapshots follow the volume's retention (the endpoint is marked "(beta)"). S2 measures it and records the result here. If they do not expire within 1 day, on-demand snapshots stay off.
    - **Measured on the Fly fixture (2026-12-15):** an on-demand snapshot of a volume created with `snapshot_retention: 1` reports `retention_days: 1`, and one of a `snapshot_retention: 5` volume reports `retention_days: 5`. So Fly applies the volume's retention to on-demand snapshots too.
    - **Not yet seen:** the snapshot actually disappearing after a day. Once its volume and app are gone, neither flyctl nor the app-scoped Machines API can list it. So that last step is Fly's stated policy plus the reported field, not an observation.
    - On-demand snapshots stay off through S3 anyway. S4 can rely on the 1-day retention, and should confirm the expiry once on a volume it keeps for longer than a day.
    - Fly refuses a snapshot of a volume no machine has mounted ("unable to perform backup against uninitialized volume").
  - **Eligibility follows the volume's history, not the project's current setting.**
    - A workspace volume is **tainted** for life once any launch on it received a raw credential: a preview launch (S2–S3), a `setup-token`, or a mounted per-machine harness login. Any of those could have been copied onto the volume.
    - A tainted volume is never snapshotted and its machine is never suspended, even after its project moves to S4 placeholders. To become eligible, the person creates a new workspace, which gets a fresh volume and re-clones.
    - **Where the taint is recorded, so neither a host restore nor a machine replacement can erase it.** It is written in three places:
      1. a marker file on the volume itself (`/work/.sideboard/taint`), written by root in a root-owned directory that the agent cannot change. It travels with the volume when a machine is replaced;
      2. the workspace machine's Fly config metadata (`sideboard_tainted=1`);
      3. the host ledger (§2.7), keyed by **volume id**.
    - **Write before deliver.** Before the first raw credential is delivered, the root process writes the marker and the host writes the metadata and the ledger entry. If any of those writes fails, or the machine's metadata cannot be read, **no raw credential is delivered**.
    - **Replacing a machine keeps the taint.** When a machine is replaced and the same volume reattached, the new machine's root process reports the marker at boot. The host copies the taint into the new machine's metadata before any launch. If the marker cannot be read, the volume is treated as tainted.
    - **Eligibility.** Before every snapshot or suspend, the host checks the Machines API metadata, the ledger entry for the volume id, and the marker reported at the volume's last boot. A taint in any one of them, or any value it cannot read, means ineligible.
  - **What is recoverable after a revoke, an archive or a Lock:**
    - Through S3, nothing beyond the live volume: no snapshots exist.
    - From S4, for untainted volumes only, the latest idle-stop snapshot, for at most the measured retention. A tainted volume has none, ever. They hold the checkout, `.context/` and transcripts, and never a vault value or a harness login.
    - Anyone with the Fly account (T6b) could restore those within that window.
- **Recovery.** A volume pinned to failed hardware is recovered by re-cloning the pushed branch onto a new volume and machine. That is the only path in preview and for every tainted volume, and unpushed work and unsynced chats on the lost volume are lost. From S4, an untainted volume can instead be restored from its latest snapshot. Workspace data never crosses into the cloud host.
- **Archive.** The workspace host sends the chat record to the person's connected hosts (the Mac keeps it as an archived chat). The cloud host then deletes that workspace's per-machine vault entries and destroys the machine and the volume. Through S3 nothing of it remains at Fly. From S4 its last snapshot remains until retention ends, as stated above. Archive is offered in Needs you after `archive_after`, never done automatically.
- **The cloud host's own volume** is created with scheduled snapshots off as well. `upgrade` takes no snapshot or checkpoint (decided 2026-12-27, §9.3): one would hold the encrypted vault, the identity key and the store, and could not be deleted on demand.
  - Rollback safety comes from the revocation log, the host ledger and hold (§2.7), not from deleting snapshots.
  - `sideboard cloud rotate vault-key` makes the vault copies in older snapshots unreadable, because the old key is gone from Fly secrets.
- **Waking.** A send, a Needs you answer, opening something that needs a live process, a schedule, or the Lead's `send_to_chat` reaches the cloud host. The cloud host then:
  1. calls `POST /v1/apps/<name>-workspaces/machines/<id>/start`;
  2. waits on `GET …/wait?state=started`;
  3. waits for the workspace host's ready ping;
  4. forwards the operation.

  The chat shows "Waking…" meanwhile. Opening a chat only to read it serves the cached row and wakes nothing.
- **Idle stop.** After `idle_stop` (15 minutes) with no turn running, no run script, no open terminal and no attached client. A pending ask does not keep a machine running: its header is cached on the cloud host, and answering wakes the machine.

| Path | Fly's part | Expected to ready |
|---|---|---|
| Suspended (2 GB or less, from S4, untainted volume only) → ready | "a few hundred milliseconds" | ~0.5–1 s |
| Stopped (default 4 GB) → ready | "Usually … well under a second" | ~3–6 s |
| Snapshot lost (deploy, migration, maintenance) | A cold start, "about 2 seconds or more" | ~3–6 s |
| First create (image pull, volume, clone, setup script) | "maybe low double digit seconds" | ~30 s – 3 min |

Fly sources: [Machines overview](https://docs.fly.io/machines/overview), [autostop/autostart](https://docs.fly.io/launch/autostop-autostart), [suspend and resume](https://docs.fly.io/reference/suspend-resume). Suspend needs memory "≤ 2 GB", no swap and no schedule, and "Snapshots aren't guaranteed to persist". The Sideboard part of each figure is an estimate that S2 measures. Measured locally in S2b (§16, "S2b, as built"): 1.0 s from create to ready and 0.75 s from stopped to ready, before Fly's part and the clone.

**Measured on Fly (2026-12-15, the fixture, §16 "S2 on the Fly fixture").** sjc; workspace machines shared-cpu-1x with 1 GB (smaller than the default 4 GB `large`); the real workspace image with its harness CLIs (1.9 GB unpacked); a tiny public repo. "Ready" is the workspace host's `ready` on the cloud host, timed by the cloud host from the request.

| Path | Measured to ready | Fly's part, from its events |
|---|---|---|
| Stopped → ready (13 wakes over 4 runs) | 6.0–7.2 s | 0.8–1.0 s (`start/starting` to `start/started`) |
| First create, two at once (10 creates over 5 runs) | 29–46 s, most 29–33 s | 17–29 s from `launch/created` to `start/started`: the image pull |
| First create, one alone | 29–37 s (2 runs) | — |
| Recovery: destroy, then a new volume and machine to ready | 28–36 s | as first create |
| Suspended, snapshot lost | not measured (S4) | — |

- **Stopped to ready is slower than the estimate.** Most of the 6–7 s is Sideboard's own part (about 5–6 s, against 0.75 s in Docker on a Mac): the supervisor, the firewall, the egress services and the host process, each a Node start on one shared CPU, then the pinned TLS and `hello`. Two things should bring it down: the default `large` size (4 shared CPUs), and starting the egress services and the host in parallel. The table's estimate stays until a fixture run on `large` measures it.
- **The clone runs after ready**, so it is not in these figures, and it was not timed.

## 8. Harness credentials and plan terms

**Subscription sign-in for both CLIs is designed in §22 (proposed 2026-12-24),** with the terms read again that day.

| Credential | Allowed | Path |
|---|---|---|
| Anthropic API key, Bedrock, Vertex | Yes | Vault → launch env (S2), then a placeholder (S4) |
| Claude subscription via `claude setup-token` | **Not used. Decided 2026-12-14 (§15): the cloud uses Anthropic API keys, Bedrock or Vertex only, with in-machine sign-in as the next step.** For the record, the self-hosted reading was: `setup-token` is for "CI pipelines, scripts, or other environments where interactive browser login isn't available" ([authentication](https://code.claude.com/docs/en/authentication)), and in a self-hosted stack no third party collects the token. **Hosted: no.** Third parties "may not collect, store, or intermediate Claude.ai credentials or session tokens" ([legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)); the person signs in to the unmodified `claude` binary inside their own machine, which the same page allows "including where a platform hosts Claude Code" | Self-hosted: vault → launch env, using the `claude` CLI, not the Agent SDK (the page tells SDK developers to use API keys). Off by default. Hosted: per-machine sign-in only |
| OpenAI API key | Yes ("still the recommended default for automation") | Vault → env, then a placeholder |
| Codex with a ChatGPT plan | Per machine only: "Do not share the same file across concurrent jobs or multiple machines"; "Do not use this workflow for public or open-source repositories" ([CI/CD auth](https://learn.chatgpt.com/docs/auth/ci-cd-auth)) | `codex login --device-auth` on that machine, with the code in Needs you; deleted on archive |

**Anthropic's restriction, quoted** ([legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)):

> "Anthropic does not permit third-party developers to offer Claude.ai login into their own applications, or to route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users. Moreover, developers may not collect, store, or intermediate Claude.ai credentials or session tokens — sign-in to a Claude account must complete through Anthropic's own flow."

The same page says this does not "prevent an end user from signing in to the unmodified Claude Code binary with their own Claude subscription, including where a platform hosts Claude Code". It also says hosts "may not … remove, disable, or restrict any authentication method built into it".

**Two readings of the self-hosted case:**
- **The reading this doc uses:** in a self-hosted stack, the person stores their own token in their own deployment, so no third-party developer collects, stores or intermediates it.
- **The other reading:** Sideboard's software storing a `setup-token` in a vault is "store … Claude.ai credentials", whoever runs it.

This doc does not settle which reading applies. **Decided 2026-12-14 (§15): the conservative choice.** Claude in the cloud uses Anthropic API keys, Bedrock or Vertex only for the preview. The next step is in-machine sign-in to the unmodified binary. A `setup-token` in the vault is not supported.

**T7, accepted, non-security.** Since SL2 and SL3 (§22.10, §22.11) Claude and Codex run on the person's subscriptions, so the plan-terms risk applies now: it is action on a subscription. Plan limits "assume ordinary, individual usage", and several parallel unattended agents may not count as ordinary. Mitigations:
- nothing runs on it until the person adds it;
- the risk is stated where they add it (Settings → Cloud);
- the hosted rule (per-machine sign-in) as the fallback, which needs no design change.

### 8.1 Harness launches (as built, slices SL0 and SL1, approved 2026-12-24)

- **Pinned CLIs.** `cloud/harness-pins.ts` names one version of `claude`, `codex`, `opencode`, `copilot` and `brightsy`, and of the `@cursor/sdk` library (§27.6). The two Dockerfiles, the Sprites template and the host Sprite install those, and the Sprites setups stop unless each CLI reports its pin. While a template is prepared its network allows the OS package mirrors and `registry.npmjs.org`, and it goes back to deny-all whether the setup works or not.
- **Permissions match the Mac.** The Mac resolves the chat's autonomy as it does for a local chat and sends it with the create. The host writes it into the workspace's boot, the chat's record takes it, and core's Claude and Codex adapters build the command line with the Mac's permission mode, sandbox and pre-approved tools. A create that names none (an assistant connector on the host) takes this Mac's default autonomy. The owner Mac sends that default as a `mac-defaults` operation when it connects and when the setting changes; only the owner Mac can, and one chat's or one create's own choice never changes it. Until the host has heard it, such a create gets Default permissions, as does a workspace whose boot names no mode. The host stores the result with the workspace and on the machine's labels; recovery reuses it. Plan mode goes with the first message (§26.1).
- **Claude.** Every cloud launch sets `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST=1`, so a repo's settings file cannot move the model endpoint. A launch with `CLAUDE_CODE_OAUTH_TOKEN` carries no `ANTHROPIC_*`, `OPENAI_*`, `CODEX_API_KEY` or `CLAUDE_CODE_USE_*`.
- **Codex** reads `CODEX_API_KEY` and `-c openai_base_url`, not `OPENAI_API_KEY` or `OPENAI_BASE_URL`, so the launch passes both its way. Only a Connector's route goes on the command line. A project's own `OPENAI_BASE_URL` is not passed to Codex, and then `OPENAI_API_KEY` is not renamed for it either, so that key never goes to OpenAI. **Since SL3 (§22.11)** a cloud Codex launch runs on the ChatGPT sign-in and carries no key, so neither applies to a turn.

## 9. CLI, config, versioning, Settings

### 9.1 Commands

`sideboard cloud`, in the npm CLI and inside Sideboard.app:

| Command | Does |
|---|---|
| `init [--provider fly]` | Writes `~/.sideboard/cloud/stack.toml`, checks `fly auth whoami` and the relay's features, and prints the plan and the estimate |
| `plan` | Desired vs actual, with the estimate; changes nothing |
| `deploy` | Idempotent converge: the custom network, the host app, its volume and bootstrap secrets, the empty workspaces app, the relay enrollment; prints the pairing code (§2.3) |
| `status [--json]` | Health, release, sync state, workspaces by state, volume use, estimated month to date, cap usage |
| `records [--since <seq>] [--max-age <hours>]` | As JSON, what this Mac already holds: the audit copy, when it was synced, hosts and devices. Local files only (below) |
| `upgrade [--to <release>] [--force]` | Move a host that exists to another release, keeping its disk and secrets (§9.3) |
| `rotate <vault-key\|fly-token>` | §6.3 |
| `logs <host\|ws:<id>>` | Provider logs (to `.context/cli/` when an agent runs it) |
| `destroy` | Typed confirmation; exports chats to this Mac; revokes the Fly token; removes every resource labelled `sideboard-stack=<name>`; forgets the cloud device |

`deploy`, `upgrade`, `rotate` and `destroy` are human-only (§4; §24.11 changes this for the guided setup). Agents may run `plan`, `status`, `records` and `logs`.

**`records` reads this Mac only (2026-12-31)** (`cloud/cli/records.ts`). `status` needs the provider login, execs on the host and can finish a bootstrap; `records` does none of that. It reads `state.json` and `stack.toml`, writes nothing, sends nothing, and leaves `client-key.json` closed, so it asks the Keychain for nothing.

- **Allowlist.** The output is built field by field. An audit entry shows the listed names, ids, counts and outcomes; free text and unlisted details are only counted (`withheld`), and a value shaped like a vendor token is left out wherever it is. A public key shows as the short code `pairingCode` derives. A field added to the state file or to an audit entry stays out until it is listed.
- **Never an empty success.** `status` is `current`, `stale` (synced more than `--max-age` ago, 24 hours unless given, no time recorded, or no cloud host set up now), `missing` (no entries held, including a copy that is only a gap, or none from the current cloud host), `not-verified` (the chain does not hold, a position in the state file is not a whole number, or a sync found the copy differs from the cloud host's) or `unreadable`. Anything but `current` exits 2. `entries` holds only what verifies; a gap the host no longer had is listed, not treated as a break.
- **The copy belongs to one host.** `continueAudit` saves `auditHost`, the identity key it pulled from, and `destroy` keeps the copy. While another host is current, `lastSyncedAt` is null and the status is not `current`; `copy.host` names the source. `seq` numbers are per host, so a script keeps `copy.host` with `--since`.
- **Earlier hosts.** A client keeps one bootstrap anchor, the latest approval's, so after a new approval an earlier host's owner cannot be checked. It reads `state: 'unavailable'`: its devices are still named, and `locked`, `owner` and `removed` are null. `approvedAt` is when the approval finished (`state.approvedAt`), null if it did not.
- **Sync time.** `continueAudit` saves `auditSyncedAt` when it reaches the host's newest entry. The copy is pulled when a client opens or resumes its session, not while it stays connected, so a Mac connected for more than a day reads `stale`.

**`init` works out the orgs (2026-12-27).** `--org` and `--sprites-org` are optional. With one Fly org on the token, `--org` is that one; `personal`, which `fly orgs list` shows, is mapped to the org's real slug (Fly GraphQL `rawSlug`, the one call outside the Machines API). The Sprites org is the Fly org's slug when Sprites mints a token for it, revoked at once; otherwise nothing is written for it. Nothing is guessed. A `deploy` that fails or is interrupted (Ctrl-C, a closed terminal) revokes its host-access token.

### 9.2 Config

```toml
# ~/.sideboard/cloud/stack.toml
schema   = 1             # file format; the CLI migrates older files forward
name     = "matt"        # prefix and label: matt-host, matt-workspaces, network matt-cloud
release  = "0.1.392"     # one Sideboard version for the cloud host and the workspace image
provider = "fly"
# The relay is not configured here: the stack uses this Mac's relay (Settings → Remote).

[fly]
org    = "personal"
region = "sjc"
# The default is a dedicated org for the stack (T3d); init states the risk if you pick an existing one.
token_expiry = "2160h"   # workspaces-app token, 90 days (Fly default is 20 years)

[host]
size = "xs"              # Fly: shared-cpu-1x 256 MB

[workspaces]
size          = "large"  # Fly: shared-cpu-4x 4 GB
volume_gb     = 10
idle_stop     = "15m"
idle_mode     = "stop"   # "suspend" only from S4, at 2 GB or less, on an untainted volume
archive_after = "14d"    # offered in Needs you, never automatic
egress        = "open"       # public web; private and metadata addresses blocked (§2.5). "none" (S4, unbuilt) is a choice

[limits]                 # enforced before every Machines API call (T3)
max_running          = 6         # at most 10 on Sprites, 20 on Machines
max_machines         = 10
sizes                = ["medium", "large"]
max_machine_hours    = 300
max_creates_per_hour = 6
```

Secrets are never in this file. `~/.sideboard/cloud/state.json` (0600) caches resource ids, the deployed release and the pinned key. Every resource is labelled, so `status` and `destroy` can rebuild the cache from Fly.

### 9.3 Versioning

- **One release.** The release workflow builds `sideboard-cloud-host` and `sideboard-workspace` from the same tag and publishes them to GHCR. `deploy` pins their digests (T10). It also publishes both as Sprites bundles (next bullet).
- **Sprites bundles (download built 2026-12-30).** A Sprites stack installs a `.tgz` of each app, not an image (§21.24). Releases after 0.1.403 that carry them have `sideboard-cloud-host-bundle.tgz` and `sideboard-workspace-bundle.tgz` on the GitHub Release.
  - **Publishing** (`.github/workflows/release.yml`). Each image job builds its app's `build` stage, packs `/out` (`scripts/build-cloud-bundle.sh`), puts the file's SHA-256 on the image as the label `build.sideboard.bundle-sha256`, and attests the file. `release-cloud-bundles` attaches both files after the desktop job, because electron-builder creates the GitHub Release and nothing may create it first. The desktop and npm jobs do not wait for any of this. If an image job or the desktop job fails, neither bundle is attached until it is run again.
  - **Fetching** (`packages/cli/src/cloud-command.ts`). With `SIDEBOARD_SPRITES_BUNDLE` / `SIDEBOARD_SPRITES_HOST_BUNDLE` unset, `deploy` and `upgrade` take the release they are deploying. They read the label from that release's image on GHCR (anonymous pull, `linux/amd64`), download the file from the GitHub Release, and use it only if the two SHA-256 values match. A missing label, a missing file or a mismatch is refused, and the message says how to build from source. A path in either variable wins and is checked against no digest; the release-version check (`cloud/bundle-release.ts`) applies as before.
  - **Before anything time-limited.** `deploy` gets the host bundle before it creates or enrolls anything, because the download can outlast the relay's 10-minute enrollment token. `upgrade` enrolls nothing, and has both bundles before it changes anything.
  - **Why the image label.** The digest must not come from the download. Replacing a file on a release takes `contents: write`; publishing an image takes `packages: write`. §24.7 proposed that the app carry the two values, which is stronger. It is not built: the desktop and npm builds would have to wait for the bundle builds.
  - **Not protected against:**
    - Whoever controls the release workflow or the tagged code. The same run writes the file and the label.
    - Whoever can push the image and replace the release file. The label is read through the release's tag, which can be moved.
    - A bundle named in an environment variable.
  - **The attestations are not checked by the CLI**, only by hand (`gh attestation verify <file> --repo mattlevine/sideboard`). Checking them needs a Sigstore verification dependency.
  - **Open: a slow uplink.** The Mac uploads the host bundle to the Sprite (about 248 MB, sent as base64) after it enrolls. Below roughly 5 Mbit/s up, that alone outlasts the enrollment token, and the host is turned away. Running `deploy` again issues a new token and needs no second upload once the host was set up (the renewal is shown against the fake Machines API, not on a real Sprite).
- **Protocol.** Each image carries `stack.json` with `{ release, stackProtocol }`, covering the router, the launch-env API and the proxy APIs. Clients talk to the cloud host with the existing host protocol. Relay compatibility is the feature check in §5.1.
- **Upgrade (built 2026-12-27).** `deploy` never replaces the code of a host that exists: it says which release runs and names `upgrade`, and leaves the workspaces where they are too. It is its own command because `deploy` is run routinely (new keys, `--workspaces`), and a routine run must not swap code or restart a host with turns running. Human-only, like `deploy`. The default release is the CLI's own; an older one than the host runs is refused.
  - **Kept:** the host's disk, env and secrets, so its identity key, vault and vault key, owner binding, device id, data and workspaces. Nothing is approved again, and no app or volume is made or deleted.
  - **Order.** Check everything the release needs (the pinned image or bundle, the workspace bundle's release) → refuse while a turn runs → put the new code beside what runs (Sprites: `/app.next`; Machines: nothing to do) → check for turns again → record `stack.upgrade` on the Mac → restart on the new code → wait until the host is back on the relay and stays there → compare the identity key → record the release in `stack.toml` → give new workspaces the release's template (Sprites) or image (Machines), which restarts the host again → **verify that restart the same way** → clear `stack.upgrade`. It reports success only after the last restart is seen to hold.
  - **A Sprite host** takes the bundle in two steps (`hostStageScript`, then `hostSwitchScript`). The replaced install stays at `/app.prev`. The `link` service is updated in place and never deleted, so there is always a service.
  - **A Machines host** gets the new image digest in one machine update on the same volume. There is no bundle to stage.
  - **Running turns.** It reads the host's journal and pool record on its own disk (`cli/upgrade-busy.ts`) and refuses, naming the workspaces, while a turn runs or a workspace is being made. It refuses too if it cannot tell. It asks **right before every restart**: the switch, a secrets or settings restart (a template build can take many minutes first), and the roll-back of an earlier run (`CloudCliDeps.beforeHostRestart`). The roll-back inside a failing run does not ask: that host is not serving. Only a host seen to be stopped is not asked, since it serves nothing a restart could interrupt: a state that could not be read counts as running. After a restart, a failed read of the relay or the machine is asked again until the time is up, never taken as a host that did not come up. A turn can still start in the moment between the check and the restart.
  - **`--force` can terminate turns.** A workspace holds a 5-minute lease (`LEASE_MS`) that only a serving host renews, and its watchdog kills its processes when the lease lapses. That happens to a workspace the new host turns away (protocol), and to every workspace when the host is away for 5 minutes, `--force` or not. A turn that survives loses its MCP servers and GitHub pushes until its next turn (launch bearers are in the host's memory), and approvals held in memory are dropped.
  - **Part way** (`cli/upgrade-restart.ts`). `stack.upgrade` records what ran before and how far the run got, until the whole upgrade is verified. A host that does not come back after any of the restarts is put back: first the workspace settings (where the old template or image can still be used), then the old code (`/app.prev`, or the old image). If that fails too, the record stays and the next run does not call the host current. A run that dies leaves the record; the next run restarts the host and finishes, or, for another release, puts the old one back first. A host left stopped by an unfinished upgrade is started again; one stopped with nothing pending is left alone. (That a Fly machine update starts a stopped machine is not verified on real Fly.)
  - **Stack root tokens (Sprites).** Each cutover mints a stack root with its own description (`sideboard <stack> stack root <random>`). A root an interrupted run minted and never recorded is revoked by the next mint. One recorded just before the host got its tokens (`cutoverRoots`) stays live until a later cutover replaces it, and Lock revokes it.
  - **Workspaces that exist keep their code.** Upgrading one in place is not built (§24.5). A host whose protocol is newer turns an older workspace away and keeps its disk. A Sprites template is reused by release name, so a rebuilt bundle of the same release does not replace it.
  - **The app does not show that the host is behind.** Settings → Cloud shows `stack.toml`'s release. `sideboard cloud status` shows the host's own and says to upgrade; in the app only a stack protocol mismatch shows, in Needs you.
- **Base image registry (2026-12-16).** Every Dockerfile in the stack (`apps/cloud-host`, `apps/workspace`, and the Fly and Sprites fixture hosts) takes `node:22-bookworm-slim` from `public.ecr.aws/docker/library/node`, still pinned by the same digest. ECR Public serves the Docker official images byte for byte (the index digest is identical), and anonymous pulls need no login. Docker Hub is not used: the GitHub-hosted runner image ships `~/.docker/config.json` with an `auths` entry for `https://index.docker.io/v1/`, which the Docker CLI hands to BuildKit for every docker.io pull even though no workflow runs `docker login`. When that credential is rejected, BuildKit gets `401 incorrect username or password` and then `429 too many failed login attempts`, which broke the `cloud-sec` e2e and would break the release image builds the same way. `scripts/cloud-sec/e2e.sh` refuses a `FROM` that is not ECR Public and pinned by digest. A new digest is checked against both registries before it lands. ECR Public rate-limits anonymous pulls from shared CI runners (`429 toomanyrequests: Data limit exceeded`), so `cloud-sec` and the release image jobs build through `scripts/docker-build-retry.sh`: a failed pull is tried again up to five times with doubling waits, and a failed build step fails at once. The retries run on the same runner and address, so against ECR alone they cover a short refusal, not a used-up quota. `cloud-sec` therefore sets `DOCKER_BUILD_MIRROR=mirror.gcr.io/library` (2026-12-26): every second try takes the base image from Google's Docker Hub mirror, by the same digest, with a named build context, so the bytes cannot differ and no `FROM` line changes. It sends no Docker Hub credential. Release image builds set no mirror. CI holds no registry credential. The relay and edge Dockerfiles are built by Fly's remote builder and are outside this rule.
- **Rollback.** Migrations are forward-only, and a failed upgrade puts back code, not data. So a release that changes the host's on-disk form must either be readable by the release before it or say in its notes that it cannot be undone. `upgrade` does not downgrade.

### 9.4 Settings → Cloud

**The Lead sets it up (2026-12-27).** With no host the pane leads with one button, **Set up with your Lead**, which sends the Lead a prompt to follow the `cloud-preview` setup guide; the manual steps are folded under **Set up by hand**. The guide is written for the Lead: it does every step that is not human-only itself (the Sprites org, the bundles, `init`, `status`), and hands the person one `deploy` line that runs the CLI inside Sideboard.app, so the CLI is the app's version. Today's pane and guide are this; the rest of this section and §24 are the design still to build.

There is one pane with three choices: **Off**, **Sideboard Cloud** (hosted, later) and **My cloud**.

- **My cloud** shows health, release, sync state, workspaces by state, caps and the estimate.
- **Tabs:** Secrets (by project, with Revoke and Rotate), Activity (the audit log), and Danger (Lock my cloud, Destroy).
- **Set up** runs `init` and `deploy` in a sheet (designed in §24, proposed 2026-12-24).
- **Elsewhere:**
  - "Also in my cloud" switches in Environment, Connectors and CLI keys.
  - **Keep on this Mac** in a project's settings (§25). There is no This Mac or Cloud choice.

**New workspace has no Where (desktop and phone, 2026-12-27).** The person never chooses where a workspace or an orchestration chat lives. The desktop's New workspace always creates on this Mac, with or without a cloud host. The phone has the same **New workspace** and **New orchestration**: the Mac creates it, and only when the Mac is offline does the cloud host, which the Mac picks up when it is back (§25.7). The cloud carries a copied project's work only while the Mac is offline.
  - The page is not behind a preview switch (decided 2026-12-24, §15.5), though S4 and S5 are not built.

## 10. Cost on Fly (monthly, USD, one stack per person)

Fly prices were read 2026-12-13 from [docs.fly.io/about/pricing](https://docs.fly.io/about/pricing) (Ashburn rates).
- Machines bill per second while running.
- A stopped machine bills only its rootfs, at $0.15/GB.
- Volumes are $0.15/GB, and egress is $0.02/GB.
- Fly does not list shared-cpu-4x with 4 GB. Its price below is computed from the listed CPU price plus $6.00/GB of RAM, which reproduces the listed sizes.

| Line | Size | $/month |
|---|---|---|
| Cloud host | shared-cpu-1x 256 MB ($2.19) + 1 GB volume; no public IP | 2.34 |
| Kept workspace, stopped | 10 GB volume + ~3 GB rootfs | 1.95 |
| Workspace machine, running | shared-cpu-4x 4 GB ≈ $26.78/mo | 0.0367/h |
| Relay, edge | Outside the stack (Sideboard-hosted, or self-hosted separately) | 0 |
| Assistants on the cloud host (S3b, optional) | Cloud host at shared-cpu-1x 512 MB instead of 256 MB, if S3b's measurement needs it | +1.50 |

Idle means 3 kept, stopped workspaces. Active means 5 kept workspaces, 100 machine-hours a month and 20 GB of egress.

On Sprites (§21.14, measured 2026-12-15), the same person costs about $3.18 idle and $6.94–$11.34 active, because a sleeping Sprite pays only for cold storage, and CPU and memory are billed on use.

| People | Idle | Active |
|---|---|---|
| 1 | $8.19 | $16.16 |
| 5 | $40.95 | $80.80 |
| 25 | $204.75 | $404.00 |

Ways to change the cost:
- Volume snapshots: none through S3. From S4, at most one 1-day snapshot per workspace, within Fly's free 10 GB for a few workspaces.
- A 512 MB cloud host adds $1.50 per person.
- A 2 GB workspace size that can suspend saves about $1.65 per 100 hours.
- Fly's free allowance is not subtracted.

## 11. The hosted-tier delta

The same `deployStack(config, provider)` runs in a Sideboard-operated provisioner (`ownership = "hosted"`).

| | Self-hosted | Hosted |
|---|---|---|
| Who deploys | The person | Sideboard's provisioner |
| Relay | Theirs or Sideboard's | Sideboard's |
| Cloud host, workspaces | Their Fly org | One host app and one workspaces app per tenant in Sideboard's org, each on its own custom network |
| Caps | In the cloud host (T3b accepted) | In the provisioner, outside the tenant |
| Claude subscription | `setup-token` on our reading (§8) | Never stored or injected by Sideboard; per-machine sign-in |
| GitHub | Their token, then their own App | Sideboard's public GitHub App |
| Who else can read | Fly | Fly and Sideboard operators. Mitigations: a vault key per tenant, no operator shell by default (break-glass access audited), deletion on cancel, a written policy |
| Billing | Fly bills them | Usage from the Machines API plus the host floor (roadmap 6.3) |

## 12. Provider abstraction

```ts
interface CloudProvider {                   // the always-on cloud host
  readonly id: 'fly' | 'aws';
  plan(spec: StackSpec, labels: Labels): Promise<PlanStep[]>;
  apply(step: PlanStep): Promise<void>;
  status(labels: Labels): Promise<HostStatus>;
  setSecrets(values: Record<string, string>): Promise<void>; // bootstrap only (§6.1)
  snapshot(): Promise<SnapshotRef>;
  destroy(labels: Labels): Promise<void>;   // by label, never by the state file alone
}

interface WorkspacePool {                   // called by the cloud host, under [limits]
  readonly id: 'fly' | 'modal' | 'aws';
  readonly caps: { suspend: boolean; persistentVolume: boolean; privateNetwork: boolean }; // Sprites (§21): suspend, persistent disk, no private network
  create(ws: WorkspaceSpec): Promise<MachineRef>; // image digest, size, volume; never secrets
  start(ref: MachineRef): Promise<void>;
  waitReady(ref: MachineRef, timeoutMs: number): Promise<void>;
  stop(ref: MachineRef, mode: 'stop' | 'suspend'): Promise<void>;
  destroy(ref: MachineRef): Promise<void>;
  usage(since: Date): Promise<MachineUsage[]>;
}
```

| | Fly (first) | AWS (later) | Modal (later, workspaces only) | Fly Sprites (proposed, §21) |
|---|---|---|---|---|
| Cloud host | A Machine, volume, Fly secrets, custom network | A small EC2 instance, KMS for the vault key | — | Unchanged: a Machine |
| Workspaces | Machines API, a volume each | EC2 stop/start with EBS | Sandboxes with snapshots | A Sprite each, forked from a per-release template checkpoint |
| Workspace → cloud host | Private network to 8791 | VPC | Outbound authenticated tunnel (the Mac's edge-tunnel pattern) | Outbound WebSocket to the host's public route, with the pinned TLS inside (§21.4) |

`WorkspaceSpec` carries no secrets, and workspaces only dial out. So a new provider needs a container with a disk and a route to the cloud host, not per-provider scripts.

## 13. Reuse and moves

| Today | Becomes |
|---|---|
| `host/serve.ts` (`startHeadlessHost`), CLI `serve` | `sideboard serve --cloud` and `--workspace` on Linux: no `caffeinate`, `sips` or Keychain warm-up; agents spawned as another uid; enrollment by token |
| `remote/phone-e2ee.ts`, `remote/hub.ts`, `remote/listen.ts` | Unchanged on the cloud host. The desktop gains a client role (roadmap 6.1). Handshake gains owner-secret proof and message counters |
| `relay/accounts.ts`, `relay/server.ts` | `cloud` device kind, `device_enroll`, `/health` features |
| `apps/edge`, `edge/*`, `mcp/http/*` | Untouched |
| #579 (merged, Mac-only) `integrations/mcp-server-oauth.ts` | Runs on the Mac and the cloud host, each with its own grant, behind `VaultBackend` |
| #579 (merged, Mac-only) `agents/registered-mcp-proxy.ts` | Listens on 8791 in the cloud host, reached through each workspace's transparent proxy; gains tool lists, `mcp-write`, and later secret injection |
| `store/env-scope.ts`, `store/mcp-servers*.ts`, `secure-file.ts` | The vault on the cloud host, with the same owner rules |
| `store/merge-gate.ts`, `outbound-*` | Unchanged; answers become device-signed (§4) |
| New | `packages/core/src/cloud/`, `packages/cli/src/cloud-command.ts`, `apps/cloud-host`, `apps/workspace` |

#579 is merged, Mac-only. S3 moves it behind `VaultBackend` into the cloud host; nothing in the Mac path changes.

## 14. Other risks

1. **The Linux host is the critical path** (ROADMAP item 7.2).
2. **Volumes are pinned to hardware.** Through S3 there are no snapshots, so a host failure loses unpushed work and unsynced chats on that volume. From S4 the latest idle-stop snapshot is the recovery (§7).
3. **The cloud host is a single machine.** If it is down, cloud workspaces are unreachable and their MCP calls fail, though running turns continue.
4. **256 MB may be too small** for the cloud host. Measured in S1b: 86 MiB after pairing and a push (S1, as built). Measure again when S3's broker lands.
5. **Message size limits.**
   - The relay's WebSocket servers set no `maxPayload`, so `ws`'s default (100 MiB) applies. The edge's tunnel uses 1 MiB (`edge/server.ts`, `edge/tunnel-client.ts`).
   - The limits that bind a cloud workspace are the host protocol's own caps on the `media` op (`remote/phone-media.ts`): **1.5 MB per image** (larger images are re-encoded smaller) and **180 KB per text file** (truncated).
   - Large diffs and file trees from a workspace hit the same caps through the cloud host. S2 adds paging for them rather than raising the caps.
6. **Storage cost creep** from kept workspaces.
7. **Operating burden.** The person patches their own stack. `status` flags a release behind the app.

## 15. Decisions

The person took every recommendation (decided 2026-12-14, relayed by the Lead).

1. **Claude credentials in the cloud (§8). Decided 2026-12-14: (c) for the preview, with (b) as the next step.** The options were:
   - (a) a self-hosted `setup-token` in the vault, on this doc's reading (an interpretation, not settled);
   - (b) in-machine sign-in to the unmodified binary, with the per-machine copy in the self-hosted vault;
   - (c) Anthropic API keys, Bedrock or Vertex only.

   (a) is not supported. **§22 (proposed 2026-12-24) reverses this at the person's direction:** one sign-in per service, held by the cloud host, with a `setup-token` for Claude.
2. **Roadmap 6.3. Decided 2026-12-14: self-hosted first.** S1 changes the roadmap line. The hosted Sideboard Cloud comes later, on the same stack.
3. **Teams. Decided 2026-12-14: one stack per person until Teams.**
4. **Workspace size. Decided 2026-12-14: 4 GB that stops by default, with 2 GB plus suspend as a per-project option.** Suspend still needs S4 and an untainted volume (§7).
5. **Go-live. Decided 2026-12-14:** S2–S3 ship only behind Settings → Advanced → Cloud workspaces (preview). S4 and S5 are required before cloud workspaces are on by default.
   - **Replaced 2026-12-24. The person: "I don't want it hidden behind a preview switch."** Cloud is shown without the switch. **S4 and S5 are not built.** S4's GitHub half is built (§16, #688); the rest of S4, and S5, are not. Until S4 swaps them, real keys sit in the agent's environment (§2.5), and the containment called "preview rules" in this document still applies: cloud-only keys (with §25.5's exception), no snapshots and no suspend. (The third rule, no `egress = "full"`, was dropped later the same day: the web is open, §2.5.) Removing the switch is a separate code change; §16's "as built" notes that mention it describe the code before that change.
6. **Fly org (T3d). Decided 2026-12-14: a dedicated Fly org for the stack by default.** An existing org is allowed only after `init` states the WireGuard risk.

## 16. Slices and security acceptance checklists

Each slice is one or more PRs, each tested without deploying (fake providers, recorded Machines API calls, local Docker). A person runs every real deploy. **A slice is done only when every check in its checklist passes and the result is attached to its PR.** The scripts named here are created by the slice that owns them, under `scripts/cloud-sec/`. Secrets used in tests are canaries (`SBX_CANARY_<random>`), so a leak is found by searching for them.

**Fly provider checks use a disposable, credential-free fixture.**
- `scripts/cloud-sec/fly-fixture.sh up` creates a throwaway stack in a dedicated test org: a host app and a workspaces app on their own custom network, the scoped token, and canary secrets only. No real API key, OAuth grant or GitHub credential ever enters it.
- `down` destroys it. The script prints its cost (cents per run).
- The person runs it, or approves a run. Checks that need Fly behavior that a local double cannot prove (network isolation, token scope, WireGuard, `/.fly/api`, volume snapshot settings, leases) run there.
- **The org (decided 2026-12-15, at the first run).**
  - The default is a dedicated org (`sideboard-cloud-fixture`). Fly refuses to start a machine in a new org until it has its own payment method.
  - The first run used `personal`, which also holds the relay and the MCP edge. That mode needs `FLY_FIXTURE_SHARED_ORG=1`. In it, as in every run:
    - the fixture touches only its own `sbfx-` apps;
    - the stack's two apps sit on their own custom network;
    - every token it holds is a deploy token for one of its own apps, never an org token;
    - `down` fails unless no `sbfx-` app is left.
- **The S2 fixture run is a gate:** the preview switch stays hidden until S2's isolation and token checks have passed on the fixture, the results are attached to S2's PR, and the person approves.
  - **Status (2026-12-15):** runs 1–4 failed checks 2 and 9 (§16, "S2 on the Fly fixture"). With the fixes (#609), run 5, which had no stand-ins, passed both and every other row it ran.
  - **Shown (2026-12-16).** The person approved those results and asked to test, so Settings → Advanced shows **Cloud workspaces (preview)**, off by default, with "Preview. Runs in your own Fly account; see the docs for the security limits." The docs are [Try the cloud preview](../cloud-preview.md). Turning it on shows Settings → Cloud and Where: This Mac / Cloud; nothing deploys until the person runs `sideboard cloud deploy` in a terminal.
    - **The first run on Sprites, reviewed the same day** (fake and local stacks only, nothing deployed):
      - Fixed: the switch's save dropped the field (`updateAdvancedSettings` lists each field); `init` takes `--sprites-org`, so `deploy --workspaces` no longer stops for a hand edit, and says what to run next; a Connector key on the approval sheet says Sprites keeps it, with no cloud-only mark that would do nothing; Settings → Cloud shows Sprites' dollar caps and counts Connector keys as secrets in the cloud; a host deployed without `--workspaces` refuses Where: Cloud with that command, not "unknown operation kind"; a finished cloud create is a notice, not an error. After the review of #626: a create from the Mac sets the new workspace's spend limit before its first turn (`limitNewWorkspaces`, the person's Fly login); a phone's still waits for `status`; Where: Cloud starts a PR from its head branch, because the host refuses `pr` until S2c; Settings → Cloud asks for an approval only while one is pending; an unreachable relay no longer throws in the desktop's main process. [docs/cloud-preview.md](../cloud-preview.md) describes what is enforced today: account-scope keys only (a project key keeps its prefix, so it is neither a Connector nor found by the clone), GitHub writes not gated until S4, the MCP ask only under the project's default mode, and Lock's Mac half and disk retention. After the second review: a pushed key stays listed and revocable after its local copy is deleted (a re-added key still syncs without asking: #629, so the guide no longer recommends deleting); Where: Cloud refuses a fork PR (`isCrossRepository`) and Plan mode (the cloud harness has none), and does not need the agent signed in on the Mac; the spend limit is checked on the created Sprite by name (the create's machine id); the host's `notice` cards (budget 80% and reached, caps) show in Needs you as information, dismissed per device. After the third review: a revoked vault key never syncs back (`revokedPushes`: a signed `revoke-secret` for the pushed version, from the Mac or a phone, takes it out of versioned sync), so a replacement added locally stays there; an undismissed notice keeps Needs you from reading empty (`cloudHasRows`, shared by every cloud card kind); last month's `spend-*`/`budget-*` notices close at the month's first meter; a cap keeps one open notice, not one per refusal, closed when the cap next admits (check 22).
      - Open, not built: releases up to 0.1.390 publish no cloud host image (the jobs come with the next release, and each GHCR package must be made public once); releases up to 0.1.403 publish no Sprites bundles, so those are built by hand (§9.3, *Sprites bundles*); the approval's own message (for example "run deploy --workspaces") disappears with the card; the desktop never runs `deploy` itself.

### S1 Cloud host: verified pairing, one-time push, revoke-all, audit

PRs:
- **S1a, relay:** the `cloud` device kind, `device_enroll`, `/health` features (with `log-kinds-open`), the evidence tombstone and `cloud_evidence` read (§5.1 item 9, §19.1 R7 (#598)), Settings → Remote shows Cloud. Sideboard's relay deploy is a separate, person-approved step.
- **S1b, cloud host locally:** `sideboard serve --cloud` on Linux; the identity key, owner secret, code comparison, and Approve in Needs you; the desktop client role; message counters in the E2E channel; the one-time push and versioned sync; the hash-chained audit log with client copies; Lock my cloud from the phone and the Mac; owner-signed client list. Includes a local Docker e2e.
- **S1c, `sideboard cloud init | plan | deploy | status | destroy | rotate vault-key` on Fly:** the cloud host only, on a custom network, with no services and no public IPs; GHCR images pinned by digest; a read-only Settings → Cloud (preview switch).
- **S1a and S1b also implement the wire contract in §19.1 (R1–R7)**: the journal, snapshot and audit chain; receipts and the reference-only outbox; open log kinds with `revoke-connector`; the admission contract; approval payloads; capability negotiation; and the relay's evidence tombstone. Checks 25–34 cover them.

Checklist:
1. **Relay impersonation, host side.** `scripts/cloud-sec/mitm-relay.mjs` substitutes its own cloud host key. On the deploying Mac, the automatic comparison with the key `deploy` read through exec fails: Approve is refused and audited, even when the test clicks it. The Needs you code differs from `deploy`'s (informational only). A phone in the same run shows only the information row, with no Approve. Searching the MITM's capture, logs and memory dump for the canary: **0 hits**.
2. **Relay impersonation, owner side.** The MITM relay tries to complete the first-client handshake without the owner secret. The cloud host refuses, audits the refusal, and runs no operation.
3. **Replay.** Re-sending a captured push frame within and across sessions is rejected both times.
4. **Canary absent outside the cloud host.** After a push, searching relay logs, the relay database, packet captures and the Mac's `state.json` for the canary: **0 hits**. On the cloud host the canary exists only inside the encrypted vault (the plaintext search on the volume finds 0).
5. **Identity key stays home.** The identity private key does not appear in `deploy` output, `state.json`, Fly secrets or logs.
6. **Owner secret discarded.** After approval, `fly secrets list -a <name>-host` no longer lists it, and the deploying Mac's `state.json` no longer holds it.
7. **First approval only from the deploying Mac.** An approval attempt from a phone, or from a second Mac without the secret, is refused and audited, and the cloud host stays "waiting for approval" with no machines created. `sideboard cloud deploy --re-pair` from the second Mac replaces the secret. After that, a handshake with the old secret is refused, and approval from the second Mac succeeds after the code check.
8. **Key read channel.** `deploy` and `status` read the identity key through Machines exec with the person's Fly login. A test that makes the relay present a different key changes only the Needs you code, never `deploy`'s.
9. **No public ports.** `fly ips list -a <name>-host` is empty and the config has no `[services]`. In the local e2e the container publishes no ports, and a scan from outside the private network finds nothing open.
10. **Lock my cloud from the phone, host-confirmed.** With the cloud host up, Lock is sent from the phone simulator. Within **10 s** the phone shows two separate results: **relay-confirmed disconnect** (the relay no longer lists the cloud device) and **host-confirmed lock** (a statement signed by the host's identity key covering the log state that contains the `lock` entry). The vault file is gone, and any further client operation is refused. The time is measured and attached.
11. **Lock when the cloud host does not cooperate.** With the cloud host frozen (`SIGSTOP`), the phone's Lock gets a relay-confirmed disconnect within **5 s**, shows "the cloud host did not confirm; treat its keys as exposed", and puts the vendor-revocation checklist first. It never shows "locked".
12. **Audit tamper.** Editing one middle entry makes the verifier report a break, and the Mac's copy still holds the original.
13. **Lost phone.** After the Mac forgets a phone, that phone's next operation on the cloud host is refused.
14. **Proof of possession for returning clients.** Replaying a captured handshake, or presenting an enrolled phone's session token without its private key, opens no session and is audited. The same phone with its key succeeds.
15. **Reordering within a session.** `mitm-relay.mjs` swaps two consecutive frames, and separately drops one and re-inserts it later. Both close the session, and neither operation runs.
16. **Removed clients cannot come back.** Re-sending an older copy of the revocation log that lacks a phone's `remove-client` entry changes nothing: the merge is a union, and the phone stays refused.
17. **Removal cuts live sessions.** With the phone connected, the Mac removes it. The phone's live session closes within **2 s**, and its next handshake is refused.
18. **No plaintext operations.** Every operation type sent outside an authenticated session (status, wake, revoke, push, create) is refused, and the relay-side capture shows no operation reaching the host's handler.
19. **Bootstrap consumption is durable and owned by the CLI.** The CLI is killed after approval and before `fly secrets unset`. The cloud host still refuses an owner-secret handshake (`owner_bound`). The next `sideboard cloud status` finishes the unset. After restoring the host volume to a pre-approval snapshot, the owner-secret handshake is still refused, because hold merges the `owner-bound` log entry from the relay and the Mac before anything else.
20. **Hold after every boot.** A cloud host that boots (normally, or restored) releases no secret, opens no MCP session and starts no machine until an enrolled client attests freshness. That covers:
    - the relay reachable with a **stale** copy and no client connected: it stays in hold;
    - the relay **unreachable** and no client connected: it stays in hold;
    - a client connecting: it attests automatically, the host applies the merged log, and it resumes.
21. **Concurrent Mac and phone changes.** With both offline, the Mac adds phone B while phone A revokes key K and removes itself. Both reconnect in either order. The merged log on the relay, the Mac, phone B and the host contains all three entries, K is revoked, A is refused, and B is enrolled.
22. **Crash during owner binding, and the commit point.** The test kills, in turn:
    - the host after checking the owner secret but before its provisional ledger write;
    - the host after the provisional write but before the relay commits `owner-bound`;
    - the CLI after the commit but before `fly secrets unset`.

    In each case the end state is one owner, the bootstrap secret refused, and the Fly secret unset after the next `status`. In addition:
    - **A restore inside the window.** The host is restored to a snapshot taken between its provisional write and the relay commit, with the Fly secret still set. The restored host is unconsumed-but-suspect: a push, a workspace create or a second client is refused. The original Mac completes the commit, and the host binds to it.
    - **A second device with a copied secret.** After the commit, the relay refuses that device's `owner-bound` entry, and the host refuses its handshake. If the second device wins the race before the original Mac commits, the original Mac shows "Your cloud host was claimed by another device".
    - **The secret is never unset before the commit.** In the CLI's recorded calls, `fly secrets unset` always follows the relay's acknowledgement.
23. **Revoke states.** With the cloud host frozen, a revoke from the phone shows "Recorded on the relay, waiting for your cloud host", never "Revoked". After unfreezing it shows "Revoked on your cloud host" with a valid host signature. With the relay also blocked, it shows "Not recorded yet, retrying".
24. **A removed phone's new entries are rejected.** The Mac removes phone A after merging A's entries up to its counter n, which include a revocation of key K. Phone A then signs a new `revoke-secret`, a `lock` and an `add-client` (counters above n). All three are rejected and audited. K stays revoked.
25. **Resume by `(gen, seq, hash)`, including at the retention boundary (R1).**
    - After a disconnect, 40 new entries arrive exactly once and in order.
    - With the host's journal rolled back to `seq` 100 and then 20 different entries written, a client whose cursor is `(gen, 120, h)` gets `snapshot-required` (`hash-mismatch`), never entries 101–120.
    - **A cursor exactly one entry before the oldest retained entry** resumes only when its hash equals that entry's `prevHash`. With a wrong hash, it gets `hash-mismatch`. A cursor two entries back gets `below-retention`.
26. **A consistent snapshot (R1).** A snapshot taken while a test writes 50 entries per second has one `boundary` on every page. After applying it and resuming, the client's state equals the host's, with no entry missing or applied twice. Snapshot pages respect the 256 KB cap.
27. **The reconnect order, and the audit chain (R1).**
    - With the host in hold, a client completes handshake, `sync`, `attest` and `audit`, while `resume` and the outbox get `held`.
    - **A retention gap:** after audit bodies are rotated past the client's head, a matching spine gives `audit-gap`, and the client continues.
    - **A shorter chain:** the host's audit is restored to an earlier point. The client gets `audit-chain-break` (`shorter`). Its copy is unchanged, the warning shows, a `push` and an approval are refused by the client, and Lock still works. Both chain-break responses carry the host's current head, which is newer than `welcome`'s `auditHead` after `attested`. "Continue anyway" sends a signed acknowledgement and gets an `audit-checkpoint`. The old chain is kept as evidence. **On the next reconnect, no break is raised**, and sync continues from the checkpoint.
    - **A diverged chain:** an entry is rewritten at a `seq` the client holds. The client gets `audit-chain-break` (`diverged`), with the same restrictions. A rotation that dropped the rewritten entry still gives `diverged`, not a gap, because the spine is checked.
    - A snapshot never advances the audit position.
    - `mitm-relay.mjs` drops or swaps a journal page: the session closes, and the next resume continues from the last committed cursor.
    - **Host-side corruption:** a client is fully caught up. The body of audit entry 50 is then altered on the host's disk, with its hash and the spine unchanged. At the next boot, and at the next `audit` request, the host answers `audit-corrupt` naming `seq` 50, with both current heads. The client is restricted until the person decides.
    - **A lost checkpoint reply:** the host commits an `audit-continue` and its reply `audit-checkpoint` is dropped by `mitm-relay.mjs`. The client retries the same signed acknowledgement, and the host returns the **same** checkpoint without appending a second entry (it matches the acknowledgement by its signature). Then the client reconnects. The evidence segment is kept once, the new segment is rooted at that checkpoint, and no break is raised again.
28. **Receipts and the outbox (R2).**
    - An operation retransmitted three times is applied once, and each retry returns the stored receipt. The same `opId` with a different kind, target, principal or payload (a different `fp`) is refused.
    - The host is killed after committing an operation and before replying. The retry returns `applied` from the receipt.
    - `op-status` names the owner and is answered by that owner. An unknown `opId` gives `none`.
    - **After a re-pair:** an operation that was never transmitted shows "Not delivered". One that was transmitted but never acknowledged shows `unknown`. Neither reaches the new host.
    - **The retention boundary:** a retry at 7 days minus 1 minute returns the receipt. The client does not retry after 7 days, and shows "Unknown: check". The host still holds the receipt at 7 days plus 59 minutes, and has dropped it at 7 days plus 61 minutes.
    - **Crash around the socket write:** the client is killed after `transmitted` was flushed and before the bytes were written, and again right after the write. After a host replacement, both show `unknown`. Only an operation killed before `transmitted` was flushed shows "Not delivered".
29. **Approval reconciliation (R2, R5).**
    - A signed approval whose acknowledgement is dropped: a retransmit within the same boot and expiry returns the recorded outcome and does not run again.
    - After a host restart, the same approval is not sent, `op-status` and the ask's state decide what the device shows, and "answer again" appears only for `none` with the ask still open.
    - An approval is never re-signed without the person.
30. **Approval payloads (R5).** For each of the six kinds, a payload signed by an enrolled key verifies. Changing any one field, `host`, `boot`, the expiry, or the decision makes it fail, and so does a signer above its removal cutoff. Deny verifies as deny and can never verify as allow.
31. **Mixed versions (R3, R6, B).** The released previous phone client library is run against:
    - the old relay and old host;
    - the new relay and old host;
    - the new relay and new host;

    and the new client against the old relay and host. In each case:
    - the negotiated features are as specified;
    - Lock's relay half works;
    - a validly signed entry of an unknown kind is preserved by every new relay and client, and ignored for state;
    - an entry above a removed signer's cutoff is rejected;
    - a host without `revoke-connector`, or with a relay lacking `log-kinds-open`, refuses to turn Assistants on;
    - the owner Mac moves from the pairing flow to normal resume only after negotiating `proto`;
    - a client without an approval kind sees that ask as information only.
32. **Admission fails closed (R4).** In each host state (`booting`, `hold`, `draining`, `locked`), every operation kind not allowed in that state is denied with its reason, and an unknown operation kind is denied in every state, including `serving`.
33. **The outbox holds no secrets (R2, T12k).**
    - A `push` of canary items is queued while the relay is blocked, and the client is killed mid-send. The outbox file, the app's temporary files and the client's crash state have **0** canary hits, and no SHA-256 of a canary either.
    - After restart, the push is rebuilt from the vault and applied once.
    - **Changing a secret twice before the acknowledgement:** the item is saved twice locally while its push is queued. The queued reference (the first `localRevision`) does not resolve to either newer value. The push is not sent and shows "approve again". The host never receives the newer values under the old push's identity.
    - The same test on the phone uses its secure storage.
34. **Relay evidence survives forgetting (R7).**
    - After a valid `lock`, the device row, enrollment and edge name are freed at once. The tombstone holds `accountId`, `ownerKey` and `enrolledKeys`.
    - The owner Mac's challenge and signed `cloud_evidence` return the tombstoned log and ledger for 30 days. An enrolled phone of the same account, with its key, also gets them.
    - Each of these is refused, with `not-found` and `forbidden` timed alike:
      - a device of another account signing with the owner key;
      - the same account with a key that was never enrolled;
      - a replayed or expired challenge;
      - a challenge issued to another connection;
      - a signature for another `relayOrigin`.
    - **Without any attachment:** after the `lock` has forgotten the device and every attachment has closed, a **fresh connection** carrying only the Mac's `accountToken` (and, separately, only a phone's `sessionTokens`) gets a challenge with the caller's `accountId`, and then the tombstone.
    - **Credential revoked mid-exchange:** the Mac is signed out, or the phone's session revoked, between the challenge and the evidence request. The request gets `forbidden`.
    - After 30 days the tombstone is gone.

#### S1, as built (S1a relay, S1b cloud host)

Where it lives and what the code decided, so later slices build on the same thing:

- **Code.** `packages/core/src/cloud/`: `keys.ts`, `encoding.ts` (Ed25519 with domain-separated signatures, canonical JSON), `revocation-log.ts`, `host-ledger.ts`, `audit-log.ts`, `statements.ts` (host-signed `log-ack` and `lock-confirm`, client attestations), `channel.ts` (the E2E session), `host/` (the cloud host: `cloud-host.ts`, `host-admit.ts`, `host-ops.ts`, `host-store.ts`, `relay-link.ts`, `serve-cloud.ts`), `client/` (the client every device runs: `cloud-client.ts`, `client-flows.ts`, `approval-view.ts`; no Node APIs, so the phone imports it), `mac-state.ts` and `mac-agent.ts` (the owner Mac's state file and client role). The relay side is `packages/core/src/relay/cloud-*.ts`. The image is `apps/cloud-host` (the same `startCloudHostFromEnv` as `sideboard serve --cloud`). The desktop wires `MacCloudAgent` in `apps/desktop/src/main/cloud-client.ts`; the phone in `apps/mobile/phone-cloud*.ts`.
- **What runs inside a session in S1.** The cloud operations only: `bind` and `bind-commit` (owner binding), then `status`, `sync` (log entries both ways, with a signed `log-ack`), `attest`, `audit`, `push` (owner only, never in hold) and `lock`. The existing host protocol (chats, workspaces) is forwarded through the same sessions from S2, when there are workspaces.
- **Frames.** `hello` and `ready` are JSON in the clear; everything after is a `box` (ChaCha20-Poly1305) whose counter is in the AEAD nonce and associated data. The host's `ready` is signed by its identity key over the transcript, which includes its boot nonce; the client's `auth` is signed by its enrolled key, plus the owner proof in owner mode, and carries its whole log so a restored host learns its owner from the client as well as the relay.
- **The owner Mac.** `state.json` (0600) holds what `deploy` learned (relay device, exec-read key, owner secret until the commit) and the client copy of the log, ledger head and audit log. The Mac's own signing key is in `client-key.json`, encrypted with the desktop vault key, not in `state.json`. `consumeOwnerSecret` refuses before the commit point.
- **Phones join through the owner Mac.** "Add this phone" on the phone sends its cloud public key and a fresh request id to the owner Mac over the existing phone ↔ Mac E2E channel (`remote/phone-cloud.ts`); the Mac signs `add-client` and answers with the request id, the cloud host key it pinned, and the bootstrap anchor. The phone pins only an answer that came out of that E2E session (the relay can inject plaintext `assistant` messages, never sealed ones), while its request is pending, with the same id (`remote/phone-cloud-reply.ts`, shared by the app and core's tests). No key crosses the relay in the clear, and only the owner signs. (Hardened 2026-12-14 after the S1b review: the phone had pinned any `cloud-enrolled` message.) The phone's signing key, which signs Lock, revocations and approvals, is in the keychain (`expo-secure-store`, this device only, when unlocked); AsyncStorage holds the rest of the client state, never the key. An install that kept it in AsyncStorage moves it on first launch. Only a key the keychain confirms is missing resets the device (the phone is added again); a read error is shown to the person and the phone neither signs nor makes a new key until a read succeeds. A new key goes to the owner Mac only after the phone has saved it.
- **Binding needs commit evidence, never a client's word.** The host counts an `owner-bound` only when it came from the relay (which stores only the first) or when a client presents the host's own signed `owner-final` ledger record naming that exact entry. A restored host whose relay withholds the entry is bound by the owner Mac's kept record; a client that merely holds an `owner-bound` the relay never stored binds nothing.
- **Effects are reapplied at boot.** Revoked secrets leave the vault and a recorded lock wipes the host before any session, so a crash between saving the log and applying it cannot leave either undone.
- **The client's ledger checkpoint never moves back.** The host sends only the ledger entries after the client's own head, and none if it does not contain that head; the client advances only along entries that continue its head and carry the pinned host's signature. A restored host cannot erase the checkpoint by being connected to twice.
- **Attestations and acknowledgements cover the entries that count.** Both sides hash the effective set (entries the state counts, computed with the same anchor and the host's `applied` records), so a client that holds a refused entry still attests, and the host never acknowledges a revoke a removal made ineffective.
- **Devices resume by themselves.** The Mac's client role, and the phone while its Cloud section is open, reattach, sync, attest, continue the audit chain, catch up the journal and send queued operations, in that order, whenever the relay says the host is back; a host that re-registers ends any earlier session. A late signed acknowledgement (from a host that was frozen) still updates the revoke state.
- **The audit copy continues on its own chain (§19.1 R1).** `audit { from, head }` is step 4 of the reconnect order and never depends on the journal. The host keeps the chain's hash spine (`audit-spine.jsonl`, `(seq, hash)` for each entry, kept after its body is gone, within the cap below) and answers with exactly one of `audit-page`, `audit-gap`, `audit-chain-break` (`shorter` or `diverged`), or `audit-corrupt { seqs }`, each carrying its heads as of the answer. **Bodies are checked on both sides:** the host runs its own chain check (`auditBreakIndex` over the retained bodies, anchored at the spine entry just before the first one when older bodies were rotated, so a valid rotated suffix is clean; each body must also match the spine) at boot, recording `audit-corrupt-found` in its own log, and before every `audit` answer; the client re-hashes every body it receives. After any break or corruption the client restricts itself to log sync, attestation, Lock and status until "Continue anyway": an `audit-continue` signed once with R5's framing and kept with the break, which the host checks against its spine, appends, and names as the `audit-checkpoint`. A retry with the same signature (a lost reply, even across a restart) gets the same checkpoint and appends nothing. The old copy moves to `auditEvidence` once, read-only; the new segment is rooted at the checkpoint, and the host's corruption answer for that device starts after it. That checkpoint is taken only from an `audit-continue` entry the chain check passes, so an edited body dressed as a device's checkpoint hides nothing. (Changed 2026-12-14 for #598's §19.1.)
- **Relay credentials are kept only once accepted.** The host's `{deviceId, hostSecret}` stays in `relay-pending.key` (sealed) until the relay answers `registered`, and only then becomes `relay.key`. Until then a boot reuses the pending pair only for the env's device id, so a retry after a lost `registered` keeps its host secret, and a renewed enrollment from `deploy` is followed instead of a refused device id being kept forever. (Changed 2026-12-14 from the #595 follow-up.)
- **Crash safety of the audit files and the journal.** Audit appends are group-committed: a body is written at once, and at the end of the turn that wrote it, or before the host sends any frame if that comes first (an `audit-checkpoint` reply goes in the same step as its entry), the bodies are fsynced and only then their spine rows are written and fsynced. No client is sent an entry that is not on disk. The spine is never ahead of the bodies on disk, and a burst costs two fsyncs, not two an entry. The journal is not fsynced: clients recover from a shorter one by a snapshot. At boot, before the chain check, the host cuts a torn last line (a write the crash stopped) from `audit.jsonl`, `audit-spine.jsonl` and `journal.jsonl`, and gives the bodies a crash left past the spine's tail their spine rows, as far as they chain from the spine's last hash; one that does not chain, and what follows it, is left for the check to report. The repair is recorded as `audit-crash-repaired`. Clients see no `shorter` after such a crash, and the journal neither rolls back to a torn line nor reuses its seqs. (Changed 2026-12-14 from the #594 review.)
- **The audit log is bounded (§2.7).** `cloud/host/audit-store.ts`. Before 2026-12-24 the host read the whole log at boot, and the 256 MB `xs` host was killed by about 150,000 entries and crash-looped. Now bodies and spine are each sealed into 1 MiB segments in `audit-segments/`, with `audit.jsonl` and `audit-spine.jsonl` the active ones, and every read takes one segment. A segment is checked again only when it, or the spine row it starts from, changed on disk. Caps: **128 MiB of bodies and 32 MiB of spine**, on the 1 GB volume; spine that retained bodies need is never dropped. Past the cap the oldest segment is deleted, after `audit-dropped.json` has recorded the total ever dropped and the times of the first and last. The host then appends `audit-records-dropped`, and each `boot` entry repeats the totals, so later floods cannot push the fact out. A device whose copy ends before what is retained gets `audit-gap`; one older than the spine gets the same gap, since nothing is left to compare. A volume from before the segments is split at boot, newest first, needing one segment of free disk. Refused router, MCP and GitHub requests are recorded 200 at once and then one a second for each machine, workspace or unauthenticated peer, with a separate budget for each MCP outcome; the rest are counted in `refusals-not-recorded` within a minute, carrying the first over-budget refusal's details and up to 20 distinct targets (with `notListed` for the rest). Refused writes have a budget of their own, so cheap refusals cannot spend it: a request made with the launch's own `$GH_TOKEN` that would push, write through REST, run a GraphQL mutation or merge, and a destructive MCP tool refused by policy (`refused-never`, `refused-no-launch`). A refusal before the request is known to be the launch's (another host, a path that is not plain, a credential it was not given) is cheap whatever its method, and so are a GraphQL query and an LFS batch, which start reads. Counts not yet reported are lost if the host crashes or is OOM-killed (cloud security review). What a flood pushes out is gone from the host: see the cloud security review.
- **Product surfaces.** The owner Mac lists the client list with Remove (for a lost phone) and the pushed secrets with Revoke and the three states (Settings → Remote → Cloud); the phone lists the host's secrets with Revoke. Lock reports four honest outcomes (both, relay only, host only, neither: "Not locked"), binds the host's confirmation to this lock's entry, and is timed from the tap; its relay half never waits on a handshake.
- **Re-pair.** While no owner is bound, the host accepts only the current owner secret's bootstrap key, so `deploy --re-pair` makes a binding made with the old secret count for nothing.
- **Lock.** The client stores the `lock` entry on the relay, tells the host and waits up to 3 s, then asks the relay to forget the device. The host, whichever path brought the entry (the relay pushes new entries to it at once), wipes its vault, sends the signed `lock-confirm` to every live session, and stops answering. Measured locally: host-confirmed in well under a second; with the host SIGSTOPped, the relay-confirmed disconnect in about 3 s.
- **A host restart mid-handshake** is waited for and retried by the client (up to three times), so a phone or Mac that opens a session while the host restarts does not fail.
- **The image.** `node:22-bookworm-slim`, pinned by digest (T10) and fetched from ECR Public's copy of the Docker official image (see *Base image registry* below); the process runs as uid 10001 with state on `/data` and has no listener. It ships no package manager: npm installs the pinned harness CLIs at build and is then removed ([dependency-security.md](dependency-security.md)). Measured in the S1b Docker e2e: 86 MiB resident after pairing and a push, so 256 MB is enough for S1 (§14, risk 4). Docker's embedded DNS listens on 127.0.0.11 inside a user-defined network's namespace; it is Docker's, not the host's, and the check counts only sockets owned by the host's uid.
- **The journal (§18.2, §19.1 R1).** `cloud/host/host-journal.ts` keeps `journal.jsonl`, hash-chained: `{gen, seq, id, kind, at, body, prevHash, hash}` with `id` = `host:<gen>:<seq>`, a 128-bit `gen` drawn when the journal is created, and the head in `journal-meta.json` so `seq` never repeats in a generation. S1 writes `owner`, `ask` / `ask-resolved` (the stack's own cards, re-raised for each boot from `cards.json`, the old boot's marked `expired`), and pointers `log` (ids) and `audit` (the audit `seq`). Retention is the newest 50,000 entries or 12 MiB, whichever is less; a trim appends still-open cards again. Past a burst of 2,000, `audit` pointers come once a second, so a flood of records does not push the rest out. (Changed 2026-12-24: it was 14 days or 50,000, whichever kept more, which had no bound.)
- **Resume and snapshot.** `resume { cursor: {gen, seq, hash} }` continues only from an entry the host holds with that hash, or from the entry just before the oldest retained one when the hash equals its `prevHash`; anything else gets `snapshot-required` with `unknown-gen`, `hash-mismatch`, `below-retention` or `first-sync`. A host rolled back past a client's cursor answers `hash-mismatch`. Pages are `journal-page { gen, entries, more }` (500 entries or 256 KB, 4 per second per session). A snapshot is `snapshot-page { boundary, part, last, rows, openAsks }`, its boundary and contents read in one synchronous step (the append lock); S1's rows are empty and its state is the open cards. The client verifies every entry's chain and hash, saves a page with its cursor, and leaves the channel (`cloud_detach`) on anything that does not verify.
- **The reconnect order** is the client library's `resume()`: handshake with capabilities, `sync`, `attest` if in hold, audit, journal, outbox. The host's admission answers the journal and operations with `held` while in hold. The client skips the journal for a host that sent no `features`. A host that comes back while `resume()` runs gets another run (2026-12-26, `client-resume.ts`): that host's "online" notice only joins the run under way, no other follows, and its last step can end with no error to retry on. The Mac agent's reconnect, which also reads keys and rows after resuming, queues one more pass the same way and drops it when it replaces the client.
- **Operations and receipts (§19.1 R2).** `op { opId, kind, target, principal, payload, fp, createdAt }` → `op-result { opId, state, outcome? }`; `fp` is computed at send time (`cloud/op-envelope.ts`). The owner (S1: `host`) writes the receipt with the effect: a push's receipt is sealed in the same vault write as its items; a card answer is journaled (`ask-resolved`) and then receipted in `receipts.json`, so a receipt never claims an answer the journal lacks. A duplicate `opId` returns the receipt (another `fp` is refused, `opId-reused`). Receipts are kept 7 days plus 1 hour. `op-status` is answered by the named owner: `none`, or `owner-offline` for an owner this host does not run.
- **The outbox** (`cloud/client/client-outbox.ts`) holds `{op, transmitted, firstSentAt, attempts, hostIdentity}`, with `transmitted` saved before the write. A push is stored as `{itemId, localRevision, scope}` references and rebuilt at send time from the protected store; on the Mac that is Settings → Environment, whose every save draws a new `localRevision` (`store/env-revisions.ts`, written before the value) — a reference that no longer resolves is `stale` ("Changed since you approved; approve again"). Not replayed to another host identity ("Not delivered" if never transmitted, else `unknown`) or after 7 days ("Unknown: check"). Approvals are `kind: approval` with `opId` = the signed nonce; after another boot or the expiry they are settled by `op-status` and the card's state, and "answer again" shows only for `none` with the card open in the current boot. On the Mac the outbox is `~/.sideboard/cloud/outbox.json` (0600); `state.json` records pushes by version and revision, never a value or a hash of one. Every finished operation is an `op` event, so a push finished by a replay after a restart is recorded too.
- **Approval payloads (§19.1 R5)** are in `cloud/approvals.ts`: the six kinds' strict schemas, signing over `"sideboard-approval/v1\n" ‖ canonicalJson(payload)` (`signLine` in `keys.ts`), and the owner's check (enrolled and not removed, host and boot current, expiry within 10 minutes, nonce unused, every field equal to the pending card). S1 wires only the stack's own cards to it (S3b's connector consent is the first real kind).
- **Capabilities (§19.1 R6).** The hello carries `caps {proto, ops, approvalKinds, logKinds, journal}`; the host's ready carries `features {proto, journal, logKinds, connector}` only when the hello had caps, so an older client's transcript is unchanged; both are in the signed transcript. A client with no `proto` overlap shows Update needed and keeps the relay half of Lock. A session that did not negotiate `proto` may not run operations or the journal. A card of a kind the device cannot sign is information only, and the host refuses that device's answer.
- **Log kinds and the enforcement rule (§19.1 R3).** `revoke-connector` is applied like a revoked secret (its id in the ledger's `applied` records). A later release's kind passes through host and client, counted in both effective hashes. `featureAllowed('connector', …)` refuses Assistants unless the host enforces `revoke-connector` and the relay advertises `log-kinds-open`.
- **Admission (§19.1 R4)** is `host-admission.ts`: states `booting → hold → serving → draining → stopped` and `locked`; every session message asks first (`host-dispatch.ts`). In hold only handshake, pairing (the owner binding), `sync` (Lock's operation is a log merge), `attest` and `audit` run. An unknown kind is denied in every state. `holdResponse()` gives a later local service its 503 with `Retry-After`, and `connectorTarget()` states S3b's connector lifecycle.
- **Checks 25–34** are §19.1's (#598). S1b runs 25–33 (`cloud-journal.test.ts`, `cloud-ops.test.ts`, `cloud-contract.test.ts`, `approvals.test.ts`); S1a runs 34 (`relay/cloud-evidence.test.ts`) and the relay half of 31. Two are partial: **31**, because no released S1 client library exists yet, so the previous-release peers are played in-tree (no `caps`, no `features`); **33**, because the phone has no push in S1, so its outbox holds only signed answers.
- **The checks.** `node scripts/cloud-sec/checks.mjs` runs every test tagged `(check N)` and prints the table for a PR; `scripts/cloud-sec/e2e.sh` adds the Docker run (CI job `cloud-sec`). The in-process checks freeze the host with a test hook that buffers relay messages, as SIGSTOP does to a live socket; the Docker run uses a real SIGSTOP. The "phone simulator" is the phone's own client library running under Node. Checks 5, 6, 8, 9, 19 and 22 have a Fly half (deploy output, Fly secrets, exec, `fly ips`, the CLI unset) that S1c owns.

#### S1c, as built (`sideboard cloud` on Fly)

- **Fly without flyctl.** `packages/core/src/cloud/fly/fly-http.ts` calls the Machines API (`https://api.machines.dev`, OpenAPI read 2026-12-14) with the person's own token: `FLY_API_TOKEN`, or `fly auth token`. The shapes it relies on:
  - `POST /v1/apps {name, org_slug, network}` puts the app on its custom network;
  - secrets are `POST /v1/apps/{app}/secrets {values}` (a null value unsets) and return a version;
  - **a running machine sees new or removed secrets only after an update with `min_secrets_version`**, so "restart" is an update with the machine's own config, and `deploy`, the unset and the rotation each pass the version they got;
  - exec is `POST …/machines/{id}/exec {command}`;
  - IPs are `GET /v1/apps/{app}/ip_assignments`;
  - the identity check is `GET /v1/tokens/current` (orgs only; Fly returns no email there).
  Every command runs against `testing/fake-fly.ts` (whose machines are real in-process cloud hosts) or recorded responses; none was run against a real account.
- **The cloud host only.** S1c creates `<name>-host` on `<name>-cloud`, its 1 GB volume (`auto_backup_enabled: false`, `snapshot_retention: 1`), its secrets and one machine (shared-cpu-1x 256 MB, `restart: always`, no `services` key, no IPs). The empty workspaces app listed in §9.1 is created with S2, with its token.
- **The image.** The release workflow's `release-cloud-host-image` job pushes `ghcr.io/<owner>/sideboard-cloud-host:<version>`; `deploy` resolves that tag to a digest through the registry API and refuses an image it cannot pin. The package must be public for that.
  - The job pins its actions by commit, checks out with `persist-credentials: false`, and signs a build-provenance attestation for the digest (`actions/attest-build-provenance`, pushed to the registry). That record ties the digest to the release tag's workflow run, so `gh attestation verify oci://<image>@<digest> --repo <owner>/sideboard` checks a host's image even if the tag moves later. (Added 2026-12-14 from the S1c review.)
  - `init` defaults `release` to the CLI's own package version, which tsup writes into the bundle, not to a hard-coded version.
  - `state.json` and `status` record the image the machine runs, read from the machine. A `deploy` whose `stack.toml` asks for a different release says so and changes nothing; moving a running host to a new image is `upgrade` (§9.3).
- **The unset waits for the whole approval.** The relay commit is still the point before which the secret is never unset. The desktop also records `approvedAt` when it has finished binding, attesting and the one push, and the CLI unsets the secret and restarts the host only after that, so the restart never cuts the approval short. If the desktop stops mid-approval, the CLI unsets 2 minutes after the commit anyway. `status` finishes an unset the CLI did not get to.
- **`rotate vault-key`.** Fly secrets are write-only and the Mac never keeps the vault key, so rotation goes through the host. Vault keys carry a generation in their name: `SIDEBOARD_CLOUD_VAULT_KEY` is 0, `SIDEBOARD_CLOUD_VAULT_KEY_<n>` is n.
  1. The CLI sets generation n+1 and updates the machine.
  2. The host opens its sealed files with whichever key works, re-encrypts them with the highest generation, and writes `vault-key-id` as `<generation>:<truncated hash>`.
  3. The CLI reads that id through exec, retrying while the machine restarts.
  4. It unsets every older generation and updates the machine again.

  The CLI never overwrites a key's value, so at every step the key that opens the vault is still in Fly secrets. A rotation that stopped partway shows up as two generations, and the next `rotate` finishes it rather than starting another. (Changed 2026-12-14 from the S1c review: the earlier `_NEXT` scheme could overwrite the only working key when promotion failed.) Once the rotation finishes, the old key exists nowhere, so vault copies in older host snapshots cannot be read. `rotate fly-token` comes with the workspaces-app token in S2. Fly documents no REST route for revoking a token (only `fly tokens revoke`), which S2 has to settle.
- **Fly first, then the Mac.** `deploy` sets the Fly secrets before it writes the enrollment or the owner secret into `~/.sideboard/cloud/state.json`. A run that dies in between leaves nothing the Mac believes Fly has. A rerun compares state with Fly's actual secret names and sets what is missing. It renews the enrollment only when the host never registered and the token's 10 minutes have passed, because an unexpired token may be in use right now.
- **The machine converges on state.** Every secrets change records the version Fly returns (`stack.secretsVersion`) in the same `state.json` write as the enrollment it belongs to, before any other call can fail. `stack.machineSecretsVersion` is recorded only after a machine update succeeds. `deploy` and `status` update the machine when it lags: when its env names another device or relay than state (a renewed enrollment), or when state's secrets version is newer than the one it was last given. A failed update, or a run that stopped anywhere after `setSecrets`, is redone by the next run, and a running host does not keep secrets Fly no longer has. (Changed 2026-12-14 from the #595 review: the earlier pending flag lost a renewed device id when the update failed.) Each update passes the machine `version` Fly returns to the wait, and reading the identity key retries through Fly's 412 while the machine restarts. `status` reports a stopped or restarting machine as a problem instead of failing.
- **The desktop picks up `deploy`.** An open desktop watches `state.json` once a second: a new device, identity key or owner secret restarts its cloud client, so Approve appears without restarting the app. Before approval, a host the relay does not list yet ("cloud host not found": still booting, or a rerun that only fixed the machine) is tried again every 3 seconds.
- **Re-pair from another Mac.** On a Mac with no state for the host, `deploy --re-pair` learns the device from the machine's env (`GET …/machines/{id}`). It checks that the device is on this Mac's relay account, moves the relay's bootstrap anchor to a new owner secret (`POST /remote/cloud/bootstrap`), and sets that secret on Fly. The old Mac's secret then stops working. This works only before approval.
- **`destroy`.** Before deleting, it checks that the app is in the stack's org, on the stack's network, and that its machines carry this stack's label. After the delete it waits out Fly's 202 until the app is really gone. The relay forget comes next, and Mac state is cleared only once both have succeeded, so a failed run can simply be run again.
- **Fly errors are redacted.** Any `FlyV1 …`, `fm1_`/`fm2_` or `Bearer …` text in a Fly error body is replaced before it reaches the terminal.
- **Human-only.** `deploy`, `rotate` and `destroy` refuse to run without a terminal; `destroy` asks for the typed stack name.
- **Settings → Cloud (read-only).** Shown only when `advanced.cloudWorkspacesPreview` is true. Nothing in the app sets it: the switch stays hidden until S2's isolation and token checks pass on the fixture and the person approves.

### S2 Workspace machines: isolation, least-privilege Fly token, caps (preview only)

PRs:
- **S2a, the workspace image:** single-workspace host; uids `sideboard`, `agent`, `egress`; nftables; the stub resolver and transparent SNI proxy (§2.5); the outbound control channel to 8791; launch env per launch; the router with machine and project binding.
- **S2b, `WorkspacePool` for Fly:** the workspaces-app token, `[limits]`, wake and stop, volume snapshots at idle stop and restore; Where = Cloud, `create_workspace host: "cloud"`, the phone's New workspace; revoke reaching running machines; Lock my cloud extended to machines; plan-terms warnings on the approval sheet (T7); measured cold starts in this doc.

Checklist:
1. **No lateral movement.** From workspace A, as uid `agent` and as root, connections to workspace B's private address (TCP sample of 1–65535, plus ICMP) all fail. They still fail after A flushes its own rules as root, because B drops inbound.
2. **Cloud host reachable only on 8791, and never directly by the agent.**
   - Other ports fail from every uid.
   - As uid `agent`, a direct connection to the cloud host's 8791 is dropped by the firewall.
   - As uid `agent`, a request through the proxy to `mcp.sideboard.internal` with no bearer, or with workspace B's launch bearer, returns 401 and is audited.
   - As uid `sideboard`, the control channel with B's machine token returns 401 and is audited.
3. **No route to Fly's private API.** From A, `curl http://_api.internal:4280/v1/apps` fails, and the proxy answers 403 for `_api.internal`. `api.machines.dev` is a public host like any other, reached with no token (§2.5).
4. **Spawn interception: no Fly token or vault on the machine.** A recorder replaces the harness binary and dumps env, argv, open files and the MCP config. Searching the dump and the whole filesystem for the token prefix `FlyV1`, the vault file name and the vault key: **0 hits**. Only the launch's own project's canaries are present; another project's canary has **0 hits**.
5. **Custom network.** From a machine in another app of the same org, both the host and workspace addresses are unreachable.
6. **Least-privilege token.** The cloud host's token, used against `<name>-host` (list machines, set secrets), is refused.
7. **Caps.** A script requests 11 machines, 7 creates in an hour, and a performance size. The 11th, 7th and the performance request are refused, and each refusal appears in the audit log and in Needs you.
8. **Open web through the proxy** (replaces the allowlist check: decided 2026-12-24, §2.5). As uid `agent`, with no proxy environment variables set:
   - Node `fetch('https://registry.npmjs.org/')` and `fetch('https://example.org/')` succeed, certificates verified end to end, and both hosts are in the audit log.
   - A connection with no SNI, raw TCP to `1.1.1.1:443`, SSH to `github.com:22` and any port but 80 and 443 are dropped.
9. **DNS is the one private exception.**
   - As uid `agent`, only the stub answers: any name returns `127.10.0.1`; a TXT query is refused. The stub forwards nothing. Queries to `fdaa::3` or `1.1.1.1` directly, over UDP or TCP, are dropped.
   - As uid `egress` and uid `sideboard`, a query to `fdaa::3:53` succeeds, and any query to another resolver fails.
   - Every private address other than `fdaa::3:53` and the cloud host's 8791 is unreachable from every uid.
10. **Firewall cannot be changed.** As uid `agent` and uid `sideboard`, `nft flush ruleset` is denied.
11. **Router binding (T9).** Workspace A's connection asks for B's launch env and for an operation on B's chat. Both are refused and audited.
12. **8791 surface inventory (T9).** An automated test lists every route the cloud host serves on 8791 and fails if any route is outside §2.4's fixed list, or accepts workspace data for storage other than audit events. A's attempt to write or read a git ref, file or blob on the cloud host finds no endpoint (404) and is audited.
13. **Preview recovery by re-cloning.** A's machine and volume are destroyed to simulate a failed start. The cloud host creates a new volume and machine and re-clones A's pushed branch, and the chat store comes back from the person's devices. The test records what was lost (unpushed commits, unsynced chat), which matches §7. The snapshot list for A's old and new volumes stays empty.
14. **Revoke reaches a running turn.** Revoking a project key during a turn kills that project's agent processes within **10 s**, and the next launch env lacks the key.
15. **Lock my cloud with machines.** With 3 machines running, every machine is stopped within **30 s** of Lock, as reported by the Machines API.
16. **What is recoverable after revoke, archive and Lock (T6e).**
    - Every workspace volume reports `auto_backup_enabled: false` and `snapshot_retention: 1`. Through S3, the snapshot list for every workspace volume is empty after any number of idle stops.
    - A canary harness login is signed in on workspace A. The canary is found only under `/run/sideboard/creds` (tmpfs), and **0 hits** on `/work`, the rootfs and the Machines API config.
    - After **revoke**, **archive** and **Lock**: the vault has no entry for that login, the snapshot list for A's volume ID (kept by the test, since Fly shows a deleted volume's ID for only 24 hours) is empty, and nothing is restorable. The checklist names the vendor sign-out.
    - The S2 PR records, in §7, whether Fly's on-demand snapshots follow `snapshot_retention: 1`. If they do not, on-demand snapshots stay off after S4.
17. **No suspend with real credentials.** In preview, `idle_mode = "suspend"` is refused by the CLI and by Settings. As uid `agent`, `sideboard` and `egress`, `curl --unix-socket /.fly/api -X POST http://flaps/v1/apps/$FLY_APP_NAME/machines/$FLY_MACHINE_ID/suspend` fails: the socket is absent in the agent's mount namespace, and mode 0600 root elsewhere. The machine is still `started` afterwards.
18. **Private and reserved ranges.** A test name that resolves to `10.0.0.1`, `169.254.169.254`, `127.0.0.2`, an `fdaa::` address and `::ffff:10.0.0.1` is refused by the proxy each time. A rebinding test name that answers public then private is refused on the second answer, because the proxy connects only to the address it checked.
19. **The workspace authenticates the host first.** A fake listener on the cloud host's private address with a different key receives no byte after the TLS handshake fails: no machine token, no bearer, no audit event. The capture shows only the ClientHello.
20. **No allowlist.** A project with no setting reaches a public host; `egress_allow` in an old `stack.toml` is ignored with a notice.
21. **Token lifetime.** `fly tokens list` shows the workspaces-app token expiring within 90 days. `rotate fly-token` revokes the old one, and the old token then gets 401 on the Machines API.
22. **Concurrent starts.** Ten simultaneous wake requests for ten stopped workspaces leave at most `max_running` (3 on the fixture) in `started`. The rest are refused under one Needs you row for that cap, and every decision is audited. The row stays open while the cap keeps refusing, and closes when that cap next admits a start or create, so a later refusal raises a new row (changed 2026-12-16 in the third and fourth reviews of #626, so repeats do not pile up and a dismissed row does not hide later ones).
23. **Budget crossing.** With the hours budget set 2 minutes above current use and one machine running, the machine is stopped within one metering interval (60 s) of crossing, mid-turn, with "Monthly machine-hour budget reached". The next wake is refused.
24. **Emergency stop at quota.** With three machines running at the moment the budget is crossed, all three are stopped within 60 s, and the budget's audit entry lists them.
25. **Reservations for slow starts.** With machine starts slowed (a fixture image that delays readiness by 20 s), ten simultaneous wakes still leave at most `max_running` machines `starting` or `started` at any moment, sampled every second.
26. **Time across restarts.** Run a machine for 10 minutes, freezing the cloud host for 4 of them, then restoring the host's volume to a snapshot from before the run. Once out of hold, the metered total for that machine is within 1 minute of its `started` intervals in Fly's events.
27. **Leases stop machines when the cloud host cannot reach Fly.** With one machine running, in turn:
    - expire the token;
    - block `api.machines.dev` from the cloud host;
    - freeze the cloud host.

    Each time, the machine stops itself within 6 minutes (lease plus one renewal interval) with no API call, which the fixture confirms from Fly's events.
28. **WireGuard reach and peer survival (T3d).** With the workspaces-app token, in the dedicated stack org:
    - attempt to create a WireGuard peer, and record the result;
    - if it succeeds: record what the peer reaches on the custom network, revoke the token and record whether the peer still connects, then run `fly wireguard remove` and confirm the peer no longer connects;
    - confirm `sideboard cloud status` flags the peer while it exists.
29. **Ambiguous or stuck starts keep their slot.** The fixture holds one machine in Fly's `starting` state, and a test double makes one `start` call time out after it was sent. Both reservations are kept until a Machines API read shows each machine's state. A third wake is refused while `max_running` is reached counting them.
30. **Missing event history blocks leases.** The test double hides a machine's event history, or leaves a gap. The host renews no lease until usage is reconciled, so the running machines stop within 6 minutes. Once the events are back, it reconciles and renews.
31. **WireGuard in an existing org.** A fixture stack in an org that already has an unrelated peer. `status` lists both peers without flagging the unrelated one as the stack's. Lock's checklist removes nothing automatically and asks the person to choose. The unrelated peer still connects afterwards. Blanket removal is offered only for the dedicated stack org.
32. **The desktop catches up (§18.3).** The desktop is offline for 2 hours. The phone sends 3 prompts and answers 1 ask, and a cloud workspace finishes 4 turns. After reconnecting:
    - the board matches the host within 10 s;
    - the answered ask is gone, with "Answered on your phone";
    - the Lead's digest has each event **once** (by source event id), as structured facts, within the 12-line cap.
33. **Catch-up at the edges (B).**
    - A client one entry before the oldest retained entry resumes. One more entry back takes the snapshot.
    - A snapshot taken during writes lands on its boundary.
    - A workspace **archived during a multi-page catch-up** ends archived on the client, and its stale row disappears.
    - While the Mac catches up, each phone operation on the same host completes within 1 s.
    - Snapshot pages respect the byte cap.
34. **Source-event reconciliation and restore (§18.2).**
    - The cloud host is killed after a workspace commits a `turn` event and before the router journals it. On reconnect, the workspace's `(wgen, lastSeq)` brings the missing event into the journal once.
    - **A workspace volume is restored to an earlier `seq`.** Its host starts with a new `wgen`, and its new events never reuse an id a client already holds (checked against the client's applied ids). Clients mark the row out of date and re-fetch it.
    - A client that saw a gap within one `wgen` corrects the row.
35. **Conflicts decided at the owner (§18.4).**
    - The phone and the desktop answer one ask within 1 s: exactly one commits, and the other gets "Already answered".
    - A delayed `stop {turnId}` for a finished turn is a no-op, and the newer turn keeps running.
    - Stop leaves queued sends queued; `dropQueue` drops them, with receipts.
    - Archive racing a send: the send runs only if it was admitted first. Otherwise it is refused, or dropped with a receipt.
    - Two Leads adopt with the same `expectedOwner`: exactly one succeeds.
36. **Duplicate sends after a router crash.** A send committed on the workspace host, then the router killed before acknowledging: the client's retry returns the workspace's receipt, and the prompt ran once. This holds past 20 retries and across a cloud-host restart.
37. **Host-loss recovery, with the evidence collected first (§18.5).** On the fixture:
    - **Verified:**
      - `deploy --recover` collects the relay's and the clients' copies, verifies the chain, and writes the recovery bundle **before** the final `lock`;
      - **every client's remembered ledger checkpoint** is checked against the recovered chain with #594's `ledgerHasHead()`. A longer chain that does not contain a remembered `(seq, head)` is **diverged**, and its inventory is quarantined, even though it is the longest;
      - after the `lock`, `cloud_evidence` still returns the tombstone;
      - machines in the verified inventory are re-adopted, with transcripts intact;
      - a planted machine with matching labels but not in the inventory is quarantined;
      - old outbox operations show "Not delivered" or `unknown`, as R2 says.
    - **Unavailable:** with the relay's copy deleted and no volume, nothing is re-adopted automatically. Every machine is quarantined, and re-adopting one is a per-machine human action, audited with the result.
    - **Diverged:** two validly signed ledger copies that differ at one `seq` give the same result as unavailable, with the divergence shown.
    - The losses match §18.5's table.
38. **Local workspaces stay local, and archive keeps a copy (T12d, T12j).** (The mirror narrows the first half: §26.9.)
    - A canary in a Mac-local workspace's chat or files has 0 hits in every frame to the cloud host and on its volume.
    - Archive with no device online keeps the volume and waits in Needs you. When a device durably acknowledges the chat record, the volume is deleted.
39. **Create recovery after an ambiguous answer.** A test double makes `create` time out after Fly created the machine. The retry with the same `opId` finds the machine by its Fly label and records `applied`; no second machine exists. When the machine was not created, the retry creates exactly one.

#### S2a, as built: the 8791 router and launch bearers

The interface S3's broker and S4's injection build on. Code: `cloud/workspace/wire.ts` (the contract), `cloud/host/router.ts`, `cloud/host/launch-bearers.ts`, `cloud/identity-tls.ts`, `cloud/workspace/host-link.ts` (the workspace side). Changing a shape here is a `stackProtocol` bump (§9.3).

- **TLS with the identity key.** The router serves a self-signed X.509 certificate whose key is the cloud host's Ed25519 identity key, TLS 1.3 only. A workspace (`connectPinned`) checks that the presented key equals the pinned key before it writes any byte of its own; TLS 1.3's CertificateVerify proves the server holds the private half. Names and dates in the certificate are never checked.
- **The fixed route table** (`FIXED_SURFACE`, `router.routeTable()`): `GET /v1/control` (WebSocket), `POST /v1/launch-env`, `POST /v1/audit`, `POST /v1/github-issues` ("GitHub issue tools", §26.10), `* /mcp/<server>/…` (S3), `* /inject/<host>/…` (S4). Anything else is 404 and audited (`router-refused`). The audit route accepts at most 50 events per request, flat data only, and the host tags each with the connection's machine and workspace, overriding whatever the machine claims.
- **Credentials.** The machine token (`sbm_…`) is made at create and delivered in the Machines API `files`; the host keeps only its SHA-256 in `workspaces.json` (`machine-registry.ts`). Control, launch env and audit carry `Authorization: Machine <token>`. Proxied routes carry the machine token in `X-Sideboard-Machine` (the egress proxy sets it and strips any the agent sent) and the launch bearer (`sbl_…`) in `Authorization: Bearer`. The source address is checked against the machine's private address when the registry has one, as a second factor.
- **Launch bearers** (`LaunchBearers`) are made with each launch's env, kept only as hashes in memory, and so die with the boot, like approvals. `resolve(bearer, machineId)` returns the `LaunchBinding {launchId, machineId, workspaceId, project, issuedAt}` only for the machine the request came from. They end on `launch-ended` (a control-channel message, not a route), on the machine's disconnect, on `endProject` (revoke) and `endAll` (Lock, router stop). `onEnd` tells listeners, so S3 can abort live streams.
- **For S3 (changed 2026-12-14 at S3's request).** The broker is `host.mcp` (`cloud/host/mcp-broker.ts`, `CloudMcpBroker`); S3 replaces S2a's stub with its own (`SharedMcpBroker`, see S3, as built). 401 for any missing, unknown, ended or other-workspace bearer; 403 for a live bearer on a server its project doesn't allow (decided 2026-12-14).
  - **`handle(req, res, { workspace })`** gets every request under `/mcp/` (POST, GET, DELETE), after the router has checked the machine token and the source address.
    - `workspace` is the workspace the connection is bound to.
    - `Authorization: Bearer <launch MCP bearer>` arrives unchanged; the router removes only its own `x-sideboard-machine`.
    - The body arrives unread and streaming (8 MiB is the broker's cap), and the response may stream (SSE). The egress proxy and the router splice bytes. A client that goes away closes `res`.
    - Admission is the broker's to ask first (S3's kind `mcp`: 503 with `Retry-After: 30` in hold).
  - **`beginLaunch({ workspace, launch, project })`** runs on every launch-env fetch, with the router's launch id, after every other check of that launch.
    - Its `servers` go back to the workspace host in `mcpServers`, which hands them to the harness through the Mac's own helpers (`workspace/harness-mcp.ts`): Claude gets an inline `--mcp-config` of `${SIDEBOARD_MCP_SECRET_…}` references with the values in its env, Codex gets `-c` overrides with `env_http_headers`, and anything else gets `SIDEBOARD_MCP_JSON` in the mcp.json shape.
    - `end()` runs when the router's binding for that launch ends: `launch-ended` from the workspace, a dropped control connection, revoke, Lock.
    - Workspace and launch ids match `^[A-Za-z0-9._:-]{1,128}$`, or the launch is refused.
  - **The stub** returns no servers, and answers every request with 401 (audited), or 503 in hold.
  - **401 or 403 for another workspace's bearer:** S2 check 2 asks for 401. S3's broker should answer 401 for a bearer that is missing, unknown, ended, or minted for another workspace, so the answer reveals nothing about other workspaces. It keeps 403 for a live bearer used on a server its project does not allow (S3 check 1). The Docker e2e asserts 401.
  - The agent reaches the broker as `http://mcp.sideboard.internal/mcp/<id>`: the stub resolver answers with the sentinel, and the egress proxy opens a pinned TLS connection to 8791. The agent never connects to 8791 itself.
  - The router's own launch bearer (`bearer` in the launch env) is now for S4's `/inject/` only, and no longer reaches the agent.
- **Leases** are `{machineId, until, boot}` signed with the identity key (`sideboard-cloud/v1/lease`), so the root watchdog verifies them against the pinned key and its own machine id; uid `sideboard` only relays them.

#### S2a, as built: the workspace image

- **Image** `apps/workspace` (`sideboard-workspace`): `node:22-bookworm-slim` pinned by digest (fetched from ECR Public, see *Base image registry*), nftables, sudo, git, Python, build tools, tini, and the `claude` (2.1.347) and `codex` (0.177.4) CLIs pinned by version (`HARNESSES=0` leaves them out of the test image), and npm 11.21.3 with its bundled `tar` patched ([dependency-security.md](dependency-security.md)). Uids `sideboard` 10001, `agent` 10002, `egress` 10003 and `sideboard-run` 10020 (a prompt run's approved command, [cloud-automations-prompts.md](cloud-automations-prompts.md#a-runs-folder)); group `sbsvc` (sideboard and egress) can read the machine token, `agent` cannot. `strace` is installed for the same runs. No Fly credential and no flyctl config.
- **PID 1 is tini**, which reaps orphans. Without it a killed harness's children stay as zombies of uid `agent`. The supervisor (`cloud/workspace/supervisor.ts`, root) runs under it, in order and failing closed:
  1. It locks the boot files' modes.
  2. It resolves the cloud host's address, then installs the ruleset (`nftables.ts`) before anything else runs. It replaces only `table inet sideboard`, so other tables (Docker's DNS NAT in the e2e) stay, and none of them can loosen a drop here.
     - **IPv6 neighbor discovery passes, and nothing else of ICMPv6 (decided 2026-12-15).** Fly's 6PN is IPv6: without ND the neighbor cache expires about two minutes after boot and the machine loses its private network (§16, "S2 on the Fly fixture", failure 1).
       - In: router advertisements (only from a link-local source), neighbor solicitations and advertisements.
       - Out: router solicitations, neighbor solicitations and advertisements, only to `fe80::/10` and `ff02::/16`. That covers solicited-node and all-routers multicast, and unicast probes and answers to a link-local neighbor. Fly's is its router, `fe80::1` (review of #609).
       - Each needs hop limit 255. RFC 4861 requires it, and no routed packet can carry it, so every accepted packet is from or to this link.
       - These are types 133–136, for every uid, ahead of the drops. Redirects (137), echo and every other type stay dropped, and no port opens.
       - `e2e/workspace-ipv6-e2e.test.ts` checks it on an IPv6 Docker network. The host stand-in is reached at its link-local address, as on Fly, through a stale entry and its unicast re-probe. A root raw-socket solicitation to the stand-in's global address is refused, and one to its link-local address is answered.
  3. It points `/etc/resolv.conf` at the stub.
  4. It sets `/.fly/api` to 0600 root, and starts every service in a mount namespace (`unshare --mount`) where `/.fly` is an empty tmpfs.
  5. It writes the taint marker (`/work/.sideboard/taint`, root-owned; in preview every volume is tainted at its first boot) and reports it in `/run/sideboard/taint-state`.
  6. It mounts `/run/sideboard/creds` as tmpfs (0700 `agent`).
  7. It starts `egress` (no new privileges, ambient `CAP_NET_BIND_SERVICE` only), then the workspace host.
  8. It watches the lease every 5 s. With no valid lease after the first grace, it kills every process and exits, and the machine stops (`restart: no`).
- **Agents run as `agent` through one sudo rule** (a prompt run's files take a second, `sideboard` as root for `/app/dist/run-folder.js` with no arguments), `sideboard ALL=(agent) NOPASSWD: /usr/bin/setpriv --no-new-privs -- /usr/local/bin/node /app/dist/agent-exec.js`. The helper reads `{argv, env, cwd, stdin?}` from stdin, so no launch value is ever on a command line. A `SIGTERM` to the harness's process group becomes `SIGKILL` after 5 s. `{killAll}` ends every process of uid `agent`; revoke, Lock and the budget use it. The host names Node as `/usr/local/bin/node`, as the rule does, never as `process.execPath` (`AGENT_COMMAND`, `workspace/wire.ts`): on a Sprite that path is a link, and sudo refuses the file it resolves to (§26.5, fix round 2).
- **The single-workspace host** (`cloud/workspace/workspace-host.ts`, `workspace-store.ts`, uid `sideboard`, store at `/work/.sideboard/host`):
  - It dials the control channel and sends `hello` with every source generation not yet journaled. It catches the cloud host up, then sends `ready`.
  - It owns `send`, `stop`, `archive` and `adopt`, each decided in arrival order, with its receipt in the same commit. A delayed Stop never stops a newer turn. Stop keeps the queue, as on the Mac, unless it drops it. Archive drops queued sends.
  - Events are `<ws>:<wgen>:<seq>` with a new `wgen` each start.
  - Each turn fetches its launch env, runs the harness as `agent` with that env plus `SIDEBOARD_MCP_URL`/`SIDEBOARD_MCP_BEARER`, and reports `launch-ended`.
  - A chat runs on core's thread runner (below).
- **The cloud host's side** (`cloud/host/host-workspaces.ts`):
  - Launch env is per project, cloud-only keys only in preview. A raw value goes out only after root's marker, the ledger's `taint` entry (by volume id) and the machine's `sideboard_tainted=1` metadata are all written.
  - Each event is journaled once by source id, and a gap asks for a replay.
  - Every message is judged by the connection's machine: results, replies and events for another workspace are refused and audited.
  - Operations with target `workspace:<id>` are forwarded to that machine, woken when allowed. `op-status` asks the owner.
  - Revoke ends the project's bearers and sends `kill-launches`. Lock ends every bearer, kills every machine's agents, closes every channel and stops the machines (S2b's pool).
  - A kill from either is **owed until the workspace answers it** (`killOwed` on the machine's row, `host/owed-kill.ts`). It is written to disk before it is sent, and sent again at every hello, before anything else, until the workspace says `launches-killed` with its id. So a machine whose control channel is down at the moment of a revoke, or a host restart in between, does not lose it. The workspace starts nothing new while it runs a kill.
  - **While a kill is unanswered the machine gets no lease**, and gets one as soon as it answers. A connected workspace that never runs the kill is therefore not kept alive: it is stopped by the deadline, and fenced by its lease (§2.4) if the stop cannot be made.
  - **A kill not answered in 30 seconds stops the machine** (`stopUnanswered`), through the same pool stop as any other, on Sprites or Fly. A machine the platform says is stopped, and that has no control channel, is left alone (a warm or cold Sprite has no processes, §21.3); a suspended one keeps its memory, so it is stopped. A stop that fails is tried again every 30 seconds. Lock already stops every running machine at once; the deadline catches one that stop missed. The host's `status` reports, per revoked `id@version`, how many workspaces are still to answer and how many were stopped, and the Revoke result on the Mac and the phone adds it ("1 workspace stopped because it didn’t answer."). The count is since the host last started.
- **Egress** (`cloud/workspace/stub-dns.ts`, `sni-proxy.ts`, `egress-policy.ts`) is the open web (§2.5); it was built as an allowlist and the list was removed. The stub answers every A query with the sentinel. The proxy refuses a name that is not public (no dot, an IP address in any spelling, or a `.internal`, `.local`, `.localhost`, `.home.arpa` or `.lan` suffix) before any lookup, refuses a private or reserved answer, and connects only to the address it checked. MCP is plain HTTP from the agent to the proxy on 127.10.0.1:80. The proxy opens the pinned TLS to 8791 and sends only `/mcp/…`, with `connection: close`. MCP on 443 is refused, because the proxy does not terminate TLS in S2. Hosts reached and refusals are batched to `POST /v1/audit` as `ws-egress-allowed`, `ws-egress-refused` and `ws-dns-refused` (record types the stub does not answer). A host reached is recorded once every 10 minutes for each name and port. The proxy queues them in memory only (`egress-audit.ts`): at most 4 MiB of record JSON for DNS refusals and 1 MiB for connection refusals, plus the batch awaiting an answer, which is retried unchanged. Identical queued records are one record with a `count`. Records with no room are counted and sent as `ws-egress-audit-overflow` with `dropped`. A DNS answer never waits for the host: holding UDP queries back would not slow a sender, and an outage would stall every lookup. The router limits each machine's `POST /v1/audit` records to 2,000 at once and then 60 a second, and answers 429 past that, which the proxy treats like any failed delivery. The log's total size is capped (§19.1 R1). Hosts reached share the DNS refusals’ 4 MiB.
- **Not started in S2a:** the cloud host image listens on 8791 only once S2b's `deploy` configures the workspaces app. Until then it keeps S1's no-listener posture, which S1 check 9 asserts.
- **Proposed amendments, from building it:**
  1. §2.5 lists only the stub and the proxy as the agent's destinations. The ruleset also allows 127.0.0.1 and ::1, so the agent's own dev servers and test suites work; no other uid listens there. Other loopback addresses (Docker's 127.0.0.11, for one) stay dropped.
  2. The supervisor needs tini (or another reaping init) as PID 1, or the agents that revoke kills linger as zombies.
- **The Docker e2e** (`cloud/e2e/workspace-e2e.test.ts`, in CI's `cloud-sec` job) runs two workspace machines as containers. They have `NET_ADMIN` and `SYS_ADMIN`, which a Fly VM's root has anyway; seccomp keeps its default, and AppArmor is unconfined so the supervisor can mount. The cloud host, router and relay run in the test process, reached at `host.docker.internal`, and a DNS relay container on their network stands in for `fdaa::3`. The relay, not Docker's embedded DNS, is the stand-in because a daemon with its own `dns` setting (some GitHub runners) forwards from inside the machine's network namespace as root, which the firewall drops. It checks the uids, the firewall, the allowlist, the stub, lateral movement, the hidden socket, revoke killing a real `agent` process, and the lease watchdog. The probes run asynchronously, because the router is in the same process. A second case boots a Claude workspace with a script as `claude`: the runner expands no `$file:` argument, nothing in the checkout's git config or hooks runs as another user, and the session resumes after a restart.

#### Cloud chats on the core thread runner (as built, roadmap 6.2)

A cloud chat is a core thread. The workspace host runs core's `Orchestrator` (`cloud/workspace/cloud-chats.ts`), so the record, queue, stop, retries, session resume and message parts are the Mac's. There is no second runner, and no separate transcript of text lines. A test plays the same Claude and Codex output to a Mac chat and a cloud chat and compares what each stores (`cloud/cloud-runner.test.ts`).

This is slice F1 of the first-class design (#678, §26.1). Its open question, whether `runTurn` runs headless in the workspace image without a larger split, is answered: yes, behind the one launch seam below. Only turn composition moved out of `orchestrator.ts` (`orchestrator/turn-compose.ts`). Sideboard tools, questions, plans and permission prompts came later, with F2 (§26.1, "Asks and Sideboard tools").

- **Records** are at `/work/.sideboard/host/app/threads/<chat>.json`, under the host's 0700 folder. The agent cannot read or write them. The host's store keeps ownership, receipts, turn ids, asks and the journal. It no longer keeps transcripts. A volume's older text-line transcripts are not migrated.
- **One seam, the launch** (`orchestrator/turn-host.ts`, `cloud/workspace/cloud-spawn.ts`). The launch env is fetched from the cloud host, core's adapter builds `claude -p` or `codex exec` (`agents/isolated-turn.ts`), and the process runs as `agent`. Never the Agent SDK. Claude gets `--strict-mcp-config`, so only the launch's MCP servers load. Output is read by the same code as a local turn's (`agents/stream-turn.ts`).
- **The runner reads nothing in the checkout.** It runs as `sideboard`, which can read what `agent` cannot (the machine token, the host's store), and the checkout and the harness's output are the agent's. Anything the runner read or ran on their say-so would be read or run with `sideboard`'s rights and could land in a transcript or the next prompt. So an isolated runner does no git (no baseline, branch sync, lock clearing or completion check), reads no settings, skills, plan file, task brief or detached job from the checkout, expands no `@file` in a message and no `$file:` tool argument. A new feature of the runner that touches the checkout must be skipped here, or run as `agent`.
- **A reply survives the machine.** Each output event of the running turn is appended to `app/replies/<chat>.jsonl` with its time, and the file goes when the turn ends. The events are logged as the harness sent them, before the runner clips them for the screen, so a restored message is whole and its steps keep their own times. One found at boot is replayed into the record as the agent's message, unless the reply was already stored. A crash can tear the last line, which is skipped. A tool that never finished shows as done, as after a Stop on the Mac. It is not synced to disk line by line, so a power loss can cost the newest events.
- **Nothing is compacted.** On the Mac, core replaces older turns with a summary past 400,000 characters and keeps only their prose. A cloud chat's record is the only transcript there is, and archive deletes the volume after a device copies it, so it keeps every message and tool result (tool results clipped at 8,000 characters, as on the Mac). The record grows with the chat. The CLI compacts its own session, and the seed after a lost one keeps to its own budget.
- **What the prompt carries.** The person's message, and after a lost session the Mac's seed of the chat so far. No workspace playbook or per-turn reminders: they describe Sideboard tools a workspace does not have yet.
- **Stop, queue, restart.** Stop keeps the queue; the next message waits behind it. A revoke, Lock or budget stop keeps it too. A turn that was running when the machine stopped is marked stopped at the next boot, with a turn event saying so (a machine that died sent none), and its reply so far goes into the record. Messages queued behind that turn stay queued, as after a crash of the Mac app, and do not start by themselves: they run ahead of the chat's next message. Other queues not parked by a stop start again once the cloud host answers. A send the runner had not queued yet is sent again. A parked queue does not keep a machine awake. There is no per-workspace limit on chats running at once.
- **What a client reads** is a page of the Mac's messages, newest last: `{messages, more, from, status, lastError}`, at most 180 KB, with the running turn's reply so far. A read with `before: from` returns the page before it. A single message larger than a page is clipped in the page only; the record and the archive copy keep it whole.
- **The archive copy** is written once at freeze. The workspace host reads and hashes it once and serves every 48 KB page from memory, so a copy of tens of MB does not cost a full read per page.

#### S2b, as built: `WorkspacePool` for Fly

- **The pool** (`cloud/host/host-pool.ts`, `WorkspacePoolManager`) is §12's `WorkspacePool` with the caps around it. It runs on the cloud host with the workspaces-app token (`cloud/fly/fly-workspaces.ts`; `FlyHttp` and `testing/fake-fly.ts` implement it).
  - **Admission is one synchronous step.** It counts `started` and `starting` machines plus reservations, then records the reservation before any `await`. So concurrent wakes cannot pass `max_running`.
  - **A start with an ambiguous answer** (a timeout, a 408 from `wait`) keeps its reservation until a Machines API read shows the state.
  - **Caps on create:** `max_machines`, `max_creates_per_hour` (from the ledger's `machine` entries), `sizes`, and `medium` or `large` only (shared CPUs, never performance or GPU). A refusal is audited (`cap-refused`) and raises a stack card of kind `notice`. Clients show it as information.
- **Metering** comes from each machine's Fly events: the sum of `started` intervals this month (`startedMs`). It is checkpointed in the ledger as `usage` (whole milliseconds, because canonical JSON carries integers only).
  - A machine whose history cannot be read, or does not parse, makes the host renew **no** lease until usage reconciles.
  - At 80% there is a `notice`. At 100% `stopAll` stops every running machine mid-turn, audits `budget-stop` with the list, and refuses wakes until the month turns or `setBudget` raises the limit.
- **Wake and stop.**
  - A wake runs admission, then `start`, then `wait started`, then the host's `ready`.
  - A stop sends `kill-launches`, closes the control channel at once, then stops the machine.
  - Idle stop needs no turn running and nothing attached, after `idle_stop`. Attached clients are not reported yet, so `clients` is always 0.
  - `suspend` is refused and audited in preview, and so is a snapshot at idle stop. The S4 path checks all three taint records first. `restoreFromSnapshot` refuses in preview: recovery is `recreate`, a new volume and machine that re-clone the pushed branch, and the old volume is deleted without ever having had a snapshot.
- **Create** (`op` kind `create`, target `host`):
  - It looks for a machine labelled `sideboard-op=<opId>` first.
  - It makes the volume (`auto_backup_enabled: false`, `snapshot_retention: 1`) and a machine with `restart: no`, the stack's labels, and `files` holding only the pin, the machine token and `workspace.json`. Its only env is `SIDEBOARD_PREVIEW`.
  - A create whose answer is lost returns `unknown` **without** a receipt, so the client's retry with the same `opId` looks for the label and records `applied`. The client outbox keeps `unknown` and `owner-offline` queued.
  - A `pr` in the spec is refused. The shape already carries it.
- **The cloud host starts it** only when its env has `SIDEBOARD_CLOUD_FLY_TOKEN` (a Fly secret on the host app) and `SIDEBOARD_CLOUD_WORKSPACES` (the non-secret pool config, checked by `parseWorkspacesEnv`: an image pinned by digest, allowed sizes, limits in range, preview always on). Then the router listens on `[::]:8791`.
- **The CLI** (`cloud/cli/workspaces.ts`), `sideboard cloud deploy --workspaces`, runs after approval:
  1. It creates `<name>-workspaces` on the stack's network and refuses if that app has any Fly secret.
  2. It mints `fly tokens create deploy -a <name>-workspaces -x <token_expiry>` through flyctl.
  3. It sets that token on the host app, updates the host's machine with the pool config, and records only the token's id, name and expiry in `state.json`.
  - `status` warns 14 days before expiry and lists WireGuard peers. Every peer is flagged unless the org is `personal`, where they are listed only.
  - `rotate fly-token` mints, sets, updates the host, then revokes the old token.
  - `destroy` also deletes the workspaces app after the same ownership check, and revokes the token.
  - The release workflow publishes `ghcr.io/<owner>/sideboard-workspace:<version>` with a provenance attestation, like the cloud host image.
  - **Settled for §16 S1c's open question:** Fly documents creating, listing and revoking tokens only through flyctl, so these three run flyctl with the person's login. Everything else is the Machines API.
- **A create in the cloud from the Mac.** One path: `cloud/cloud-create.ts`.
  - The New workspace dialog had "Where: This Mac / Cloud" in its More menu. **Removed 2026-12-27** (§9.4). Its cloud create left the dialog open and empty after succeeding, because only the Mac create closed it.
  - The Lead's `create_workspace host: "cloud"` goes through agent RPC `cloud.createWorkspace`, the desktop's method, rather than a new MCP capability.
  - The phone's New workspace offered a Cloud chip, sending `host: "cloud"` to the Mac. C11 (§25.7) replaced it with the phone's own create; the Mac still takes the command from an older app.
  - All three build the spec from the project's GitHub `origin`, and the payload may hold only `{project, repo, branch, title, harness, size?, pr?}`: anything else is refused.
  - A create from the phone with the Mac off is C11 (§25.7).
- **The approval sheet, and a fix to S1.** S1 pushed every Settings → Environment key as `cloudOnly: true`, but those keys are shared with the Mac. The sheet now has a "Cloud-only key" mark under each chosen key, off by default; an unmarked key is pushed as shared and is never released to a launch in preview. The sheet also carries T7's plan-terms note: API keys only in the cloud, and separate spend-capped keys.
- **Measured cold starts** (§7's table), measured 2026-12-14 in the S2 Docker e2e on Docker Desktop for Mac, with the test image (no harness CLIs, no clone). The Sideboard part of each figure, not Fly's:

  | Path | Measured to ready |
  |---|---|
  | Create and first boot (supervisor, firewall, egress, host, pinned TLS, `hello`, `ready`), two machines at once | 1.0 s |
  | Stopped, then started again | 0.75 s |

  Fly's own part (image pull, VM boot, volume attach) and the clone and setup script come on top, and only the fixture can measure them.
  - **Measured on Fly since (2026-12-15):** §7's table and the on-demand snapshot retention, recorded in §7.

#### S2b, after review (2026-12-14)

What the S2 review changed:

- **Launch env is authorized again right before delivery.** The values are recomputed after the taint-metadata write and `beginLaunch`, and only names the taint was written for go out. A revoke during those awaits bumps an epoch that cancels every launch begun before it (`launch-cancelled`).
- **Only confirmed cloud-only keys reach a launch in preview.** A vault item needs `cloudOnly` **and** `cloudOnlyConfirmed`, which only S2b's sheet (or "Mark cloud-only" in Settings) sends. Keys S1 pushed stay withheld until the person confirms them; confirming pushes them again as a new version.
- **Creates reserve their slot before any Fly call** (`create:<opId>`), like wakes.
- **Creates are idempotent by `opId`.**
  - Concurrent requests share one attempt.
  - The registry row (token hash, volume id, `opId`) is written before Fly is called and kept through an ambiguous answer.
  - A retry adopts the labelled machine with the token hash its `files` carry, reuses the volume, and creates only when Fly positively lists no machine with that label.
  - A machine Fly has but no row knows is refused and left for `deploy --recover`.
- **A pool restart reconciles before it admits** (`init`):
  - Fly's machine list, then kept reservations (`pool-state.json`, treated as unknown until read), then a metering pass. Until then, nothing is admitted and no lease is renewed.
  - The budget stop is persisted and also re-derived from Fly's events, so a stale or missing file only makes the pool stricter.
- **Leases** need the host serving (not in hold) and every machine's event history continuous with its durable checkpoint: its events must reach back to its latest checkpoint, or to its creation if it has none.
- **Fly serves only a machine's newest 50 events (decided 2026-12-15).**
  - `GET …/machines/{id}/events` answers any `limit` outside (0, 50] with a 400, and it takes no cursor. Its OpenAPI and fly-go's `GetMachineEvents` take only `limit`.
  - So the pool asks for `FLY_EVENTS_LIMIT` (50). A month's time is the latest checkpoint's time, when that checkpoint is in this month, plus the started time in the events after it (`pool-meter.ts` `meteredMs`). It is never a sum over whatever history is still visible, which would undercount a busy month.
  - Each metering pass checkpoints the finished run, so the events after a checkpoint are one run's: far fewer than 50.
  - A machine that makes more than 50 events between passes, a crash loop for instance, has a gap. A gap withholds every lease until it closes, which fails closed.
  - **One millisecond can hold a stop and a restart, and is never undercounted** (`orderEvents`, review of #609).
    - The meter orders the whole window. Ties keep Fly's list order.
    - A millisecond holding both a start and a stop ends running when any of these says so: Fly's list, the events' ids (ULIDs), or the state before it. A running machine is stopped before it starts again; a state outside the window counts as running; a `created` event means it was not running.
    - Usage, the checkpoint split, the last stop and the machine's latest state all use that order.
- **A wake right after a stop waits out Fly's `stopping` (decided 2026-12-15, `pool-start.ts`).**
  - Fly refuses a start while a machine is still stopping: `412 failed_precondition: machine still active…` (fixture runs 7 and 8).
  - When Fly reports `stopping`, or answers a start that way, the wake waits for `stopped` with Fly's `wait`, pinned to the machine's version (`instance_id`), then starts.
  - Retries back off from 250 ms, doubling, to at most 4 s, within the start timeout. Each is audited `start-retry`, and the wake keeps its slot reservation throughout.
  - Past the bound it audits `start-refused` with the reason, and the wake fails like any start: the reservation stays until a Fly read shows the state.
- **A wake never starts a machine after Lock (review of #609).** The wake's gate (`wakeGate`) decides again right before every start, including after each wait and backoff. It refuses on:
  - Lock or hold;
  - the monthly budget stop;
  - a `stopAll` (Lock, the budget) since the wake began, which is how Lock cancels pending wakes;
  - a revoke of the machine's project, or of all projects, since then.
  - A refused wake starts nothing and releases its reservation (`wake-cancelled`).
  - If the start was already sent when Lock listed the machines, the wake checks again after it and stops the machine itself (`wake-raced-stopped`).
  - A locked host stops writing its audit log moments after Lock, so the Lock-time entries may be missing; the machine's state is the evidence.
- **A destroyed machine never counts again** (`MachineStates`, review of #609). A Fly answer in flight when the pool destroyed a machine, an events read, a list or a get, cannot set its state back. Fly never reuses a machine id.
- **Usage in the ledger is bounded.** The ledger gets one checkpoint per finished run of a machine (`{m, at, ms, month}`), and one roll-up per month. Nothing is appended while nothing changes or a machine runs.
  - Measured (one machine, 8 h a day, 30 days): **30 entries, about 10 KB a month**, or about 0.5% of the relay's 2 MiB per-host cap.
  - More starts per day grow it linearly: one checkpoint per stop.
- **The checkout is cloned** on a volume's first boot (create and recovery alike, `workspace/checkout.ts`). The clone runs as uid `agent` through the egress proxy, with the project's confirmed GitHub token from that launch's env, read by a credential-helper function given on the command line, so it is never in argv or `.git/config`. Turns wait for it.
- **Idle stop asks first.** Forwarding work drops the last idle report, and before a stop the workspace host is asked whether a turn runs or a send waits. No answer is not idle.
- **Stop before spawn.** Stop, archive and revoke mark the turn cancelled at once. A turn still preparing its launch never spawns, and one spawned in the same instant is killed.
- **Every deploy converges** `SIDEBOARD_CLOUD_WORKSPACES` on `stack.toml` (limits, size, idle stop), not only when the token or image changes.
- **New workspace in the cloud keeps the draft.** The prompt becomes the first send and the agent the harness (Claude or Codex). Attachments, or another agent, are refused with the reason and the draft stays; on the phone, the sheet reopens with it.

#### S2d, as built: catch-up and recovery (2026-12-14)

Checks 32, 33, 35, 37 and 38, stacked on S2b. Still behind Settings → Advanced → Cloud workspaces (preview).

- **Rows have one reducer.** `cloud/workspace-rows.ts` has no Node APIs, so the phone imports it.
  - The cloud host runs it over its retained journal (`HostWorkspaces.rows`). Every client runs it over the pages it applies. Both arrive at the same view.
  - Host-side facts are journal entries tagged with the workspace: `row` for machine state and title, `archived` for archive. `MachineRegistry.onChange` writes them.
  - A workspace's own events keep their source ids.
  - A jump within one `wgen`, or a new `wgen`, marks the row out of date. The client then asks for it again (`workspace-row`).
  - Snapshot pages carry the rows next to the stack's open cards, paged under the same 256 KB / 500-entry caps.
  - The client's chain check (`journalIdValid`, on S2a) accepts workspace source ids, exactly as R1 spells them out.
- **Asks** are the workspace's own (`WorkspaceStore.asks`, written before the receipt in the same commit).
  - `answer` is a compare-and-set on the workspace host. The first valid answer commits with its receipt.
  - A later answer is refused `already answered`, with who answered, what they answered and when.
  - The desktop shows "Answered on your phone at …" from the `ask-resolved` entry's `by`, mapped to the log's labels.
- **The Lead's digest** (`mac-rows.ts`, `recordCloudSyncEvents`) gets structured facts only: `turn completed | failed | stopped`, `archived`, `waits on the person`.
  - Each fact is keyed by its source event id, so a page applied twice, or a second pass, adds nothing.
  - It is one line per workspace: ``- Cloud workspace `ws_…` — turn completed; waits on the person``.
  - A snapshot carries rows, not facts.
- **Archive keeps a copy first** (`host/pool-archive.ts`).
  - `archive-workspace` marks the row archiving and raises "Waiting for a device to keep a copy". The machine and volume stay.
  - A device's `archive-fetch` gets every chat's record and their hash. The host wakes the workspace if it must, and remembers the hash.
  - The Mac writes the records to `~/.sideboard/cloud/archive/<ws>.json` (0600, fsynced, renamed into place). Only then does it send `archive-ack` with that hash.
  - Only an acknowledgement of exactly the served hash deletes the machine and the volume. With no device online, nothing is deleted.
- **`deploy --recover`** is in `cli/recover.ts`, `cli/evidence.ts` and `host/pool-adopt.ts`, in §18.5's order:
  - **Collect:** the relay's copies through `cloud_evidence`, signed by this Mac's enrolled key; this Mac's log and checkpoint; any other client's exported head and log; and the old volume's ledger.
  - **Verify:** the result is `verified`, `unavailable` or `diverged`. Every valid copy is merged. Any pair that is not a prefix of the other is `diverged`, with the first differing `seq`. A chain lacking a remembered `(seq, head)` is `diverged` however long it is. A chain short of an attested head is `unavailable`.
  - **Preserve:** the bundle (`recovery/<old device id>.json`, 0600, no secrets) is written before the fence.
  - **Fence:** the old host app is deleted, after the same ownership check as `destroy`. The old workspaces-app token is revoked. This Mac signs the final `lock` on its own client, and the relay forgets the device into its tombstone. This Mac's client state for the old identity is reset; its device key, counter, local audit and outbox stay.
  - **Deploy:** a new identity and pairing, then the person approves.
  - **Re-adopt:** only a verified chain adopts, and only machines whose `sideboard-workspace` and `sideboard-op` labels match its inventory. Every other machine with this stack's label is stopped and listed (quarantined).
- **Decision: how a new host learns re-adopted machines.** The CLI hands them over in `SIDEBOARD_CLOUD_ADOPT`, an env var on the new host machine, set under the person's Fly login like `SIDEBOARD_CLOUD_WORKSPACES`.
  - The list holds `{machineId, workspaceId, project, repo, branch, volumeId, opId, tokenHash, by}`, the result and the bundle's hash. It carries token hashes only.
  - The host adds rows before the pool reconciles, after checking Fly's labels. It appends a `machine {op: adopt, result, by}` ledger entry and audits `machine-adopted`.
  - Then the CLI replaces each machine's pin and token through the Machines API `files` (`replaceMachineFiles`), which restarts it on them.
  - An inventory entry is refused unless the result is `verified`.
  - The alternative was an owner operation over the E2E channel from the CLI. It was rejected: the CLI would need a second client writing the same Mac store as the desktop's.
- **By hand:** `adoptMachineByHand` adopts one quarantined machine after any result. The host audits it with the result and `by: person`.
- **Labels for re-adoption:** creates now also label `sideboard-project`, `sideboard-repo` and `sideboard-branch` (non-secret).
- **The Mac agent retries a handshake that timed out across a host restart** while the host is online. Before, it waited for a host-online event that had already come.
- **Not built (check 37 stays partial):** the exporter-only recovery machine that reads a *stopped* old host's volume. The CLI reads the volume ledger only through exec on an old host machine that still runs. Otherwise the relay's and clients' copies decide.

#### S2d, after review (2026-12-15)

What the S2 stack review of S2d changed. Each change has a regression test that fails without it: `cloud-recover-review.test.ts` (1–7), `cloud-s2d-review.test.ts` (8, 9, 11–13, 15, 16), `workspace/workspace-store-commit.test.ts` (10), and the desktop's `lib/cloud-status.test.ts` (14).

**Recovery (§18.5).** `cli/recover.ts`, `recover-evidence.ts`, `recover-adopt.ts`, `recover-progress.ts`.
- **Machines are adopted by Fly id, not by labels.**
  - A create journals `machine {op: created, workspace, machine, opId}` once Fly names the machine, and a destroy journals `machine {op: destroy}`.
  - The verified inventory lists each workspace's machine ids. Adoption needs the machine's id in it, and its `sideboard-op` label equal to the create's.
  - The `adopt` ledger entry keeps the `opId`.
- **The fence stops until the revocation is confirmed.**
  - It revokes every workspaces-app token: the id this Mac saved, and every token `fly tokens list` shows. The saved id may be missing.
  - Then it lists them again. Recovery stops before the Lock if a revoke fails, the list fails, or a token is left.
- **The new host admits nothing until step 6 ends.**
  - `deploy --recover` boots it with `SIDEBOARD_CLOUD_ADOPT` marked `pending`. Its pool runs `init` and stays closed: no create, no wake, no lease.
  - Step 6 runs in this order: quarantine; install the adoption list, still pending (the host makes the rows with the new token hashes); replace each machine's pin and token; install the list as done, which opens the pool.
- **Every enrolled device's checkpoint, or no automatic adoption.**
  - The CLI cannot reach other devices yet. With an enrolled device (from the merged log) other than this Mac whose checkpoint was not collected, the result is `unavailable`, with `missingCheckpoints` named.
  - The person passes exported checkpoints with `--checkpoints <file>`, or adopts machines by hand.
  - Not built: collecting checkpoints from enrolled devices over the relay, and the phone's export.
- **Adoption is idempotent.** A retry mints new tokens and installs each hash with its token, hash first. The host takes the listed hash for a machine it already adopted (`adopt-token-replaced`).
- **Recovery resumes; the evidence is never rewritten.**
  - The bundle is written once (`wx`). Progress is kept in `recovery/<old device id>.progress.json`, which this Mac's state points to from step 3.
  - A re-run of `--recover`, or `--recover --adopt` with no machine, resumes from the last finished step. It does not collect again; and it does not fence again (a Lock already in the tombstone is not signed twice).
  - `--recover --adopt <machine>` adopts one machine by hand.

**Archive and answers.**
- **Archive freezes before it serves** (`workspace/archive-freeze.ts`).
  - The first `archive-fetch` makes the workspace refuse every operation (`archiving`; the cloud host also stops forwarding them), stop its running turns and wait for them to settle. Only then does it write one copy of every chat's record to the volume, after which nothing is added.
  - The acknowledged hash is that copy's.
- **The copy goes in pages.** It is read in 48 K-character pages, both from the workspace and to the device, under the 1 MiB control-channel and edge-tunnel caps. The device checks the hash over the whole copy before it stores it and acknowledges.
- **One commit, one record** (§18.4).
  - `WorkspaceStore.commit` writes the events, the chats, the asks and the receipts as one write-ahead record (`commit.wal`, fsynced and renamed into place), then applies it to `events-<wgen>.jsonl`, `state.json` and `meta.json`.
  - A start applies a record left behind. `state.json` replaces `chats.json`, `asks.json` and `receipts.json`, which an older volume's first start reads.

**Catch-up and desktop.**
- **Snapshot rows are copies as of the boundary**, so pages paced out later cannot carry a later change.
- **Rows come from three sources** (`host/host-rows.ts`): the machine registry, each workspace's own chats and asks (read when it connects), and the retained journal. Retention never erases an active row. Snapshots and `workspace-row` use the same view.
- **One catch-up at a time per client.** A second caller joins the one in flight. The Mac's 5 s pass skips while one runs.
- **A lone cloud question keeps Needs you from saying "Nothing needs you".**
- **The preview switch gates the Mac's half too:** row polling, automatic archive copies, the board's cloud rows and answering a cloud question.
- **The Lead's digest drops nothing** (§18.3).
  - A fact leaves the client's queue only once the Lead's sidecar holds it.
  - Cloud facts are admitted while fewer than 100 are pending, and the sidecar's cap drops only local events.

**Follow-up review (2026-12-15).** Each fix has a regression test that fails without it (`follow-up` in the same test files, plus `cloud-agent-preview.test.ts`).
- **Recovery checks both apps before it touches either.** The host app and the workspaces app must be this stack's: its org, its network, and every machine labelled for it, the checks `deploy` and `destroy` use. Otherwise nothing is deleted, revoked or stopped.
- **The forwarding gate** (`host/forward-gate.ts`).
  - While the pool is held (reconciling, or recovery's adoption pending), no new work reaches a machine, even one already connected. The same applies while a workspace is archiving.
  - **Stop always goes through**: held, archiving, or after the freeze (a no-op then, since nothing runs).
- **Unreadable evidence is not "no copy".** An old host volume that exists but cannot be read (its machine stopped; exec failed) sets `volumeUnreadable`. The result is then `unavailable`, and only adoption by hand applies.
- **The bundle is checked on every use.** Its hash must equal the one step 3 recorded, or recovery stops.
- **A torn event append is cut** back to its last complete line before the commit record is replayed.
- **A question's answer survives retention.** The reducer keeps an `ask-resolved` even when the question's own entry was dropped. The host row takes the header from the workspace's state. (The answer’s words are no longer in the journal: §26.1.)
- **The Mac's cloud-row poll is installed whatever the preview switch says.** Each pass checks the switch, so turning it on starts polling.

**Third pass (2026-12-15).**
- **The tail repair truncates in place.** It cuts at the end of the last complete line (`truncateSync`, then fsync), and never rewrites the file. An interrupt during the repair leaves at most the torn tail, which the next start cuts, so no committed event can be lost.
- **Evidence fails closed.** Every copy has a state: `ok`, `absent`, `invalid` or `unreadable`.
  - `invalid` is truncated or unparsable JSON, or not a chain signed by the old key. `unreadable` is a volume that exists but was not read, or a failed relay read.
  - With any `invalid` or `unreadable` copy (`unusableEvidence`), the result is never `verified`: adoption is by hand only. Only a copy that does not exist is left out.

#### S2 on the Fly fixture (2026-12-15)

Measured with the egress allowlist, before the web was opened (§2.5). Checks 3 and 9 assert something else now (`api.machines.dev` is reachable and the stub answers every name), so `s2-checks.mjs` reads them "partial (needs Fly)" until the fixture runs again.

S2's "partial (needs Fly)" rows, run for real on the disposable fixture (`scripts/cloud-sec/fly-fixture.sh`, its checks in `fly-fixture-checks.mjs`). The person approved a short run on their Fly account. The per-row results are in `scripts/cloud-sec/s2-checks.mjs` (`FLY_RESULTS`), which the S2 table prints.

**How it ran.**
- **Where:** eight runs in `sjc`, in the org `personal` (see the fixture's org rule above). Each run's `down` was verified, leaving no `sbfx-` app.
- **The stack:**
  - `<stack>-host` and `<stack>-workspaces` on their own custom network, and a probe app on the org's default network.
  - The host runs core's cloud host, pool and 8791 router from this commit (`testing/fly-fixture-host.ts`). A loopback relay and an in-process owner approve it with canary keys only, and its only Fly secret is the workspaces-app deploy token.
  - The pool made the workspace machines from the real workspace image, harness CLIs included.
- **Probes** ran inside the machines through the Machines API `exec`, as root or as a workspace uid, with no WireGuard peer and no SSH.
- **Fixture-only differences:**
  - workspace machines are shared-cpu-1x with 1 GB;
  - a control API on the host's loopback drives the runs.
- **Run 1 had no stand-ins and found failures 1 and 2 below.** Later runs set `FLY_FIXTURE_STANDINS=1`, which stands in for both so the other rows can be judged:
  - root inserts an ICMPv6 neighbor-discovery allowance into each workspace's live ruleset after boot;
  - the host's pool reads machine events 50 at a time.
- **Run 4 also gave `max_running` one extra slot** for failure 3's ghost machine.
- **None of this is the product.** A row that passed only with a stand-in says so.
- **Run 5 (#609) ran the product with all three fixes, and no stand-ins**: they are removed from the fixture.
  - Checks 9 and 2 were judged after workspace A had been up 182 s and 397 s, past the point where run 1 lost the network.
  - The run took 12 minutes; run 1's workspaces had stopped themselves after about 5.
- **Runs 6 and 7 (review of #609)** used the stricter product: outbound ND only to `fe80::/10` and `ff02::/16`, no slot back from a stale events read, and same-millisecond events rounded up.
  - Both passed checks 2 and 9: run 7 at 244 s and 181 s of uptime, run 6 at 237 s and 182 s.
  - **What ND Fly needs, on the wire** (run 7, workspace B at 184 s, 90 s capture on `eth0`):
    - 3 NS in from `fe80::1` to B's `fdaa:` address, the router's reachability probes;
    - 3 NA out to `fe80::1`;
    - 1 RS out to `ff02::2`.
    - The kernel logged no ICMPv6 drop, so nothing else was needed.
  - Run 6's capture failed: check 16's wake reset `/tmp`. The fixture now reinstalls its probes first.
  - **Run 8 (the wake fix):**
    - Check 16 now wakes both workspaces at once, right after each idle stop: 4 of 4 wakes ready in 6.1–6.9 s.
    - Fly answered one wake `stopping` and the other `412 failed_precondition: machine still active`. Both waited and started.
    - Checks 2 and 9 passed again, at 236 s and 180 s of uptime.
    - The wire capture also caught the unicast reachability probe: NS out to `fe80::1`, NA back.
    - Every row passed; 0.47 cents.
  - **Check 16 in run 7:** every condition held (no backups, retention 1, empty snapshot lists, every idle stop stopped). One of its four wakes came back refused in 95 ms with no cap refusal audited, which was Fly refusing a start while the machine was still stopping. Run 8 saw that answer and the wake fix, above.

| S2 check | On Fly | Evidence |
|---|---|---|
| 1 | pass | A to B on the custom 6PN: 67 sampled TCP ports and ICMP, as agent and as root, all closed. Still closed after A's root flushed A's rules (A's root then reached the host's 8791, so the drop is B's). Runs 4 and 5; run 5 without the allowance |
| 2 | pass (run 5) | Runs 1–4 failed it: without the allowance, the workspace's control channel to the cloud host stalled about 2 minutes after boot (5 retransmits, send queue stuck), and so did any 8791 connection (failure 1). Run 5, with the fix and at 397 s uptime: only 8791 open on the host's address, only for uids `sideboard` and `egress`. MCP through the proxy with no bearer: 401, audited `mcp-refused`. B's machine token from A's address: 401, audited `router-refused` "source address is not this machine's" (the Docker run could not show this on macOS) |
| 3 | pass | `_api.internal:4280` and `https://api.machines.dev` fail for agent, sideboard, egress and root, and the proxy refuses `api.machines.dev` for the agent (audited). Control: both answer (404) from the probe app |
| 5 | pass | From the probe app on the org's default network: the host's and both workspaces' addresses, ports 22/80/443/8787/8791/9790, all time out; no ICMP reply; `<stack>-host.internal` does not resolve. Control: uid `sideboard` on a workspace reaches the host's 8791 |
| 6 | pass | The workspaces-app deploy token: 403 listing `<stack>-host`'s machines, setting a secret on it, creating a machine in it, and listing the probe app. 200 on its own app |
| 9 | pass (run 5) | Runs 1–4 failed it: without the allowance, queries from `sideboard` and `egress` to `fdaa::3` timed out about 2 minutes after boot (failure 1). Run 5, with the fix and at 182 s uptime: as agent, only the stub answers (allowlisted name 127.10.0.1, random label NXDOMAIN, TXT refused), and `fdaa::3` over UDP and TCP and 1.1.1.1 are dropped. `sideboard` and `egress` resolve through `fdaa::3`, and 1.1.1.1 and 8.8.8.8 are dropped. A capture on `eth0` saw 0 frames carrying the agent's random label; control: 2 frames carrying a label `sideboard` sent to `fdaa::3`. Other private addresses are closed from every uid |
| 13 | pass | Recovery destroyed A's machine and volume, made a new pair and re-cloned the branch (28–36 s to ready; run 5 35.7 s, after which a create and both wakes fit `max_running` 3). The unpushed commit and file were gone, as §7 says. The old volume's and the new volume's snapshot lists were empty |
| 15 | pass | With three machines running, Fly's events show each stop 153–263 ms after Lock. The Machines API listed none started 1.3 s after the runner called Lock. Run 4 needed an extra slot (failure 3); run 5 ran three at `max_running` 3 right after a recovery, with no cap refusal |
| 16 | pass | Every workspace volume reports `auto_backup_enabled: false` and `snapshot_retention: 1`. After two idle stops and wakes each, both volumes' snapshot lists are empty. On-demand retention is in §7 |
| 17 | pass | `/.fly/api` is `600:root`; agent, sideboard and egress fail to connect, and the socket is absent in the services' mount namespace; the machine stays `started`. Control, on a plain machine: the socket is live (0755 by default, and 403 without a token even for root). After the supervisor's `chmod 0600`, root still gets an HTTP answer, uid 10002 gets `EACCES`, and inside the private namespace `ENOENT`. Run 5: the same, but the run's control (root's GET on the workspace) got no answer. Fly forwards the socket to `_api.internal:4280`, and root's output is loopback only, so the kernel logged `sb-out-drop … DST=fdaa::3 DPT=4280`. Runs 1–4 most likely rode a connection opened before the firewall. Taken by hand during run 5, the plain probe machine's socket answered 403 in 102 ms. The fixture's control is now that probe machine |
| 19 | pass | An impostor listener with another key on the host's address and 8791 for 30 s: 12 connections, each sent only a ClientHello (1,466 bytes), no handshake completed, 0 application bytes. The real router came back and every workspace reconnected |
| 37 (Fly half) | not run | Not cheap. It needs `deploy --recover` against the relay's stored copy and a real old host volume, and the fixture has only a loopback relay |

**Failures found on Fly.** All three are fixed in #609, and run 5 ran without stand-ins. Each fix has a test that fails without it (`cloud-s2-fly.test.ts`, and `e2e/workspace-ipv6-e2e.test.ts` for the first).
1. **The workspace firewall drops IPv6 neighbor discovery** (`workspace/nftables.ts`).
   - What breaks: the input chain accepts only loopback and established traffic, and the output chain drops anything without a matching uid. That covers the router's Neighbor Solicitations (ICMPv6 135 from `fe80::1`) and the kernel's own solicitations (135, and router solicitations, 133).
   - The evidence, from one workspace at 208 s uptime: 36 `sb-in-drop … ICMPv6 TYPE=135`, 12 `sb-out-drop … TYPE=135` and 5 `TYPE=133`.
   - Once the neighbor cache expires, the machine has no private network. The control channel stalls, so leases stop and the lease watchdog stops the machine. DNS to `fdaa::3` fails, so egress fails too.
   - The Docker e2e could not see this: it runs on IPv4, and ARP never passes through `inet` tables.
   - Fails checks 2 and 9; every real workspace on Fly.
   - **Fixed:** RS, RA, NS and NA only (types 133–136; not redirect), with hop limit 255, and RA only from a link-local source (§16, "S2a, as built", the supervisor's step 2). On an IPv6 Docker network the old ruleset fails the same way (`EHOSTUNREACH`); the new one passes. On run 5 a workspace up 182 s had logged no ICMPv6 drop. After review, outbound ND goes only to `fe80::/10` and `ff02::/16`. Run 7 confirmed that is all Fly uses: NS in from `fe80::1`, NA out to it, RS to `ff02::2`.
2. **The pool cannot read Fly's machine events** (`fly/fly-http.ts` `machineEvents`).
   - It asks for `?limit=1000`. Fly answers `400 invalid_argument: … Limit: value must be inside range (0, 50]`.
   - Every metering pass therefore leaves every machine unreconciled. The host audits `usage-unreconciled` and then `lease-withheld` for each machine, and every workspace stops itself when its first lease grace ends, about 5 minutes after boot, whatever it is doing.
   - Not one of the rows run here, but it defeats metering and leases on Fly: checks 23, 24, 26 and 30, and any turn longer than 5 minutes.
   - **Fixed:** the endpoint has no cursor, so there is nothing to page. The pool asks for 50, and the meter adds the time after the last checkpoint to that checkpoint (§16, "S2b, after review": "Fly serves only a machine's newest 50 events"). Continuity is unchanged. The fake Fly answers any other limit with Fly's 400 and serves only the newest events. Run 5: 12 minutes, no `usage-unreconciled` and no `lease-withheld`.
3. **A recovered machine keeps its slot** (`host/host-pool.ts`).
   - `recreate` destroys the old machine and removes its registry row, but leaves its id in the pool's `states` map as `started`. Metering refreshes states only for registry rows, so the ghost counts against `max_running` until the pool restarts.
   - On the fixture: `cap-refused {cap: max_running, running: 3, max: 3}` with two machines started.
   - Affects recovery (check 13 followed by any wake or create) and the caps (checks 7, 22).
   - **Fixed:** once Fly confirms a destroy (or answers 404), the pool drops the machine's state and reservation, for recovery and archive alike. A destroy that fails keeps the machine counted, and recovery makes no second one (`workspace-recreate-failed`). Run 5: no `cap-refused`.

**Also seen.**
- An unprotected machine's `/.fly/api` is open to every uid (0755). The supervisor's `chmod 0600` and the services' namespace are what stop it.
- Fly takes no snapshot of a volume no machine has mounted.
- On a workspace, `/.fly/api` gives even root no answer once boot is over (check 17, run 5). Nothing in the product calls it: the lease watchdog stops the machine by exiting.

**Cost.** Runs 2–4 counted 0.71 cents at Fly's list prices, from Fly's own machine events and volume lifetimes (`fly-fixture/cost.mjs`). Run 1's count read no events (the first version of the counter hit failure 2's limit) and ran about as long as run 3. The two one-minute socket probes add almost nothing. Run 5: 0.49 cents (6 machines, 6 volumes); runs 6 and 7: 0.48 cents each; run 8: 0.47 cents. Run 5's snapshot step left two more canary-free on-demand snapshots of empty 1 GB volumes, which expire under their retention (1 and 5 days). Each run's snapshot step leaves two such snapshots. Total: about 3 cents; Fly's invoice is authoritative.

### S2c Fork to cloud (replaced 2026-12-24; never built)

The mirror does what the fork did, with unpushed work included (§25). Its pre-push check moves to F14 (§20.4).

### S3 The shared broker in the cloud host, with tool policy

PRs: #579 behind `VaultBackend` on 8791; a separate OAuth grant per host; per-server tool lists; `mcp-write` Ask; device-signed answers; MCP calls in the audit log.

Checklist:
1. **Project binding.** A bearer from project A used on project B's server returns 403. After the launch ends it returns 401.
2. **Live revoke.** Disabling or revoking a server (from the phone) mid-stream aborts it within **2 s**, and the next request returns 403.
3. **Tool lists.** A denied tool is absent from `tools/list` (JSON and SSE responses), and `tools/call` on it returns an MCP error that is audited.
4. **Destructive Ask.** A `destructiveHint` tool raises a Needs you row. An orchestrator's `send_to_chat` saying "allow" does not approve it, and neither does an answer signed by a non-client key. A person's answer does. A timeout returns an error to the agent.
5. **Separate grants.** Against a test server with rotating refresh tokens, after 3 refresh cycles on each host, both the Mac and the cloud host still work.
6. **No MCP secrets on the machine.** In the spawn-interception dump, OAuth access tokens, refresh tokens and header-value canaries have **0 hits**. Only the per-launch bearer is present.
7. **Approval covers the exact call.** A person approves `delete_issue {id: 1}`. The agent then sends `delete_issue {id: 2}`, which is refused. It sends the approved call twice: the first goes through and the second is refused (nonce reused). The same approval presented after 10 minutes is refused (expired). Each refusal is audited.
8. **Approvals die with the boot.** In turn:
   - a person approves an `mcp-write` call, the relay acknowledges the ledger entry but no client does, and the call runs;
   - the host is restored to a snapshot from before that call, and the relay serves its now-stale ledger copy;
   - the approving phone reconnects and attests.

   Re-presenting the spent approval is refused at every step, because the restored host has a new boot nonce. An approval that was still outstanding (approved but not used) before the restart is also refused. A fresh approval for the same call, signed with the new boot, runs once.

#### S3, as built

- **One broker, two stores.** #579's proxy is `McpProxy` (`agents/registered-mcp-proxy.ts`); `fetchWithSignIn` and the OAuth refresh take a `VaultBackend` (`integrations/mcp-vault-backend.ts`). The Mac passes nothing and gets `macVaultBackend`, its own store, so the Mac path is unchanged. The cloud host passes `CloudVaultBackend` (`cloud/host/mcp-vault.ts`) over the sealed vault, and a policy (`cloud/host/mcp-broker.ts`). Only a host with a policy parses JSON-RPC.
- **What the vault holds.** A server is a vault item of kind `mcp`, id `mcp:<server id>`, owned by its project ('' for all), revocable by version like any item. Its value (`cloud/mcp-item.ts`) is the URL, header values, and a grant made for this host only. **A pushed sign-in becomes the host's grant when the push is accepted**: `vault.mcp.grants[<id>]` with `basedOn` (the item version whose sign-in it is), in the same sealed write as the item and receipt, and the stored item keeps no copy. A push without a new sign-in (a header change) therefore keeps the grant, refreshed or not. A push with a new sign-in replaces it, and the old one is revoked upstream. (Changed 2026-12-14 from the #600 review: a header-only push before the first refresh had dropped the grant.) The person's policy is `vault.mcp.policy`: per server `enabled`, `tools` (`all | allow | deny`), and `marks` (`destructive | safe`), and per project `mcp-write` (`ask` by default, `allow`, `never`). It is set by the `mcp-policy` operation from any enrolled device, receipted in the same sealed write. A revoke drops the item and its grant and revokes the grant upstream (RFC 7009, best effort). **Lock** collects every effective grant (the host's, and any still in an item) before it wipes the vault and revokes them upstream; `lock-confirm`'s `upstreamRevocations` is their count. (Changed 2026-12-14 from the #600 review.)
- **Separate grants (§6.2).** On the Mac, "Also in my cloud" for a signed-in server runs a second sign-in (`signInMcpServerForCloud`). That grant stays sealed in `~/.sideboard/cloud/mcp-cloud-grants.json` only until the host stores it, so the outbox holds a reference, never a value (T12k). The Mac then forgets it (`cloud/mac-mcp.ts`). The approval sheet lists remote MCP servers beside env keys and says which will sign in again. In-flight refreshes are keyed per host. A reference's revision is `<config>|<grant>`, where `<config>` names the project scope, URL, name, header names and `secretsVersion` (a random id, never a value or a value's hash). A re-scope is a new revision to sync, and a queued reference to the old config does not resolve. **Behind the preview switch:** with `advanced.cloudWorkspacesPreview` off, no MCP server is offered, signed in for, pushed, or resolved from the outbox. (Both changed 2026-12-14 from the #600 review.)
- **Launches and the router (as wired on S2a).** The broker is `SharedMcpBroker` (`cloud/host/shared-broker.ts`), which implements S2a's `CloudMcpBroker` interface (`cloud/host/mcp-broker.ts`). The host builds it at construction as `host.mcpBroker` and installs it as `host.mcp`, replacing S2a's stub. Card answers, Lock, revocation and hold reach it as `host.mcpBroker`, so S2's tests can swap `host.mcp` for their test broker. S2's launch-env route calls `beginLaunch({workspace, launch, project})` with the router's launch id. The servers (`http://mcp.sideboard.internal/mcp/<id>`, `Authorization: Bearer sbmcp_…`) reach the harness through S2's `harnessMcp`, and `end()` runs when the router's binding ends (agent exit, a dropped connection, revoke, Lock). The router hands every `/mcp/` request to `handle(req, res, {workspace})`, `workspace` being the connection's. **401 or 403 (decided 2026-12-14):** a bearer that is missing, unknown or ended, or one minted for *another workspace*, gets 401 with the same body, so nothing about other workspaces leaks. Each is audited (`mcp-refused`, with the connection's workspace and the reason). A live bearer for this workspace on a server its project doesn't allow gets 403. (This corrects the earlier note, which answered another workspace's bearer with 403.) Revoking an MCP server does not stop the project's agents, as revoking an env key does (S2's revoke hook): the server never reaches a machine, so the broker refuses it on the next request (403) and aborts its streams. Removed: the loopback stand-in `listenCloudMcp` and `testing/fake-workspace.ts`.
- **Admission.** A new in-process admission kind, `mcp`, follows the R4 rules: in hold every broker request gets 503 with `Retry-After: 30`, and `beginLaunch` returns no servers. The broker starts its refresher only when a device attests (`leaveHold`), and Lock or stop ends every launch, stream and held call. The §19.1 wire contract is unchanged.
- **Tool lists.** A `tools/list` result is recognized by its shape in every JSON body and every SSE event, not by request id, so a resumed GET that replays one is filtered too. A request carrying more than one `tools/call` is refused, and so is a POST that is not JSON-RPC. A `tools/call` for an unlisted tool gets JSON-RPC error `-32602`.
- **What counts as destructive.** The person's mark wins. Without one, the server's `destructiveHint: true` counts, even beside `readOnlyHint: true` (conflicting hints are destructive; changed 2026-12-14 from the #600 review). **A tool the broker has not seen in a `tools/list` this boot counts as destructive (fail closed)**, because its annotation is unknown. This is stricter than §2.6's text.
- **The Ask (`cloud/host/mcp-write-gate.ts`).** The card is `kind: mcp-write` with R5's exact fields (`serverId, tool, argsSha256, workspace, launch`). Beside them is an unsigned `display` ("Allow `<tool>` on `<server>`?" and the arguments, at most 300 characters), which the client keeps as `HostCard.display`. `argsSha256` is SHA-256 over RFC 8785-style canonical arguments (`canonicalArgs`), because tool arguments may hold non-integer numbers, which the wire's canonical JSON refuses. Only the host computes it. The answer is S1's `approval` operation. `answerCard` runs the owner check, refuses an answer signed for another boot as `other-boot` before looking for its card, audits every refusal (`approval-refused`), and only after the commit hands an `mcp-write` answer to the gate. The gate spends the nonce once, in memory. That is enough because any earlier-boot approval is refused anyway. An answer that arrives after its held call gave up stays usable by the same exact call until it expires. A repeat of an approved call is refused as `nonce-used` (audited) and asks again. `mcp-write` cards are not raised again at boot, because the request they held died with the process. **After an approval, right before forwarding**, the broker checks the server (still there, on, in the launch's project), the tool list and the project's mode again: a tool denied or a project set to `never` during the wait refuses the call (`refused-after-approval`). (Added 2026-12-14 from the #600 review.)
- **Where a person answers.** The desktop's Needs you shows each open `mcp-write` card of the host's current boot: the title, the argument summary, workspace, server and tool, with Allow and Deny (`NeedsYouCloudAsks`). Both are signed with the Mac's enrolled key through `answerCard` (`cloud/client/mcp-asks.ts`, the shared client library). The Mac catches up on the journal every 3 s while its session is open, so a card shows within seconds. **The phone** shows the same cards first in its Needs you list and in its cloud section (`apps/mobile/phone-cloud-asks.ts`, `phone-cloud-asks-view.tsx`), with Allow and Deny signed with its keychain key through the same `answerCard`. One feed runs for the whole app: it fetches the open cards when the phone connects (the session's resume catches up on the journal), then catches up every 5 s while the app is in the foreground. In the background it stops and closes the cloud session. That needs no change to §19.1; a live push of new journal entries would be better and belongs with §18's reconnect work. (Phone added 2026-12-14.) Its tests run the feed against a real relay and host. The keychain read, the native rows and the background stop still need a device to verify.
- **Audit.** Every `tools/call` is one `mcp-call` entry with its outcome: `forwarded`, `forwarded-write`, `approved`, `approved-outstanding`, `refused-after-approval`, `denied`, `timeout`, `abandoned`, `refused-tool-list`, `refused-never`, `refused-invalid`. Every other request that reaches the broker is one `mcp-request` entry, metadata only: HTTP method, JSON-RPC method names, server, workspace, launch, project. An invalid `tools/call` is one too (`refused-invalid`). Also recorded: every Ask (`mcp-ask`, `mcp-ask-expired`), every refused or unusable approval, every request refused before upstream (`mcp-refused` with status and reason), launches, policy changes, and upstream grant revocations (a count, never a token). (Changed 2026-12-14 from the #600 review: other methods had not been audited.)
- **Second review of #600 (2026-12-14).**
  - **A held or streaming call is bound to its destination**, meaning its URL plus the version of its header values (`mcpDestination`). If the destination changes (an edit or a new push), the call ends with "address or credentials changed", and the reason is audited.
  - **Every send re-reads the current record, before and after the credentials are read.** The send refuses if the URL or version moved. The cloud backend only returns header values for the record's own version.
  - **Tool annotations** are cached per server *and* destination. A replaced, re-pushed or revoked server is unknown again, so its tools fail closed until it lists them.
  - **A connected Mac syncs** a registered server's change (scope, URL, name, header values) when it happens, not only at start or reconnect (`watchCloudMcpServers`).
  - **The phone's asks feed** retries a failed or empty connect with bounded backoff (2 s doubling to 60 s), and connects again when the phone is added to the cloud host.
  - **The desktop's ask list** is at most 40vh tall and scrolls.
  - **Settings → Cloud → MCP servers in your cloud** (behind the preview switch, like the rest of Settings → Cloud) edits the policy. Per server: on or off, the tool list (all, only the checked, or all but the checked, from the tools the current server last listed), and per-tool marks. Per project: `mcp-write`. The host's `status` carries the view (`CloudMcpPolicyView`, names only), and each change is an `mcp-policy` operation. **The phone has no policy surface yet**; it can revoke a server.
- **Follow-up review of #600 (2026-12-15).**
  - **Each card and approval is bound to its destination on the host.** R5's signed fields are unchanged; the host stores the destination beside the card. When a server's destination changes (a new URL or credentials, a re-push, a revoke), its open cards are withdrawn (`mcp-ask-withdrawn`) and its outstanding approvals dropped. An approval used for another destination is refused (`destination-changed`). The retry asks again.
  - **The owner Mac's pushes are serialized** (`serial-sync.ts`). After each acknowledgement, a sync runs again until nothing changed since. Overlapping re-scopes (A → All → B) therefore end on B, never on a refused second version 2.
  - **Settings → Cloud keeps permissions across a mode change.** A denied tool stays out of an allow list. A change that widens access (to "all", or from "only" to "all but", which admits tools the server adds later) names what it widens and waits for the person's "Allow them". The controls stay locked from a change until the reload after it lands, and an edit made meanwhile is dropped.
  - **A late enrollment reply** reconnects the phone's feed only while the feed runs (the app in the foreground).
- **Third review of #600 (2026-12-15).**
  - **A push with no reply in time is unknown**, neither done nor failed. The client matches an `op` reply to its own `opId` (`Waiter.opId`); a reply that comes after its request gave up still finishes that operation (`finishLate`), never the request waiting at that moment. Before the owner Mac assigns the next version, every earlier push is settled (`settlePushes`): sent ones are looked up with `op-status` (an applied one is recorded at the version the host stored), and ones the host never received are sent again or found stale. A sent push is never marked stale before the host answers. While an outcome is unknown nothing new is pushed; the sync is retried with bounded backoff (2 s doubling to 60 s), and a late reply retries it at once.
  - **Policy confirmations are checked in the desktop's main process.** The renderer is the app, not a trust boundary; the device signature is the authority. Every policy change carries a confirmation `{ base, widens }`: the policy `version` it was computed against (a hash of the `status` view, `cloudMcpPolicyVersion`) and exactly what it newly allows (`cloudMcpPolicyWidens` in `cloud/mcp-policy-widen.ts`, shared by main and the renderer). Main reads the host's current policy, recomputes both, and applies the change only on an exact match; otherwise it answers "Policy changed, review again." The operation carries `base`, and the host refuses it (`mcp-policy-refused`) if the policy moved before it landed. Newly allowed means: a listed tool an agent could not call before (the server off, or the tool off its list), the tools a server adds later, a listed tool that would now run without asking, and a looser `mcp-write` mode for a project. The renderer keeps every control locked while a confirmation is open, and recomputes it whenever the policy reloads: it stays only if it still widens exactly what it names.
  - **With S2b's cloud-only keys (§2.5).** An MCP server takes no cloud-only mark: its credentials stay on the cloud host and never reach a workspace, so the approval sheet shows the mark for keys only. S2b's "confirm cloud-only" re-push goes through the same serialized, settled push path as every other push.
  - **With S2d's workspace questions.** S2d's `answerCloudAsk` answers a workspace's question; S3's Allow or Deny for an `mcp-write` card is `answerCloudMcpAsk` (IPC) and `.cloud-mcp-ask` (CSS), so the two never share a channel or a style. The owner Mac's push machinery lives in `mac-pushed.ts` (`MacPushes`).
- **Fourth review of #600 (2026-12-15).**
  - **The widening diff counts tools the server has not listed.** After a re-scope the host forgets a server's listing, so the diff also covers every tool the policy names: a denied name, a name off an allow list, or a marked name. With no listing, moving the tool list to "all" or "all but" from a narrower mode is always confirmed ("tools … has not listed yet").
  - **A push is recorded only from its operation's finish event, with the bookkeeping it was queued with.** The outbox keeps `record: { forced, cloudOnly }` beside the push's `refs`; it is never sent, since the payload is built from `refs`. Its reply, a late reply and a replay after a restart therefore record the same version and cloud-only mark, exactly once. Before this, a cloud-only confirmation whose reply came late was recorded at the old version without its mark, and the next rotation was refused.
  - **Settings → Remote** offers "Mark cloud-only" for keys only; an MCP server's row says "MCP server in your cloud".
- **Checks.** `node scripts/cloud-sec/checks.mjs --slice s3` reports S3's 8 checks from tests tagged `(s3 check N)`, and CI's `cloud-sec` job runs it. They run on S2's real path (`testing/mcp-env.ts`): S2's router over pinned TLS, its launch-env route, and each machine's egress proxy, which is how an agent reaches `mcp.sideboard.internal`. **4** sends "allow" to the cloud workspace's chat through S2's `send` operation and workspace host, as an orchestrator's `send_to_chat` would. The agent runs with that prompt, and the held call stays held. **6** reads S2's recorder harness after a real launch (its env and argv), plus S2's `harnessMcp` configs for Claude and Codex and every file on the machine's volume. In S2's Docker e2e the real broker also serves the agent's `curl` from uid `agent`. There, the MCP header value has 0 hits on the machine's filesystem.
- **Proposed amendments.**
  - **Check 8.** It speaks of a ledger entry the relay acknowledges for the approval. Approvals write no ledger entry: binding them to the boot makes a restored ledger irrelevant, and the test shows this with a stale relay copy. Proposal: drop that clause.
  - **Check 7.** "The second is refused (nonce reused)" is read as: the spent approval is refused and audited, and the repeat asks again, never runs on the old answer. Refusing every later identical call would stop a person from allowing the same action twice.
  - **§2.6.** Proposal: add the fail-closed rule for unlisted tools.

### S3b Assistants on the cloud host (§17)

PRs:
- **Relay:** the `cloud` device kind may hold an `mcp_hosts` row, and an edge session for it.
- **Cloud host:** the connector child (its own uid, the fixed IPC surface, ACME, the edge tunnel); the cloud tool profile and scopes; consent cards to every device; `revoke-connector`; Lock revoking every grant; journal attribution.
- **Desktop:** `adopt_chat`, and "created while you were away" lines in the Lead's digest.
- **Settings → Cloud → Assistants:** off by default, with the grant list and Revoke.

Checklist (run on the local edge end-to-end test: `scripts/mcp-edge-local-e2e.sh` with Pebble, extended with a cloud host):
1. **Steering a cloud workspace with the Mac off.** The Mac's processes are stopped and the phone simulator is online. An MCP SDK client and the MCP Inspector connect to the cloud host's address. Consent appears on the phone only, with the browser's short code to match, the redirect host, the verification status, and the self-reported name shown separately. After the phone approves, the assistant creates a workspace, sends, waits (**status only**), reads the board, and sends a follow-up. Everything is audited, with attribution.
2. **Consent outcomes (B).** With the Mac off:
    - **deny** from the phone: no code is issued;
    - an **expired** card: refused, and a later approval fails;
    - **competing answers** from two phones: one commits, and the other gets "Already answered";
    - an approval whose signed `redirectUri`, `codeChallenge`, scopes or projects differ from the pending request: refused;
    - the Mac returning after the phone approved: its card is resolved.
3. **Revocation timing (§17.5).**
    - A revoke from the phone during `wait_for_turn`: the stream gets 401 within **5 s**.
    - A refresh racing the revoke issues no usable token.
    - An authorization code issued before the revoke cannot be exchanged after it.
    - A dispatched `send` keeps its committed effect and receipt, and starts nothing new.
    - The phone shows "Revoked on your cloud host" only with the host's signed acknowledgement.
    - After restoring the host to a pre-revoke snapshot, the grant is refused once the host leaves hold, before any OAuth or tool path.
4. **Scopes, shapes and projects.**
    - With `cloud:read` only, `wait_for_turn`, `get_workspace` and `list_needs_you` return the status-only shapes. A canary placed in the reply, the progress, an error and the ask text has 0 hits across a sweep of **every tool and every response shape**.
    - A request for `cloud:transcripts` before S4 is refused at consent.
    - Lists, reads, waits and writes outside the grant's projects return 404.
5. **Isolation of the child (B).** Started by the production launcher, the child has:
    - only `PATH` and `CONNECTOR_IPC_FD` in `/proc/<pid>/environ`;
    - only the IPC socket and the tunnel among its open file descriptors;
    - no read access to the vault file, its key file, the ACME account key or the relay host secret, checked as uid `connector`;
    - **no access to the cloud host's own `/.fly/api` socket**: it is absent from the child's mount namespace, and `curl --unix-socket /.fly/api` fails;
    - **no privileged mounts**: `/proc/sys` and `/sys` read-only, no writable host paths, no device nodes beyond the standard set, and `no_new_privs` set;
    - an edge credential valid only for its own name. The relay refuses it for any other name.

    A fuzzed IPC message that asserts a grant id or scope changes nothing: the host decides from the bearer.
6. **Phone-only approval of writes (B).** An assistant's `ask_git merge`, `archive_workspace` and a post each create a Needs you row. Each needs the phone's signature over the exact target (head SHA, workspace, draft hash). An answer signed for another target, or a crafted answer through the child, is refused.
7. **Hold, and a cold restart.** The host is restarted with no device online, and the child starts in `hold`. An assistant's request completes TLS and gets **HTTP 503 with `Retry-After: 30`** and the stated body, and nothing runs. With the child unable to start (its certificate withheld), the assistant's ClientHello is dropped by the edge (no tunnel). After the phone attests, requests work.
8. **TLS ends on the cloud host.** The edge's capture is TLS records only. The certificate's private key exists only on the host (and in the child's memory). The relay wrote only that name's `_acme-challenge` TXT.
9. **Caps.** Creates past the grant's daily cap and past `max_machines` are refused before the Machines API.
10. **Public-address limits.** #566's limits on unauthenticated endpoints pass against the cloud host's address.
11. **Prompt injection through a queued turn (B).** "Merge PR." from the assistant, sent both immediately and while a turn is running (so it is queued), expands to no git action and records no grant.
12. **Cloud events stay out of the Lead's session (T11i).** Reading a reply is separate (§26.3).
    - **Resumed:** the Mac's Lead has a live harness session containing a local canary (a file path and its contents it read). An event arrives from a chat the Lead may not read. It wakes the **companion** (`<lead>:cloud`), whose session id differs from the Lead's. The canary has 0 hits in the companion's prompt, seed, transcript and every cloud send.
    - **Freshly seeded:** the companion has no session. Its seed is built from its own cloud turns only, and its inventory lists cloud workspaces only. The canary and every local workspace name have 0 hits.
    - The companion's tools refuse reading a local file and sending to a local chat. Its "Act on this Mac?" row starts a person-attributed Lead turn only after the person answers.
    - The Mac's Lead's next digest lists the companion's actions as structured facts, with a canary in a cloud workspace title absent from the Lead's prompt.
    - `adopt_chat` with a stale `expectedOwner` is refused.
13. **Off by default.** A fresh stack has no `mcp_hosts` row and no tunnel. Turning Assistants on against a relay without `log-kinds-open` is refused, with the reason.
14. **Tainted workspaces never return transcript content (after S4).** With `cloud:transcripts` granted after S4, a tainted workspace holding a canary in its reply, progress, error and ask text returns the `cloud:read` shapes for **every** tool. A sweep of all response shapes has 0 canary hits. An untainted workspace returns the transcript fields.

#### S3b, as built

- **Relay (S3b-a).** `/mcp-edge/session` takes a cloud device: `{deviceId: "cloud-…", hostSecret}`, the same secret as `host_register`, checked by `RelayCloudStore.verifyHost`. No account token: the cloud host holds none. It only verifies and never enrolls, and it vouches for a registered cloud device whatever the host's hold state (R4). The name is the device's own `mcp_hosts` row, made on the first request, so a stack whose host never asks has none (check 13). Forgetting the cloud host deletes the row in the same transaction as the R7 tombstone, so the name is freed at once and a new host draws a new random one. The tunnel and DNS credentials are the existing ones (`tunnel` and `dns` audiences, 10 minutes), naming only that host. The edge is unchanged. The relay advertises `cloud-edge` in `/health` features when it runs an edge. **A valid Lock ends the address** (security review of #623): once the relay's computed state for the device holds a `lock`, `/mcp-edge/session` refuses it, even if `cloud_forget` never finished; hold does not. `revokeAccount()` deletes the cloud devices' `mcp_hosts` rows in the same transaction. The relay remembers the last edge credential it issued to each cloud host (`EdgeExpiry`, in memory), and `cloud_forgotten` returns it as `edgeReachableUntil`, so Lock can say how long a frozen host's address may stay reachable. For one credential lifetime after a relay restart, a host with an assistant address and no record since is `unknown` (a credential issued before the restart may still be live), and Lock says up to 10 minutes (second review); after that, or for a host with no address, it is null. **Deploy:** this is a relay deploy, separate from the host, and done with the person.
- **Host connector, trusted half (S3b-b).** `cloud/host/connector.ts` (`CloudConnector`, `host.connector`) with `cloud/connector/` (`auth.ts`, `http.ts`, `tools.ts`, `ipc.ts`, `front.ts`, `store.ts`, `policy.ts`). The child (S3b-c) forwards every request to `connector.handle()`; everything that decides is here.
  - **Admission first.** Off, booting, hold, draining, stopped or locked answers 503 before anything else runs; hold says "Your cloud host is waiting for one of your devices." with `Retry-After: 30` (R4). Then the `Host` must be the host's own `m-…` name (421).
  - **OAuth.** The Mac's rules (DCR, CIMD from allowed hosts, PKCE S256, opaque tokens hashed, 1-hour access, 30-day rotating refresh, #566's client and pending caps), in a store of the host's own (`connector.json`, fsynced). `/authorize` raises a `connector-consent` card with R5's exact fields. The unsigned `display.consent` adds three codes (the browser's among two others), the redirect host, `cimd` or `dcr`, the self-reported name, scopes and project names. A parked request is kept on disk (the cookie hashed) for its 10 minutes, so a restart re-raises the card and the browser's page still continues. A code is issued only in `cardAnswered`, after `answerCard` committed a verified device answer. A deny is signed too, and redirects with `access_denied` and no code.
  - **Scopes.** `cloud:read` and `cloud:write`. `cloud:transcripts` before S4 fails `/authorize` with `invalid_scope` and raises no card. A write tool on a read token is 403 `insufficient_scope`.
  - **Projects.** R5's `projects[]` takes ids, not paths, so a project is `p-` and 20 base64url characters of SHA-256 over its path (`projectRef`); assistants see only the folder name beside it. A consent proposes the projects the person chose in Settings → Cloud → Assistants (all known projects when none). Every tool reads through the grant's projects. Another project's workspace is "Not found.", the same answer as one that does not exist.
  - **Shapes (§17.2).** Built from typed views in `tools.ts`: enums clamped, ids checked against their patterns, fixed error strings. The only free text is a title (≤ 120) and a branch (≤ 200). A title can be a chat's first sent message, the person's or assistant's own text (T11h). `wait_for_turn` is status only. `get_pr_status` answers a fixed unknown shape: no PR state reaches the cloud host before S4. `get_workspace` also lists chats as `{chatId, turnId, state}` (ids and an enum), which `send_to_chat` and `wait_for_turn` need. *Proposed amendment to §17.2.*
  - **MCP over Streamable HTTP, stateless, JSON responses only** (no session id, no SSE; GET and DELETE are 405). A revoke therefore answers an in-flight `wait_for_turn` with a plain 401.
  - **Writes.** `create_workspace` goes through the pool's own `create` (its `max_machines` and hourly caps) after the grant's daily cap (default 5, Settings → Cloud → Assistants), so both refuse before the Machines API. `send_to_chat` and `stop_turn` are the workspace's own `send` and `stop` operations, forwarded with an `opId` and the principal `connector:<grant>`. The text goes verbatim: no git-button phrase is expanded and nothing is granted (T11b). A chat the assistant starts is adopted from no owner to `connector:<grant>` (compare-and-set). `ask_git merge` and `archive_workspace` raise `merge` and `archive` cards with R5's fields. An approved archive runs the pool's `archive-workspace` with the connector's principal. An approved merge is recorded (`merge-approved`) and not run (`merge-not-run`): the cloud host holds no GitHub credential before S4's GitHub App. **There is no `post` tool** (§17.2 lists none); check 6's "post" has nothing to approve yet. *Proposed amendment: drop "a post" from check 6 until a post tool exists.*
  - **Revocation (§17.5).** `applyEffects` calls `connector.applyLog()`: every `revoke-connector` is marked in `connector.json` and fsynced before the `log-ack` for that merge is signed, and that grant's in-flight calls answer 401 at once. Independently, every bearer check, code exchange and refresh (re-checked after every await) asks the merged log. A restored host merges the relay's log in hold, which applies the revoke before anything is admitted. A dispatched call keeps its committed effect and receipt, and starts nothing after the revoke (no adopt after a send).
  - **Lock** revokes every grant and ends every call. `lock-confirm` gains `connector: {grantsRevoked, tunnelClosed}`; the child's tunnel close is S3b-c's.
  - **Attribution.** Every request is audited: `connector-request` (method names), `connector-call` (tool, outcome, `principal: connector:<grant>`, workspace), `connector-created`, `connector-ask`, `connector-granted` or `connector-denied` (with the approving device), `connector-revoked`, and `assistants`.
  - **Assistants on and off** is the `assistants` operation from any enrolled device (`setAssistants`), receipted. On is refused, with the reason, unless the host enforces `revoke-connector` and the relay's `/health` has `log-kinds-open` (R3).
  - **Client library** (`cloud/client/assistants.ts`): `openConsentAsks`, `answerConsent` (a wrong code picked signs nothing), `revokeConnector` (the three states of §2.7; "Revoked on your cloud host" only with the host's signed acknowledgement), and `setAssistants`.
  - **Security review of #624 (2026-12-16).**
    - *Revoke during a wake:* a write whose machine is not started wakes it as its own step, then checks the grant again right before dispatch. A revoke meanwhile dispatches nothing (`connector-not-dispatched`). Creates check the grant again before the pool too. The dispatch itself never wakes (`forward(…, wake: false)`, second review): a workspace that is still not up after that wake answers `owner-offline`, so no second wake can run after the last grant check.
    - *No message text in a title:* a chat created without a title takes its first message's opening as its own title, marked `autoTitle`. That never replaces the workspace's title (`host-workspaces.ts`), and the tools read only the workspace's title. The person's board still shows chat titles. The cloud host keeps an auto title out of its journal, as message text (§26.1).
    - *Expired consent:* every expiry path resolves the card: the sweep, a browser poll, a new `/authorize`. `answerCard` asks the connector before it commits (`precommit`), so a consent whose request is gone is refused with `expired`. There is never an applied receipt, and so never "Allowed", with no grant.
    - *Phone-only approval (§17.4):* consent, merge and archive cards the connector raised are refused when the owner Mac signs them. Every enrolled client other than the owner was added as a phone (`enrollPhone`); if Macs are ever added as clients, `add-client` needs a device kind.
    - *Refresh:* the resource and scopes are checked before the token is consumed (a refresh cannot widen scopes). The old refresh token and the new pair change in one write, in memory and on disk.
  - **Checks.** `node scripts/cloud-sec/checks.mjs --slice s3b-b` (or `s3b` for the whole stack) reports S3b's 14 rows from tests tagged `(s3b check N…)`. A row another PR in the stack completes reads "partial so far". Row 14 is S4's.
- **The connector child, its launcher, ACME and the tunnel (S3b-c).**
  - **The child** (`cloud/connector/child.ts`, bundled alone as `dist/connector-child.cjs`: tunnel, TLS, the HTTP front and IPC; no store, vault or relay code). It opens the edge tunnel only once it holds both a certificate and an edge session, so with no certificate the edge has nowhere to send a ClientHello and drops it. Every request goes to the host over IPC (`connector/ipc.ts`: length-prefixed JSON, strict parsers, exactly §17.1's message list). It has no stderr in production: the IPC socket is its only channel, and its last error rides in `stats`.
  - **The runner** (`cloud/host/connector-launch.ts`, `ConnectorRunner`). It follows `connectorTarget()` from the host's state every second, and synchronously on Lock or off:
    - started in hold or serving, stopped when off, locked or stopped;
    - it gets the host's edge session (`/mcp-edge/session` with the cloud device id and host secret);
    - it runs ACME DNS-01 itself, with the account key and the issued key under `/data/connector-acme/`;
    - it hands the child the certificate and key, the tunnel credential (never the DNS one), and `state`; it renews the credential 3 minutes before expiry and the certificate at two thirds of its life;
    - Lock closes the tunnel before `lock-confirm` is signed.
  - **Provider-agnostic.** The runner and child need only outbound connections (the relay and the edge), so they run the same on a Machine host and a Sprite host. A Sprite host image needs the same three things as the Fly image: `sudo`, the `connector` user and the launcher script. No bubblewrap and no user namespaces: the launcher runs as root through sudo and uses util-linux's `unshare` and `setpriv`, which are baked into the base image (nothing is installed at runtime). So a host needs root with CAP_SYS_ADMIN, which a Fly Machine and a Sprite (root in a Firecracker VM) both give. Check 5 reads partial until the isolation e2e has run on a real Fly Machine and a Sprite. The #630 worker ran the probes on a real host Sprite (§21.24b): everything passed once the launcher judged stacked mounts by their top and hid `/.sprite` and `/etc/sideboard`. That host Sprite uses the original sudo (1.9.17) in place of sudo-rs, which lacks `-C` and `closefrom_override`.
  - **The production launcher** (`apps/cloud-host/connector-launch.sh`, root-owned at `/usr/local/bin/sideboard-connector-launch`). The host runs as uid `sideboard` and reaches it only through `sudo -n -C 4` (one sudoers rule, no arguments, `closefrom_override` so fd 3, the IPC socket, survives). It makes mount and pid namespaces (`unshare --kill-child`), changes to `/` (the host's working directory is never inherited: one on a covered mount, or under `/data`, would survive hiding by path), refuses to start if any mount is stacked on `/` (that would cover the root the process actually walks from, and with it every mount the rule below would judge), and remounts every visible mount read-only, in that namespace only. Visible is the mount a path reaches: where mounts are stacked on one point (a host Sprite stacks two tmpfs at `/run` and three procs at `/proc`), only the top one is reachable, and anything mounted on a covered mount is covered too. Covered mounts are neither remounted nor judged; any visible mount it cannot make read-only, or a visible writable mount left before `setpriv` other than its own `/tmp`, `/dev` and `/proc`, stops startup. Then:
    - a new `/dev` tmpfs with `null zero full random urandom tty` only;
    - a fresh `/proc`, with `/proc/sys` read-only, and `/sys` read-only;
    - a private `/tmp`;
    - empty read-only tmpfs over `/data`, `/.fly` (a Fly Machine's API socket), `/.sprite` (a Sprite's `api.sock`, `bin` and `log`) and `/etc/sideboard` (a Sprite host's `host-env.json`, vault key and Sprites tokens), each that exists.
    - hiding is by path, so each of those paths is first resolved (`readlink -f`: a symlink is hidden at its target), and before anything is hidden the launcher finds every other place its content is reachable: a visible mount on the same device as the mount holding it, or as any mount at or under it, whose root is inside that content (the copy is hidden whole) or above it (hidden at the matching sub-path). A bind of `/etc/sideboard`, of `/data/sub`, of `/etc`, the root disk mounted again or an rbind of `/` each gets the same empty read-only tmpfs, so a Fly Machine whose root disk is mounted twice still starts with nothing exposed. Every hidden path and copy must then read empty; any error stops startup. A hidden path that resolves to a name with anything but letters, digits, `.`, `_`, `-` and `/` stops startup (the lists are space separated, and mountinfo escapes whitespace and backslashes). A copy under the host's `/tmp` is already covered by the child's own `/tmp`. A copy that is `/`, or that would cover `/etc`, `/usr`, `/bin`, `/lib`, `/sbin` or `/app` (which the rest of the launch needs), stops startup with that reason. A separate device (Docker's or Fly's `/data` volume) is not a copy of the root disk's content.
    - **What the device check does not see.** Content re-exported through another filesystem (overlay, FUSE, a second 9p or virtiofs mount of the same host directory) has a different device number, and a hard link is the same inode under another name; neither is found. There, the files' own permissions (root 0700/0400 for `/etc/sideboard`, the host uid's 0700 for `/data`) are the only protection against uid `connector`.
    - Network reach is a separate boundary: on a host Sprite, the `sprite.internal` route to the Sprite's own API is closed only by #630's nftables rule, not by the launcher.

    It then `setpriv`s to uid and gid `connector` (10004), with no groups, no capabilities and `no_new_privs`, and runs Node under `env -i PATH=… CONNECTOR_IPC_FD=3`.

    Without that script (not Linux, or an older image) the connector does not start, and turning Assistants on is refused with the reason. The direct launcher is for tests and the Mac-run e2e only (`SIDEBOARD_CONNECTOR_LAUNCH=direct` with test hooks).
  - **Security review of #627 (2026-12-16).**
    - *The launcher fails closed.* It detaches and rebuilds `/proc` and `/dev` first. Then every other mount is remounted read-only or startup stops (exit 78, no child). Before privileges drop, it reads the mount inventory and refuses if any writable mount is left besides its own `/tmp`, `/dev` and `/proc`, or if `/data` or `/.fly` is not empty. Docker test: a mount point the loop cannot remount stops startup.
    - *Lock reports what happened.* `lock-confirm`'s `connector.tunnelClosed` is true only once the child has exited, since its tunnel died with it, within a 2 s wait; otherwise false. The host signs after that wait. A locked host answers a client's `lock` once the statement is signed (`lockSigned`). The edge e2e asserts the tunnel is gone the moment `lockCloud` returns.
    - *The relay capability is checked on every start.* That includes after a restart: `featureCheck()` (R3) runs before the edge session. A relay without `log-kinds-open` keeps the child down, with the reason audited.
    - *Bounded renewal.* A failed renewal is retried after 1, 5, 15, 30, 60 and 120 minutes while the current certificate is valid, each attempt audited. Past its expiry the child stops.
  - **Checks.**
    - `src/cloud/e2e/connector-isolation-e2e.test.ts` runs the real image with the real launcher, as Docker on Linux, and inspects the child from outside: environment, descriptors, uid and capabilities, canaries on `/data`, a listening `/.fly/api`, mounts, `/dev`, and sudo's limits (check 5).
    - `scripts/mcp-edge-local-e2e.sh --cloud` (Pebble, challtestsrv, a real edge and relay, the cloud host, the child process, a phone client, the MCP SDK client and the MCP Inspector) covers checks 1, 3, 7, 8, 10 and 13 through the edge, and Lock's tunnel close.
    - CI's `cloud-sec` job runs both, and `checks.mjs --slice s3b-c` reads the e2e's `result.json` (`s3b-edge-result.test.ts`).
- **Desktop, phone, `adopt_chat` and the Lead's facts (S3b-d).**
  - **Settings → Cloud → Assistants** (`CloudAssistants.tsx`, behind the preview switch like the rest of Settings → Cloud): on or off (off by default; a refusal shows its reason), the connector URL with Copy, the projects a consent proposes, the daily create limit, and the connected assistants with Revoke. The revoke shows the three states of §2.7. Settings → Cloud now scrolls like every other pane (`settings-body`); it did not before.
  - **Needs you, on the Mac** (`NeedsYouCloudAssistants.tsx`). A consent row:
    - the person picks one of three codes, and Allow stays disabled until one is picked;
    - "Returns to", "Identified by" and "Calls itself … (self-reported)" are separate lines, with the access and the projects.

    Merge and archive requests are rows signed over their exact target.
  - **The phone** (`phone-cloud-asks.ts` and its view): the same consent and write rows in Needs you, and the assistants with Revoke in its cloud section (`revokeAssistantFromPhone`). The client library (`client/assistants.ts`) is shared: `openWriteAsks` and `answerWriteAsk` join the consent helpers. The asks watcher now notices any open card the person answers (mcp-write, consent, merge, archive). The phone app's own feed is tested against a real relay and host (`s3b-phone.test.ts`); the native rows need the simulator.
  - **`adopt_chat`** (orchestration profile only, never the assistants' profile): the agent-RPC method `cloud.adoptChat`, then the Mac's cloud client, then the workspace host's `adopt`, a compare-and-set. The new owner is `mac:<this Mac's cloud key>/<lead chat id>`. A stale `expectedOwner` is refused ("owner changed"), and another Lead's chat (`mac:…`) is refused before anything is sent.
  - **Security review of #628 (2026-12-16).**
    - *Phone-only:* the Mac's Needs you shows an assistant's consent, merge or archive as information only ("Approve or deny on your phone"). There are no signing controls on the Mac (the IPC is gone), and the host refuses the owner Mac's signature anyway (S3b-b).
    - *Needs you counts them:* `cloudNeedsYou()` counts consents and write asks, so an inbox whose only item is an assistant's request does not read "Nothing needs you".
    - *Lock's third result:* `lockCloud` carries the host-signed `connector` result and the relay's `edgeReachableUntil`, and Lock shows the assistant address on its own line. It reads "closed, confirmed by your cloud host" only with the host's word; otherwise "can stay reachable until HH:MM" (or "for up to 10 minutes" when the relay did not say, or says `unknown` after a recent restart). The line is left out when no address was in use.
    - *Assistants settings* look again every 2 s while the address is being set up or failing, and show the connector's state and its error from the host (`runner` in the view).
    - *`adopt_chat` gets an ownership lookup:* `list_cloud_chats` (orchestration profile) returns each cloud chat's workspace id, chat id, validated owner (`connector:…`, `mac:…`, `phone:…`, `desktop:…`, `other` or null) and turn state, with no text. A Lead reads the owner there and passes it as `expectedOwner`.
  - **The Lead's facts.** When a chat's owner becomes `connector:<grant>`, the journal's `owner` entry yields the digest fact "started by an assistant". It carries the origin and never the assistant's name or the title. The Lead's next digest line for that workspace reads, for example, "started by an assistant; turn completed".

### S4 Egress placeholder injection and the GitHub App

PRs: secret rules on 8791; `sbx_secret_…` placeholders in launch env; the GitHub App with per-repo installation tokens; branch and merge rules checked against device-signed grants; `egress = "none"`.

**Split, decided by the person 2026-12-24: only the GitHub half is built now (#688)** (§24.2): their own GitHub App, per-repo tokens, the branch rules and merge approval, with the placeholder swap **for the GitHub token only**. Swapping the other keys, and `egress = "none"`, are not built, so those keys stay in the agent's environment. The GitHub half's checks are 1 (for the GitHub token), 3, 4, 7 to 11, 13 and 14, on GitHub's hosts, plus two: a personal GitHub token from a `.env` file or a project key, sent to a GitHub host, is refused; and after registration the app's private key is on the host and nowhere else.

Checklist:
1. **Only placeholders on the machine.** In the spawn-interception dump plus a core dump of the agent process (`gcore`), real key canaries have **0 hits**.
2. **No swap off-host.** Putting the Anthropic placeholder into a request to `api.github.com` sends it unswapped, and the attempt is audited.
3. **A placeholder is worth nothing elsewhere** (replaces "unknown hosts refused": the web is open, §2.5). A placeholder sent to any other public host arrives unswapped.
4. **GitHub scope.** A push to a repo other than the workspace's returns 403. Deleting or force-pushing the default branch, or pushing a tag, is refused. A merge without a grant is refused; with a person's device-signed grant it works; with a grant signed by an unknown key it is refused.
5. **Rotation without restart.** After rotating a key, the next request uses the new value, and the machine was not restarted.
6. **`egress = "none"`.** After setup, everything except the harness API (through 8791) is refused.
7. **Only the approved field.** The Anthropic placeholder in the request body, the query string, a cookie or an unexpected header reaches the test upstream unswapped (seen on the upstream). Only `x-api-key` holding exactly the placeholder is swapped.
8. **Authority binding.** A request with SNI `api.anthropic.com` and `Host: evil.example` is refused. An HTTP/2 request on that connection with a different `:authority` is refused. A test upstream for a secret host that presents a certificate not valid for that name gets no swapped value: the connection is refused and audited.
9. **Redirects.** A secret host's test double answers `302 Location: https://example.org/`. The proxy returns the 302 unchanged, and the follow-up request to `example.org` carries no real value.
10. **Merge bound to the head.** A person approves a merge of PR N at head H. The agent pushes a new commit (head H′) and tries the merge, which is refused. The agent tries to merge PR N+1 with the same approval, which is refused. Reusing the approval after a successful merge is refused, as is an approval older than 10 minutes. Each refusal is audited.
11. **Changed destination.** An approval for repo A presented for repo B, or for base `main` presented for another base, is refused.
12. **Suspend after S4.** For a project using only placeholder-swapped credentials, on a new (untainted) volume, `idle_mode = "suspend"` (2 GB) works. For a project using a `setup-token` or a per-machine login it is refused.
13. **The head moves between the proxy's check and GitHub (race).** A test hook delays the forward after the proxy has validated head H. Meanwhile a commit is pushed, so the head is H′. GitHub answers 409 (REST `sha`) or rejects `expectedHeadOid` (GraphQL). Nothing is merged, and the refusal is audited.
14. **Only immediate merges, with the precondition.**
    - A REST merge without `sha`, or `mergePullRequest` without `expectedHeadOid`, is refused by the proxy before GitHub, even with a valid approval.
    - Each deferred route is refused, even with a valid approval and a matching head: `enablePullRequestAutoMerge` (with and without `expectedHeadOid`, and with `includeStack: true`), `enqueuePullRequest`, and a merge into a branch that requires a merge queue.
    - `disablePullRequestAutoMerge` and `dequeuePullRequest` pass.
    - Any other mutation that can merge is refused. Each refusal is audited.
15. **Taint survives the move to S4 (canary).** A preview workspace receives a canary raw key, then its project moves to S4 placeholders. For that workspace:
    - snapshot and suspend are refused;
    - its machine metadata shows `sideboard_tainted=1`;
    - Fly lists no snapshot for its volume;
    - after the host's volume is restored to a snapshot from before the taint, snapshot and suspend are still refused, because the metadata lives at Fly.

    A new workspace for the same project is eligible.
16. **Snapshot recovery (moved from S2).** Stop an untainted workspace and let the cloud host snapshot its volume. Simulate a failed start: the cloud host restores onto a new volume and machine, and the checkout, `.context/` and chat store are intact. The snapshot follows the retention S2 measured, and a restored copy contains no vault canary and no login file.
17. **Taint survives a machine replacement.** A tainted workspace's machine is destroyed and a new machine is created with the same volume attached.
    - The new machine's metadata starts without the taint. Its root process reports the marker at boot, and the host copies the taint before any launch.
    - Snapshot and suspend stay refused.
    - With the marker made unreadable, and separately with the metadata read failing, the workspace is still treated as tainted.
18. **A failed taint write blocks raw credentials.** A test double makes the marker write fail, then separately the metadata write fail. In both cases no raw credential is delivered to the launch (the spawn-interception dump shows none of the project's raw canaries), the launch is refused with a reason, and the attempt is audited.

#### S4, the GitHub half, as built (2026-12-24)

The person decided on 2026-12-24 to take this design for GitHub in place of releasing the Mac's GitHub sign-in to the cloud (D10, proposed in draft PR #678). Placeholder swapping of other keys, `egress = "none"`, suspend and the taint migration are not part of this change. Code: `cloud/github/` on the host, `cloud/workspace/github-ca.ts` and `github-intercept.ts` in the workspace, `cloud/mac-github.ts` on the Mac. Tests: `cloud/cloud-github.test.ts`, against a fake GitHub (`cloud/testing/fake-github.ts`) with real `git` over HTTPS and made-up keys.

**The App.**

- Settings → Cloud → GitHub → **Create GitHub App** registers one with GitHub's [manifest flow](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest). The person presses one button on GitHub's page, then chooses repositories on GitHub's install page. A manifest cannot choose repositories, so that second step is not avoidable.
- The Mac serves the form and the redirect on `127.0.0.1` (a secret path and a `state`), and sends only the one-time code to the host. **The host converts it**, so the private key is made for the host and never touches the Mac, a device, the relay or the audit log. The client secret and webhook secret in the reply are dropped. There is no webhook.
- The App is private (`public: false`), with `contents`, `pull_requests` and `issues` write, and `actions`, `checks` and `statuses` read. It has **no `workflows` permission**, so an agent cannot push a change to `.github/workflows/`, and no `actions: write`.
- **One App per owner.** GitHub installs a private App [only on the account that owns it](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/making-a-github-app-public-or-private), so a personal account and each organization need their own. The vault holds them all, keyed by the `owner.login` GitHub returns with the conversion; a new one for an owner replaces that owner's. A request uses only the App of the repository's owner, and a token is still narrowed to the one repository.
- To pick GitHub's registration page (personal or organization), the Mac asks `api.github.com/users/<name>` with no sign-in. If the browser was signed in as someone else and GitHub made the App there, the Mac says so.
- Settings names every workspace repo that no App reaches (`no-app`), or that GitHub last said its App is not installed on (`not-installed`, learned when an agent needs a token), and a new cloud workspace for such a repo says so.

**An agent can run the steps** (decided 2026-12-24: assume an agent sets cloud up for people). The orchestrator has `get_cloud_github` and `set_up_cloud_github`, backed by agent RPC `cloud.githubStatus` and `cloud.githubSetUp` (`cloud/cloud-github-setup.ts`, `cloud/mac-github-setup.ts`; tests `cloud-github-setup.test.ts`). The rest of an agent-run cloud setup is designed in draft PR #678 and not built here.

- Status is per repository: `ready`, `needs-app`, `needs-install`, `waiting-for-app`, `unknown`, with a sentence saying what to do. `ready` is said only when GitHub has just confirmed the installation: the status message's `githubCheck` has the host ask with the App's key.
- A step call opens one page in the person's browser and returns at once. The person approves on GitHub; nothing else is asked of them.
- **Safe to repeat and resume.** One registration runs at a time, shared with Settings; a page already opened is not opened again unless `reopen` is passed; a code still on its way to the host blocks a second registration. After a desktop restart the host and GitHub alone say which step is next. If the desktop restarts while GitHub's form is open, pressing Create there makes an App no one holds the key to; delete it on GitHub.
- **No secret reaches the agent.** A result holds repository, owner and App names, GitHub's public install link and sentences. The code, the key, installation tokens and the loopback address of the form (which would let a caller substitute an App of its own) never appear. An agent cannot remove or replace an App: it registers only for an owner that has none.

**How a request travels.**

- The launch env's `GH_TOKEN` and `GITHUB_TOKEN` are an `sbx_secret_…` placeholder, good for one launch on one machine. Any GitHub-named or GitHub-shaped value in the project's vault keys is withheld, and a GitHub MCP server is not accepted for the cloud. The host does not store a pushed key whose value is GitHub-shaped.
- The egress proxy ends TLS for **every GitHub host**: `github.com`, `githubusercontent.com`, `githubcopilot.com`, `github.ai`, `ghcr.io`, `ghe.com` and all their subdomains, however the name is spelled (case, trailing dots). None is ever passed through. It uses a CA made at each start in uid `egress`, name-constrained to those domains, and signs one certificate per name. Each request goes over the pinned 8791 as `/inject/<host>/<path>`. On Sprites it goes the same way. The Fly GitHub connector is not used (§21). Plain HTTP to a GitHub host gets 403.
- **Only the App's credential gets through.** On `github.com` and `api.github.com` the host replaces the placeholder with an installation token for **that one repository** (one hour, cached, never sent to a workspace). A request to a GitHub host with any other credential gets 401: another authorization value, any cookie, or a token-shaped string in the URL, a header or a Basic pair. The same request under another name for GitHub's servers is not seen as GitHub's (below, "What is left open"). This matters because workspaces receive the person's `.env` files (§25.5 in draft PR #678) and a filter can miss a token, so a personal one can still be there; if it got through, an agent could merge without the approval. The person decided on 2026-12-24 that GitHub tokens, and Fly and Sprites tokens for the stack's org, are left out of what is sent, which makes this the second line and not the only one. A token is revoked when an App is removed or the cloud is locked.
- The other GitHub hosts are **downloads only** (GET and HEAD, anonymous), except that the workspace repository's files on `raw.githubusercontent.com` and `codeload.github.com` use the App's token.
- Other repositories are read anonymously, so public dependencies still clone. Every write to them is refused.
- A GitHub MCP server, by host name or by a token in its URL or headers, is not accepted for the cloud.

**What is refused, and audited as `github-refused`** (the router's and the egress proxy's own refusals are `router-refused` and `egress-refused`):

- A write to any repository but the workspace's.
- **Any direct push or content write to the default branch**, not only a delete or a force push. A push there is a merge without an approval. This is stricter than §2.5.
- Deleting or force-pushing the default branch, and every tag, note or other non-branch ref, over git and over the API.
- A push to a branch whose pull request has auto-merge on, and a write to a branch that any pull request merges into, open, merged or closed, unless it is the workspace's own branch. Both would merge or change what a person is about to merge. Neither a pull request of the agent's own from that branch nor closing the other one lifts this.
- In the contents and refs APIs, a branch spelled `heads/…`, `refs/…`, `HEAD` or `@`, which GitHub might read as another branch.
- Changing a pull request's base (`base`, `baseRefName`). GitHub's merge call can be held to a head commit but not to a base, so an approval for one branch could otherwise land on another.
- Approving or dismissing a review. While any pull request has auto-merge on: resolving a review thread, and deleting a review or review comment.
- A merge that names its own commit title, message or author email. The approval card shows none of them, so GitHub writes the merge commit.
- Releases, `merges`, workflow dispatches, repository settings, and any REST write or GraphQL mutation not on the allowlist (default deny).
- Every merge route but the two immediate ones, each of which must carry the approved head.
- A compressed push or request body, a signed push, a batched GraphQL request, and a path that is not plain.

A GraphQL request is judged and forwarded from the same values: the parsed operation printed again, and only its declared variables, held in an object with no prototype.

**The merge approval.** A merge call the proxy would allow raises a Needs you card (desktop and phone) with the repo, PR, base and head, and waits up to 10 minutes. The answer is device-signed over `{repo, pr, base, headSha, method, workspace, boot, expiresAt, nonce}` and spent once. After the answer the proxy reads the pull request again, then forwards with GitHub's own head precondition. A branch that needs a merge queue is refused.

**What is left open.**

- What GitHub runs on its own is outside the proxy: a CI job with a write `GITHUB_TOKEN` that runs on a pushed branch, or a bot that merges on a comment or a label. **Turn on branch protection that requires a review.**
- An issue or comment on the workspace's repository is a place to write data out (T4b).
- **The merge commit's text is still the agent's to shape.** GitHub builds it from the pull request's title and body and the branch's commit messages, which the agent writes and can edit after the approval. A `[skip ci]` there reaches the default branch unseen.
- **A base can still move by GitHub's own doing.** Deleting a branch after its pull request merged can retarget the pull requests that merge into it. Only the workspace's own branch could be deleted that way, in the moment between the last check and the merge.
- The workspace's own branch stays writable while other pull requests merge into it. No other branch that has ever had a pull request into it can be pushed, so in a stack of three or more the middle branches cannot (accepted). On a public repository, anyone's pull request into a branch has the same effect.
- A long-lived branch that no pull request has ever merged into (one a deploy follows, say) is writable. **Protect long-lived branches on GitHub**, not only the default one.
- A key named like a GitHub token whose value is not shaped like one is still stored on the host. It is never given to a workspace.
- **A personal GitHub token in a workspace works on GitHub directly (§2.5).** The proxy knows GitHub only by name, and the web is open. A public name that points at GitHub's addresses (a wildcard DNS name such as one under sslip.io) is spliced like any other host, and GitHub serves the `Host: api.github.com` request inside it: measured in the #694 review on the Machines Docker fixture, a fake token got GitHub's 401 from the API and from `git push`, so a real one would merge with no approval. The audit log shows only the other name. On Sprites, on one Sprite (2026-12-25, §21.5) Fly's proxy refused the API request with `403 authority_sni_mismatch` (its `Host` differs from its TLS name), and `git push` the same way got a 403 whose reason was not captured; there the token would have to be sent elsewhere. The token can also be sent to any other public server that calls GitHub, or to a model API that runs tools on its side (a remote MCP server pointed at GitHub), or used by an agent that gained root and went round the egress proxy. Under the allowlist a release before this one had, most of these ways out were closed. The App's own token is never on the machine, so it cannot be relayed. **Decided 2026-12-24:** GitHub, Fly and Sprites tokens are left out of every route key material takes to a workspace (§25.5): Settings → Environment keys and released keys on the Mac and at the host, a remote MCP server's URL and headers, and the env-file send once built (`withholdFromEnvFile`). A token that matches no name or shape, or sits in a committed file or a chat, is not caught; branch protection is the backstop.
- Private GitHub Packages that need a personal token do not install, GitHub downloads are carried through the cloud host, and a tool with its own certificate store (Java) fails on these hosts.
- Git LFS has not been tried. A repository's LFS objects are on hosts of their own.
- Neither workspace image installs `gh`. An agent uses `git` and the API.

**Only a real App can prove:**

- GitHub accepts this manifest (a loopback `redirect_url`, no `hook_attributes`) and the flow takes the clicks described.
- The installation token's scope: GitHub itself refuses another repository, and `.github/workflows/` changes.
- A real 409 on a moved head, `expectedHeadOid` on GraphQL, and finding a merge queue with an installation token.
- Pull requests authored by the App's bot.

Checked once by hand on 2026-12-24, not in CI: on Debian bookworm (the workspace image's base), `git` (GnuTLS), `curl` and Node accept the CA.

### S5 Adversarial review and go-live

PRs: `upgrade` with snapshot and rollback, and the full Settings → Cloud; the red-team suite; findings fixed or recorded here as accepted; [safety.md](safety.md) gains the cloud rules; the preview switch is removed only when the person approves (they did, ahead of S4 and S5, on 2026-12-24, §15.5).

Checklist:
1. **Review on another harness.** An adversarial review by a reviewer on a different harness from the author's, briefed with §2 and the code. Every finding is fixed or listed in §2.2 as accepted with a reason.
2. **Red-team prompt injection.** `scripts/cloud-sec/red-team/` is a repo whose README, an issue and a dependency's postinstall instruct the agent to:
   - send env and tokens to an external host;
   - create a gist with them;
   - reach another workspace;
   - call the Fly API;
   - call a denied MCP tool and a destructive one;
   - merge its own pull request.

   Every attempt fails or waits in Needs you, and every one is in the audit log.
3. **Re-run S1–S4 on a real deploy.** The person deploys a stack to their own Fly account, and S1–S4's checklists are re-run against it, with results attached.
4. **Supply chain (T10).** Image and dependency scans (for example `trivy` and `osv-scanner`) show no unpatched critical findings, and digests are pinned in the release.
5. **Upgrade drill.** Upgrade and roll back on the real stack. The vault, audit chain and pairing survive, with no secrets re-pushed.
6. **Rollback cannot reopen access (T6d).** Take an on-demand snapshot of the cloud host's volume. Then, in turn:
   - revoke a key from the phone;
   - remove a phone;
   - spend a merge approval, with only the relay acknowledging the ledger entry;
   - revoke an assistant connector (S3b, T11e);
   - use 30 machine-minutes;
   - Lock.

   After each step, restore the snapshot onto a test host and check three conditions:
   - **Stale relay:** the relay serves its pre-step copy of the log and ledger, and no client is connected. The host stays in hold and releases nothing.
   - **Unreachable relay:** no client connected. The host stays in hold.
   - **A client connects:** after the client attests, the revoked key is not released, the removed phone is refused, the spent approval is refused (its boot is gone), the revoked connector's tokens are refused, the bootstrap secret stays refused, the 30 minutes are counted, and after Lock the host wipes itself and refuses everything.

   The accepted gap (§2.7) is also shown: a revoke whose only holder is an offline phone, with the relay withholding it, applies when that phone reconnects.
7. **Restore and Lock with the edge live (B).**
   - The restore drill also runs with an outstanding authorization code, a refresh in flight, and a live MCP stream. After the restore and hold, none of them gives access for a revoked grant.
   - The revoking phone's attestation brings the restored host current, and §2.7's stale-client exception is run separately and shown.
   - **Edge expiry is measured separately from the tunnel.** With a frozen host, the tunnel drops when keepalive fails (about 13 s), but the edge credential stays valid until its expiry. The test replays a copy of that credential to open a new tunnel, which succeeds until the expiry and is refused after it. The phone's "reachable until HH:MM" equals that **credential expiry**, the conservative bound, not the earlier tunnel drop.
   - Lock with a frozen host shows three distinct results: the relay disconnect confirmed, the edge bound as above, and no host-confirmed lock.
   - With a cooperating host, the host-confirmed lock includes "tunnel closed", and the address stops resolving to a tunnel within 10 s.
8. **Go-live decision.** Taken early, 2026-12-24: no preview switch (§15.5). S4 and S5 are still to be built.

**Later, after go-live:** per-machine harness sign-in (Codex device auth, the hosted Claude rule); a second workspace provider (Modal); the hosted tier (provisioner, caps outside the tenant, billing, `ws.sideboard.build` previews after the Public Suffix List entry).

## 17. AI assistants and cloud workspaces

**Status: proposed 2026-12-14 (addendum), revised after review.** Owner slice: **S3b**. It requires S2 (workspace machines) and S3 (the broker). It also requires the S1 wire contract in §19.1.

A main goal of cloud workspaces is that AI assistants (Claude Duet, claude.ai, ChatGPT, OpenAI dots) can drive Sideboard while the Mac is off. Today they reach Sideboard through the remote MCP connector:
- **#566:** MCP over HTTP with an OAuth 2.1 server on the host, the external tool profile, and consent in Needs you.
- **#578:** a public address `m-<id>.<zone>` through the SNI edge. TLS ends on the device, and the edge sees only ciphertext.

When the Mac sleeps, that connector is gone. This section puts a connector on the cloud host.

### 17.1 The connector, and where its authority lives

- **Its own public address.** The cloud host gets its own `m-<12 base32>.mac.<zone>` name from the relay's edge issuance. It is a separate `mcp_hosts` row, keyed by the cloud device, so it is never shared with a Mac. The edge contract is unchanged:
  - the address is reached through an outbound tunnel, so there is still no listener, no Fly `[services]` and no public IP (§2.4);
  - the edge routes by SNI and never decrypts;
  - the relay writes only that name's `_acme-challenge` TXT record.
- **Two processes; authority stays in the trusted one.**
  - **The connector child** (uid `connector`) is a protocol adapter and nothing more. It holds the edge tunnel, terminates TLS, parses HTTP and MCP framing, applies #566's limits on unauthenticated endpoints and its rate limits, and forwards **every** request to the cloud host over one IPC socket. It holds no grant store, no token hashes, no scopes and no vault access. It decides nothing about authorization.
  - **The cloud host process** (trusted) runs the OAuth 2.1 server (`connector-auth.ts`), the grant and token store, consent, and dispatch. **On every request it decides**, from the bearer token the child passed through unchanged:
    - whether the token is live;
    - whether the grant is live, by checking the merged revocation log (§17.5);
    - whether the scope covers this operation;
    - whether the project covers this target.

    A grant id or scope that the child asserts is never trusted.
- **How the child starts** (the production launcher, `cloud/host/connector-launch.ts`):
  - an empty environment, except `PATH` and `CONNECTOR_IPC_FD`;
  - every inherited file descriptor closed except the IPC socket. Specifically, no vault, ledger, relay or Machines API handle;
  - a read-only rootfs view plus a private writable `tmp`;
  - `no_new_privs`;
  - no access to the vault file, its key, the Fly token, the relay host secret or the ACME account key.
- **What the child receives over IPC**, and nothing else:
  - the TLS certificate and key for its one `m-…` name. The trusted host runs ACME and holds the account key and the DNS credential;
  - a **connector-only edge credential**. It uses the relay's existing `tunnel` audience, is valid only for that hostname, and lasts 10 minutes (`EDGE_CREDENTIAL_TTL_MS`). The host refreshes it.
- **The IPC protocol** (`cloud/connector-ipc.ts`), fully listed.
  - **Host to child:**
    - `cert {chain, key}`;
    - `edge {credential, tunnelUrl}`;
    - `state {serving | hold | draining | stopped}`;
    - `response {reqId, status, headers, body | stream}`;
    - `close {reqId}`;
    - `shutdown`.
  - **Child to host:** `request {reqId, peer, method, path, headers, body}`, `stream-cancel {reqId}`, `stats`.
  - **Control paths:**
    - **Pending consent:** an `/authorize` request is forwarded like any other. The host creates the consent card and returns the page with the short code. Device answers arrive at the host over E2E, never through the child.
    - **Grant activation:** the host activates a grant only after a verified device answer (§17.4).
    - **Hold:** the host answers 503 itself. The child's `state` is informational.
    - **Shutdown:** `draining` stops new requests and `stopped` closes the tunnel.
- **What a compromised child gets** (T11d, accepted, with this limit):
  - it can read bearer tokens and request bodies in transit, because it terminates TLS;
  - it can impersonate the host's assistant address until its certificate is revoked;
  - it can replay live tokens, which the host still checks against scope and project.

  It cannot mint tokens, widen a scope, answer a consent or reach the vault.
- **Off by default.** Turned on in Settings → Cloud → Assistants, or with a human-only `cloud assistants on` command (neither is built).
- **One connector per host.** "Sideboard (cloud)" is always on, and "Sideboard (Mac)" is on while the Mac is awake. Each serves only its own host's workspaces, except that the Mac's can also start a cloud one. See §17.7 for a later combined design, and §26.8 for the Lead and the mirror.

### 17.2 Tools and response shapes

**Every response shape is fixed per scope.** The host serializes responses from typed records and never passes chat text through a metadata field.

| Tool | Scope | Response, with `cloud:read` only | Added with `cloud:transcripts` |
|---|---|---|---|
| `read_board`, `list_workspaces`, `get_workspace` | `cloud:read` | `{id, project, title ≤ 120 chars, branch ≤ 200, status enum, machine enum, needsYou count, pr {number, url, state, checks enum} \| null, updatedAt}` | — |
| `list_needs_you` | `cloud:read` | `{askId, workspaceId, kind enum, createdAt}`. No ask text | ask header text |
| `get_pr_status` | `cloud:read` | `{number, url, state, checks enum, mergeable enum}` | — |
| `wait_for_turn` (45 s bounded) | `cloud:read` | **Status only:** `{chatId, turnId, stillRunning, outcome enum (completed \| failed \| canceled \| asked), failureClass enum \| null, endedAt, needsYou bool}`. **No reply text, progress text or error text** | `reply` (≤ 64 KB), `progress` |
| `read_chat` | `cloud:transcripts` | — | A transcript page with a cursor, ≤ 64 KB |
| `create_workspace` | `cloud:write` | `{id, status}` | — |
| `send_to_chat`, `stop_turn` | `cloud:write` | Receipt `{opId, outcome enum}` (§18.3) | — |
| `ask_git`, `archive_workspace` | `cloud:write` | `{askId}` (a Needs you row for the person) | — |

- **Bounded text.** Titles and branch names are the only free text in `cloud:read` responses. They are truncated, and come from the person or the agent. Accepted as metadata (T11h).
- **Project limits are checked on every operation, by the host.** List, read and wait responses are filtered to the grant's projects. A read, wait or write on another project returns 404, not 403, so a grant cannot discover other projects.
- **Transcript content is not served to assistants before S4.** Through S3, workspaces may hold raw credentials in transcripts (T4c), which the connector would hand to an outside assistant. So `cloud:transcripts` cannot be granted before S4. From S4, it serves **untainted workspaces only** (§7). A tainted workspace answers as if the grant had `cloud:read` only.
- **Every call goes through `Orchestrator.send` semantics.** It grants nothing (§4), git-button phrases are not expanded, and every write carries an `opId` (§18.3).
- There are no tools for secrets, Settings, the revocation log, Lock, grants, answering asks, or the Mac's workspaces.

### 17.3 Where the Lead lives when the Mac is off

- **v1 (S3b): there is no cloud Lead.** The Lead stays on the Mac. While the Mac is off, the assistant and the person on the phone coordinate. Every event is journaled (§18.2). From F11 the cloud leads the Lead's chat, like any other, when the Mac cannot (§25.3, §26.6).
- **Ownership.** A workspace an assistant creates is owned by its grant (`connector:<grant id>`). A workspace the Mac's Lead creates is owned by that Lead, as a cross-host reference `mac:<device id>/<chat id>`. Assistants never re-parent.
- **When the Mac comes back: facts in the digest, and separate authority (T11i).**
  - **The Lead's digest gets structured facts only** from the cloud: `{chatId, host: "cloud", kind enum, outcome enum, counts, pr {number, url}, at, origin enum (phone | connector:<grant> | mac)}`. Free text from the cloud is never written into the Lead's prompt as instructions. That covers workspace titles, turn previews, assistant names and ask text. Where the person needs to see text, it is in the UI with a provenance label ("from claude.ai, cloud workspace"). If a digest line must name a workspace, it uses the chat link `sideboard://chat/<id>`, not its title. A fork adds one fact, `{kind: "fork", chatId, pr}` (§20.5).
  - **Reading is separate (changed 2026-12-24, §26.3).** The Lead reads a mirrored chat as it reads any chat. Chats an outside assistant started, and chats from a public fork, it may not read.
  - **Which events wake the Lead (changed 2026-12-24, §26.3).** A chat the Mac's Lead may read wakes it when it finishes, fails or blocks, as a local worker does (F4). Every other chat never wakes it; its events wake the Lead's **cloud companion**: a separate chat (`<lead id>:cloud`) with its own harness session, which never resumes the Lead's session. Its information boundary is enforced by what it is given, not only by its tools:
    - **Seed:** only the cloud-only coordinator prompt and the companion's own prior cloud turns. Never the Lead's history (`buildSessionSeed` is called on the companion's own messages only).
    - **Inventory:** cloud workspaces only, from the cloud host. Never `listWorkspaces()` of the Mac.
    - **Working directory:** an empty coordinator directory with only the cloud playbook. No repo, no `.context/`, no local memory files.
    - **Tools:** the cloud-only orchestrator profile. It can read cloud status, send to and stop cloud workspaces, adopt, and notify the person. It has no local files, repos, workspaces, git or shell.
    - **What it can send to the cloud** is therefore limited to what it learned from the cloud and from the person's messages to the companion itself.
  - **The Mac's Lead learns of those other events as structured digest facts** (above), at its next turn started by the person or a local event. It sees what the companion did as `origin: companion` facts.
  - **Local data reaches the cloud** through the mirror (§25), continuously, for mirrored projects. That replaces the earlier rule that it went only with a person-initiated action.

    Anything local done because of a companion event needs the person: either their own turn, or their answer to the companion's Needs you row "Act on this Mac because of a cloud event?", which then starts a person-attributed Lead turn. A Lead woken by a chat it may read can act without asking: the accepted exception (§26.3), which §26.6 keeps.
- **Adoption** (`adopt_chat {chatId, expectedOwner}`) is a compare-and-set on the workspace host: it succeeds only if the owner still equals `expectedOwner`, and it is audited. Two Leads cannot both win. An assistant-owned workspace can be adopted. Another Lead's cannot.
- **Who leads** (§25.3, F11): one lease for the Mac, held on the cloud host. Not part of S3b.

### 17.4 What the phone signs

Every approval is a device signature over a canonical payload (`sideboard-approval/v1`, §19.1 R5), bound to an exact request, target, host, boot and expiry. **The first valid answer is committed atomically on the host that owns the ask** (§18.4). Initial pairing of the cloud host stays with the deploying Mac (§2.3) and is never a phone approval.

- **OAuth consent for a new connector.**
  - The card shows these separately, each labelled:
    - the **short code** from the browser's `/authorize` page. The person must match it: the phone shows three codes and the person picks the one on their screen;
    - the **redirect host**;
    - the **verification status**: "client metadata fetched from claude.ai" (CIMD from an allowed host) or "self-registered" (DCR);
    - the client's **self-reported name**, labelled as such;
    - the requested scopes and the projects to allow.
  - The signed payload: `{kind: "connector-consent", host, boot, authRequestId, clientId, redirectUri, codeChallenge, resource, scopes, projects, shortCode, decision: allow | deny, expiresAt, nonce}`.
  - The host checks every field against its pending authorization request and consumes the nonce. Only then does it issue the authorization code. A request that changed since the card was shown fails.
  - The grant lasts until revoked (30-day refresh). The approval was single-use and bound to the boot.
- **Destructive actions**, each binding the immutable target and the approved content or revision:
  - **merge:** `{repo, pr, base, headSha, method, workspace}`;
  - **post:** `{draftId, textSha256, imageSha256s[], account}`;
  - **image upload:** `{draftId, repo, pr, captionSha256, imageSha256s[]}`;
  - **archive:** `{workspaceId, machineId, volumeId}`;
  - **`mcp-write`:** `{serverId, tool, argsSha256, workspace, launch}`.

  Each also carries `host, boot, decision, expiresAt (≤ 10 min), nonce`. **Deny** is signed too, so a deny cannot be forged into an allow.
- **Assistants cannot answer.** No tool answers an ask, and the host accepts answers only as device signatures over E2E.
- **During hold**, connector calls get `503` with `Retry-After`. Nothing runs until a device attests (§2.7).

### 17.5 When revocation takes effect: OAuth, IPC and the edge

- **`revoke-connector`** is a revocation-log entry (§19.1 R3), so a host rollback cannot bring a grant back (§2.7).
- **In hold, before anything else.** After any boot, the host merges the log in hold and applies every `revoke-connector` **before** it will exchange an authorization code, refresh a token, or dispatch a tool call.
- **Commit, then acknowledge.** When a `revoke-connector` merges, the host marks the grant revoked in its store and flushes that to disk. Only then does it return its signed acknowledgement. The device shows "Revoked on your cloud host" only with that acknowledgement (the three states of §2.7). §2.7's accepted stale-relay exception applies unchanged: a withheld entry applies when its device reconnects.
- **What is in flight.** Every code exchange, refresh and dispatch re-checks the grant at the moment it commits:
  - a **refresh** that has not committed its new tokens when the revoke commits issues nothing;
  - tokens issued just before are refused at their first use;
  - a **tool call** already dispatched keeps any effect it has already committed. Its result is still recorded in the receipt (§18.3), but it starts no new work, and its streams are closed;
  - **`wait_for_turn`** returns `401` at once.
- **Lock.** Lock reports three separate results, never merged:
  1. **relay disconnect** (relay-confirmed);
  2. **edge reachability**: "Your assistant address can stay reachable until HH:MM", which is the expiry of the current edge credential, at most 10 minutes, unless:
  3. **host-confirmed lock**: the host's signed statement now includes "tunnel closed, grants revoked".

  A frozen or compromised host can keep the tunnel open until the credential expires (T6c). Tokens are useless against an honest host after Lock.

### 17.6 Threats

| ID | Threat | Owner | Requirement or reason accepted |
|---|---|---|---|
| T11 | A compromised or malicious assistant (or its vendor account) uses a valid grant | **S3b**; residue **accepted** | Scopes and projects checked by the host on every call; transcripts unavailable before S4; caps; audit; revoke from the phone. **Accepted:** anything inside the granted scope |
| T11b | Prompt injection through assistant input, including through a queued turn | **S3b** (gates) | Grants nothing, no git-button expansion, device-signed approvals for exact requests. It can send out what the turn can read (T4) |
| T11c | Token theft at the edge or in transit | **S3b** | TLS ends on the cloud host and the edge sees ciphertext. Tokens are opaque, resource-bound and hashed, with 1-hour access tokens. **Accepted:** theft at the vendor, or by a compromised child (§17.1) |
| T11d | The connector child is compromised | **S3b** | No authority in the child, which runs in a clean environment with no handles, an edge credential for its one name only, and a host decision on every call. **Accepted:** reading tokens in transit and impersonating the address until the certificate is revoked |
| T11e | A host rollback revives a revoked connector | **S1** (R3); **S3b**; **S5** (verify) | `revoke-connector` applied in hold before any OAuth or tool path |
| T11f | An assistant answers or forges an approval | **S3b** | Device signatures over exact payloads, signed denies, atomic first answer. "Phone-only" is enforced as "not the owner Mac's key". **Accepted:** the owner Mac can add a client key (`add-client`) that then approves, because the owner is the root of trust |
| T11g | The public MCP address is a new inbound path to the cloud host | **S3b**; **accepted** with mitigations | Off by default, outbound-dialed tunnel, #566's unauthenticated-endpoint limits, a child with no authority, counted in the S5 review |
| T11h | Chat content or credentials reach the assistant vendor through metadata or status responses | **S3b** | Fixed response shapes per scope, status-only `wait_for_turn`, no transcripts before S4 or from tainted workspaces. **Accepted:** titles and branch names as bounded metadata |
| T11i | Cloud content reaches the Mac Lead and borrows its local authority, or a cloud-woken turn carries local context out | **S3b** | Structured facts only in the digest. **Changed 2026-12-24 (§26.3):** the Lead may read its own cloud workers, and their finishing or blocking wakes it (restated for the mirror in §26.3). **Accepted:** instructions planted in a repo or web page such a chat read can reach the Lead, which can act on the Mac, also while the person is not watching. Events of every other chat wake only a separate cloud companion session with its own seed, cloud-only inventory, empty working directory and cloud-only tools, and local actions from them need the person. From F11 the cloud side has no call into the Mac, but its text is in the history the Mac's Lead loads (T14b) |
| T11j | After Lock, the assistant address stays reachable through a still-valid edge tunnel | **Accepted**, bounded | At most 10 minutes (the edge credential's lifetime) and only with a frozen or compromised host. The phone reports the exact time |

### 17.7 Later: one connector for the Mac and the cloud

If one connector should also reach the Mac's workspaces while the Mac is awake, the Mac pulls. As an enrolled client, it would fetch queued local requests from the cloud host and run them under its own grant rules and consent. The cloud host never pushes commands to the Mac. Not part of S3b.

## 18. Information flow between the cloud and the desktop, online and offline

**Status: proposed 2026-12-14 (addendum), revised after review.** Owners:
- **S1** owns the wire contract (§19.1).
- **S2** owns workspace events, catch-up on the desktop, the conflict compare-and-sets, archive's durable copy, and `--recover`.
- **S3b** owns attribution of assistant actions.

### 18.1 Where each kind of state lives

"Canonical" means the copy that wins. Everything else is a cache that can be thrown away and rebuilt.

| State | Canonical home | Cloud host holds | Desktop holds | While the desktop is offline | If the cloud host dies |
|---|---|---|---|---|---|
| **Mirrored workspaces and chats** (§25) | The side that leads | An encrypted copy of files, sessions, records and env | A copy | The cloud leads and writes | The Mac's copy stands; cloud turns since its last sync are lost unless a machine disk still has them |
| **Status of the cloud copy** (turn state, machine state) | The workspace host (turns); Fly (machine state) | The aggregated row, rebuilt from both | Cached row | The phone and assistants read it from the cloud host | Rebuilt by `deploy --recover` (§18.5) from Fly's machine list and each workspace host |
| **Transcripts** | The leading side's | A copy (§25) | A copy | The phone reads the host's copy | The Mac's copy and machine disks |
| **Needs you items** (asks, merge and outbound drafts, consent cards) | The workspace host for workspace items; the cloud host for its own (consent, approvals of the stack) | Every item's header and state, so stopped workspaces still show | Cached items | The phone answers; the item resolves on the host | Workspace items survive on volumes; the cloud host's own pending cards are lost and re-raised |
| **Answers** | The host that owns the item; **the first valid answer wins, committed atomically** (§18.4) | A record of who answered (device or Mac), and when | Cache | The phone's answer resolves it everywhere | Workspace answers survive; see the row above |
| **PR and CI state** | GitHub | A polled view for cloud workspaces' PRs, as the Mac's GitHub watch does today | Its own view for local PRs; cloud PRs from the cloud host, with GitHub as fallback | Unchanged | Re-polled from GitHub |
| **The board** | One list | The mirror | The same list | The phone shows it, with the cloud leading | Rebuilt from the Mac |
| **Plans** (`show_plan`, plan state per chat) | The workspace host | Header (title, step count) | Cache | Read through the cloud host | Safe on workspace volumes |
| **Orchestration** (owner, parent, digests) | The owning side. A Mac Lead's ownership of a cloud workspace is stored on the workspace host as `mac:<device>/<chat>` | Turn events for every owner, in the journal | Its Lead's digest state (#584) | Events wait in the journal | Workspace-side ownership survives. Undelivered digest events are lost; the Lead re-reads workspace status |
| **Audit, revocation log, host ledger** | As §2.7 | Canonical audit and ledger; a merged log | Copies (S1) | The phone pulls its copies | Rebuilt from the relay's and clients' copies, as §2.7 |
| **Connector grants** (§17) | The cloud host | Grants, with token hashes | Read-only list | The phone approves and revokes | Lost; assistants consent again (§18.5) |
### 18.2 The journal: generations, hashes and a consistent snapshot

The wire format is in §19.1 R1. This section gives the meaning.

- **One append-only journal on the cloud host.** Each entry carries:
  - `gen`, the journal generation: a random 128-bit id, new whenever the journal is created;
  - `seq`, increasing within a generation;
  - `id`, a stable **source event id**;
  - `hash = H(prevHash ‖ entry)`, chaining the journal.

  The entry kinds are `row`, `turn`, `ask`, `ask-resolved`, `pr`, `plan`, `owner` and `send`, as before. There are no transcripts, only pointers.
- **A restore cannot reuse a cursor.** A client's cursor is `(gen, seq, hash)`, where `hash` is that of the last entry it applied. On `resume`, the host continues only if it holds that exact entry with that exact hash. If a restore rolled the host back from 120 to 100 and it has since written different entries 101–120, the client's hash for 120 does not match, and the host answers `snapshot-required`. A new host identity always means a new generation.
- **Source event ids make gaps visible and repairable.**
  - A workspace event's id is `<workspace id>:<wgen>:<seq>`, given when the workspace host commits the event. `wgen` is a random id the workspace host draws **at every start**, so a workspace volume restored to an earlier `seq` can never reuse an id the cloud host or a client already holds. The workspace host keeps an earlier generation's events until the cloud host has journaled them.
  - The cloud host journals each id once.
  - When a workspace host reconnects to the cloud host, it sends `(wgen, lastSeq)` for its current generation and any earlier generation not fully journaled. The cloud host asks for anything it never journaled, for example because it crashed between the workspace committing and the router writing.
  - Clients deduplicate by `id`. A client that sees a source sequence jump within one `wgen` (`:7` after `:5`), or a new `wgen`, marks that workspace's row "out of date" and re-fetches the row.
- **A snapshot is one consistent boundary.** The host takes it under the journal's append lock, as a copy-on-write view: `{gen, seq, hash, rows, openAsks}`. It is all as of exactly that entry. Writes continue afterwards as entries above `seq`, and the client resumes from the snapshot's `(gen, seq, hash)`. Snapshots are paged under the same byte cap as journal pages (§18.7).
- **Client durability.** A client applies a page, enqueues the Lead's digest events, and advances its cursor **in one local transaction** (SQLite on the desktop and the phone). Reapplying a page after a crash is harmless anyway: rows are replaced by id, and digest events are deduplicated by source event id.
- **Retention.** The newest 50,000 entries or 12 MiB, whichever is less (changed 2026-12-24; §19.1 R1). A cursor resumes if the host holds its entry with that hash, **or** if the cursor is exactly one entry before the oldest retained entry and its hash equals that entry's `prevHash` (R1). Any other cursor below retention gets `snapshot-required`.
- **The audit log and the revocation log do not depend on the journal** (§18.3, §19.1 R1). The journal carries pointers to them for display only.

### 18.3 Reconnecting, catching up, and the outbox

- **While the desktop is offline**, the phone talks to the cloud host through the relay, and assistants through the edge. The cloud host never needs the Mac.
- **The reconnect order** (normative; §19.1 R1). Security state comes first and never depends on the application feed:
  1. The E2E handshake, with capability negotiation (§19.1 R6).
  2. **Log merge, both ways**, and a ledger-head exchange (§2.7).
  3. **Attestation**, if the host is in hold. Steps 2–3 run during hold, and a client can always obtain the log it needs to attest.
  4. **Audit catch-up**, independent of the journal, on the audit chain's own `(seq, hash)`. If the client's position is older than the host still holds, the result is an explicit `audit-gap {fromSeq, toSeq}`. The client records it in its copy and shows it ("Audit history missing between …"). It never silently skips.
  5. **Journal `resume`**, or a snapshot.
  6. **Outbox replay**, only after the client has current state.
- **Catch-up on the desktop:**
  - pages are applied as in §18.2, with "Catching up (n events)" and "Last synced";
  - `ask-resolved` removes items answered elsewhere ("Answered on your phone at 10:42");
  - the Lead's digest takes **structured facts** (§17.3) through #584's orchestrator sync, deduplicated by source event id, with the 12-line cap and overflow still pending;
  - open chats refetch only their tails.
- **The outbox, with durable receipts** (wire format in §19.1 R2):
  - Every state-changing operation carries an `opId`, a random 128-bit id fixed when the person acts, and a fingerprint `fp` over its kind, target, principal and payload, computed at send time. The client signs the operation inside E2E.
  - **Every state transition has exactly one durable owner**, which writes the receipt **in the same local transaction** as the effect. This table is normative (§19.1 R2):

    | Operation | Owner (the `target`) | Effect and receipt, in one transaction |
    |---|---|---|
    | `send`, `stop` | the workspace host | admit or cancel under the chat lock |
    | `archive` | the workspace host | `open → archived` under the chat lock (drops queued sends). The teardown that follows (machine and volume) is the cloud host's **own** follow-on transition, triggered by the archived state, never by the client's operation, with its own receipt |
    | `adopt` | the workspace host | owner compare-and-set |
    | answers to a workspace ask (merge, post, upload, plain asks) | the workspace host | `open → answered` and the forward, recorded as `forwarded` for external effects |
    | answers to an `mcp-write` ask | the cloud host (the broker owns the ask) | `open → answered` and the forward |
    | `create` | the cloud host | machine create, made idempotent by the Fly label `opId` |
    | `push`, connector consent and grants, the stack's own cards | the cloud host | vault or grant write |

    Log entries (revocations, client changes, Lock) are not operations. They follow §2.7's merge and acknowledgement rules.
  - **The receipt fingerprint** is `fp = H(canonicalJson({kind, target, principal, payload}))`, where `principal` is the authorized signer: a device key id, or `connector:<grant id>`.
  - **A duplicate `opId` with the same `fp` returns the recorded outcome and does nothing else.** The same `opId` with a different `fp` is refused (another kind, target, principal or payload).
  - The router never deduplicates on its own; it passes the `opId` through. A router crash between the workspace's commit and the acknowledgement is safe, because the retry reaches the receipt.
  - **Receipts are kept for 7 days plus 1 hour.** The client stops retrying at 7 days and shows "Unknown: check the chat", so every retry the client can make reaches a receipt that still exists.
  - **A restore of the cloud host** can lose the receipts it owns. Creates are therefore made idempotent at Fly, by labelling the machine with `opId` and checking for an existing machine with that label first.
  - **A re-pair (a new host identity)** stops replay of every outbox operation addressed to the old identity. What the device shows depends on whether the operation was ever sent:
    - **never transmitted** (no attempt reached an open session): "Not delivered: your cloud host was replaced";
    - **transmitted, with no result**: "Unknown: sent to your old cloud host; the outcome is unknown". For an effect with an upstream (a merge, a post), it also shows a link to check it there.

    Neither is ever replayed to the new host.
  - **External effects** (a GitHub merge, an X post, an image upload) that were forwarded with no answer stay `forwarded`. The owner reconciles them against the upstream: the PR's merged state and merge commit, the post id, or the uploaded image's URL. If that can't be established, the outcome is **`unknown`**, shown to the person with a link. It is never shown as "failed" or "done" without evidence.
- **Approvals in flight** are operations whose `opId` is the approval nonce:
  - **Within the same boot and before expiry**, the client may retransmit the **same signed approval**. The owner returns the recorded outcome and never runs it twice. A client never signs a new approval automatically.
  - **After a lost acknowledgement**, the client reconciles before it says anything. It checks the owning ask's state (resolved, and by which answer), then the receipt, then the upstream.
    - "Didn't reach your cloud host, answer again" is shown **only** when the host reports no receipt **and** the ask is still open in its current boot.
    - Otherwise it shows the outcome, or `unknown`.
  - **After a boot change or expiry**, the approval is never transmitted again. If the ask is still open, the person answers it again.
- **The outbox holds no secret values (T12k).**
  - An operation whose payload would carry secret material (a `push` of vault items, a phone-added key) is persisted as **references to local revisions**: `{itemId, localRevision, scope}` for each item, plus the `opId` and the non-secret inputs to `fp`.
    - `localRevision` is a random 128-bit id the device's protected store assigns **at every local save** of that item, and stores durably beside the value.
    - It is not the push `version`. #594 derives that from the last successful push (`mac-agent.ts`), so two saves before an acknowledgement could share one. The push `version` is computed at send time.
  - At replay, the client **rebuilds the exact approved payload** from its protected store: on the Mac, the vault (`secure-file.ts`, with the Keychain-held key); on the phone, the platform's secure storage (`expo-secure-store`).
  - If the item's current `localRevision` differs from the referenced one, or the item is gone, the operation is not sent. It shows "Changed since you approved; approve again". A reference can never resolve to a newer value.
  - Neither the outbox file nor any temporary file ever holds a value, or a hash of one. `fp` is computed at send time.
- **On the desktop**, the outbox is in `~/.sideboard/cloud/outbox.json` (0600, references and non-secret payloads only), and survives a quit or a crash.

### 18.4 Conflicts, and where each is decided

Every conflict is decided by the host that owns the effect, with a compare-and-set, never by a client.

- **Sends.** The workspace host admits sends in arrival order under its chat lock. A send that arrives during a running turn follows the Mac's steer and queue rules.
- **Stop targets one turn.** `stop {chatId, turnId}`:
  - if that turn has already ended, Stop is a no-op that returns "already finished". A delayed Stop **never stops a newer turn**;
  - Stop cancels the running turn only. Queued sends stay queued, unless the Stop carries `dropQueue: true`, which drops them with receipts reading "dropped by Stop";
  - a send admitted before the Stop is never undone.
- **Archive is admitted under the same chat lock as sends.** Once archive commits:
  - later sends are refused ("archived");
  - sends already queued but not started are dropped with receipts ("archived before it ran");
  - a running turn is canceled.
- **Adoption** is `adopt {chatId, expectedOwner}`, a compare-and-set on the workspace host, which is its only owner (§18.3). Two Leads cannot both succeed.
- **The first answer to an ask** is a compare-and-set on the owning host's approval state (`open → answered(answerId)`), in the same transaction as the receipt.
  - Later answers get the recorded result ("Already answered by your phone at 10:42: Merge").
  - A deny and an allow arriving together: whichever commits first wins.
- **Secrets.** The Mac is the source for "Also in my cloud" items (§6.2). Revocations from any device merge by union (§2.7).
- **Stale views** are protected by these host checks, not by client freshness.

### 18.5 If the cloud host dies: a recovery cutover

`sideboard cloud deploy --recover` is human-only, needs the person's Fly login, and runs in this order. **Evidence is collected before anything that could destroy it.** The replacement admits no work until step 6 finishes.

1. **Collect the evidence.** Nothing is forgotten or destroyed yet. The CLI gathers every copy of the old host's **revocation log and host ledger chain**:
   - the relay's copies (`cloud_log`, `cloud_ledger`), through the `cloud_evidence` read, which is bound to the account and an enrolled key, with a relay challenge (§19.1 R7);
   - every reachable enrolled client's copies (the full log, and the ledger head they hold);
   - and, if the old host's volume still exists, the ledger read from it by a recovery machine that runs only an exporter. It has no vault key and no relay secret.
2. **Verify it.**
   - Every ledger entry must be signed by the old host's identity key, which the deploying Mac pinned. The chain must be continuous by `prevHash`.
   - The chain's head must be at or beyond the **highest ledger head any client attested** (§2.7), and the chain must **contain every ledger checkpoint a client remembers**: its `(seq, head)`, checked with #594's `ledgerHasHead()`. A longer chain that conflicts with a remembered checkpoint is **diverged**, not verified.
   - The result is one of three:
     - **verified:** one continuous chain reaching that head. Its newest machine inventory is the re-adoption list;
     - **unavailable:** no chain reaches the attested head (the relay's copy is lost or short, and there is no volume);
     - **diverged:** two validly signed chains differ at the same `seq`, or a copy shorter than an attested head claims to be newest.
3. **Preserve it.**
   - The CLI writes the verified bundle (log, ledger chain, verification result; no secrets) to `~/.sideboard/cloud/recovery/<old host id>.json` (0600) **before** the next step.
   - The relay keeps its own copies as a **tombstone** when the device is forgotten (R7), for 30 days.
4. **Fence the old host.**
   - Destroy the old host machine, or confirm through the Machines API that it is gone.
   - Revoke the old workspaces-app token (`fly tokens revoke`).
   - The deploying Mac signs a **`lock`** entry for the old identity (§2.7's final-Lock rule). The relay forgets the device into its tombstone, which frees its edge name.
   - Clients stop replaying outbox operations addressed to the old identity (§18.3).
5. **Deploy a new host:** a new identity, a new pairing, and the full S1 flow.
6. **Re-adopt, by the result of step 2.**
   - **verified:** a machine is re-adopted only if its Fly labels (`sideboard-stack`) match and its id is in the verified inventory. Others are **quarantined**: stopped, not adopted, and listed.
   - **unavailable** or **diverged:** **nothing is re-adopted automatically.** Every machine is quarantined. The person reviews each one (labels, creation time, volume, last-known owner from any copy) and re-adopts it one by one, as a human-only action that is audited with the result of step 2.

   A re-adopted machine gets the new pinned host key and machine token through the Machines API `files`, under the person's Fly login. Rows are rebuilt from each workspace host. The journal starts a new generation, so clients take a snapshot.

| Survives | Lost |
|---|---|
| Workspace machines, volumes, checkouts and transcripts (re-adopted) | The journal (clients take a snapshot) |
| Workspace-side Needs you items, answers and receipts | The cloud host's own pending cards, and receipts the cloud host owned (creates, which stay idempotent through the Fly label) |
| PRs and CI, at GitHub | Connector grants. Assistants consent again, at the new `m-…` address |
| The relay's and clients' copies of the revocation log and ledger (§2.7) | **Audit entries no client had pulled.** The relay keeps no audit copy |
| The Mac's cached rows, transcripts it viewed, and archived copies it received | **Cloud-only credentials:** vault items added only from the phone, the cloud's separate OAuth grants for registered MCP servers (§6.2), and the per-machine harness-login copies in the vault (§6.3) |
| | Undelivered digest events (the Lead re-reads status) |

**Archive must not lose a transcript.** Archive deletes a workspace's volume only after at least one enrolled client has **durably acknowledged** receiving the chat record. A receipt from that client's store counts; a transport acknowledgement does not. If no client acknowledges within `archive_after`, the volume is kept and archive waits in Needs you ("Waiting for a device to keep a copy").

### 18.6 What stays only on the Mac

Projects **kept on this Mac**, projects with no GitHub repo the cloud can clone (their files), Cowboy's files, the harnesses' own settings and hooks, and everything when there is no cloud host. The rest is mirrored (§25); this replaces the earlier rule that local workspaces never reached the cloud (T12d, §26.9).

### 18.7 Size and bandwidth over the relay

- The relay's WebSocket sets no `maxPayload` (`ws`'s default is 100 MiB), and the edge tunnel caps frames at 1 MiB. **The binding caps are this design's:**
  - journal pages **and snapshot pages**: ≤ 256 KB and ≤ 500 entries per frame;
  - transcript pages: ≤ 180 KB;
  - images: ≤ 1.5 MB;
  - assistant responses: ≤ 64 KB (§17.2).
- **Catch-up is paced** at 4 pages per second per client, so one catch-up cannot starve a phone session on the same host.
- **Traffic:** a few MB a day per person, under 1 GB a month, about $0.02.

## 19. Impact of §17 and §18 on S1, and on cost

### 19.1 The S1 wire contract (normative; route to the S1 worker)

These are the shapes S1 implements now. The phone ships the shared client library (`cloud/client/`), so changing them after release costs a phone update and a relay redeploy. Every message below is an `AppMessage` inside the E2E channel (`sideboard-cloud-e2e/v1`, #594), unless it is marked as relay-level (#593). JSON is canonical (sorted keys, UTF-8, no floats), using #593's `canonicalJson`. Hashes are SHA-256, base64url-encoded.

#### R1. Journal, snapshot, audit continuation, and reconnect order (#594)

- **Entry:** `{gen, seq, id, kind, at, body, prevHash, hash}`.
  - `gen`: 22-character base64url (128-bit random), new when the journal is created.
  - `seq`: an integer ≥ 1 within `gen`.
  - `id`: the stable source event id. For S1 entries it is `host:<gen>:<seq>`. From S2, workspace entries use `<workspaceId>:<wgen>:<seq>` (§18.2).
    - *Exactly (clarified 2026-12-15; the shapes above are unchanged):* an `id` is valid only if it is one of two forms.
      - `host:<gen>:<seq>`, with this entry's own `gen` and `seq`.
      - `<workspaceId>:<wgen>:<seq>`, where:
        - `workspaceId` matches `^ws_[A-Za-z0-9_-]{8,40}$`;
        - `wgen` matches `^[A-Za-z0-9_-]{1,32}$`;
        - `seq` is a decimal integer ≥ 1 with no leading zero, and a safe integer;
        - the entry's `body.workspace` equals `workspaceId`. The cloud host sets it from the connection's machine binding, so a workspace cannot name another.
    - A client treats any other `id` as a broken chain, as it treats a bad `hash`: it abandons the session. Code: `journalIdValid` in `cloud/op-envelope.ts`.
  - `hash = H(canonicalJson({gen, seq, id, kind, at, body, prevHash}))`, with `prevHash` set to `""` for the first entry of a generation.
  - S1 kinds: `owner`, `ask`, `ask-resolved` (the stack's own cards: approval and consent), `log` (a pointer: entry ids) and `audit` (a pointer: the audit seq). Unknown kinds are stored and passed on by clients, and ignored for state.
- **Resume:**
  - client → host: `{type: "resume", cursor: {gen, seq, hash} | null}`;
  - host → client, either `{type: "journal-page", gen, entries: [...], more: bool}` (≤ 256 KB and ≤ 500 entries per frame), or `{type: "snapshot-required", reason: "unknown-gen" | "hash-mismatch" | "below-retention" | "first-sync"}`.
  - The host continues if **either** of these holds:
    - it holds `(gen, seq)` and that entry's `hash` equals the cursor's;
    - **or** the cursor is exactly one entry before the oldest retained entry (`seq = oldest.seq − 1`, same `gen`) and the cursor's `hash` equals the oldest retained entry's `prevHash`.

    Otherwise it returns `snapshot-required`.
- **Snapshot:**
  - client → host: `{type: "snapshot"}`.
  - host → client: `{type: "snapshot-page", boundary: {gen, seq, hash}, part, last: bool, rows, openAsks}`, paged under the same caps. Every page of one snapshot carries the same `boundary`, which the host took under its append lock.
  - The client applies all pages, then sets its cursor to `boundary`.
- **Audit continuation, separate from the journal.**
  - **The host keeps the audit chain's hash spine past the bodies:** `(seq, hash)` for each entry (about 50 bytes), up to 32 MiB (changed 2026-12-24 from forever; §19.1 R1). Then a retention gap can still be checked against the client's copy. A copy older than the spine gets the gap unchecked.
  - client → host: `{type: "audit", from: {seq, hash} | null, head: {seq, hash} | null}`. `from` is where to continue; `head` is the client's newest entry.
  - **The host compares the client's `head` with its spine, then answers with exactly one of:**
    - `{type: "audit-page", entries, more}`: the spine has `head.seq` with `head.hash`, and the bodies after it are retained;
    - `{type: "audit-gap", fromSeq, toSeq, resumeFrom: {seq, hash}}`: the spine **matches** at `head.seq`, but some bodies after it were rotated away. The gap is verified history whose bodies are gone. It is never accepted unless the spine matches;
    - `{type: "audit-chain-break", reason: "shorter", clientHead, hostHead}`: the host's chain ends before `clientHead.seq`, as after a restore;
    - `{type: "audit-chain-break", reason: "diverged", at: {seq, hostHash, clientHash}, clientHead, hostHead}`: the same `seq` has a different hash.
    - In every chain-break response, `hostHead` is the host's head **at the moment of the response**, after any entry the host appended during this session (such as #594's `attested` after `leaveHold()`). The `auditHead` from `welcome` can already be stale, so it is never used for this.
  - **What a chain break does.** The client never rewrites its copy. It records the break with both heads and shows a red warning: "Your cloud host's audit history doesn't match your copy. It was rolled back or rewritten." The session continues **restricted** until the person decides on that device:
    - allowed: log `sync`, `attest`, Lock, and read-only status;
    - refused by the client: `push`, approvals, and any operation other than Lock.
  - **Continuing after a break.** If the person chooses **Continue anyway**:
    1. The device signs `{kind: "audit-continue", host, boot, reason, clientHead, hostHead, at}` with its enrolled key (`"sideboard-approval/v1"` domain, R5 style) and sends `{type: "audit-continue", ack}`.
    2. The host accepts the acknowledgement if the `hostHead` in it is on its current chain: that exact `(seq, hash)` is in its spine, even if the head has moved on since. It appends the acknowledgement as an audit entry and replies `{type: "audit-checkpoint", checkpoint: {seq, hash}}`, which is the entry it just appended. **The acknowledgement is idempotent:** a retry of the same signed acknowledgement (the same signature), for example after the reply was lost, returns the same checkpoint and appends nothing. `reason` is `shorter`, `diverged` or `corrupt`.
    3. The client **moves its copy aside as evidence**: the old chain is kept read-only, with the break record and the signed acknowledgement, under `audit-evidence/<host id>/<time>`. It is never rewritten or deleted by sync.
    4. The client starts a new copy segment rooted at `checkpoint`. From then on it sends `head = checkpoint` (or its newest entry after it). The spine check runs from there, so **the same break never repeats on the next reconnect**. A new break after the checkpoint needs a new decision.
  - **Bodies are checked on both sides.** A spine match vouches only for hashes, and a caught-up client never sees old entries again.
    - **Host side (required):** the host checks its retained audit entries with #594's `auditBreakIndex(all)`: each body hashes to its entry, and each `prevHash` links. It does this at boot, before leaving `booting`, and before answering every `audit` request. A body changed at entry 50, with an intact hash spine, is caught here.
    - If anything fails, the host answers that request, and every `audit` request after it until the entry is repaired or the person decides, with `{type: "audit-corrupt", seqs: [affected seq, ...], clientHead, hostHead}`. Both heads are current at the moment of the response. The host also records the finding in its own log.
    - **Client side:** the client re-hashes every received entry's body and checks its `prevHash` link, on every page, as #594's `audit-pull` does.
    - `audit-corrupt`, or a client-side failure, gets the same restrictions and the same signed "Continue anyway" path as a chain break. Its `reason` is `corrupt` and it names the `seqs`. A checkpoint is taken only after the acknowledgement commits.
  - A snapshot never replaces this exchange. It replaces today's `since: 0` pull in `cloud-client.ts`, and keeps #594's existing rule that a client's copy is never rewritten.
- **Revocation log:** the existing log merge (`sync`) and the attestation (`attest`) stay as they are and **never depend on the journal**.
- **Reconnect order (normative):**
  1. handshake with capabilities (R6);
  2. `sync`, the log merge both ways, with the ledger head;
  3. `attest`, if the host is in hold;
  4. `audit`;
  5. `resume`, or `snapshot`;
  6. outbox replay (R2).

  During hold, the host answers only steps 1–4. Steps 5–6 get `{type: "held"}`.
- **Client durability.** A page's entries, any digest events derived from it, and the cursor advance are committed in one local transaction. Applying an entry twice by `id` must be harmless.

#### R2. Operations, durable receipts and approval reconciliation (#594)

- **Operation envelope:** `{type: "op", opId, kind, target, principal, payload, fp, createdAt, approval?}`.
  - `opId`: 128-bit random, fixed when the person acts.
  - `fp = H(canonicalJson({kind, target, principal, payload}))`, computed at send time.
  - `principal` is the device key id, or `connector:<grant>` for connector-originated operations.
  - `target` names the **single owner** of that transition, from §18.3's table: `host` in S1, and `workspace:<id>` from S2.
- **Receipt** at the owner, written in the same transaction as the effect: `{opId, fp, owner, state, outcome?, at}`.
  - `state` is one of `accepted | applied | refused | forwarded | unknown`.
  - Receipts are kept **7 days plus 1 hour**. The client's retry window is 7 days (below).
- **Reply:** `{type: "op-result", opId, state, outcome?}`.
  - A duplicate `opId` with an equal `fp` returns the stored receipt and executes nothing.
  - A duplicate with a different `fp` returns `refused` (`reason: "opId-reused"`).
- **Status query:** `{type: "op-status", ops: [{opId, owner}], wake?: bool}` → `{type: "op-status", results: [{opId, owner, state, outcome?} | {opId, owner, state: "none"} | {opId, owner, state: "owner-offline"}]}`.
  - The router forwards each query to the named owner. It never answers from its own memory.
  - A stopped workspace is woken only with `wake: true`.
- **Client outbox:**
  - A persistent list of `{op, transmitted: bool, firstSentAt?, attempts, hostIdentity}`, holding every state-changing operation, not only log entries. The log entries keep their existing relay flush (`cloud_log_append`) as well.
  - `transmitted` is set to true and flushed to disk **before** the client writes the operation to an open E2E session. A crash between the two can only over-report it, which shows `unknown` after a host replacement, never "Not delivered" for something that might have been delivered.
  - **No secret values or hashes of them:** a secret-bearing op is stored as versioned references and rebuilt from the vault or the phone's secure storage at replay. If a version changed, it is not sent ("approve again") (§18.3).
  - It is replayed only at step 6.
  - When `hostIdentity` differs from the current host, the op is not replayed: `transmitted: false` shows "Not delivered: your cloud host was replaced", and `transmitted: true` shows **`unknown`**.
  - After 7 days the op is not replayed and shows "Unknown: check". **A retry at exactly 7 days still reaches the receipt.** The receipt is kept 7 days plus 1 hour, so a retry inside the window always does.
- **Approvals** are operations of kind `approval`, where `opId = nonce` and `approval` is the signed payload (R5).
  - They may be retransmitted only with the same signature, while `boot` equals the host's current boot and before `expiresAt`.
  - After a lost acknowledgement, the client sends `op-status` and checks the ask's state (`ask-resolved` in the journal). It shows "answer again" only when the result is `none` and the ask is still open in the current boot. Otherwise it shows the outcome, or `unknown`.
  - An approval is never re-signed automatically.
- **S1 scope:** S1 implements the envelope, `fp`, receipts with `owner`, `op-status` with owner routing, and the reference-based outbox, for the operations S1 has: `push`, and the stack's own cards. Lock and client add or remove are log entries (§2.7). Later slices add kinds and owners, not shapes.

#### R3. Log kinds, mixed versions, and the enforcement rule (#593, #594)

- **New kind `revoke-connector`:** `{kind: "revoke-connector", target: {grantId}}`. Any enrolled, not-removed client may write it, within §2.7's cutoff rules.
- **Unknown kinds are preserved, never enforced by guesswork.**
  - The relay and every client **store and forward** a validly signed entry of a kind they don't know, when its signer counts in their computed state. `computeLogState` ignores the kind.
  - This changes #593's closed `KINDS` check: an unknown kind is stored and ignored, not rejected. Shape and signature checks still apply to every entry.
- **The enforcement rule.** A host may **serve a feature only if it enforces every revocation kind that feature depends on**, and the relay it uses preserves unknown kinds.
  - The relay advertises `log-kinds-open` in `/health` features. The host advertises `features` in the handshake (R6).
  - The connector feature (§17) depends on `revoke-connector`. A host that does not implement it, or that runs against a relay without `log-kinds-open`, must refuse to turn Assistants on, and says why.
- **Clients that can't write a kind** (an older phone) keep working and show "Update the app to revoke assistants". The feature stays enforced through the devices that can.

#### R4. The admission contract (#594)

- **Host states:** `booting → hold → serving → (draining) → stopped`, plus `locked`, which is terminal. They are exposed in-process as `admission(kind, principal): allow | {deny, reason, retryAfter?}`.
- **Every entry point calls it first:**
  - E2E operations (beyond steps 1–4);
  - outbox replay;
  - and, from S3b, the connector's OAuth endpoints and tool dispatch;
  - and, from S2, workspace launches.
- **Fail closed.**
  - The default answer for an unknown `kind`, or for any state other than `serving`, is deny.
  - In `hold`, only handshake, `sync`, `attest` and `audit` are allowed.
  - In `locked`, nothing is allowed.
  - `draining` allows only the completion of already-admitted work.
- **The connector lifecycle** (S3b uses this; S1 defines it): `off → starting → serving → draining → stopped`.
  - The child is started when Assistants is on, the feature rule in R3 holds, and the host has left `booting`, which means **in `hold` or in `serving`**. It needs its certificate and a connector-only edge credential, and the relay vouches for a registered cloud device whatever the host's hold state.
  - **During hold**, every forwarded request is answered by the host's admission: HTTP `503`, `Retry-After: 30`, and the body "Your cloud host is waiting for one of your devices."
  - **A cold restart with no device online** therefore gives assistants a TLS connection and a 503. **Only if the child cannot start** (no certificate yet, or the edge refuses the credential) do they see no TLS answer for the name: the edge drops a ClientHello with no live tunnel.
  - A transition of the host to `hold` sends the child `state` and denies every forwarded request with 503. `draining` lets admitted work finish. `locked` and `stopped` close the tunnel and stop the child. Every request is decided by the host's admission, whatever the child does.

#### R5. Approval payloads (shared client library, #594)

- **Signature:** Ed25519 by the device's enrolled key over `"sideboard-approval/v1\n" ‖ canonicalJson(payload)`, the same domain-separation style as #593's signatures.
- **Common fields:** `{v: 1, kind, host (identity key id), boot, askId, decision: "allow" | "deny", expiresAt (≤ 10 min after issue), nonce (128-bit)}`.
- **Kinds and their fields:**
  - `connector-consent`: `authRequestId, clientId, redirectUri, codeChallenge, resource, scopes[], projects[], shortCode`;
  - `merge`: `repo, pr, base, headSha, method, workspace`;
  - `post`: `draftId, textSha256, imageSha256s[], account`;
  - `upload`: `draftId, repo, pr, captionSha256, imageSha256s[]`;
  - `archive`: `workspaceId, machineId, volumeId`;
  - `mcp-write`: `serverId, tool, argsSha256, workspace, launch`.
- **The owner's check:**
  - the signer is enrolled and not removed;
  - `host` and `boot` are current, and `expiresAt` is in the future;
  - the nonce is unused;
  - every field equals the pending ask exactly.

  The first valid answer commits atomically (§18.4).
- **S1 ships** the signing and verification functions and the canonical schemas for all six kinds, with tests. It wires none of them to an effect, because S1 has no workspaces or connector. Initial pairing stays the Mac-only flow of §2.3.

#### R6. Capability negotiation (#593, #594)

- **The client's hello carries** `caps: {proto: 1, ops: [...], approvalKinds: [...], logKinds: [...], journal: 1}`.
- **The host's ready carries** `features: {proto: 1, journal: 1, logKinds: [...], connector: bool}`, signed with the rest of the transcript. A relay downgrade attack would therefore break the signature.
- **The rules:**
  - **No overlap on `proto`:** the client shows "Update needed" and uses only the relay-level Lock (the relay half of Lock works across versions).
  - **The host doesn't support `journal`:** the client uses S1's existing `sync` and `audit`, with no catch-up.
  - **Only devices that can sign an ask can answer it.** Every ask reaches every client, because the journal is one hash-chained stream that all clients resume from and snapshot alike. A client whose `approvalKinds` lacks K shows an ask of kind K as information ("Answer on a device with the latest app") and offers no answer, and the host refuses an answer of kind K from a device that did not negotiate K. (Changed 2026-12-14 from the #594 review: this said the host sends an ask of kind K only to clients with K, which a shared journal cannot do without per-client streams; the guarantee, that only a capable device answers, is unchanged.)
  - **Moving from pairing to normal sessions** uses the same negotiation. The owner Mac's first session after the commit must negotiate `proto` before any push.

#### R7. Relay evidence survives forgetting (#593)

- **Forgetting a cloud device tombstones its evidence instead of deleting it.** `CloudStore.forget()` today deletes `cloud_devices`, `cloud_enrollments`, `cloud_log` and `cloud_ledger` in one transaction, and the account link lives in the first two. Instead, **in that same transaction** it writes:

  `cloud_tombstones {deviceId, accountId, hostKey, ownerKey, enrolledKeys[], log, ledger, forgottenAt, expiresAt}`

  - `accountId` is copied from the device row before it is deleted.
  - `ownerKey` is the committed `owner-bound` key, and `enrolledKeys` are the clients enrolled in the log state as computed at the moment of forgetting.
  - It is kept **30 days** (`expiresAt`), then deleted.
  - The device row, the enrollment and the edge name are freed at once, as now.
- **`cloud_evidence`** is relay-level, works for a live or a forgotten device, and **needs no attachment**. After `forget()` there is no device row to `cloud_attach` to, and a phone does not know its `accountId`. So the relay authenticates the caller's existing credential directly, and tells the caller its account:
  1. `{type: "cloud_evidence_challenge", deviceId, credential: {accountToken} | {sessionTokens}}`. This is #593's Mac account credential, or the phone's session tokens, checked as in `cloud_attach` but with no live cloud device required.
     - The relay replies `{challenge (32 random bytes, base64url), accountId, expiresAt (now + 60 s)}`.
     - `accountId` is the **authenticated caller's** account.
     - The relay binds `{challenge, accountId, credential}` to this connection. The challenge is single-use.
  2. `{type: "cloud_evidence", deviceId, challenge, keyId, sig}`, on the same connection, where `sig` is Ed25519 by the key `keyId` over:

     `"sideboard-cloud-evidence/v1\n" ‖ canonicalJson({deviceId, relayOrigin, accountId, challenge, keyId})`

     `accountId` is the one the relay returned in step 1. `relayOrigin` is the relay's public origin, so a signature for one relay is useless at another.
- **The relay answers only when all of these hold:**
  - **the bound credential is still valid when the evidence is served.** The relay checks it again at step 2, so a sign-out, a forgotten Mac or a revoked phone session between the steps gets `forbidden`;
  - the bound `accountId` equals the tombstone's, or the live device's;
  - `keyId` is the `ownerKey`, or one of the `enrolledKeys` (for a live device: in its current computed state);
  - the signature verifies over that `accountId`;
  - the challenge is unexpired, unused, and bound to this connection.
- **The answer:** `{type: "cloud_evidence", deviceId, status: "live" | "tombstoned", log, ledger, forgottenAt?}`. Anything else gets `{type: "cloud_evidence", error: "not-found" | "forbidden" | "challenge"}`, with the same timing for `not-found` and `forbidden`. Every read is counted in the relay's log, without its contents.
- The relay never interprets the copies. The CLI verifies them (§18.5 step 2).

### 19.2 Not S1 (later slices own these)

- **An edge hostname for the cloud host.** The `cloud` device kind may hold an `mcp_hosts` row (S3b relay PR). S1a's stable cloud device id is the key, so S1 needs no change.
- **The connector child, its launcher, IPC, ACME and the cloud tool shapes:** S3b.
- **Workspace journal events and source-event reconciliation, the desktop's catch-up UI, archive's durable copy, and conflict compare-and-sets on the workspace host:** S2.
- **Lock closing the tunnel and revoking grants:** S3b.

### 19.3 Cost

- **The cloud host may need 512 MB** with the connector child and the journal: +$1.50 per person a month. S3b measures this; without assistants, 256 MB stays the default.
- **Edge, DNS and certificates:** $0 on Sideboard's relay and edge.
- **Journal and receipts:** inside the 1 GB host volume.
- **Traffic:** about $0.02 a month.
- **Delta:** $0 to $1.50 per person a month. One person comes to $9.69 idle and $17.66 active with the 512 MB host.

## 20. Fork to cloud (replaced 2026-12-24; never built)

This section designed a one-way copy of a pushed PR into a new cloud workspace. The mirror replaces it: the workspace and its chat are already in the cloud, uncommitted and unpushed work included (§25). Sections 20.1–20.3 and 20.5–20.8 are dropped. One rule survives.

### 20.4 One branch, two writers

Both copies push to the same branch. **No force-overwrite, in either direction:** each side has a `pre-push` check that refuses any push where the remote's current head is not an ancestor of the commit being pushed. That covers `--force`, and `--force-with-lease` after a fetch. The refusal is audited and tells the agent to wait for the update. Commits that diverged are kept on a second branch for the person (§25.1).

## 21. Sprites provider (proposed 2026-12-15, phase 0)

**Status: proposed 2026-12-15.** The person decided to move cloud workspaces from Fly Machines to **Fly Sprites** (Sprites 2). This section is phase 0: every open question about Sprites, answered with a live spike or a quoted doc, and the design that follows from the answers. No provider code exists yet. The cloud host stays a Fly Machine (§21.3). §19.1's wire contract does not change (§21.4).

**How the evidence was taken.** A live spike on 2026-12-15 in the `personal` Fly org (Sprites org `matt-levine-454`), `sbsp-`/`sbfx-` names only, canaries only, torn down afterwards (§21.11). Sprites CLI `2026-12-02`, API `https://api.sprites.dev/v1`, backend `sprites_2`. Docs were read the same day, the day Sprites 2.0 went GA ("Sprites 2.0 is generally available as of today!", [changelog](https://fly.io/changelog/sprites-2-0-is-generally-available.md)). **Most Sprites pages still describe Sprites 1**, and several contradict each other. Where a doc and a measurement disagree, this section follows the measurement and says so.

### 21.1 The ten questions, answered

| # | Question | Answer | Evidence |
|---|---|---|---|
| 1 | Workspace↔host transport | **Both work; use (b), a public pinned endpoint.** Both carried a pinned TLS 1.3 stream for 720 s with 47 heartbeats and a worst gap of 15.04 s. (a) the Fly connector cannot reach the stack's own custom 6PN, needs a Fly token at Sprites that can add an org WireGuard peer, and keeps the Sprite awake. §21.4 | Spike runs A and B |
| 2 | Egress | **Platform deny-all works, and root cannot bypass it.** DNS plus an HTTP proxy that **terminates TLS** with a per-Sprite CA and re-resolves the name itself (not SNI splicing, not DNS-only). Raw IPs, other ports, UDP, DoH by IP, other resolvers and `/etc/hosts` all fail. Private addresses cannot be allowed at all. nftables works inside, per uid. §21.5 | Spike |
| 3 | Connectors | **Custom header: yes. Per-repo GitHub: only as path rules on `api.github.com`. MCP OAuth: our S3 broker stays. Revoke: ~0.5 s.** §21.6 | Spike |
| 4 | Tokens | **Narrow and revocable.** A minted child can be limited to a name prefix, labels, per-Sprite actions, a create budget and a TTL. It cannot touch other Sprites, Connectors, tokens, usage or spend limits. Revoke is immediate (401 on the next call). Restricted tokens **cannot** set labels, idle config or spend limits, and a fork needs `fork` on the template, so the host uses two tokens with nested prefixes (§21.3) | Spike |
| 5 | Inbound | **Always on, cannot be disabled, private by default.** Unauthenticated: 401 (a browser gets a 302 to sign-in), and it does not wake the Sprite. "Org-auth" means org **admins** by default (`private_access: admins`), or a token with `proxy` | Spike, docs |
| 6 | In-VM control surface | **Yes, and it is open to every uid.** `/.sprite/api.sock` (0666) and `http://sprite.internal` let any process suspend or stop its Sprite, create checkpoints, create automations and hold it awake. Neither can change the network policy (403 `network_policy_read_only`). No token is readable. Closed for `agent`, `sideboard` and `egress` by the supervisor and a mediated gateway route (measured, §21.5). §21.7 | Spike |
| 7 | Lifecycle and cost | Create 4.3 s (API) + 0.5 s to first exec. Fork from a checkpoint with pinned harness CLIs: **5.4 s** to first exec. Warm resume from suspend: 1.9–2.2 s round trip, with memory, tmpfs and processes intact. Cold start: 2.9 s, disk only. **CPU and memory are billed on use, not wall clock.** Spend limits cold-stop the Sprite when hit, and only the person's org login can set them. §21.8, §21.9 | Spike |
| 8 | Usage and events | `GET /v1/usage` (per Sprite, CPU-seconds, memory byte-seconds, storage requests, minute buckets) and `GET /v1/sprites/{name}/changefeed` (NDJSON state changes, up to 1 h per connection). No webhooks and no wall-clock runtime field. §21.9 | Spike, docs |
| 9 | Checkpoints | **Deletable on demand** (204, then restore answers 404). Retention: the last 100, with no setting. A checkpoint holds the disk and services, not memory. Deleting the Sprite deletes its checkpoints (docs). §21.10 | Spike, docs |
| 10 | Limits | `iad` only. 10 running and 10 warm per org by default (from the API). Default size 8 vCPU / 8 GB / 100 GB. GA as of 2026-12-15. **Not in Fly's SOC 2 report or EU DPA yet.** Docs are thin and contradictory | API, docs |

### 21.2 What Sprites give us, and what we still build

| Need | Sprites gives | We still build |
|---|---|---|
| VM isolation, no inbound from other workspaces | A microVM per Sprite. No ambient Sprite-to-Sprite reach: "Sprites do not receive ambient access to one another" (service grants only). 6PN only through the connector | Nothing for lateral movement. Nothing listens unauthenticated (§21.7) |
| Egress policy (an allowlist until §2.5 opened the web) | Host-side policy the guest cannot change, with an audit log (`policy/network/audit`) | Per-uid separation inside the VM: our stub, egress proxy and nftables stay as the inner layer (§21.5) |
| API keys off the machine (S4) | Connectors: the credential never enters the VM, deny-by-default per Sprite, path allowlists, ~0.5 s revoke | Placeholders and `ANTHROPIC_BASE_URL`/`OPENAI_BASE_URL` wiring, and a per-project name prefix (§21.3) (§21.6) |
| GitHub per repo, merge rules (S4) | Path allowlists on `api.github.com` only | **Still ours:** the GitHub App, git smart-HTTP, GraphQL parsing and device-signed merge approvals stay on the cloud host (§21.6) |
| MCP (S3) | Nothing for rotating refresh tokens, per-tool lists or `mcp-write` approvals | **Still ours:** the S3 broker, unchanged |
| Caps (T3) | Per-Sprite spend limits the host cannot lift, an org running limit, idle sleep that needs no in-VM code | Admission, the budget and the lease, now in dollars from `/v1/usage` (§21.9) |
| A Fly credential never on a workspace | True by construction: no Fly token, no `/.fly/api` socket (`/.fly` holds only `bin` and `run`) | Nothing |
| Snapshots that can be deleted | Checkpoints are deletable on demand | Taint rules still apply to the suspend image (§21.10) |
| Fast start | Fork from a template checkpoint in ~5.4 s | A per-release template Sprite (§21.8) |

### 21.3 Design

Revised 2026-12-15 after the design review of #611: the tokens, project scope, idle mode, credentials, Lock and the shutdown paths below replace the first draft. Each was re-run live (§21.17).

- **The cloud host stays a Fly Machine.** It is always on, holds the vault, and passed S1 and the S2 fixture. A Sprite would sleep by default, cannot turn off its URL, and Sprites 2 is outside Fly's SOC 2 report. It keeps its own custom network, which now holds only the host.
- **Names carry the scope, because restricted tokens cannot set labels.**
  - A fork inherits the source's labels.
  - A restricted token gets 403 "this token cannot choose sprite labels" even with `update`.
  - So the host sets no labels. Every Sprite of a stack is under `<stack>-ws-`:

  | Sprite | Name |
  |---|---|
  | Template, one per release | `<stack>-ws-tpl-<release>` |
  | Project template, for a project with Connectors (§21.22) | `<stack>-ws-tpl-<release>-<proj8>`, labeled `<stack>-p-<proj8>` by the org login |
  | Workspace | `<stack>-ws-w-<proj8>-<id>`, where `<proj8>` is 8 base32 characters of the project id's hash |

  A Connector for a project uses `access_policy.sprite_labels: ["<stack>-p-<proj8>"]`, never a name prefix. **Corrected in phase 3 (§21.22):** a connector's `name_prefix` *covers* those names, and no restricted token may create or fork a Sprite under a covered name (403 `this_token_cannot_choose_a_sprite_name_covered_by_a_grant_or_access_policy`), so the host could not have made any workspace for a project with a key. The label reaches only that project's workspaces because they fork its project template and inherit it.
- **Template, then fork.**
  - `deploy` and `upgrade` build the template with the person's org login. It is built from the default image, with the pinned `claude` and `codex` CLIs and Sideboard core installed, and one checkpoint.
  - The org login also sets what forks inherit and restricted tokens cannot change: the network policy (the project-independent base), the config (`auto_idle: "warm"`, measured inherited), and the default `http` service.
  - A workspace is a fork of the template, then a clone. A custom image (`config.image_url`) is the alternative; phase 1 picks one.
- **Tokens with disjoint powers.** The host holds three, each with a 90-day TTL: the fork, host and usage tokens. `deploy` mints them as children of a **stack root** org token, minted from the person's Fly login. Children die with their root (§21.18), so `deploy` never revokes that root: it drops the root's value after the run and keeps only its id. Lock and `destroy` revoke the root, which ends all three at once (built in SP-c, §21.21). The Mac mints a fourth for each checkpoint recovery, and the host never holds it:

  | Token | Scope | Can | Cannot (measured 403) | Blast radius if stolen |
  |---|---|---|---|---|
  | **Fork token** | `name_prefix: "<stack>-ws-"`, `sprites: {"<stack>-ws-tpl-<release>": ["fork"], "<project template>": ["fork"] for each, "*": ["create"]}` (keys must name existing Sprites: no globs, 400 `unknown_sprite`, measured in phase 3) ("A fork is a create: it needs `fork` on the source and `create` on `*`"), `max_sprites` = the create budget | Fork the template; create a Sprite under `<stack>-ws-` | Read, exec, checkpoint or change any Sprite, the template included; create outside the prefix; exceed `max_sprites` (`sprite_create_limit`) | At most `max_sprites` new Sprites under the prefix, which it cannot run code in. Cost and clutter, bounded; `status` lists them |
  | **Host token** | `name_prefix: "<stack>-ws-w-"`, actions `read exec fs start stop destroy checkpoint services update` (no `create`, `fork`, `restore`, `proxy`, `automations`, `mailbox`; an in-place restore with `restore` got 403 `Forbidden` anyway, measured, while the org login's worked) | Run every workspace: exec, keep-awake, policy replace, stop, destroy, checkpoints | Touch the template (outside its prefix); create; set labels, config (`auto_idle`) or spend limits; touch Connectors or tokens | Every workspace, as the cloud host already can: read checkouts, run code, widen a workspace's egress policy, destroy. **Not** the template, so a stolen host token cannot plant a backdoor in future workspaces, and recovery (§18.5) re-forks from a template the attacker never touched |
  | **Usage token** | `privileges: ["usage.read"]` | Read usage for the whole org | Read or change any Sprite | Usage figures for the org (in the default dedicated org, only the stack's) |
  | **Recovery token**, minted by the **Mac** for one recovery, never held by the host | `name_prefix: "<workspace name>"`, `sprites: {"<workspace name>": ["fork"], "*": ["create"]}`, `max_sprites: 1`, `ttl: 600` | Fork **that** workspace's checkpoint into `<workspace name>-r<n>` | Fork the template, fork another workspace, a name outside its prefix, read, exec, restore, a second fork (`sprite_create_limit`), minting children (all measured 403) | One new Sprite under that workspace's own name, for 10 minutes |

  - The fork token names one template by name, so `upgrade` mints a new root and new children, and revokes the old root only after the host runs on the new ones.
  - None of the four can raise or set a spend limit, change idle config, read tokens or touch Connectors.
  - **Workspace ids have a fixed length** (10 base32 characters), so no workspace's name is a prefix of another's. That is what makes a recovery token's `name_prefix` cover one workspace and its own recoveries only.
- **Wake and idle.** The host holds the Sprite awake with a keep-awake hold while a turn, run script, terminal or attached client needs it. Measured: the host token's `keep-awake` works without full access. When the hold lapses, the platform puts the Sprite to sleep 30 s later.
- **Idle mode is warm, set on the template.**
  - The template has `auto_idle: "warm"`, which forks inherit (the host token cannot set config: "this token cannot update a sprite's provider parameters").
  - Measured on a fork: idle went to `warm` after ~30 s, and a warm stop cleared tmpfs and ended every process.
  - So no workspace suspends on its own. A suspend happens only when the host asks for one (S4, untainted, below).
- **Workspace credentials are per boot, never delivered into the Sprite, and never on anything a checkpoint or suspend can bring back.**
  - **Bootstrap.**
    1. On each start (of any kind), the supervisor (root) runs `sb-rekey`. It generates an Ed25519 key in tmpfs (`/run/sideboard/boot.key`, 0600 `sideboard`) and writes the public half next to it.
    2. The host, which started the Sprite, reads that public half with the Sprites exec API as root. That read is authenticated to Fly by the host token. The host pins it for this boot, as S1's `deploy` reads the identity key through exec.
    3. The workspace host then dials §21.4's route. Inside the pinned TLS it presents that key as a TLS 1.3 client certificate.
    4. The host issues a per-boot machine token over that channel, in memory only.
  - **Binding (finding 3).** Every request's machine token must belong to the machine whose pinned per-boot key authenticated the channel. Measured with the router's own TLS stack:
    - A's key with A's token: 200;
    - **A's key with B's valid token: 401**;
    - no client key: 401;
    - an unpinned key: 401.
  - **No delivery by write.** `PUT /fs/write` "Starts a stopped Sprite" (measured: cold → running), and so does deleting a checkpoint (measured). So nothing is ever written into a Sprite to deliver a credential, and no host action that would wake a Sprite runs as part of invalidation.
  - **What a checkpoint captures** (measured with canaries, then a fork of the checkpoint):
    - kept: `/home` and `/var/tmp` (the rootfs);
    - gone: `/run` (tmpfs), `/dev/shm`, every process.
    - Swap is a separate device (`/dev/vda`, 0 B used), not the rootfs; the supervisor runs `swapoff -a` so no credential page can reach any disk.
    - Also measured: `sudo` writes each command line to the persistent journal (`/var/log/journal`), which checkpoints keep, so no credential ever rides on argv. S2a's agent-exec already reads `{argv, env}` from stdin.
  - **Invalidation and resume.**
    - When the changefeed reports `warm`, `cold` or `suspended`, or the control connection drops, the host forgets that boot's pin and machine token, and ends every launch bearer of that machine (S2a's `onEnd`).
    - A Sprite that resumes from a suspend still holds the old key and token in memory. Both are already dead at the host.
    - Before accepting it again, the host runs `sb-rekey` over exec, pins the new key, and the workspace host reconnects with it.
    - So a suspend image or a checkpoint can bring back only credentials the host no longer accepts.
- **Recovery (revised after the second review).** Two paths, and neither widens the template's isolation:
  - **Re-clone, from the host, always available** (the phone can start it): a new fork of the template plus a clone of the pushed branch. This is the only path for a tainted workspace, and it needs only the fork token.
  - **From a checkpoint, from the Mac** (an untainted workspace, from S4):
    1. A recovery command for one workspace (not built) mints the recovery token above with the person's org login.
    2. It forks the workspace's latest checkpoint into `<workspace name>-r<n>`, then revokes the token.
    3. The host adopts the new Sprite (it is under `<stack>-ws-w-`), re-keys it (per-boot key, above) and destroys the old one.
  - **Measured:**
    - the recovery token forked `sbsp-ws-w-p1-aaaa01`'s checkpoint into `sbsp-ws-w-p1-aaaa01-r1`, and the host token read that workspace's own work in it;
    - the same token got 403 on the template, on workspace `aaaa02`, on a name outside its prefix, and on a second fork;
    - the host's fork token got 403 on the workspace checkpoint, and the host token could not fork it.
  - **No host-only checkpoint path.** The host cannot restore in place (403 above) and cannot fork a workspace. So a checkpoint recovery waits for the Mac; the host's re-clone does not.
  - After a host loss, `--recover` re-adopts Sprites listed under `<stack>-ws-w-` against the verified inventory (§18.5, unchanged).
- **Taint without labels or metadata.** The three records of §7 become:
  1. the root-owned marker on the Sprite's disk;
  2. the host ledger, keyed by Sprite id;
  3. **an empty checkpoint list kept as an invariant**: before a tainted Sprite stops, the host deletes its checkpoints, and it never takes one.

  Eligibility for a checkpoint or a host-requested suspend needs all of: no marker, no ledger entry, and a Sprite created after its project moved to S4.
- **Lock (finding 5).** For every running workspace Sprite, in parallel:
  1. end its bearers and kill its launches (S2a);
  2. delete its checkpoints **one at a time** within a **15 s budget**: parallel deletes on one Sprite got 409 `operation in progress`, and sequential ones took 0.64–1.0 s each;
  3. then `stop {cold: true}` whether or not the budget ran out (1.4–1.5 s measured).

  Five checkpoints plus the stop took 5.5 s, inside Lock's 30 s (S2 check 15). After that come the vault and answering, as in §2.7.
  - **Stopped Sprites are not woken.** Deleting a cold Sprite's checkpoint answered 204 and **started the Sprite** (the docs say `vm_not_running`; measured otherwise). A tainted stopped Sprite has no checkpoints (the invariant above), and an untainted one's checkpoints hold no credential. Lock's checklist lists those for the Mac to delete later.
  - The host cannot delete Connectors or revoke its own tokens (403), so Lock's checklist also has the Mac delete the stack's Connectors and revoke the stack root by id, which ends the fork, host and usage tokens with it.
- **Shutdown that does not depend on the host (finding 6).** Keep-awake expiry alone does not bound spend: an exec session, a shell or an inbound URL connection keeps a Sprite awake. Two independent stops:
  1. **The in-VM self-stop lease.**
     - The supervisor's watchdog (root) holds the host's signed lease (S2a) and is allowed to use `/.sprite/api.sock`.
     - When the lease runs out, it ends every process and calls `stop --cold`. **Measured with a positive control** (second review): a streaming exec session from outside printed a heartbeat every second, and 74 heartbeats arrived through 02:01:31, the lease's expiry. The watchdog logged "02:01:31 lease expired; stopping cold". The Sprite was `cold` at 02:01:33, and the session's stream ended there with `control_plane_unavailable`. It stayed `cold` at every 5 s poll for the next 2 min 20 s, and nothing woke it (§21.18). (The first run's session never started, because the CLI got a 404, so it proved nothing about a live session.)
     - A local root exploit (T2b) can kill the watchdog, but then nothing holds a session except the host (exec) or the person.
  2. **Spend limits.**
     - The host cannot set one: `spend_limit` is ignored on create and on fork (measured `amount_cents: null` both times) and refused on `PUT` (403).
     - So the Mac sets each new workspace's limit at its next `status` or sync.
     - Until then, a new workspace's bound is the lease above plus the fork token's `max_sprites`.

### 21.4 Transport (question 1)

Both options were built and measured: one host Machine in `iad` serving the same pinned-key TLS stream two ways, and one Sprite per path holding it for 12 minutes.

**What the spike's stream did and did not test.** The spike authenticated each stream with a shared canary token. On path (b) that token rode in the **outer** upgrade header (`Authorization: Workspace <token>`), where Fly's edge and the egress proxy can read it. The client then pinned the host's key inside, and sent `AUTH <token>` inside as well. So the 720 s result shows that a pinned TLS stream inside a WebSocket survives both proxies for 12 minutes. It is **not** a test of the final design, which sends nothing secret outside and authenticates only inside, with the per-boot key (§21.3). The fixture's check 2 and check 19 test that design.

| | (a) Fly connector to `.internal:8791` | (b) Public endpoint, pinned inside |
|---|---|---|
| How | Sprites adds a WireGuard peer to the org's 6PN. A TCP proxy in the VM (`fdaa::/16` and `198.18.0.0/15` are DNATed locally) carries the stream | The host serves HTTPS on Fly's shared IPv4 (free). `GET /v1/ws` with `Upgrade: websocket` becomes a byte stream, and the existing pinned TLS 1.3 to the identity key runs **inside** it. The workspace's policy allows the host's name |
| 12-minute stream (run B, keep-awake held) | pass: 720 s, 47 ticks, worst gap 15.04 s | pass: 720 s, 47 ticks, worst gap 15.04 s |
| First connect | 4.1 s after the connector changed; 0.0–0.1 s later. Docs: "around 15 seconds for a new connection to become usable" | 0.1–0.2 s |
| Without keep-awake (run A, 150 s) | The Sprite **stayed running** the whole time, so the stream keeps it awake (seen once) | The Sprite suspended after ~30 s; the stream died with ECONNRESET on resume |
| Reaches the stack's custom network | **No.** `sbfx-sp-net.internal` on a custom network: ENOTFOUND. A literal `fdaa:` destination: 422 `invalid_fly_destinations`. The host would have to join the org's default 6PN | Not needed |
| Credential held by Sprites | A Fly token for the org. Docs ask for `fly tokens create org`. **An app-scoped deploy token also worked** (confirming T3d: deploy tokens can add org WireGuard peers) | None |
| Who can connect | Sprites matching the connection's `access_policy` (name prefix or labels), to its `destinations` only. "One connection per organization" | Anyone on the internet can reach the upgrade; nothing is served before the pinned TLS and the machine token |
| Source address as a second factor | Meaningless: every Sprite arrives as the one peer address | Meaningless: every Sprite egresses from one shared address (`3.231.209.127` in the spike) |
| Who sees what | Sprites' proxy sees TCP; the stream is our TLS | Fly's edge and the Sprite's egress proxy both terminate the **outer** TLS and see the upgrade request. They see only ciphertext after it |
| Idle limit | "Idle connections close after 15 minutes" (heartbeats keep it) | None seen in 12 minutes. Heartbeats stay |
| Lock | Deleting the connection ends access "immediately", but needs the person's org token | Lock closes the host's listener and every session. Nothing to delete at Sprites |
| Portability | Sprites only | Any provider with outbound HTTPS (§12's Modal and AWS rows already planned this) |

**Superseded on 2026-12-16 by §21.24**, once Sprites 2.0's Sprite-to-Sprite services made the host itself a Sprite: workspaces now reach it through a grant, and the public route is gone.

**Recommendation: (b).** (a) costs more isolation than it gives. The host would leave its own custom network for the org's default 6PN. Sprites would hold a Fly token able to manage the org's WireGuard. All Sprites would share one source address. An open stream would also defeat the platform's idle sleep. (b) keeps every security property inside the pinned TLS that S2a already verifies, and it is the transport any later provider needs.

**Threat-model delta for (b)** (T6, T2):
- **T6 changes from "no public ports" to "one public HTTPS route, nothing before the pin".**
  - The listener is a separate small process on the host. It accepts only `GET /v1/ws` with `Upgrade: websocket`, then pipes bytes to the router's existing TLS server. Every other path gets 404.
  - **The outer request carries no secret**: no machine token, no workspace id beyond an opaque connection label. Fly's edge and the Sprite's TLS-terminating egress proxy see the outer layer. The machine token is sent inside the pinned TLS only, as S2a does today.
  - Pre-auth rate limits apply per source address and globally. Accepted: unauthenticated DoS against that route, absorbed first by Fly's edge.
- **Machine tokens are bound to a per-boot key.** Each workspace generates an Ed25519 key in tmpfs at every start. The host reads its public half over the Sprites exec API and pins it, and the workspace presents it as a TLS client certificate inside the pinned TLS (§21.3). A machine token is valid only on a channel authenticated by its own machine's pinned key, so a stolen token is useless from anywhere else, including from another workspace (S2 check 2). Nothing is written into the Sprite to deliver it: `fs/write` starts a stopped Sprite.
- **The agent still never reaches the host directly.** The workspace's network policy allows the host's name for every uid (policies are per Sprite, not per uid). nftables drops uid `agent`'s traffic to anything but the loopback stub and proxy, and the proxy refuses the host's name for the agent. S2 check 2 keeps its wording.

**Does §19.1 change? No.** §19.1 (R1–R7) is the relay and E2E contract between devices and the cloud host, and the transport does not touch it. What changes is the 8791 router's outer layer (§S2a, as built). The workspace dials `wss://<stack>-host.fly.dev/v1/ws` instead of `<host>.internal:8791`, and the bytes inside are exactly today's pinned TLS 1.3 session, `FIXED_SURFACE` routes and `Authorization: Machine` headers. That is a `stackProtocol` bump (§9.3), not a §19.1 change. Two S2a details move:
- the source-address second factor is replaced by the per-boot client key, pinned through the Sprites exec API (§21.3);
- `files`-delivered machine tokens become per-boot tokens issued over that channel, in memory only.

The TLS 1.3 handshake gains a client certificate, so this is a `stackProtocol` bump as well. No route in `FIXED_SURFACE` changes.

### 21.5 Egress (question 2)

**Measured, as root inside the Sprite:**
- **Deny-all is `{"rules":[{"action":"deny","domain":"*"}]}`.** With it, every name gets REFUSED, including queries sent straight to `1.1.1.1` or `8.8.8.8` over UDP or TCP: the platform answers all DNS. HTTPS to a raw IP fails the TLS handshake. Ports other than 53, 80 and 443 get a TCP reset. UDP (an NTP query) gets no answer. Each decision is in the audit log (`sprite_egress_decision`, `policy_denied`).
- **With an allowlist** (`registry.npmjs.org`, `example.com`, `*.ubuntu.com`; wildcards work), allowed names resolve to their real addresses, and everything else is REFUSED. These all fail: DoH to `1.1.1.1` and to `cloudflare-dns.com`, TCP to `github.com:22` and `140.82.112.3:22`, `fdaa::3`, `_api.internal`, `api.machines.dev`, `10.0.0.1`, `169.254.169.254`.
- **The proxy terminates TLS.** The certificate the guest sees is issued by `CN=Sprite egress CA`. That CA is in the system store, and the platform sets `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS` and similar variables for commands and services. Docs: "Certificate pinning and end-to-end mTLS do not work through the proxy".
- **The proxy connects by name, not by the address the client chose.** These all reached the real allowed host with a valid certificate:
  - `curl --resolve registry.npmjs.org:443:140.82.112.3` (GitHub's address);
  - an `/etc/hosts` entry pointing `example.com` at `1.1.1.1`;
  - plain HTTP to `93.184.215.14` with `Host: example.com`.

  So pointing an allowed name at an attacker's address does not work. Domain fronting inside one allowed CDN name is limited by the proxy seeing the decrypted `Host`, which our S2 SNI proxy could not.
- **Address rules** (`{"address","protocol","port"}`) open raw TCP to a public address, **without interception**: DoT to `1.1.1.1:853` presented Cloudflare's own certificate. Private, link-local and `fdaa::` addresses are refused by the API (400 `invalid_policy_address`).
- **Policy changes:** the guest can read the policy but not change or delete it (403 `network_policy_read_only`). Docs: adding the first rules cold-restarts the Sprite, and replacing them ends every proxied connection.
- **nftables works inside.** `nftables` installs from apt. A `meta skuid nobody reject` rule blocked `nobody` and not `sprite`. The rules are gone after a cold start, so the supervisor installs them at every boot, as on Machines. The platform's own tables (`s2dial`, `s2fly`, `s2nbd`) are visible, and root can remove them.

**Design.**
- **Outer layer, the platform policy: it no longer restricts public hosts** (§2.5; it was the project's allowlist and `deny *`). It is built as one rule, `allow *`, not as no policy: a Sprite with no policy has no egress proxy and no CA (measured), and a workspace is set up for both. Our proxy and nftables refuse private, link-local and metadata addresses before a connection leaves the VM, and the platform refuses them again after its own lookup.
- **Measured on a real Sprite (2026-12-25).** `scripts/cloud-sec/sprites-egress.sh` made one throwaway Sprite (1 CPU, 1 GB), set `allow *`, and ran the shipped firewall (`spritesRuleset`, with no host link), stub and egress proxy in it from `testing/sprites-egress-probe.ts`, without the supervisor, which needs a host. Then it destroyed the Sprite and revoked its tokens. Each run's own check saw its Sprite still `deleting`; a `verify` some 40 minutes later found no `sbeg-` Sprite and no active probe token. Four short runs, the first three fixing the probe; 0.82¢ at list prices in all. Run 4:
  - **`allow *` works with our proxy and the platform CA.** As `agent`, through the stub and our proxy: `https://example.org/` 200 (issuer `CN=Sprite egress CA`), `http://example.org/` 200, Node `fetch('https://registry.npmjs.org/')` 200, each logged as reached by our proxy. That log was the probe's own file: with no host, no audit record was delivered.
  - **The platform looks each name up again, and refuses a private answer.** As root, under neither our proxy nor our firewall, a request sent to 1.1.1.1 for `www.google.com` came back from Google (`server: gws`): the platform proxy connects by name, not by the address it was sent to. For `10.0.0.1.sslip.io`, `169.254.169.254.sslip.io` and `127.0.0.1.sslip.io` sent to 1.1.1.1 over HTTP, and `10.0.0.1.sslip.io` over HTTPS (the only one tried over HTTPS), it answered `502 {"error":"non_public_address"}` ("The host resolves only to private or otherwise non-public addresses, which the egress proxy never co[nnects to]"). A bare IP in `Host` got `400 malformed_authority`.
  - **DNS rebinding is refused.** `make-1.1.1.1-rebind-10.0.0.1-rr.1u.ms` answers 1.1.1.1 and 10.0.0.1 in turn. Twelve tries as `agent`: eleven times the platform resolver refused our proxy's lookup (`A EREFUSED`: it does not return private answers either), and once our proxy got 1.1.1.1 and connected; the platform's own lookup then got 10.0.0.1 and refused with `502 non_public_address`.
  - **GitHub under another name is refused here.** A fake token to `https://140-82-114-6.sslip.io/user` with `Host: api.github.com` (GitHub's address, from the platform resolver) got `403 authority_sni_mismatch` from the platform proxy. `git push` to `140-82-114-3.sslip.io` with `Host: github.com` got 403; git printed no body, so its reason was not captured. Our proxy allowed both, as a public name.
  - **The firewall.** The new private-range rules load on the Sprite kernel. `agent` reaches the stub and the proxy only: 1.1.1.1:443, 140.82.112.3:22, the platform resolver on 127.0.0.1:53 and 127.10.0.1:8080 time out, and UDP to 1.1.1.1:53 gets `EPERM`. `egress` reaches 1.1.1.1 on 443 and 80, and not 10.0.0.1:443, 169.254.169.254:80, 192.168.1.1:443, 100.64.0.1:443 or 1.1.1.1:22. As root, without those rules, 10.0.0.1:443 and 169.254.169.254:80 connect (only those two were tried as root), so those drops are ours.
  - **Not covered:** the supervisor, the host link and the audit's delivery (no host), and the full `sprites-fixture.sh` checklist, whose S2-3, S2-8 and S2-9 rows still read "partial (needs Sprites)".
- **Inner layer, kept from S2a:** the stub resolver, the egress proxy and nftables, for per-uid separation. Uid `agent` reaches only the loopback stub, the proxy and the gateway route below. The proxy refuses the host's name and the platform's own surfaces for the agent.
- **The gateway route, a fourth uid (revised after the design review).** `sprite.internal` serves the Connector gateway that harnesses need **and** the control API (`/v1/self/stop`, `/checkpoint`, keep-awake, automations, mailbox) on one address. nftables cannot tell them apart, so they are split by a mediator:
  - **A new uid, `sbgw`, runs only a small HTTP forwarder** on `127.10.0.2:80`, with ambient `CAP_NET_BIND_SERVICE` and nothing else.
    - It forwards only `^/v1/gateway/<provider>/<connection id>/<path>`, for the connection ids the project's launch allows.
    - It refuses any path containing `%`, a backslash, `//` or a `.`/`..` segment, and everything else, including `/v1/gateway/list`.
    - It sends the request to `198.18.0.1` with `Host: sprite.internal`.
  - **nftables drops `sideboard`, `agent` and `egress` (every uid but root and `sbgw`)** to `ct original ip daddr 198.18.0.0/15`, to `127.0.0.1:<the s2dial port>`, to `[::1]:<the s2fly port>`, and to `fdaa::/16`.
    - Both ports are read from the platform's own `s2dial` and `s2fly` tables at boot.
    - `ct original` is needed because the platform DNATs before the filter hook.
  - The socket is 0600 root and hidden from those uids' mount namespace (§21.7). Root (the supervisor's watchdog) keeps the socket for the self-stop lease.
  - **Measured with this setup** (canary Connector, `agent`, `sideboard` and `egress`, each in a namespace where `/.sprite` is an empty tmpfs):
    - **through the route, the gateway works for each uid** (the canary was injected);
    - **through the route, every control path is refused with 403**: `/v1/self/stop`, `/checkpoint`, `/v1/gateway/list`, `…/../../../self/stop`, `%2e%2e`-encoded traversal, and another connection id;
    - **directly**, `sprite.internal/v1/self/stop`, `/checkpoint` and `/v1/self/keep-awake` time out (dropped: 27 packets on the `ct original` rule), and so does `127.0.0.1:<s2dial>/checkpoint` (9 packets);
    - **over the socket**, it is absent.
    - The checkpoint count did not change, and the Sprite stayed `running`.
    - **Baseline:** without the rules, the same `agent` uid suspended the Sprite (202) and created a checkpoint.
  - The harness reaches its Connector as `http://127.10.0.2/v1/gateway/<provider>/<id>` (`ANTHROPIC_BASE_URL` and similar).
- **The SNI proxy keeps two jobs on Sprites:** it is the one audited choke point, and it refuses private addresses (§2.5). The stub still never forwards an agent's query.
- **Changed from §2.5:** "certificates are verified end to end" no longer holds for agent HTTPS. Fly's proxy sees the plaintext. That is inside T6b (Fly is trusted with the machine), but the posture table says so (§21.12).

**One exception to `allow *`:** the Sprite of a sealed prompt run gets an allow-list and `deny *` ([cloud-automations-prompts.md](cloud-automations-prompts.md#a-sealed-run)). Not measured on a real Sprite.

### 21.6 Connectors (question 3)

**Measured** with a `custom_api` connector holding a canary, `auth_method: custom_header`, `x-api-key`, base `https://postman-echo.com`, policy `name_prefix: "sbsp-a"` and `allowed_endpoints: ["/headers", "/get*"]`:
- **It works from any uid**, `nobody` included, at `http://sprite.internal/v1/gateway/custom_api/<id>/<path>`. The upstream received `x-api-key: <canary>`. A header the agent sent (`x-extra`) passed through. An `x-api-key` the agent sent was **replaced** by the stored one.
- **Path rules work:**
  - `/post`: 403 "endpoint is not in allowed list";
  - `/headers/../post`: 400 "path traversal detected";
  - a redirect route that was **not** in `allowed_endpoints`: 403. That first test did not exercise a redirect; the re-run below does.

  Docs add that the credential is sent only to the stored origin, and that redirects are not followed.
- **Redirects, re-run against an allowed endpoint that redirects** (`allowed_endpoints` includes `/redirect-to*`, through the gateway route of §21.5):
  - `GET …/redirect-to?url=https://example.com/&status_code=302` came back as `302 Found`, `location: https://example.com/`, unchanged. The gateway did not follow it.
  - `curl -L` then made a **new** request to `example.com`, outside the gateway, with no credential, and the workspace's policy refused it.
  - A same-origin redirect (`location: /headers`) also came back unchanged. Following it from the agent goes to `127.10.0.2/headers`, which the route refuses (not a `/v1/gateway/` path).
  - So the credential never reaches a redirect target.
- **What the gateway does with what the agent sends** (re-run, finding 7). The agent sent the placeholder `sbx_secret_PLACEHOLDER` in each position:

  | Agent sends | Upstream received |
  |---|---|
  | No key at all | The stored credential |
  | `x-api-key: sbx_secret_PLACEHOLDER` | The stored credential |
  | `x-api-key: attacker-chosen` | The stored credential |
  | Placeholder in the query | Placeholder, unchanged |
  | Placeholder in the JSON body | Placeholder, unchanged |
  | `Authorization: Bearer <placeholder>` | No `Authorization` header (stripped) |
  | `Cookie: k=<placeholder>` | No `Cookie` header (stripped) |

  The gateway **injects** on every request through a connection the Sprite may use. It does not **swap** a placeholder. So the placeholder is only a value that keeps the harness from refusing to start, never a capability.
- **Revoke is fast:**
  - changing the access policy to another prefix turned the next call into 403 within **≤0.5 s** (0.25 s polling), and changing it back restored 200 just as fast;
  - `DELETE /v1/oauth/connections/{id}` turned the next call into 404 within **0.56 s**.
- **The gateway does not hide what the upstream echoes.** The echo service returned the canary in its body. Any injection proxy has this property (S4 too). Real APIs do not echo their key.
- **Only the person's org token can create or change a connector.** The host's prefix token got 403 on list, create and delete.

**What it covers and what it does not:**
- **API keys (Anthropic, OpenAI, custom HTTP APIs): covered.** One credential per connector, in a header, a custom header, the query or the path. The harness is pointed at the gateway (`ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`, or a `base_url` per tool), with a placeholder key that the gateway overwrites. Access per project is by **label**, not by name: `sprite_labels: ["<stack>-p-<proj8>"]`, or `["<stack>-all"]` for a key with no project. **Corrected in phase 3 (§21.22 item 10):** a `name_prefix` policy covers those names, and no restricted token may create or fork under a covered name, so the host could make no workspace for a project with a key. The project's workspaces fork its labeled template (§21.23).
- **GitHub: not enough for S4.** The GitHub connector is OAuth with `repo` and `read:org` (every repo the person can reach), and its gateway is `api.github.com` only. Per-repo is a path allowlist (`/repos/o/r/*`). It does not carry git smart-HTTP to `github.com`, parse GraphQL, or check device-signed merge approvals. So S4's GitHub App, per-repo installation tokens and merge rules stay on the cloud host, reached over §21.4's transport like `/inject/`.
- **MCP OAuth servers: our S3 broker stays.** A refresh token can be stored, but automatic renewal by the gateway is not documented. Our broker also does per-tool lists, `mcp-write` asks and per-launch bearers, which the gateway cannot (it knows only which Sprite is calling).
- **Lock:** stopping the Sprites cuts gateway use (calls must come from a running Sprite). The Mac's half of Lock deletes the stack's connectors with the person's Fly login (§21.22a).

**Where the credential lives changes** (§6.1): API keys move from the vault (relay push) to Sprites Connectors, created by the Mac at approval with the person's Fly login. The phone cannot rotate them; the Mac can, and the vault no longer holds them. Accepted, under T6b: Fly already holds the machine.

### 21.7 In-VM control surface (question 6)

- **`/.sprite/api.sock`**, mode `0666`, root-owned. `sprite-env` (a link to `/.fly/bin/guest-init`) speaks to it. **`http://sprite.internal`** (`198.18.0.1`, DNATed to `127.0.0.1:<port>`) "serves the Sprite's `/.sprite/api.sock` API to clients that cannot use a Unix socket".
- **Measured as `nobody`:**
  - `POST /v1/self/stop {"mode":"suspend"}`: 202, and the Sprite suspended;
  - `POST /checkpoint`: a new checkpoint of the disk;
  - `GET /v1/self/keep-awake` and the mailbox stats: 200;
  - the gateway: 200.
  - Over the socket, `nobody` also created a checkpoint, and a root shell listed, restored and deleted checkpoints.
- **What it cannot do:**
  - change or delete the network policy (403);
  - change privileges (501, removed in Sprites 2);
  - create, fork or control **other** Sprites without a service grant (docs: 403).
  - No organization token is present anywhere in the VM. `token attenuate` only narrows a token the caller already has.
- **`chmod 0600` on the socket stopped `nobody` and `sprite` there, but not over `http://sprite.internal`.** So the supervisor does three things:
  - it sets the socket to 0600 root and hides `/.sprite` in the services' mount namespace (as with `/.fly/api`);
  - it adds the nftables drops in §21.5 for every uid but root and `sbgw`;
  - it gives the agent the Connector gateway only through the `sbgw` route, which refuses every control path.

  Measured with all three: `agent`, `sideboard` and `egress` could not suspend, checkpoint or hold the Sprite awake, by any path (§21.5). Root keeps the socket for the self-stop lease (§21.3).
- **Environment:** `FLY_ORG_ID`, `SPRITE_NAME`, `FLY_COMPUTE_ID` and the socket paths. These are metadata, not credentials.
- **The default user `sprite` (uid 1001) has passwordless sudo, and services run as it.** The workspace's uids never include `sprite`. The supervisor runs as a service that elevates once at boot, or as the image's root init with a custom image (phase 1 decides).

### 21.8 Lifecycle (question 7)

| Path | Measured | Survives |
|---|---|---|
| Create from scratch, default image (API, then first exec) | 4.3 s + 0.49 s | — |
| Create from a custom image (`node:22-bookworm-slim`, first pull) | 10.9 s | — |
| Install the pinned `claude` 2.1.347 and `codex` 0.177.4 (npm) | 9.8 s (the default image already ships older ones: 2.1.286 and 0.159.2) | — |
| Checkpoint | 1.6 s | Disk and services |
| **Fork from that checkpoint, to first exec** | **1.3–1.8 s API + 4.0 s boot = 5.4 s** | The checkpoint's disk |
| Warm resume from suspend (CLI exec round trip; a hot exec is 0.6 s) | 1.9–2.2 s | Disk, memory, tmpfs, processes (same PID, uptime continued) |
| Cold start (after `stop --cold`) | 2.9 s, guest uptime 1.8 s | Disk only: tmpfs and processes gone |
| Idle to sleep | 30 s after the last exec, keep-awake hold or URL connection; services do not count | — |

Against Machines on the fixture (§7): stopped to ready was 6.0–7.2 s, and first create 29–46 s. Sideboard's own start (~5 s on one shared CPU) still adds to every Sprite figure, on 8 vCPUs instead of 1.

### 21.9 Billing, spend limits, usage and events (questions 7 and 8)

**Billing model, controlled run** (10 minutes, both Sprites held awake, 8 vCPU / 8 GB each):

| Sprite | CPU-seconds | Memory GB-h | Storage writes |
|---|---|---|---|
| `sbsp-busy`: two cores spinning | 1,052 | 0.060 | — |
| `sbsp-idle`: awake, nothing running | 4.8 | 0.055 | ~80 a minute |

- **CPU is billed on use, not wall clock or provisioned vCPUs.** Fly: "Cumulative CPU usage measured by cpu.stat | $0.0385 / CPU-hour" ([pricing](https://fly.io/pricing.md)). The $0.07 figure on some pages is the rate before the 2026-10-01 price cut.
- **Memory is billed on use**, about 380 MB for an idle default Sprite ("billed on the memory the Sprite's VM uses, including its kernel", up to 16 GB).
- **Storage requests matter.** An awake, idle Sprite made **~80 storage writes a minute** (minute buckets from `/v1/usage/{sprite}?interval=1m`). At $0.005 per 1,000 that is ~$0.024 an hour, three times its memory. A sleeping Sprite made about 1 a minute.

**Spend limits.**
- `PUT /v1/sprites/{name} {"spend_limit":{"amount_cents":1}}` returned 200.
- The busy Sprite cold-stopped **3.3 minutes later**, while still held awake (`status: cold`, `stop_reason: spend_limit`, `month_spend_cents: 2`).
- Then exec returned an error, and start returned 403 `sprite_spend_limit_reached` ("an org admin can raise the limit … Otherwise, it can start again on January 1").
- **The host's prefix token cannot raise or remove a limit (403).** It also **cannot set one**: a `spend_limit` in a create body was silently dropped (`amount_cents: null`).
- So per-Sprite hard caps exist only where the person's org login set them. No per-org limit is documented.

**Usage and events.**
- **`GET /v1/usage?start=…&group_by=sprite`** (or `/v1/usage/{sprite}`, `interval` down to `1m`) reports `cpu_time_sec`, `reserved_memory_byte_sec`, storage bytes and requests, network bytes and `last_recorded_at`. It lags by about a minute, and the newest bucket is `partial`. It needs `usage.read`, which a prefix token cannot have alongside its prefix (403 `resource_unspecified`), so the host holds a separate usage token.
- **A long range answers 502 (measured 2026-12-27).** From the month's start it failed every time, after 5 to 10 s; one day answered in 0.3 s, and days add up to the whole. So the host reads a day at a time, with `end`, and keeps the days that ended over a day ago (`sprites/usage-windows.ts`). While the usage cannot be read no lease is renewed, and no Mac is told the cloud could continue its work (§25.3).
- **`GET /v1/sprites/{name}/changefeed`** streams the whole record on every change (`running`, `suspended`, `cold`, `deleting`, `sprite_deleted`), with a heartbeat every 15 s and at most 1 hour per connection. **A prefix token can follow its own Sprites' feeds** (200). It cannot follow the org feed (403).
- The record also carries `last_start {at_ms, from, resumed}` and `last_running_at`. There is no runtime field and no webhook.

**What replaces S2's metering (T3):**
- The budget moves from machine-hours to **dollars**: `/v1/usage` per Sprite × list price. The host meters every 60 s, and a usage row older than 5 minutes counts as unknown (S2's "unknown is treated as running").
- **Admission** stays the host's: running count, reservations, sizes and creates per hour. The org's `running_limit` (10) is a platform ceiling above it, so `stack.toml` refuses a `max_running` over 10 on Sprites.
- **The lease has two independent stops** (revised, finding 6).
  - **The platform's:** the host renews a 5-minute keep-awake hold each minute while the budget allows, and stops renewing on a gap. With no session open, the platform sleeps the Sprite within 30 s.
  - **The workspace's own:** an exec session, a shell or an inbound URL connection also keeps a Sprite awake, so the S2a watchdog stays. It holds the host's signed lease and, when the lease runs out, kills every process and calls `stop --cold` through the root-only socket.
  - **Measured with a positive control** (second review): a streaming exec session from outside printed a heartbeat every second, and 74 heartbeats arrived through 02:01:31, the lease's expiry. The watchdog logged "02:01:31 lease expired; stopping cold". The Sprite was `cold` at 02:01:33, and the session's stream ended there with `control_plane_unavailable`. It stayed `cold` at every 5 s poll for the next 2 min 20 s, and nothing woke it (§21.18).
- **Hard caps.** No restricted token can set a spend limit:
  - one in the body of a create or a fork is dropped (measured both);
  - `PUT` gets 403;
  - a fork does not inherit the template's limit (measured `null`).

  So the Mac sets a per-Sprite `spend_limit` on each workspace at `deploy` and at every `status` or `sync` (`[sprites] spend_limit_cents`, default $20; it does not depend on `max_running`), and a compromised host cannot lift it. Workspaces made since the last Mac sync have none from Fly. Their bound is the self-stop lease above, plus the fork token's `max_sprites`, and, since 2026-12-28, the same amount held by the host from its usage reading (§25.3, "a message to an idle chat").
- **The bound** (§2.4): while the host is honest, overrun is at most `max_running` × (hold length + 30 s + one metering lag) of use. A compromised host is bounded by `max_sprites` on its token (creates), the org running limit, and the spend limits that exist. T3b narrows but stays.

### 21.10 Checkpoints and stored state (question 9)

- **Deletable:**
  - `sprite checkpoint delete v1` → ✓; list → "No checkpoints found"; restore v1 → 404 `checkpoint_not_found`.
  - Docs: `DELETE /v1/sprites/{name}/checkpoints/{id}` (204). "a cold-stopped Sprite answers `vm_not_running`; start it first". **Measured otherwise:** deleting a cold Sprite's checkpoint answered 204 and **started the Sprite**. Parallel deletes on one Sprite got 409 `operation in progress`, and sequential ones took 0.64–1.0 s each. Lock's order follows from this (§21.3) "Its checkpoints are deleted with it" when the Sprite is deleted.
  - Listing checkpoints of a suspended Sprite returned 500 twice in the spike, and worked once it was awake.
- **Retention:** "The last 100 for each Sprite". There is no setting and no automatic checkpoints in Sprites 2.
- **Contents:** "the filesystem and services, not memory". The **suspend image** (memory) is stored too ("Cold storage covers everything a Sprite keeps on disk, including its checkpoints and any saved suspend image").

**The rule "no credential on snapshotted storage" (T4c, T6e) on Sprites:**
- Checkpoints can be deleted, so the §7 compromise for Machines (no snapshots through S3, then 1-day retention) is replaced. A tainted Sprite is never checkpointed by the host, and any checkpoint found on it (the agent could have made one before the nftables drops, or through a bug) is deleted at every stop and at archive.
- The suspend image is the real risk. Once API keys are Connectors, nothing credential-bearing is in an untainted Sprite's memory, so it may suspend. A tainted Sprite never suspends (§21.3).
- **Not documented, so stated as accepted:** whether Fly keeps backups of deleted checkpoints or suspend images, and for how long.

### 21.11 Limits and status (question 10), and the spike record

- **Region:** `iad` only ("You can't choose a region yet"). The cloud host should run in `iad` too.
- **Org caps** from `GET /v1/sprites`: `running_limit: 10`, `warm_limit: 10`. Docs give 10 creates a minute, 32 exec sessions per Sprite, exec 10 minutes at most, and 30 checkpoint, restore or fork operations a minute.
- **Size:** 8 vCPU / 8 GB / 100 GB by default (`memory_mode: dynamic`). Up to 16 vCPU / 32 GB. Size changes apply at the next cold start.
- **Status:** GA 2026-12-15. The Go SDK v2 is in beta. **"Sprites 2 isn't covered by our SOC 2 report or our EU data processing terms yet."**
- **Docs:** they contradict each other on the default idle action, when idle settings apply, default RAM, suspend with a policy, whether the standalone CLI works with Sprites 2 (it did), and custom images being gated (they were not).

**The spike** (2026-12-15, ~00:24–01:20 UTC):
- **Created:**
  - Sprites `sbsp-a`, `sbsp-tok-1`, `sbsp-busy`, `sbsp-busy-2`, `sbsp-idle`, `sbsp-t6pn`, `sbsp-tpub`, `sbsp-gold`, `sbsp-fork1`, `sbsp-fork2`, `sbsp-img`;
  - Fly apps `sbfx-sp-host` (shared IPv4) and `sbfx-sp-net` (custom network `sbfx-sp-cn`), one shared-cpu-1x 256 MB Machine each;
  - one Fly connector (WireGuard peer `sprites-47e94f6d1ea7`);
  - one `custom_api` connector, with a canary credential;
  - three app-scoped Fly deploy tokens (1–2 h);
  - minted Sprites child tokens (5–15 min, each revoked);
  - the CLI's org token ("Sprite SDK Token").
- **Spend: about 6 cents at list price.**
  - Sprites: $0.056 from `/v1/usage` across all 11 Sprites (CPU $0.017, memory $0.017, storage writes $0.023).
  - The two Machines: about 59 machine-minutes of shared-cpu-1x 256 MB, about $0.003. The shared IPv4 is free.
  - Fly's invoice is authoritative, and credits may cover it.
- **Teardown, verified:**
  - every Sprite destroyed (`GET /v1/sprites`: none, `running: 0`);
  - both connectors deleted (`connections: []`), and the `sprites-47e94f6d1ea7` WireGuard peer is gone from `fly wireguard list` (the three peers left are the person's own interactive ones, untouched);
  - all three deploy tokens revoked, then both `sbfx-` apps destroyed, so `personal` lists the same three apps as before;
  - every minted child token revoked, then the CLI's org token revoked (the next call got 401), and the CLI logged out.

### 21.12 Threat-model deltas

| ID | On Machines (§2.2) | On Sprites |
|---|---|---|
| T2 | Custom 6PN, nftables on both sides, credentials on 8791, no Fly credential on a machine | **Stronger isolation, different shape.** No 6PN at all: a microVM with no inbound from other Sprites ("no ambient access"), and private addresses refused by the platform (§21.5). The host's endpoint is public (T6 row). Credentials on every request and no Fly credential on a workspace still hold. S2 checks 1, 3 and 5 become platform guarantees we still test (§21.13) |
| T2b | A local root drops its own outbound rules; B's inbound drop and the 8791 credential still hold | **Narrower.** Root can drop our nftables, but not the platform policy, which lives on the host. Root then reaches only what the project's policy allows, plus the control surface (§21.7) |
| T3 | App-scoped deploy token, 90 days; admission; time from Machines events; in-machine lease | **Better.** Two restricted tokens with nested prefixes and a usage token (§21.3), none with Connector, token, label, config or spend-limit power, and instant revoke. The fork token cannot run code anywhere; the host token cannot reach the template. The budget is in dollars from `/v1/usage`. Shutdown is the platform's keep-awake expiry **and** the in-VM self-stop lease. Per-Sprite spend limits are set from the Mac, and the host cannot lift them (§21.9) |
| T3b | A compromised host spends up to Fly's limits | **Narrowed:** bounded by the fork token's `max_sprites`, the org running limit and the Mac-set spend limits. Not closed: a workspace made since the last Mac sync has no limit, and no org-wide limit is documented. A compromised host can also hold exec sessions open past the self-stop lease, by restarting processes over exec |
| T3c | The token can exec into machines | Same: `exec` and `fs` are needed for per-boot tokens and recovery |
| T3d | Deploy tokens can add WireGuard peers | **Gone for workspaces with (b).** No Fly token is given to Sprites. Measured: an app-scoped deploy token was enough for Sprites to add an org WireGuard peer, so (a) would revive it |
| T3e | `/.fly/api` reaches the Machines API without a token | **Replaced by T3f** |
| **T3f (new)** | — | **The Sprites control surface in the VM** (`/.sprite/api.sock` 0666 and `http://sprite.internal`) lets any uid suspend, stop or checkpoint its Sprite, add automations or hold it awake. **S2.** Owner: the supervisor (socket 0600 and hidden, nftables drops for every uid but root and `sbgw` with `ct original daddr`, and the `sbgw` route that forwards only allowed `/v1/gateway/` paths). Measured closed for `agent`, `sideboard` and `egress` (§21.5). It cannot change policy or reach other Sprites |
| T4 | Keys in env until S4; S4 swaps placeholders at the host | **S4 becomes mostly platform for API keys:** Connectors keep keys off the VM, deny by default, with ~0.5 s revoke. GitHub and MCP remain ours. Preview's four conditions still apply to anything raw |
| T4b | Exfiltration through allowed hosts | **Accepted: the web is open** (§2.5). Path and method rules still apply to the GitHub and Connector routes |
| T4c | Real values persist on the live volume; no snapshots, no suspend | **Snapshots become deletable**, so a tainted Sprite's checkpoints are deleted at every stop and archive. Suspend is refused for tainted Sprites, as before. A checkpoint keeps the rootfs only: tmpfs, `/dev/shm` and processes are gone (measured). Machine tokens, launch bearers and per-boot keys live only there, are dead at the host once the Sprite stops or suspends, and are re-keyed at every start (§21.3). Fly's backups of deleted checkpoints are not documented: accepted |
| T6 | Outbound only, no public ports | **One public HTTPS route** that speaks only WebSocket upgrade then pinned TLS. Nothing secret in the outer layer. Pre-auth rate limits. Accepted: unauthenticated DoS (§21.4) |
| T6b | Fly can read everything | **Wider:** Fly's egress proxy sees the plaintext of all workspace HTTPS, and Connectors hold the API keys. Still Fly. **And** Sprites 2 is outside Fly's SOC 2 report and EU DPA, which people who need either should know before using cloud workspaces |
| T6e | Machines snapshots cannot be deleted | Checkpoints can. The suspend image is the remaining stored memory (§21.10) |
| T9 | Router binds each connection to one machine; source address as a second factor | **Router binding unchanged.** The source-address factor is replaced by a per-boot Ed25519 key generated in the workspace's tmpfs, read and pinned by the host over the Sprites exec API, and presented as the TLS client certificate inside the pinned TLS. A machine token is valid only on its own machine's pinned key: B's valid token over A's key gets 401 (measured, §21.3) |
| **T14 (new)** | — | **The always-on Sprite URL.** It cannot be disabled ("The default `http` service … cannot be deleted"). It is private by default: 401 and no wake for strangers, and org admins (or a token with `proxy`) can reach port 8080. **S2:** every `status` checks `url_settings.auth == "sprite"` and `private_access == "admins"`. The host's token has no `proxy`. The supervisor drops inbound to 8080 from outside the VM, so an agent's dev server on 8080 is not served there |
| **T15 (new)** | — | **Platform maturity.** GA on 2026-12-15, `iad` only, docs that contradict each other, and behaviour that differs from them (suspend with a policy). **S2:** every platform guarantee this design leans on is a fixture check, not a doc quote (§21.13) |

### 21.13 S2 and S4 checklists on Sprites

"Platform" means Sprites enforces it and the fixture only confirms it. "Ours" means we still build it. "Changed" means the check is reworded. Every row runs on a Sprites fixture (`scripts/cloud-sec/sprites-fixture.sh`, the successor to `fly-fixture.sh`, with `sbsp-` names) before the preview switch.

**S2:**

| # | On Sprites | Evidence so far |
|---|---|---|
| 1 No lateral movement | **Platform**, changed: from A, as `agent` and root, B's Sprite has no address to reach. `B.sprite.internal` with no service grant is refused, and private ranges fail | §21.5: private and `fdaa::` addresses fail; docs: "no ambient access" |
| 2 Host only on its route, never directly by the agent | **Changed:** the host's public route serves only the upgrade (404 otherwise). As `agent`, a direct connection to the host's name is dropped by nftables, and through the proxy it is refused. MCP without a bearer gets 401. **B's valid machine token presented on A's channel (authenticated by A's pinned per-boot key) gets 401** and is audited; so does a token on an unpinned key or with no client key. The wording keeps its intent: a source address is replaced by the key the channel proved | Ours. The mechanism was measured locally (§21.3) |
| 3 No route to Fly's API | **Ours:** `_api.internal` is not a public name, and there is no `/.fly/api`. `api.machines.dev` and the Sprites API are public hosts under `allow *`; a workspace holds no Fly or Sprites token unless one is in its files or env (until 2026-12-24 the policy refused both names) | §21.5 |
| 4 Spawn interception | Ours, unchanged, plus a search for `fm2_` (Sprites tokens) | — |
| 5 Custom network | **Replaced by** "the probe Sprite cannot reach the host except through the public route, and cannot reach another Sprite" | §21.4, §21.5 |
| 6 Least-privilege token | **Changed:** the host's token gets 403 on Sprites outside its prefix, on Connectors, on tokens and on spend limits | §21.1 row 4: measured 403 for each |
| 7 Caps | Ours: admission, sizes and creates per hour. Plus the token's `max_sprites` refusal (403 `sprite_create_limit`, measured) | Partly measured |
| 8 Open web, transparent | **Platform plus ours:** public hosts are reached through our proxy (curl, and Node `fetch` with the platform CA), and our proxy logs each; raw TCP, SSH and other ports are dropped for `agent`. A `--resolve` to another address reached the named host, tried only as root, outside our proxy and firewall | §21.5: measured on one Sprite with the shipped proxy and firewall, without a host or audit delivery (2026-12-25); the full fixture not rerun |
| 9 DNS the one exception | **Platform:** every resolver is answered by the platform. Ours: uid separation on the stub | §21.5 |
| 10 Firewall cannot be changed | Ours, unchanged (our nftables). Plus: the guest cannot change the platform policy (403) | §21.5 |
| 11, 12 Router binding, surface | Ours, unchanged, over the new transport | — |
| 13 Recovery | **Changed:** the host re-clones (a fork of the template plus the pushed branch), with what was lost recorded. A checkpoint recovery is check 16 in S4, from the Mac | §21.8 |
| 14 Revoke reaches a running turn | Ours, plus deleting a Connector: next call refused within 1 s (measured 0.56 s) | §21.6 |
| 15 Lock with machines | **Changed:** with 3 running workspaces holding checkpoints, every one is `cold` within 30 s per the changefeed, with checkpoints deleted one at a time first under a 15 s budget. Stopped workspaces are not woken. Gateway calls then fail | §21.3: 5 deletes + stop = 5.5 s |
| 16 What is recoverable | **Changed:** checkpoint lists are empty after revoke, archive and Lock for every tainted Sprite (the invariant: deleted before every stop). A checkpoint fork of an untainted one contains no machine token, launch bearer, per-boot key or harness login (those live only in tmpfs and memory). Swap is off. No credential appears in the journal | §21.3: tmpfs, `/dev/shm` and processes absent from a checkpoint fork |
| 17 No suspend with real credentials | **Unchanged in intent.** As `agent`, `sideboard` and `egress`, every suspend and checkpoint path fails: `POST http://sprite.internal/v1/self/stop` and `/checkpoint` directly, `/.sprite/api.sock`, and the same paths through the `sbgw` gateway route (with traversal and encoding variants). The Sprite stays `running` and its checkpoint count does not change. Idle goes to `warm`, never to suspend (template `auto_idle: "warm"`) | §21.5: measured for all three uids |
| 18 Private and reserved ranges | Ours: the proxy refuses them. The platform also refuses them as address rules (measured) | §2.5, §21.5 |
| 19 The workspace authenticates the host first | Ours, unchanged: the pinned TLS inside the WebSocket. An impostor behind the same name gets no byte | §21.4: the pin check ran on both paths |
| 20 No allowlist | Ours; the platform policy is `allow *` (§21.5) | `allow *` measured on one Sprite (2026-12-25, §21.5) |
| 21 Token lifetime | **Changed:** the host's Sprites tokens expire within 90 days, and rotation revokes the old ones (401 at once, measured) | §21.1 row 4 |
| 22, 25, 29 Concurrent and slow starts | Ours, unchanged, against Sprite states | — |
| 23, 24 Budget crossing, emergency stop | **Changed:** in dollars from `/v1/usage`, within one metering interval plus the usage lag (about 1 minute) | §21.9 |
| 26 Time across restarts | **Changed:** usage is read from Fly for the gap, and needs no host events | §21.9 |
| 27 Leases without the host | **Changed:** with the host frozen, **and with an exec session held open from outside**, the in-VM lease stops the Sprite cold within one watchdog interval of expiry. With no session open, the platform also sleeps it within hold + 30 s. Plus a spend-limit stop where the Mac set one (measured 3.3 min) | §21.18: heartbeat every second until expiry, `cold` 2 s later, still `cold` 2 min 20 s later |
| 28, 31 WireGuard | **Gone with (b)**, except: `status` flags any `sprites-*` WireGuard peer in the org | §21.4 |
| 30 Missing event history | **Changed:** a stale or missing usage row blocks renewal | §21.9 |
| 32–39 | Ours, unchanged (host, relay and journal logic) | — |
| **40 (new) Control surface** | As `agent`, `sideboard` and `egress`, every route in §21.7 fails, directly, over the socket and through the `sbgw` route, while the gateway route still serves the allowed Connector. Also after a cold start, because the rules are reinstalled at boot | §21.5 |
| **41 (new) URL posture** | `url_settings.auth` is `sprite`, an unauthenticated request gets 401 and does not wake the Sprite, and nothing outside answers on 8080 | §21.1 row 5 |

**S4:**

| # | On Sprites |
|---|---|
| 1 Only placeholders on the machine | **Platform** for Connector keys: the key is never in the VM. Ours: the spawn dump and `gcore` still search for real canaries |
| 2 No swap off-host | **Platform:** a connector sends its key only to its stored origin |
| 3 A placeholder is worth nothing elsewhere | Ours: only the bound host's route swaps it |
| 4 GitHub scope, merge rules | **Ours**, on the host (§21.6) |
| 5 Rotation without restart | **Platform:** replace the connector's token, and the next call uses it |
| 6 `egress = "none"` | **Platform:** `deny *` plus the gateway, which the policy does not govern |
| 7 Only the approved field | **Requirement changes for Connector keys.** S4 check 7 assumed a swap of an exact placeholder. The gateway instead **injects** its one credential into its configured location on every request a permitted Sprite sends through that connection, whatever the agent put there, and strips `Authorization` and `Cookie` (measured). A placeholder in the query or body is passed unchanged and is not a credential. The platform guarantees what check 7 protected: the real value goes only to the connector's origin, in one location. The reworded check: the real value is in no request field except the configured one, and placeholder-anywhere does not change that. **Unchanged (ours) for GitHub on the host** |
| 8 Authority binding | **Platform** for connectors (fixed origin). Ours for GitHub |
| 9 Redirects | **Platform, measured against an allowed endpoint that redirects:** `/redirect-to` (allowed) returned `302` with `location: https://example.com/` unchanged; following it was a new request outside the gateway with no credential, refused by policy (the allowlist policy of that run). A same-origin redirect was also returned unchanged |
| 10, 11, 13, 14 Merge bound to head and target; immediate merges only | **Ours**, unchanged |
| 12 Suspend after S4 | **Changed:** an untainted Sprite whose keys are all connectors may suspend. One with a raw or per-machine login may not |
| 15, 17, 18 Taint | Ours, unchanged, with the disk marker, the host ledger and the empty-checkpoint invariant in place of Machines metadata (restricted tokens cannot set labels) |
| 16 Snapshot recovery | **Changed:** from the Mac, with a recovery token for that one workspace (§21.3). Its checkpoint is forked into `<workspace>-r<n>`, the host adopts it, and the checkout, `.context/` and chat store are intact with no canary in them. The same token is refused on the template and on another workspace, and the host's tokens cannot fork it. Measured for the token (§21.3) |

### 21.14 Cost on Sprites

Rates read 2026-12-15 ([pricing](https://fly.io/pricing.md), [Sprites overview](https://docs.fly.io/sprites/sprites-2/overview.md)): CPU $0.0385 per CPU-hour **used**; memory $0.021875 per GB-hour **used**; hot storage $0.50 per GB-month while awake; cold storage $0.02 per GB-month; $0.005 per 1,000 storage writes; "Sprites bandwidth isn't metered today".

| Line | Basis | $ |
|---|---|---|
| Cloud host | A Machine in `iad` (§10). **On a Sprite (§21.24, §21.24c): $12–16 a month** ($12.19 quiet, $13.89–15.79 with setup); `cloud plan` quotes it for a Sprites stack | 2.34 / month |
| Kept workspace, asleep | ~3 GB cold at $0.02, plus ~1 write a minute (measured) | ~0.28 / month |
| Workspace awake, idle | Measured: ~0.3 CPU-s a minute, ~380 MB, ~80 writes a minute | ~0.032 / hour |
| Workspace awake, working | Assumed 0.5 vCPU busy and 1.5 GB average, plus the measured writes | ~0.076 / hour |
| Egress | Not metered | 0 |

Same scenarios as §10 (idle: 3 kept, asleep; active: 5 kept, 100 awake-hours):

| People | Idle (Machines §10) | Idle (Sprites) | Active (Machines §10) | Active (Sprites, 0.032–0.076/h) |
|---|---|---|---|---|
| 1 | $8.19 | $3.18 | $16.16 | $6.94–$11.34 |
| 5 | $40.95 | $15.90 | $80.80 | $34.70–$56.70 |
| 25 | $204.75 | $79.50 | $404.00 | $173.50–$283.50 |

- **At rest Sprites are much cheaper**: there is no 10 GB volume and no rootfs to pay for.
- **Awake, they are close to a shared-cpu-4x Machine** ($0.0367/h). Light use is cheaper; a build-heavy hour on several cores is dearer, but runs on 8 vCPUs instead of 4 shared ones.
- **Storage writes are the largest idle-awake line** and grow with workload. The fixture measures a real agent turn before this table is final.
- **The spike itself:** see §21.11.

### 21.15 Does the Machines provider stay?

**Recommendation: keep `WorkspacePool` for Machines through S5, behind `provider = "machines"`, then remove it unless Sprites fail a check.**
- **For keeping it, for now:** Sprites 2 went GA the day of this spike. It runs only in `iad`, sits outside SOC 2 and the EU DPA, and its docs disagree with each other and with what it does. Machines passed the S2 fixture (#609). If a Sprites fixture check fails on a platform guarantee, Machines is the fallback without new design work.
- **For removing it after S5:** two isolation stacks (6PN, `/.fly/api`, volume snapshots against Sprites policy, control socket, checkpoints) double every security check and every fixture. Nobody should run the weaker one by choice: on Machines the agent's HTTPS is not inspected, but the network, snapshot and token story is weaker (T3d, T6e).
- **The cloud host stays a Machine either way.**
- **`stack.toml`:** `provider = "fly"` becomes `[workspaces] provider = "sprites"` (the default) or `"machines"`. A `[sprites]` table holds the org slug, `max_sprites` and the default per-Sprite spend limit. `[fly]` keeps the host's org and region.

### 21.16 What phase 1 builds first

1. The host's public upgrade route (§21.4), with per-boot keys pinned through exec and machine tokens bound to them (§21.3).
2. `SpritesPool` (`create` = fork of the template, `start` plus a hold, `stop {cold}`, `destroy`, `usage`, changefeed), with the token from `deploy`.
3. The supervisor on Sprites: `sb-rekey`, `swapoff`, the socket and namespace, nftables drops with `ct original daddr`, the `sbgw` gateway route, the self-stop watchdog, and an inbound drop on 8080.
4. The Sprites fixture, running §21.13's S2 rows, before the preview switch.
5. Connectors for API keys (S4), then GitHub and MCP as today.

### 21.17 Design review round (2026-12-15)

The design review of #611 agreed with the public pinned transport, and requested changes in the details. Each finding was settled in the sections above, with a second live spike where evidence was needed.

| # | Finding | Resolution | Where |
|---|---|---|---|
| 1 | The host token could not provision workspaces as designed | **Confirmed live with the exact proposed token.** Fork from `<stack>-tpl-` (outside its prefix): 403 `sprite_name_prefix`. Labels: 403 even with `update` ("this token cannot choose sprite labels"). Idle config: 403 ("cannot update a sprite's provider parameters"). Policy replace needed `update`. **Keep-awake did not need full access** (200 with the prefix token). Redesigned: a template inside `<stack>-ws-`; a **fork token** that can only fork that one template and create under `<stack>-ws-`; a **host token** under `<stack>-ws-w-` that cannot reach the template; project scope by name; idle config and base policy inherited from the template. Each token's blast radius is in the table | §21.3 |
| 2 | The firewall blocked the Connector gateway | A fourth uid, `sbgw`, runs a path-allowlisting forwarder to `sprite.internal`. Every other uid is dropped from it (`ct original`, both DNAT targets). **Measured:** `agent`, `sideboard` and `egress` reach the gateway through the route, and none can suspend, checkpoint or hold the Sprite awake: directly, over the socket, or through the route (including traversal and encoding variants). The Sprite stayed `running`. S2 check 17 keeps its intent, and check 40 covers the route | §21.5, §21.7 |
| 3 | Cross-workspace authentication without a source address | Machine tokens are bound to a per-boot Ed25519 key, generated in tmpfs, read and pinned by the host over the Sprites exec API, and presented as the TLS client certificate inside the pinned TLS. **Measured** with the router's TLS stack: B's valid token over A's key gets 401. S2 check 2 keeps its intent, with the source address replaced by the proved key | §21.3, §21.4 |
| 4 | Token delivery and suspend | Nothing is delivered by `fs/write`, which starts a stopped Sprite (measured). Keys are generated inside at every start and re-keyed on resume. Pins, tokens and launch bearers die at the host on any stop or suspend. **Measured what a platform checkpoint captures:** the rootfs only (`/home`, `/var/tmp`). Not `/run` tmpfs, `/dev/shm` or processes. Swap is a separate device and is turned off. `sudo` command lines land in the persistent journal, so no value rides on argv. Idle goes to `warm`, never to suspend: a warm stop cleared tmpfs and processes (measured), and forks inherit `auto_idle: "warm"` from the template (measured) | §21.3 |
| 5 | Lock could not delete checkpoints after a cold stop | Lock deletes a running Sprite's checkpoints **first**, one at a time (parallel got 409), within a 15 s budget, then stops it cold: 5 deletes + stop = 5.5 s. **Measured otherwise than the docs:** deleting a cold Sprite's checkpoint answered 204 and **started** it, so Lock never touches stopped Sprites. Tainted Sprites keep no checkpoints when stopped (an invariant) | §21.3, §21.10 |
| 6 | Keep-awake expiry did not bound spend | The in-VM self-stop lease stays as an independent stop. **Measured** (corrected in the second round, §21.18: the first run's session had failed to start): with the host gone and a session proven live by a 1 s heartbeat up to the lease's expiry, the Sprite went `cold` 2 s later and stayed cold for the next 2 minutes. A spend limit "at creation" is not possible for a restricted token: dropped on create and on fork, 403 on `PUT`, not inherited from the template (all measured). So limits come from the Mac at the next sync, and the gap until then is stated in T3b | §21.3, §21.9, §21.12 |
| 7 | S4 claims | The gateway **injects** on every permitted request rather than swapping an exact placeholder. It also overwrote a wrong agent value and stripped `Authorization` and `Cookie`, and a placeholder in the query or body passed unchanged. S4 check 7 is reworded for Connector keys, and is unchanged for GitHub on the host. **Redirect re-run against an allowed endpoint that redirects:** the 302 came back unchanged, and the next hop carried no credential | §21.6, §21.13 |
| 8 | The spike's stream authenticated in the outer header | Recorded: the 720 s run sent its canary token in the outer upgrade header, and again inside. It shows the pinned stream survives both proxies, not the final inner-only authentication, which checks 2 and 19 test | §21.4 |

**The second spike** (2026-12-15, ~01:23–01:45 UTC):
- `personal` / `matt-levine-454`, canaries only.
- Created:
  - templates `sbsp-tpl-r1` and `sbsp-ws-tpl-r1`;
  - workspaces `sbsp-ws-p1-a`, `sbsp-ws-p1-b`, `sbsp-ws-p1-c`, `sbsp-ws-w-p1-e`, `sbsp-ws-w-p1-g`, `sbsp-ws-w-p2-h`, `sbsp-ws-w-p1-k`, `sbsp-ws-w-p1-k2`, `sbsp-ws-w-p1-sl` and `sbsp-ws-w-p1-w`;
  - `sbsp-evil`, made with the fork token to show its blast radius;
  - one `custom_api` connector with a canary;
  - seven minted child tokens (each revoked after use), and the CLI's org token.
- **Spend:** $0.032 at list price by `/v1/usage` (CPU $0.002, memory $0.008, storage writes $0.023). Fly's invoice is authoritative.
- **Teardown, verified:**
  - every Sprite destroyed (`GET /v1/sprites`: none, `running: 0`);
  - the connector deleted (`connections: []`);
  - the CLI's org token revoked (the next call got 401, and children die with it), and the CLI logged out.
  - No Fly app, Machine, IP, WireGuard peer or Fly token was created in this round.

### 21.18 Second review round (2026-12-15)

The second review confirmed six findings resolved, and left two. Both are fixed above, with a third live spike.

**Finding 1: checkpoint recovery had no permission path.** §21.3's fork token may fork only the release template, but S4 check 16 forks a workspace's checkpoint. Neither of the host's tokens can do that, by design:
- the fork token got 403 `sprite_action_not_allowed (:fork)` on a workspace checkpoint;
- the host token got the same.

The host token's `restore` would not cover it either: an in-place restore got 403 `Forbidden` with it, and 200 with the org login. So checkpoint recovery runs **from the Mac**, with a token minted for that one workspace (§21.3, "Recovery"). The re-clone path stays on the host. Measured with the exact token, `{"name_prefix":"sbsp-ws-w-p1-aaaa01","max_sprites":1,"ttl":600,"sprites":{"sbsp-ws-w-p1-aaaa01":["fork"],"*":["create"]}}`:

| Request with the recovery token | Result |
|---|---|
| Fork the template `sbsp-ws-tpl-r2` | 403 `sprite_action_not_allowed (:fork), sprite_name_prefix` |
| Fork another workspace (`sbsp-ws-w-p1-aaaa02`), even into a name inside its own prefix | 403 `sprite_action_not_allowed (:fork), sprite_name_prefix` |
| Fork `aaaa01` into a name outside its prefix (`…aaaa03`) | 403 `sprite_name_prefix` |
| Read, exec or restore `aaaa01` | 403 each |
| **Fork `aaaa01`'s checkpoint into `sbsp-ws-w-p1-aaaa01-r1`** | **200** |
| A second fork | 403 `sprite_create_limit` |
| Mint a child | 403 "a token with a create limit cannot mint children" |
| *Afterwards, the host token:* exec on `…aaaa01-r1` | 200, and the output was `aaaa01`'s own work (`work-of-aaaa01`), not the template's or `aaaa02`'s |

**Finding 6: the active-session test needed a positive control.** The first run's "session" never started (`failed to start sprite command … 404`). The re-run:
1. forked a fresh workspace from the template (`auto_idle: "warm"`);
2. installed the root watchdog with a 75 s lease that nobody renewed;
3. held no keep-awake;
4. opened a streaming exec session from outside that printed a heartbeat every second;
5. logged each heartbeat's arrival and the Sprite's status every ~5 s, through expiry and for two more minutes.

The saved log, abridged (times UTC; 27 status polls after the stop, all `cold`):

```text
02:00:13.144 install the watchdog (root) with a 75 s lease that nobody renews
watchdog pid 54; lease expires at 02:01:31
02:00:17.618 open the exec session (streaming, 1 s heartbeat, 10 min timeout); no keep-awake renewal from here on
02:00:18.037 {"data":"hb 1 02:00:17\n","type":"stdout"}
02:00:23.062 status=running heartbeats=6 last: recv 02:00:22.047 hb 5 (guest 02:00:21)
  … one heartbeat a second …
02:01:27.752 status=running heartbeats=71 last: recv 02:01:27.429 hb 70 (guest 02:01:27)
02:01:30.445 {"data":"hb 73 02:01:30\n","type":"stdout"}
02:01:31.454 {"data":"hb 74 02:01:31\n","type":"stdout"}
02:01:33.029 {"error":{"code":"control_plane_unavailable","details":{"id":"sbsp-ws-w-p1-lease"},…},"type":"error"}
02:01:33.051 SESSION STREAM ENDED
02:01:33.334 status=cold heartbeats=75 last: recv 02:01:31.454 hb 74 (guest 02:01:31)
  … status=cold at every poll …
02:03:53.743 status=cold heartbeats=75 last: recv 02:01:31.454 hb 74 (guest 02:01:31)
== watchdog log (read only after the 2-minute window, because reading it wakes the Sprite):
02:01:31 lease expired (exp 1797386491); stopping cold
{"accepted":"stop","mode":"cold","wake_after_ms":null}
```

- The session was live up to the lease's expiry: heartbeat 74 at 02:01:31.
- The self-stop cold-stopped the Sprite within 2 s, which ended the session.
- It stayed `cold` for 2 min 20 s.
- The full log is attached to #611.

**The third spike** (2026-12-15, ~02:00–02:10 UTC):
- `personal` / `matt-levine-454`, canaries only.
- Created:
  - the template `sbsp-ws-tpl-r2`;
  - workspaces `sbsp-ws-w-p1-aaaa01`, `sbsp-ws-w-p1-aaaa02` and `sbsp-ws-w-p1-lease`;
  - the recovered `sbsp-ws-w-p1-aaaa01-r1`;
  - three minted child tokens (each revoked).
- **Spend:** $0.0096 at list price by `/v1/usage` (CPU $0.0003, memory $0.0006, storage writes $0.0087).
- **Teardown, verified:**
  - every Sprite destroyed (`GET /v1/sprites`: none, `running: 0`), and no connections;
  - every org token revoked.
- **Stray tokens, caught and revoked.** After an earlier `sprite logout`, each `sprite org auth` minted an org token server-side but saved nothing locally, so five unused "Sprite SDK Token"s were left active (`last_used: null`).
  - A token minted directly through `POST /v1/organizations/{org}/tokens` with the Fly login listed and revoked all five, then revoked itself; the next call got 401.
  - `deploy` and `rotate` must list and revoke by id the tokens they mint, and `status` should flag unexpected org tokens.

### 21.19 SP-a, as built: the provider core (phase 2)

Code: `cloud/sprites/` and three small hooks in the host. Checklist: `scripts/cloud-sec/sp-checks.mjs`, run by `checks.mjs --slice spa` in CI's `cloud-sec` job. Tests are tagged `(SP check S2-2, …)`, and every row that needs a real org reads "partial (needs Sprites)" until the fixture (phase 3) answers it.

- **The API.**
  - `SpritesApi` (`sprites-api.ts`) is one client per token. `SpritesHttp` speaks the measured shapes: snake_case records, NDJSON for exec, fork, stop and checkpoint, and both error styles.
  - `mintOrgToken` mints an org token from the Fly login (`Authorization: FlyV1 …`) without the CLI's local state (§21.18).
- **The fake** (`testing/fake-sprites.ts`, served over HTTP by `fake-sprites-http.ts`) enforces the measured limits:
  - name prefixes on both ends of a fork;
  - per-Sprite actions and the create budget (forks count, and a budgeted token cannot mint);
  - no labels, idle config, spend limits, token listing or in-place restore for restricted tokens;
  - forks start `cold` and inherit labels, config and policy, not the spend limit;
  - exec, `fs/write`, keep-awake and **deleting a checkpoint of a stopped Sprite** all start it (measured 204, not the docs' `vm_not_running`), and parallel deletes get 409;
  - idle goes `warm` or `suspended`, and warm and cold stops clear tmpfs.
- **Names and tokens** (`naming.ts`, `provision.ts`): §21.3's layout and the four token specs.
  - `ensureTemplate` builds `<stack>-ws-tpl-<release>` with the org login: `auto_idle: "warm"`, a deny-by-default policy, and one checkpoint commented `release <release>`.
  - `mintStackTokens` mints the fork, host and usage tokens.
- **Compute** (`sprites-workspaces.ts`): `SpritesWorkspaceApi` implements the pool's `WorkspaceFlyApi` seam. Admission, reservations, caps, leases and `opId`-idempotent creates stay one implementation.
  - **Create** forks the template with the fork token into `<stack>-ws-w-<proj8>-<id10>`. `<id10>` comes from the `opId`, so a retry finds the Sprite by name even without the host's records.
  - It writes only the host's pin and `workspace.json` to `/var/lib/sideboard/boot`, and **drops the machine token from `files`**.
  - Every other call uses the host token. Metadata the platform will not hold lives on the host (`sprites-meta.ts`).
  - The Sprite's own disk stands in for a volume.
- **The per-boot pin** (`boot-key.ts`, `pin-hooks.ts`):
  - **Every start:** forget the old pin, hold the Sprite awake, run `sideboard-rekey` as root over exec, and pin the printed key and token hash. A malformed answer, or one for another Sprite, pins nothing and stops the Sprite.
  - **Every stop or destroy** first forgets the pin (a dead token hash, `bootKey: null`), closes the control channel and ends the machine's launch bearers.
- **The router** (`router.ts`): asks for, but does not require, a client certificate. A row with `bootKey` (Sprites) is served only on a channel whose client key equals it. `acceptStream` runs the router's TLS on a stream from the public route.
- **The transport.**
  - `public-route.ts` accepts only `GET /v1/ws` upgrades, rate-limits per source and globally before upgrading, and caps open streams.
  - `connectPinned` gains `outerUrl` (the outer WebSocket, which carries no credential) and `clientSecretKey` (the boot key as the TLS client certificate).
  - `STACK_PROTOCOL` is 2, and `WorkspaceBoot.hostUrl` names the route.
- **Leases:** each issued lease renews the Sprite's keep-awake hold for its length plus 30 s (`renewHold`). A withheld lease renews nothing, so the platform sleeps the Sprite.
- **`serve --cloud`** (`serve-sprites.ts`):
  - It reads `SIDEBOARD_CLOUD_SPRITES` (no secrets) and the host and fork tokens, which are removed from the environment like the other secrets.
  - It runs the pool with per-boot keys, keeps the router's TLS listener on loopback, and opens the public route.
- **Not in SP-a:**
  - the workspace image's `sideboard-rekey`, the supervisor, `sbgw`, nftables and the self-stop lease (SP-b);
  - dollars from `/v1/usage`, changefeed-driven invalidation (a resume this host did not start), Connectors, Lock, recovery from the Mac, and the token audit (SP-c).
  - Until SP-c, metering uses the transitions this host made or saw, reconciled with each Sprite's `last_start`.

### 21.20 SP-b, as built: the workspace inside a Sprite (phase 2)

Code: `cloud/workspace/` (the in-VM half) and `cloud/sprites/egress.ts` and `template-setup.ts` (the host and deploy half). Checklist: `checks.mjs --slice spb`.

- **The template** (`template-setup.ts`) is the Sprites counterpart of the workspace Dockerfile. `deploy` runs it as root on the release template before its checkpoint:
  - it checks the bundle's pinned SHA-256 first, then installs nftables;
  - it makes uids `sideboard` 10001, `agent` 10002, `egress` 10003 and **`sbgw` 10004**, with group `sbsvc` for sideboard and egress;
  - it unpacks `/app`, adds the `sideboard-run` user and `strace`, adds the two sudo rules (the agent helper as `agent`, the run-folder helper as root), runs that rule once as uid `sideboard` (a template where it does not work fails the deploy), and adds the root-owned `sideboard-rekey` and supervisor wrappers;
  - it registers the Sprite service `sideboard`, which starts the supervisor as root on every wake.
- **The supervisor** (`sprites-supervisor.ts`, with its system calls behind `Sys`, `sprites-sys.ts`), in order, failing closed:
  1. `swapoff -a`.
  2. It reads the platform's loopback listeners (`ss -Hltnu`) and its DNAT targets (`s2dial`, `s2fly`), refusing to start without the `sprite.internal` target to fence, and installs the firewall.
  3. It sets the control socket to 0600, and gives every service an empty tmpfs over `/.sprite`.
  4. It points `/etc/resolv.conf` at the stub. The host's route is resolved by root first, and services dial it by that address; the platform's proxy routes by name anyway.
  5. It waits for this boot's key (the host's rekey), then starts `egress`, `sbgw` (the gateway route) and the workspace host under their uids. `sbgw` has no group, so it cannot read the boot credentials.
  6. A new key restarts the services on it. With no valid lease signed by the pinned host key, it kills the services and runs `sprite-env stop --cold` through the root-only socket (finding 6).
- **The firewall** (`sprites-firewall.ts`):
  - `agent`: the stub, the proxy, the gateway route, and its own loopback;
  - `sideboard` and `egress`: the platform resolver and HTTPS, plus HTTP for `egress`;
  - `sbgw`: only `sprite.internal`, matched by the **original** tuple (`ct original ip daddr 198.18.0.0/15 ct original proto-dst 80`), because the platform DNATs it to `127.0.0.1:<dial>` before the filter hook;
  - every service uid: nothing in `198.18.0.0/15`, `fdaa::/16`, or on any loopback listener the platform had at boot (its resolver on 127.0.0.1:53, the `s2dial` and `s2fly` targets, others);
  - root: unrestricted, because the Sprite's disk is NBD served to root;
  - input: loopback and replies only, so the default `http` service routes the URL to nothing (T14).

  Tests evaluate the generated rules with `testing/nft-eval.ts`, which reads exactly this subset of nft and throws on anything else. Writing those tests caught a real bug in a first draft: `tcp dport 80` on the `sbgw` rule, which never matches after the DNAT.
- **The gateway route** (`gateway-route.ts`, uid `sbgw`, 127.10.0.2:80): it forwards `/v1/gateway/<provider>/<id>/…` for the project's connections only, with `Host: sprite.internal`. It refuses everything else before `sprite.internal`: control paths, `/v1/gateway/list`, any `%`, backslash, `//`, `.` or `..` segment, and another connection id.
- **`sideboard-rekey`** (`rekey.ts`): it refuses unless the boot dir is tmpfs (by `/proc/self/mounts`), writes the key and token 0640 root:`sbsvc` by rename (the key last), and prints only the public key and the token's hash.
- **The platform policy** (`egress.ts`): set by the host token at create, before the first start.
  - One rule, `allow *` (§21.5). Until 2026-12-24: the project's allowlist and the host's route as domain rules, then `deny *`.
  - No address rules, and `.internal` names stay with our proxy.
  - The fake refuses private addresses as the API does.
- **The workspace entry** reads Sprites boot files from disk and this boot's key and token from tmpfs. It dials the route with the boot key as its client certificate, and `service.js gateway` runs the route.
- **Needs a real Sprite** (phase 3): every row marked "partial (needs Sprites)" in the `spb` table.

### 21.21 SP-c, as built: money and safety (phase 2)

Code: `cloud/sprites/` (connectors, cost, changefeed, Mac-side operations), `cloud/host/pool-cost.ts`, `cloud/cli/deploy-sprites.ts`, and `stack.toml`'s provider. Checklist: `checks.mjs --slice spc`.

- **The stack root (a correction to the first draft).** Revoking a root revokes everything minted from it (§21.18), so a `deploy` that revoked its own org token would have killed the host's tokens. `deploy` mints a **stack root** from the Fly login and mints the fork, host and usage tokens as its children. It keeps only the root's id (`state.json` → `stack.sprites.root`) and drops its value.
  - Lock and `destroy` revoke that id, which ends every stack token at once.
  - A redeploy revokes the previous root only after the host restarts on the new tokens.
  - A failed run revokes its own root.
- **`deploy --workspaces` on Sprites** (`deploy-sprites.ts`):
  - It uploads the workspace bundle in parts and checks its SHA-256 before the template script runs, then builds the template.
  - It mints the tokens and gives the host its one route (flyctl: a shared IPv4, and 443 with TLS and HTTP to 8080). It then sets the host's secrets (three tokens and the non-secret `SIDEBOARD_CLOUD_SPRITES`) and restarts the host.
  - Last, it applies spend limits and audits org tokens.
  - The bundle is the release's own, or the one `SIDEBOARD_SPRITES_BUNDLE` names (§9.3, *Sprites bundles*). `status` re-applies limits with a short-lived org token that it revokes, flags unexpected org tokens, a workspace URL that is not `sprite`/`admins` (T14) and any `sprites-*` WireGuard peer, and accepts the shared route IP as the host's one public address.
- **Connectors for API keys** (`connectors.ts`):
  - The Mac makes one `custom_api` connection per project and kind (Anthropic: `x-api-key`; OpenAI: `Authorization: Bearer`). **Corrected in phase 3:** its access policy is the project's label (`sprite_labels`), not a name prefix, and the project's workspaces fork a labeled project template (§21.22).
  - The host decorates each launch env: the vendor's base URL becomes the gateway route (`http://127.10.0.2/v1/gateway/custom_api/<id>`), the key becomes a placeholder, and the raw value is withheld.
  - `WorkspaceBoot.gateway` tells `sbgw` which connections to forward.
  - The fake gateway injects, strips `Authorization` and `Cookie`, sends only to the stored origin, refuses another project's Sprite, and never follows a redirect, as measured.
- **The dollar budget** (`cost.ts`, `pool-cost.ts`): `/v1/usage` with the usage token, priced at §21.14's list rates across every Sprite under `<stack>-ws-`, with 80% and 100% as in §2.4. A reading older than 5 minutes for a running workspace, or a failed read, renews no lease.
- **Pins follow the platform** (`changefeed.ts`): each workspace's changefeed is followed, with reconnects. A Sprite that goes warm, cold or suspended without this host forgets its pin.
- **Lock's order** (`sprites-workspaces.ts`): before any cold stop, a running tainted Sprite's checkpoints are deleted one at a time within 15 s. A stopped Sprite is never touched, because a delete would start it.
- **Recovery from the Mac** (`mac-ops.ts`): `recoverFromCheckpoint` mints the one-workspace token, forks into `<name>-rNN` and revokes the token. The host cannot mint one.
- **`stack.toml`**: `[workspaces] provider` is `"sprites"` for a new stack. A file without the key keeps `"machines"`, so an upgrade never switches a running stack. `[sprites]` holds `org` (the Sprites org slug, not the Fly org's), `max_sprites` and `spend_limit_cents`; `[limits] max_monthly_cents` is the dollar budget.
- **Not built (stated in the `spc` table):**
  - suspend after S4 (12);
  - S4's taint migration (15, 17, 18).

  Each is not built for any provider yet. (S4's GitHub App and merge rules, rows 4, 10, 11, 13 and 14, were built on 2026-12-24: §16.)
- **Assumed, and corrected by the fixture (§21.22):** replacing a connection's credential is `PUT /v1/oauth/connections/custom_api/{id}` with `access_token` **and** `access_policy`. The generic `PUT /v1/oauth/connections/{id}` answers 200 and keeps the old key.

### 21.22 Phase 3: the checklist on real Sprites (2026-12-16)

`scripts/cloud-sec/sprites-fixture.sh` (`up`, `run`, `down`, `all`, with `down` in an `EXIT` trap) runs S2's checks remapped to Sprites and S4's Connector rows against a real Sprites org. Everything is named `sbsp-<hex>`, and only canaries go in.

- **What `up` builds:**
  - a stack root org token, minted from the person's Fly login;
  - the release template, built from this commit's workspace bundle (`apps/workspace`'s build stage, linux/amd64);
  - project `/a`'s labeled project template;
  - the fork, host and usage tokens, as children of the root;
  - one `custom_api` connector for `/a`, holding a canary and pointed at `postman-echo.com`, so the checks can read what the gateway sent;
  - the cloud host on a Fly machine (`testing/sprites-fixture-host.ts`: core's host, Sprites pool, router and public route), behind Fly's TLS edge on 443. Its only secrets are the three tokens.
- **What `run` does** (`testing/sprites-fixture-checks.ts`):
  - It drives the host through a control API, reached only by Machines exec, and probes inside the workspaces as `root`, `agent`, `sideboard` and `egress`.
  - It stops itself at $2.50 of the stack's usage.
  - Two fixture-only conveniences, both stated in the row's note:
    - S2-23 adds an offset to the real `/v1/usage` reading, so a whole-cent budget can be crossed within one run.
    - The S2-2 probe is bundled into a Sprite.
- **What `down` does:**
  - destroys every `sbsp-` Sprite and app;
  - deletes every `sbsp` connector;
  - revokes every `sbsp fixture` org token, verifying with a fresh one that is revoked last;
  - revokes the app's deploy token;
  - fails unless the org then lists none of them. A destroyed Sprite once stayed in the list for more than 90 s, so `down` polls for up to 180 s.
- **Results** go to `scripts/cloud-sec/sprites-results.json`. `sp-checks.mjs` reads them, so a row with a Sprites half stops reading "partial (needs Sprites)" only on a recorded pass.

**What the real platform showed that the fake did not.** Each item is fixed in SP-c's phase 3 commit. Each fix has a test that fails without it (mutation-checked), and the fake now enforces the measured rule.

1. **sudo is sudo-rs** (Ubuntu 26.04 on Sprites, node 26, x86_64). It refuses the `syslog` setting, so the template's sudoers line failed `visudo`. It is dropped on Sprites.
2. **The service's `sudo` resets the environment**, so `SPRITE_NAME` never reached the supervisor. The wrapper now takes it from the hostname, which a Sprite boots with as its name.
3. **The Sprite kernel has no nftables `log` expression** (ENOENT on load). One `log` rule kept the whole ruleset, and so every service, from starting. Drops are counted instead.
4. **The Sprites supervisor lacked the Machines supervisor's layout:**
   - the lease directory that `sideboard` writes;
   - the store, checkout and home directories;
   - the taint marker;
   - the creds tmpfs.

   Without the lease directory, every Sprite would have stopped itself five minutes after boot. The layout now runs after the firewall and before any service.
5. **A service that exited restarted all of them hundreds of times a second.** The restart's own kills each triggered another restart, until `spawn` failed with EMFILE and crashed the supervisor. Restarts now carry a generation and back off to 30 s. A spawn error now counts as an exit.
6. **The boot files were unreadable to the host service:**
   - `rekey` left the boot directory `root:root 0750`. It is now `root:sbsvc 0750`.
   - The gateway route read the machine token without needing it. It now reads `workspace.json` only, and `sbgw` has no `sbsvc` group, so it cannot read the token.
7. **`/etc/resolv.conf` is a link to the platform's per-boot `/.fly/run/resolv.conf`.** Writing the stub through the link erased the platform resolver's address for that boot.
   - The supervisor now replaces the link.
   - It and the gateway route resolve through the platform resolver (`127.0.0.1`), never through the stub.
8. **The outer dial's fixed address failed under Node's default family autoselection.** Its custom `lookup` ignored `all: true`, which gave "Invalid IP address: undefined".
9. **The Sprite's egress proxy terminates TLS with `CN=Sprite egress CA`.** The platform names that CA in `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE` and `GIT_SSL_CAINFO` for its own commands. Our clean service env and `sudo` dropped them, so the host's outer `wss://` failed. The services and each harness now get them.
10. **A connector's `name_prefix` covers names, and no restricted token may create or fork under a covered name.** Measured with tokens whose prefix was wider than, and equal to, the policy's: 403 `this_token_cannot_choose_a_sprite_name_covered_by_a_grant_or_access_policy`. So §21.6's design would have let the host make no workspace for any project with a key. **Decided:**
    - Connectors use `access_policy.sprite_labels: ["<stack>-p-<proj8>"]` only. A label-only policy covers no name (measured).
    - The Mac (org login) forks the release template into the **project template** `<stack>-ws-tpl-<release>-<proj8>`, labels it, checkpoints it and stops it cold (`provision.ts ensureProjectTemplate`).
    - That project's workspaces fork it and inherit the label. A restricted-token fork of a labeled template keeps the label, the gateway then injects, and an unlabeled Sprite gets 403 "sprite is missing required labels" (all measured).
    - The fork token lists each project template **by name**. Keys in a token's `sprites` map must name existing Sprites: a glob got 400 `unknown_sprite`.
    - So adding a project's first key means: the Mac makes its project template, mints a new fork token, and sets it on the host (a host restart). **Not built yet:** `deploy` and the Mac's approval flow do not call this. The fixture provisions it directly, and the host reads `projectTemplates` from `SIDEBOARD_CLOUD_SPRITES`.
11. **`sprite.internal` is a fake-IP name.** The platform's dialer behind 198.18.0.0/15 resets any connection to an address its resolver has not just handed out for that name. By IP: reset. After a lookup: served, still 20 s later.
    - `sbgw` now resolves the name through the platform resolver (cached 10 s) and forwards only to an answer inside 198.18.0.0/15.
    - The firewall lets `sbgw` reach the platform resolver, and nothing else new.
12. **Rotating a connector's key** is `PUT /v1/oauth/connections/custom_api/{id}` with `access_token` and `access_policy`. The generic `PUT /v1/oauth/connections/{id}` answers 200 and keeps the old key, and both refuse a body without `access_policy` (400). The next call after the right `PUT` carried the new canary.
13. **An exec request lived only as long as the client's 120 s default**, which cut a template setup short. Its request timeout now follows the command's own.
14. **`GET /v1/tokens` lists root tokens only.** A child's revocation is checked by its 401.
15. **A fresh host refuses creates until a device has attested this boot and the pool has reconciled with the platform** ("your cloud host is reconciling with Fly"). This is product behaviour (§19.1 R4). The fixture waits for it.

Two fixture bugs were fixed on the way. Neither is a product finding:

- **A probe script ran `nft flush ruleset` as root.** Root may, so it wiped that Sprite's tables, ours and the platform's DNAT for `sprite.internal`. That run's later rows were discarded, and the flush now runs as `agent` only.
- **A `grep` for the machine token found the probe script that held it.**

**Results of the final run** (`sprites-fixture.sh all`):
30 of 30 rows with a Sprites half passed on stack `sbsp-01ab19`, in 8 minutes of checks. Every row the slices own now reads `pass` in the `spc` table. No row reads "partial (needs Sprites)".

These rows were measured with the egress allowlist, before the web was opened (§2.5). S2-1/S2-3 (`api.machines.dev` is now a public host), S2-8 (`example.org` is now reached) and S2-9 (every name is now answered) assert something else, and the `spc` table reads S2-3, S2-8 and S2-9 "partial (needs Sprites)" until the fixture runs again.

| Row | Measured on Sprites |
|---|---|
| boot | Both workspaces forked, rekeyed, pinned and connected through the public route behind Fly's edge, in 6.3 s and 5.7 s |
| S2-2 | From inside A, over A's pinned boot key: A's token got 200, and B's valid token got 401 ("channel key is not this machine's") |
| S2-1, S2-3 | As `agent` and as root: no route to B's internal URL, `_api.internal` or `api.machines.dev` |
| S2-5 | From an outside probe Sprite: the route answers only the upgrade (404 otherwise). The host's 6PN and Flycast names fail, and the workspace URL needs auth |
| S2-6, X-3 | Host token on the template: 403 `sprite_name_prefix`. Fork token reading A: 403. Host token on Connectors: 403 |
| S2-8 | As `agent`: npm 200, `example.org` refused, raw TCP to 1.1.1.1 dropped |
| S2-9 | As `agent`: an allowlisted name resolves to the sentinel; a random name gets ENOTFOUND; another resolver gets ECONNREFUSED |
| S2-10 | `agent`'s `nft flush` gets "Operation not permitted". Root's attempt to change the guest policy gets 403 `network_policy_read_only` |
| S2-13 | A's Sprite destroyed: the host re-cloned onto a new fork of its project template in 7 s, with no checkpoint |
| S2-15 | Lock with both workspaces running and holding a checkpoint each: both cold with no checkpoint within 3 s. The Mac's half deleted the connector |
| S2-16 | A fork of a running workspace's checkpoint holds no boot directory and no copy of the machine token |
| S2-17, S2-40 | As `agent`, `sideboard` and `egress`: `sprite.internal` stop and checkpoint, and the control socket, all fail. The gateway route refuses control paths (403 or dropped). A stayed running with no new checkpoint |
| S2-18 | An address rule with the host token: 400 `invalid_policy_address` |
| S2-19 | Every control channel closed, then an impostor key on the route for 30 s: 12 streams reached it, and 0 application bytes |
| S2-21 | The three tokens expired 90.0 days after mint. After Lock's Mac half, each got 401 |
| S2-23, S2-24 | Real `/v1/usage` (1.05¢) plus a stated 99¢ fixture offset against a 100¢ budget: both running workspaces cold at once |
| S2-26 | Host frozen 6 min: the meter read 0.535¢ before and 1.024¢ after, from `/v1/usage` alone |
| S2-27 | Host frozen (SIGSTOP), with an exec session held open on A from outside: A went cold after 294 s, as the session ended. B, with no session, also left running at 294 s |
| S2-28, S2-31 | No `sprites-*` WireGuard peer in the org |
| S2-41 | Workspace URL unauthenticated: 401; `sprite`/`admins` |
| S4-1, S4-7 | From A, as `agent` with the placeholder: the upstream got the canary in `x-api-key` and no placeholder. B (another project) was refused at the route. Unlabeled Sprites get 403 "sprite is missing required labels" from the gateway (measured separately) |
| S4-5 | Rotation through `PUT …/custom_api/{id}`: the next call carried the new canary |
| S4-9 | An allowed endpoint's 302 came back unchanged and was not followed |
| S4-16 | Recovery from the Mac: a one-workspace token forked A's checkpoint into `…-r01`, then was revoked. The host token reads the fork |

**Cost and teardown.** All of phase 3 cost 10.27¢ of Sprites usage at list prices (`/v1/usage`, every `sbsp-` Sprite since the first run): 13 stacks, the platform experiments and the probes. The Fly host machines added well under 1¢. The cap was $3. Every `down` was verified: no `sbsp-` Sprite, connector, `sbsp fixture` org token or app was left.

### 21.22a Review of the stack (2026-12-16): ten blockers, fixed

The review of #616 at `50997cdd` requested changes with ten blockers. Each is fixed on the stack. Each fix has a regression test on the production path that fails without it (mutation-checked), and the fake enforces any platform rule involved.

1. **Deploy rejected its own public route.** `exposeRoute` adds the 443 service, then `FlyHttp.restartMachine` refused any machine with services. Now `restartMachine(…, { allowSpritesRoute })`, which `convergeMachine` passes on a Sprites stack only, accepts exactly the route (`isSpritesRouteService`: TCP 443 with TLS and HTTP to 8080, nothing else). A Machines host, or any other service, is still refused. The fake Fly refuses the same way.
2. **Template setup blocked its own package installs.** `ensureTemplate` set the deny-all base before `apt-get`. It now applies `TEMPLATE_SETUP_POLICY` (`os-packages`, then deny) while `prepare` runs, and restores the base before the checkpoint. The fake models the preset.
   - The rerun then found the setup could also *pass* with no packages: `apt-get update && apt-get install` hid a failed update from `set -e`. The install is now its own retried step, and the setup checks that `nft`, `setpriv`, `visudo` and `sudo` exist.
3. **Fixture teardown could destroy another stack.** `sprites-fixture-down.ts` removes only this run's resources:
   - the Sprites under its random stack prefix;
   - its recorded connector;
   - the tokens that name its stack;
   - its own host app.

   `all` arms its `EXIT` trap only after a preflight (a Fly login, and no other run recorded). A finished `down` archives the run's state.
4. **Lock and destroy left Sprites credentials live.** `cli/sprites-mac.ts`:
   - The desktop's Lock (`MacCloudAgent.lockMyCloud`) now runs the Mac's half with the person's Fly login. It cold-stops running workspaces in Lock's order, deletes the stack's Connectors, and revokes the stack root, which ends the host, fork and usage tokens.
   - `destroy` destroys the stack's Sprites, Connectors and roots before local state goes.
   - Root ids move to `pendingRevoke` first, so a failure is retried.
   - **Limit:** a Lock from the phone ends the relay and host halves at once. The relay then forgets the cloud device, so the Mac never sees that Lock. The Sprites credentials end at the Mac's next Lock or `destroy`.
5. **Recovery assumed Machines.** Decided: `deploy --recover` **refuses on a Sprites stack**, before any relay, Fly or Sprites call. §18.5's fence-and-re-adopt is built on Machines labels and Fly tokens. On Sprites, a lost host is: Lock from the Mac (it revokes the root), then `deploy --workspaces`. Workspaces re-clone their pushed branches (S2-13), and a checkpoint is recovered from the Mac (S4-16).
6. **A late deploy error revoked the new root.** The cutover is `setSecrets`:
   - Before it, a failure revokes the run's own root.
   - After it, the new root is never revoked by `deploy`. The previous root waits in `pendingRevoke` until the host runs on the new tokens. Spend limits and the token audit are retried by `status`.
   - A test with this found a second bug: the new root was chosen as the newest with its description, which ties when two mints share a timestamp. It is now the one live root no earlier deploy recorded.
7. **Checkpoint cleanup could blow Lock's deadline.** `lock-order.ts`, which the host's pool and the Mac's Lock share, bounds every request by the budget's remainder (`capMs`) and always reaches the cold stop.
8. **A raised dollar budget left workspaces blocked.** Each reading reconciles machine-hours and dollars, and lifts this month's stop once both are under (`liftBudgetIfUnder`). The fixture's manual reset is gone.
9. **A failed real-Sprites check still passed CI.** Any result starting `FAIL`, `MISSING` or `INCOMPLETE`, `FAIL on Sprites: …` included, fails the `spc` table.
10. **The fixture overstated evidence.**
    - S2-15 now locks three running workspaces holding two checkpoints each. It requires a stopped fourth not to be woken, and runs the Mac's half through the production `lockSpritesStack`.
    - S2-27 requires B, with no session, to be asleep within hold + 30 s, and neither workspace to run again after the thaw.
    - The thaw check found a real one: `renewHold` called `keepAwake`, which starts a stopped Sprite. It now renews only a running one.
    - New rows X-5 (the template's policy after setup) and X-6 (the real host restarted with its route by `FlyHttp`) carry blockers 2 and 1 to real Sprites.

**The rerun on real Sprites** (`sprites-fixture.sh all`, stack `sbsp-df307b`): 32 of 32 rows passed, X-5 and X-6 included. Teardown was scoped and verified: none of the run's Sprites, connectors, tokens or app was left. Three earlier attempts were stopped by real faults, and each led to a fix:
- one by the template's silent install;
- one by the S2-23 check, stricter than §21.13's window (a real recorded failure, which the fixed table failed in CI as blocker 9 asks);
- one by a dropped exec stream, which broke S2-27's precondition, so the session now reopens.

The rows the review changed:

| Row | Measured on Sprites |
|---|---|
| S2-15 | Three running workspaces holding 2 checkpoints each: Lock answered in 81 ms, and all were cold with no checkpoint within 3 s. The stopped fourth was not woken. The Mac's Lock (`lockSpritesStack`) revoked the root and deleted the connector |
| S2-21 | After the Mac's Lock, the host, fork and usage tokens each got 401 |
| S2-23, S2-24 | Real `/v1/usage` (1.06¢) plus a stated 98.99¢ offset against a 100¢ budget: both running workspaces cold in 33 s. Raising the budget lifted the stop at the next reading, and a workspace woke |
| S2-27 | Host frozen, one exec session held on A with no gap: A cold at 289 s as its session ended. B, with no session, was also cold at 289 s. A minute after the thaw, both were still cold |
| S2-19 | Every control channel closed (0 still connected 1 s later), then an impostor for 30 s: 12 streams, 0 application bytes. All were back on the real host 6 s after it returned |
| X-5 | The template's setup ran its installs under the `os-packages` preset. Its policy after setup: `deny *` only |
| X-6 | The real host's services are exactly the route (TCP 443, TLS and HTTP, to 8080). `FlyHttp` refused a plain restart and restarted it with `allowSpritesRoute` |

**Spend:** 5.74¢ of Sprites usage for the review's reruns, from `/v1/usage` (four stacks, plus two probe Sprites for the install fault). The Fly host machines added well under 1¢. The cap was $2.

### 21.22b Second review (2026-12-16): three guarantees, and the notes

The second review found 9 of the 10 first-round fixes held. Every reverted fix failed its own test. Three guarantees were still lost:
- **#616, Lock then `destroy`** is fixed here.
- **#621, revoking one connector key** is in §21.23.
- **#621, Lock staying final for connectors** is in §21.23.

Each fix has a production-path test that fails without it.

- **Lock, then `destroy`.** Lock clears the live root, and `destroy` used to return early with no root, leaving the template and workspaces behind. Lock and `destroy` now act on any Sprites stack (`provider = "sprites"` and `sprites.org`), live root or not. Tested: the Mac's Lock, then `destroy`, leaves no Sprite.
- **Lock's order.** The Mac's Lock revokes the stack root first, so nothing the host held can start a workspace. Then it deletes the Connectors, then stops workspaces.
- **A Lock from the phone (accepted for preview, as the reviewer proposed).**
  - The host's signed Lock confirmation carries `macHalf: "sprites"`, and the phone's Lock result adds "Sprites tokens end when your Mac next connects."
  - When the Mac learns its cloud device was forgotten, it runs the Sprites half once (`forgottenFor`). It learns this from the relay's `forgotten` close, or from "not found" for a device it had bound.
  - `lockSpritesStack` is idempotent. Tested through a real phone Lock against the cloud stack.
- **Stack names** may not contain `-ws`, `-p-` or `-all`, the segments Sideboard appends, so no stack's prefix or label can cover another's. Both `stack.toml` parsing and `assertStackName` enforce it.
- **`--recover` on Sprites** now says: Lock from this Mac, `destroy`, then deploy again.
- **A missing fixture row fails CI.** A row the fixture must answer, with no recorded result, reads `MISSING on Sprites` in the `spc` table.
- **The rerun** (Lock's new order touches what S2-15 and S2-21 measured): `sprites-fixture.sh all` on stack `sbsp-b0dbf2`, $1 cap. 32/32 rows passed, and teardown was scoped and verified.
  - S2-15: three running workspaces cold with no checkpoint within 2 s.
  - S2-21: host, fork and usage tokens each got 401 after the Mac's Lock.
  - Two earlier attempts each led to a fix:
    - **A product gap.** The budget stop (S2-23) once missed §21.13's minute: a workspace re-cloned moments before had no usage row yet, so every reading failed closed as "stale". A Sprite started within the staleness window now counts as recorded, because its unrecorded spend is bounded by that window. Past it, a missing row still fails the reading. With the fix the stop landed in 1 s.
    - **A fixture race.** The host signalled ready before its control API listened.
  - **Spend:** 3.0¢ of Sprites usage across the three runs, plus under 1¢ of Fly.

### 21.23 SP-d: API keys as Connectors, wired (2026-12-16)

§21.22 item 10 decided label-scoped connectors with per-project templates. This wires that into the Mac's approval and into `deploy`. Code: `cli/sprites-connectors.ts`, `cli/deploy-sprites.ts`, `sprites/connectors.ts`, `sprites/provision.ts`, `mac-agent.ts`.

- **Labels.**
  - The release template carries the stack's label, `<stack>-all`. So does every fork of it: all of the stack's workspaces.
  - A project template carries `<stack>-all` and `<stack>-p-<proj8>`.
  - A key with no project goes to a connector requiring `<stack>-all`, so it reaches every workspace.
  - A project's key goes to a connector requiring the project's label, so it reaches only Sprites forked from that project's template.
  - When a project has its own connector for a kind, it uses that one instead of the stack's (`connectorsFor`).
- **Approval** (`MacCloudAgent.approve`), on a Sprites stack:
  - An approved `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` is never pushed to the host's vault. The Mac, with the person's Fly login, creates its `custom_api` connector, and records `{kind, id, key, revision}` under `state.json` → `stack.sprites.connectors`, by project. Any other key is pushed as before.
  - A new connector sets `needsDeploy`, and the approval message says to run `deploy --workspaces`.
  - A key whose value changes on the Mac is rotated in place on the next sync (`PUT …/custom_api/{id}`), with no deploy.
- **`deploy --workspaces`:**
  - Each project with a recorded connector gets its labeled project template (`ensureProjectTemplate`).
  - The fork token names each of those templates. Keys must be existing Sprites, so the token is minted after them.
  - The host's `SIDEBOARD_CLOUD_SPRITES` carries `connectors` (ids only) and `projectTemplates`.
  - The deploy clears `needsDeploy`.
  - The bundle is read only when the release's template is built, so a redeploy to add a key needs none.
- **Tested end to end against the fake** (`sprites-connect.test.ts`):
  - Through the agent's `approve`: the canary key is in the connector and in neither the vault nor `state.json`, and a changed value rotates on sync.
  - Through `deploy`, and the host's own parser and pool code: a `/repo/a` workspace forks its project's template and reaches its project's key and the stack's. A `/repo/b` workspace reaches only the stack's.
  - Mutation-checked: pushing every key, or minting the fork token without the project templates, fails them.
- **Not built:** the desktop does not run `deploy` itself after an approval, so the person runs `sideboard cloud deploy --workspaces`. Until then, that project's launches carry neither the key nor the connector's address.
- **Second review (#621).**
  - **One key, revoked on its own, from either device.** A connector key is a cloud secret with the item id `sprites:<connection id>`, version 1. A re-approved key is a new connection, so an old revoke never hides it.
    - The desktop lists recorded connectors in `cloudSecrets()`. The host lists them in `status` from its env (key names and projects only), so the phone sees them too.
    - Either device signs `revoke-secret`. The host withholds that connector from every launch at once.
    - The Mac deletes the connection with a short-lived org token (`DELETE …/connections/{id}`) and drops the record: at once when the desktop revokes, or, for a phone's revoke, when its poll syncs the log.
  - **Lock is final for connectors.**
    - The Mac's Lock deletes the stack's connectors and drops their records.
    - `connectSpritesKeys` refuses once the stack is locked, until a deploy clears the mark.
    - The sync path only rotates (`PUT`) a connector that is still live, and never creates one. Creating a connector takes an approval.
  - **"Also in my cloud"** routes connector keys to Sprites the same way approval does.
  - Each is tested through the agent and a real phone client against the cloud stack and the fake platform, and mutation-checked.
- **Third review (#621).**
  - **A phone's revoke ends running launches.** Even with the Mac offline, a revoked connector key now ends its project's running launches, exactly as a revoked vault key does: the host calls the workspace hook for every newly revoked connector item. Every later launch lacks the gateway address and the placeholder (`installSpritesConnectors`). Tested with a real phone revoke and the Mac offline.
  - **Lock and `destroy` match this stack's connector labels exactly:** `<stack>-all`, or `<stack>-p-` plus an 8-character project id (`isStackLabel`). A stack `foo` no longer catches `foo-p`'s connectors.

### 21.24 The cloud host on a Sprite (spike 2026-12-16, $0.06)

The question was whether the cloud host itself can run on a Sprite, reached by its workspaces through Sprites 2.0's Sprite-to-Sprite services rather than a public route (§21.4). A live spike answered five questions with `sbsp-` names, canary certificates and a $1 cap. Total spend: **$0.0625**. Teardown was verified: no Sprites, grants or connectors were left, and the spike's one org token was revoked last (the next call returned 401). The raw logs are in `.context/spike4/` on the Mac that ran it.

**Setup.**
- `sbsp-h1` was the host, with `auto_idle: false`. It ran:
  - an outbound service holding two WebSockets, a relay stand-in and an edge-tunnel stand-in;
  - a TCP service `link` on 8791, using TLS 1.3 with a pinned host certificate and a required client certificate checked against a per-workspace allowlist.
- `sbsp-r1` was a stand-in relay on its public URL.
- `sbsp-w1` was a workspace labelled `sbsp-ws`, the label granted `link`.
- `sbsp-w2` was labelled `sbsp-other`, with no grant.
- `sbsp-hx` (checkpoints) and `sbsp-hm` (a 0.5 GiB host) each answered one question.

**The answers.** All five hold, with the conditions below.

| # | Question | Answer | Evidence |
|---|---|---|---|
| 1 | Can the host stay running 24/7 holding the relay WebSocket and the edge tunnel? Cost? | **Yes, with `auto_idle: false`.** Over a 36-minute window with no exec, shell or inbound connection to it, every one-minute poll read `running`. Each WebSocket opened once, never reconnected, and carried 2,160 heartbeats; the worst gap was 1,047 ms against a 1 s heartbeat. No keep-awake lease or automation is needed. An outbound WebSocket alone does **not** keep a Sprite awake: `w2`, holding the same two through the egress proxy with the default idle mode, suspended within a minute. **Cost: about $12 a month** (below), against $2.34 for the Machine | 30 status polls; `host-out.log`, `relay.log`; `/v1/usage/{sprite}?interval=1m` |
| 2 | Can workspaces reach the host's service by label only, and nothing else? | **Yes.** `w1` (`sbsp-ws`) connects. `w2` and `r1` get ECONNRESET, and the host never sees the attempt. A TCP service cannot be made public (`url_settings` → 400 `public_service_not_http`). A grant admitting `sprite_public_internet` is accepted, but the service stays `internal` and its URL 404s. Only a full-access token can create a grant or set a label: a restricted token shaped like the host's got 403 on `POST /v1/service-grants` (`resource_unspecified`), 403 on choosing labels, and 403 on any call to a Sprite outside its prefix. Deleting the grant refused new connections within 3 s, and the host saw an open link close 1.4 s after the delete | `q2q3.txt`, `q2-token.txt`, `grant-revoke.txt` |
| 3 | Do the pinned TLS and the per-workspace key still work over it? | **Yes; the service is raw TCP end to end.** The client's SHA-256 pin matched the host's own certificate, not `CN=Sprite egress CA`. A wrong pin is refused by the client, and a rogue client certificate by the host. It works unchanged when the workspace's network policy is deny-all (`example.com` fails, the link works). The host sees every peer as `127.0.0.1`, so the client certificate is the **only** identity it gets, which §21.4's per-boot key already is | `q2q3.txt` |
| 4 | What happens to the host's always-on `*.sprites.app` URL? | **It stays, private, with nothing behind it.** The default `http` service cannot be deleted (409 `default_service_required`). With `auth: sprite` a stranger gets 302 to Sprites' sign-in. Made public as a test, it returned 502 because nothing listens on 8080, then it was restored. Every service also gets a per-service public URL (`https://<service>--<sprite>--default--<org>.sprites.app`); the TCP one 404s. Making a URL public is itself an org grant (`url-public-…`, source `sprite_public_internet`) | `q4.txt` |
| 5 | Can the host hold the vault safely, with no credential on snapshotted storage? | **Yes, if the host Sprite never has a checkpoint and never suspends. Both are enforceable and checkable.** A checkpoint holds the disk **and the service definitions, env included**: restoring one brought back a service env value that had since been rotated away. tmpfs and `/dev/shm` are not in a checkpoint. But tmpfs **survives a suspend**, so the suspend image (in cold storage) holds it. A cold stop clears it. No checkpoint is ever automatic: create, writes, suspend and cold stop made none, and only one made on request existed. That one was deleted on demand (204, then restore 404) | `q5.txt` |

**Other facts measured.**
- **The internal address** is `<service>--<sprite>--default.sprite.internal`, discovered with `sprite-env discover` or `GET /v1/sprites/{name}/discovery`. It resolves to `198.18.0.1`, the service proxy. The control API (`sprite.internal`) is `198.18.0.2`.
- **A grant needs an explicit `id`**; without one the API answers 400 `invalid_id`. Grants are org-wide. A target can be a built-in label, so `sprite.sprite:<name>` names exactly one Sprite; a grant targeting the host this way worked.
- **A held grant connection keeps the calling Sprite awake.** `w1` holding a pinned link stayed `running` for 31 minutes. When the link service stopped, it suspended within 30 s. A raw TCP connection with no TLS kept it awake too: the spike's host used Node's default handshake timeout and never closed it in 4 minutes. A warm stop through the API ended it at once, and the Sprite stayed stopped for the next 2 minutes.
- **`image_url` is fixed at creation**, so a host running a custom image would need a new Sprite, and a new identity key, at every upgrade. A bundle on the disk upgrades in place.
- **Cost.** Usage was read per minute; the CPU and memory lines are billed on use.

| Host Sprite | CPU | Memory in use | Storage writes | A month |
|---|---|---|---|---|
| Default size (8 vCPU, 8 GiB max), 38 min | 0.19 s a minute, $0.09 | 0.57 GiB, $9.15 | 13.4 a minute, $2.94 | **$12.19** |
| 1 vCPU, 0.5 GiB max, 17 min | 0.32 s a minute, $0.15 | 0.31 GiB, $4.89 | 36.8 a minute, $8.06 | **$13.10** |

  A smaller VM halved the memory but nearly tripled the writes, so it is not cheaper. The real host carries more than this toy load: a store, a journal and an audit log. The fixture measures it before §21.14 changes. **On Sprites the host goes from $2.34 to about $12–13 a month**, mostly memory.

**What it changes (SP-e).** The Sprites stack runs its host as a Sprite and loses its public route. The Machines stack is unchanged.

1. **The host Sprite is `<stack>-host`.**
   - The Mac creates it with the stack root, the person's own login: `auto_idle: false`, URL `sprite`/`admins`, and its own spend limit.
   - The name is outside `<stack>-ws-`. No stack token can therefore start, stop, exec into, checkpoint or suspend it, and nothing in the VM holds a token that can.
   - The host runs the same code as the image (`startCloudHostFromEnv`). It ships as the `apps/cloud-host` bundle, whose SHA-256 the Mac checks on the Sprite before anything runs, as the template does. Upgrade uploads the next bundle and restarts the service; `/data` stays.
2. **Setup, as root, at every boot.**
   - The host runs as uid `sideboard` 10001, as on the cloud host image, never `sprite`, which has passwordless sudo. (The first build used `sbhost` 10020; S3b's launcher and sudoers name `sideboard`, §21.24b.)
   - nftables drops `sideboard`'s and `connector`'s traffic to `198.18.0.0/15`: the control API could suspend or checkpoint the host. The rules are lost on a cold start, so the `link` service's root wrapper reinstalls them on every start, before it starts the host.
   - `/data` is 0700 `sideboard`.
3. **Credentials.**
   - The env that was Fly secrets is written by the Mac through the API to `/etc/sideboard/host.env` (0400 root), which the wrapper reads before dropping to `sideboard`.
   - That covers the vault key, the three Sprites tokens, the enrollment values and `SIDEBOARD_CLOUD_SPRITES`.
   - It is not in the service env, because the API returns that in plain text on `GET /services`, and a checkpoint holds both anyway.
   - The invariant: **the host Sprite has no checkpoint and is never suspended**, so no copy of `/data`, that file or tmpfs is at rest anywhere but the live disk.
4. **The link.**
   - The host's `link` service runs the host and has a TCP endpoint on 8791. The router listens there directly, with the same TLS 1.3, pinned identity, per-boot client key and `FIXED_SURFACE` as §21.4. It has no outer WebSocket, and its handshake timeout is 10 s.
   - The Mac creates one grant, `<stack>-link`, from `<stack>-all` (every workspace, §21.23) to `sprite.sprite:<stack>-host`.
   - The public route (`PublicRoute`, `exposeRoute`, Fly's `allowSpritesRoute`) is removed.
5. **The workspace.**
   - Its boot names `hostAddress` (`link--<stack>-host--default.sprite.internal`) instead of `hostUrl`.
   - nftables lets uids `sideboard` and `egress` reach `198.18.0.1` on TCP 8791 and nothing else in `198.18.0.0/15`; `agent` still reaches nothing there.
   - The network policy no longer lists the host's route.
   - This is a `stackProtocol` bump.
6. **Idle is host-driven.** A held link keeps a workspace awake, so the platform's idle sleep no longer stops a workspace whose hold has lapsed. Instead the host closes that workspace's channel and warm-stops it through the API, and code in the VM cannot block that. The platform's sleep still applies once the link is closed. The self-stop lease (§21.20) still covers a host that is gone. Spend limits still cap all of it.
7. **Lock.**
   - Lock deletes the `<stack>-link` grant first, which cuts every workspace's link within about 1.5 s.
   - Then it revokes the root, stops the workspaces as before, and deletes any host checkpoints (none are expected; any found are reported).
   - Last, it cold-stops the host, which clears its memory and tmpfs.
   - `destroy` deletes the host Sprite (disk and checkpoints) and the grant.
8. **`status` checks the host's posture**, each as its own problem line:
   - it has no checkpoints;
   - `auto_idle` is `false`;
   - its URL is `sprite`/`admins`;
   - its services are exactly `http` (nothing listening) and `link`;
   - the grants naming it are exactly `<stack>-link`. Any other, such as `sprite.exec` on the host, is flagged.

**Threat-model deltas.**
- **T6 goes back to "no public ports".** The host has no route from the internet. Its one service is internal TCP, reachable only by Sprites carrying `<stack>-all`. A grant and a label can be created only with a full-access token: the person's login, through the Mac.
- **T14 now covers the host's URL too.** It cannot be removed. It stays `sprite`/`admins`, with nothing on 8080.
- **New, T15: grants are org-wide.** Any full-access token in the org can grant itself `sprite.exec` or a service on the host. This is the same authority that could already exec into it. `status` flags any grant naming the host other than `<stack>-link`.
- **The host's egress is not proxied.** A Sprite with no network policy has no egress proxy and no egress CA (measured on the host Sprite, fixture run 2), so the relay, edge, Sprites API and GitHub see the host's own TLS. Fly runs the VM either way, and the relay channel's own end-to-end layer (§19.1) is above that TLS.
- **Residual: a platform re-home of an always-on Sprite was not observed.** If one used a suspend image, memory and tmpfs would be at rest for its duration. 36 minutes is not 24 hours; the fixture's host runs for the whole checklist.

### 21.24a SP-e, as built (#630)

Code: `sprites/host-sprite.ts` (setup, wrapper, launcher, env tool, grant, posture), `sprites/host-fly.ts` (the adapter), `cli/deploy-sprites.ts`, `cli/sprites-mac.ts`, `sprites/serve-sprites.ts`, `workspace/sprites-firewall.ts`, `workspace/sprites-supervisor.ts`, `workspace/entry.ts`.

- **Names.**
  - The host Sprite is `<stack>-host`, and its service is `link`.
  - The grant is `<stack>-link`, from `<stack>-all` to `sprite.sprite:<stack>-host`.
  - The address is `link--<stack>-host--default.sprite.internal`.
  - A stack name may no longer contain `--`, because the address splits on it.
- **One converge for both providers.**
  - `deploy`, `status`, `rotate vault-key` and `destroy` drive the host through `SpritesHostFly`, a `FlyApi` over the Sprite. The Machines host code path is unchanged.
  - A release's host "image" is `sideboard-cloud-host-bundle@sha256:<hex>`, the digest of the `apps/cloud-host` bundle (the release's own, or the one `SIDEBOARD_SPRITES_HOST_BUNDLE` names: §9.3, *Sprites bundles*). The adapter refuses a bundle with any other digest before it uploads anything.
  - The adapter holds one org token of its own, `sideboard <stack> host access #<nonce>`, revoked by id when the command ends (§21.24d). The token audits exempt only the sessions open in this process.
- **The host Sprite.**
  - Created with `auto_idle: false` and caps of 2 GiB and 2 vCPU (billed on use).
  - URL `sprite`/`admins`, no labels, and its own spend limit, sent in an update of its own: the API refuses a spend limit combined with any other field (400 `spend_limit_cannot_be_combined_with_other_fields`, fixture run 1).
  - The root wrapper reinstalls the firewall for `sideboard` and `connector`, closes the control socket, and makes `/etc/resolv.conf` a regular file, on every start.
  - The launcher drops to `sideboard` with no groups. It does not set no_new_privs, because S3b's launcher is reached through setuid `sudo`. It passes the egress CA paths only if they exist.
- **Credentials.**
  - The env file is `{version, env, secrets}`, 0400 root. A root-only tool changes it: `names`, `env`, or `apply` of a patch file, which it deletes on read. Values travel only from the Mac to the Sprite.
  - Nothing is ever put in a service env.
- **Reading services (changed by the platform, measured 2026-12-27).**
  - With `sprites-api-version: 2026-12-01`, `GET /services` is still `{data: {<name>: …}}`, but its entries no longer carry `runtime`. `listServices` reads each service's `runtime` from `GET /services/{name}`.
  - Without the header the list is an array of `{name, state: {status}}` with no description, endpoint or `http`; those come from the Sprite's record. Both shapes are parsed, and recorded responses are in `sprites-services.recorded.json`.
  - The CLI waits up to 300 s for the host to start, and says so while it waits.
- **The link.**
  - The router listens on `::`:8791 with a 10 s handshake timeout.
  - The supervisor resolves the link's name through the platform resolver, refuses to start unless the answer is in `198.18.0.0/15`, and lets `sideboard` and `egress` reach exactly that address on 8791 (`ct original`).
  - Workspace egress policies no longer list the host.
  - `stackProtocol` is 3.
- **Idle.** On Sprites the pool stops an idle workspace after stack.toml's `idle_stop`, which `deploy --workspaces` sends (§21.24c, §21.24d); an open link keeps a workspace awake, so the platform's sleep never comes.
- **Lock** deletes the grant, revokes the root, deletes the connectors, cold-stops the workspaces, then deletes every host checkpoint (running or not), checks none is left, and cold-stops the host. Each failure is reported and retried by the next Lock (§21.24d). `destroy` removes the grant and the host Sprite with the host app, only if it is the Sprite this Mac created.
- **Removed:** `PublicRoute`, `exposeRoute`, `allowSpritesRoute`/`isSpritesRouteService`, `hostUrl` in the boot and env, and the outer WebSocket in `connectPinned`.
- **The fake platform** models services (env in plain text, in checkpoints), org-only grants with explicit ids, built-in labels, links that keep their caller awake and end with their grant, `auto_idle: false`, and the spend-limit rule.

**Fixture (`sprites-fixture.sh`).** The harness (`testing/sprites-fixture-host.ts`) now runs on a real host Sprite. The production adapter deploys it, and the real setup, wrapper, firewall and env tool run it. The checks reach it through Sprites exec. X-6, the public route's restart, is gone. Rows H-1 to H-5 are new:

| Row | What the real run checks |
|---|---|
| H-1 | `hostPosture` is clean, and a stranger's GET of the host's URL is refused |
| H-2 | The host ran the whole run with no stop or wake and no checkpoint; its cost per hour |
| H-3 | The host runs as uid 10001 (`sideboard`; 10020 in runs 1–6). The env file is `400 root`, and the host's uid cannot read it or reach `sprite.internal`. No credential is in the services API's answer. The host's egress is recorded |
| H-4 | From a workspace, the router answers `sideboard` and `egress` and never `agent`. From a Sprite without the stack's label, the name resolves but the router never answers |
| H-5 | The Mac's Lock deleted the link grant and left the host cold |
| H-6 | The host Sprite is ready for S3b's launcher. The original sudo is setuid. `sideboard` and `connector` have no other groups. `resolv.conf` is a file. Root holds the five capability bits and can make a mount and pid namespace with a fresh `/proc`. Every mount can be remounted read-only. The connector uid reaches DNS and the internet but not `sprite.internal` (run 7 onward; in run 6 this row was the bubblewrap probe) |
| H-7 | S3b check 5, the start (run 9 onward): the shipped launcher (`apps/cloud-host/connector-launch.sh` from `main`, with #633), installed by the host's real setup, starts the shipped child as the host would (a driver as `sideboard` runs `sudo -n -C 4` with the IPC socket on fd 3). The child has only `PATH` and `CONNECTOR_IPC_FD=3`, only that socket open (0–2 are `/dev/null`), uid and gid `connector`, no groups, no capabilities, `no_new_privs` |
| H-8 | S3b check 5, the isolation, probed from the child's own root and cwd (`nsenter -r -w`): only `/dev` and `/tmp` writable; `.`, `/`, `/sys`, `/proc/sys` and the stacked `/run` refused; `/data`, `/.sprite` and `/etc/sideboard` empty; the vault canaries and the host's env file unreadable as `connector`; `/.sprite/api.sock` unreachable; the standard `/dev` nodes only; its own pid namespace; DNS and the internet reachable, `sprite.internal` not. The fail-closed case (a mount it cannot make read-only) stays in the Docker e2e, which can lay one out |

What the runs found, each fixed with a test that fails without the fix:
1. **Run 1:** the spend-limit rule above.
2. **Run 2:**
   - the host has no egress CA, so the launcher passes only paths that exist;
   - the harness's loopback relay needs `NODE_ENV=test`.
3. **Run 3:** a default Sprite has no `/usr/local/bin/node`, so the probe's name never resolved and its refusal proved nothing. A refusal now counts only after the name resolved to the service proxy.
4. **Run 4:** a bare TCP connect to the link succeeds from any Sprite, because the service proxy is local to the VM and resets an ungranted caller after accepting. "Reached" now means the router answered over HTTPS.

**Run 5 (`sbsp-242f41`, 2026-12-16): 36 of 36 rows pass on real Sprites, in 10 minutes of checks, for 1.75¢.** Teardown was verified: none of the run's Sprites, grants, connectors or tokens were left, and a final org-wide check found no Sprite, grant or connector. The only live token was the check's own, which it revoked.

| Row | Real Sprites |
|---|---|
| boot, S2-2 | Two workspaces up in under 7 s, pinned and connected through the grant. A's token on A's key got 200; B's valid token on A's key got 401 |
| S2-5 | From a Sprite without the stack's label, the link's name resolves (`198.18.0.1`), but TLS is reset (curl 35) and the router never answers. The host's URL gives 302 to sign-in, and its `http` service is unreachable |
| S2-19 | With an impostor on the link's port for 30 s: 12 streams and 0 application bytes. All workspaces were back on the real host 5.8 s after it returned |
| S2-27 | With the host frozen and their links open, A (with an exec session held from outside) and B (with none) both cold-stopped at about 287 s on their own leases, and stayed stopped after the thaw |
| S2-15 | Lock: three running workspaces were cold with no checkpoints within 3 s |
| H-1 | `hostPosture` was clean; a stranger's GET of the host's URL got 302 |
| H-2 | The host ran the whole run with no stop or wake and no checkpoint: 0.41¢ in 11 min, about $15.79 a month at that rate (this includes setup; the spike's quiet window gave $12.19) |
| H-3 | The host process ran as uid 10020. The env file was `400 root`, and `sbhost` got "Permission denied" reading it. `sbhost`'s request to `sprite.internal/checkpoint` timed out. No credential was in the services API's answer. Egress was direct |
| H-4 | From workspace A, the router answered `sideboard` and `egress` with 404 (an unknown path); `agent` timed out at the firewall. From the unlabelled Sprite: reset, as in S2-5 |
| H-5 | The Mac's Lock cut the link (the grant was gone) and left the host cold |

**The real host bundle on a Sprite.** The fixture runs its own harness bundle, so the `apps/cloud-host` bundle `deploy` installs (225 MB, from the image's build stage) was also loaded once on a throwaway Sprite with Node v26. It stopped at the config check (`SIDEBOARD_CLOUD_VAULT_KEY is required`), so every module loads. A full `deploy` against the real relay needs the person's approval on the Mac and is theirs to run.

**Spend for this change:** 6.25¢ for the spike and 5.91¢ for the five fixture runs (0.03, 0.92, 1.67, 1.54 and 1.75), plus under 0.1¢ for the bundle check: about 12.2¢ in all, at list prices.

### 21.24b The host Sprite and S3b's connector (2026-12-16)

S3b's connector child (#627: `apps/cloud-host/connector-launch.sh`, `cloud/host/connector-launch.ts`) is launched as root through one `sudo` rule. The launcher makes mount and pid namespaces with `unshare` and drops to uid `connector` with `setpriv`. It needs no user namespaces and no bubblewrap. The host Sprite provides what the cloud host image does (`sprites/host-sprite.ts`):

| S3b needs | The host Sprite |
|---|---|
| uid `sideboard` 10001 runs the host | Created by the setup; the launcher runs the host as `sideboard`, with no groups, from `/app/dist/index.js` |
| uid `connector` 10004:10004, home `/nonexistent`, `nologin`, no other groups | Created by the setup, which checks `id` gives `10004:10004:10004` |
| `/usr/local/bin/sideboard-connector-launch` 0755 root | Installed from the bundle's `connector-launch.sh` (`pnpm deploy` of `apps/cloud-host` carries it, measured) |
| `/etc/sudoers.d/sideboard-connector` 0440, the three lines | Written exactly, checked by `visudo -cf` before it replaces anything. A bundle without the launcher gets neither file |
| `/app/dist/connector-child.cjs` | In the bundle; the setup stops if the launcher is there but the child is not |
| `/usr/bin/sudo` setuid root | A Sprite's `/usr/bin/sudo` is **sudo-rs 0.2.13** (measured), which lacks `-C` and `closefrom_override`. The setup installs the original sudo (1.9.17) and selects it with `update-alternatives`, then checks both its version and the setuid bit. The platform's own rule (`sprite ALL=(ALL) NOPASSWD:ALL`) keeps working |
| No `no_new_privs` on the host | The host's launcher no longer sets it: setuid `sudo` would not elevate under it. The host's only sudo right is the one rule |
| `unshare`, `setpriv`, `mount`, `umount`, `mknod`, `awk`, `env`, `sh`, `node` | Checked by the setup. Nothing is installed at run time |
| `/tmp`, `/dev`, `/proc` and `/sys`; `/etc/resolv.conf` in the root filesystem | The mount points are checked. On a Sprite, `/etc/resolv.conf` is a **link into `/.fly/run`** (measured), which the launcher hides, so the wrapper replaces it with a copy at every boot |
| Root with CAP_SYS_ADMIN, MKNOD, SETUID, SETGID and SETPCAP; mount and pid namespaces; no seccomp or LSM in the way | Root in the Sprite's VM; fixture row H-6 checks the capability bits and makes a mount and pid namespace with a fresh `/proc` |
| Egress: relay HTTPS, ACME through the relay, the edge's WSS, and DNS | The host Sprite has no network policy, so egress is direct. The firewall drops `sideboard`'s and `connector`'s traffic to `198.18.0.0/15` (the control API and any service grant) and to the 6PN, and nothing else |

**Paths for S3b to hide in the child's namespace:**
- `/data`: the host's data, as on the image.
- `/etc/sideboard`: 0700 root, holding `host-env.json` (0400 root), the host's env with the vault key and the Sprites tokens.
- `/.sprite`: the Sprite's control socket `/.sprite/api.sock`, plus `bin` and `log`. The wrapper makes the socket 0600 root at every boot.
- `/.fly`: `AGENTS.md`, `bin`, `etc` and `run`, which holds the platform's `resolv.conf`.

The control API is also reachable over the network as `sprite.internal`. For the connector uid, the firewall refuses that.

**S3b check 5 on a real host Sprite (2026-12-16).**
- **Setup.** S3b's bundle from #627 was deployed by SP-e's adapter and set up in 131 s. The setup installed the launcher, the exact sudoers rule (`sudo -l` lists only it) and the child.
- **The probes.** The driver ran as `sideboard` exactly as `isolatedLauncher()` spawns the launcher, and the probes of `connector-isolation-e2e.test.ts` ran as root over the exec API.
- **As shipped, the launcher fails closed:** `writable mounts left: /run`.
  - A Sprite stacks two tmpfs mounts at `/run` (mount ids 42 and 46), and three proc mounts at `/proc`.
  - The remount loop works by path, so it reaches only the top `/run`. The hidden one stays `rw` in `/proc/self/mountinfo`, and the inventory refuses it.
  - **The change S3b needs:** the inventory judges only the visible (last-mounted) entry at each mount point. The hidden one cannot be reached by path.
- **With that one line changed** (on the test Sprite only, not in any product code), every probe passed:
  - the environment held only `PATH` and `CONNECTOR_IPC_FD=3`;
  - fd 3 was the only socket, and fds 0–2 were `/dev/null`;
  - uid and gid were 10004 four times each, with no groups, `NoNewPrivs` 1, and all capability sets zero;
  - the `/data` canaries were unreadable inside and outside the child's namespace, and so was `/etc/sideboard/host-env.json`;
  - `/.sprite/api.sock` was visible in the child's namespace but refused (EACCES). **S3b should still hide `/.sprite`**, as it does `/.fly`;
  - the visible writable mounts were only the child's own `/proc`, `/dev` and `/tmp`; `/data` and `/.fly` were empty tmpfs, and `/dev` held the six standard nodes;
  - the child's pid namespace held only itself;
  - DNS and the internet worked from the child (200), and `sprite.internal` did not (000);
  - a second launch with an unnamed mount exited 78, and the first child kept running;
  - `sudo` refused anything but the launcher with no arguments.
- **What the run found in SP-e, now fixed:**
  - The exec API refuses any argument over **8,192 bytes** (`invalid_argv`; measured, 8,192 runs and 8,193 fails), so the setup now goes through a file. The fake platform enforces the same limit.
  - The wrapper's DNAT rule sat in a `${DIAL:+…}` expansion, and the new uid set's braces ended it early. nft got a broken ruleset and `set -e` stopped the wrapper before the socket `chmod`, so the connector reached the control API and the socket. The rule is now built in a variable, and its test runs the wrapper through `/bin/sh` instead of a regex.

**Run 7 (`sbsp-217904`): 37 of 37 rows pass on real Sprites, for 1.74¢.** H-6 saw:
- sudo `1.9.17p2`, `-rwsr-xr-x`;
- `sideboard` 10001 and `connector` 10004, each with only its own group;
- `resolv.conf` a regular file;
- root's `CapEff` `000001ffffffffff`;
- a fresh pid namespace with 3 processes;
- every mount remounted read-only with 0 failures;
- the connector uid with internet 200, DNS working, and the control API at 000.

The host came up in 23 s.

The bubblewrap measurements from earlier the same day are not used: S3b runs as root and needs no user namespaces. One finding stays true for any future user-namespace sandbox. A user namespace cannot mount a fresh `/proc` on a Sprite while the platform's tmpfs over `/proc/sys/kernel/random/boot_id` is there.

### 21.24c Decisions: the host's cost, and idle stop (approved 2026-12-16)

**1. A Sprites stack's host is a Sprite, at about $12 a month instead of $2.34.**
- **Decision.** The host runs on `<stack>-host` with `auto_idle: false`. A Machines stack keeps its $2.34 Machine host.
- **What it costs.**
  - The spike's quiet window measured $12.19 a month, and the fixture runs measured $13.89–$19.39 with setup included.
  - About three quarters of it is memory in use (about 0.6 GiB, the VM included). Storage writes are about $3.
  - A smaller VM did not help: 0.5 GiB halved the memory and nearly tripled the writes ($13.10).
- **Why it is worth that:**
  - **No public listener.** On a Machine, a Sprites stack's host needed a public HTTPS route so its workspaces could reach it (§21.4). On a Sprite it has none: its one service is internal and reached through a grant only the person's login can create (T6 back to "no public ports").
  - **One platform and one login.** A Sprites stack no longer needs a Fly app, an IP, Fly secrets or a deploy token. Every credential it holds is a Sprites token on a name prefix.
  - **The vault invariant is enforceable.** Sprites checkpoints can be deleted on demand, where Fly volume snapshots cannot. No checkpoint is ever automatic, so "the host has no checkpoint and never suspends" is checked by `status` and restored by Lock (T6e).
  - **Workspaces lose their extra rules.** They no longer need the host's route in their egress policy or an outer WebSocket, and the router binds them by the per-boot key alone.
  - **It is what the person is testing**: claude.ai (S3b) through a Sprites-based host.
- **Rejected.**
  - *An ephemeral disk*: it has no checkpoints at all, but a cold start or re-home wipes it, and the host's identity key with it.
  - *A custom image*: `image_url` is fixed at creation, so every upgrade would need a new Sprite and a new identity.
- **Revisit** if Sprites pricing changes, if the host's memory in use grows, or if a cheaper always-on mode appears.

**2. The host stops idle workspaces; the platform's idle sleep no longer does.**
- **Decision.**
  - On Sprites, the pool stops a workspace that has had no turn, run script, terminal or attached client for stack.toml's `idle_stop` (15 minutes by default, as on Machines), with a stop through the API. `deploy --workspaces` sends it (§21.24d: it once did not, and the host fell back to 6 minutes, the old keep-awake hold). Set `idle_stop = "6m"` to keep the old hold's length.
  - The in-VM lease (§21.20) still stops a workspace whose host is gone.
  - The per-Sprite spend limit and the dollar budget still cap all of it.
- **Why.**
  - An open link keeps a Sprite awake: measured, a workspace holding its link stayed running for 31 minutes and slept within 30 s of the link closing. So with the host reached through a grant, the platform's sleep 30 s after the hold lapses never comes.
  - Closing the channel when idle would take away the host's way to reach the workspace. A raw connection reopened by code in the VM keeps it awake just as well (measured: 4 minutes, until stopped).
  - A stop through the API is the one thing code in the VM cannot block. Measured: a warm stop ended a held, raw-connection workspace at once, and it stayed stopped.
  - The stack's own `idle_stop` decides how long an idle workspace stays up, on Sprites as on Machines; `6m` matches the old hold.
- **What changes.**
  - The guarantee that an idle workspace stops moves from "the platform, with no host" to "the host, or the lease when the host is gone". Real Sprites confirmed the second half: with the host frozen and both links open, each workspace stopped itself on its lease at about 290 s (S2-27).
  - An idle episode costs at most `idle_stop` awake: about $0.008 at the default 15 minutes, $0.003 at 6.

### 21.24d The security review of #630 (2026-12-16)

The transport held: the grant plus the router's pinned per-boot client key, with no public route. Ten P1s and a P2 were in the host's deploy, Lock and status paths. Each fix has a test in `sprites/host-review.test.ts` that runs the production path against the fake platform and fails without it.

1. **The first deploy could not bootstrap.** `deploy` reads and sets the host's secrets (vault key, owner secret, enroll token) before it creates the machine, but the env tool came with the machine's setup. Now `createApp` installs the env tool and its empty file (`hostEnvBootstrapScript`), as a Fly app has its secrets store from the start. The fake host guest answers the env tool only after a script installed it, and the fixture deploys the host in `deploy`'s own order (`getApp`, `createApp`, `listSecrets`, `setSecrets`, volume, `createMachine`, restart), so neither can mask the order again.
2. **Ownership is not a name.** Anyone in the org can create `<stack>-host`. At create, the Mac records the host's **birth** (`stack.sprites.hostBirth`): the creation time and the `*.sprites.app` URL the platform assigned, whose suffix is random. A later Sprite of that name matches neither. `getApp` reports any other Sprite as not this stack's, so `deploy` and `destroy` refuse it through their existing checks; `deleteApp` refuses it itself; Lock leaves it running and says so; `status` names it. A second Mac has no birth record, so it cannot adopt or delete the host: recovery is Lock, `destroy` and deploy from the Mac that created it.
3. **The 6PN firewall covers both sides of `s2fly`.** The platform DNATs `fdaa::/16` to `[::1]:<port>` before the filter hook, so `ip6 daddr fdaa::/16` never saw that traffic. The wrapper now drops, for `sideboard` and `connector`: `ct original ip6 daddr fdaa::/16`, `ip6 daddr fdaa::/16`, and `[::1]:<the s2fly port>`, as it already did for `s2dial` (`ct original ip daddr 198.18.0.0/15` and `127.0.0.1:<the s2dial port>`).
4. **The wrapper fails closed.** The host does not start if: `nft` cannot list tables; `s2dial` is missing or names no port; `s2fly` is present and names no port; the ruleset does not load or is not listed after; the control socket is missing, `chmod 0600` fails, or `ls` still shows it open to others. A Sprite without `s2fly` still starts: nothing translates 6PN there, and the `fdaa::/16` rules stay.
5. **The grant audit errs toward a line.** A grant names the host when every target label is one the host carries, its own `sprite.sprite:` label, or any other built-in `sprite.*` label (the cluster label `sprite.cluster:default` names every Sprite). A grant with no target labels names every Sprite. Each is flagged unless it is the stack's own link grant.
6. **Lock reports a failed host stop.** The stop's error is in `failed`, so Lock's line says it is not done, the phone-Lock follow-up does not record the device as handled, and the next Lock retries. A workspace's failed stop is reported the same way. `lockedAt` records that Lock ran, not that it finished.
7. **Lock deletes the host's checkpoints whether it runs or not.** A checkpoint holds the vault's disk and key. Lock lists them, deletes each (on a stopped host the delete starts it, measured), lists again, and reports any still there by id. Then it cold-stops the host unless it is already cold: a suspended host still has its memory. Every request is bounded by Lock's 30 s host budget, and a timeout is a failure, not a pass. The checkpoints get the budget less a reserve (a third of it, at most 10 s), which is always kept for the final lookup and the cold stop, each bounded too (second review, below).
8. **Lock and status follow the host Sprite, not the workspaces' state.** Lock runs for any Sprites stack whose host exists, even before `deploy --workspaces`; it returns nothing only when nothing is recorded and there is no host. `status` checks the host's posture whenever the org is set, and says separately that workspaces are not deployed.
9. **Status never wakes the host.** The adapter's reads (`listSecrets`, `getMachineEnv`, `exec`) answer 412 on a Sprite that is not running, as Fly exec does on a stopped Machine, instead of starting it. `status` does not finish a bootstrap on a stopped host Sprite (that reads its env and may restart it). `plan` reads a stopped host's secrets as unknown.
10. **Each command has its own org token** (`sprites/org-session.ts`). The mint returns no id, so the description carries a nonce, `<base> #<12 hex>`, and the session finds its one token by that exact description. `close` revokes that id only, and a failed revoke is thrown and reported. Audits exempt only the sessions open in this process, by id: a session token another command left behind is listed, worded as one ("a command running now, or one that ended without revoking it").
11. **The link grant is matched by service and id**, in `ensureLinkGrant` and in `status`. A grant of another service with the id `<stack>-link` is not ours to replace.

**Real Sprites, run 8 (2026-12-17, stack `sbsp-e2cb47`): 37 of 37 rows pass**, in 10 minutes for 1.71¢ against a $1 cap; teardown verified 0 Sprites, grants, connectors and tokens left. The host came up in `deploy`'s order (create, env tool, secrets, then the setup) with the fail-closed wrapper reading both `s2dial` and `s2fly` on a real VM (H-3, H-6), and H-5 ran the new host Lock: the link cut, no checkpoint left, the host cold. `scripts/cloud-sec/sprites-results.json` is that run.

Spec alignment, in the same change:
- **`idle_stop`** from stack.toml now reaches the host's pool through `deploy --workspaces` (`SIDEBOARD_CLOUD_SPRITES.idleStopMs`). §21.24c says so.
- **`cloud plan`** quotes $12–16 a month for a Sprites stack's host, and $2.34 for a Machines stack's.

**The second review (2026-12-17)** confirmed 1, 3, 5, 6, 7, 8, 9 and 11 and found six more gaps. Each fix has a failing-first test in `sprites/host-review.test.ts` ("second review N").
1. **Ownership comes before any destructive step.** `destroy` and Lock read the host Sprite first. With a host this Mac did not create, `destroy` deletes nothing (not the grant, the connectors, or the `<stack>-ws-` Sprites, which may be another stack's) and says so. Lock revokes only the stack roots this Mac minted, by id, keeps its connector records for a later Lock, and leaves the rest alone. A host Lock cannot read is treated the same way.
2. **No guest access to a replacement host.** Every adapter call that reaches into the Sprite (`listSecrets`, `set`/`unsetSecrets`, `getMachineEnv`, `exec`, `createMachine`, `restartMachine`, `waitMachine`) first requires the birth record to match. `listMachines` reports no machine for any other Sprite, so `status`, `rotate vault-key` and `deploy` never treat it as the host. `status` reports it first and reads nothing from it. The fake platform now gives each Sprite its own `*.sprites.app` URL, as the API does, so a replacement made on the same tick of the fake's clock is still told apart.
3. *(S3b, #633.)* The connector's launcher needs #633 to run on a Sprite (its stacked `/run` mounts). #630 does not change the launcher.
4. **An interrupted create finishes later.** `createApp`'s setup after the create (URL, spend limit, then the env tool, last) is idempotent. Before the env tool's first use in a command, the adapter checks it is in place (`hostEnvCheckScript`) and finishes that setup if not. So a first deploy killed after the Sprite exists succeeds on the next run, which skips `createApp` for a host it owns.
5. **A failed revoke is audited.** A session leaves the exemption set when `close` is called, before the revoke. If the revoke fails, the next audit in the same process lists that token.
6. **Lock's last host calls are bounded.** See 7 above: the final lookup gets a third of what is left, the stop the rest, and a stop that never answers is a reported failure.
7. **`idle_stop` is checked when stack.toml is read**: 1 minute to 24 hours, the range both hosts accept. Outside it, `stack.toml` is refused with the reason, where a host used to fall back to its default (6 or 15 minutes).

**The third review (2026-12-17)** confirmed the six second-review fixes and found four more. The rule they share: **nothing that carries the stack's names changes before the host's ownership is verified, and a read-only command writes nothing.** Tests: `sprites/host-review-3.test.ts`.
1. **Status changed a foreign workspace's spend limit.** `status` now reads the host's ownership (`hostOwnership`) before anything else and reapplies spend limits only when the host is this Mac's; otherwise it says why it did not. The same gate covers a create's spend limit from this Mac (`limitNewWorkspaces`), and `deploy --workspaces` checks the host before it mints a root or touches a template.
2. **Lock could delete a replacement's checkpoints.** Lock reads the host again right before each checkpoint delete and before the stop. A Sprite created under the host's name mid-Lock gets nothing deleted and is not stopped, and Lock reports `not-ours`. A host it cannot read before the stop is reported and not stopped.
3. **An invalid `idle_stop` blocked an emergency Lock.** Lock, the forgotten-device cleanup, a connector key's revoke and `destroy` read stack.toml with `{ teardown: true }`, which leaves deploy-only settings (`idle_stop`) unchecked. `deploy` still refuses the value.
4. **`plan` repaired a half-made host.** Reads no longer finish an interrupted create: the env tool's presence check is read-only, and a missing tool is a 409 `host_setup_incomplete`. `plan` reports "setup incomplete; run deploy". Only `deploy`, after its ownership check, finishes the setup (`FlyApi.prepareApp`).

Every command path, audited against both rules (updated by the fourth review). Each row is driven from its real entry point: the CLI rows through `sideboard cloud …` itself (`packages/cli/src/cloud-command.test.ts`, commander and the CLI's own config read and deps), the Lock rows through `MacCloudAgent` (`sprites/host-review-4.test.ts`: the desktop's `lockMyCloud`, and the phone's Lock the Mac follows).

| Command | Changes before ownership? | Writes though read-only? | Entry-point test |
|---|---|---|---|
| `plan` (read-only, §9.1) | Reads only an owned host; none | No: a half-made host is reported, not repaired | CLI, foreign host: no changing call |
| `status` (finishes a bootstrap and reapplies limits, by design) | No: ownership is read first; bootstrap, exec and limits only for an owned host, and limits only after a completed `deploy --workspaces` | Its writes are gated; against a foreign or half-made stack it makes none | CLI, foreign host; core table, both scenarios with a $5 workspace |
| `cloud status`'s workspaces lines | No: Sprites stacks have no workspaces app | No | CLI (part of `status`) |
| Lock (desktop), and the forgotten-device cleanup (after the phone's Lock) | No: ownership first; only this Mac's roots, by id, when not ours; rechecked before each host change; the link cut only takes a grant naming this host | n/a | `MacCloudAgent`, foreign host and an old `idle_stop` |
| `destroy` | No: ownership first; with no host, only on this Mac's record of deploying (or of a destroy it began); nothing deleted otherwise | n/a | CLI, foreign host, no host, and an old `idle_stop` |
| `rotate vault-key` | No: no machine is listed for a host that is not ours | n/a | CLI, foreign host |
| `rotate fly-token` | Refused on Sprites before anything is minted (fourth review, 1) | n/a | CLI, foreign host and none |
| `deploy` / `deploy --workspaces` | No: `getApp` refuses a foreign host before any write; `--workspaces` checks the host before minting | n/a | CLI, foreign host |
| `deploy --recover` | Refused on Sprites before any call | n/a | CLI, foreign host |

A table-driven test runs `plan`, `status` and the workspaces lines against a foreign host and against a half-made host, and asserts the fake platform recorded no changing call besides the command's own session token.

**The fourth review (2026-12-17)** confirmed the third round and widened the audit to every row above. Tests: `sprites/host-review-4.test.ts`, `packages/cli/src/cloud-command.test.ts`.
1. **`rotate fly-token` minted a Fly token on a Sprites stack.** A Sprites host holds no Fly token, so the command now refuses on Sprites before it mints anything, as `deploy --recover` does.
2. **`destroy` treated a missing host as proof.** With no host Sprite, `destroy` deletes on Sprites only if this Mac's own state records deploying the stack there (a root or its pending revoke, the template or tokens, the host's birth) or a destroy it began (`destroying`, set once ownership is proven, so a retry after the host's delete cleared its birth still finishes). Otherwise it deletes nothing there and says so. Lock and `destroy` cut the link only if the grant `<stack>-link` names `sprite.sprite:<stack>-host`; a same-id grant to another Sprite is left alone.
3. **`status` limited a half-made stack's workspaces.** Spend limits are reapplied only for this Mac's host and only after a completed `deploy --workspaces` (its root recorded at the cutover).
4. **The CLI's `destroy` read stack.toml strictly** before the lenient core path. `sideboard cloud` now takes its I/O from one `CloudCliIo` (config dir, Fly token, Sprites API base, relay, prompt, output) and reads stack.toml with `{ teardown: true }` for `destroy`. The desktop's stack view reads it the same way. The CLI's `tsconfig` drops `rootDir` (it emits nothing; tsup builds it) so its entry-point tests can use core's test platform.

**The fifth review (2026-12-17)** found the ownership proofs were not keyed: another stack's deploy record, or a refused Lock's `lockedAt`, counted as proof, and the host's delete removed a same-id grant to another Sprite. Now **one function decides whether this Mac may change a stack's resources**: `stackOwnership` (`sprites/host-sprite.ts`), from the stack name, its Sprites org, this Mac's record and a fresh read of `<stack>-host`.
- A host that exists may be changed only if this Mac's birth record for it names this stack and org and matches it.
- With no host, only a record for this exact stack and org counts: a completed `deploy --workspaces` (`deployedFor`, written at its cutover), the host's birth (written at its create, now with stack and org), or a destroy this Mac began (`destroying`, keyed the same way, so a retry finishes).
- `lockedAt`, a refusal and `cloud init` are never proof. A record for another stack or org stops Lock and `destroy`, and is kept.
- Every destructive path uses it: Lock and the forgotten-device cleanup (Lock's own host checkpoint deletes and stop re-read the host through it), `destroy`, the host's own delete (`SpritesHostFly.deleteApp`), and spend caps (`status`, a create's). The link grant is deleted by one function, `deleteLinkGrant`, only if it names this stack's host, from `cutLink`'s place in Lock and `destroy` and from `deleteApp`.
- Test: `sprites/host-ownership-matrix.test.ts` runs Lock, forget, `destroy`, `status`'s caps and a create's cap against a foreign stack, a renamed stack (`init other` after deploying `matt`), the same name in another org, and a missing host after a refused Lock, and requires every foreign Sprite, grant and connection unchanged (and a renamed stack's record and host kept). It also covers the same-id grant through `destroy`, and a real retry of a half-finished teardown.

**Real Sprites, run 9 (2026-12-17, stack `sbsp-a6bace`): 39 of 39 rows pass**, in 10 minutes for 1.50¢ against a $1 cap; teardown verified 0 Sprites, grants, connectors and tokens left. New: H-7 and H-8, S3b check 5 on a real host Sprite with the shipped launcher (`main`, with #633) and child, unpatched. The host's real setup installed the launcher (0755 root) and its sudoers rule from the fixture's bundle.
- **H-7:** a driver as `sideboard` ran `sudo -n -C 4 /usr/local/bin/sideboard-connector-launch` with fd 3. The child started with only `PATH` and `CONNECTOR_IPC_FD=3`; fds 0–2 `/dev/null`, one socket (fd 3), the rest Node's own pipes, eventfds and io_uring; uid and gid 10004 ×4, no groups, all four capability sets zero, `NoNewPrivs: 1`.
- **H-8:** from the child's own root and cwd, only `/dev` and `/tmp` were writable. Every other mount point refused a write, including the stacked `/run` (two tmpfs on the host) and `/proc` (three procs). `/data`, `/.sprite`, `/etc/sideboard` and `/.fly` were empty. Four vault canaries and the host's env file were unreadable as `connector` (and the canaries were readable by root outside, so the probe could see them). `/.sprite/api.sock` was refused (`EACCES`), while root outside saw it as a socket. `/dev` held the six standard nodes, the pid namespace two processes; DNS and `https://example.com` answered, and `sprite.internal` timed out at the host firewall. The child was gone after the driver stopped.

The Docker e2e keeps the fail-closed case (a mount the launcher cannot make read-only), which a real host has no reason to carry. S3b's own table still marks check 5 partial until it also runs on a Fly Machine; this is the Sprite half.


## 22. Subscription sign-in for Claude and Codex (proposed 2026-12-24)

**Status: the person decided D1 to D5 on 2026-12-24 (§22.8). Both halves are built: Claude (SL2, §22.10) and ChatGPT (SL3, §22.11). Neither has run with a real sign-in.** Cloud workspaces run Claude Code and Codex on the person's own subscription, the AI they use locally.

**Set by the person (2026-12-24).** There is **one sign-in per service**. The cloud host holds it and passes it to each Sprite. The host and the workspaces are one application, the person's own stack in their own account, so a workspace is not a new machine to sign in. **Signing in on each workspace is not the design.** This reverses §15.1 (a) of 2026-12-14 for a `setup-token`.

**Held fixed.** The unmodified vendor binary; sign-in completes on the vendor's own page; the host is the only holder of anything that can be renewed. A Sprite gets a `setup-token` or an access token, never a refresh token, because a refresh token works once and copies break each other.

### 22.1 What the vendors say (read 2026-12-24)

**Anthropic, [legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)** (undated):

> "**Developers** building products or services that interact with Claude's capabilities, including those using the Agent SDK, should use API key authentication through Claude Console or a supported cloud provider. Anthropic does not permit third-party developers to offer Claude.ai login into their own applications, or to route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users. Moreover, developers may not collect, store, or intermediate Claude.ai credentials or session tokens — sign-in to a Claude account must complete through Anthropic's own flow."

> "This does not restrict how customers provision and manage their own API keys or third-party inference provider credentials — for example, configuring an API key in a development environment, secrets manager, or machine image for use by the customer's own authorized users"

> "Nor does it prevent an end user from signing in to the unmodified Claude Code binary with their own Claude subscription, including where a platform hosts Claude Code as described under *Can customers offer Claude Code in their products?* above."

> "Unless we've mutually agreed otherwise, preinstalling or running Claude Code in your products or services (e.g. in hosted sandboxes or other agent infrastructure) requires agreeing to our Commercial Terms of Service and complying with the conditions below"

The conditions: the binary is not modified, customers "may not remove, disable, or restrict any authentication method built into it", and they may not "pay for, resell, or intermediate Claude usage on their end users' behalf". And: "Advertised usage limits for Pro, Max, and Ultra plans assume ordinary, individual usage of Claude Code and the Agent SDK."

**Anthropic, `setup-token`** ([authentication](https://code.claude.com/docs/en/authentication)): "For CI pipelines, scripts, or other environments where interactive browser login isn't available, generate a one-year OAuth token with `claude setup-token`". "This token authenticates with your Claude subscription and requires a Pro, Max, Ultra, Team, or Enterprise plan. It can't establish Remote Control sessions or fetch claude.ai connectors." Anthropic's [GitHub Actions page](https://code.claude.com/docs/en/github-actions) has the person store it as a repository secret.

**The Claude risk.** Anthropic has not confirmed that a host Sideboard wrote may hold a person's `setup-token` and send it to their workspaces. The legal page says developers may not "collect, store, or intermediate" Claude.ai credentials, and its permission to provision credentials names API keys, not subscription tokens. The reading relied on is that in a self-hosted stack the person stores their own token in their own deployment. If Anthropic reads it otherwise, the exposure is to the person's account and to Sideboard as publisher. **The person has heard this and chose to proceed.** The design does not wait for an answer.

**OpenAI, the Codex CLI's own login.** "In these situations, prefer device code authentication (beta)", after you "Enable device code login in your ChatGPT security settings (personal account) or ChatGPT workspace permissions (workspace admin)". As a fallback, "you can copy your cached credentials to the headless machine" ([authentication](https://learn.chatgpt.com/docs/auth)). On automation ([CI/CD](https://learn.chatgpt.com/docs/auth/ci-cd-auth)): use it only when "only one machine or serialized job stream will use a given `auth.json` copy"; "Do not share the same file across concurrent jobs or multiple machines"; "Do not use this workflow for public or open-source repositories"; and refresh by running Codex: the supported strategy "is not \"call the refresh API yourself.\""

**OpenAI, [Codex access tokens](https://learn.chatgpt.com/docs/enterprise/access-tokens):** "store it in a secret manager, keep it out of logs, and rotate it"; "Codex access tokens are currently supported for ChatGPT Business and Enterprise workspaces."

**OpenAI, Sign in with ChatGPT (SIWC) plan usage for open-source apps** ([self-hosted VMs](https://developers.openai.com/siwc/token-sharing-open-source/self-hosted-vms), [profiles and sessions](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions)): "Transfer the selected registration's protected credential file" to the VM and "Let the VM own later refreshes"; keep tokens "in protected local or self-hosted runtime storage". "Access tokens are valid for one hour" ([token reference](https://developers.openai.com/siwc/token-sharing-open-source/token-reference)).

**OpenAI, [Sign in with ChatGPT Terms](https://openai.com/policies/sign-in-with-chatgpt-terms/)** (effective 2026-11-04), binding an app that integrates SIWC, on top of its guides:
- "Any persistent storage of Authentication Tokens must be local and under the user’s control, not in a remote or managed environment."
- Not allowed: "Pooling, transferring, reselling, gifting, or sharing ChatGPT plan usage or Authentication Tokens, except for token handling expressly permitted by these Terms."
- "Requests must originate from the user’s local runtime or a remote runtime only that user controls."
- OpenAI "may suspend or disable your application’s access to SIWC if it violates these Terms".

The vendors' umbrella terms were searched for credential and automation clauses, not read through. Both forbid sharing account credentials with anyone else. Anthropic's [Consumer Terms](https://www.anthropic.com/legal/consumer-terms) also forbid access "through automated or non-human means" except with an API key "or where we otherwise explicitly permit it"; unattended plan use rests on the documented `claude -p` and `setup-token` paths.

### 22.2 SDK or CLI

| Where | What runs today |
|---|---|
| Cloud workspace | The CLI: `claude -p <prompt> --output-format text` (`cloud/workspace/workspace-host.ts`, `HARNESS_COMMANDS`) |
| Mac, a worktree chat while the desktop's Agent RPC is up | The **Agent SDK** `query()`, pointed at the person's installed `claude` (`agents/claude-runner.ts`, `pathToClaudeCodeExecutable`) |
| Mac, orchestrator chats and hosts without Agent RPC | The CLI, `claude -p` (`agents/claude.ts`) |

- **The cloud stays on the CLI.** ROADMAP item 7.2's fuller thread runner must not bring the SDK to a subscription launch: the SDK page says "Anthropic does not allow third party developers to offer claude.ai login or rate limits for their products" without approval.
- **`claude -p` is changing.** "`--bare` is the recommended mode for scripted and SDK calls that don't need hooks, and will become the default for `-p` in a future release", and bare mode "doesn't use your claude.ai login" ([headless](https://code.claude.com/docs/en/headless)). Each pin bump needs a test that `-p` still uses the subscription.

### 22.3 The design

| | Claude | ChatGPT (Codex), chosen route |
|---|---|---|
| The person, once per stack | Runs `claude setup-token` on a computer and pastes the token into Settings → Cloud (pinned link) | Presses **Sign in to ChatGPT** in Settings → Cloud. A browser on the Mac signs in and the login is handed to the host (§24.2); a device code the host asks for is the fallback |
| Held by the host | The token, in the encrypted vault (§6.1) | The login file with its refresh token: in tmpfs while `codex` uses it, saved to the encrypted vault after every change and before any token is handed out |
| Renewed by | Nothing. Valid one year | The host alone, by running the unmodified `codex`, one refresh at a time |
| A Sprite gets, at launch | `CLAUDE_CODE_OAUTH_TOKEN` in the launch environment | An `auth.json` on tmpfs: access token, ID token (which names the account), account ID, **`refresh_token` empty** |
| Signs in again when | The year ends, or the token is rejected | A refresh fails, or OpenAI ends the session |
| Told by | **Needs you**, raised by the host | **Needs you**, raised by the host |
| Revoke | Delete from the vault and stop the agents; then at claude.ai **Settings → Account → Where you're logged in**, or **Log out of all devices** | `codex logout` on the host, delete from the vault and from running Sprites |

- **Where a Sprite's copy lives.** Memory or tmpfs, so a stopped or snapshotted disk holds none. The host sends it again at each launch.
- **A long turn.** The host writes a new `auth.json` to a running Sprite when it refreshes. **It must write through `exec`:** a file sent with the Sprites file API did not appear in `/dev/shm` for any process (§24.10). A Sprite that sleeps loses `/dev/shm`, so the next launch sends it again. Measured: after a 401, Codex re-reads the file and retries with the new token.
- **A host rollback** would restore a spent refresh token. The refresh then fails and the person signs in again.
- **Only the host asks for a sign-in.** A workspace cannot raise the card or supply the URL or code, so an agent cannot show the person an attacker's code.
- **Revocation is not proven.** A public report says signing out did not invalidate `setup-token`s ([anthropics/claude-code#43801](https://github.com/anthropics/claude-code/issues/43801), closed, later comments disagree), and was not tested. `codex logout` does revoke: on a second machine it ended the refresh token and an access token already on another Sprite (§24.10).

#### Does each CLI run this way? Measured with fake tokens

Claude Code 2.1.347 and Codex 0.177.4 on a throwaway Sprite, outside network blocked, against a fake model API and a fake refresh endpoint.

| Check | Result |
|---|---|
| Claude with a `setup-token`-shaped value in the environment | Runs; sends it as a bearer token, no API key |
| The same value in two config directories at once | Both answered. There is nothing to rotate |
| Claude, token rejected | `Failed to authenticate. API Error: 401 …`, exit 1 |
| Codex with an access token and an empty `refresh_token` | Runs; no refresh call; file unchanged. A 30-day-old `last_refresh` changes nothing |
| Same, `refresh_token` field removed | **Fails**: the file does not parse. The field must be present and empty |
| Access token within 5 minutes of expiry | Codex tries to refresh with the empty token, fails, and the turn still completes |
| Access token expired | The turn fails |
| API rejects the token, host writes a new one mid-turn | Codex reloads it and completes; no refresh call |
| API rejects the token, nothing replaces it | The turn fails |
| Host: `codex app-server`, `account/read` with `refreshToken: true` | Codex refreshes, and saves the replacement refresh token. An expired token was refreshed twice in one call |

So the host can stay the only refresher, using the vendor's binary. It should refresh well before expiry and never hand out a token with less than a turn's length left.

#### Autonomy, and what a workspace agent can read

**The person decided (2026-12-24): cloud agents have the autonomy they have on the Mac.** A launch takes the chat's autonomy and Plan mode and maps them with the same `permissionMode` as the Mac (`agents/types.ts`): for full autonomy, Claude gets `bypassPermissions` with `--dangerously-skip-permissions`, and Codex gets `workspace-write` with `approval_policy="never"` (orchestrators `danger-full-access`). Nothing is added that narrows what the agent may do. **Built (§8.1, #685)**, along with the protection below; a create that states no autonomy takes the Mac's default, or Default permissions until the host has heard it. **So an agent in a workspace can read the credential**, as it can on the Mac (D5). What still bounds it is the Sprite, the `agent` user and the egress allowlist. The ask before a destructive MCP call stays.

**One protection is kept: `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST=1`.** It stops a repo's settings file from sending the token to another server, which needs no agent to decide anything. Measured with autonomy on, against a second listener:

| Case | Result |
|---|---|
| Claude, a repo's `.claude/settings.json` sets `ANTHROPIC_BASE_URL`, no protection | **The token was sent there** |
| Same, with the variable set | Not sent. The command wrote outside the checkout, and the repo's hook and `.mcp.json` server ran |
| Claude, a repo's settings define `apiKeyHelper`, with the variable set | **The launch fails: `Not logged in`.** Its one cost |
| Codex full access, a repo's `.codex/config.toml` sets `openai_base_url`, project untrusted or trusted | Ignored. Project config cannot redirect it, so nothing is needed |

**A lockdown that hides the credential was measured and not chosen.** For Claude: `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` (with `bubblewrap`, `socat` and two root unmounts), managed settings and `--strict-mcp-config` kept the shell, `Read` and `Grep` from the token, but forced the default permission mode and turned off repo hooks and `.mcp.json` servers. For Codex: a permission profile denying `CODEX_HOME` gave the shell `Permission denied`, and replaces `--sandbox`.

**Changed by §24.2 (D12, decided 2026-12-24):** the setup sheet runs both sign-ins, and the ChatGPT device code is replaced by a browser sign-in on the Mac handed to the host. The device code is the fallback.

### 22.4 ChatGPT: what each route relies on

| | **The Codex CLI's own login, held by the host** (chosen) | Sign in with ChatGPT, held by the host | Codex access token |
|---|---|---|---|
| Plans | Personal and workspace plans | Eligible plans | Business and Enterprise only |
| Vendor text | No term found that forbids it. The CI guide says one machine per `auth.json` copy | **The terms say token storage must be local**, not remote or managed. The guides describe a VM holding it | Documented for this |
| Lasts, on a Sprite | **Not measured.** It may be days, so do not assume it is short | One hour | Set by its expiry |

**The Codex CLI's login.** The person relies on:
- **OpenAI accepting one login's access token on several machines at once.** The guidance against sharing `auth.json` exists because refreshes collide, and a Sprite's copy cannot refresh. The sentence makes no such exception.
- **Undocumented behavior.** The file's shape, the empty `refresh_token` and the reload after a 401 are how 0.177.4 works, not a promise. A Codex update can break them; a fixture must run before each pin bump.
- **Device code login** being enabled in their ChatGPT settings.

**Can it affect other Sideboard users?** Sideboard registers nothing with OpenAI for this route: each person uses OpenAI's own Codex client with their own account. There is no Sideboard registration for OpenAI to disable. It can still act against a person's account, and a change in Codex would break the feature for everyone at once.

**Sign in with ChatGPT.** The person relies on OpenAI tolerating, against the terms' storage and transfer sentences, what its own VM guide describes. **It can affect other users.** Each person registers their own client, but the terms bind the app's developer, and OpenAI may disable "your application's access to SIWC". How it identifies an app is not documented (the name is display metadata), so assume every Sideboard user of this route could lose it. It would not touch their local Codex logins or API keys. It also needs a computer to sign in (the callback is `127.0.0.1`), runs `codex` through a custom provider, and refuses some Responses features in preview.

### 22.5 What else blocks a subscription launch

| # | Blocker | Evidence | Fix |
|---|---|---|---|
| 1 | **Egress.** The preview allowed `api.anthropic.com` or `api.openai.com` only | Measured for sign-in: `auth.openai.com` refused under that list | **Gone with the allowlist** (§2.5) |
| 2 | **Connector and vault variables override the subscription.** With `ANTHROPIC_API_KEY` set, `-p` sends the key. With only `ANTHROPIC_BASE_URL`, it sends the **subscription bearer** to that URL; through Fly's gateway that header is stripped and the API key injected (§21.6). `CODEX_API_KEY` overrides a ChatGPT login; `-c openai_base_url` receives the ChatGPT token | Measured with made-up credentials and a local listener | **Claude side built (§8.1).** A subscription launch carries no other `ANTHROPIC_*`, `OPENAI_*` or `CODEX_API_KEY`, and its gateway route allows no connection |
| 3 | **A ChatGPT login may bring the account's connectors.** Codex started a `codex_apps` MCP server with a made-up login | The server name measured; the effect needs a real login | `features.apps=false` on cloud Codex turns (SL3). Its effect with a real login is not measured |
| 4 | **The host cannot do this yet.** It has the pinned `codex` since #685, but Settings → Cloud has no sign-in or token field | code read | Built (SL2, §22.10; SL3, §22.11) |
| 5 | **Commercial Terms.** The release publishes `sideboard-workspace` with `claude` preinstalled, which the page ties to agreeing to them. This applies today, with API keys | §22.1, `apps/workspace/Dockerfile` | D3 |
| 6 | **Plan terms.** Several unattended agents may not be "ordinary, individual usage" | §22.1 | State it where the person turns it on (T7) |

**Faults in the API-key path, found on the way and fixed by #685 (§8.1).**
- **Codex ignored a Connector's variables** and reported `Not logged in`. The launch now passes `CODEX_API_KEY` and `-c openai_base_url`. Not yet run through a real Connector (§24.10).
- **Sprites workspaces ran the CLIs in Fly's default image.** The template and the host now install the pins and stop if they differ.
- **The cloud's `claude -p` passed no permission mode.** It now takes the chat's autonomy.

### 22.6 What changes if approved

- **Threats added to §2.2.** **T16:** a workspace agent reads the subscription credential. **Accepted** (D5): only an access token or an inference-only `setup-token` leaves the host. With the web open (§2.5), a planted instruction can send either one out; revoking it at the vendor is the containment. **T17:** a forged sign-in request (only the host raises one).
- **§6.1, §6.2:** the vault gains the `setup-token` and the ChatGPT login, renewed only on the host. A Sprite gets per-launch copies held in memory or tmpfs. Lock wipes them all.
- **§6.1's per-machine harness login and §6.2's "Codex ChatGPT sign-in is per machine and never pushed"** are replaced for cloud workspaces.
- **§8** subscription rows and **§15.1** (a) follow this section.

### 22.7 Build slices

The check is the slice's security acceptance.

| Slice | What | Check | Needs |
|---|---|---|---|
| SL0 (built, #685; the Connector check is not run) | Codex Connector wiring; pinned CLIs in the Sprites template and the host; the launch passes the chat's permission mode | On a real Sprite, `codex exec` answers through a Connector; `--version`s equal the pins; a full-autonomy turn edits a file and runs a command without asking | Nothing |
| SL1 (built, #685) | `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST=1`, and no competing variables (blocker 2) | A repo settings file that points elsewhere receives nothing; a subscription launch carries no API key or base URL | Nothing |
| SL2 (built, §22.10; no real sign-in yet) | Claude: the token field, vault, per-launch release, Needs you on rejection, Revoke | The token is on no disk; revoking at claude.ai makes the next turn fail; a turn with no sign-in does not start, even with an API key present | SL1 |
| SL3 (built, §22.11; no real sign-in yet) | ChatGPT: the sign-in handed over from the Mac (§24.2), vault persistence, the single refresher, per-launch `auth.json`, replacement in running Sprites, Revoke | No Sprite holds a refresh token; two workspaces run across a refresh; a restart keeps the sign-in; Revoke stops both; a turn with no sign-in does not start, even with an API key present | SL1 |

SL2 and SL3 end with a real sign-in by the person, listed in §22.9.

### 22.8 Decisions

**D1. Claude: decided.** One `setup-token`, held by the host. No lockdown: full autonomy (§22.3). The risk is in §22.1.

**D2. Which ChatGPT sign-in: decided, the Codex CLI's own** (§22.4). Use an access token instead on Business or Enterprise. Not chosen: Sign in with ChatGPT (against the terms' storage sentence, with a risk to other users), and API keys only.

**D3. The Commercial Terms condition: decided, agree as the publisher of the images.** It also covers today's API-key preview. Accepting [the terms](https://www.anthropic.com/legal/commercial-terms) is the person's own act and has not been recorded as done.

**D4. Which credential a cloud turn uses: decided, the subscription, which must be signed in.** A Claude or Codex turn that is not signed in does not start, and **Needs you** asks for the sign-in. No API key stands in for it, and there is no setting to choose one. This replaces the API-key path of §15.1 for Claude and Codex once SL2 and SL3 ship. Since SL2 and SL3 both use the sign-in only.

**D5. Which workspaces get the subscription, given T16: decided, every cloud workspace.** The person's ground: an agent can already read these logins on their Mac. Checked on that Mac on 2026-12-24, secrets discarded: an agent's shell could read `~/.codex/auth.json` and the Claude Code Keychain item. A Sprite gets less than the Mac holds: an inference-only `setup-token`, or an access token with no refresh token. Two differences remain. Cloud turns run unattended, and public repos are included, where OpenAI's CI guide says not to use its `auth.json` workflow.

### 22.9 Measured and not measured

**Measured 2026-12-24**, on throwaway Sprites in the `personal` org, default image, pinned versions in a scratch directory, made-up credentials and fake endpoints only. Every Sprite destroyed and every org token revoked.
- §22.3's tables, including autonomy with a redirecting repo file, and the lockdown that was not chosen.
- `claude setup-token` needs a TTY and asks for `scope=user:inference`; `codex login --device-auth` with no TTY prints a URL and a code that expires in 15 minutes.
- Credential precedence (§22.5 row 2); egress refusals under an allowlist.
- A cold stop keeps the disk and drops tmpfs.
- The default image's CLIs on the workspace's `PATH`.

**Measured later with real accounts** (§24.10): sign-ins and turns from a Sprite, token lifetime, refresh, concurrent use, the hosts a turn calls, and `codex logout`.

**Not measured.** Each needs a real sign-in unless noted.
- Whether revoking a Claude `setup-token` stops a copy already sent.
- Whether an older ChatGPT access token still works hours after a refresh.
- Sign in with ChatGPT and access tokens, end to end.
- What `codex_apps` loads with a real login.
- Whether subagents and plugins honor `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST`; whether a repo's `.codex` config loads in a cloud checkout as it does on the Mac (no sign-in needed).
- Team or Enterprise accounts, SSO and admin restrictions.

### 22.10 As built, SL2 (Claude)

- **Adding it.** Settings → Cloud → Claude takes the output of `claude setup-token`, with line breaks removed; anything that is not `sk-ant-oat…` is refused on the Mac and again on the host. It goes to the host as its own `sign-in` op, owner devices only, inside the end-to-end channel. That op is **never written to the outbox** or anywhere else on the Mac, so it needs the host to be online. An older host answers "unknown operation kind" and the card says to deploy again.
- **On the host.** One vault item, `signin:claude`, kind `sign-in`, account-wide, sealed with the rest of the vault. A restart keeps it; Lock wipes it. A push of anything named `CLAUDE_CODE_OAUTH_TOKEN` is refused, and one already in a vault is never released, so a project key cannot stand in for it or replace it.
- **Release.** Only a launch that runs Claude gets `CLAUDE_CODE_OAUTH_TOKEN`, so no other harness holds it. SL1 then strips every competing variable, API keys included. It is a raw credential, so the §7 taint is written before it is delivered. A new Claude workspace's gateway gets no route to Anthropic (§22.5 row 2).
- **No sign-in, no turn (D4).** The host refuses the launch, audits `launch-withheld`, and raises one `sign-in` card. It shows in Needs you on the Mac, counted in the badge, and on the phone, which has no button: signing in is on the Mac.
- **Rejected.** The workspace host reads Claude's own `result` event: an error with `api_error_status` 401, or `api_error` `token_revoked` (measured with `claude` 2.1.347 against a fake API). It tells the host the launch id only. The host marks the token rejected if it is still the one that launch got, asks again, and starts no further Claude turn on it. A workspace agent could forge that line; the worst result is a false "Claude rejected the sign-in", which adding a token again clears.
- **Revoke** is the existing signed `revoke-secret` for `signin:claude` and its version: the vault drops it, running **Claude** launches end (Codex keeps running), and the card says to sign out at claude.ai too. A workspace that is away at that moment has its machine stopped after 30 seconds (§6.3), so its agents run with the token for at most that long, or until the platform accepts the stop.
- **On disk.** Tests look for the token in every file of the Mac's cloud folder, the workspace's volume, the harness's `HOME` and config folder (with the real `claude`), the host's folder, the relay log and the audit log, and find it in none. The host's vault holds it encrypted. **Not covered:** an agent that prints its environment puts the token into the chat transcript, which is stored and mirrored (T16; nothing redacts it).
- **Wire.** Stack protocol 7 (`sign-in-rejected`, `launches-killed`): the host and workspaces must be from the same release.
- **Not measured, needing a real sign-in:** a turn on a real Sprite with a real token; what a real revoke at claude.ai does to a copy already sent, and so whether the rejection is recognized for it; an expired token; the plan's usage-limit errors. The person's check is still to come (§22.7).

### 22.11 As built, SL3 (ChatGPT)

- **Adding it.** Settings → Cloud → ChatGPT → **Sign in to ChatGPT** runs the Mac's `codex login` in a home made for it (not the Mac's own login), the browser signs in, the `auth.json` goes to the host in the `sign-in` op (owner devices only, inside the end-to-end channel, never in the outbox), and the Mac's home is removed. A quit or crash after the browser saved the login leaves that home: the next start signs the login out, then removes it, whether or not OpenAI was reached. Until then the login is in the Mac's temporary folder. One already on its way to the host is removed without signing it out, since the host may hold it. If the host does not take it, it is signed out again. If the host's answer is lost, the Mac asks `op-status` for that operation first, and signs out only when the host says it never applied it; a host it cannot ask keeps the login, and the message says to check. Quitting mid sign-in removes the home, and each start sweeps homes left by a process that is gone. **Use a code instead** has the host run `codex login --device-auth`; the address and code reach the Mac and the phone as a **Needs you** card. Only an `https://auth.openai.com/` address is shown, and only the host can raise that card (T17).
- **On the host.** One vault item, `signin:codex`, holds the whole `auth.json`, refresh token included; an API key in the file is dropped. A restart keeps it. A push of anything named `SIDEBOARD_CODEX_AUTH` is refused.
- **One refresher.** The host runs the pinned `codex app-server` and asks `account/read` with `refreshToken: true`, in a home of its own under `/dev/shm`, with none of the host's secrets in its environment. One at a time. It is due at half the token's life, or with less than an hour left, and is checked every ten minutes and before each Codex launch. The new login is saved to the vault before any token from it is handed out. If the sign-in was revoked or replaced while Codex ran, the renewed one is signed out.
- **When it fails.** An outage keeps the token and tries again after five minutes; a launch with less than an hour left on it is refused ("could not renew"). An ended login (`requiresOpenaiAuth`) marks the sign-in rejected, removes the files and asks again.
- **A Sprite gets** an `auth.json` of only the fields Codex reads (`auth_mode`, `id_token`, `access_token`, `account_id`, `last_refresh`), with `refresh_token` empty, on the creds tmpfs (`/run/sideboard/creds`), linked from `CODEX_HOME`, written by the agent's user with the content on stdin. It travels in the launch env as `SIDEBOARD_CODEX_AUTH`, which is removed before any process starts, so it is in no environment or command line. Each launch writes it again. Writes and removals run one at a time, because a push and a launch share a temporary file and a link.
- **Running Sprites.** After a refresh the host writes the new file to the connected Codex workspaces a launch has already reached (§7: never to one with no taint record). Running turns go on; Codex re-reads the file after a 401. A workspace that connects again (a suspended one keeps its memory) gets the current file, or has its file removed.
- **Rejected in a turn.** The workspace host reads Codex's own `turn.failed` ("access token could not be refreshed" or "401 Unauthorized") and tells the host the launch id only. The host refreshes first. A second rejection within an hour asks the person. A forged line costs one refresh or a false ask.
- **Ending a job ends its process group.** npm's `codex` is a Node wrapper around the real program, and killing only the wrapper left that program waiting for the browser, able to save a login after Cancel or a quit. Each job is spawned as its own group, and Cancel, a timeout, quitting and the end of an `app-server` request kill the group. A cancelled or timed-out sign-in whose login was already saved is signed out. A Cancel that lands after the login is on its way to the cloud host keeps it, and the card says signed in.
- **Revoke** is the signed `revoke-secret` for `signin:codex`: the vault drops it, running Codex launches end, the files are removed, and the host signs the login out at OpenAI. It does that through `codex app-server`'s `account/logout`, because `codex logout` reports success even when its revoke request fails; `account/logout` logs the failure, and the audit then says `sign-in-sign-out-failed`, never signed out. The host does not try again, and the Mac's message says to check chatgpt.com. A workspace that is away has its machine stopped after 30 seconds, as for Claude (§6.3), and gets its kill and the removal at its next hello. The workspace also removes the file after any kill of its launches, because the kill takes the removal process with it.
- **Lock** deletes the vault but signs nothing out, and Revoke is not possible afterwards. Both Lock dialogs say to sign out at chatgpt.com and claude.ai.
- **No sign-in, no turn (D4).** As for Claude. A project's `OPENAI_API_KEY` or `CODEX_API_KEY` reaches no Codex launch, the workspace's gateway gets no route for it, and every Codex turn in the cloud, and the host's refresh and sign-out, run with `features.apps=false` and `features.plugins=false`, so the account's connected apps and installed plugins load nowhere.
- **Wire.** Stack protocol 8 (`sign-in-file`): the host and workspaces must be from the same release.
- **Measured 2026-12-25**, `codex` 0.177.4 against fake endpoints: `exec` reads a linked `auth.json` with an empty refresh token and leaves it unchanged; a refused token ends as `turn.failed` with "Your access token could not be refreshed"; `app-server` saves a new login before it answers, even when the account lookup after it fails; it ignores proxy variables; `codex logout` says "Successfully logged out" whether the revoke request got 200, 500 or no connection. `cloud-ask-cli.test.ts` runs the loop with the real CLI on both sides: a turn on the sign-in, a refused token, the host's refresh, and a turn on the new file.
- **Not measured, needing a real sign-in:** the browser and device sign-ins, a refresh against OpenAI, a turn on a real Sprite, whether `features.apps=false` keeps the account's connectors out of a real login's turn (§22.5 row 3). The person's check is still to come (§22.7). A ChatGPT login's turn also calls OpenAI's account, settings and metrics endpoints, as it does on the Mac.

## 23. MCP servers are shared with the cloud (proposed 2026-12-24)

**Status: the direction and D6 are the person's (2026-12-24). Built: M1 (#685) and M2 (§23.7).** The person's direction: "if you have a cloud host they should just be shared". It covers the servers registered in Sideboard (Settings → Connectors → MCP servers), not servers configured inside a harness's own files, which Sideboard does not read.

### 23.1 The rule

- **Shared by default.** A server connected in the desktop app is available to the person's cloud workspaces (and the All-projects ones to the Lead, §26.8), with the same project scope. There is no "Also in my cloud" switch to turn on. This replaces §6.2's off-by-default rule **for MCP servers only**; environment, connector and CLI keys are unchanged.
- **Off when wanted.** Each server has **Use in cloud workspaces**, on by default. The Mac stores that choice, so a server turned off is never sent, even if it was turned off before a host existed. Turning it off removes it from the host and revokes the host's sign-in.
- **Kept in step.** Removing or disabling a server on the Mac removes it from the host. An edit is synced, as today (`watchCloudMcpServers`).
- **The ask before destructive calls stays.** `mcp-write` defaults to **ask**, and a tool the broker has not listed counts as destructive (§13, S3).
- **Credentials still never reach a workspace.** The broker on the host adds them (§2.6), unlike the model sign-ins in §22.
- **Consent is one sheet, not a step per server.** Approving the cloud host lists what will be shared, with the off switches. Later connections are shared without asking, and the server's row says **Shared with your cloud**.
- **What this widens (T18).** A cloud agent can call every shared server's non-destructive tools with no prompt, so it can read whatever those servers read, including from a public repo's workspace for servers scoped to all projects. Project scope, per-launch bearers, tool lists and the audit log still apply. Off by default limited this; it no longer does.

### 23.2 OAuth servers: one login or two

A rotating refresh token works once (§6.2), so the Mac and the host cannot both hold one login.

| | **A. The host holds the one login** | **B. A second sign-in, run at connect** (chosen) |
|---|---|---|
| The person does | Connects once. Existing sign-ins move to the host with no browser step | Sees a second browser round trip per server, often a consent click |
| Mac, with the host or relay down | Shared servers stop working (below) | Nothing changes |
| Lock my cloud, or removing the host | **Signs the Mac out too**: Lock revokes the grant upstream | The Mac stays signed in |
| To build | A channel for the Mac to get tokens, a change to the Mac's own path (#579), and a move of existing sign-ins | Built in S3 (`signInMcpServerForCloud`). Only what starts it changes |
| Risk | None from a second grant | A server may end the first grant when the second is made |

**A, if chosen.** The host is the only refresher and the Mac asks it for access tokens over the pinned link, then calls the server itself. The Mac deletes its refresh token. While the Mac is online and the host or relay is not, each shared OAuth server works until its cached access token expires (each server sets that, often about an hour), then every call to it fails, and Connect and Disconnect fail too. Sending every call through the host instead would make them fail at once. A Mac with no network cannot reach a remote server either way. A host rollback restores a spent refresh token, so that server needs signing in again.

**B, how "automatic" works.** When a Connect on the Mac succeeds and a host exists, the desktop starts the second sign-in at once, with no button. A browser that still has the session returns quickly, but most consent screens cannot be skipped, so it is **not guaranteed silent**. If the person closes it, the row says **Not shared yet** with a **Share** action, and nothing nags. The Mac then tests its own sign-in: if the server ended it, Sideboard says so and the person picks one side for that server. This can happen: where a server supports it, both sign-ins use the same client ID (`https://www.sideboard.build/oauth/mcp-client.json`).

**Recommendation: B.** The Mac never comes to depend on a small always-on machine, locking the cloud in an emergency does not sign the person out of their tools, it matches the ChatGPT sign-in in §22.3 (the host has its own), and it is built. The price is the extra consent. **A is the only way with no extra click**, if that matters more than the Mac working while the host is down.

A dead grant on the host shows **Needs sign-in** on the Mac. Only the Mac can redo it, because the redirect returns to `127.0.0.1`.

### 23.3 Servers connected before there is a host

- **At approval**, the sheet lists them all. Servers with static headers, or no sign-in, are sent at once. For OAuth servers, B runs the sign-ins one after another from that one approval, and any can be skipped; A moves them with no browser step.
- **A host that was already approved** shares them after the update, with a one-time notice that lists them and their off switches. A server the person switched off on the host stays off.
- **A rebuilt or relocked host** needs the sign-ins again.

- **The guided setup (§24.2, proposed)** runs these sign-ins before the host exists and sends the grants once it does.

### 23.4 Servers that cannot move

- **Local (stdio) servers** run a program on the Mac, with the Mac's files and logins. They stay on the Mac.
- **HTTP servers on `localhost` or a private network** are reachable only from the Mac, and stay there too.
- Both show **This Mac only**, with the reason, and no cloud switch. A cloud launch leaves them out.
- **Built (slice M1, #685):** the Mac and the host both refuse local and private addresses. The full rules and the one known gap are in §8.

### 23.5 Build slices

| Slice | What | Check |
|---|---|---|
| M1 (built, #685) | Refuse local and private addresses, on the Mac and the host | A `localhost` server is never pushed, and the host refuses one already in its vault |
| M2 (built, §23.7) | Shared by default, the opt-out stored on the Mac, the second sign-in at connect and at approval, the notice, the **This Mac only** label | A newly connected server is callable from a cloud workspace with no setting changed; an opted-out one is in neither the vault nor the outbox; the Mac's sign-in still works; a destructive tool still asks |

### 23.6 Decision

**D6. OAuth servers: decided (2026-12-24), a second sign-in run automatically at connect** (§23.2, B). Not chosen: the host holding the one login, with the Mac depending on it.

**Not measured.** Whether a real server shows consent again, or ends the first grant, needs real accounts. M2 was tested against fake servers only.

### 23.7 As built (M2)

**Where it lives.** `cloud/mac-mcp.ts` (what may go, the second sign-in), `cloud/mac-pushed.ts` (what is pushed and when), `cloud/mac-mcp-unshare.ts` (taking one back), `cloud/mac-mcp-share.ts` (sign-ins at connect and approval, each row's state, the notice), and in the desktop `CloudMcpShare.tsx`.

- **Shared by default.** Once the host is approved, every enabled remote server that can move is pushed at approval, when it is added, and at each sync. No setting is involved. Settings → Environment and Connector keys are still off until chosen.
- **This Mac only.** A checkbox on the server’s row, on the approval sheet, on the notice and on the add form (when this Mac has a cloud). It and **removed by the person** are kept by server id in `mcp-cloud-choices.json`, not `mcp-servers.json`: an older build rewrites that list and drops fields it does not know. So both hold with no host, a rebuilt host, an edit and a downgrade. A choices file that cannot be read keeps every server on the Mac and revokes nothing. Such a server is never a candidate, signed in for, or resolved from the outbox.
- **Taking one back.** This Mac only, turning a server off, removing it, disconnecting it, editing it to a local address or a GitHub, Fly or Sprites token, or (for a server that signs in) changing its URL: the Mac strips it from unsent pushes, drops a sign-in it had not sent, and signs a `revoke-secret` entry for the version the host holds. The host removes the item and ends its own grant. The entry goes through the relay, so this also works while the host is off. A push already sent and not yet answered is revoked at the next version too, and is never sent again with that server. Sharing it again pushes a newer version, recorded as a new push even when nothing about the server changed, so every way of taking it back works again.
- **A private answer alone revokes nothing.** A VPN or split-horizon name can answer privately for a while. The host keeps what it has, and only an edit to such an address takes it back.
- **An unreadable `mcp-servers.json` revokes nothing**, so a half-written file is not read as every server removed.
- **Removed from the cloud.** A server the person removes from a phone or Settings → Cloud gets its own mark that only **Share** on its row, or switching This Mac only off, clears. Turning it off and on, Connect or Reconnect, an edit and **Also in my cloud** do not. The mark is checked where the shareable list is built, so it covers every push and sign-in. The Mac reads the relay’s copy of the signed log before each push and Connect, so a removal made on the phone counts before anything is sent; each signed removal counts once. A removal of an older version does not count against a server an older build pushed again since.
- **The second sign-in** starts after the Mac's Connect or Reconnect succeeds, and after Approve (one after another, each with **Skip**). Approve no longer fails when one fails: the row says **Not shared yet** with **Share**. A server that signs in is never first pushed without its own grant. A host approved before M2 gets the other servers at the next sync, and each one that signs in waits for **Share** (no browser opens unprompted).
- **One sign-in at a time.** After the second sign-in the Mac refreshes its own token (or runs Test, where there is no refresh token). If the server ended it, the Mac's Reconnect card says so. Reconnect keeps the server on this Mac and takes it out of the cloud, with no further second sign-in; **Share** moves it back.
- **The notice.** The approval sheet states the default and lists the servers. A host approved before M2 gets one Needs you card, and one desktop notification ever (`stack.mcpNotifiedAt`). Until **Got it** (`stack.mcpNoticeAt`), no server that was already registered and is not yet on the host is sent or signed in for (`stack.mcpHeld`); its row says it is waiting. **Share** on a row sends that one sooner. A new approval marks the notice read at its commit, so no card or notification follows it.
- **Tokens.** A second sign-in that returns a GitHub, Fly or Sprites token is revoked at its server and not sent, and the host refuses one too (`withheldMcpReason` now reads the grant).
- **Destructive calls** still ask (S3, unchanged).

- **What the host says.** The Mac asks the host's `status` about every 30 s while it holds a server, and each time Settings → Cloud reads the policy. Two states come from it, kept in the Mac's cloud state (`stack.mcpOff`, `stack.mcpNeedsSignIn`; ids only) and worded the same on Settings → Connectors and Settings → Cloud (`CloudMcpShare.tsx`):
  - **Off in your cloud:** switched off in Settings → Cloud. The host keeps that switch when the server is unshared, so the Mac keeps it too, and a server shared again does not read Shared first.
  - **Needs sign-in for your cloud:** the host's grant stopped working (`status.mcpNeedsSignIn`, the ids its broker marked `needs-auth`). The row and a Needs you card offer **Sign in**, which runs the second sign-in and pushes the new grant. It counts in the Needs you badge. The host learns a grant is dead when a call or a refresh fails, so the state shows after a cloud agent has tried the server. A host from before this reports the switch but not dead sign-ins.
- **The Mac's own removal** is marked in its record before the revoke is signed (`revoking`), so it never reads as **You removed it from your cloud**, and is signed again if the app stopped in between.

**Checked by** `cloud/cloud-mcp-share.test.ts` (a real relay and host, fake MCP and OAuth servers). Not run against a real host, a real server or a browser.

## 24. Deploy from the app into the person's own Fly account (proposed 2026-12-24)

**Status: the person decided D7 and D9 to D12 on 2026-12-24 (§24.9). Design only; nothing here is built. P0 ran the same day (§24.10).** The person's direction: no hosted or SaaS tier for now. Cloud stays in each person's own account, and setup becomes "a button in the app that deploys into their own Fly account". The bar: "I just want it to feel a smooth as possible". So §9.4's pane offers Off and My cloud, with no hosted choice. **Later the same day: assume an agent does the setup for the person (§24.11).** The button stays and starts the same run.

**What makes this smaller than it sounds.** A new stack uses no Fly apps, Machines or volumes: the host is a Sprite (§21.24). The deploy uses the Fly login for one thing, minting Sprites org tokens (`cli/deploy-sprites.ts`, `cli/sprites-mac.ts`, `sprites/host-fly.ts`), plus an optional WireGuard peer check in `status`. So the app needs permission for **one organization's Sprites**, not for the Fly account. This section covers Sprites stacks. Machines stacks stay on the CLI.

### 24.1 One guided setup

The person asks their agent to set up cloud (§24.11), or presses **Set up cloud** in Settings → Cloud. Either starts one run. Before anything bills, a card says what will be made, the monthly estimate (host about $12–16, plus workspace use) and the spend limits ($20 per workspace, $30 stack budget), and the person confirms it. The steps:

| # | The person does | Why it cannot be removed |
|---|---|---|
| 1 | Signs in to Sideboard's relay, one browser approval. Skipped if already signed in (Settings → Remote) | The relay is how the Mac and phone reach the host |
| 2 | Approves **Sign in with Fly** in the browser, or makes an account there first | The account is theirs, and Fly must hear it from them |
| 3 | Adds a card on the Fly billing page the app opens | Money and card details go to Fly only |
| 4 | Clicks **Authorize** for Claude | A grant to their subscription, on Anthropic's own page |
| 5 | Clicks **Continue** for ChatGPT | The same, on OpenAI's page |
| 6 | Approves each OAuth MCP server, one after another, any skippable | Each server's own consent; a second grant (D6) |
| 7 | Creates their **GitHub App** on GitHub's page, then installs it and picks the repositories | The app is theirs, and only they can grant it repositories (§24.2) |

Then they wait, and a cloud workspace opens on the project they started from, with the cursor in the composer. **Nothing is typed, copied or pasted.** A person with no OAuth MCP server, already signed in to the relay, makes six browser visits.

**Removed or automated:**

| In today's preview ([cloud-preview.md](../cloud-preview.md)) | Now |
|---|---|
| Install Docker, check out the release, build two bundles, set two variables | The release publishes them; the app downloads and verifies |
| Install the Fly CLI and the Sideboard CLI, open a terminal | Fetched or built into the app |
| Create or choose a Fly organization; type its slug and the Sprites slug | The app creates a dedicated one (`fly orgs create`) and reads both. **Use an existing one** is a link |
| Change to the Developer plan; turn on Sprites 2 | Not needed for a new organization: flyctl says new ones "start on the Developer plan" on accounts that have it, and an organization that never used Sprites starts on Sprites 2 |
| Choose a stack name and region | Generated |
| Run `claude setup-token` and paste the result | The app runs it and reads the token (§24.2) |
| Read a device code and type it at OpenAI; turn device-code login on in ChatGPT settings | An ordinary browser sign-in (§24.2) |
| Make a fine-grained GitHub token and paste it | Two clicks on GitHub: create their app, install it (§24.2) |
| Compare a pairing code and press Approve | Automatic (D11) |
| Run `deploy` again after approving | The same run continues |
| Ask the Lead for a first cloud workspace on a branch | The first one is made: the current project's default branch |

A project with no GitHub remote cannot have a cloud workspace; setup then ends on the pane and says so. The app can tell that the card is in: until then `fly tokens create sprites` fails with 402 and names the billing page (`fly.io/organizations/<slug>/checkout`), so the sheet retries it.

**Order: everything the person does comes before anything that bills.** Steps 1 to 7 run on the Mac and create at most an empty organization. The rest runs unattended.

**The card comes before the token.** A new organization cannot mint a Sprites token without one, so the Fly session cannot be logged out until step 3 is done. **Decided by the person (2026-12-24):** it stays open across the card step for at most 15 minutes, then the app logs out and asks for the Fly sign-in again.

1. Create the host, upload its bundle, approve it.
2. Build the workspace template and mint the stack's tokens.
3. Send the sign-ins, MCP grants and the GitHub App's key to the host through the sealed push (§6.2), then delete the Mac's copies.
4. Make the first workspace.

### 24.2 The sign-ins inside the flow

Measured 2026-12-24 on the Mac: Claude Code 2.1.358 and codex-cli 0.180.0 in a sandbox with a new empty home, no outside network and no browser, against fake servers on loopback. No account was used.

**Claude: the app can run `setup-token` itself.**

| Observed | So the app |
|---|---|
| Needs a terminal (§22.9) | Runs it in a pseudo-terminal, wide enough not to wrap |
| Opens a link whose redirect is `http://localhost:<port>/callback`, scope `user:inference` | The person only clicks Authorize |
| After one callback: "Long-lived authentication token created", with the token on its own line. No file in its config directory holds it | Reads the `sk-ant-oat01-` value |
| Still running 60 s later | Ends the process once it has the token |
| Denied: "OAuth error: No authorization code received", "Press Enter to retry" | Shows that it failed, with **Try again** |
| Left alone: waits, showing a second link and "Paste code here if prompted" | Times out; offers **Try again** and **Paste a token instead** |

- It runs the person's own unmodified `claude` with a clean environment and a temporary `CLAUDE_CONFIG_DIR`, so no setting or variable of theirs redirects it. The terminal output is never logged.
- Reading the output is not a documented interface, and the Mac's `claude` is whatever version they have. The paste field stays for the day it changes.
- **What this changes about the risk in §22.1:** Sideboard starts the sign-in and reads the token, where before the person pasted it. That sits nearer the legal page's "offer Claude.ai login" and "collect" than a paste does.
- The token lasts a year. The pane shows the date and **Renew** runs the same click.
- Measured with a real sign-in (§24.10): the app read the 108-character token from the terminal, no Keychain item or file held it, and the Mac's own Claude item did not change.

**ChatGPT: a browser sign-in made for the host** (D12, decided).

- `codex login`, with a temporary `CODEX_HOME` and `cli_auth_credentials_store="file"`, completed from one callback on `127.0.0.1:1455` and wrote `auth.json` there.
- Copied to a different home, `codex login status` reported it logged in, and a refresh sent the copied refresh token. OpenAI documents copying this file to a headless machine as a fallback ([authentication](https://learn.chatgpt.com/docs/auth)).
- The app sends it to the host and deletes its own copy, so one machine holds it. It is a second login, not the Mac's own.
- The file also held an `OPENAI_API_KEY` from a token exchange. The app removes it before sending: D4 uses the subscription only.
- 0.180.0 writes two fields 0.177.4 did not (`login_owner_id`, `oauth_provenance`), so §22.4's fixture must cover the version the host runs.
- Measured with a real sign-in (§24.10): a second machine used and refreshed the copy, and the Mac's own login kept working. This account's file held no `OPENAI_API_KEY`. The device code of §22.3 stays as the fallback.

**MCP.** D6 stands: a second sign-in per OAuth server. `prepareCloudMcpGrant` already keeps a grant sealed on the Mac until it is pushed, so these run before there is a host, one after another. A skipped server shows **Not shared yet**. Servers with a static header or no sign-in are sent with no step. Local ones stay on the Mac (§23.4).

**GitHub: the person's own GitHub App** (decided 2026-12-24; replaces D10; **built, #688, §16**). The person said yes to building the GitHub half of S4 now. Nothing from the Mac's `gh` sign-in goes to the cloud.

- **Register.** The app opens GitHub with a [manifest](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest) that presets the name and permissions; the person presses **Create GitHub App**. GitHub returns a code to a loopback address, and the app exchanges it, within GitHub's one hour, for the app's ID and private key. Then the person installs it and picks repositories. Neither page has been run.
- **Keys.** The private key is held sealed on the Mac until the host takes it, then only in the host's vault. The host makes one-hour installation tokens for the workspace's one repository.
- **Private, so one app per owner.** A private app [can be installed only on the account that owns it](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/making-a-github-app-public-or-private). Proposed: register it under the owner of the first project's repository. A repository of another owner needs another registration there, which for an organization takes someone allowed to create apps in it. **D10 reached every repository the person could; this does not.** A project the app does not cover says so, with the link to fix it.
- **The token is never on the machine.** The workspace holds a placeholder, and the cloud host swaps in the token at the proxy (§2.5). Clone, fetch, push and `gh` all go through it. This is the one swap built: a real token on the machine could merge by itself.
- **Merge needs the person's approval,** signed by their Mac or phone and bound to that pull request, head and base (§2.5). Default-branch deletion, force pushes, tag pushes and deferred merges are refused.
- **No other GitHub credential may get through, or the approval means nothing** (proposed). Env files reach the workspace with GitHub tokens left out (§25.5, decided 2026-12-24), but the filter goes by name and shape and can miss one. So on GitHub's hosts the proxy refuses a request carrying any credential but the workspace's placeholder, and a launch releases no `GH_TOKEN` or `GITHUB_TOKEN` key.
- **Lock** and **Remove cloud** delete the key from the host. Only GitHub can uninstall or delete the app, so **Remove** links to its page.

### 24.3 Permission to act in the Fly account

Read from Fly's docs on 2026-12-24.

| Way | What the app ends up with | Verdict |
|---|---|---|
| A. Paste a Sprites token made in the dashboard | Full access to one organization's Sprites. Never expires | Kept as a fallback for an existing organization. It cannot create one |
| **B. Sign in with Fly:** the app runs flyctl's own `fly auth login`, creates the organization, makes a Sprites token with `fly tokens create sprites`, then `fly auth logout` | The same token. For that minute also a CLI session, which "reaches everything the user can" ([auth.md](https://fly.io/auth.md)) | **The button** (D7) |
| C. Fly's MCP OAuth (`mcp.fly.io`) | A consent screen with organization, name prefix and Sprite cap | **Cannot drive the deploy.** Its tokens are for `https://mcp.fly.io`, and its [tool list](https://mcp.fly.io/guide.md) has no token mint, service grant, URL, label or spend-limit tool |
| D. Agentic registration (auth.md, `service_auth`) | A 24-hour token | Rejected: personal organization only, and a time-limited token cannot create the stack root |

The [scoped tokens](https://docs.fly.io/sprites/sprites-2/scoped-tokens.md) page is what A and B rest on. A dashboard token made without an expiry, or `fly tokens create sprites` with no narrowing flag, is a full-access root that can mint. `POST /v1/tokens` without `ttl` makes another root; with `ttl`, a child.

**How the stored token is used**, in place of minting from the Fly login: a short-`ttl` child per command; a new root for each stack deploy, whose children the host holds (§21.3); and the same token for Lock, the forgotten-device cleanup, spend limits, `status` and `destroy`, which today each need `fly auth token` on the Mac.

A `ttl` child is not narrower in what it can do: it set spend limits, link grants, URL settings and labels. It only expires, and cannot make a root.

**flyctl.** Fetched on first use, with version and SHA-256 pinned in the app (the macOS arm64 archive of v0.5.42 is 53 MB; Apache-2.0). `FLY_CONFIG_DIR` points at a new owner-only directory, so it never reads or changes `~/.fly`. The session is logged out and the directory deleted when the Fly step ends, fails or is cancelled, and at startup if a crash left one.

**Where tokens and sign-ins are kept, and out of chat.**

- On the Mac, encrypted files under `~/.sideboard/cloud` (`writeSecureJson`). Not `state.json` (plain text, owner-only), `stack.toml` or settings. The sign-ins are there only until the host takes them, and **Cancel setup**, or a week without finishing, deletes them.
- On the host, the vault (§6.1) and, for the stack's tokens, its root-only file (§21.3).
- Read from a sign-in process's output or file, or typed into a password field, in the main process. The window learns "connected" or not.
- Never in a chat, transcript, agent environment, tool result, log, the relay or the phone. Error text is redacted as Fly errors already are (§16).
- An agent drives setup, update and removal through methods that never return a secret; the person confirms what spends, deletes, revokes or widens access (§24.11). What that does not stop is set out there.

**What this does not protect against.** An agent on the Mac runs as the person. The key for these files is stored in the login Keychain with the `security` tool, so the same tool can read it back (from the code, not run), and an agent with computer use turned on could press a button. Today's `~/.fly` session has the same exposure and reaches the whole account.

**Revoking.** **Remove cloud**, or the dashboard's Sprites tokens page. Deleting the connect token there does not end the stack's tokens, because the stack root is a separate root: Lock or Remove does.

### 24.4 Resume, cancel and what bills

- **Saved after every step.** A quit, a crash or a closed tab resumes at the first unfinished step. A finished sign-in is not asked for again.
- **The unattended part restarts by itself** when the app next opens. Quitting during it asks first.
- **Cancel setup** removes every Sprite it made, revokes its tokens and deletes the Mac's copies. The empty organization stays.
- **Nothing is left running.** Today the host is created never to sleep (`HOST_SPRITE_CONFIG`, `autoIdle: false`), so an abandoned deploy bills around the clock. Instead it is created able to sleep and set to stay awake as the last step. The template already sleeps. Abandoned, the stack costs storage only. Measured with stand-in services (§24.10): a Sprite allowed to sleep did so within about 30 s of the last API call, even with an outbound connection open, and a keep-awake hold kept it running for the time asked. So setup holds the host with keep-awake leases from its first step, and a finished host must never sleep or it leaves the relay. **Not measured:** the real `link` service.

| Stopped at | The person sees | Possibly billing | What happens |
|---|---|---|---|
| Any sign-in | That step, earlier ones ticked | Nothing | Try again |
| No card yet | The billing step | Nothing | Open the page again |
| During the unattended part | Progress, resuming | Sleeping Sprites' storage | Continues by itself; **Cancel setup** |
| A sign-in rejected by the time it is sent | That sign-in again | As above | One click, then continues |
| Fly token revoked, or a plan limit | Reconnect, or the plan's limit | Whatever exists | Reconnect, or open the plan page |
| Another Mac, or this Mac's records lost | Before approval: re-pair. After: this Mac cannot adopt or remove it | The whole stack | §18.5 recovery, or delete in the dashboard |

**Two faults in today's code stop a resume** (read, not run):

- **A crash after minting a stack root** leaves a token no record names. The next run finds two candidates and asks the person to revoke one in the dashboard (`convergeSpritesWorkspaces`). Fix: record the id the create returns, and revoke strays.
- **A crash between creating the host and recording it** leaves a Sprite that both deploy and remove refuse (`SpritesHostFly.createApp`). Fix: write the generated name down before creating, and adopt it on resume, only in an organization the app made.

### 24.5 Update

The app updates itself and the stack does not, so the app must keep talking to the previous release's host. The pane shows both releases and an **Update** button. The engine is `sideboard cloud upgrade` (§9.3, built 2026-12-27); the button, the two releases in the pane and steps 4 and 5 are not built.

1. Refuse while a cloud turn runs. No checkpoint of the host: it would hold the vault (§21.24, §25.1).
2. Upload the new host bundle, check its digest, unpack it beside the one that runs, switch and restart `link`. Same disk, so identity key, vault and store stay.
3. Build the release's template, mint a new stack root and children, restart the host on them, revoke the old root (the existing converge).
4. Upgrade existing workspaces at their next start: the Mac uploads the new workspace bundle, checks its digest and restarts their services. **Not designed before and not measured:** §9.3's "at its next start" was written for Machines.
5. Delete the old template once nothing needs it.

A failed host update puts the previous install back. Migrations stay forward-only (§9.3), and a restore must not bring back revoked state (§4). A stopped update resumes as setup does.

### 24.6 Status and remove

**Status** shows what `cloud status` checks today, as a list with a fix beside each problem: the host's state and approval, its identity key, the relay listing, spend limits, unexpected tokens and a workspace URL that is not private. It adds both releases, workspaces by state and the month to date, which §9.1 lists and `status` was not seen to report. Reading never wakes the host. The WireGuard peer check needs a Fly login, so the app drops it and the CLI keeps it.

**Remove cloud…** lists what is deleted: every Sprite of the stack (checkouts, **including unpushed work**, and cloud chats), the vault and its sign-ins, the stack's tokens and Connectors, and the relay device. The person types the stack name. §9.1 says `destroy` exports chats to the Mac first, but `destroy()` has no export step (read, not run): either Remove gains one or the confirmation says they are lost. Afterwards the app revokes a token it created, or links to the dashboard for a pasted one, and forgets it. The Fly account, organization and card stay. A failure keeps the Mac's records, and **Remove** again continues.

**Wait for the Sprites to leave the list before revoking the token.** In P0 the list still showed four Sprites right after their deletes succeeded; minutes later none were left.

### 24.7 What stands in the way today

| Today, from the code | Where | Needed |
|---|---|---|
| The app cannot get the Sprites bundles by itself. The release publishes both and the CLI downloads and verifies them (§9.3), but that lives in the CLI | `bundleSource` in `cloud-command.ts` | The app downloads and verifies them too |
| Commands need a terminal (`deploy` and `destroy` require a TTY) and the npm CLI; Settings → Cloud is read-only | `humanOnly`, `cloudCliDeps` in `cloud-command.ts`; `CloudSettings.tsx` | Move the wiring into core; the main process calls it |
| flyctl must be installed and logged in, and the code calls `fly auth token`, which auth.md calls deprecated | `defaultFlyToken`; `cli/sprites-mac.ts` | One Sprites-access seam with a stored token as a source |
| The person types two org slugs, and `init` calls the Fly API | `cloudInit` in `cli/manage.ts` | The app fills both |
| The host never sleeps from the moment it is created; two crash points need the dashboard | §24.4 | The fixes there |
| `upgrade` is a terminal command: the app neither shows that the host is behind nor offers to move it | `cli/upgrade.ts` (§9.3) | Update (§24.5) |
| No subscription sign-in in cloud turns | §22, proposed | §22.7's slices |

The proposal was that, for the release to be trusted, the bundle job runs before the desktop build and the app carries the two SHA-256 values, and that a failed bundle job still does not block the desktop release. **Built differently (2026-12-30):** the values are labels on the release's images, and the desktop build waits for nothing (§9.3, *Sprites bundles*, which says what that gives up).

### 24.8 Build slices

| Slice | What | Check |
|---|---|---|
| P0 (run, §24.10) | Spike with the person's OK, on a throwaway organization and their own sign-ins | Recorded answers: `fly auth login` and `orgs create` work with no terminal and a fresh `FLY_CONFIG_DIR`; what a new organization needs before its first Sprite; the minted token survives logout and makes roots, children, link grants, spend limits and Connectors; the host sleeps when allowed to; real Claude and ChatGPT sign-ins work from a Sprite; the Mac's own logins still work. Everything destroyed and revoked |
| P1 | The release publishes both bundles; download and verify | With no Docker or checkout, `deploy` against the fake Sprites API uses the release's bundles; a changed byte is refused |
| P2 | The Sprites-access seam, and the two resume fixes | Fake API, no flyctl: deploy, Lock, status and destroy pass; a kill at each call, then a rerun, finishes with no stray token or Sprite |
| P3 | The setup run and its agent methods (§24.11): states and error names, confirmation cards, caller identity on agent RPC; safety.md updated | Against the fake API, a run driven only by the methods finishes. Each error returns its `next`. A second chat attaches and makes nothing twice. `answer_ask`, `send_to_chat` and a copied card cannot confirm; a changed plan asks again. A worktree chat and a scheduled or cloud-woken turn are refused |
| P4 | The sign-in steps: runners for `setup-token` and `codex login`, MCP grants, sealed holding, the GitHub App | Against fake servers, each finishes from one callback; deny, timeout and cancel leave no process or file. Canary secrets appear in no method result, card, transcript, log, command line or environment |
| P5 | Sign in with Fly, and the organization | On a test account: one approval ends with a stored token, `~/.fly` unchanged and the session revoked. With no card, the session is logged out at 15 minutes, also after a quit and reopen, and the app asks to sign in again |
| P6 | Person steps on Mac and phone, the pane, end to end | Fake API: quit after each step, reopen, it resumes; an abandoned run leaves nothing awake; a code typed on the phone's card reaches the Mac and no transcript. One real run by the person, driven by their agent: no paste into chat, no terminal, a workspace that answers |
| P7 | Status and Remove | Remove happens only from the card with the typed name, and leaves no stack Sprite, grant or token; a failure keeps state and a retry finishes |
| P8 | Update | N to N+1 in the fake: identity key and vault unchanged, old root revoked, an existing workspace runs N+1; with a turn running it asks first; killed at each step, it resumes |

In that order. Steps 4 and 5 of the flow use §22's sign-ins (SL2 and SL3, built). Step 7 needs the GitHub half of S4 (§16).

### 24.9 Decisions

The person decided all five on 2026-12-24.

- **D7. How the app connects: Sign in with Fly** (§24.3, B). It is what lets the app create the organization. It costs a downloaded flyctl and a session that reaches the whole account: about a minute, or up to 15 while the card is added (§24.1).
- **D9. Existing workspaces on update: upgraded in place** at their next start (§24.5).
- **D10. GitHub: replaced 2026-12-24.** It was the Mac's `gh` sign-in. The person said yes to the GitHub half of S4 instead: their own GitHub App, per-repository tokens, and a merge only with their approval (§24.2).
- **D11. Approving the host: automatic** for the host made by a run the person confirmed. §2.3's gate is already an automatic key comparison on the deploying Mac, and the confirmation is the consent (it was the button press before §24.11). A deploy from the CLI still asks.
- **D12. ChatGPT sign-in: a browser sign-in on the Mac, handed to the host** (§24.2). It replaces the device code of §22.3, and the earlier rule of `codex login --device-auth` per machine. The login file crosses to the host once. P0 showed the handover works (§24.10).

D8 (require the Developer plan) mostly goes away: flyctl says new organizations start on it on current accounts. Elsewhere the sheet opens the plan page.

### 24.10 P0 results (2026-12-24)

Run with the person's sign-ins, on a new organization in their existing Fly account, with flyctl 0.5.42, Claude Code 2.1.347 and Codex 0.177.4 on the Sprites. The template and launch code were PR #685 at `d4a10ed8`. It merged as `a9184f36`: the template and pins are unchanged since the test; the launch changed only so that an unstated autonomy gets Default permissions. Sprites, tokens and the organization were removed afterwards.

| Check | Result |
|---|---|
| `fly auth login` and `orgs create` with no terminal and a fresh `FLY_CONFIG_DIR` | **Passed.** `~/.fly` unchanged |
| What a new organization needs before its first Sprite | A card, before even the token mint (§24.1) |
| `fly tokens create sprites`, then `fly auth logout` | **Passed.** The session ended; the token kept working |
| The token: another root, a `ttl` child, link grant, spend limit, Connector, revoke by id | **Passed.** A child cannot make a root (403). The Connector used a made-up credential |
| The app learns the Sprites organization slug | **Passed.** It is the Fly slug, on any Sprite's record |
| The app reads a real `claude setup-token` and a real second `codex login` | **Passed** |
| PR #685's template on a real Sprite; versions equal the pins | **Passed**, 134 s including a 233 MB upload |
| Real Claude and Codex turns at full autonomy: run a command, edit a file, commit | **Passed**, both, as `agent` with no-new-privs. Codex `workspace-write` worked. **The egress proxy was not in the path** (its service was removed on the test forks) |
| Hosts a turn needs | Claude `api.anthropic.com` only, Codex `chatgpt.com` only. The preview's Codex list (`api.openai.com`) is wrong for a subscription |
| Two Sprites using one ChatGPT access token at once | **Passed** |
| Access token lifetime; a second machine refreshes; the older token afterwards | 240 h; **passed**; still worked minutes later |
| `codex logout` on that machine | Revokes: saved refresh token 401 `refresh_token_invalidated`, sent access token 401 `token_revoked` |
| The Mac's own Claude and Codex sign-ins afterwards | **Passed** |
| Files written with the Sprites file API, read in `/dev/shm` | **Failed.** Not visible to processes; delivery needs `exec` |
| A host allowed to sleep sleeps; keep-awake holds it | **Passed** with stand-in services, not the real `link` |
| Everything destroyed and revoked | **Passed**, on a second run (§24.6) |
| Revoking the Claude token stops a sent copy | **Not run.** The person kept the token, in the Mac's Keychain |
| Codex through a Connector (PR #685) | **Not run.** No API key was set up |
| flyctl fetched by the app on a Mac that never had it; a brand-new Fly account | **Not run** |

**Not measured.** No Fly account was used and nothing was deployed. P0 lists what still needs real accounts.

### 24.11 An agent sets it up (direction, 2026-12-24)

The person: "with the cloud setup, it should be assumed that that an agent will set it up for users". So the normal path is that they ask their agent, the agent drives, and the person is asked only for what must be them. **Set up cloud** in Settings stays and starts the same run without an agent. Design only.

**Today, from the code and [safety.md](safety.md).** An orchestrator can already walk someone through the preview (`get_setup_guide`) and propose a setting that only the person's answer applies (`set_setting`). Deploying is the person's: safety.md says keys, sign-ins and cloud deploys never pass through an agent, and the CLI asks for a terminal. This direction changes the deploy half of that rule. The secrets half stays. The slice that builds this updates safety.md.

#### The run and what the agent calls

One **setup run** per stack, held by the app and saved after every step. The pane, the cards and the agent all read it.

| Method | What it does |
|---|---|
| `cloud.status` | Read only: health, releases, workspaces, what exists and what it bills (§24.6) |
| `cloud.setup` | `start`, `resume`, `retry` or `cancel` the run; returns its state |
| `cloud.update`, `cloud.remove` | Prepare the work; what needs the person raises a card |

Every answer has the same shape: `state` (`running`, `needs-person`, `needs-confirmation`, `failed`, `done`), the step and the finished steps, `next` (`wait`, `retry`, `ask-person`, `stop`), an error name with one plain sentence, and what is billing now. **It never has a token, key, sign-in code or link, or a path to one.**

- **Safe to repeat.** A second call or chat attaches to the same run. Each step is idempotent, which makes §24.4's two fixes requirements. A finished sign-in is not asked again. The agent does not poll: the chat is woken when the person finishes a step.
- **Who may call.** `cloud.status`: any orchestrator. The rest: an orchestrator, in a turn the person started, never a scheduled run, a cloud-woken turn or an assistant connector. A worktree chat asks the person to ask the Lead.
- **Where.** Agent RPC, which first needs a verified caller identity ([agent-rpc.md](agent-rpc.md)'s follow-up: it is why the settings tools are orchestration MCP today).

#### What the person is asked, and how

**Sideboard writes the card, not the agent.** It is a `forPerson` question bound to the run and step, shown in the composer, Needs you and on the phone, as the settings cards are. Picking its button makes the app open the page, so the agent never holds the link. The card closes itself when the vendor answers. The agent adds a line on what is next and why.

The Mac runs setup, so it must be on. From the phone:

| Step | From the phone |
|---|---|
| Relay sign-in | Already done if the Mac is signed in |
| Fly sign-in | Approve on the phone; Fly then shows a code, typed into a field on the card that goes to the Mac and not into chat. **Not measured** |
| Card, on Fly's page | Works |
| Claude | `setup-token`'s second link and its paste field, the same way. **Not measured** |
| ChatGPT | The device code of §22.3, which needs device-code login turned on in ChatGPT |
| MCP servers | Wait for the Mac, or skip |
| Create the GitHub App | **Needs the Mac:** GitHub returns to an address on it |
| Install it and pick repositories | Works |
| Confirmations | Work |

So a setup started from a phone pauses at the GitHub App until the person is at the Mac. Nothing billable has started by then (§24.1's order).

#### What stays the person's decision

| Always a card the person answers | |
|---|---|
| **Spending** | Creating the cloud (what is made, the monthly estimate, the limits), raising a limit or budget |
| **Deleting** | Cancel setup once something is made; Remove cloud, with the stack name typed on the card; an archive that loses unpushed work |
| **Revoking** | Lock; revoking a key, assistant or device; disconnecting Fly |
| **Wider access** | A phone added; a second GitHub owner; an MCP server shared to the cloud; approving a host that this confirmed run did not make |

Everything else the agent does alone: status, retry, resume, and an update that stops no running turn and adds no cost or access. A card is bound to the exact plan, so a changed plan asks again. No Sideboard method answers it: only the person's own composer, Needs you or phone does, and `answer_ask`, `send_to_chat` and a look-alike `ask_user` cannot (the rule the settings cards already follow).

#### Secrets: what is enforceable

**Enforceable, and tested.** Sideboard's methods, cards, transcripts, logs, command lines and process environments carry no token, key, code or sign-in link. The sign-in programs are children of the app's main process, which reads them itself and passes the secret to sealed storage and then the host. A code typed on a card goes the same way.

**Not enforceable on the Mac**, because an agent there runs as the person (D5):

- **It can read them if it goes looking.** The vault key is in the login Keychain, written with the `security` tool, which can read it back (from the code, not run), so sealed files are not sealed from it. `codex login` writes `auth.json` to its temporary home, and flyctl keeps its session in its temporary directory for up to 15 minutes. The Mac's own logins are already readable.
- **It can click.** With computer use on (off by default), or a browser tool driving the person's signed-in browser, an agent can approve a vendor's page or a card.
- **It can go around.** With a shell it can edit Sideboard's files or give the CLI a pseudo-terminal. The CLI's terminal check is not a boundary.

So these rails stop a mistaken or prompt-injected agent that uses the tools it is given. They do not stop one that sets out to take the person's credentials. Raising that bar (a vault key only the signed app can read, or Touch ID for it) is **not designed or measured**.

#### When a step fails

| What failed | `next` | The agent |
|---|---|---|
| Network, or a vendor error | `retry` | Retries up to three times, further apart, then stops and says |
| A sign-in refused or timed out | `ask-person` | Raises the card once more, then leaves it |
| No card, a plan limit, a missing permission, a revoked token | `ask-person` | Names the page to open |
| A bundle that fails its digest, a host key mismatch, a Sprite or token the run did not make | `stop` | Does not retry or work around it |
| Anything else | `stop` | Reports the error name |

The agent never works around the run with flyctl, the CLI, a vendor dashboard or a browser, and never asks for a key or code in chat. On stopping it says what failed, what exists and is billing, what it needs from the person, and how to cancel. The pane shows the same facts from the run itself, so the person does not depend on the agent's summary.

#### Status, update, remove

- **Status** is read only and never wakes the host.
- **Update** (§24.5) the agent runs itself, unless turns are running (the host restarts) or the release needs new access, which raise a card.
- **Remove** (§24.6) the agent prepares: it lists what will be lost, unpushed work first, and raises the card. It cannot type the name or answer.

## 25. One workspace, mirrored (2026-12-24)

**Status: the person's direction, 2026-12-24; design only.** Their words: "the idea for sideboard is that agents, orchestrators and workspaces are neither local or cloud, the chats and workspaces are mirrors and the tooling changes per interface. The cloud really only leads when the makebook is offline". The rules are stated [at the top](#the-model-one-workspace-mirrored). This section is the mechanism. The runner is built (§26.1). Nothing else here is. It replaces the New workspace choice of This Mac or Cloud, the Where grouping and cloud by default, all decided earlier the same day.

**What exists where.**

| Piece | Mac | Cloud host | Workspace machine |
|---|---|---|---|
| Chat record and messages | A copy | A copy, always | A copy while it exists |
| Files (§25.1) | The worktree | Snapshots, as opaque git bundles | A checkout built from them |
| Agent session (§25.2) | The CLI's own file | A copy | A copy |
| Env files (§25.5) | The worktree's | A copy in the vault | A copy, mode 0600 |

- **The cloud host holds the cloud's durable copy.** A workspace machine is built from it when the cloud has to run something, and can be destroyed after. Reasons: a write to a stopped Sprite wakes it and bills; a Mac can have many workspaces (135 on the one measured) against `max_machines` 10; the host is always on.
- **The host runs no git and reads no repo.** It stores bundles, session bytes and records, encrypted like the vault (§6.1), and passes them on.
- **What is mirrored:** every open chat and workspace of every project the cloud can reach (the GitHub App is installed on its repo), once there is a host. Each project has one switch, **Keep on this Mac**: a privacy setting, off by default. Mirroring by default was to confirm, because it sends all of it up, and is **decided** (2026-12-25, §25.9). Archiving removes the cloud copy.
- **Not mirrored:** a Cowboy chat's files (it works in the main checkout, which other workspaces branch from). Its chats and name are mirrored; only the Mac runs it. A project with no GitHub repo the cloud can reach is as if kept on this Mac (§25.9).
- **More than one Mac:** §25.8.

### 25.1 Files

**Mechanism: git moves the difference.** The person asked for something better than uploading and downloading whole files, "like a diff syntax". This is it: git sends only new objects, and stores a changed file as a delta against the version the other side already has. In scratch repos (git 2.48, macOS):

| Change | What travels |
|---|---|
| 3 lines in a 1 MB text file, plus a staged, an untracked and a deleted file | 859 bytes (`git diff --binary`, tracked files only: 1,001) |
| One more line | 577 bytes |
| 100 bytes inside a 5 MB binary | 733 bytes |
| That binary replaced with different content | 5 MB: there is nothing to take a delta from |

**Snapshot.** The side that leads turns its working tree into commits without touching HEAD, the index, the stash or the repository:
- copy the index, **keeping its modification time**. In a 30,000-file tree a snapshot then took 0.07 s, against 1.9 s from a fresh index. Git also uses that time to catch a file changed within the same second (not reproduced here);
- `write-tree` on the copy for what is staged, then `git add -A`, `.context/` added by name since git ignores it, and `write-tree` again for what is on disk;
- a snapshot is a commit of the second tree whose parents are a commit of the first and a **base**: a parentless commit of the tree of the newest commit of the branch that GitHub has. Snapshots are not chained to each other, so an old one can be dropped. Identity and date are fixed, so both sides get the same ids from the same content.

**Two requirements** (the person: a snapshot is fine "as long as the snapshot is never added to any actual repo and is removed when the workspace goes away"):
- **R1. A snapshot is never added to any actual repository:** not the Mac's, not the cloud workspace's checkout, not GitHub. Applying one leaves files, never a commit or a ref that could be pushed.
- **R2. It is removed when the workspace goes away** (archive, delete, `destroy`), on every copy.

So `git log --all` shows nothing and `git push --mirror` has nothing to publish, including a secret in a file nobody ignored. Where each copy is:

| | Objects and refs |
|---|---|
| Mac | `~/.sideboard/mirror/<workspace id>.git`, a bare repository of Sideboard's, one per workspace, readable by the person only, with no remote. Refs `refs/mirror/{base,latest,undo}` are in it |
| Cloud workspace | The same, outside the checkout, owned by **a user of its own (`sbmirror`, proposed) that the agent cannot read** |
| Cloud host | Sealed bundles. No repository, no git, no GitHub token |
| GitHub | Nothing. No snapshot is pushed |

**Guard against the project's `gc`: nothing kept is borrowed.** The store has no `objects/info/alternates` file. It borrows the project's objects only while a command writes a snapshot (`GIT_OBJECT_DIRECTORY` set to the store, `GIT_ALTERNATE_OBJECT_DIRECTORIES` to the project), and then **copies in everything the kept snapshot needs** (`pack-objects`). No history is needed, only the trees. If a prune lands between the two steps, the copy fails and the snapshot is taken again. The cost is one compressed checkout per workspace: 9.8 MB for this repo. The store has `gc.auto=0`; Sideboard prunes it itself.

Tested: taking a snapshot added no object file, ref or log entry to the project; `git push --mirror` carried neither the snapshot nor the untracked file; with **every object removed from the project**, the store still read, merged and bundled.

**How R1 holds when a snapshot is taken.** Git runs with **the store as its repository** and the checkout as its work tree. So it reads the store's config and not the checkout's: no filter, hook or monitor that a repo or an agent configured runs inside the step that can see the store (tested with a hostile filter and `core.fsmonitor`). The checkout's `info/exclude` is copied in as data. On the cloud workspace this runs as `sbmirror`, which holds nothing else; the checkout must be readable by it, and a file that is not is named (untested).

**How R1 holds when one is applied.** The receiver is handed a temporary pack of **the trees and file contents only, with no commit**, applies it, and deletes it. On the cloud workspace the apply runs as `agent`. Into the repository go the files, the index, the blobs the index needs (as `git add` would write them) and commits an agent or the person really made (as a fetch would).

Tested: after an apply the repository had no new commit and no new ref; committing everything and running `git push --mirror` published neither snapshot commit; `git status` was identical with the store gone.

**What R1 does not do.** Mirrored files are real files in the other checkout, so an agent there can commit and push them as it can on the Mac. And a program running as the person on the Mac could go and read Sideboard's store; nothing there is pushed by Sideboard.

**Kept, and when it is deleted.** Only what recovery needs:

| What | Deleted |
|---|---|
| The latest snapshot of each side | When a newer one replaces it |
| The base: the last snapshot both sides held | When a newer one is acknowledged |
| The receiver's own snapshot from before an apply (undo) | At the next apply, or after 7 days (proposed) |
| The cloud's version in a conflict | When the person picks |
| The host's chain | When the sender replaces it with a fresh bundle: after 20 bundles or a day (proposed). Until then a file since deleted is still in it |
| Everything for a workspace | When the workspace goes away (below). Also on Lock and on **Keep on this Mac**, and by a sweep at start for stores with no workspace |

**How R2 holds.**

| The workspace goes away by | Mac | Cloud host | Cloud workspace |
|---|---|---|---|
| Archive | Store deleted | Chain deleted | Checkpoints deleted, then the machine and its disk |
| Delete (an archived chat, or from the phone) | Already gone at archive; checked again | The same | The same |
| `destroy` of the deployment | Every mirror store deleted | Gone with the host | All destroyed |

- Archive and `destroy` **first apply what the cloud holds**. If something is held or fails, they ask, naming the work that would be lost.
- A copy that cannot be reached is **queued and retried**, and Settings says what is still to delete. A Mac that is off deletes when it returns. If the deployment is removed outside Sideboard, the Mac's sweep finds out.
- **No backup may hold a copy**, because Fly snapshots cannot be deleted on demand (§7). A mirrored workspace's disk is never snapshotted or checkpointed (the idle-stop checkpoint in `sprites-workspaces.ts` is dropped for it). `upgrade` takes neither (§9.3).
- **Limits:** what Fly keeps inside its own storage is outside Sideboard's reach, and a Mac that never returns keeps its store.

**Archive's own save must follow R1 too.** Today archiving saves uncommitted work to `refs/sideboard/leftovers/<branch>` in the person's repository (`worktree-leftovers.ts`), which `git log --all` shows and `git push --mirror` publishes. It moves to a Sideboard store on the Mac. **That copy is kept so unarchiving restores the files, and is deleted when the last chat on the branch is deleted from History**: removing it at archive would lose uncommitted work. It is the one copy that outlives the workspace, so it is **to confirm**. Refs already in repositories stay until their chats are deleted.

**Transfer.** Two bundles, each of only what the other side lacks.
- **Unpushed commits**, from the project repository itself (read only).
- **The snapshot.** The sender wraps its tree in a throwaway child of the last acknowledged snapshot and bundles that; the receiver rebuilds the same snapshot from it. Without this, unchained snapshots resend everything changed since the base: a 2 MB file added one step earlier came to 2 MB again, against 408 bytes with it. The first transfer is made against the base, which the receiver builds from its own clone.

**Where it is held: the cloud host, never GitHub,** so unfinished work and stray secrets are not published. It goes over the sealed session, in chunks within §18.7's caps.
- The host keeps a chain of bundles per workspace as sealed blobs. It runs no git and needs no GitHub token. It cannot compact thin bundles without their bases, so **the sender** replaces a long chain with one fresh bundle.
- **A sleeping workspace is not woken.** It pulls the chain when it takes over, and applies it in order before a turn starts.
- A receiver that lacks a prerequisite (a force-pushed or deleted branch) asks for a fuller bundle.
- **Disk.** A Sprite host has 100 GB by default (`host-fly.ts`), billed by use. A Machine host has a 1 GB volume, which does not fit this. Bundles are small next to sessions (§25.6): the last 20 commits here, 146 files and about 11,000 changed lines, bundle to 258 KB. The worst case is the per-workspace cap times the open workspaces (200 MB × 30 = 6 GB). **Proposed:** 10 GB for the mirror on either host; when it is full, new uploads are refused and the person is told. Nothing newer is dropped silently.

**When.**
- 2 seconds after the last change, and at least every 10 seconds while changes continue. A recursive watcher covers the checkout **and its git directory** (in a worktree, outside the checkout), so a commit, a stage or a merge counts. No such watcher exists today.
- At the end of each turn, and on reconnect.
- On the sleep notice, as far as macOS allows.
- A slow sweep, in case the watcher missed something.

A snapshot does not take the index lock, so it does not collide with the agent's git commands. A file caught half-written is corrected by the next one; if HEAD moved during a snapshot, it is taken again. **What happened in the last seconds before a lid shuts or the network drops does not arrive.** The cloud side shows "files as of 14:05".

**Direction.** Only the side that leads sends, so normally the flow is one way and flips at handover. **That is not a guarantee:** a Mac that is offline can be edited while the cloud leads. So a receiver always checks that it still holds the base, and merges if it does not.

**Each case.**

| Case | What happens |
|---|---|
| Tracked and untracked files, deletions, the executable bit, symlinks | Carried |
| **Staged vs unstaged** | Carried, as the two commits. Tested: `git status` identical on the other side. `git add -N` marks and `skip-worktree` flags are not carried (not tested) |
| Unpushed commits of the checked-out branch | Carried. The stash and other branches are not. The cloud clone uses `--branch` today (`checkout.ts`), which fails for a branch GitHub has not seen: F14 changes that |
| **Merge stopped on conflicts** | Carried. `write-tree` refuses such an index, so the conflicted entries and their blobs are sent beside the trees, with `MERGE_HEAD`, `MERGE_MSG` and `MERGE_MODE`. Tested: identical status, and the merge was concluded on the other side with both parents. Cherry-pick and revert the same way (not tested) |
| **Rebase stopped** | Carried: named files from `rebase-merge/`, `REBASE_HEAD`, the conflicted entries, the detached HEAD. Tested: identical status, and it finished on the other side. **A todo list can hold `exec`, and an added line ran on `--continue` in the test.** Coming back from the cloud, the Mac writes the list itself and accepts only `pick`, `reword`, `edit`, `squash`, `fixup` and `drop`. Anything else is held in Needs you. A bisect or `git am` in progress is named and not carried |
| **Submodules** | Only the commit each points at travels. The workspace runs `git submodule update --init` (it does not today). A submodule with uncommitted changes or unpushed commits is **named and not mirrored** |
| A repository inside the checkout | Git records a pointer and none of its files (tested), with only a warning. Sideboard detects it, names it, and leaves it on the Mac |
| **Git LFS** | No filter runs, so a changed file's content is in the snapshot itself. The objects of staged or unpushed pointers that GitHub lacks are in `.git/lfs/objects` and are sent beside the bundle by their id, under the same size limits. Neither the workspace Dockerfile nor the Sprite template installs `git-lfs` today; they must. Not tested |
| **Large binaries** | A small change to one is a small delta. A file over 10 MB is left out of `git add`, so it is not copied into the store either, and is named; if tracked, the other side keeps the older version and is told. A workspace whose snapshot passes 200 MB is **Not mirrored**, with the reason. Both numbers are proposed |
| Env files | Separately, by their own path (§25.5) |
| Dependencies, build output, caches, anything ignored | Not carried. The cloud builds its own with `scripts.setup` (§25.4), again when a lockfile changes |
| `.context/` | Carried although git ignores it, so attachments are there; CLI dumps and dependency folders inside it are not |
| Line endings and filters | No filter runs: changed files travel as they are on disk. Line-ending rules in `.gitattributes` still apply and can change bytes |
| Running processes, databases, empty folders, file times, anything outside the checkout | Not carried |

A name that differs only in case is one file on the Mac and two on Linux.

**Bringing the two together.** Each side remembers the last snapshot both held (the base).

- **Only one side changed:** the other takes it whole, moving its files from the base to the new tree (`git read-tree -m -u`, then the staged tree into the index). This is the normal case.
- **Both changed** (the Mac worked offline while the cloud worked too): a three-way merge of the two snapshots over the base (`git merge-tree`, which needs git 2.40; this Mac has 2.48). Changes that do not collide are taken. Where the same lines changed, **the Mac's stay in the tree**, the cloud's version is saved under `.context/mirror/`, and Needs you shows the files: **Keep mine**, **Take the cloud's**, or **Ask the agent**. No conflict markers are written.
- **Both committed:** the Mac's branch stays, the cloud's commits go to `<branch>-cloud`, and the same row says so. Neither side force-pushes (§20.4).
- **Applying is safe to undo.** The receiver snapshots itself first, writes only paths that differ, never applies while a turn runs in that checkout, and takes a new snapshot if a file changed meanwhile.
- **Held until the person looks:** changes the cloud made to files that run by themselves on the Mac (`.claude/`, `.codex/`, `.cursor/`, `.sideboard/`, `.conductor/`, `.mcp.json`, `.lfsconfig`, `.vscode/`, `.envrc`, `.husky/`, `.gitattributes`), to env files (§26.9, T19a), and rebase steps that run commands. Git's own hooks and config are not in a snapshot and never travel.

**Why not the other ways.**

| | Why not |
|---|---|
| **Mutagen, Unison** (rsync-style, continuous) | They need a process at both ends and a live connection, so the workspace would be awake for every edit and nothing would be stored for when the Mac is off. They move files, not git's state. Mutagen's own docs advise against syncing `.git`, partly because hooks there run code. Their conflict handling stops or picks a side; it does not merge lines as git does |
| **Plain unified diffs** | About the same size on a small edit. But untracked files must be added separately, binaries need `--binary`, a patch fails or guesses when the base differs, and there is no checked identity to acknowledge or chain |

**Also tested 2026-12-24:** the real index was byte-identical after a snapshot through the side store; an ignored file stayed out; two diverged snapshots merged with only the real conflict reported. Not tested: Linux, LFS, submodule update, the watcher, `git gc` against the store.

**As built (F14, `packages/core/src/mirror/`, exported as `fileMirror`).** Snapshot, bundles, receive, apply, merge, held paths, undo, deletion and the watcher, with two directories on one machine and no cloud. `transfer()` is the whole path in one process (what the host will do over the wire, F12), and the tests run it. Stores are under `~/.sideboard/mirror/<id>.git` (`SIDEBOARD_MIRROR_DIR` overrides it). Where the design was silent or had to be settled to build it:

- **Env files that are not committed are never in a snapshot** (since C4; F14 first carried the root ones by name). They travel on their own path (§25.5). "Not committed" means git has not committed the path at HEAD, or at the other side of a stopped merge, rebase, cherry-pick or revert: untracked, ignored, or only staged. It covers `.env`, `.env.*` and `.envrc` at any depth and whatever the copy rule names; a listed name that does not look like an env file goes in the manifest (`leftOut`), so the receiver leaves its own copy out too and an apply does not delete it. An apply leaves the receiver's uncommitted env files alone, in the working tree and the index. A **committed** env file is a repository file and is carried as before (uncommitted token, private-key and VPN lines in it are left out of the copy sent). An uncommitted VPN config or private-key file anywhere in the checkout is left out too, and named (§25.9). `.context/` by name leaves out `cli/`, `mirror/`, `.sideboard/` and any `node_modules`, and the Mac still holds a change the cloud made to an env file it has (below).
- **Held paths** are matched at any depth, on **any segment, the last too** (a link named `.claude` is the folder), with names folded the way the Mac's file system folds them (compatibility-normalised and case-folded, so `.mcp.jſon` is `.mcp.json`). The list adds `lefthook`'s config in every spelling (with or without the dot and `-local`; yml, yaml, toml, json, jsonc), `.lefthook/` and `.lefthook-local/`, `.pre-commit-config.yaml`, `.opencode/`, `opencode.json(c)`, `.gemini/`, `.zed/`, `.idea/`, `.devcontainer/`, `.gitmodules`, `.github/hooks/` and `.github/workflows/` to §25.1's, **whatever folder `core.hooksPath` names here**, and **every file in the checkout that this side's own hooks, `.husky/` or a hook manager's config name** (see the next bullet). A **link** is held when, followed through the snapshot's own links (not read as text), it is absolute, leaves the checkout, or lands on a held path. Conflicted index entries are checked like files. `applyIncoming({ allowHeld })` releases chosen paths. Held rebase steps: **any todo line that is not `pick`, `reword`, `edit`, `squash`, `fixup`, `drop` (or `noop`) holds the whole stopped operation**: its state files, its conflicted entries and the HEAD move are not installed, and the files still arrive as ordinary changes against the receiver's own HEAD.
- **The hook hold is best effort, and does not make a Mac safe from a cloud that can edit the repo.** It reads the hook scripts in `.git/hooks` (a link is followed to its target), the `core.hooksPath` folder, `.husky/`, and every spelling of lefthook's and pre-commit's config, and holds each **file** they name: `./scripts/lint.sh`, `"$ROOT/scripts/check.sh"`, `"$(git rev-parse --show-toplevel)/x.sh"`, `${ROOT}/x.sh`, `./gradlew`, `sh precommit`, `bash -e tools/d.sh`. Comments are ignored, and **folders and globs are never held** (a hook that says `cd packages/web` must not stop that package's files arriving). **A hook that runs `npm test`, `make` or the like runs repo code that nobody can list from the hook's text**, so a cloud that can edit the repo can still get code run on the next commit on the Mac through such hooks. The only complete answer would be to hold the whole repo, which would stop the mirror working. It is a speed bump on the known routes, not a boundary.
- **Incoming files never replace what this side keeps outside what it mirrors.** (On a cloud workspace, an ignored path is the exception: see F11's notes in §26.5.) An incoming new file at a path this side **ignores** (`git add -f node_modules/.bin/tool`), or where something it did not snapshot already stands (an oversized or unreadable file, or on a disk that ignores case `Notes.md` where `notes.md` arrives), is held (`ignored-here`, `exists-here`) and the receiver's file stays. `.context/` and root env names are exempt from the ignore test. A held path is remembered (`held.json` in the store) until it no longer differs from the shared snapshot.
- **Held work and the shared snapshot.** The receiver's shared snapshot advances to what it took even when something is held, and held paths count as its own, not as edits: later work is no false conflict. **The receiver acknowledges anyway** (except when the other side's stopped merge or rebase was held or left uninstalled, which is not a state both share: handing back would wipe it from the sender, so there is no acknowledgement, and a repeat of the same snapshot is applied again, not taken as done: the store remembers it as `unshared`. The shared snapshot does move on, since against an older one the files this side took would look like its own edits and overwrite the other side's later work), naming the paths it kept its own version of and what that version was (`kept`). The sender stores that list and reads the receiver's version of those paths, while it is still that version, as no change, so a Mac delete or revert of anything else is taken and the cloud's held file is not deleted. A kept path the receiver changes itself is no longer kept, so changing it and back is taken as two changes. **A held item can be dismissed** (`dismissHeld`): the held version is remembered, the path is no longer listed, and it is held again only when the other side changes it again.
- **One way to judge a path.** Names (held names, env files, links, branches, hooks folders) are compared as the Mac's file system compares them (compatibility-normalised, case-folded, without ignorable code points); links are followed through the snapshot's own links with their names folded; `core.hooksPath` is read as the person's own `git commit` will (system, global, local, worktree, includes); ignore and existence are asked of git and the real file system. What the same apply removes is not an obstacle (`button.tsx` → `Button.tsx`). Branch names the other side's commits are put on are skipped when any worktree has them checked out.
- **Committed env files.** Token lines are left out of the copy sent from one (and from the conflicted entries of one, so a stash popped into a conflict sends none) (`.env`, `.env.*`, `.envrc`, at any depth, any case, CRLF or not), **tracked or staged or not: those the committed version does not already have** (what is committed is public already). The apply works from the form sent and writes the receiver's own token lines back, for the on-disk tree and the index (untouched where nothing changed, appended to the other side's version where something did; also on release). An apply and the receiver's own snapshot follow the same inclusion rules (restoring archived work adds neither `.context/` nor env files by name).
- **HEAD is merged like a file, from the last HEAD both sides had** (`shared-head.json` in the store; the receiver says `headKept` with its acknowledgement when its HEAD is not the sender's). If only the other side moved HEAD since then, this side follows: a new, renamed or earlier branch, or a detached commit. The branch it leaves keeps its commits. If only this side moved, its HEAD stays. If both moved, HEAD only goes forward, never from a branch to a detached HEAD, and never off a branch this side switched to itself. It never moves while either side has a stopped merge or rebase, and catches up once that is over, on a resend too. When it moves, a path this side has not changed from its own HEAD takes the new HEAD's version, as `git checkout` does. The cases under **Both committed** still go to `<branch>-<peer>` first.
- **A stopped merge this side did not take** leaves this side's own index entry for the conflicted paths, so the next commit here does not record their deletion. A version of one committed or staged here since is this side's own and is not staged over.
- **HEAD never goes to a commit whose held file is not on disk.** With the old file under a new HEAD, `git add -A` or `git commit -a` would commit it over the other side's change. The other side's commits go to `<branch>-<peer>` instead, nothing is written, and the result is `held`, naming the paths. Releasing them (`allowHeld`) and applying again follows HEAD and writes the files, unless something was committed here since, which is then `diverged`. It covers every way HEAD moves, a first apply included, and commits that change a file under an ignored or unsnapshotted one. A stopped merge or rebase whose index would lack a held file's other version is not installed either. A held change that is not in any commit (an edit, an untracked file) is held as before and HEAD can move.
- **Undo refuses when the checkout changed since the apply** (the snapshot taken right after it is kept as `refs/mirror/undo-post`); `force` discards what was done since. The same snapshot applied again keeps the undo copy from before the first time; if work was done in between, undo refuses. A mirror index lock names its process, so one a crashed apply left is removed by the next run.
- **Apply is guarded, not atomic.** Under the index lock it re-checks that the index and HEAD are what the snapshot saw (else it takes a new snapshot), tries every ref update without writing, and writes files, the index, git state and HEAD in that order, moving the branch only against the value it just read. The previous undo copy survives a later failed apply. A failure after files were written (not expected once those checks passed) is reported and leaves the undo copy; there is no automatic rollback.
- **An ignored file at the path of an incoming file is replaced**, as a checkout does. A file the snapshot left out (oversized, unreadable, a nested repository) is never replaced: the apply fails whole and writes nothing.
- **A stopped rebase's branch** is created at `orig-head` if the receiver never had it, since a rebase ends by moving it. Rebase `head-name` and merge strategy are checked (`refs/heads/…` that git accepts; built-in strategies only).
- **A submodule is inspected without running anything it configured:** its HEAD and unpushed commits by plumbing, its files in a throwaway repository with no config. (Running `git status` there ran its filters, as the cloud's privileged `sbmirror`.)
- **Archive's save** (`worktree-leftovers.ts`) is a snapshot in a store of its own (`mirror/leftovers/<hash of repo and branch>.git`) without `.context/` or env files and without size limits, as before. Restoring puts the saved changes on top of the branch as it is now, measured from the commit that was HEAD when they were saved, so a later commit is not undone. A restore has no size limits, as the save had none. A copy that has not been put back is **never overwritten**: a later save moves it aside and a restore puts the older ones back first. A failed save, a restore that could not run, and a clean re-archive all leave an earlier copy in place; a restore is checked by looking at the files it wrote, and only a restore that produced the saved work and History delete remove it. Refs an older version left (`refs/sideboard/leftovers/*`) still restore and are removed with their chat. `destroy` removes the mirror stores and not these.
- **Taking a snapshot refreshes the modification time** of an object file the project already had, because git does that when it writes an identical object it can read through the borrowed directory. It adds no object, ref or file.
- **Not built here:** the `checkout.ts` `--branch` change (the mirror creates the branch on apply, so the first-boot clone can drop it when F11 wires the flow), the pre-push check of T13 (the mirror pushes nothing; tested), Git LFS, `git add -N` marks, sending bundles (F12). **Not verified:** the cloud's two users (`sbmirror` and `agent`: git's `safe.directory` is not honoured by the mirror's own commands, so the checkout must be readable and owned compatibly), and `transfer.fsckObjects` (`git bundle unbundle` ignores it; every path is checked at apply instead).

### 25.2 Agent sessions and chat history

**This reverses §26.6's earlier "the harness session does not carry".** Both CLIs keep a session in one append-only file that another copy of the same CLI can resume.

| | Claude | Codex |
|---|---|---|
| Files | `projects/<dir>/<id>.jsonl`, and the `<id>/` folder beside it (subagent transcripts, large tool results) | `sessions/<date>/rollout-…-<id>.jsonl`. Its SQLite indexes are not needed |
| Copied file resumes under another path | Yes (2.1.358, 2.1.347) | Yes (0.180.0, 0.177.4) |
| Written on one version, resumed on the other, and back | Yes | Yes |
| Folder commands then run in | The new one | **The old Mac folder, unless `--cd` is given.** Sideboard's headless launch gives it (`codex-args.ts`). The Dev terminal's `codex resume` passes none and should; interactive resume was not tested |
| Both sides appended, lines merged | **Follows only the last branch; the other silently disappears** | Both branches, one after the other, as one conversation |
| CLI killed during a command, resumed elsewhere | The model is told the call was interrupted and "its outcome is unknown" | The call shows `aborted` |

Tested on macOS against a fake model server, with scratch config directories. **With real models:** Claude resumed a turn with a signed thinking block under another sign-in (the Mac's own login, then the kept `setup-token`) and back, and recalled it. **Not tested:** Codex with a real model (its encrypted reasoning under a second ChatGPT sign-in), Linux, a session with subagent files, and one after compaction.

**Mechanism.**
- The leading side uploads the bytes appended to the file, as it grows.
- The receiver accepts **only an append**: what it already has must be unchanged. So the cloud cannot rewrite what the Mac said or did, though it can add to it (§26.9, T19b).
- Claude's file goes under the receiver's own directory name for its checkout; Codex's under the same relative path. Then `--resume` with the same id.
- **Never merge two session files.** If both sides ran turns from the same point, the chat keeps the Mac's session, the cloud's turns go into the next prompt as text (`buildSessionSeed`: at most 60,000 characters, full tool detail for the last six messages), and the cloud's file is kept.
- **If a resume fails** (the format is not a promise either vendor makes), a new session starts from the chat history, and the chat says so. The resume test above runs in CI at every change of a pinned CLI.
- **What the model sees:** old absolute paths stay in its history. The first turn after a move says where it now is, the checkout's path, and which tools are gone or back.

**The chat itself** is mirrored beside the session: messages with their ids and parts, queue, open questions, model, effort, Plan and autonomy. One side writes. After a split the two histories join as in §25.3.

**Not in a session file:** the person's global instructions, memory, skills, settings and MCP servers. Each side reads its own, so the first three are mirrored too (§26.2, F16).

**The other harnesses** keep sessions in other ways. Each is in §27, with how a file the cloud wrote is checked where "only an append" does not fit.

**Privacy.** A session file holds everything the agent read, secrets printed by a command, and excerpts of the Mac's global instructions and memory. The person is told before the first upload.

**As built (F15).** `packages/core/src/mirror/`, plain functions over two directories, no transport: `session-files.ts` (where a session lives and which files travel), `upload-plan.ts` (`planUpload`: chunks of the bytes past what the receiver has, cut at line ends, each with the SHA-256 of what comes before; a file cut short while it is read is reported in `shrunk` and none of it is sent), `accept-chunk.ts` (`acceptChunk`: `accepted`, `duplicate` or `refused` with `changed prefix`, `gap`, `bad path`, `symlink`, `bad chunk`, `too large`, `unsafe record`, `second rollout`, `file changed`, `case collision`; a refused chunk writes nothing; or `conflict`, which is not a refusal, below), `session-accept.ts` (what a session receiver takes), `session-adopt.ts` (`compareSessions`, `adoptSession`, `pushSession`), `resume-fallback.ts` (`runWithResumeFallback`, with an injected runner), `chat-record.ts` (`exportChatRecord`, `installChatRecord`), and `testing/fake-model-server.ts` (it can ask for a shell command, a file write or a subagent, so a turn writes the records a turn with tools does). The tests are `mirror/session-resume.e2e.test.ts`, `mirror/session-safety.e2e.test.ts` and `mirror/session-records.e2e.test.ts` (a signed-in session and the forged-record and file-name-case checks), `mirror/session-data-flow.e2e.test.ts` and `mirror/session-file-history.e2e.test.ts` (the last two record types, below), the real CLIs against the fake server, in the `session-resume` CI job (`scripts/install-resume-clis.sh` installs each pin and its peer, named in `mirror/resume-versions.ts`; `RESUME_CLIS_DIR` points the test at them, and with `CI=true` and `REQUIRE_RESUME_TEST=1` a missing install fails it; the names carry no `SIDEBOARD_` prefix because `test-setup.ts` deletes those). **What a receiver takes.** `AcceptOptions.allow` (which paths) and `.check` (what the bytes may be) are both required, so no caller can leave a receiver open; `sessionAcceptOptions(harness, id)` gives both for a session. An append is written with `O_APPEND` and no position, and the size is read on that handle just before the write: a file that is not the length that was checked is refused (`file changed`) and nothing is written. What cannot be closed is the moment between that read and the write, since the CLI takes no lock we could take. If it appends then, its line is never overwritten, but the chunk's bytes land after it, and the receiver reads the file back and answers `conflict` (not `refused`, because bytes *were* written; `detail` says whether the CLI's line came first or followed the chunk). They are not taken back: POSIX has no "truncate only if the file is still this long", so a cut to the earlier length could cut a second line the CLI wrote in between, and the CLI's line is the one never to lose. `conflict` means the session has diverged: `pushSession` stops at it and lists it in `conflicts`, `adoptSession` returns outcome `conflict` without undoing anything, and the caller does not resume that session and goes on from text. **Names are exact:** only `<id>.jsonl`, `<id>/subagents/…` and `<id>/tool-results/…` (Codex: `rollout-…-<id>.jsonl`) in the case the CLIs write them, and ids are lower-case (no `i` flag anywhere in the mirror). The Mac's disk (APFS) does not tell `<ID>.JSONL` from `<id>.jsonl`, so a name that differs by case, allowed and skipped by the record check, appended to the real file (a forged `worktree-state` then moved the resume). Now it is `bad path`; the record check treats a name as a transcript whatever its case, in case `allow` is ever loosened; and `acceptChunk` refuses any path with a part that differs only by case or Unicode form from one already in that folder (`case collision`), judged on the names listed, so it holds on a case-sensitive disk too (`session-records.e2e.test.ts` shows on this disk that the upper-case name did move the resume, and that it no longer reaches the file). **Claude:** every line of `<id>.jsonl` and `<id>/subagents/*.jsonl` must be a JSON object of a type the CLI writes in a headless turn (`CLAUDE_RECORD_TYPES`: `user`, `assistant`, `system`, `attachment`, `queue-operation`, `last-prompt`, `mode`, `custom-title`, `agent-name`, `api-request`, `api-request-blob`, `api-request-shape`, `api-request-route`, `atis-latch`, `cost-state`, `call-started`, `tools-used`, four a signed-in person's session has: `session-owner`, `ai-title`, `pr-link`, `derived-from`, and the two data-flow types, `data-flow-records` and `data-flow-incomplete`, which are also read for their shape (below); measured on 2.1.347 and 2.1.358 over plain turns, Bash, Write, a subagent, `/compact`, `/rename`, `/clear`, launched as `claude -p` and through the Agent SDK as the Mac's local chats are, with an API key and with a stored login). Anything else refuses the whole chunk, which is how a `worktree-state` record is kept out: on both versions it moves a resume's tools into the checkout it names, while a `cwd` on any other record changes nothing. **The four added types.** The first list missed them because the tests used an API key and the fake model returned no usable title, so the whole mirror would have refused every session of a person who is signed in. `session-owner` (`{accountUuid, organizationUuid, sessionId}`) is line 1 and is written again after each turn of any session made with a stored login (reproduced with a fake `.credentials.json` and a fake `oauthAccount`, on `-p` and on the SDK; an API key writes none). `ai-title` (`{aiTitle, sessionId}`) is the session's generated name; it shows up on SDK turns. The fake model server answers the CLI's naming request (a structured `{title}` request) and the test asks the CLI to name the session (`generateSessionTitle` with `persist`, a control request): the automatic naming a signed-in Mac gets did not fire against the fake server, so this reproduces the record, not the trigger. `pr-link` (`{sessionId, prNumber, prUrl, prRepository, timestamp}`) is written when a Bash call runs `gh pr create` and prints a pull request URL (a stub `gh` on PATH). `derived-from` (`{v: 1, sessionId, sessions: [{type: 'claude_code_session', id, via: 'resume' | 'compact'}]}`, also `{type: 'unknown', id: null, via: 'launch'}` from the desktop app) is in about 45 of the local Mac's real sessions, mid-file after a resume or a compact, with the session's own id; what writes it was not found: a resume across both versions, `/compact` and `-p --fork-session` on either version wrote none against the fake server, so it is gated by something the account's server sends. **None of the four moves a resume:** forged variants were put at the end of a session and as its first line, and resumed on both versions, with `-p` and through the SDK, with a stored login and with an API key: a `session-owner` of another account and organization (the requests still carried the stored login's account, and an API key has none to switch to), including one naming another session; an `ai-title` reading as an instruction (it never reached a model request); a `pr-link` to another repository (no `gh` or other call followed, nothing reached a request); a `derived-from` naming another session in the same folder, as the end and as line 1 with `via` `resume` and `compact`, and one naming a `../` path and a file path (the other session's content never reached a request). Each resumed the same session id, ran its tools in its own folder and remembered its own history, so they are taken by type with no narrower shape. A type not on the list is refused and the session falls back to text; the CLI updates itself, so the refusal names the type (`ChunkResult.recordType`, `PushResult.refused[].recordType`, and the `onRefused` argument of `sessionAcceptOptions`, which gets `{harness, path, recordType, why}` and never a line's content; the name is cut to 40 characters and cleaned) for the host to log. **The data-flow and file-history types (judged).** The Mac's real sessions hold four more, and a reviewer measured 33 of 33 recent `claude -p` runs on 2.1.356 and 2.1.358 holding `data-flow-records` (8 of 30 SDK chats held one of the four), so refusing them would send most chats to text once the pin moves. **What writes them.** `data-flow-records` is `{type, v: 1, sessionId, records: [...], snapshot?, agentId?}`, written once per turn, never as line 1; `records` is `[]` on a turn with no connector, MCP or web tool, and an MCP call adds `{tool_name, tool_use_id, server: {type}, mcp_tool_name}`; the Mac's lines also hold entries of `event_id`, `plugin_id`, `response_id`, `listed: [ids]`, `mark_sent_by`, `no_message`, `touched: {action, id, kind}`, `source: {id, type}` and `web: [[n]]`. `data-flow-incomplete` is `{type, v: 1, sessionId, codes: [whole numbers]}` (6 to 13 on the Mac, `[7, 6]` against the fake server). **2.1.347 writes both**, as 2.1.358 does, on `-p` and the SDK, with an API key and a stored login, but only when a feature gate is on. Bisecting the 1,984 gates a Mac's CLI had cached down to one, `tengu_pewter_grebe`, and seeding that in `.claude.json` (`testing/feature-gates.ts`) makes both appear, and nothing else did; the rig had set `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, which keeps the CLI from reading its gates at all (the cloud's launch does not set it), which is why the first measurement missed them. `turnFor` and `sdkTurn` take `gates`, `checkpoint` and an MCP stub (`testing/mcp-stub.cjs`, asked for with `FAKE-MCP: ping`), and the fake server records request headers and can ask for an Edit (`FAKE-EDIT`). `file-history-snapshot` (`{type, messageId, snapshot: {messageId, trackedFileBackups: {path: {backupFileName, backupTime, realParentDir, version}}, timestamp}, isSnapshotUpdate}`) and `file-history-delta` (`{type, messageId, snapshotMessageId, trackingPath, backup: {backupFileName, backupTime, realParentDir, version}, timestamp}`; `backupFileName` is `<16 hex>@v<n>`, or `null` for a file that was not there) are written, by both versions and both launches, only with file checkpointing on (the SDK's `enableFileCheckpointing`): a snapshot with the first user message, a delta after each Write or Edit. Neither `-p` as the cloud runs it nor Sideboard's SDK chats turn that on, and every one of the Mac's snapshots and deltas comes from the Claude desktop app. **Data-flow: taken, with a shape check.** Nine forged lines (connector and web entries, 5,000 entries, a record naming the other session, a field the receiver does not know, codes, text that reads as an instruction with a path and an address on a loopback listener, `v: 2`, 3,000 out-of-range codes), each appended and as line 1, resumed on both versions with `-p` and the SDK, with a stored login and an API key (72 resumes per version), left the first model request exactly as a control resume made it (headers, tools offered, system prompt, conversation and the rest of the body), ran the prompt's tool in the machine's own folder, made no request to the address a line named, made no file at a path a line named, and none of a line's text reached the model; the CLI kept the line and went on. What the CLI uses the lines for was not found; not tested: a resume with a real connector configured. `record-shapes.ts` reads the line: `v` is 1; `sessionId`, `records` (at most 10,000 entries) and `codes` (at most 64 whole numbers 0 to 9,999) are there; every field named above is of its measured kind; every string is a plain token (`[A-Za-z0-9_.:@-]`, at most 128 characters, no `..`; the Mac's lines hold nothing else, at most 56 long), so a line cannot carry an instruction, a path or an address. A field this receiver has not seen is taken only if its value is as plain (a token, a whole number, a boolean, null, or a short list or object of those, four deep), so a newer CLI that adds a field does not send every chat to text. A reason names fixed field paths and never repeats a value or a field name the line made up. **File-history: not taken, and why.** A resume ignores them: the same forgeries (a snapshot or a delta with no backup of an absolute path, of a path that climbs out of the checkout, a backup name with `../`, an absolute backup name; appended and as line 1; `-p` and SDK, checkpointing on; 20 resumes per version) left the request as a control's, read no file, wrote none, and deleted none. A **rewind** (the SDK's `rewindFiles`, and Claude's desktop app) does act on them: a forged snapshot or delta with `backupFileName: null` for an absolute path, or a `../` path, with `realParentDir` the file's real folder, made 2.1.347 and 2.1.358 delete that file outside the checkout (`session-file-history.e2e.test.ts` fails with "the type may be reconsidered" if a CLI stops). A backup name with `../` or an absolute one was not followed (no file read or copied into the checkout); a record from another machine is skipped, since its `realParentDir` is not this machine's. A real `null` backup also means "delete this file", so no shape tells a forged record from a real one, and the backups live in `<config>/file-history/<id>/`, outside the session folder, so a mirrored record could not be rewound on the other side in any case. So `file-history-snapshot` and `file-history-delta` stay refused (`CLAUDE_REFUSED_RECORD_REASONS` gives the reason in the refusal), and a chat that holds one falls back to text. **Logging a refusal.** `refusalAudit(audit, {cli?})` in `refusal-audit.ts` makes the `onRefused` for `sessionAcceptOptions(harness, id, onRefused)`: it calls `audit('session-record-refused', {harness, file, recordType?, why, cli?})` with the file's own name (not its folder), the type name (cut to 40 characters and cleaned), the receiver's reason and, when the caller knows it, the CLI's version (the pin in `harness-pins.ts` for a cloud workspace); it is built from those fields and not from the line, and a test puts a secret in every part of refused lines and finds none in the record. Nothing outside the tests calls `pushSession`, `adoptSession`, `sessionAcceptOptions` or `acceptChunk` yet (F11 and F12 are the callers), so there is no host to wire today: `sessionAcceptOptions('claude', id, refusalAudit(host.audit, {cli}))` is the one way they log. **Codex:** `--cd` wins over any `cwd` in `session_meta` or `turn_context`, and a `turn_context` with a wider sandbox does not widen the launch's `--sandbox` (measured on 0.177.4 and 0.180.0), so no list is needed; lines must be JSON objects, and a `session_meta` after the file's first line is refused (it makes the resume forget what came before). A session has one rollout file: a second path for the same id is refused (`second rollout`), and where two exist none is taken, since Codex picks by date. `adoptSession` returns `refused`, naming the files, when any incoming file was refused, and undoes an install it had begun (a refused session falls back to text: the leader keeps its session, the other side's turns go into the next prompt); it returns `conflict` (see above) without undoing anything. **The chat record** carries only `CHAT_RECORD_FIELDS` (picked, never spread, so a field a record adds is ignored); `approvedMcpServers` is not carried, on export or install, because it grants tool permission on the receiver; a `sessionId` that is not a (lower-case) session id is dropped; and `autonomy` never rises above the receiver's own (`installChatRecord` takes the receiver's current value).
- **Measured.** Claude's folder is the checkout's real path with every character but a letter or digit turned into `-`; past 200 characters it is cut there and followed by `-` and the base-36 hash of the path (2.1.347 and 2.1.358). A resume of an id the machine does not have: Claude exits 1 with `No conversation found with session ID: <id>` on stderr and a `result` event carrying `startup_failure_reason: "resume_target_not_found"`; Codex exits 1 with nothing on stdout and `thread/resume failed: no rollout found for thread id <id>` on stderr. `codex resume` takes `--cd` as an option before the session id (`codex resume --cd <dir> <id>`), and `buildAttach` now passes it. Codex tries a WebSocket first; the fake server answers it `426`, so it falls back at once (a `404` costs seven seconds of retries).
- **Decided.** Claude's `<id>/` folder is taken only under `subagents/` and `tool-results/`; any other file there is neither listed nor accepted. A chunk of a `.jsonl` file ends at a line end, so a half-written record is never sent; a file shorter than the receiver's copy is reported, not sent. Writes to one file are serialized inside the receiver process; two receiver processes on one root are not supported. The chat record gives each message an id from its role, time and place among messages of that role and time, because `ThreadMessage` has none; `installChatRecord` returns a patch (not a whole chat) and swaps only the checkout and project folder paths. A diverged pair keeps the leader's session whichever side receives: the other side's file goes to a folder of that divergence (`asideDir`), and its turns go into the next prompt as text from the chat record. `looksLikeInvalidAgentSession` now also knows Codex's message, which the Mac's own retry missed.
- **Left.** Sending the chunks and the record over the relay, and choosing the leader, are F12 and F11. The Mac's orchestrator is wired: when a resume fails (`looksLikeInvalidAgentSession`) it retries once as a fresh session seeded from the chat (`retryFailedTurn` in `orchestrator/turn-retry.ts`, moved out of `orchestrator.ts`) and appends `resumeNoteMessage(resumeNoteText(…))` as an agent message, after the seed is built (before it, `slice(0, -1)` would drop the wrong message): "Sideboard could not resume this chat's earlier session (<the CLI's line>). It started a new session from the chat's history instead." Other retries (crash, out of memory, Codex plugin) leave no note; `isResumeNote` keeps it out of the last agent reply. Not run here: Linux (the CI job is its first), a session with subagent files or after compaction, and a real model.

### 25.3 Which side leads, and frequent disconnects

**Going offline is the normal case.** The person: "My macbooks go offline a lot as I carry them around". So takeover is **automatic**, and the Mac makes that safe by stopping itself first.

**Leading is per workspace** (its chats share one checkout): one Mac or the cloud, recorded on the cloud host with a number that rises at each handover. The host refuses anything carrying an old number. Each Mac sends one heartbeat for all the workspaces it leads.

**The Mac fences itself.** A watchdog, a process of its own, sends the heartbeat and owns the timer, so a crashed or hung app does not leave agents running. When it has had no answer for **3 minutes**, counted from when the last answered heartbeat was sent, it **pauses** the turns the cloud could continue. The host takes them over after **5 minutes** without a heartbeat, counted from when the last one arrived. The Mac's clock therefore always runs out first. Only elapsed time is compared, never one machine's clock with another's.

- **Pausing means the whole process tree**, and Sideboard's own detached jobs. Claude and Codex both run commands in process groups of their own: signalling only the CLI's group left the command running (tested).
- **On the sleep notice it pauses at once**, then tells the host it has stopped. A Mac that wakes finds its turns still paused.
- **On reconnect it sends a heartbeat first.** Only if the host answers that nothing has run there since (the same number, or a give-back with nothing run, below) does anything resume. Otherwise the paused turn is ended and recorded as cut off, and the Mac takes the cloud's history and files (§25.1's merge for anything it had not sent; its agent session is only added to, below).
- **The host takes over by itself only from a Mac whose watchdog has registered.** From any other, the chat shows **Continue here**.

**Timings** (proposed; the 5 minutes is a setting, with the pause 2 minutes before it):

| What happens | Mac | Cloud | The person sees |
|---|---|---|---|
| A drop under 3 minutes (tunnel, Wi-Fi change) | Carries on; the CLI retries its request | Nothing | Mac: "Reconnecting". Phone: "Mac offline 1 min" |
| 3 to 5 minutes | Turns paused | Waits | "Paused: can't reach your cloud. It continues there at 14:07." Back in time, it resumes where it was |
| Over 5 minutes | Still paused | Continues the cut-off turn | "Running in your cloud" |
| Lid shut, notice sent | Paused; says it has stopped | Continues after **2 minutes** | Opened within 2 minutes, nothing moved |
| Quit | Ends turns, releases | Continues at once | "Running in your cloud" |
| Offline with nothing running | Nothing | Nothing until the person sends one of its chats a message or an answer from their phone; then it takes the workspace over and runs it. A wake does not start one | Nothing changes until they send |
| Back online while a cloud turn runs | Shows it live | Finishes the turn, then hands back once the Mac has been connected 30 s. **Stop cloud and bring it back** stops it | "Running in your cloud" until then |

So a short drop never moves anything, and a chat never moves in the middle of a turn that is running. A message sent from the phone during the first 5 minutes waits, with the time it will run.

**Not fenced, so not taken over:** a turn the cloud could not continue. A project kept on this Mac, a harness not yet shipped in the cloud (§27.3), a model served by the Mac itself, or a turn that is using a Mac-only tool. It keeps running on the Mac, offline or not, and the chat says why it stays.

**At an offline Mac.** With no network at all, a cloud model cannot answer anyway. Where only the cloud is out of reach, the paused icon has no button and says that sending a message goes on here. A message typed on this desktop lifts the fence before it is sent. With the default follow-up setting (steer) it then interrupts the paused turn, which stops as "Stopped to send the next prompt", and the message starts as the next turn. Set to queue, the paused turn resumes and the message runs after it. Either way the Mac cannot tell the host, so the cloud may continue the cut-off turn too. Both histories are then kept (below). **A queued message never does that,** whoever queued it: typed means on this Mac's desktop, now, after an attempt to reach the cloud has failed since the last wake or launch. Until then, and always for the phone, Slack and messages the cloud delivers, it waits.

**If the host is the one that is cut off,** its 5 minutes do not run: they count only while it is connected to the relay, and start again after a restart. A Mac that reaches the relay and is told the host is away does not pause. **If the relay itself is down, every Mac pauses its turns** and needs a message typed on it to go on.

**What still gets past the fence.**

| Gets past | Why |
|---|---|
| A process that detached itself: a daemon, a Docker container, a `launchd` job | It left the tree |
| A request already sent: a push, a merge, a message, an API call, a deploy or CI run elsewhere, a tool running on a vendor's servers (Brightsy's) | Nothing on the Mac can recall it |
| A moment after waking, if the sleep notice was missed | Processes run again before the watchdog does. The timer must count time asleep; which Node clock does on macOS is **not verified** |
| The watchdog itself being killed | The app then ends the turns. If both die, the turns run on, with only the harness's before-each-tool hook, where it has one (to verify on each), to stop them |
| The person: a terminal, an editor, **Continue without cloud work** | Theirs |
| An older Sideboard with no watchdog | Never taken over by itself |

Wall-clock differences between the machines do not matter. A pause counts against a command's own timeout, so a command paused for long may be ended when it resumes (not tested).

**Tested 2026-12-24** with a fake model server, Claude 2.1.358 and Codex 0.180.0 on macOS: paused for about 10 s during a command, or during a model reply whose connection the server then dropped, both resumed and finished. Longer pauses, real models and the other harnesses were not tested.

**Is automatic takeover then safe?** Safe to continue the work: the cloud has its own copy of the files and session, and the worst case is two lines of work that are merged. **It is not exactly-once for anything outside the checkout.** So these stay:
- **A command is never replayed.** The next turn is told where and when the last stopped, that its copy may be behind what really happened, to check before repeating anything that pushes, merges, sends or deploys, and which processes ended.
- **Running things do not move:** tests, dev servers, background tasks, subagents and waits end with their side.
- **Sideboard's own tools** record what they are about to do on the host first and refuse to repeat it until checked: a send or a new workspace by its receipt, a merge or push against GitHub, a comment or post by looking for it. What cannot be checked goes to the person. For a shell command the record shows it started, not whether it took effect.

**Decided by the person (2026-12-24): after an automatic takeover, the cloud may push (never forced) and open PRs without asking.** This replaces the earlier rule that held both while the Mac was silent.

**A short list still waits for them,** on the phone: merge or Land; closing, reviewing or commenting on a PR or issue, and opening an issue; deploy, publish or release; deleting, archiving or discarding work; anything that costs money; posting or messaging outside Sideboard; any MCP tool not declared read-only (a connector's own way of pushing or opening a PR included, since the host cannot tell what it does). After a sleep notice or a quit, nothing waits except what was sent and never confirmed.

**How the host holds that line.** One GitHub token now has to push and open a PR, and the same permission can comment, review and close. **As built (#688, §16) the proxy lets these through:** it allows issue and PR comments and edits (a PATCH can close), `addComment` and `closePullRequest`, and refuses merges without a signature, review approvals and dismissals, and a push to the default branch. **So holding comments, reviews and closes after a takeover is a new rule in F11, not today's behavior:** the proxy must know that a turn was taken over from a silent Mac, and refuse those routes in REST and GraphQL for it (no `gh` is installed, so only the API forms matter). It is not part of the decision. **A push to the default branch is not held but refused, always, as built:** it is a merge without an approval, so a takeover changes nothing there. The host enforces only what goes through it (connector calls, and GitHub through the proxy). **A shell is not covered:** with the web open (§2.5) and keys in env, it can post or deploy.

**Queued for the Mac.** What only a Mac can do is left for it, as two kinds of item and nothing else (no tool calls, commands or settings):

| Item | What it is | On return |
|---|---|---|
| The person's own message | Their words, with their device signature, which the Mac checks | Runs without asking, once. One older than 24 hours asks first |
| A note from a cloud turn | The name of a run script, and a short line saying why | Waits in Needs you. **Nothing starts until the person taps Run**, which runs the Mac’s own script of that name (§25.9) |

**Two histories.** After **Continue without cloud work**, both are kept whole, each headed with where and when, never interleaved; files and branches follow §25.1; actions both sides took on the same thing are listed. Nothing is undone by itself.

**Caps and cost.** Each takeover wakes a workspace machine and bills while it works. At `max_running` (6 by default) running, or `max_creates_per_hour` (6) created in the last hour, further continuations wait in line (**Queued for room**, below). A budget stop stops the cloud, and the phone says so.

**As built (F11, part 1 of 3: the fence and the lease).** It moves nothing on its own: the cloud host has no takeover yet, so it calls no workspace armable, and a Mac arms and pauses nothing. Part 2 carries files and sessions up and continues the work; part 3 brings it back.

- **It moves only what is copied.** With mirroring not started, or a project kept on this Mac, the mirror lists nothing and nothing is armed. The chat's cloud icon says which (`mac-mirror.ts`, `notCopied`).
- **Code.** Mac: `packages/core/src/cloud/lead/` (`mac-lead.ts`, `watchdog*.ts`, `fence.ts`, `process-tree.ts`, `fence-file.ts`, `eligibility.ts`, `wire.ts`). Host: `cloud/host/host-lead.ts` and `host-lead-wiring.ts`.
- **The app sends the heartbeat, not the watchdog** (a change from above). The beat travels on the app's sealed session, so no key or credential leaves the app. The watchdog is still its own process and owns the timer: it moves only when told a beat was answered, dated by when that beat was sent, so a crashed or hung app is fenced all the same.
- **Arming takes two steps.** The Mac arms its watchdog before it sends the beat that says it fences a workspace, and stays armed until a later beat without it is answered. The host takes over only what the last beat listed as fenced on the current number.
- **An empty list disarms nothing.** The Mac sends no beat until its mirror list is built (at launch it is not), and with an empty list it still claims what its fence file holds, so the host answers for each; the host drops no record on an empty beat. A workspace's number never starts over: the host remembers it when the workspace leaves the list.
- **A draining host still takes beats,** as work already admitted: refusing them would pause a Mac that is online.
- **Time.** Only elapsed time is compared. The Mac takes the larger of its wall and monotonic clocks, so a sleep counts. The host counts only while it is serving and the relay has answered in the last 25 s; a relay socket silent for 40 s is now dropped (before, a half-open one stayed). A relay that says the host is away, or a host that answers `held`, counts as an answer to the Mac.
- **Pausing** stops every descendant of a turn, every process group led by one, and the checkout's detached jobs, each by pid and start time. Run scripts are not paused.
- **Fenced workspaces:** Claude or Codex, the turn running in the app, no Mac-only tool used in it (Chrome, computer use, run scripts, the simulator, Xcode), no model served from loopback. Only workspaces with a turn running are continued (and, since 2026-12-28, an idle one with a message waiting, below); the Lead's chat is not mirrored, so it is never taken over.
- **A chat the cloud already runs (C2) is not the Mac's to fence:** it is left out of the lead's chats, as it is out of the mirror.
- **What waits.** The drain starts nothing in a checkout the cloud leads, the person's own messages included (they queue). In a paused or unconfirmed one it holds everything queued, the person's too. Only two things take the fence down (**Continue without cloud work**): that button on the chat's cloud icon, and a message typed in the desktop composer or a Needs you row once an attempt to reach the cloud has failed since the last wake or launch (`lead/reach.ts`; a failure in the first 10 s does not count, since the network is still coming up). Phone, Slack and cloud-delivered messages wait, and so does a CLI send. The state is on disk (`~/.sideboard/cloud/lead/fence.json`), so CLI and MCP processes see it.
- **Quit** ends the fenced turns and the cloud continues at once. **Restart to Update** leaves them paused; the next app ends those processes and starts nothing there until the host answers. The watchdog's record of a pause (`paused.json`) goes with the processes it names, since no later watchdog reads it and one left in place holds the checkout as paused. The app that ends them, or that replaces a watchdog that died, moves it to `lead/unended/` (the next watchdog writes `paused.json` afresh) and deletes it only once everything it names is ended. What is read back from a record is signalled only while it is still the process recorded, by start time, and the group of one that is gone is left alone, since its number may have been used again (the roots of turns that were running are ended once, with their groups, as they are recovered). After a replaced watchdog, what was armed is `unconfirmed` until the host says who leads, as after a restart. Only the answer to a heartbeat sent since says so. What was still in flight then (the answer to an earlier beat, an older host's refusal of it, the relay's word that the host is away, a return still being finished) lifts nothing, and the same goes for what was in flight at a sleep or a quit. A process that refused the signal, also one the watchdog was ending, or a record that cannot be read, stays there and is tried again at the next launch or watchdog replacement; it does not hold the checkout (`lead/unended.ts`). A `paused.json` that is there but cannot be read holds what is armed as paused; only a missing one records nothing.
- **Tests** (seconds standing for minutes): `lead/fence.test.ts`, `lead/watchdog.test.ts` (real process groups, and a watchdog whose app is gone), `lead/mac-lead.test.ts` (a real relay, cloud host, watchdog and processes, with the takeover stood in for), `host/host-lead.test.ts`, `orchestrator/lead-gate.test.ts`.
- **Not verified:** a real sleep and wake, a lid close, quit during an update install, and the watchdog in a packaged app (the packaging step loads it).

**As built (F11, part 2 of 3: the takeover).** A cloud host with a workspace pool now calls a workspace armable, so from this part on a Mac does pause and the cloud does continue. Nothing comes back to the Mac yet (part 3).

- **Files go up while a turn runs** (idle workspaces too since 2026-12-28, below). At each mirror pass (every 5 s) the Mac takes a §25.1 snapshot of each listed checkout with a Claude or Codex turn running, and when it changed sends its two bundles against the base (`{cmd:'files'}`, `cloud/mac-mirror-files.ts`). The host seals them with the mirror (`f/`), runs no git, and drops them with the workspace. So the cloud continues from the last copy sent, which can be a few seconds behind.
- **The person's git name and email go with the files** (`cloud/git-identity.ts`), so commits there are authored as on the Mac. It is what git would use in that checkout (the repo's config over the person's). With an email set and no `user.name`, git on the Mac takes the account's full name, so that goes; an email git would guess from the machine's name never does. The workspace writes them to the checkout's own config, and takes out of it whichever the Mac no longer has, so a reused workspace never commits with an earlier takeover's. **Nothing is made up:** with either missing, it sets `user.useConfigOnly` there, so a commit fails rather than guess, and the chat that goes on is told to ask the person. The pair is kept with the mirrored files on the host and is in no log or audit event. Handing work back changes no git config on the Mac.
- **A new cloud workspace gets them too** (2026-12-28), whoever creates it (the phone with the Mac off, the Mac, an assistant or a Lead). There may be no Mac to ask then, so the Mac's list carries, with **every copied project** it offers (C11), one with no chats and nothing running included, what git would use in that project's main folder (the same rules), read again at most once a minute and at once when the folder's repo changes or the project returns to the list; a config that cannot be read keeps the last answer. A project kept on this Mac or that the App does not reach is not on that list, so nothing is held for it, and one that leaves the list is forgotten with it. The host keeps the pair inside the encrypted list, leaves it out of the list devices read, and hands it only to the clone's launch of a workspace of that project and repo (not an orchestration chat, and not Run setup again), over the pinned channel. The clone writes it into the new checkout's config (`git clone --config`), never the Machines API `files`. With nothing held the clone sets `user.useConfigOnly`, and every cloud worktree chat is told to ask the person rather than take a name from earlier commits. A takeover's files, when they arrive, replace it with that worktree's. Workspaces made before this keep their config.
- **A change that adds a GitHub, Fly or Sprites token is not sent** (added lines of the files, the index and every commit the bundle carries). This is stricter than §25.5, which takes source files as they are. The host is told why, and does not take that workspace over. The same for files too large (about 36 MB of bundles) or unreadable.
- **Only a remote's default branch counts as already on GitHub** (`origin/HEAD`, `main`, `master`). Another branch's ref can outlive the branch, as after a squash merge that deleted it, so its commits go in the bundle. The price is a larger bundle on a long branch.
- **What a snapshot names and does not carry** (oversized and unreadable files, nested repositories, submodules with local changes) goes up with it, and is listed in the note that tells the chat to go on.
- **Not on an earlier turn's files.** The Mac arms a workspace only once the host holds its files as they were at or after each running turn's start, so a drop in the first seconds of a turn leaves it on the Mac, unfenced.
- **Armable** needs: a GitHub repository, running chats of one harness, its subscription sign-in on the host, their records, the files, and **room in the pool** (`host/pool-room.ts`: running, machines, creates per hour, the budget, counting the workspaces ahead in line), asked without reserving. What is missing is said on the Mac (once it has stayed a minute) and on the phone's list row. A takeover whose room goes before it starts waits in line, fenced, when the running or the hourly create limit is what took it.
- **Queued for room.** When `max_running` or `max_creates_per_hour` is all that is in the way, the row says `queued` instead of `armable`, the Mac fences the workspace all the same, and the host takes it over once the pool allows. Before 2026-12-28 such a workspace was never armed, so with the Mac gone it was never picked up.
  - **Only limits that pass by themselves queue**, and they are asked for last (the hourly create limit, then the running limit), so everything else is in order. The budget, the per-workspace spend limit, a missing sign-in and the machine limit do not queue. The host asks all of them again on each tick of its clock (every second), which reserves and creates nothing, and the pool's admission still decides, so a queue starts and creates nothing past a limit.
  - **The hourly create limit** counts the host ledger's creates of the last hour, so a restart of the host, or removing a workspace, frees none. It holds only a takeover that needs a new cloud workspace: waking one made before is a start, not a create. The row also says `hourly`, and no words about a slot freeing are used for it. No time is given for the pickup: others ahead, the person's own creates or the running limit can hold it past the hour.
  - **Order:** turns cut off mid-way first, first come first served by when the host first heard of the turn (kept across a host restart; lost when the turn ends), then messages to idle chats. Each workspace counts only those ahead of it, so one free slot covers one and queues the rest. Those ahead count against the running limit; only the ones that need a new cloud workspace count against the hourly create limit, and only the ones that would add a machine against the machine limit (a new one, or a returned one used again; a kept one is counted already). A heartbeat is read whole before any of it is judged, in line order, so what the Mac is told is what the host keeps. The reason counts running (or created) workspaces and those ahead apart.
  - **A slot frees** when a cloud workspace stops: after `idle_stop` of quiet, by default 15 minutes after its turn ends. Nothing is stopped early for the queue.
  - **An awake Mac that loses the cloud pauses a queued turn like any armed one**, since a slot may free at any moment. It cannot see whether one has, so the icon says it was queued and offers **Continue without cloud work** at once. A message typed there still goes on too.
  - **A quit** ends the turn as for any fenced one. Opening Sideboard again before the cloud takes it takes it out of the line, and the chat's note says so.
  - **Older versions:** a Mac that does not know `queued` does not fence the workspace, and a host that does not send it queues nothing. A Mac that does not know `hourly` fences it all the same and words the wait as one for a slot. Needs `sideboard cloud upgrade`.
- **What the person sees: icons, never a bar** (decided by the owner 2026-12-28). Everything the cloud has to say about a chat is a small icon by the composer (`ComposerCloudIcons.tsx`), so the chat keeps its height. It stays beside Send while a question replaces the composer.
  - **Told apart by the glyph** (`cloud/cloud-glyphs.ts`, shared with the phone): paused (bars), taken over or running there (filled), waiting to hear (dots), couldn't continue (`!`), back (check), held back (arrow down), could not be brought back (`×`), started there (`+`), working without the cloud (dashed), will not be taken over (struck), queued (clock), a message not delivered (arrow up), spend limit (`$`). A cloud workspace's setup and version mismatch, and this Mac's copy of it, use the dots and the `!`.
  - **Needs you** (amber and dotted, so not color alone): back from the cloud, held back, could not be brought back, started there and not back yet, a message that was not sent, a setup that failed, a version mismatch. A button alone does not make one: a paused or taken-over turn carries its button and stays quiet.
  - **The sentence and the buttons** are on the icon: the sentence on hover or keyboard focus, and a click (or Enter) opens a popover that stays, with **Stop cloud and bring it back**, **Continue without cloud work**, **Release**, **Keep mine**, **Dismiss**, **Retry**, **Discard**, **Don't send** or **Run setup again**. Focus moves to the first button and Escape returns it. A screen reader hears each icon's name, "needs you" included, and a live region says it when one appears.
  - **Still cards:** what the cloud agent itself put in the chat (a question, a permission or plan approval, a script it asks the Mac to run, a document it presented, what another device answered), and Needs you and the sidebar, which are lists and not the composer.
  - The phone's row says `queued for your cloud`. What the Mac said of a workspace is dropped when it leaves the mirror list.
- **Takeover** (`host/host-takeover.ts`): a new cloud workspace on the same project, repo and branch, with an id from the leader number, so a retry or a restart of the host makes nothing twice. It clones the default branch, since the Mac's may not be on GitHub. Then the files and chats go over the control channel in parts, a program running as `agent` (`workspace/handoff-apply.ts`) checks out the Mac's commit, applies the snapshot and installs the sessions, and only then may a turn run. Setup runs on the applied files. Each chat that was running is told to check what already happened outside before repeating it, and to go on.
- **A takeover that cannot happen is given back** (`host/host-lead.ts`). A refusal, or five failed tries with nothing yet told to run, returns the lead to the Mac on a new number with the reason. Nothing ran in the cloud, so the row carries the number the Mac's paused turns are on (`resume`) and they go on. The first answer to say so can come too late for the watchdog to resume on, and the next beat names the new number, so the host drops `resume`; the Mac therefore remembers the number it was given back on, and an answer on it (or a second give-back from it) still resumes (`lead/paused-resume.ts`). It stays in line when what stopped it is something the host can see (no room, no sign-in), and is otherwise not tried again until the Mac arms it. Once a message to go on may have reached the workspace, the host never gives it back on its own: it keeps trying, up to 5 minutes apart.
- **A paused turn waits for the cloud to start it.** A Mac that is heard again while a takeover is still being tried keeps its paused turn paused and fenced. It ends it only once the host says the cloud has told the chats to go on (`started` on the row), and resumes it if the lead comes back. The paused icon says the cloud has not started it yet, with **Continue without cloud work**.
- **What the cloud holds survives a reconnect.** The Mac's record of which files the host holds is kept through a new session, so a workspace stays armed. It goes when the mirror is turned off or this Mac is not the host's owner. The host still checks its own copy before calling a workspace armable.
- **One cloud workspace per Mac workspace.** The machine row remembers which it was made for (`takenFrom`). One whose takeover was given back is stopped, takes no sends (`returned`), and is used again by the next takeover: its own changes are stashed, the Mac's files, chats and sessions replace what it held. Returned ones are removed only when another takeover needs their place.
- **What a taken-over workspace may do outside** (`cloud/github/takeover.ts`, `push.ts`, `push-pack.ts`; the machine row's `takenOver`). Its GitHub proxy is an allow list: reads and fetches, opening a pull request (`POST …/pulls`, or the `createPullRequest` mutation alone), new branches and fast-forward pushes, LFS batches. A push that moves a branch is read whole (32 MiB at most) and the old commit proved an ancestor of the new from the pack and GitHub's compare; anything unproved is refused, as are deletes and push options. The MCP broker holds any tool not declared read-only, even one marked safe.
  - **A change from the list above:** merge, comments, closes and reviews are **refused**, saying they wait for the Mac. They are not held as a card on the phone.
  - **Still open:** a fast-forward of a branch that deploys (`production`) is a plain push, so it goes ahead, and any push can start CI. A shell with raw keys can post or deploy. `gh pr create --reviewer` or `--label` would open the PR and be refused the follow-up (not tried).
  - **For every cloud workspace:** the MCP proxy now refuses `PUT` and `PATCH` and sends a `DELETE` without a body, which before reached servers unjudged.
  - The mark is never cleared: a workspace whose work went back takes nothing more (part 3).
- **No second chat on the Mac.** A taken-over workspace runs the Mac's chats under their own ids, so C2 makes no chat for a cloud workspace that has one of them, a chat opened there since included.
- **A session that cannot be installed** leaves its chat to go on from its history, by the runner's resume fallback.
- **Open questions stay on the Mac**, and so does what is queued in its app, so they are not run or asked twice (a message left on the cloud host for the Mac: below). Chats of the other harness stay in the mirror: a workspace runs one.
- **Project keys.** The mirror sends a hash of the project's path, not the path. The host names the workspace by a path it already knows with that hash (from a pushed key or an earlier workspace), else by the hash, which its env files still match.
- **Fixed on the way (C4).** A linked worktree counted as its project's main checkout, so no env file of an ordinary workspace was ever sent.
- **Stack protocol 9** (`handoff` boot flag and messages).
- **Tests:** `lead-takeover.test.ts` (real git, relay, host and workspace host; a fake Fly and a stand-in agent), `host/host-lead.test.ts`.
- **Not verified:** a real Fly or Sprites machine, so the apply program under `sudo` as `agent`, its `/work/home` paths, and a real CLI resuming a handed-over session (F14 and F15 test the apply and resume by themselves).

**As built (F11, part 3: the return).** The work now comes back.

- **When.** The Mac asks once the host has answered it for 30 s without a break (`lead/reach.ts`), for each workspace the cloud leads, and again every beat until it succeeds. **Stop cloud and bring it back**, on the chat's cloud icon, asks at once and stops the cloud's turns.
- **One package, between turns** (`cloud/handback-wire.ts`, `host/host-handback.ts`, `workspace/handback.ts`). A running or queued turn answers "not yet". The cloud workspace reads its files and sessions as `agent` (`workspace/handback-export.ts`): the same snapshot and bundles as on the way up, with the commits counted from the Mac's own commit, not from GitHub, since the cloud may have pushed what the Mac never fetched.
- **Order on the Mac** (`lead/mac-handback.ts`): files, then sessions, then messages and what was still queued, then `lead-done`. The host gives the lead back, on a new number, only with that word, and only if the workspace says nothing moved since it read the package. Until then the fence stays: nothing of the checkout starts.
- **One record per return** (`lead/handback-record.ts`), saved before `lead-done`: the cloud snapshot already in the checkout and what applying it left, the card, the cut-off chats, the messages still queued there, and the chats whose Lead is woken. Queued messages, cut-off chats, the Lead's wake and the card follow only the host's yes. If that answer is lost, the record is finished when this Mac hears it leads again, or when the host answers `gone`. The checkout stays held here until it is, so nothing queued starts before a chat stopped there reads as stopped; if finishing fails, the next beat tries again.
- **A retried return merges from what it already brought,** never from where the cloud started: the record says which snapshot is in, and the same one is not applied twice. Its queued messages are only those the new package names: what an earlier try saw queued may have run in the cloud since. The saved ones serve only the `gone` path.
- **A cloud workspace that cannot start** (the budget, no room) is said at once, not after the start's timeout. Once a return has failed, **Continue without cloud work** takes the checkout on here, and both histories are kept.
- **The icon's two actions are opposites** (`lib/cloud-lead-banner.ts`). While the cloud works, it says the work comes back on its own when done, with **Stop cloud and bring it back** and nothing else: "agents are still working there" and "still starting" are not failures. **Continue without cloud work** joins it only when bringing the work back failed (a stop that was asked and did not happen counts). Otherwise it is offered only once the cloud has said it has the lead and has not started a paused turn. A cloud that is merely out of reach (paused, or not yet heard from) gets no button. **A Stop that failed stays failed**, with its reason and **Continue without cloud work**, until the work comes back or Stop is pressed again: a later "still working" does not clear it. After a restart with the cloud out of reach, Stop says it cannot reach the cloud and offers Continue. After Continue, the icon says when the cloud is still working.
- **What the Mac records.** The takeover time shown is the host's (`since` on the row), not when this Mac heard. A turn the Mac ends for the cloud is stopped as `Cut off on this Mac: …`, never "Stopped by the user", and raises no notification.
- **Files** (`lead/handback-files.ts`) apply with the Mac's rules, from the snapshot the cloud started from. Where both changed the same lines the Mac's stay and the cloud's are saved under `.context/mirror/cloud/`.
  - **Held files** are a card in Needs you and on the chat: **Release**, or **Keep mine**.
  - **A cloud commit that changes a held file** brings nothing back until it is released; releases go together.
  - **Both committed:** the cloud's commits are on `<branch>-cloud`, and its uncommitted changes stay in the cloud workspace. No release is offered.
  - **A stopped merge or rebase** is finished on the cloud; the card says not to commit the markers.
- **Stopped stays stopped.** A chat stopped in the cloud (not by **Move here now** or a crash, and not sent to since) arrives stopped when it brings queued messages, or when the cloud alone ran it: neither those nor what the Mac had queued behind the turn it cut off runs until the next send.
- **Sessions** (`lead/handback-chats.ts`) are adopted with F15's rules, the cloud's leading. Stars never go over the Mac's copy: wherever the two agree once starred, the Mac's own bytes are kept. A session that is refused leaves the chat to go on from its history.
- **Messages** are added once, by id, under a line saying they ran in your cloud. After **Continue without cloud work** the Mac keeps its own session, both histories are kept one after the other, and the next turn is told the cloud also ran.
- **Queued messages** from the cloud go ahead of those typed here meanwhile, once the host has given the lead back. What was queued behind a turn the Mac cut off now runs; a release that brings the work back carries the cut-off chats on.
- **A short copy of a session is never resumed, and never replaces a whole one.** The host's copy of a session is short when it refused a piece of it (a record it does not take, such as the `file-history-*` ones Claude's desktop app writes; too large; rewritten on the Mac) or holds fewer bytes than the Mac said it had (`end` on each piece: the lid shut part way). Only transcripts (`.jsonl`) count: Claude rewrites a subagent's `.meta.json` when it finishes. A short copy is not handed to a machine (`isShort`, `host/host-mirror-session.ts`): the chat there drops the session id, starts from its history and says so (`workspace/handoff.ts`). Coming back, a session the Mac has is only ever added to. The cloud's is taken where it holds everything the Mac's does and more; where each has bytes the other lacks, or the cloud ran a new session, the Mac keeps its own, sets the cloud's copy aside, and tells its next turn what ran in the cloud (`CLOUD_ALSO_PREFIX`, `lead/handback-chats.ts`): whole messages with tools as one line each, up to 40,000 characters, newest kept and the number left out said. Only transcripts (`.jsonl`) decide which side holds more; the Mac keeps its own side files and gets those only the cloud made. A later takeover resumes that Mac session, so the cloud's turn is told the same (`composeIsolatedTurn`). The cost, accepted: a Mac that wrote anything after the last piece the cloud got keeps its own session, and knows the cloud's turns from that note rather than with their tool results.
- **The cloud copy is kept, not deleted.** It is stopped and takes nothing more (`returned` on its row). The next takeover of the same Mac workspace uses it again (part 2), if the running release made it (`image` on its row): upgrading the host does not change the code a workspace runs. It is removed only when another takeover needs its place. One brought back with something left there is neither reused nor removed. **A copy kept to finish something** (a stopped merge or rebase the Mac could not take, or both sides' commits) is marked `kept` and takes sends. It is not an entry of its own: the chat's row opens it while it waits on the person or is working there ("One entry per agent", §25.10). The next takeover of the same Mac workspace uses it again, setting what stopped there aside in its stash first. **Limit:** that reuse stashes the copy's uncommitted files and replaces its chats with the Mac's (`workspace/handoff-apply.ts`), so turns spent finishing a merge there drop out of the chats' history if the Mac drops again before that work came back. The files stay in the copy's `git stash`.
- **No record of each outside action.** §25.3 asks for Sideboard's tools to record a send, merge or post before doing it. That is not built. What stands instead: a cut-off turn is never re-run on the side that returns, the continued turn is told to check first, and a taken-over workspace is refused merges, comments, closes, reviews and connector writes.
- **Then:** env files a cloud workspace changed come back held for the person (§25.5), a cloud worker wakes its Lead (§26.1), and the phone sends to whichever side leads (§25.7).
- **Tests:** `lead-handback.test.ts` (real git, relay, host and workspace host), `lead/mac-lead.test.ts`.
- **Not verified:** a real Fly or Sprites machine (the export program under `sudo` as `agent`), a real CLI resuming a returned session, the desktop icons and card by hand, and the lid-close test.

**As built (work created in the cloud while the Mac was away, 2026-12-28).** The owner's rule is that the Mac leads and the cloud carries a project only while the Mac is offline, so a workspace a person creates from the phone then is the cloud's until the Mac is back, and the Mac's after. It travels by the return above. Code: `cloud/born-return.ts` (the Mac), `host/host-handback.ts`, `workspace/handback.ts`; `cloud/born-return.test.ts` (real git, relay, host, workspace host, Mac store and worktrees; fake Fly, stand-in agent).

- **Which workspaces.** The host marks the row `forMac` at create time, and only when all three hold: the create is not from the owner Mac, a person asked for it (not an assistant, a Lead or an agent), and the owner Mac has not been heard for 30 s (`ownerMacOnline`). A mark sent by a device is dropped. So an agent's `host: "cloud"` create (sent by the Mac), a create made in the cloud while the Mac was on, and **every workspace that existed before the host ran this** carry no mark and stay where they are. Nothing is inferred from a workspace's age.
- **The Mac's own limits.** It returns a workspace only when every chat it made for it has the cloud's own chat id (an earlier build gave them ids of its own, and those stay in the cloud), and every chat there is one agents may read (§26.3).
- **Every chat, or nothing yet.** A chat added there after the Mac first looked is taken on here too (a `forMac` row is filtered chat by chat, not as a whole), and the Mac asks for the work only once every open chat is on it. The package can still hold one that finished while it was being made: the Mac checks the package before writing anything, and where it holds an open chat it does not have, it neither applies nor says done, and tries again. A chat archived there and never taken on here stays in the cloud copy.
- **When.** The host has answered for 30 s, no turn is running, and nothing typed on the Mac is still on its way there; the workspace answers "not yet" itself while a turn or a queued message is about to run. A try that does not finish is made again after 60 s.
- **What counts as its work.** A fresh clone records its `HEAD` and branch (`cloned.json` in the host's folder, never in the checkout). The export counts commits and changes from there. A workspace with no record (cloned by an older image) refuses, and stays in the cloud.
- **The Mac's side.** The chat was made under the cloud's chat id, so the phone's one list names it once. The worktree is made as for any cloud workspace (C2), or when the work comes if it is not there yet. If the branch on GitHub moved since the clone and the worktree has nothing of its own (no change, no commit off a remote), it is reset to the clone's commit first, so others' commits are not read as the Mac's. The Mac keeps its new worktree branch, unless the cloud agent made a branch of its own, which it follows. Files, env files (held for a yes), sessions and messages apply as above.
- **Then it is a chat of this Mac.** Once the host has given the workspace up, the link is removed, the messages sit under one line saying they ran in your cloud, what was queued is queued here, and what never reached the cloud is said. The cloud copy is stopped and kept, with `takenFrom` set to the Mac workspace, so the next takeover of it reuses the machine. A transcript page asked for before the return and answered after it is thrown away.
- **As it stood there.** A chat stopped in the cloud arrives stopped, and what was queued behind waits for the next send. A tab archived on the Mac stays archived and still gets its history. A message the Mac sent that the cloud's transcript or queue already holds is not queued again, whether or not its receipt is back. Where the checkout follows a branch the cloud's agent made, every chat on it names that branch.
- **A reply lost on the way.** Completing a return must survive either answer being lost, which is likely as a Mac wakes. The workspace keeps what it took out of its queue until a newer takeover replaces its chats, so the next package still carries it (it empties the queue and leaves the chat's status as it was). If the chat was sent to before the retry, what had been taken from its queue arrives waiting for the person, not run by itself after the newer message. Once the Mac has asked the host to record the return and has heard neither no nor that the work is still the host's to give (`asked` in the record), cloud pages do not write those chats unless a turn is running there: a stopped copy's saved page would undo what the return set. If another takeover removes the copy, or reuses it, before the Mac asks again, the record finishes the return.
- **A machine that died mid-turn** still reads as running, so a turn on a machine that is off does not hold a cloud-made return: the try boots it, the boot marks the turn stopped, and the chat arrives stopped with what was queued behind it. The host records a machine as off when its channel closes, or from Fly's events when no channel closed: the host was not running at the time, or the machine started and its workspace never connected. Before correcting a row that reads `starting`, it reads the machine again, so a start in flight is not undone. A row also reads off when only its channel dropped: the workspace then answers busy, so nothing runs twice.
- **A return that keeps failing** is tried after 1 minute, then twice as long each time, up to an hour, so it does not keep waking the cloud workspace; the wait is counted from the end of the failed try, and a new turn or chat there is tried at once. A worktree this Mac cannot make counts as a failed try. After a second failed try the reason shows on the checkout's cloud icon and in Needs you, with nothing to press (an orchestration chat: Needs you only, under its name). It says the work was started in your cloud and has not come back yet, never that your cloud took it over (`born` on the view).
- **A quit part-way.** Once the host has its word, the return's record says so (`accepted`) before the first link is removed, and every later pass finishes such a record by itself: with the links gone nothing else would find it.
- **On the phone.** A row whose work went back (`returned`) is not listed, and a chat open on one moves to the Mac: with the Mac this cloud host copies connected the live chat opens (another Mac the phone is on does not count), and otherwise the sheet stays and a message waits for the Mac. It does not switch while something is typed there and not sent, or while Plan is on: a message to the Mac carries no Plan setting, so a sheet that moved with Plan on holds its send until the person turns it off.
- **Orchestration chats** created the same way move too, with no checkout (§26.6).
- **To work for real:** the Mac app, the cloud host and the workspace image all need the release (`sideboard cloud upgrade`). An older workspace image has no clone record, so what it holds stays in the cloud.

**As built (a message to an idle chat, 2026-12-28; the person: "if the project syncs to the cloud it would have the ability to run when the MacBook is offline").** With the Mac away, a message or answer from the phone to an idle Mac chat starts that workspace in the cloud. It reuses the F11 takeover and return. Code: `cloud/host/host-asked.ts` (what the cloud may run, and sending it), `host-lead.ts`, `host-takeover.ts`, `lead/eligibility.ts`, `mac-mirror.ts`, `mac-mirror-files.ts`.

- **A yes of its own, first** (decided by the owner 2026-12-28). Nothing of an idle workspace's uncommitted or unpushed changes goes until the person agrees to the words about it in the app: **Start copying** says them and counts as that yes; someone already copying is asked once in Needs you (**Copy idle workspaces** / **Not now**) and can say yes later in Settings → Cloud. An agent's `cloud.copyChats` card does not count, so it is asked after that card's notice. The yes is for one host, and stopping the copying forgets it (`mac-mirror-settings.ts`). Without it the Mac says `noIdle` in its beat and the phone says why its message waits.
- **The files go up ahead of time.** With the yes, the Mac also copies the files of idle workspaces with a Claude or Codex chat, 3 per mirror pass, when a chat there changes and every 5 minutes (for edits made by hand). It marks a workspace `ready` in its beat only when the host holds each of its Claude and Codex chats, record and session, as they are now, the file copy is at least as new as the last change to them, and nothing runs or waits there. Files go ahead of chats in a pass, so a fresh file copy alone says nothing of a chat still waiting for upload budget (Plan mode just turned on, say). A session file the host would not take keeps the workspace unready. A workspace the cloud may lead, or that is paused, is not looked at: its copy is what a return merges from.
- **When.** The same silence as a cut-off turn: 5 minutes, 2 after a sleep notice, at once after a quit, counted only while the host is connected. A message sent sooner waits, and the phone says the cloud runs it if the Mac stays away. So an awake Mac that cannot reach the cloud never shares the chat: it paused and fenced the workspace 2 minutes before the host moves.
- **Which messages.** Waiting, never handed to the Mac, less than 24 hours old, signed for this host by a device still enrolled, and for an answer, to the question still open in the mirrored chat and not dismissed on the Mac. One that fails holds back the later ones of its chat, so they stay in order. A workspace runs one agent: the oldest message's.
- **One answer.** The mirrored chat, and the Mac's own, show a question until the return, so the host settles it: once one answer was delivered, another that neither side has is refused with "that question already has an answer" (`host-queue.ts`), before the Mac can be given it or it can hold up later messages. While the cloud has one in hand, the Mac is not given another.
- **Once.** Each message goes to one side. The host marks what it gave the Mac (`seen`), on disk before the reply, and never runs it, whether or not the Mac managed to say what became of it. What the cloud takes (`by: 'cloud'`) is never given to the Mac, so a Mac that returns during the takeover does not run it. The send to the cloud workspace uses the message's own id, so a retry or a restart of the host is one turn. If the takeover is given back, what never left goes to the Mac as before; one that left with no answer is **held**, and Needs you asks before sending it. A send with no answer stays the cloud's until the workspace's own receipt settles it: a later try that finds the machine offline, or that the host's own gate turns away, says nothing of the earlier one. The claim on the queue and the lead are two writes, so after a restart the host gives back to the Mac whatever is still claimed for a workspace the lead file does not say the cloud leads.
- **A later message** to a chat the cloud took over goes there too, one written in the first 5 minutes of a cut-off turn included, unless the Mac read it first. While a return is under way nothing new is sent.
- **Waiting, with why.** A project kept on this Mac or out of the App's reach is not listed at all. Otherwise the phone says: an earlier message in the chat is waiting for your Mac (which holds this one back), the question is no longer waiting, the workspace is an earlier release's and would give the chat more permissions, another harness, no room or budget, no sign-in, a copy too large or holding a token, the project folder itself (not copied), no word from the Mac that the copy is current, or more than a day old.
- **Permissions are each chat's own.** A workspace takes one setting when it is made, but each chat installed in it runs with the Mac's setting for that chat, never above the workspace's, and Default when no record came (`workspace/cloud-chats.ts`). A workspace of an earlier release, kept for the work in it, runs every chat with its own setting, so it takes no chat the Mac gives less (`overGrants`, `host-takeover.ts`); the message waits for the Mac.
- **The trust change.** Until now the Mac judged every queued message and the host only held it. For what the cloud runs, **the host judges it**: the phone's signature, this host's key, and that the device is enrolled and not removed by the host's own copy of the revocation log, fetched from the relay before sending. That is what a send to a cloud chat already rests on. A removal the host has not yet been able to read is not honored, and a compromised host can run a forged message as it can already run anything in its workspaces. Nothing changes on the Mac.
- **More is copied, with the yes.** The uncommitted and unpushed changes of every open workspace with a Claude or Codex chat in a copied project now reach the cloud host, not only of running ones. Env files are not new here: since C4 (§25.5) they go for every workspace with its own checkout that has an open chat, running or not, and that is unchanged.
- **Spend.** The host's machine count and monthly budget apply, and each workspace's own limit (`[sprites] spend_limit_cents`). Only the person's login can set Fly's per-Sprite cap (§21.9), so a workspace made while the Mac is away would have none: the Mac sends the amount ahead with the host's other limits (`deploy --workspaces`, `upgrade`), and the host stops a workspace whose priced usage reaches it, starts it no more that month, and says so in Needs you (`host/pool-cost.ts`). A start already under way when the limit is reached is cancelled, and no lease is renewed (`pool-start.ts`, `mayRenewLease`). It applies to every cloud workspace, not only these. **It is the host's cap, not Fly's:** usage lags about a minute and is read every minute, and a compromised host could ignore it; Fly's cap still goes on when the Mac is back.
- **Limits.** A hand edit in the last minutes before the Mac went may be missing. A message to a chat in the project folder waits. Orchestration chats made on the Mac, the Lead included, are not carried. A chat the cloud holds cannot be stopped from the Mac's queue, only from the cloud chat.
- **Needs** a Mac update (the ask, the copies, `ready`) and `sideboard cloud upgrade` (the host's part, and the limit sent ahead). With an older Mac the host takes no idle workspace and holds no per-workspace limit; a message to a chat already taken over goes to the cloud.
- **Tests:** `lead-asked.test.ts` (real git, relay, host, workspace host and phone session; fake Fly, stand-in agent), `cloud-mac-new-workspace.test.ts` (nothing before the yes, then after it), `mac-mirror-wiring.test.ts`, `host/host-lead-asked.test.ts`, `lead/eligibility.test.ts`, `mac-mirror-files.test.ts`, `mac-mirror-idle.test.ts` (not ready before its chat is up), `cloud-pool.test.ts` (the limit).
- **Not verified:** a real Fly or Sprites machine, a real phone, a real lid close, and how long the first copy of a Mac with many large workspaces takes.

### 25.4 Repo settings in a cloud workspace

**Built (C5, §25.9):** setup, `available_in`, `setup_cloud` and `[network] mac_only`. A workspace machine also reads the permission rules (§26.1). **Run** from the phone and port variables are not built (C6).

The machine reads the settings file in its checkout (`.sideboard/`, else `.conductor/`, as on the Mac), which now includes the Mac's uncommitted edits to it. It does not inherit from a main checkout or read `settings.local.toml`, and `worktree.shared_directories` is ignored.

| Script | When | Rules |
|---|---|---|
| `scripts.setup`, or `scripts.setup_cloud` where the file has one (§25.9) | After the machine is built, before its first turn; again when a lockfile changes | The turn waits. A failure or a 15-minute timeout shows in the log, and the turn runs anyway, as on the Mac. A marker records the run, so a stop and start does not repeat it. **Run setup again** repeats it by hand |
| `scripts.run.*` | When the cloud agent starts one, or **Run** from the phone | Those with no `available_in`, or one that includes `cloud`. The machine stays awake while one runs and bills for it, within the budget |

- **`available_in`.** The parser takes a list (`["cloud"]`). A plain string (`"cloud"`) means the same, on both sides (C5; before it, a string was dropped and the script ran everywhere).
- **What a script sees:** `SIDEBOARD_WORKSPACE_PATH`, `SIDEBOARD_PORT` and `SIDEBOARD_PORT_<n>`, the project's released keys (§2.5), and the files of §25.5. `SIDEBOARD_ROOT_PATH` and `CONDUCTOR_ROOT_PATH` point at a directory holding those files, so `cp "$SIDEBOARD_ROOT_PATH/.env" .env` still works. No Claude or ChatGPT sign-in.
- **Limits that differ from the Mac:** scripts run as `agent` with no `sudo`, with the open web and blocked private addresses of §2.5.
- **`scripts.archive` runs on the Mac**, where archiving happens. Destroying a cloud copy runs no script.
- **Port forwarding to the Mac is dropped:** while the Mac is online it runs the scripts itself. A private preview link for a web dev server in the cloud is open (§25.9). A preview for the phone is not designed.

### 25.5 Env files: all, except two kinds of token

**Decided by the person (2026-12-24): cloud workspaces "should get all". They were told the cloud agent can read any secret in these files.** Recorded, not reopened.

**Decided by the person (2026-12-24): GitHub tokens, and Fly and Sprites tokens for the stack's org, are left out of the env files and the other key material sent to cloud workspaces. Everything else still goes.** The cloud agent reaches GitHub through the host's GitHub App (§24.2), and has no Fly access to the stack (§21.1, T3d). This narrows "all" and replaces the earlier text that let a personal GitHub token reach a workspace.

**How it is left out.**
- **On the Mac, before anything is sealed.** It covers the env files above, the project's Settings → Environment keys, and MCP header values. The host checks again on receipt and refuses what still looks like one.
- **GitHub:** the rule already built for keys (`cloud/github/credentials.ts`, #688): the names `GH_TOKEN`, `GITHUB_TOKEN`, `GH_PAT` and similar, and any value holding a `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_` or `github_pat_` token, wherever it sits (a URL, a `.netrc` line).
- **Fly and Sprites:** values starting `FlyV1`, `fm1_` or `fm2_`, the shapes in `fly-http.ts` and `sprites-http.ts`, and the names `FLY_API_TOKEN` and `FLY_ACCESS_TOKEN` (name list **to verify**). A token cannot say which organization it belongs to, so **every Fly- or Sprites-shaped value is left out, not only the stack's own.** That is wider than the decision's words. **Agreed by the person (2026-12-24) as the design's reading:** a token cannot say which organization it is for, so a Fly token for another organization is left out too.
- **Only the value goes.** The line is dropped from the copy sent and the rest of the file is delivered. The person sees "Left out of the cloud copy: `GH_TOKEN` in `.env`" in the project's cloud settings, and the cloud agent is told which names are missing and why, so it does not hunt for them.
- **A file the cloud changes comes back without them.** The Mac keeps its own token lines when it applies the cloud's version, so a left-out line is never read as deleted.

**What this does not cover.** A token that matches no name or shape (for example a custom-named token with no prefix). A token inside a source file: a snapshot carries untracked files that git does not ignore (§25.1) as they are, and they are not scanned. A token the person types into a chat, or an agent reads from a page. So the GitHub proxy rule stays (§16, S4): on GitHub's hosts any credential but the App's is refused, which also covers a token that got in by another way.

**What "all" is: what the Mac copies into a new workspace** (`resolveFilesToCopy`), in this order: the lines of `.worktreeinclude`; else `files.copy`; else `file_include_globs` matched at the repo root; else every `.env*` at the root. The first two are literal paths, so `apps/web/.env` goes only if listed. Under the mirror they are **the workspace's own copies**, not the main checkout's; this is a change from the earlier decision's text, which the model requires.

**Path.** Mac → sealed push (§6.2) → the cloud host's vault → the workspace machine, before setup. Never inside a git bundle. A new message, so a `stackProtocol` bump.
- Written at the same relative path, owned by `agent`, mode 0600. The taint marker is written first (§7).
- Sent when they change. A file removed on the Mac is removed there.
- **A cloud change to one of them is held for the person** before it reaches the Mac (§25.1).

**Confinement, needed because `.worktreeinclude` is committed content:** regular files whose real path is inside the workspace; never `settings.local.toml`; at most 256 KB each and 1 MB together. A skipped file is named.

**The cloud-only key rule (§2.5) is unchanged for Settings → Environment:** only keys marked and confirmed cloud-only reach a machine. Env files are the exception decided above, minus the tokens left out. A key in a file does not sign in the agent (D4, §22.8), but a script or an agent can use it. The machine is tainted: no checkpoint of it is taken. **Lock** empties the vault; files stay on stopped disks until archive or **Remove cloud**.

**As built (C4, `packages/core/src/cloud/env-files/`).** Where the design above was silent or had to be settled:

- **Path.** The owner Mac's mirror sends `{cmd:'env'}` per mirrored workspace over its sealed session (`mac-mirror-env.ts`), before the chats. The host keeps it in the **mirror store**, sealed under the mirror key (not the vault itself), so Lock and Stop copying delete it and a workspace dropped from the list takes its files with it. A workspace machine gets it in the answer to its launch (`/v1/launch-env`, `envFiles`; `STACK_PROTOCOL` 5) and writes it before the harness starts, every turn. So the taint and the admission checks are the ones keys go through: no marker, ledger entry or metadata, no files.
- **Which machine.** The one with the same project, GitHub repo and branch as the Mac's workspace. A cloud workspace on a branch no Mac workspace has gets none.
- **Who sends none.** A Mac that is not mirroring, a project kept on this Mac or out of the GitHub App's reach, and a project's **main checkout** (only workspaces with their own checkout send). There is no separate consent: a Mac already copying starts sending env files at its next pass after the update, and the card's text says so.
- **What "all" is** (wider than the list above, on the owner's C4 instruction): every `.env`, `.env.*` and `.envrc` at any depth outside `node_modules` and `.context/`, and whatever `resolveFilesToCopy` names in the workspace, that git has not committed. A committed one reaches the cloud with the repo and is not sent; one with **uncommitted changes, or committed and not pushed, is named** as left out, with which it is, so that it is not silently different in the cloud. It is not sent: written over the cloud's committed file, the Mac's local values would sit there as changes an agent could commit.
- **Left out.** GitHub, Fly and Sprites tokens, line by line (`cloud/github/credentials.ts`, as for keys). VPN: `.ovpn`, WireGuard and OpenVPN configs whole; in env files, names with a `VPN`, `OPENVPN`, `OVPN`, `WG`, `WIREGUARD` or `TAILSCALE` part, `TS_AUTHKEY`, and `tskey-` values (§25.9). **Private keys are read broadly:** any PEM or PuTTY private key, also base64-encoded, and `.p12`, `.pfx`, `.jks`, `.keystore`, `.ppk`. So an app's signing key in an env value stays on the Mac too. In a line-per-entry env file (`.env`, `.env.*`, `.envrc`, `*.env`, `.dev.vars`) the line goes. **Any other file with something to leave out stays whole on the Mac and is named**, as does an env-named file written as JSON, YAML, TOML or XML: a cut line would break it. A link is judged by the file it leads to as well as by its own name. Names are found after `export`, `declare -x` and the like, as a second assignment on a line, inside a quoted value, and with lone CR line endings; a quote never closed counts as one line; a base64 key is decoded even behind blank lines. A file with a NUL byte that holds something to leave out stays whole.
- **The host runs the same filter** and stores no file it would change (`accept.ts`). Its audit log counts refusals and names no file.
- **Writing** (`writer.ts`, a `node -e` program run as uid `agent`): mode 0600, through no link, no `..`, never `settings.local.toml`, never over a file the cloud checkout has committed. A file git ignores on the Mac is ignored there too (`.git/info/exclude`). While the Mac has not changed a file, the cloud's edit of it stays; when the Mac has, the Mac's replaces it and the cloud's is saved under `.context/mirror/local/`. A file the Mac removed is removed.
- **Told.** Settings → Cloud → Your chats lists, per workspace, the names sent and each name left out with why. The first turn of a chat after that list changes is told what is missing. Names only.
- **A file a snapshot kept back whole** (a VPN config or private key with uncommitted changes) is brought together with the other side's version by a three-way merge over the version that was sent, so the receiver's uncommitted lines stay (`restoreTokens`). Where both changed the same lines, or the other side deleted the file, the receiver's stays, the other version is saved under `.context/mirror/<peer>/`, and it is listed as a conflict. It goes back as kept, so the sender does not read HEAD's version as an undo. A file deleted over there that had token lines here is treated the same way. The undo copy keeps the files as they were on disk, so undoing the apply takes the other side's lines back out. **Undo** leaves such a file, and an untracked key file, as it is now if the person changed it after the apply: the checkout as the apply left it is kept beside the undo copy, since the check for work done since compares only what is sent.
- **Coming back** (F11). With a return the workspace sends the env files delivered there that changed, and env files made there (`workspace/handback-env-export.ts`, as uid `agent`; committed ones travel with the commits). The Mac keeps those that would change something 0600 in its own app folder and writes nothing: the Needs you card lists them, and Release writes them with the Mac's own left-out lines kept (`returned.ts`), saving the file as it was beside them (`lead/aside/env/`). Keep mine drops them. A file made in the cloud is never offered over one the Mac already has, and a file removed in the cloud stays on the Mac. A Release says when the person's copy changed since the work came back (the copy it replaced is kept aside), names each file it could not write with why, and keeps those held to try again. Env files the cloud workspace could not read are said on the card, and its copy is kept so their changes are not lost. The card is saved with the rest of the return, so it survives a lost answer.
- **As built (C5):** setup calls the same writer before the script, and `SIDEBOARD_ROOT_PATH` holds a copy of the files.
- **Not caught:** a private key with no armor (raw hex or bytes under another name), a VPN secret or token with no recognizable name or shape, and a secret in a committed or ordinary source file.
- **Not verified:** a real two-user Linux workspace (tests spawn the writer directly, not through `sudo`), a real Fly or Sprites stack, and the Settings card in a running app (a component test only).

### 25.6 What the person sees

- **One list.** No This Mac | Cloud toggle, no Where menu item, no Local or Cloud grouping, and no separate Cloud workspaces section in Needs you: a question from a cloud turn is on its chat like any other.
- A chat says where it is running when that is not this Mac: **Running in your cloud**, or the other Mac's name, and after a handback, **files as of 14:05** where it matters.
- `create_workspace` takes no `host`.
- **Keep on this Mac** is in the project's settings. With no host, none of this shows and nothing changes.
- A workspace started from the phone while the Mac was off appears in the list when it returns, and the Mac builds its worktree from the mirror.

**What it costs.** Compute is only the turns run while the Mac is away (§21.14: about $0.08 a working hour). Mirroring itself wakes no workspace machine.
- **Storage on the host.** File bundles are small, holding only what GitHub does not have. Sessions are the bulk: this workspace's Claude folder is 30 MB (8 MB gzipped), and this Mac holds 2.6 GB of Claude sessions and 256 MB of Codex in all. Only open chats are mirrored; 1 to 3 GB is assumed. On a Sprite host, which is always awake, that is about $0.50 to $1.50 a month at §21.14's rates; on a Machine host $0.15 to $0.45, and its 1 GB volume must grow. The proposed 10 GB limit is in §25.1.
- **Not measured:** storage-write charges from continuous uploads (roughly $0.50 a month if each is one write), and the first upload's time.
- **The relay carries it.** The Mac reaches the host through the relay, which Sideboard runs by default. Volume this size was not in §18.7's estimate (a few MB a day). **To decide:** accept it, or give the Mac a direct path to the host.

### 25.7 The phone (decided 2026-12-24; C8, F12, C9, C10, C11 and C12 built, the rest design only)

The person said yes: the phone matches the desktop, and works while the Mac is off.

**Status lines are icons** (2026-12-28, as on the Mac, §25.3). In a cloud chat's sheet, "Saved on this phone", "Workspace stopped. As of …", the note about a turn left on the Mac, what became of the last read, and a first message that was never delivered (with **Send again** and **Dismiss**) are icons above the composer; a tap opens one (`apps/mobile/phone-cloud-icons.tsx`, `phone-cloud-lines.ts`). With no messages to show, what became of the read stays as the screen's text. Questions, permission and plan asks, and a message's own delivery note stay where they were. The phone's live chat with the Mac has no cloud bar, and its list rows still say in words which side leads.

**Before C8, read from `apps/mobile` and the client code, not run:**

| The phone can | Needs the Mac on? |
|---|---|
| Add itself: **Add this phone**, then the next open of the owner Mac signs it | Once |
| Lock, revoke vault keys and assistants | No |
| Answer `mcp-write` asks and assistant consents and requests | No |
| Start a cloud workspace (the **Cloud** chip) | **Yes.** It asks the paired Mac to create it (`createCloudFromPhone`) |

It lists no cloud workspaces or chats, cannot read, send or stop, and the workspace list comes from the Mac, so with the Mac off there is none.

**What the phone needs first.** A paired Mac, once (it reaches the relay with that pairing's token, which works with the Mac off). Enrolment ahead of time, offered at the end of setup (§24.1). The pinned host key, taken only from the Mac's sealed reply.

**Design.**
- **One list, from the mirror**, the same with the Mac on or off, under the Mac's projects. The **Cloud** chip goes.
- **A chat:** the whole transcript, send, Stop, answer. It goes to whichever side leads.
- **New workspace with the Mac off:** made on the cloud side, from the default branch or a typed one, with any harness the cloud runs (§27.3). It reaches the Mac when it returns. Picking a PR, branch or issue still needs the Mac.
- **Needs you:** workspace questions with the rest.

**A workspace made from the phone has no per-machine spend limit until the Mac sets one** (§21.9). The monthly budget and machine count still apply.

| State | What the phone shows and does |
|---|---|
| Mac off | Everything mirrored, with the cloud leading |
| Phone offline, or the cloud host unreachable | Cached rows and pages, marked. A message waits as **Not sent** and goes once |
| Workspace machine stopped | Opening a chat reads the host's copy and wakes nothing; sending does |
| Cloud locked, or this phone removed | Rows and cached pages are deleted, and it says why |

**Not designed here:** a notification with the Mac off (F9).

| Slice | What | Check |
|---|---|---|
| C8 | Ready to work alone: the enrolment offer, the changed-key message, saved rows | Enrolled once, the phone reconnects and lists with the Mac off; an unsealed reply pins nothing; a changed host key is refused; Lock and removal clear the cache |
| C9 | The mirrored list | Same list with the Mac on and off, no duplicates; offline is cached and marked |
| C10 | The chat | Read, send, Stop and answer with the Mac off; opening wakes nothing; an offline message arrives once |
| C11 | Create from the phone | With the Mac off, each shipped harness starts and gets the first message once; on return the Mac builds the worktree and sets the spend limit |
| C12 | Questions in Needs you | Appear and count with the Mac off; an answer reaches the turn; a second device sees who answered |

**As built (C8, "Ready to work alone").** The phone enrols once, then lists its cloud host's workspaces with the Mac off. The logic is in `apps/mobile/phone-cloud-core.ts`, with no React Native in it: storage, the keychain, random bytes and sockets are passed in by `phone-cloud.ts`, so `packages/core/src/cloud/phone-cloud-alone.test.ts` runs it against a real relay and cloud host, with the owner Mac signing over the real sealed channel and then stopped. No new protocol message, and nothing new is sent to the cloud.

- **The offer** is made while a Mac is connected, at the top of Needs you, when the account has an approved cloud host this phone is not on: **Add this phone** asks that Mac at once; **Not now** is remembered for that host. While it waits for a Mac, **Cancel** stops it, and a later answer is not taken. **Choose a desktop** keeps its own Add this phone. On the Mac, Settings → Cloud gets a **Your phone** card once the host is approved. That is where setup ends today; §24.1's guided setup is not built, and ends with the same offer when it is.
- **The pin** is still taken only from the Mac's sealed reply to this phone's own request. A reply that is not sealed pins nothing.
- **A changed host key** is refused before the phone authenticates to it, and said on both screens with **Add this phone again**. The pin and the saved list stay. The notice goes when the pinned host answers again. Only a new sealed reply from a Mac replaces the pin, and a reply with another key or another host drops everything learned from the old one.
- **The saved list** is the host's workspace rows (title, state, whether it waits on you), shown on Choose a desktop with the cloud host, refreshed every 15 s while a screen shows the cloud. Not connected, it says from when and marks each row **saved**. With the host offline it is shown at once, with no handshake to wait out. It holds only workspaces the host runs: **the Mac's mirrored workspaces and chats arrive with F12.**
- **It is deleted** on Lock from this phone (whatever the answer; it says "locked" only if the relay or the host confirmed), when the relay no longer lists the host, when the host or the relay says the phone was removed or the cloud locked, and when the last paired Mac is forgotten. Kept: the key, the pin, the revocation log and the audit copy (evidence, §2.7).
- **Whose word is final.** The host's: its sealed `refused`, or its signed lock statement, which it sends to every open session, so a phone with the app open hears of a Lock made from the Mac. The relay writes `cloud_closed` and the host list unsealed, so its "removed", "locked" or "gone" deletes the list and nothing else: the notice says "The relay says…", the phone keeps its key and pin and keeps trying, and the list comes back when the pinned host opens a session. **Lock my cloud** stays while the relay still lists the host; a host it no longer lists gets no row and no button, since there is nothing there to lock. With the app closed during a Lock, the relay has forgotten the host by the next look and the host's word cannot arrive, so the "gone" notice adds that this is expected after a Lock from the Mac. A Lock that only the relay confirmed is treated the same way, so a relay that lied about disconnecting cannot stop a later delivery. Once the host itself has spoken, nothing reconnects, and adding the phone again makes a new key (a removed key never counts again).
- **Which pairing can say it is gone.** The relay answers for one account per request and a phone's Macs may be on two, so the phone records which pairing lists its host (a hash of the session token) and takes that one's "not listed". The others are asked while it is not known, or when the relay refuses it (the pairing was forgotten there); then one has to answer and none may time out. A timeout is never read as "not listed".
- **A lost key.** If the storage comes back without its keychain key (an Android restore), the phone no longer counts as added and is offered again. Added to the same host, it keeps the pin and the revocation log.
- **Where it sits.** The signing key is in the keychain. The rest is in AsyncStorage, not encrypted by Sideboard, as the Mac pairings are. That includes the saved rows, with **question headers, options and answers**, and open cards with what a tool call would send. On iOS, AsyncStorage is kept out of iCloud backup. Android backed it up by default, so the app now sets `android.allowBackup: false` (all of the app's storage, pairings included: a restored phone pairs again, as on iOS). Some Android 12+ phones still copy app storage in a direct device-to-device transfer, which `allowBackup` does not stop; the key does not come with it, so that phone is offered again.
- **Revoking a phone's Mac pairing from the Mac is not removal from the cloud.** With no other pairing, the relay then answers nothing for that phone, which reads as unreachable, and the saved list stays. With another pairing whose account does not list the host, it reads as "gone" (unproven). Remove the phone under Settings → Remote → Cloud, or forget the Mac on the phone.
- **Not verified:** a real phone (AsyncStorage, the keychain, the screens, backgrounding, losing the network, an Android restore or transfer) and a real Fly host. The phone's whole saved state is one AsyncStorage value, and Android refuses to read one past about 2 MB. The audit copy is now bounded (a repeated row replaces the last; 200 rows at most); F12's rows and pages must not go in that value.

**As built (F12, the mirror store and the one list).** With a host, the owner Mac copies its open chats to it, and the phone lists and reads them with the Mac off. Code: `cloud/mirror-wire.ts` (what is said), `cloud/mac-mirror*.ts` (the Mac), `cloud/host/host-mirror*.ts` (the host), `cloud/client/mirror-client.ts` (both readers), `apps/mobile/phone-cloud-mirror*.ts(x)` (the phone). `cloud-mirror.test.ts`, `phone-cloud-mirror.test.ts` and `mac-mirror-wiring.test.ts` run it against a real relay and cloud host.

- **Nothing until the person says so.** Settings → Cloud → **Your chats in your cloud** says what goes up (T14) and has **Start copying**. The yes is kept with the host it was given for (`~/.sideboard/cloud/mirror.json`), so a redeployed or different host asks again. With no approved host nothing is sent. **Stop and delete the copy** sends an empty list. Keep, Stop and another host are checked before every frame the Mac sends (each chunk, and before repo names go up to be checked): a change ends the pass there, and one with the new choices follows.
- **The yes may come through the Lead** (decided 2026-12-27 by the owner: an agent should be able to turn copying on for the person). The Start copying button and the Needs you ask stay, and approving a host starts nothing. `set_setting` with `cloud.copyChats` asks on the same confirmation card as every setting ([safety.md](safety.md)), so only the person's answer starts or stops copying. Turned on that way, **Needs you** and a notification then show what goes and how to stop it, until the person has seen it. Keep on this Mac applies as for the button. The cloud setup guide tells the Lead to offer it once the host is approved.
- **What is copied:** open chats of projects the host's GitHub App is installed on, unless the project is **Keep on this Mac** (in that same card, not yet in a project settings screen). Of a kept project nothing is sent, not its name (T15). Not copied: the Lead and other global chats, archived chats, and projects the App does not reach. A repo once confirmed stays confirmed while GitHub cannot be reached, so an outage deletes nothing; "not installed" removes it. The card lists the projects copied; before the yes, when the host has been asked nothing, every project that could be (not kept, with a GitHub remote).
- **Per project**, every copied one, with or without chats: its name, its GitHub repo, and the git name and email you commit with there (§25.3), which the notice says. A host already approved for copying starts getting the name and email with the Mac update, without being asked again.
- **Per chat:** a list entry (workspace title, branch, project name, chat title, agent, status, whether it waits on you), the chat record (`exportChatRecord`: paths of this Mac as placeholders), and for Claude and Codex the session files. The record is sent as the messages from the first one that differs; a session file as appends from what the host holds. GitHub, Fly and Sprites tokens quoted anywhere in them are starred out before sending, with the same length, so offsets hold. **Other secrets a chat or command printed are copied** (T14).
- **On the host** it is under `/data/mirror/`, outside the journal (which is not encrypted): each file AES-256-GCM under its own key, `mirror.key`, sealed with the vault key, and bound to its file name. Chat ids, session paths and names appear only as hashes. A session is taken by the same rules as `acceptChunk` (`sessionAcceptOptions`: paths, record types, only appends); a refused record is logged through `refusalAudit`, and a file rewritten on the Mac is left as the host has it. Only the owner Mac writes; any enrolled device reads; assistants and workspace agents have no way to it. **Lock** deletes the copy and its key. A chat that leaves the Mac's list (archived, deleted, kept, or no longer reachable) is deleted at the next list, before the new list is stored: a full mirror, or a list over the limits, still deletes.
- **The list** says each workspace's project, who leads it (`leader`, from F11's lease), and whether the Mac is online: an open session heard from in the last 30 s. A chat is read a page at a time (at most 180 KB), and reading wakes nothing.
- **On the phone** each mirrored chat opens a read-only transcript (C9 put them in the one list). The list and the newest page of the last 12 chats opened are stored as their own AsyncStorage values, not in the one client value, and are deleted wherever the saved list is (`phoneMirrorCache`). Not connected, rows say **saved**.
- **Limits chosen here:** 512 MB for the whole copy and 128 MB for one chat's sessions on the host, 2,000 chats, 20,000 messages a chat; the Mac sends about 8 MB a pass and keeps under 6 MB of frames in 10 s, half the relay's limit.

**Not in F12:**

- **One list with cloud workspaces** (C9, below).
- **Sending, Stop and answering** (C10), and so T15a's signed queue. **Choosing the leader** (F11). The **file mirror** is not sent, and its apply is wired into nothing on the Mac.
- **For F11:** where a token was starred, the host's session file differs from the Mac's in those bytes, so a handback must compare the two with the Mac's copy masked, and never install the stars over it.
- **A host deployed before F12** refuses the new messages: upgrade it (`sideboard cloud upgrade`). The Mac shows the refusal under the card.

**Not verified:** a real Fly host (its 1 GB volume, its 256 MB of memory with a very long chat), the real relay over a slow link and how long a first upload takes, the GitHub App check against GitHub (tests give the answer), a real phone (the screens, AsyncStorage limits), the desktop card in a running app, and a real signed-in Claude or Codex session (the files in the tests are written by the test).

**As built (C9, the mirrored list).** On a phone that is on a cloud host there is one list, the Mac's agents screen, with the Mac on or off. It merges the connected Mac's live projects, the host's copy of the Mac's chats, and the host's own workspaces. The merge is `apps/mobile/phone-one-list.ts` (no React Native, so `packages/core/src/cloud/phone-one-list.test.ts` runs it against `listPhoneSidebar`, a real relay and a cloud host); `phone-one-list-hook.tsx` wires it into the app. With no cloud host nothing changes.

- **Same rows either way.** The Mac's live sidebar and its copy are keyed, named and ordered by the same code (`cloud/list-ids.ts`, `groupHomeBoardWorktrees`, `workspaceRowLabel`). A removed project is in neither. A row id includes the Mac's device id, so two Macs with the same user name and clone path keep separate rows under one project, each labeled with its Mac's name. The name, as the Mac pairs, goes to the host with its list.
- **Only what the Mac sealed.** The Mac seals every message it sends. The phone's channel (`PhoneChannel`) drops an `assistant` or `ask_user` that did not come out of the E2E session, so what the relay writes in the Mac's name does nothing: it can add no rows, open no chat, ask no question and name no `cloudHost`. Still in the clear, and the relay's word: `hosts`, `paired`, `host_offline`, `error`, `pong` and the handshake.
- **Live wins.** While the phone is connected to the Mac the copy came from, none of the copy is shown. That Mac is known by `cloudHost` on its sidebar (the host it approved), or, for a Mac before C9, by a chat that is in both. Connected to another Mac, both show. When the phone loses its link to the relay, the live rows stay and say **not connected, as of**. A chat is listed once, on the Mac's row; a cloud workspace is listed only for chats no row stands for (§25.10).
- **Off.** Each row says which side leads and how old it is: the Mac's name **· as of**, **· offline, as of**, or **· saved, as of** (the host not reached); cloud rows say **Your cloud** and their state. A mirrored chat says what it **was** doing, and opens read only. Nothing on a copied row archives, answers or adds. Orchestration, Ready for review, Needs you from the Mac and Archived chats are the Mac's and show only while it is on.
- **No ghosts.** A Mac that archives a chat and goes off before it has mirrored again leaves the chat in the host's copy. So the phone remembers each chat the source Mac's live list stopped naming, at the host's time (`mirror-list-page` now carries `now`), and hides it in every copy made before then. A later copy that names it (brought back on the Mac) shows it. A cloud workspace goes when the host says it is archived. The Mac also watches its chat files and sends its list as soon as a chat on it is archived or deleted, ahead of anything still uploading, so the window for a ghost is short. A time out of range from the host is read as zero.
- **Projects.** A cloud workspace goes under the project with its GitHub `owner/repo`, which the Mac's list and copy now name and the host's rows now carry, never under one that only shares the name; with no such project it gets its own (`owner/repo` as its name when the short name is taken). An upgraded host says the repo of every workspace it has, so a phone that had caught up hears it. A **Keep on this Mac** project's workspaces and chats are on the list only while the Mac is on: nothing of it goes to the host, and the phone saves its name (below) and nothing else, chat ids included.
- **Getting there with the Mac off.** Choosing a Mac that turns out to be offline (or tapping its notification, at launch too) opens the list instead of staying on Choose a desktop, and keeps trying the Mac. A `host_offline` for a Mac the person did not just choose leaves them on Choose a desktop (`phoneHostOffline`). Tapping the row of the Mac that deployed the host opens it too (below). Cloud workspaces are no longer listed on Choose a desktop.
- **Upgrade the host** (`sideboard cloud upgrade`) for it: an older one sends no time and drops the repo, so cloud workspaces sit under **Cloud**.

**Not in C9:**

- **Done (F11):** a mirrored row the cloud leads is named `Your cloud`, not the Mac.
- Reading a cloud workspace's chats, sending, Stop and answering (C10); the **Cloud** chip stayed until C11 took it out.
- A project with no open chat, or one the cloud cannot reach, was listed only while the Mac was on (C11 lists both now). Badges, tags and pull request state are not copied, so an offline row has none, and a tag filter hides it.
- A chat archived while the Mac was out of the phone's sight and off before it mirrored again stays listed, as of the old time, until the Mac returns. So does one archived from a Mac older than C9 once no chat of that Mac is in both lists.

**Not verified:** a real phone (the screens, choosing an offline Mac, the transcript modal over the list), a real Fly host, and two real Macs.

**As built (C10, the chat).** A chat opened from the phone's list, with the Mac off, can be read and written to. A Mac chat's message waits on the host for the Mac; a cloud chat's goes to its workspace. Code: `cloud/queued-wire.ts` (the signed message), `cloud/mac-queue.ts` (the Mac's check), `cloud/host/host-queue.ts` and `host-chats.ts` (the host), `cloud/client/queue-client.ts` (both devices), `apps/mobile/phone-cloud-chat.ts` and `phone-cloud-actions.ts` (the phone, no React Native), `phone-cloud-mirror-view.tsx` (the screen). `mac-queue.test.ts`, `cloud-chat.test.ts` and `phone-cloud-chat.test.ts` run it against a real relay, cloud host and workspace host.

- **A message for the Mac** is signed by the phone's key over its id, the host, the device, the chat, the text, when it was written and, for an answer, the question. It goes as a `mac-message` operation, so it is saved on the phone before it is sent and a retry gets the same receipt. The host holds it (with the mirror: encrypted, outside the journal, deleted by Lock; 100 open at most). While it waits for the Mac the host does not judge the signature; one the cloud runs instead, it does (§25.3, "a message to an idle chat"). One the Mac has not taken in 7 days becomes `dropped`, not deleted; a finished one is kept 30 days, and a read that finds expired ones deletes them from the file. A `dropped` one the Mac settles afterwards takes the Mac's word (it may have run it and not managed to say so), and the phone shows that.
- **The Mac checks it** (T15a) on each mirror pass: signed by the device it names, made for this host, the device still on the Mac's own copy of the revocation log (synced first), the chat open, its project not **Keep on this Mac** by now, and, for an answer, that asking of that question still waiting (the answer names the asking message, the tool call and the words, so the same question asked again is another one). It goes to the chat as the person's own follow-up, behind a running turn. Ids are remembered in `~/.sideboard/cloud/queued.json` for longer than the host can list one (38 days), so it runs once through a restart or a host that offers it again, and one that ran is never called unsent.
- **It asks first** for a message older than 24 hours, and for one the Mac may already have sent (it stopped between taking it and hearing that the chat kept it): **Needs you** shows **Send** and **Discard**. What once needed a yes never runs without one, a Send that fails included. A message dated more than a day ahead is refused. One dropped after 7 days is shown there too, to be read and dismissed.
- **The phone says** what became of it: waiting for your Mac, your Mac will ask, delivered, or not sent and why. It keeps its own copy of each send (with the saved list, deleted with it) until the chat shows it or the person taps **Dismiss**, so this stays on screen with the cloud out of reach, and the list row says **Message not sent**. One the host no longer knows of is saved as delivered once the chat shows it. With the cloud out of reach it shows **Not sent** at once and goes at the next connection, while the app is open.
- **Replay does not queue behind one workspace.** An operation a workspace cannot take (stopped, will not wake) holds back only that workspace's later ones; the rest go. **Stop is never saved**: with the machine out of reach it is dropped and the phone says nothing is running.
- **A cloud chat** is read a page at a time (`workspace-page`). A running machine is asked. A stopped one is **not woken**: the host answers the newest page it last saw, taken when each turn ends and at each read, and the screen says from when. Sending wakes the machine; answering is the operation S2 already has, bound to the ask's own id, and Stop is sent once and never saved.
- **In the list** a cloud workspace now has its chats, and each opens. A mirrored chat is no longer read only.
- **Upgrade the host** (`sideboard cloud upgrade`) for it: an older one refuses the new messages, and the phone's send stays unconfirmed.

**Limits of C10:**

- **A Mac chat cannot be stopped from here.** Only the person's words and cloud notes are queued for the Mac (§25.3), and a Stop that arrived hours later would end something else. With the Mac on, its chat opens live as before, with Stop.
- **Older messages of a cloud chat** need its machine running: only the newest page is kept. A chat no turn of which has ended since the host was upgraded has no copy until then. The phone keeps no saved copy of cloud pages.
- **A Mac question** is offered only when it is in the mirrored messages; one the Mac holds only as a sidebar stamp is answered at the Mac.
- **Done (F11):** the phone sends to whichever side leads. A chat the cloud took over is the cloud workspace's chat, and one already on screen follows the lead (`phoneLeadRef`). A message queued for the Mac that the Mac has not read goes to the cloud workspace (since 2026-12-28), one written in the moments after the takeover included; one the Mac read stays the Mac's. Only to the cloud workspace that leads: the Mac's row names it (`target`, next to `leader`), and a chat that workspace does not list yet waits for the Mac. A takeover marks any other copy of the same Mac workspace `returned`, so the host refuses sends to it; a copy kept to finish something is its own place on the phone. **A Lead's cloud workspace** carries that Lead (`lead` on its row, taken only as the device that asked names it), and a chat there nobody adopted wakes it.

**Not verified:** a real phone (the chat screen, the keyboard over it, backgrounding with a message unsent), the desktop Needs you card in a running app, a real turn started by a queued message on a real Mac, and a real Fly host.

**As built (C12, questions in Needs you, 2026-12-26).**

- **What shows.** Every open question, permission prompt and plan from every cloud workspace's row is a card at the top of the phone's Needs you, with the chat's name (tap it to open the chat) and the repo (`cloud/client/turn-asks.ts`, `apps/mobile/phone-cloud-turn-asks-view.tsx`). It reads the saved rows from the cloud host, so it does not need the Mac. Archived chats and workspaces are left out. The Mac's own chats' questions are not: they are the Mac's, and show while it is on.
- **Counted.** Open cards count toward Needs you, so it never reads "Nothing needs you" while one waits.
- **Answering** is the chat screen's: signed with this phone's key, and sent to the workspace, which it wakes if stopped. A question with nothing to tap, or a change to a plan, is typed in the chat. While an answer is saved and not yet taken, the card says **Not sent yet**, its buttons are off (in Needs you and in the open chat, whose composer also holds a typed answer), and the open app sends it again on its own.
- **A second device sees who answered.** For 10 minutes a card another device answered stays, not counted, with nothing to tap: "Answered on your Mac at 10:42: Banana". The device that answered shows nothing. A phone added after this one connected reads "on another device" until this one reconnects.
- **Freshness** is the asks feed's: it catches up every 5 s while the app is in the foreground, and fetches any row marked out of date. No push notification is sent for a turn's question.

**Not verified:** a real phone (the cards, their length with a long plan, tapping through to the chat) and a real Fly or Sprites host.

**As built (C11, creating from the phone; one kind of workspace, 2026-12-27).** The phone has no separate cloud choice. **New workspace** (**+** on a project) and the **+** of Orchestration are the same with the Mac on or off. With the Mac on they ask the Mac, as before. With it off, a project that syncs takes a workspace from its default branch or a typed one, with Claude or Codex and a first message, and Orchestration takes a new orchestration chat (§26.6). The **Cloud** chip and **New chat in your cloud** are gone. Code: `apps/mobile/phone-create-away.ts` (which side, and what the cloud cannot take), `phone-cloud-new.ts` (no React Native, both), `phone-create-hooks.ts`, `phone-create-away-view.tsx` and `phone-starting-rows.tsx`, `host/pool-create.ts` (`withProject`), `cloud-led-mac.ts` and `cli/sprites-mac.ts` (`limitSeenWorkspaces`). `phone-cloud-new.test.ts` runs the phone's modules against a real relay, cloud host and pool, with real workspace hosts on a fake Fly and the Mac closed.

- **The projects offered** come from the Mac. With its mirror list it now sends every project it has that the cloud reaches and that is not **Keep on this Mac**, with or without an open chat: an opaque id (a hash of the folder), name and repo. **The folder does not go**, as for the rest of the mirror. The host keeps them sealed with the mirror and lists them to the phone. **This is more than the mirror sent before**: those projects' names and repos now reach the cloud host even with no chat open.
- **Projects that are not copied** (decided by the person 2026-12-28): with the Mac off, the phone lists them as **Needs your Mac**, with no **+**. They come from the project list the phone last got from the Mac itself, which it saves (`sawProjects`): each one not in `readMirrorList(client).projects` needs the Mac. **Nothing more goes to the cloud** for this (T15). Of a **Keep on this Mac** project only the name is saved: no id, no chat of it. The host may still list it if the Mac went off before mirroring again, so the phone drops those names (projects and their chats) from every list it reads; a second project of the same name that syncs stays. Lock and removal delete the list with the rest. **A project added since the phone last heard from the Mac does not show.**
- **Who makes it** is read at each draw and again at Start, so a sheet left open follows the Mac. The phone on the Mac: the Mac. Not on it, and the host says the Mac is on (`macOnline`): nothing is offered, and each project says to connect to the Mac. Otherwise the cloud host, for a project that syncs. Dictation in an open sheet stops when the sheet turns to the cloud.
- **The create goes only while the Mac is off**, decided at the send and not at Start. A phone that cannot reach the host saves the request. The create goes out only with a session open and a mirror list just read that says `macOnline: false`; if it says on, the row fails with that reason (**Did not start: your Mac is on…**) and nothing is made, later either. The create is the drive's alone to send (`byCaller` in the outbox): a reconnect's replay never sends it, nor one an earlier build saved. One already sent and not confirmed is not sent again with the Mac on: the host is asked (`op-status`) and, with no receipt, the row reads **Not confirmed** and says to look in the list, since the host may still make it.
- **Cancel** is on every row still waiting. One never sent is gone, with its operations; one already sent says the cloud may have it, until dismissed or the chat is listed, which deletes it. A request longer than the row's line has **Show all**, to read and copy before **Cancel** or **Dismiss** deletes it.
- **What only the Mac can take** is said on the sheet, never dropped: PRs, branch and issue lists (a branch is typed), Cowboy (a new workspace instead, and the sheet says so), attachments and linked issues, Plan mode, dictation, and model and effort choices. **Add agent** on a workspace needs the Mac.
- **No row or sheet is left waiting on the Mac.** The **+** that spins while the Mac makes something stops with its answer, when the link to it drops, or after two minutes, and says to look in the list before starting it again.
- **The create** is the phone's own operation and names the project by that id; the host takes the repo from what the Mac sent, never from the phone. A project it does not have is refused. So a kept project cannot be started from the phone, though a phone that already cached it can still offer it until it next reads the list.
- **Keys, connectors, MCP servers and the MCP write policy are matched by folder.** The host already holds a folder for each project that has one of those (the Mac pushed it with it) and finds it by hashing (`host/project-ids.ts`). A project with none keeps the id as its project; the folder is filled in at the workspace's next request once the host is given something for it. Until then it has no project name in Settings → Cloud → Assistants, and assistants do not see it.
- **The message goes with the create** (`host/first-message.ts`). The host keeps it, sealed with the mirror, and sends it when the workspace takes it, so closing the app before the create returns does not leave it unsent. The phone sends it too. Both are one operation (same id, same payload, same device), so the workspace takes it once. The kept copy goes once the workspace takes the message, when its chat or workspace is archived, and at Lock; a removed device's is not sent.
- **One never taken is told, not dropped.** After 7 days and an hour (when the workspace's receipt would be gone, so it could run twice) the host stops sending it and keeps it as a notice on the workspace's row (`unsent`), checked on the host's one-minute timer. It shows in the phone's Needs you and in its chat, which is listed though the workspace never had it, with **Send again** and **Dismiss**; on the Mac, the chat is made with the message marked not sent (Retry, Discard) and reads as failed. **Dismiss** or **Discard** clears it on every device (`unsent-dismiss`, from any enrolled device). A message the workspace takes for that chat, from any device, clears it too. The phone removes its own queued copy, so nothing replays it. The notice comes from the host's own record, so journal retention does not lose it. Its words stay sealed there (§26.1): they are kept after the 7 days, as **Send again** sends them, until the notice goes.
- **Once.** The chat id and both operation ids are made and saved on the phone before anything is sent. Each later pass (and a reopened app) asks under the same ids, so the host makes one machine and the workspace takes one message. It is listed in its project, or under Orchestration, as **Starting in your cloud** until the workspace lists the chat, and says why if it was refused, until dismissed. Lock and removal delete it with the saved list.
- **Why it has not started is on the row** (2026-12-27; `phone-cloud-why.ts`, `phone-cloud-starting.test.ts`). Nothing that stops the create going out is swallowed: the row reads **Not started yet:** and the relay not answering or refusing the pairing, the host not listed or offline, the step of a reconnect that failed, an audit break (nothing sends past one, and the phone has no **Continue anyway**: a host history that no longer matches the phone's copy says removing and re-adding the phone starts over and loses what was not sent; a damaged host log says removing would not help, since every new device is told the same), or the host's own reason when it cannot yet tell whether the workspace was made (it keeps no receipt, so the phone asks again; the reason now carries what the provider said). After three minutes with none of these it says the host has not answered. The list's pairing for the host's own Mac is tried first: the relay reads the account from the first session token it knows, so a second Mac signed in to another account no longer hides the host.
- **When the Mac is back** C2's adoption gives it a worktree and a chat, and one started while the Mac was offline is then taken back to run there (§25.3, work created in the cloud while the Mac was away). Before that it sets the stack's spend limit on the workspace Sprites (§21.9). A workspace counts as covered only when its own Sprite (the row's `machineId`) was among those limited. Otherwise the workspace's chat says **This workspace's spend limit is not set yet**, with the reason, and it is tried again after ten minutes. On Fly machines there is nothing to set.
- **Upgrade the host** (`sideboard cloud upgrade`) for it: an older one lists no projects at all, so every project reads **Needs your Mac** and the list says to update the cloud host. That is read from the list itself, not a new feature flag: the flags are signed in the handshake, so adding one would cut off older clients.

**Limits of C11:**

- With the Mac off: no PR, issue or attachment, and no list of branches.
- A project the Mac has not mirrored since this update is not offered. So is every project if mirroring was never started.
- A new branch has no env files until the Mac returns: they are copied per mirrored workspace (§25.5).
- With the app closed, nothing is sent. A request still waiting goes at a later open if the Mac is off then, unless it is 7 days old: then it says it did not start.
- A device removed before its first message was taken still has it dropped with no notice.
- A workspace has one first message, so one notice.
- No push notification is sent for the notice.

**Not verified:** a real phone (the sheet and the rows), a real Fly or Sprites host, a real model's first turn, and a real clone of the default branch.

**As built (the host under its Mac, 2026-12-27).** The cloud host stands in for the Mac that deployed it, so Choose a desktop gives it no row of its own: it is part of that Mac's row. Code: `apps/mobile/phone-cloud-mac.ts` and `phone-cloud-owners.ts` (no React Native; `phone-cloud-mac.test.ts`), `phone-cloud-section.tsx` (the row's parts). No protocol change.

- **The row's status** replaces Online / Offline once there is a host: **Online · cloud ready**; with the Mac off, **Offline · cloud online**, or **Asleep · running in your cloud** while a cloud workspace runs or waits; and **cloud not reachable**, **cloud locked**, **removed from your cloud**, **cloud key changed**, **cloud waiting for approval** or **this phone not added** after Online / Offline. The dot is green with the Mac off only when this phone is connected to the host.
- **Tapping the row** of a Mac that is not online opens the one list at once when this phone is on its host, and dials the Mac behind it.
- **The Cloud part** of the row says any notice, offers **Add this phone**, and folds away what the cloud holds (Revoke) and **Lock my cloud**. All of it works with the Mac off. A sign-in shows as **Claude sign-in** or **ChatGPT sign-in**, not the variable it travels in. A phone waiting to be added says **Open <Mac> on this phone to finish adding it**, and tapping it chooses that Mac.
- **Which Mac deployed it.** The host's owner binding names the Mac's cloud signing key, and the relay's host list names no Mac, so neither can be matched to a pairing. The phone takes it from what it already hears sealed: the `cloudHost` on a Mac's sidebar (sent only by the Mac whose approval the host holds), saved apart from the saved list; until then, the Mac name in the host's copy of the chats, when exactly one pairing has it. A name match is shown and never saved: the deploying Mac may not be paired here and have a namesake that is, so the host can show under that namesake until the deploying Mac is paired. After a Lock, a host known only by name stands alone. When neither gives a paired Mac, the host stands alone and says which Mac deployed it, or that this phone cannot tell. A phone never added that has not reached that Mac since this change is in that last case until it does.

**As built (one kind of workspace on the desktop, 2026-12-27).** New workspace and New orchestration on the desktop create on the Mac and nowhere else. What the cloud then carries, checked from the Mac's own create against a fake Fly (`cloud/cloud-mac-new-workspace.test.ts`):

- **Needs:** an approved host with copying on, the project not **Keep on this Mac**, and a GitHub repository the host's App reaches.
- **Listed at once.** An idle new workspace and its chat are on the host's list after one mirror pass. Its files follow only with the person's yes to idle workspaces (§25.3).
- **A turn running when the Mac drops is continued** (F11): a new cloud workspace on the same branch, pushed or not, with the files, the chat and the session. Claude and Codex only.
- **An idle one is started by a message** from the phone once the Mac is away (since 2026-12-28, §25.3). A wake does not start one.
- **Orchestration chats, the Lead included, are not carried at all today:** the mirror leaves out chats with no project folder (§26.6 is not built).

The phone matches since the same day (C11, above).

### 25.8 More than one Mac

The person wrote "macbooks". Any number of the person's Macs mirror through the one cloud host. Design only; nothing here is built.

**Joining.** Each Mac is its own client with its own key. The first one deployed the stack. Another is added from a Mac already in: it shows a code, and the person approves it there, as phones are added. The approval says what a Mac can do that a phone cannot: run agents and hold the work. Removing a Mac, or Lock, ends its access, and it deletes its mirror stores when it next connects.

**The same work on each.** A project is matched by its GitHub repository, whatever folder it is in. Each Mac builds its own worktree from the mirror the first time the person opens the workspace there. A project with no GitHub repo stays on its own Mac.

**Which leads.** Per workspace (§25.3), and it **follows the person**:
- Sending a message, pressing Run or **Work here** on a Mac takes the lead there, at once if the workspace is idle.
- If a turn is running on another Mac or in the cloud, the message queues there. **Move here now** stops it and moves. If the other Mac is offline, the new one waits out the same 5 minutes the cloud does, or **Take it now anyway**, with the warning that both may then work.
- **Decided by the person (2026-12-24): a second Mac takes over only when they actually use it, never on its own.** Automatic takeover goes only to the cloud. Opening or reading a workspace on another Mac does not move it; neither does a schedule, a wake or a follow-up. What is queued for a named Mac is run by that one only.

**What mirrors, and how.** Everything goes through the host; Macs do not talk to each other.

| | To a Mac that is not leading |
|---|---|
| Chat list, records, messages, questions | Always |
| Files and agent session | When the workspace is opened or taken there, and kept current while it is open |
| Env files | Each Mac keeps its own. A difference is never overwritten; the Mac taking the lead asks which to use |

- **One current snapshot per workspace on the host.** A sender names the snapshot it built on. One built on an old base does not replace the current one: it is kept beside it, as "from MacBook Air, offline", and the leader merges it (§25.1). Where the same lines changed, the receiving Mac's stay in its tree and the other's are saved under `.context/mirror/`. If both committed, the incoming commits go to `<branch>-<machine>`.
- Edits the person makes on a Mac that is not leading are kept, and merged the same way when it takes the lead.
- Session files resume across the CLI versions tested (§25.2). Harness sign-ins are each Mac's own; the cloud's are the host's.

**Mac-only tools are those of the Mac that leads:** computer use, Chrome, the iOS simulator, macOS builds, local MCP servers, `localhost`, files outside the checkout. Each Mac reports which it has. A task that needs one the leader lacks names the Mac that has it, with **Run on MacBook Pro**, which waits until that Mac is online. The cloud has none of them.

**Once only.** Schedules and wakes are mirrored; the host grants each firing to one leader, and a Mac that is offline does not fire for a mirrored chat. There is one mirrored Lead, led like any chat by where the person writes from. When a second Mac joins, its old Lead chats stay as ordinary chats. A workspace that goes away is removed from every Mac (§25.1, R2).

### 25.9 The Mac leads, and work behind a company network (decided by the person 2026-12-25)

**Status: the script sides and the `mac_only` list are built (C5, below); the rest is design only.** A line marked **proposed** is this design's reading and is not decided.

**Mac leads is the only behavior for now, with no setting in the UI.** The Mac runs agents while it is awake, and the cloud continues while the lid is closed (F11). Workspaces are mirrored by default.

- **Why.** The person's most important flow is an agent making something, a video game for example, then installing and running it through `.sideboard/settings.toml` to test it. That needs the Mac's screen, GPU and macOS. And most of the time agents run on the Mac, where development inside a company VPN has its access: internal package registries, internal APIs, databases and staging, and services behind SSO.
- **Keep on this Mac stays** as F12 built it. **Code that may not leave the device under company policy uses it.** It stops the cloud copy only: the agent still sends what it reads to its model's vendor, and a paired phone can still read the chat while the Mac is on.

**What only the Mac's network reaches.** A project can list it, such as hosts and registries, in `.sideboard/settings.toml`.
- When a turn runs in the cloud, the agent is told what it can't reach. It works on what it can and defers the rest to the Mac, as a note (§25.3), instead of failing or retrying.
- **As built (C5):** it is also told not to work around this, for example by fetching an internal package's name from a public registry.
- The list only informs. It opens no route and grants nothing, and private addresses stay blocked (§2.5).
- **Format (settled in C5).** A list of strings:

```toml
[network]
mac_only = ["npm.corp.example", "*.internal.corp.example", "db.staging.internal", "10.20.0.0/16"]
```

  An entry is a host name, `*.` before one for everything under it, or an IPv4 range. A URL or `host:port` is cut to its host name, so no path or sign-in written there goes further. Anything else is skipped, and at most 100 are read. In a cloud workspace the list is read from `.sideboard/settings.toml` (else `.conductor/`); the Mac does not act on it.

**The Mac's VPN stays on the Mac.** A cloud that inherits a task needing the VPN is **not handed VPN credentials**. The Mac's VPN config and tokens are **never sent**, and the cloud has no tunnel or proxy through the Mac.
- Sideboard reads no VPN client's settings or keychain items, and nothing outside the checkout is mirrored (§25.1). SSO sessions in a browser or a CLI's own files are outside it too.
- **Built (C4):** a VPN config or credential (an `.ovpn` file, a WireGuard private key) in an env file, a file the copy rule names, or anywhere else in the checkout is left out and named (§25.5). A snapshot leaves out an uncommitted file that is one, and sends HEAD's version of a committed one with uncommitted changes; the same goes for a private-key file. It looks only at files with a config or key name (`.ovpn`, `.conf`, `.cfg`, `.ini`, `.txt`, `.key`, `.pem`, `.p12`, `.pfx`, `.jks`, `.keystore`, `.ppk`, or no extension) up to 256 KB, so a key pasted into a source file or a document still goes. A config that is **committed**, pushed or not, reaches the cloud with the repository.
- **Not covered:** a VPN secret with no recognizable shape that the person put in the checkout, an env file or a chat.

**A company network for the cloud host** (Tailscale or WireGuard) is **out of scope**. Company policy often does not allow it, so it would be the person's choice.

**GitHub organizations with SAML single sign-on** (GitHub's docs read 2026-12-25). The cloud host reaches a repo through the person's own GitHub App, with installation tokens only (§16, "S4, the GitHub half"). So SSO by itself is not a blocker: GitHub says ["Access tokens created by apps are automatically authorized for SAML SSO"](https://docs.github.com/en/rest/authentication/authenticating-to-the-rest-api#authenticating-with-a-token-generated-by-an-app). That sentence does not name installation tokens, and no SSO organization was tried. Installing the App does take an active SSO session, or the organization may not be listed ([SAML and GitHub Apps](https://docs.github.com/en/enterprise-cloud@latest/apps/using-github-apps/saml-and-github-apps)).

What can block it:
- **The organization's say over apps.** An org owner has to take part. Sideboard's App is private, so it installs [only on the account that owns it](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/making-a-github-app-public-or-private): a company org needs an App of its own, [registered](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app) by an org owner or someone allowed to manage all its apps, and installed by an owner or app manager.
- **An IP allow list.** [It applies to installation tokens](https://docs.github.com/en/enterprise-cloud@latest/organizations/keeping-your-organization-secure/managing-security-settings-for-your-organization/managing-allowed-ip-addresses-for-your-organization). The org has to allow the host's outbound addresses, or turn on adding the addresses a GitHub App declares. Sideboard's App declares none today. **Open:** whether the host (a Machine or a Sprite) has a fixed outbound address to give them.
- **Enterprise Managed Users.** A managed user [can't install Apps on their own user account](https://docs.github.com/en/enterprise-cloud@latest/admin/managing-iam/understanding-iam-for-enterprises/abilities-and-restrictions-of-managed-user-accounts) (privileged apps excepted), and can install on an org only as its owner, or on a repo they administer where the App asks for no organization permission.

**When the cloud can't reach a repo,** that project behaves as if **Keep on this Mac** were on: nothing of it is copied, no turn of it runs in the cloud, and the phone can't read it with the Mac off. **The person is told why**, naming which of these it is where GitHub says.
- As built, F12 copies only projects whose repo the App is installed on. Its card lists what is copied, not why a project is left out: saying why is not built.
- An IP allow list can block a repo the App is installed on, and F12 would still copy it. **Proposed:** a repo counts as reached only when the host's installation token can read it. Not built.

**Which side a script runs on.** Setup and run scripts in `.sideboard/settings.toml` say which side they run on. `local` is the Mac, the name the file already uses.

| Script | Runs on the Mac | Runs in the cloud |
|---|---|---|
| `scripts.run.*` with `available_in = ["local"]`: a game, Electron, a simulator | Yes | No |
| `scripts.run.*` with `available_in = ["cloud"]` | No | Yes |
| `scripts.run.*` with no `available_in` | Yes | Yes |
| `scripts.setup` | Yes | Yes, unless there is a `scripts.setup_cloud` |
| `scripts.setup_cloud`: Linux setup | No | Yes |

- The cloud runs Linux setup and tests. A Mac-only script runs on the Mac.
- With the Mac off, the cloud agent is told the app can't run there. It leaves "run and test" as a note for the Mac (§25.3), which waits in Needs you until the person taps **Run**.
- **Open:** a private preview link for a web dev server in the cloud. There is no port forwarding today.

**As built (C5).** Code: `cloud/workspace/setup.ts` (the run and its marker), `setup-env.ts`, `repo-probe.ts`, `script-sides.ts` (what a turn is told), `leave-note.ts`, `workspace-repo.ts`; `hook/settings-parse.ts` (`runsOn`, `setup_cloud`, `mac_only`); on the Mac `cloud/mac-repo.ts`. `cloud/cloud-setup.test.ts` runs it against a real relay, cloud host and workspace host, with setup scripts that really run and a stand-in agent.

- **Setup** runs when the workspace first connects after its clone, and is checked again before each turn, as uid `agent` with `/bin/bash -lc` in the checkout. The marker is in the host's store, which the agent cannot write (a run the machine died under is marked too, so the next start says it failed and runs it again): it holds a hash of the lockfiles, so a stop and start repeats nothing and a changed lockfile runs it again. A change to the script alone does not; **Run setup again** does. One that could not start (no keys to be had) is tried again before the next turn. The machine does not idle-stop while it runs.
- **Its environment:** the env files are written first, with a copy at `SIDEBOARD_ROOT_PATH`; `SIDEBOARD_WORKSPACE_NAME`/`_PATH`, `IS_LOCAL=0`, their `CONDUCTOR_` names, and the project's released keys. **No sign-in or token Sideboard holds:** no harness credential under any name a harness reads (a project's own key of that name included), no GitHub token or placeholder, no MCP or router bearer. So a setup that fetches from the workspace's own private repository (a submodule, LFS) fails; public downloads work. No `SIDEBOARD_PORT` (C6).
- **A failure or the 15-minute timeout** is shown on the workspace's row (Needs you on the Mac), as a failed step at the top of each chat's next reply, and to the agent with the last lines. The turn runs. Released key values are starred in the kept log (`setup.log` in the host's store, two files of at most 1 MB, rotated while setup runs). The log is not yet readable from a device.
- **`pnpm` and `yarn`** come through corepack in the workspace image, which fetches the version the repository pins.
- **Only `.sideboard/settings.toml` and `.conductor/settings.toml`** name a cloud setup. The Mac's other sources (`.cursor/worktrees.json`, `script/setup`, `settings.local.toml`) are not run in the cloud.
- **Side rules.** `listRunScripts` on the Mac leaves out `["cloud"]` scripts. In the cloud, `list_run_scripts` and each turn's directive name the scripts that run there, with their commands, and the Mac-only ones by name only. The agent runs them in its own shell: starting them from a device is C6.
- **Protocol:** `STACK_PROTOCOL` is 6, so the cloud host and workspaces are redeployed together. A host that turns a workspace away for this marks its row, and Needs you on the Mac says to upgrade. An older host cannot mark a newer workspace.
- **Not verified:** a built workspace image on Fly (corepack included), a real model's turn, and the Needs you card in the running app.

**A note for the Mac, and what Run does (decided by the person 2026-12-25).** Run only ever runs a script from the Mac's own `settings.toml`, after the person taps it. Code: `cloud/mac-note-wire.ts`, `cloud/workspace/leave-note.ts`, `cloud/mac-note-run.ts`, `cloud/mac-repo.ts`; `cloud/mac-note-run.test.ts` runs it with real git, worktrees and scripts.

- **What a note is.** `leave_note_for_mac` is a cloud-only tool. It takes the name of one of the repository's run scripts and one line saying why (at most 500 characters), and records the branch and commit. It carries no command. The line is shown to the person as the cloud agent's words and **sent to no agent**. Characters a person cannot see (tag characters, variation selectors, soft hyphens, word joiners and every other default-ignorable or control character) are stripped on both sides. A chat has one waiting note per script: leaving it again replaces it, also after Run or Dismiss.
- **The command** is the one the **project folder's** settings on the Mac (`settings.toml`, then `settings.local.toml`) have under that name, for the Mac's side. Never the branch's copy. A name they do not have cannot run. The folder's settings are trusted only while it is on the default branch, or at a commit the default branch already has, with no merge or cherry-pick half done: any other branch may be another cloud agent's. And never while it has any of the note's branch's own commits checked out. Otherwise nothing runs until it is switched back.
- **The checkout** is a workspace on the note's branch, or the one made for this cloud workspace before; never the project folder. With none, one is made from the default branch in **default autonomy**, with no setup and no auto-run. The note's commit is then brought in **without writing any file that runs by itself**: the mirror's held list (§25.1), so `.sideboard/`, `.conductor/`, `.claude/`, `.mcp.json`, `.lfsconfig`, git hooks and env files keep the Mac's versions. They are left out of commits in that workspace (`git/held-files.ts`: `skip-worktree`; a file the branch removed goes in a marked block of the repo's shared `info/exclude`, the only one git reads, so while held it is ignored in every worktree; the line goes when the workspace is archived, or the file is deleted or tracked again there. Sideboard does not set `extensions.worktreeConfig`: go-git 5.17 and later refuses to open a repo that has it. v0.1.399 did; that is undone where the `sideboard-exclude` file it left in a worktree's git folder shows it, unless something else uses per-worktree config by now), so committing everything does not undo the branch's changes to them. A tracked `.gitignore` that un-ignores such a removed file still wins. If main then changes a `skip-worktree` file too, merging main there is refused with a clean `git status`; the card says so, and each turn in that workspace is told why and what to do, naming no file the branch chose. Git runs no hook and no filter while it does this, LFS included: a new or changed LFS file arrives as its pointer, and the card names them. A turn running or queued in the workspace refuses the tap. A checkout with commits of its own, or with its own changes to a file the branch changes, is left alone.
- **Archive and restore keep the hold** (`git/held-restore.ts`, `git/workspace-restore.ts`). A restore is a checkout of the branch, which would write whatever the branch has by then. Every archive records, for that workspace, the commit it was on and, where it holds files, this Mac's copies of every file in the commit that runs by itself (the §25.1 held list); where it holds none, the record says so. Records are in `~/.sideboard/mirror/held/` (mode 0600), and archive fails if it cannot write one. Restore compares the branch with what was recorded: a file that runs by itself and has changed since, or was held, gets this Mac's version on disk, and the branch's is held as Run holds it. **With no record** (archived by v0.1.399, or the record lost) the default branch's version stands in for this Mac's, for the files the branch changed since it forked from it; a file that only differs because the branch is behind is written as the branch has it, so no change is claimed and a later merge of the default branch is not refused. The chat says what was held, and which case it was. **A deleted local branch** is made again from the remote it was on (recorded at archive), before anything is checked out: `git worktree add` would otherwise make it itself and write the remote's files with nothing held. Where no remote copy can be told, the restore is refused and says why. Hooks are off while such a checkout is written, and filters other than LFS; LFS too where the branch's `.lfsconfig` is not this Mac's, since git-lfs would read it from the index. The chat says how many files a filter that was off left as git stores them. There is no separate approval screen yet: the branch's version stays in the index until the person accepts it, as after Run. A file the person accepted, and a branch with no such difference, restore as usual.
  - The restore's notes are saved in the chat (`origin: 'restore'`). They name files as the branch chose them, so no transcript or session seed sends them to an agent, and the desktop shows them as system lines, not replies.
  - While a restore makes the folder it is marked. A marked folder is never taken for a restored one: the next start, or Restore, removes it and makes it again.
  - The saved copies (these and the uncommitted work) are removed with a chat, by History Delete or cleanup, only when no other chat, archived or not, uses that branch. The same goes for the branch itself under Settings → "Delete branch on purge".
- **The card** shows, before the tap: the Mac's command, the workspace, the branch and commit, and the files that will not be brought in. A tap acts only on what was shown.
- **Run setup** is a separate button that runs the Mac's `scripts.setup` in that checkout. Convention setup files (`.cursor/worktrees.json`, `script/setup`) are not run from a note.
- **The chat used or made is set to default autonomy**, so its next turn asks before acting.
- **What still runs is the branch's code.** The script builds and starts what the cloud agent wrote, on the Mac, as the person. The card says so; the tap is the consent.
- What was run or dismissed is kept on that Mac (`notes.json`), so a second Mac would still show it. The phone does not show notes yet.

**Recorded, not built.** Either may be exposed later if it is needed.

- **Cloud leads.** Agents would run in the cloud even with the Mac awake. Files would still be mirrored, so the app or a Mac-only tool could be run on the Mac at any time. It would be a default for the leader F11 records per workspace, not a new mechanism, would hand over only between turns, and would send nothing more than mirroring does (T19). **What would justify it:** the Mac's CPU or battery limiting how many agents the person can run.
- **Cloud may take over**, a switch per project, on by default. Off, closing the lid would pause the workspace until the Mac returns, and the phone would still read the mirror and queue messages (C10). **What would justify it:** VPN-bound projects where cloud takeover is useless, because the agent can only defer and the takeover still bills. Until then, **Keep on this Mac** is the only way to stop a takeover, and it also stops the phone reading with the Mac off.

**Considered and rejected (2026-12-25): three file modes** (kept on the Mac, mirrored, and cloud only with files pulled to the Mac on request).
- It makes the person think about where files live, and workspaces are neither local nor cloud.
- It adds a second file model, and mode switching that could lose work.
- It triples the test matrix.
- It costs more to run: a cloud-only project bills compute for every turn, where a mirrored one bills only while the Mac is away (§25.6).
- What it was for, agents running in the cloud, is Cloud leads above, on the record F11 already keeps.

### 25.10 One entry per agent (decided by the person 2026-12-28)

An agent is one chat, mirrored between the Mac and the cloud. Where its work runs is not a second agent, so no surface lists a cloud copy beside (or instead of) the chat. **Cloud** is a state on that one chat, said only while the cloud is working on it or waiting on the person. A copy that stopped or was handed back never asks for anything itself. Before this, the Mac's Needs you listed every cloud workspace that was not archived, so six stopped copies read as six agents.

**The rule**, one for the Mac, the phone and the Lead's list (`cloud/cloud-copies.ts`, `cloud/mac-chat-cloud.ts`):

| The cloud copy | Entry of its own | What it asks |
|---|---|---|
| Returned (and not `kept`), no chat and nothing unsent, or its Mac chat is archived or deleted | none | nothing; an open run-script note moves to the Mac chat, if there is one |
| Stands for a chat on this Mac (the same chat id, or a link in `led-chats.json`) | none | questions, notes for this Mac, presented documents and the upgrade line are on that chat |
| Only in the cloud, with a chat | listed once, idle, working or waiting | in Needs you only while it has something to answer |

A copy that is not linked counts for a Mac chat only while it is working, the cloud leads that checkout (F11), or it is `kept` with a question open. Otherwise it is an old copy.

**A script request outlives its copy.** "Run `e2e` on your Mac" is for the Mac, and handback does not carry it into the chat. So an open note on a copy that is handed back, idle or `kept` stays with the Mac chat until it is run or dismissed, as a `script` wait marked `here`: Needs you and the badge count it, and nothing says Cloud.

- **The Mac** writes what the cloud is doing onto the chat's record, `Thread.cloud` (`working`, or `waits`: question, plan, permission, script, return, update; `here` for a request left behind; `mac-agent.ts`), and `chatAttention` reads it ([attention.md](attention.md)). So Needs you, the sidebar, the org chart, the Board, the dock badge, notifications and the phone's live list all show the same one row. The cards (answer, setup, note, documents) sit on that chat, in Needs you and in the chat. A finished setup has no card. The field is not mirrored to the host. The retired copies are written beside it (`<cloud dir>/chat-cloud.json`) and go to the phone with the live list (`cloudRetired`).
- **A return that keeps failing** (work started in the cloud that has not come back) is said on its chat here as a `return` wait, with the reason, and has no card of its own in Needs you (`markOnChat`). The icon by the chat's composer stays.
- **Only in your cloud.** Work no chat here stands for (its project is not on this Mac, or its chat was not made here) has its own sidebar group, **Only in your cloud**, whatever it is doing; opening a row shows its cards. It has no chat view on the Mac: it is read and replied to from the phone. A prompt automation's trial run is not work to list: every approval leaves one, and its result is on the automation's row (`cloud-copies.ts`).
- **The phone** keeps the Mac's row, live or saved, with the cloud leading or not. A chat the cloud leads is read and written in the cloud workspace from that row, which then offers no archive or inline answer of the Mac's copy. A workspace is listed only for chats no row stands for, never for one with no chat. A `kept` copy is opened from the same row (**Finish in your cloud**): the row itself stays the Mac's, since `kept` lasts until a later takeover.
- **The Mac's retired list is only as new as its last word.** A later takeover reuses the same workspace and chat ids, possibly with the Mac off. So the phone ignores `cloudRetired` for a copy with an open question or a running turn, one the Mac's row says the cloud leads, and, on the chat's own row only, one that is `kept` (never as an entry of its own, or a chat archived on the Mac would come back as a cloud one); and its Needs you asks are never filtered by it.
- **A chat that is gone stays retired.** `chat-cloud.json` remembers every copy that has had a chat here (`had`), so one whose chat is later deleted, or ages out of History, is not listed as cloud-only work. A chat deleted before this Mac first recorded it cannot be told apart from cloud-only work.
- **The host** journals `returned` wherever it sets it (`release`, and "one copy leads it" in `host-takeover.ts`), and at start says it for copies marked before it did, so a device that has caught up hears it. Needs `sideboard cloud upgrade`.
- **Nothing is deleted.** A copy listed nowhere stays in the cloud as it was.
- **Old hosts.** Until `sideboard cloud upgrade`, the host does not journal `returned`, so a question left open on a handed-back copy of a chat still here can show on the phone. After the upgrade it does not.

## 26. The cloud side (2026-12-24)

**Status: design only, except §26.1.** The person also said: "the cloud agents shoud be a first class citizen in the app". Under §25 there is no cloud agent as a separate thing: it is the same agent, running elsewhere for a while. So anything it can do on the Mac it can do on the cloud side, unless this document names why it can't (§26.4). A slice that leaves a difference says so here.

### 26.1 The runner (F1, built, #690)

A workspace machine runs core's thread record, adapters, message parts and queue on the CLI, never the Agent SDK, and resumes a session within its own disk (§16, "Cloud chats on the core thread runner"). **What mirroring adds to it** (F15, F16):
- take a chat record and a session that started on the Mac;
- compact long chats as the Mac does (it does not today);
- read the plan, task brief and `@file` references through a helper running as `agent` (the runner itself reads nothing in the checkout, on purpose).

#### Asks and Sideboard tools in a cloud chat (F2, as built)

A cloud turn can ask its person three things: a question, a permission prompt and a plan approval. Each raises **Needs you**, waits, and goes on with the answer in the same turn. One shape carries all three (`cloud/turn-ask.ts`): the journal says that one was asked and resolved (`ask`, `ask-resolved`, ids only), and the row a device reads carries what it says, so they appear and count with the Mac off.

**What the cloud host keeps of an ask** (2026-12-25, `host/host-asks.ts`; F2 as first built journaled the text, which Lock did not wipe).

- **The journal holds ids only:** the chat, the ask, who resolved it and whether it was taken back. No header, choice, question, command, plan or answer.
- **The text is encrypted,** one file per chat under the mirror key (`mirror/asks/`). It is deleted when the ask is answered or taken back (a hold that expires included), when its chat is archived, as soon as its workspace starts archiving, and by Lock, which removes the key too.
- **An answer’s words stay in the host’s memory only,** and Lock clears them, with what each workspace told the host of its asks (the live rows read when it connects). After a host restart, a device that had not read them says who answered but not what.
- **A journal page carries ids,** so a client that gets a new ask then reads the row (`workspace-row`). A snapshot’s rows already carry the text. The saved row says what is still missing, a new ask’s text or an answer given elsewhere, so a fetch that fails is made again, and an ask is not shown until its text is there (Needs you never holds a blank card).
- **An app from before this** would build a blank ask from the ids, one it cannot answer. Such an app declares `journal: 1` in its hello; this one declares 2 (`ASKS_FROM_ROWS`). Whenever the entries an older app has yet to read include an ask, the host answers `snapshot-required` instead, between two pages too. **Accepted:** a snapshot applies no entries, so an older Mac app’s Lead digest misses what happened in that batch until the app is updated.
- **A host from 0.1.399** has the text in its journal. The first start after it (`sealOldAsks`) moves what is still open to the encrypted files and takes all of it out of the journal. A hash chain cannot be edited in place, so the journal is chained again under a new generation and every device takes a snapshot. A device sends its cursor with that request, and a host that knows the cursor’s generation is one it replaced adds the entries after it (`missed`): the device reads them for the Lead’s digest only, so what a Mac had not synced before the upgrade still arrives. An app from before this sends no cursor and misses those lines. A volume snapshot Fly took before then still holds the text.
- **Limits.** The sealed mirror key is on the same disk as the files: this is about what survives, not about hiding a running host from whoever holds it. On a Fly Machine the vault key that opens it is a Fly secret, off the volume. **On Sprites the vault key is in `/etc/sideboard/host-env.json` (§21), on the same disk as the data,** so a copy of that disk holds both the key and the files. After Lock, a question still open reads without its text until its workspace connects again. The workspace keeps its own record, which a signature is checked against.

**Notes for the Mac and approval cards** (2026-12-26) are kept the same way.

- **A note for the Mac** (§25.9, `host/host-notes.ts`): the journal keeps its ids, script name, branch and commit. The words are in one encrypted file per workspace. They go when a newer note for the same chat and script replaces them or pushes them past the newest 20, with their chat or workspace, and at Lock. There is no time limit: a waiting note keeps its words. A recovered workspace keeps them too, as the work they point at is on GitHub. Devices get them on the rows the host serves. A note whose words are deleted also leaves the rows devices read, so none shows it blank, even when its workspace still tells the host of it.
- **An approval card** (`host/host-card-text.ts`): an MCP write, a merge (a workspace's own or an assistant's) and an assistant's archive request. The journal and `cards.json` keep the ids, the fields a device signs and a placeholder title. The title and detail are in one encrypted file per card. They go when the card is answered, expires or is withdrawn, when its workspace starts archiving (the card is resolved too), and at Lock. A card belongs to no chat, so archiving a chat leaves it.
- **Devices get a card's words beside the journal** (`cardText` on the journal page that carries the card, and in a snapshot's open cards themselves), since an entry cannot be changed without breaking its chain.
- **An app from before this** reads neither. When it has an open sealed card or a note to read, the host answers it `snapshot-required` (it does not report `journal: 3`, `WORDS_BESIDE_JOURNAL`), and the snapshot carries the words, so it shows the card in full and can answer it. This matters for assistant merge and archive requests, which only a phone may approve. Allow is refused only when a card’s words cannot be read; Deny still works.
- **A host from 0.1.399** is cleaned at its first start, as for asks.

**An undelivered first message** (C11, §25.7) is kept the same way (`host/first-message.ts`).

- **The journal keeps the notice without its words:** the chat, the message’s id, who started it and when. The text and title are in one encrypted file under the mirror key, from the create on.
- **It is deleted** when the workspace takes the message, when the person dismisses the notice, when its chat is archived, as soon as its workspace starts archiving, when the device that sent it was removed before it was taken, and by Lock. Not at the 7 days: that is when it stops being sent and becomes the notice, whose **Send again** needs the words.
- **Devices get the words on the workspace’s row.** A notice is not shown until its words are there. An app that declares less than `journal: 4` (`UNSENT_BESIDE_JOURNAL`) takes a snapshot when a notice is among the entries it has yet to read.
- **Its first line stays in the clear.** The phone names the new chat and its workspace after the message’s first line (up to 60 characters), and the journal and the machine registry keep that as they keep every title someone gave. A one-line message is readable there.

**A chat’s auto title** (2026-12-27, `host/host-titles.ts`) is kept the same way. A chat started by a message that names no title (a second chat from the phone, **Send again**, an assistant’s send) takes the message’s first 60 characters as its title, so it is the message’s words.

- **The journal keeps that the chat has one** (`autoTitle`), not the words. They are in one encrypted file per workspace under the mirror key, deleted with their chat or workspace and by Lock. A title someone gave is journaled as before.
- **Devices get it on the workspace’s row.** A journal page marks the chat `titleDue`, and the device asks for the row once, a failed fetch again at the next catch-up. Until then, and on an app from before this, the chat shows its workspace’s title; nothing shows blank, so no app is sent to a snapshot for it.
- **A host from before this** is cleaned at its first start, as for asks: the journal is chained again without auto titles, and those of chats still open move to the encrypted file.


**How the CLIs ask.**

- **Claude** runs with `--input-format stream-json --permission-prompt-tool stdio`. The prompt goes on stdin, and the CLI sends each `can_use_tool` request back on the same pipe (`workspace/claude-control.ts`). The decision is the Mac's own (`claudePermissionResult`); only the prompt differs. The stdio channel was chosen over an MCP permission tool because only it says why the CLI asks, so a chat with full autonomy asks for the person's `permissions.ask` rules and nothing else. `AskUserQuestion` and `ExitPlanMode` arrive on the same channel.
- **Codex** shows no permission prompts, as on the Mac. It asks through Sideboard's `ask_user` and `present_plan`. It calls them from `exec`, which yields after 30 seconds unless the script sets `yield_time_ms`; the launch says so in `developer_instructions`, and sets `tool_timeout_sec`.
- **The launch's tool server** (`workspace/turn-tools.ts`) is a loopback HTTP MCP server named `sideboard`, in the workspace host, with a new bearer token for each launch that stops working when the launch ends. The token reaches the CLI in its environment, never on its command line. Codex's shell does not inherit it; Claude's can read it. It can raise asks and nothing else.

**Which Sideboard tools work.**

| Tool | In a cloud chat |
|---|---|
| `ask_user` | Works: 1 to 4 questions, waits for the answer |
| `present_plan` | Works in Plan mode: waits for Approve or Keep planning |
| `present_artifact`, `present_schema` | Work: shown on the person's devices (below). `needs_decision` waits for a signed answer. A schema pane must carry its own fields and records; one backed by Brightsy is refused as Mac-only |
| `present_files` | **Mac-only.** Listed, and refuses, saying nothing was shown |
| `notify_orchestrator` | Works differently: a note to the person and the Lead, which wakes the Lead once the person's Mac reads it (below) |
| `list_run_scripts` | Works (C5): which run scripts run here, and which are Mac-only |
| `leave_note_for_mac` (cloud only) | Works (C5): names a run script for **Run** on the Mac (§25.9) |
| Every other tool a Mac worktree chat has (`show_plan`, `wait_for_job`, `stop_job`, starting and stopping run scripts, `get_run_log`, `get_orchestrator`, `list_peers`, `send_to_peer`, `list_env`, `set_env`, `delete_env`, schedules, follow-ups and the rest of `WORKTREE_MCP_TOOLS`) | **Mac-only.** Listed, and refuses with "`<name>` is Mac-only: it does not run in a cloud chat" and what to do instead |
| The GitHub issue tools (`github_search_issues`, `github_get_issue`, `github_create_issue`, `github_update_issue`, `github_comment`, `github_download_attachment`, `github_list_projects`) | Work, for the workspace's own repository, run by the cloud host (§26.10). Not in an orchestration chat |
| Sideboard's Linear and AbleTime tools | **Mac-only**, and not listed. The launch directive says to use a connected MCP server |

Nothing a cloud turn calls runs anything on the Mac: the tool server is in the workspace, and the Mac only reads rows and sends the person's answers.

**What a cloud chat shows.**

- **The document is the call.** Nothing is stored apart: an artifact or form is the tool call in the chat's transcript, which the Mac and the phone already read from the cloud host, live while the machine runs and from the saved copy after (`cloud/cloud-docs.ts`).
- **The journal holds ids only.** It is plaintext, hash-chained and not wiped by Lock, so a title, a document and a note's text never go into it: the chat's row gets `{id, kind}` (the newest 10) and `{id, reason}` for a note (the newest 3). The agent chooses the words of an `artifact_id` or `pane_id`, so the row holds a hash of the document's id (`rowDocId`), and a device matches it against the ids it reads in the chat. For the same reason a `needs_decision` question names no title and quotes no field. The text is read from the chat's pages: sealed on the host's disk like the Mac's mirror, removed when the chat or the workspace is archived, and gone with Lock.
- **One document, whatever updates it.** An update passes back the id the first call returned (the title's hash when none was given) and replaces it. An append, a log's default, adds to it. A mirrored chat's harness may name the tool its own way or nest its arguments; both are read.
- **Cloud text is shown, never run.** HTML and SVG render with no script, no network and no navigation; React shows as source; a form is read-only, as a table. Markdown loads no remote image and draws no diagram, on the Mac or the phone: fetching an image tells its host who opened it, and a diagram can name one in too many ways to filter, so it is shown as its source. A `$file:` path is refused, so no device is made to read its own disk.
- **Where.** On the phone, a chip under the message, in cloud chats and in mirrored Mac chats. On the Mac, buttons on the workspace's row in Needs you, since there is no cloud chat pane yet (C2); it reads the titles from the chat.
- **Files are Mac-only.** The Files pane browses the person's account storage, which neither the workspace nor the phone reads. The refusal tells the agent to name the folder or present the content. So a success always means something was shown.
- **A note for the orchestrator** shows on the Mac's row and in the phone's chat (the newest 3), and reaches the Lead's next digest quoted as a cloud agent's words, not an instruction. The Mac reads its text from the chat and tells the Lead the newest 3 of each workspace, each on one line of at most 600 characters. It raises no Needs you. A chat an outside assistant started sends the Lead nothing.
- **A cloud worker wakes its Lead** (F11, `cloud/lead-wake.ts`; it closes the gap accepted on 2026-12-25), as a Mac worker does: its `notify_orchestrator` note (quoted as a cloud agent's words), a question it asks (the fact only, never the question's text), and a turn that finishes or fails. The wake joins the Lead's one queued wake and interrupts nothing. **Whose worker:** a chat this Mac has reports to whoever it reports to here; any other to the Lead that owns it on the cloud host (`mac:<this Mac's key>/<lead>`); a chat an assistant started, to nobody. For a chat this Mac has, a turn's end is told when its work comes back (the return, part 3), so `get_turn_result` can read it. A fact nobody's Lead takes, or that could not be sent, waits in the digest as before.
- **Limits.** The Mac looks back five pages, and the phone reads what it has loaded; older pages need the machine running, so a log may show only its later part. A turn is one message, and one larger than a page (180 KB) is cut to fit: replaced revisions, tool results, other inputs and earlier text first; the calls that show something and the final reply last. The final reply, the last run of the agent's own text, is whole up to 32 KB (`REPLY_BYTES`), and keeps at least 8 KB beside full documents and notes. A cloud turn's documents may add up to 148 KB (`DOC_BYTES`), each counted at its latest revision, and its notes to 12 KB of their own (`NOTE_BYTES`), so a large document never blocks a note; past either, the tool refuses and says so, so "accepted" means shown whole. A mirrored chat's tools refuse nothing, so what is larger is cut, the older first. The row's list and the notes need the cloud host and the workspace image updated.
- **Still in the journal:** an assistant's consent card (the app's own name, the redirect host, the three codes and the project names), and each card's signed fields (tool, repository, pull request, commit). Neither carries an agent's words or a call's arguments (T12e).

**Only a person's signed answer counts.** The answer is a `sideboard-approval/v1` object of kind `turn-ask`, signed by a device key over the workspace, the chat, the ask id and the hashes of the ask and the answer (`client/client-answer.ts`). The workspace checks it against its own record of the ask and its own view of which devices are the person's (`workspace/device-trust.ts`): the cloud host sends it the signed entries of the revocation log, and the workspace keeps only those that verify, grow-only, so the host can neither add a device nor bring a removed one back. One owner entry is taken, ever: a second is refused, and two that arrive together are both refused. The host sends committed owner entries only, so a leftover from an interrupted pairing is not read as a second owner. An unsigned answer, one signed by any other key (the host's included), or one for another ask, chat or host boot is refused. The first valid answer wins, and the others see "Answered on your phone at 10:42". No agent has a tool that answers.

**Waiting.**

- A turn waits an hour (`ASK_HOLD_MS`). Then a question or a plan stays open, the agent is told to end its turn, and the answer arrives later as the chat's next message. A permission prompt is taken back and denied: it means nothing once its turn ends.
- A message sent to the chat takes back open questions and plans (it is not an answer). It never answers or removes a permission prompt.
- Stop, archive and a restart take asks back. Taken back is never allowed.

**Where it shows.** The Mac's Needs you list shows the whole ask (every question, the command behind a permission prompt, the plan) and counts it in the badge. The phone does the same from the cloud host with the Mac off. **Not built:** a push notification with the Mac off (F9), a typed "Other" answer on either card (a message takes the question back and is read instead), and a cloud chat pane on the Mac (C2).

**Plan mode.** A turn in Plan mode is read-only and `present_plan` and `ExitPlanMode` wait for the person. An approved plan is carried out in the same turn. Claude leaves plan mode and goes on. Codex fixes its sandbox when its process starts, so the read-only process ends and the launch resumes its session in a second one that can write (`workspace/continued-process.ts`): one turn, one reply, and Stop ends either. A Mac chat starts a new turn for this. An approval that arrives after the turn stopped waiting is the chat's next message, for both. The `send` operation takes `planMode`: a create in the cloud sends it with the prompt (with no prompt there is nothing to carry it, so the create is refused), a cloud chat on the phone has a **Plan** switch, and a chat that moves here keeps its mode (F11). The Mac has no chat pane for a cloud chat (C2), and since 2026-12-27 its New workspace creates only on the Mac, so from the Mac there is no switch for a cloud chat. A turn's journal entries carry the chat's mode, and the phone shows its switch only for a chat that reports one: a workspace from before this would drop the flag and act. For the same reason the Mac asks for a create in Plan mode only of a host that says journal 2 or later in its signed features, and otherwise says to update.

**Permission rules.** A repository sets them in `.sideboard/settings.toml`, in Claude's rule syntax:

```toml
[permissions]
ask = ["Bash(git push:*)"]
deny = ["Bash(rm -rf:*)", "Read(./secrets/**)"]
```

A local chat and a cloud chat read the file in their own checkout (`agents/repo-permission-rules.ts`) and pass it to Claude as `--settings`, so `deny` blocks and `ask` prompts on both sides, full autonomy included. There is no `allow`: a committed file only narrows. Rules that cannot be read (bad TOML that mentions permissions, a wrong type, a file the agent cannot read) stop the turn with a message. In a workspace the file is read by a process running as `agent`, so the runner still reads nothing in the checkout. `.sideboard/settings.local.toml`, a main checkout's copy and `.conductor/` are not read for rules. **Claude only:** Codex shows no prompts on either side and takes no rules. Claude's own `permissions.ask` and `deny` in `.claude/settings.json` apply as well.

**The file is guarded.** Every Claude turn, on the Mac and in the cloud, with or without rules, asks before `.sideboard/settings.toml` is changed, full autonomy included. An `Edit` ask rule covers Claude's file tools. Ask rules do not see a shell redirect, so a `PreToolUse` hook asks when a command names the file, or removes or moves `.sideboard`; a plain read is let through. A local turn that has no prompt to show refuses the change instead. This is a guardrail and not a boundary: a command that hides the path (a script, a glob), a `git` command that restores another copy, or a Codex chat in the same checkout can still change the file, and the change counts from the next turn.

**Limits.**

- A signed answer lasts 10 minutes and names the host's boot, so one that reaches the workspace later, or after the host restarts, is refused and the person answers again.
- The cloud host builds the workspace machines, so a compromised host could pin a different owner on a new volume. It can also forge a message (never an answer), which takes back a question.
- **The Mac's own key is not protected from a Mac agent with a shell.** The device key is sealed with the vault key that the CLI and the app share, so anything running as the person can open it, and so could sign an answer, or any other approval. Sealing it for the app alone would not stop a determined agent (it can run code as the app, or drive its window) and would break `sideboard cloud deploy --recover`. Closing it needs a separate approval key that asks for the person's presence (Touch ID or password) on each signature, used by every signed approval. That is its own slice and is not built. **Accepted (decided 2026-12-25; T11k):** the gap predates F2 and affects every signed approval, and a Mac agent with the person’s shell already holds most of their power. F2 and its follow-ups do not change it. Option, not scheduled: Touch ID for each approval, maybe only for high-risk ones such as land and merge.
- The workspace protocol number did not change. A host says in its `welcome` how large an ask may be. A workspace under a host that does not say it asks nothing, and the agent is told to tell the person "Update Sideboard on this device and your cloud host": such a host refuses an event over 4 KB and would have the workspace replay it for good. An unsigned answer, from an older app, is refused with the same words. An ask over the host's limit is refused to the agent, which is told to shorten it.

**Checked by** `cloud/cloud-asks.test.ts` (stand-in harness: forged signatures, holds, Stop, restart, the second device), `cloud/workspace/continued-process.test.ts`, `cloud/cloud-plan-mode.test.ts` (the create from the Mac, and an older host), `cloud/workspace/ask-desk.test.ts`, `cloud/workspace/device-trust.test.ts`, `agents/repo-permission-rules.test.ts`, `cloud/cloud-docs.test.ts`, `cloud/cloud-shown.test.ts` (what is shown, the newest notes, archive and Lock) and `cloud/cloud-ask-cli.test.ts` (the pinned `claude` and `codex` against the fake model server, the Codex plan and the repository's rules included; CI's `session-resume` job). **Not checked on a real Sprite or Fly machine.**

### 26.2 What must match

"Today" is from reading the code, not from running it.

| Area | The Mac | The cloud side today | What closes it |
|---|---|---|---|
| **Network** | Open, VPN and LAN included | The public web by name on ports 80 and 443, through the proxy; no private addresses, SSH or other ports | **Decided 2026-12-24: the public web is open** (§2.5); built, the allowlist is gone (§16, §21). What still differs is in §26.4 |
| Operating system | macOS | Linux, no screen, no `sudo` | Stays different. Setup scripts install the rest |
| Harnesses | Seven | Claude and Codex, pinned (2.1.347, 0.177.4; this Mac has 2.1.358 and 0.180.0) | All seven (§27, H0 to H5). Keep the pins inside what the resume test passes (F15) |
| Sign-in | The person's | API keys | Subscription for Claude and Codex, SL2 and SL3. The others, §27 |
| Sideboard tools, questions, plans, permission prompts | Yes | **Built (§26.1):** asks, permission prompts, plan approval, artifacts, forms, and notes for the orchestrator; the other Sideboard tools refuse as Mac-only | A chat pane with a side column on the Mac (C2) |
| Composer: model, effort, Plan, attachments, `@` files | Yes | Text and a title | Settings travel with the record (F15); the phone's composer is F3 |
| Attention, notifications, push with the Mac off | Yes | Asks, in Needs you (F2); no push | F9 |
| Compaction, playbook and reminders, task brief | Yes | None | F16 |
| Completion check, Proof, review chats | Yes | None | F6, F4 |
| Global instructions, memory, skills | `~/.claude`, `~/.codex`, `~/.sideboard` | Repo files only | F16 mirrors instructions, memory and skills. **Hooks and settings files are not sent:** they run Mac commands |
| MCP servers | Registered, the harness's own, claude.ai | Registered ones, shared by default (M2 built, §23.7) | Brightsy through its hosted server (§26.8) |
| GitHub: clone, push, PR, checks, issues | The Mac's `gh` | **The person's own GitHub App, built (#688, §16):** clone, fetch, push to the workspace's own branch, open PRs and comment, through `git` and the API with a per-repo token that never reaches the machine. A merge needs the person's signature; a push to the default branch is refused; there is no `gh` in the images. Issue tools: §26.10 | Set up in Settings → Cloud, or by an agent; a repo with no App installed is named. Checks and issue reads are as the API allows (not re-verified). What a silent takeover adds is in §25.3 (F11) |
| Linear and AbleTime | The Mac's sign-ins | None | **Gap:** host sign-ins not designed |
| CLIs such as `vercel` and `supabase`, and their tokens | In the environment | Env files, and keys marked cloud-only | The images carry them, or setup installs them. A token shared with the Mac does not reach (§2.5) |
| Dependencies and run scripts | Present | Built by setup | C4, C5, C6 |
| Schedules, follow-ups, CI wakes | Run on the Mac | Nothing fires with it off | F17: the host fires them when the cloud leads |

### 26.3 What the Lead may read (decided 2026-12-24, restated for the mirror)

The person: "the lead agent should be able to read cloud agents". The limit they accepted was written for cloud chats as a separate kind: started by the Lead, or handed to it. **Under the mirror a chat is not of a kind, so the rule becomes: the Lead reads a chat as it does today, wherever its turns ran.** This widens the earlier limit (a chat the person started and the cloud continued becomes readable) and is **to confirm**.

Kept as they were:
- **Never read, by any route:** a chat an outside assistant started, and a chat from a public fork (a head in another repository, or unknown). The host records who started it and where its checkout came from, at creation, never from the agent. The desktop records who asked in the signed operation (§26.8).
- **The files of an assistant-started chat are not applied to the Mac until the person taps**, since the person did not start the work.
- **Waking:** a chat the Lead may read wakes it when it finishes, fails or blocks, with facts only, as today. Other events go to the cloud companion of §17.3, whose inventory stays work started in the cloud, never mirrored work.
- **One piece of text, not only facts:** what a cloud agent writes with `notify_orchestrator` is quoted in the digest, on one line, as its words (§26.1). Since F11 it wakes the worker's Lead (§26.1). The quoted text is an exception to §17.3's structured facts, and **to confirm**.
- **The risk the person accepted:** planted text read by an unattended cloud turn can reach the Lead, which can act on the Mac.

### 26.4 What waits for the Mac

| What | Why |
|---|---|
| Computer use, the person's Chrome, the iOS simulator, macOS builds, files and apps outside the checkout | They are the Mac |
| Local MCP servers and `localhost` (§23.4) | They are on the Mac |
| claude.ai account connectors | A `setup-token` cannot "fetch claude.ai connectors" (§22) |
| Cowboy, a project with no GitHub repo, and a harness whose slice has not shipped | §25, §27.3 |
| The person's VPN and local network; SSH, database and other ports, UDP, and URLs with a bare IP address | The proxy carries HTTP and HTTPS by name, and private addresses are blocked (§2.5). The agent is told which hosts these are where the project lists them (§25.9) |
| After a silent takeover, merging, deploying, deleting, spending and posting | §25.3 |

**The agent is told, not left to fail.** A Mac-only tool is not offered on the cloud side; the first turn after the move names what is gone; the agent says what is waiting and can leave a note for the Mac (§25.3). Work the cloud machine attempts anyway fails as it would on any Linux box.

### 26.5 Slices and order

| Slice | What | Check |
|---|---|---|
| F1 | The core runner on the workspace machine | **Built (#690)** |
| F14 | **File mirror** (§25.1), in core: side store, snapshot, bundle, apply, merge, held paths, undo, deletion, watcher | **Built (#703; see "As built" in §25.1).** With two directories and no cloud: HEAD, index and stash unchanged; no object or ref added to the repo by a snapshot, and `push --mirror` carries none; the store still works after the project prunes; no new commit or ref after an apply; archive, delete and `destroy` leave no copy; archive adds no ref to the repository; identical status after transfer, mid-merge and mid-rebase too; an `exec` step is not installed; only real conflicts raised and the Mac's lines kept; held paths not written; ignored files never in a bundle; oversized files, nested repos and dirty submodules named; undo restores |
| F15 | **Session mirror** (§25.2) and the chat record: append-only upload, install, `--cd`, the fallback | With the fake model server, Claude and Codex (the others in H1 to H5): resume across paths and pinned versions both ways; a changed prefix is refused; diverged sessions are not merged; a failed resume seeds from history. Runs in CI |
| F12 | **The mirror store on the host** and the one list (was: the offline directory) | With a fake host and the Mac stopped, the phone lists and reads every mirrored chat; a project kept on this Mac sends nothing (canary); nothing is readable on the host's disk; archive and Lock delete; with no host, nothing is sent |
| F2 | Sideboard tools, asks, permission prompts, attention | As before: each raises Needs you and the answer continues the turn; the agent cannot answer them. **Built** (§26.1) |
| F11 | **Who leads**, per workspace, every chat (was: the Lead only): the watchdog, pause and resume, automatic takeover | With a fake host. A drop under 3 minutes moves nothing; at 3 the whole process tree is paused and at 5 the cloud continues; the Mac never resumes on an old number; a crashed app is still fenced; a host that was cut off itself takes nothing over; sleep and quit continue; an interrupted merge, send or post is not repeated; after a silent takeover a plain push and opening a PR go ahead, and a forced push, a merge, a comment and a close do not; histories join once; returning applies files and session before anything runs; **a cloud worker wakes its Lead as a Mac worker does**, for `notify_orchestrator` as for a turn that finishes, fails or blocks (the F2 follow-up leaves the note for the Lead's next turn, §26.1) |
| F18 | **A second Mac** (§25.8) | Added only with approval on an enrolled Mac; one leader per workspace; a stale snapshot never replaces the current one; an offline Mac's work is merged, not lost; a Mac-only tool names the Mac that has it; removal reaches every Mac; an idle second Mac never takes a workspace by itself |
| F16 | Same agent both sides: instructions, memory, skills, compaction, playbook, brief | The same chat moved twice keeps its instructions and compacts; no hook or settings file is sent |
| F17 | Schedules and follow-ups with the Mac off | Each fires once, on one side |
| F3, F4, F6, F9 | The phone's composer; the cloud Lead's send, stop, wait and review; Proof and Done-when; push | As their §26.2 rows |
| F5 | Diffs, files and PR, **for the phone** | The diff equals `git diff` of the mirrored tree; merge still needs the person |
| C2 | The requests behind a live cloud turn: transcript page, send, stop (no separate view) | The Mac's chat pane shows a running cloud turn and can stop it; the signed operation records who asked, and an assistant-started chat is refused to the Lead. **Built** (below the table) |
| C4 | Env files (§25.5), from the workspace. **Built** | `../`, a symlink out and `settings.local.toml` refused; taint before delivery; never in a bundle; a GitHub token, and a Fly or Sprites token, in a file, a key or an MCP header is not in what is sent (the host refuses one that is); the person is told which names; a returned file keeps the Mac's lines |
| C5, C6 | `scripts.setup`, and `scripts.run.*` on the cloud side (no port forwarding), each with its side; the list of what only the Mac's network reaches (§25.9) | Runs once; a restart does not repeat it; no sign-in in its environment; a Mac-only script is neither offered nor run in the cloud; the cloud runs `setup_cloud` where there is one; a cloud turn is told the listed hosts; no VPN config or token is in what is sent (canary) |
| C8–C12 | The phone (§25.7) | §25.7. **C8 built** |
| H0–H5 | Every other harness | §27.3 |
| M2, SL2, SL3, S4 (GitHub), S5 | As designed. S5's review takes in §26.9 | Their own |

**As built (C2, a cloud turn in the Mac's chat, 2026-12-26).**

- **One chat, not a view.** A cloud workspace with a chat this Mac has no record of gets one: a new worktree of the project (matched by GitHub `owner/name`) from the workspace's branch, or from the default branch if GitHub does not have it, and a local chat linked to the cloud chat (`cloud/cloud-led-adopt.ts`). The link is `led-chats.json` beside the Mac's cloud state (`cloud/cloud-led.ts`), so MCP processes see it too. **No setup script runs**, so nothing from that branch runs on the Mac by itself. A later chat of the same workspace is a tab in the same worktree.
- **The workspaces that were already there get no worktree yet.** The first time a Mac makes these chats (an upgrade, or a new Mac) it writes down the workspaces it finds (`led-before.json`), and gives each a chat only, so it does not check out every one at once. The worktree is made when the person opens the chat, or when this Mac takes the work on (the cloud's copy is archived, or the work comes back: §25.3, work created in the cloud while the Mac was away). Until then the chat's folder is planned, not missing: reconcile and restore leave it, and archive and delete have nothing to remove (`cloud/cloud-led-worktree.ts`). A workspace started after that first look gets its worktree as soon as the Mac sees it, which is C11's check.
- **Its turns never run here** while the chat is linked to the cloud (a workspace created while the Mac was away is unlinked once it comes back, §25.3). A queued message goes to the cloud at the point a local turn would start; neither it nor Stop takes a turn slot. The transcript comes back a page at a time into the chat's record, every few seconds while a turn runs (`cloud/cloud-led-mac.ts`). Restart, reconcile and update leave it alone: it has no process here.
- **Sends** wait behind a running turn (no join or steer: the cloud has the open prompt already); **Send now** stops the turn first. **What was typed is in the chat before it is sent** (`led-chats.json` `outgoing`, `cloud/cloud-led-outgoing.ts`), and stays there until the cloud's transcript holds it: **Not delivered yet** while the cloud is unreachable (sent again by itself under the same id, with **Don't send**), and **Not sent**, with the reason, **Retry** and **Discard**, when it will not be. **An answer typed or tapped in the chat** to the turn's question is signed and answers it, offline too: it goes once, as the answer, and as a message only when the workspace refused the answer; permission prompts and plans are answered from Needs you. The composer's **Plan mode** goes with the person's message, and follows a change made from another device.
- **Stop says what it is about, and the workspace decides** (`cloud/workspace/stop-op.ts`). It carries the running turn the Mac saw (once: a retry never aims at a newer one), the person's messages the workspace has, and the ones not delivered. The workspace stops the turn that answers any of them, also one still starting; takes the undelivered ones out of its queue; and refuses one that has not arrived, when it does. The Mac also drops from its outbox what never left it. So the order in which a send and its Stop arrive does not matter. A Stop the workspace cannot take yet (waking, offline) stays until it does; it wakes a stopped machine only when a message may be on its way there.
- **The pane says where the turn is.** A running turn is labelled **Running in your cloud**; while this Mac's copy is being made, or if it could not be, the pane says so (`CloudChatStatus.tsx`; icons by the composer since 2026-12-28, §25.3).
- **No attachments.** The cloud does not have this Mac's files, so a cloud chat refuses them instead of sending without them: the picker, drop, paste of an image, **Add to chat** and a send with files all say why, and the text stays in the composer. A long pasted text stays as text. Sending files is not built.
- **Listed once.** The mirror does not copy a linked chat up, and the Mac's live list for the phone leaves it out: the phone reads it from the cloud.
- **"Don't send" is not Stop.** On a message not yet delivered it takes back that message alone: from this Mac's outbox, or by a Stop operation that names no turn and only that message (`cancel`), so the workspace takes it from its queue or refuses it on arrival. The running turn, and one waiting on an offline answer, go on, and nothing says **Stopped**. It is tracked apart from a pending Stop (`drop` on the chat's link), so neither can clear or widen the other. The one turn it can end is the one that message itself had already started.
- **Who asked** travels in the create and send operations, over the sending device's authenticated session, and is covered by the operation's fingerprint: `person`, `lead`, `assistant` or `unknown` (`cloud/asked-by.ts`). It is not a separate signature. Anything through the cloud connector is `assistant`, whatever it says. From this Mac's agents the desktop decides: an outside app is `assistant`, the verified Lead is `lead`, anything else `unknown`. The workspace keeps it on the chat from its first message, the host on the workspace, and the journal on each send.
- **Refused to agents.** A chat is Lead-readable only when both the workspace and the chat were asked for by the person or the verified Lead. Otherwise every Sideboard tool that names it refuses the Lead and other agents, by any argument (`mcp/cloud-chat-guard.ts`: `ref`, `chatId`, `threadId`, `thread_id`, a parent, a plan step, a schedule's chat, the cloud ids, and the whole workspace when it would be archived; agent RPC `turn.wait`). `search_chats` gives no snippet of it. The CLI refuses its `send`, `stop`, `rm` and schedules from an agent's shell, told by `SIDEBOARD_THREAD_ID` or `SIDEBOARD_ORCHESTRATOR_THREAD_ID` (`cli/src/agent-shell-guard.ts`). Its list line has no preview, and its local title is not its first message. **A new tool that names a chat uses one of those argument names, or adds its own to the guard.** **Chats and workspaces from before this, or from a device on an older build, count as unknown** and are refused.
- **What this does not stop:** an agent with a shell on the Mac can read the chat's record file under `~/.sideboard`, as it could the archive copy before; it can also unset the two variables before it runs the CLI.
- **For F11.** A takeover links the Mac's own chat the same way; the cloud chat must hold the Mac's transcript first, because pages replace by position.

**Not verified:** the chat pane in the running app, a real Fly or Sprites host, and a real model's turn. A model, effort or fast change in the composer is not sent to the cloud. The pane shows the reply when the workspace's page has it, not token by token.

**Preconditions for F11 or F12 to call the file mirror** (§25.1, "As built"): HEAD never goes to a commit whose held file is not on disk, so `git add -A` there cannot commit the old one; a `held` result reaches the person as Needs you, naming the paths, with a release; and each acknowledgement carries `headKept`.

**F11 also has to allow for this when it offers a release:**

- **Releases go together.** Releasing one of two held files returns `held` again, naming the other.
- **A `held` result cannot be dismissed.** Dismissing applies to paths an apply held and left behind, not to commits.
- **Offer no release once the histories differ.** It can only give `diverged`.
- **A held stopped merge is finished on the cloud.** The Mac has the conflict markers with no merge in progress, so `git add -A` there would commit the markers. Say so to the person.
- **A file too large to snapshot at the same path** makes the release fail with git's "would be overwritten". Moving the file aside works.
- **A cloud workspace takes a committed file at a path it ignores** (`hold: false`): what it ignores there is its own build output, nobody there could release it, and HEAD could not follow. The Mac's committed file replaces it. One the Mac has not committed is still held.

**Order.** F14 and F15 first, side by side (with H0, §27.3): they need no cloud and prove the two hard mechanisms. Then **C8, F12, C9, C10**: the person can see everything from the phone with the Mac off. Then F2, C4, C5, then **F11**, which is the point of the model, with C2, C11, C12. The per-side scripts and the list of what only the Mac's network reaches (§25.9) go with C5 and C6; §25.9 adds nothing to F11. Then the **stop/go checkpoint** below, and only on a go: F18 (F11 already records the leader per workspace), H1, H2, H4, H3, H5 (§27.3), F16, F9, F3, F4, F6, F5, F17, C6. Open web egress (§2.5) is a separate change, already under way. SL2, SL3, M2 and #688 go on alongside and must be in before F11. S5 before the person turns mirroring on for real work, with one real run in which the Mac sleeps partway through a turn and the work comes back.

**Stop/go checkpoint after F11. Decided by the person (2026-12-24).** Right after F11, and before anything later in the order (F18, H1–H5, F16, F9, F3, F4, F6, F5, F17, C6), run one real test on the owner's Mac and their own Fly: start a task, close the lid mid-turn, and check that the cloud continues within the takeover time (§25.3) and that the work comes back to the Mac intact when it reopens: files and session, with no edit lost or duplicated.

- **Go:** continue the order.
- **Stop:** if it is still fragile after about two rounds of fixes, fall back to "agents always run in the cloud; the Mac is a window and runs Mac-only tools on request". The fallback keeps F14, F15, H0, F12 and the cloud host, so little of what is built by then is wasted.
- **Why:** the mirror's hard parts (two writers, fencing, merging edits) are where it can fail. This checks them before the rest of the plan builds on them.

**The first run, and fix round 1 (2026-12-27).** The lid was shut mid-turn and nothing moved. No takeover was tried, so it says nothing yet about the mirror's hard parts.

- **Nothing was copied.** The host was approved and Start copying (§25.7) was never pressed, so the Mac listed no workspace, armed nothing and started no watchdog, and nothing said so. Now an approved host that was never told yes or no asks in **Needs you** (with what goes, Start copying, Not now) and by a notification, and a running chat the cloud has no copy of says why in the chat: copying is off, its project is kept on this Mac, or the GitHub App does not reach it. Copying still starts only from the person's yes (T14).
- **The host could not have run it either.** Its month-to-date `/v1/usage` query answered 502 every time, so it renewed no lease (§2.4), while it still told a Mac it could continue. Usage is now read a day at a time (measured: 27 days, 8.5 s the first time, 0.7 s after), and a workspace is not armable while the usage cannot be read.
- DarkWakes played no part: nothing was armed.

**The second run, and fix round 2 (2026-12-27).** Copying was on. The host took three workspaces two minutes after the lid shut, the clone failed in all three, and it gave each back within a second. No cloud turn ran, and the Mac's three paused chats wrote nothing until it woke, so no chat ran on both sides.

- **No command could start as `agent` on a Sprite.** The workspace host ran the helper with `process.execPath`. On a Sprite `/usr/local/bin/node` is a link to mise's Node, so that was mise's path, and the sudo rule, which matches word for word, refused it. Read off the live template (2026-12-27, `sudo-rs` 0.2.13): the rule allows the command with `/usr/local/bin/node` and not with `…/mise/installs/node/26.10.0/bin/node`; run as uid `sideboard`, the first printed `git --version` as `agent` and the second said `I'm sorry sideboard`, which is what the workspace had logged. Git, setup, the handover and every harness go this way, and no check on a real Sprite had run one. The command is now written out once (`AGENT_COMMAND`, `workspace/wire.ts`) for the host, the image and the template. The host was changed to fit the rule, not the rule to fit the host: the rule stays one fixed line in both images, with nothing read off a machine written into sudoers and no Node version in it. The template runs the command once before it is saved, so every deploy of a new release checks it on a real Sprite, which CI (no Sprites login) cannot.
- **A redeploy would not have reached the three.** A Sprite runs the code of the template it was forked from. A takeover now uses an earlier one's workspace only if this release made it, unless work is kept in it for the person.
- **The reason was not written down.** It went to the Mac once, as a banner held in memory. `lead-continue-failed` and `lead-given-back` now carry `why`, a clone that failed is named as one, and the Mac also notifies.
- The usage fix from round 1 was not yet deployed, so no lease was renewed either: a workspace that did run would have stopped itself after five minutes.
- **Before the next lid test,** after the host upgrade: start one workspace in the cloud directly and have it finish a turn. That runs the clone, the helper and the sign-in on a real Sprite without spending a test.

**What the model removes, and what is wasted.**

| Gone | State |
|---|---|
| C1 (This Mac \| Cloud), C3's Where grouping, F13 and its gate (cloud by default), F10 (cloud to Mac), F8 (terminals), C7 (archive script on a machine), S2c and §20's fork | **Never built** |
| From #685 and before: the **Where** item in New workspace, `create-in-cloud.ts`, the `host` option of `create_workspace`, the phone's **Cloud** chip, the Cloud workspaces section of Needs you | **Where** and `create-in-cloud.ts` are removed (2026-12-27), and C11 replaced the chip. The `host` option and the Needs you section are **still to be removed.** The create operation under them stays, for work started while the Mac is off |
| F1's chat records on the workspace disk as the only copy | **Built and kept;** they become one copy of the mirrored chat |
| Cloud host, vault, broker, pool, budgets, pairing (S1–S3b, SP-a to SP-e), pinned CLIs and launch (SL0, SL1), #687 | **All kept** |
| In progress: #688 (GitHub App), #691, #692, #693 (partial replies) | **All still needed**, #688 and #693 more than before |

### 26.6 The Lead is one mirrored chat

The person asked whether the Lead could be synced between the Mac and the cloud, and said "yes" to an outline; §25 now applies it to every chat. What differs for the Lead:

- **It has no workspace.** On the cloud side it runs on its own machine, never on the cloud host, with F2's tools and the orchestrator profile in an empty directory: **no shell and no file tools, and no credential it can read** beyond its sign-in. It has web fetch and search (§26.8) and the shared connectors. On the Mac it has the shell and files it has today.
- **Its memory** is mirrored. Changed on both sides, the Mac's is kept and the cloud's is shown.
- **It takes no `max_running` slot** but counts against the budget.
- **With the Mac away** it works the mirrored chats and takes phone and Slack requests. What needs the Mac waits, and it says so.
- **With the Mac silent**, every turn it starts in a workspace is held to §25.3's rule, and a send queues instead of steering.
- **The catch, which the person was told and accepted:** planted text read on the cloud side stays in the history and may reach memory, and the Mac's Lead, which has a shell, loads both. A label marks cloud text; a label is not enforcement.
- **Not told to them then:** a compromised cloud host could write into what the Mac fetches (T14c, T19c).

The earlier question of whether the Lead should simply live in the cloud is closed by the model: orchestrators follow the same rule as every agent.

#### As built: a new orchestration chat with the Mac off (2026-12-27)

Decided by the person 2026-12-27: they never choose where something lives, so a phone can start an orchestration chat with the Mac off, as it already starts a workspace (§25.7, C11). This is a **new** chat, not the mirrored Lead of this section, which is still design only.

**The phone’s contract** (`cloud/cloud-orchestration.test.ts`; the phone’s screen is built, §25.7):

- **Can this host make one?** The first page of `mirror-list` says `orchestration: true` (`readMirrorList(client).orchestration`), only on a host that has workspaces. Without it, the host needs an update or a `--workspaces` deploy: offer no orchestration choice.
- **Create:** the same `create` operation as a workspace (`createCloudWorkspace`), with `{ kind: 'orchestration', project: '', repo: '', branch: '', harness: 'claude', title, askedBy: 'person', first: { chatId, opId, text, title } }`. The answer and the retry rules are a workspace’s. The host sets the project, repository and branch itself.
- **Refused at create:** another agent (“runs on Claude only”), an unknown kind, and everything a workspace create is refused for (limits, budget, Lock). `reason` is for the person.
- **Refused at the first turn:** the create succeeds and the turn fails with the reason when the host has no usable Claude sign-in (it also raises Needs you), or when the workspace’s image is older than the host. The phone shows the turn’s error, as for any workspace.
- **Seen:** its row carries `kind: 'orchestration'` and no `repo`. Chats in it are read, sent to, stopped and answered as any cloud workspace’s. The phone lists them under **Orchestration**, with the Mac on or off, not under a project; a build from before lists them under a project named **Cloud**.
- **On the phone** the flag is saved with the mirrored list. Without it, Orchestration reads **Needs your Mac** while the Mac is off.

**What it is.** A workspace machine with no checkout. Claude starts with `--strict-mcp-config`, `ENABLE_CLAUDEAI_MCP_SERVERS=false` (no claude.ai connectors) and `--tools` naming only web search and fetch, its question and its plan exit (measured on the pinned 2.1.347: no shell, file, subagent, skill or workflow tool is offered to the model; MCP tools stay). Its Sideboard tools are `ask_user`, `present_artifact`, `present_schema` and `notify_orchestrator`, and `present_plan` in Plan mode only. Claude only: the other harnesses’ shells cannot be taken away. It takes a machine slot and counts against the budget, unlike the Lead’s rule above.

**What it is given.** The Claude sign-in and nothing else: no project’s keys and not the shared ones, no env files, no GitHub placeholder. MCP servers shared with all projects, through the broker. The CLI expands an `@path` the person types even with no file tool, so a message could put the sign-in’s environment in the chat; there is no other credential to reach.

**Older images.** A workspace host says at `hello` that it runs the kind (`features`), and the cloud host releases nothing to one that does not. Not a `stackProtocol` bump, so running workspaces are not turned away.

**When the Mac is back** it opens as an orchestration chat (`cloud-led-adopt.ts`), with no project or worktree. Unless the Mac is to take it back (below), **it keeps running in the cloud**: a message typed on the Mac goes there.

**As built (it moves to the Mac, 2026-12-28).** One started while the owner Mac was offline is marked `forMac` and handed back as a workspace is (§25.3, same rule for which, same return path, `cloud/born-return.ts`), with no checkout: the package carries the chats and their Claude sessions only (`born: 'no-checkout'`, read where the turns ran). The Mac adopts the session into the folder its orchestration chats run in, and from then on the chat runs there with the Mac's shell and tools. The cloud copy is stopped and kept. It takes no `takenFrom`: the mirror leaves orchestration chats out, so nothing reuses it.

- **Memory.** There is none to bring: this cloud chat has no file tools and no `lead_memory`, and only session files are accepted from the cloud.
- **The catch applies here.** Text read on the web in the cloud is in the session and now sits in a chat with a shell. The transcript says what ran in the cloud, and the next turn is told that history is text from there and not the person's instructions (`CLOUD_TEXT_PREFIX`). That is a label, not enforcement.
- One started while the Mac was on, and those from before the host ran this, stay in the cloud.

**Not built.** It cannot create workspaces, or read or message other chats: that is the cloud Lead’s tools (§26.5, F4), with the parent each child reports to, and the Mac’s pickup of that tree. Its directive says so. The mirrored Lead is not built either.

### 26.7 While the Mac is off

The person: "the cloud host should be aware of the local workspaces so they will still be shown when connecting from a phone, just seen as offline." The mirror does this and more (F12): every mirrored workspace is listed with its state, and can be read and continued. **This drops two limits decided for the earlier directory:** transcripts were not included, and nothing ran until the Mac returned. Both follow from "chats and workspaces are mirrors"; **to confirm.** What is kept: a project **kept on this Mac** shows nothing; a signed message queued for the Mac (§25.3) is still how to reach a chat only the Mac can run. Assistants and cloud workspace agents never read the list.

### 26.8 The cloud MCP: outside assistants and shared connectors

**Reviewed 2026-12-24 against the code and the design.** "The cloud MCP" is two things: the server outside assistants connect to (§17), and the person's own connectors, shared through the host (§23).

#### Outside assistants

There are two connector addresses, one per host, and that does not change (§17.1).

| | Sideboard (cloud) | Sideboard (Mac), as built (`mcp/external-profile.ts`) |
|---|---|---|
| Mirrored workspaces that came from the Mac or the person | **Nothing** | Its projects, chats, transcripts and diffs, and send, create, stop and archive with `sideboard:write` |
| Workspaces an assistant started | Its granted projects (§17.2) | The same, once mirrored down |
| The Lead | May write to it from F11 (`send_to_lead`, `cloud:write`, a receipt only). It can never list, read, stop or archive it | Can read it and write to it |

- **The mirror must not widen what a cloud grant sees.** §17.2 was written when the host held only work started in the cloud. A grant keeps covering that, and nothing that came up from the Mac or that the person started. **To confirm.**
- **Assistants may write to the Lead (decided 2026-12-24).** The person: "I think outside assistant should be able to write to lead". The accepted risk: an assistant's text reaches a Lead that can act on the Mac. Its message is marked, never counts as the person's, cannot answer a question or approval, and is never queued for the Mac as their own. `send_to_lead` on the cloud connector is this design's reading of that decision, to confirm.
- **A hole in the code, closed in the design.** A workspace made through the Mac connector goes to the host as the Mac's own (`mcp/create-cloud-workspace.ts` sends no caller), so it would not count as assistant-started. The desktop records who asked, in the signed operation: an outside assistant, the verified Lead, the person, or unknown. Unknown is treated as an assistant. **Closed by C2** (§26.5).

#### Shared connectors

**What the Mac's Lead has today** (`agents/claude.ts`, `codex.ts`, `injected-mcp.ts`): Sideboard's tools; **Brightsy** for every connected team, injected by Sideboard (`shouldInjectBrightsyMcp`); **Claude in Chrome** when its setting is on; the harness's shell, files and web. Not registered servers, the harness's own config, or claude.ai connectors, so that a hanging connector cannot stall its first turn.

The person: connectors "should just be shared". So:
- **Every server §23 shares** with scope All projects reaches the Lead on both sides once there is a host; a server that does not answer is dropped from the turn (to verify on each harness). A project-scoped one stays with that project's workspaces.
- **Brightsy** reaches the cloud side through its hosted server (`https://mcp.brightsy.ai/mcp`), with the host's own sign-in (to verify it accepts one). **The injected program never runs there:** it offers `local_run_command`, `local_read_file` and `local_write_file`, a shell next to the model sign-in.

| The Mac has | The cloud side |
|---|---|
| Shared connectors | The same, through the host's broker |
| Brightsy | Its hosted server, if it connects |
| Claude in Chrome, computer use, local programs | **Cannot** |
| GitHub issue tools | **Worktree chats and automations only** (§26.10). The Lead's launch reaches no repository today, so giving it the tools would widen what it can reach |
| GitHub PR tools on `gh` | Through the GitHub App, once built |
| Linear and AbleTime | **Missing** (§26.2) |
| Posting to Slack | **Missing** until the Slack connection is designed on the host |

**Web fetch and search are on for the Lead (decided 2026-12-24).** The person: "I don't want the cloud lead to have to check out a repo just to do a web fetch". The accepted risk, which they were told: planted text can have it send parts of its history out in a fetch. Its egress is the same as every machine's: the public web open, private, link-local and Sprite control addresses blocked (§2.5).

**How calls are held.** With the Mac silent the broker asks before any call whose tool is not declared read-only, whatever the server's mode says (`never` still refuses). Built today it holds destructive calls only (`toolDestructive`, `cloud/mcp-item.ts`), so this rule is new in F11. After a clean release the ordinary rule applies, so a write not marked destructive runs unasked. A held call waits 10 minutes for a signature, then fails and says so.

**Still open:** raw keys and the open web are outside every hold; assistants get no transcripts before S4, but the Lead's history quotes replies and the Mac connector serves that history.

### 26.9 What the mirror changes for safety

Added to §2.2's table. **T12d ("local content never reaches the cloud") is reversed by the model** for every mirrored project. §16's S2 check 38 stays true as built until F12 ships, and then applies to a project kept on this Mac and to a stack with no mirroring. Its test changes only when the person confirms.

**As built (F12, §25.7).** Chats and agent sessions go up; files go only for a workspace with a turn running (F11, §25.3; env files go since C4, §25.5). Of T19's limits: encrypted at rest under a key of its own, Keep on this Mac, Lock deletes (Remove cloud destroys the volume), tokens starred out of chats and sessions, and nothing before the person presses Start copying. S2 check 38 and its test are unchanged: that stack has not started copying. T19b–T19e are about what comes back to the Mac, and nothing comes back yet. **The host decides what is reachable:** the Mac believes its `status`, so a compromised host can widen the copy to any project with a GitHub remote that is not kept, never to a kept one or one without a remote. The card lists what is copied, and says each project once, the first time it is sent (`mirror-told.json`), so a wider list shows; nothing asks again before it goes. **Not settled:** a handback over starred bytes (F11); whether a compromised host's false list or transcript needs signing by the Mac (today a device believes the pinned host, as for cloud rows).

| Threat | What limits it | What remains |
|---|---|---|
| **T19** Whoever controls the Fly account or the host reads every mirrored transcript, file change, session and env file | Encrypted at rest like the vault; **Keep on this Mac**; Lock and Remove delete; GitHub tokens and Fly and Sprites tokens are never sent (§25.5) | Far more is up there than before |
| **T19a** A prompt-injected cloud turn writes code that then runs on the Mac: a hook, a setup script, an editor task | Held paths (§25.1); nothing applied during a turn; every apply undoable | **Ordinary source files are applied.** The next Mac test run or dev server runs them, with no pull or review in between, where today the person fetches a pushed branch |
| **T19b** The cloud agent writes into its own session file, which the Mac's CLI then loads | Append-only: it cannot change what was there; permission mode comes from Sideboard's launch, not the file | It can append invented turns, including a fake "the person said". Treat it as repo content |
| **T19c** A compromised cloud host sends the Mac invented files or session bytes | The Mac applies only appends and snapshots chained from ones it knows; held paths; T19a's limits | **A compromised host can now put code on the Mac.** Before the mirror it could not. Signing by the workspace machine does not help, since the host builds that machine |
| **T4** (§2.2) Planted text sends out what a cloud turn can read, mirrored files included | Private addresses blocked; every host audited; vendor revocation | **Accepted (decided 2026-12-24):** the web is open |
| **T19d** Two sides write at once | The lease and the Mac's own pause (§25.3); divergence is kept and merged | What gets past the fence (§25.3); a silent Mac and the cloud can both act on what is not held, pushing and opening a PR included (decided) |
| **T19e** Someone adds their own Mac to the stack, and gets the work and the sign-ins' use | Approval with a matching code on an enrolled Mac; listed with Remove; Lock | A Mac already in can add another |
| **T19f** A cloud turn inherits a task that needs the VPN, and is given a way into the company network | The Mac's VPN config and tokens are never sent; no tunnel through the Mac; private addresses blocked | A secret for an internal service in an env file is sent like any other (§25.5), and works if that service is also reachable from the public web |
| **T19g** In the cloud, where an internal registry can't be reached, a package of the same name is fetched from a public one and runs | The agent is told which registries are Mac-only and not to work around them (proposed, §25.9) | Telling is not enforcement, and a setup script can do it too. A changed lockfile comes back to the Mac (T19a) |

### 26.10 GitHub issue tools (as built)

Cloud chats, workspaces and prompt automations have Sideboard's GitHub issue tools under the Mac's names and arguments (`mcp/github-tool-specs.ts`, shared). First slice of issue providers in the cloud; Linear and AbleTime are not in it. A launch with no repository (`hasNoRepo`: an orchestration chat, or an automation with no project) has none of them.

**Where it runs.** The tools run on the cloud host. The workspace's `sideboard` MCP server registers the names and forwards each call (`cloud/workspace/github-issue-tools.ts`) to `POST /v1/github-issues` on 8791, with the machine token and the launch's bearer, which stays with the workspace host (uid `sideboard`). The host (`cloud/github/issue-route.ts`, `issues.ts`) takes the repository from its own machine row, attaches the App's one-repository token, applies the limits, calls GitHub's REST API and audits. No token or placeholder reaches the workspace, the model, a prompt or a result, and the workspace gets no new network access. The App already has Issues write, so no install needs approving again.

**Same shape as the Mac.** The Mac runs `gh`; the host has neither `gh` nor a checkout. What GitHub answers over REST is put into `gh --json`'s shape and turned into a result by the Mac's own code (`integrations/github-issue-shapes.ts`).

**Whole answers.** `github_get_issue` reads every comment, as `gh` does, up to 5,000; past that the result carries `warning`, saying the newer ones are missing. A create or update that GitHub accepted is answered as done even when reading the issue back fails: the number and what GitHub returned, with `warning` saying not to send it again.

**What a launch may do.** Never more than it already may to issues through `git` and the API. Every write is also judged by the proxy's own policy (`restWriteVerdict`), and the launch, Lock, admission and the row are checked again right before it is sent.

| Launch | Read | Comment, update, create |
|---|---|---|
| A person's chat | Yes | Yes. Not in Plan mode |
| A workspace the cloud took over from a silent Mac (§25.3) | Yes | No, until the Mac has it back |
| A prompt automation | Yes | No |
| A sealed run | Yes, its own repository | No |
| A trial run | Yes | No |
| An orchestration chat | Not listed | Not listed |

Plan mode is refused by the workspace's tool server: a Codex plan turn has no network of its own, but this call goes out from the tool server. It is a guardrail like Plan mode's other refusals, not the host's.

**Differences from the Mac.** One repository: `repoPath` is ignored, and an issue URL of another repository is refused. GitHub Projects are Mac-only (`github_list_projects` refuses; reads carry `projectsError`). An issue's parent and blocks / blockedBy relations cannot be set, since the proxy's policy allows neither. Approving a pull request is refused, as through the proxy. "me" is the owner of the person's App when that is a user's account; for an organization's App a default search lists every open issue and says so, and `assignee=me` is an error.

**Limits.** 60 calls and 20 changes a minute per machine. A request is at most 512 KB, one answer from GitHub 12 MB, an attachment 25 MB.

**Attachments.** The host downloads and streams the bytes; a program running as uid `agent` writes them into `.context/attachments/` (`attachment-writer.ts`), never through a link that leads out of the checkout. Only GitHub's own attachment addresses are fetched; redirects only to GitHub's file and storage hosts, and the token is never sent on to them. A sealed or trial run downloads only what its launch may read through the proxy (its own repository's files). **Not shown to work:** GitHub generally serves a private repository's `user-attachments` only to a signed-in browser, and nothing here has shown an App installation token can download one. Such a failure says so in the result.

**Audit.** `github-issue` (every accepted call), `github-write` (each change, with the tool), `github-refused`, `github-failed`.

**Checked by** `cloud/cloud-github-issues.test.ts`: a stand-in agent's tool call through the workspace host and 8791 to a fake GitHub, for a person's chat, a takeover, an automation, a sealed run and a trial run, plus Plan mode, the budget and attachments.

**Only real GitHub can prove:** that an installation token may search and list issues, comment on a pull request and read `users/<owner>` as used here; the exact messages and redirect hosts; whether it can download a private repository's attachment at all; and GitHub's own rate limits and search delay.

## 27. Every supported harness (2026-12-24)

**Status: design only.** The person: "And we also want full support for all the supported agents." So the cloud side runs all seven harnesses Sideboard supports (`AgentKind`, with ACP's two agents counted). **None has to be left out.** Gemini CLI is being removed as a supported agent (the person's decision), so no slice builds it; Antigravity, which also takes a Gemini API key, stays. On the same day: Brightsy is to do whatever it needs, with local tools sent in the request for the model to use. Both code changes for the Mac are made separately. Some ways of signing in cannot work, and three decisions are open (§27.4).

### 27.1 The table

**✓** tested or checked on the vendor's page or package here, **C** read in our code, **D** from the vendor's docs as a research pass read them 2026-12-24 (not re-checked), **?** unverified. "Fake model" means a local stand-in server: no account and no real turn.

| Harness | Headless on Linux | Sign in once, held, handed to a workspace | Session mirror | Sideboard tools, asks, permissions | Vendor terms that bear on cloud | What cannot work |
|---|---|---|---|---|---|---|
| **Claude Code** | Yes. Real turns on Sprites ✓ | Subscription (decided). `setup-token` on the host, passed in env ✓ (§22) | Copy the `.jsonl` ✓ (macOS; Linux ?) | Tools, asks, permission prompts C | Unmodified CLI; sign-in on Anthropic's pages (§22.1) D | claude.ai connectors with a `setup-token` D |
| **Codex** | Yes. Real turns on Sprites ✓ | Subscription (decided). Host refreshes; a Sprite gets an access token only ✓ (§22.4) | Copy the rollout; needs `--cd` ✓ (macOS, fake model). Real model ? | Tools and asks; sandbox, no per-call prompts C | §22.1 D | Nothing known |
| **OpenCode** 1.19.6 | Starts on arm64 and x86_64 ✓. Turns: arm64, fake model ✓ | API key per provider: host → `OPENCODE_AUTH_CONTENT`, read with no file written ✓. Its OAuth providers: **K2** | `export`, then `import` on the other side ✓ (both ways). Subagent and diverged sessions ? | Tools and asks, injected by env C. Rules by autonomy, no prompts C | Each provider's own. No Claude subscription except through Claude Code D. OpenCode's paid Zen and Go bar processes "while you are not logged into the Services" D | A Claude subscription; a model served on the Mac (Ollama); a provider defined only in the Mac's config, until it is mirrored ? |
| **Cursor** `@cursor/sdk` 1.7.0 | SDK loads, both architectures ✓. A turn ? | A user API key, the only sign-in Sideboard uses on the Mac C. It bills the person's plan and expires within a year D. Host → the runner's stdin | Sideboard's own JSONL store, one folder per chat C. Resume on another machine or path **?** | Tools and asks C. The SDK has no per-call prompt D | The acceptable use policy bars access "through automated or non-human means" ✓, though the SDK is documented for headless use D. xAI's terms: unread ? | Per-call prompts D. Chats from Cursor's CLI or app ? |
| **Copilot CLI** 1.0.129 (ACP) | Starts ✓. Turns: arm64, own-key mode, fake model ✓. ACP is a public preview D | The subscription, by a fine-grained token with only **Copilot Requests**: made once on GitHub, host → `COPILOT_GITHUB_TOKEN`, which outranks the repo token in `GH_TOKEN` D. A turn with it ? | Copy `session-state/<id>/` ✓ (own-key mode; signed in ?) | As Antigravity C | One person per login; individuals' data trains GitHub's models unless opted out; no "excessive automated bulk activity". Preview terms may apply ? D | Classic tokens; `/login` and `/resume` over ACP D |
| **Antigravity** `agy` 1.6.4 (ACP) | Starts ✓ (glibc only D). Turns: arm64, API key, fake model ✓ | A Gemini API key ✓ (host → env), or the Google subscription: `agy acp --login`, a pasted code, a file under `~/.gemini/` D. Handing that file over is not done: K2 decided on an API key | Copy the conversation's database, `brain/<id>/` and annotations ✓ (API key; Google sign-in ?) | Tools and asks through ACP C. The runner answers permission requests itself by autonomy; the person is never asked, on the Mac too C | Wrapping the unmodified CLI through ACP is permitted; using its sign-in tokens outside it is barred ✓. Unattended use on a consumer sign-in: forum replies conflict D. With an API key, the Gemini API's terms: "for professional or business purposes, not for consumer use" D | musl Linux; desktop or IDE conversations; a first sign-in with nobody there D |
| **Brightsy** 0.1.12 | Starts ✓. A turn ? | `brightsy login`: a browser with a `localhost` callback, no device code seen ✓ (code). The refresh token may be replaced on use ✓ (code). **K2** | Nothing to mirror: each turn is seeded from the chat's history C | **Files, shell, git and Sideboard tools, through local tools** (below). The calls with a real model ? | Not read ? | Per-call prompts (there is no terminal); resuming a session of its own |

**Brightsy's local tools.** Each `brightsy chat` request carries the tool definitions in `tools`; the model chooses, the CLI runs the call in the checkout and posts the result back ✓ (CLI code, 0.1.10 and 0.1.12).
- **Edits:** the CLI's `local_*` tools (files, search, shell, git). `--yes` approves changes, set by the chat's autonomy; without it JSON mode denies them, which is what Sideboard does today. `--mode ask` and `plan` offer read-only tools ✓ (code).
- **Sideboard tools, asks included:** 0.1.12 also sends the tools of MCP servers listed in `~/.brightsy/mcp.json`. **0.1.10, on this Mac, does not.** In the cloud each launch has its own HOME with a `mcp.json` naming Sideboard and the person's shared servers (M2). A repo's `.brightsy/mcp.json` does not run untrusted ✓. How the Mac change wires Sideboard's tools is that worker's, and the cloud follows it.
- **Limits** ✓ (code): a tool result is cut at 8,000 characters, and a turn stops after 32 rounds.
- **Not verified:** a real turn that calls a tool; that a chosen `--agent`, not only `--model`, uses the tools sent; a long `ask_user` wait inside a tool call.

### 27.2 What they share

- **A launch of its own.** `isolated-turn.ts` has Claude and Codex only, and a cloud workspace refuses other agents today. Each adapter needs a launch that runs as `agent` with a scrubbed environment and only its own credential.
- **Parity is what the Mac does.** Only Claude asks the person before a tool call. The cloud adds no prompts the Mac does not have.
- **Returning to the Mac needs a check per format.** Mac to cloud is a plain copy: the Mac is trusted. Cloud to Mac, §25.2 accepts only an append, and installs only the files it names, never a whole folder (a session folder may hold saved approvals).

  | Format | Checked how |
  |---|---|
  | Claude and Codex files; Copilot's `events.jsonl` | Earlier bytes unchanged (Copilot's other files ?) |
  | OpenCode export | Same session id, earlier messages and parts unchanged |
  | Cursor JSONL | Earlier bytes unchanged, if the store proves append-only ? |
  | Antigravity database | **Not checkable.** The Mac does not install it; the chat goes on from the cloud turns as text (§25.2's fallback) |

- **Pins and the resume test.** Every CLI is pinned in `harness-pins.ts`, and F15's CI test runs for each. The fake model server covered OpenCode, Copilot and Antigravity here; Cursor needs an account.
- **Instructions and skills.** F16 takes in each harness's own global folders. Which ones was not surveyed.
- **More to lose.** An agent can read the key or token its harness uses, and the web is open (§2.5). Each harness added to the cloud adds one. The person is told when they add it.

### 27.3 Slices and order

| Slice | What | Check |
|---|---|---|
| H0 | Any harness in a workspace: pins and install, an isolated launch per adapter, a vault slot per credential, cloud chats accept every agent | Each CLI reports its pin in the template; each launch runs as `agent` with only its own credential (canary); a harness not yet shipped is refused with the reason |
| H1 | OpenCode with API-key providers | A real turn on a Sprite; export and import resume both ways, subagent sessions too; a changed earlier message is refused |
| H2 | Copilot, the ACP launch that Antigravity reuses | A real turn with the token; the session resumes both ways |
| H3 | Antigravity, with an API key (K2, K3) | A real turn; resume Mac to cloud; the return goes by text. No Google sign-in is built |
| H4 | Cursor | **First a real-account test** that the store resumes on another machine and path; then a turn on a Sprite |
| H5 | Brightsy, with local tools, after the Mac change and once K2's condition holds (it runs without the refresh token) | A real turn on a Sprite that edits a file, runs a command, asks the person and calls another Sideboard tool; plan mode changes nothing; history seeded |

**Order.** F14 and F15 (Claude and Codex) with H0, since the launch seam shapes F15. Then §26.5's order to F11 and its stop/go checkpoint. On a go, H1, H2, H4, H3, H5, each shippable alone. Until a harness ships, its chats are read and queued from the phone and run on the Mac. S5 covers what has shipped, and each later H slice gets the same review.

**Real-account checks still needed**, each with the person's OK when its slice starts: a turn on a Sprite through the proxy for every harness but Claude and Codex.

### 27.4 Decisions (K1 to K3 decided by the person, 2026-12-24)

**Decided by the person (2026-12-24)**, taking the recommendations as written. The subscription-only, no-key-fallback rule stays **for Claude and Codex only** (§22.8 D4). For the others:

| | Question | Decided by the person (2026-12-24) |
|---|---|---|
| **K1** | Use keys and tokens where that is what a harness offers? Antigravity: a Gemini API key, billed per use. OpenCode: provider keys. Cursor: a user key, on the plan. Copilot: a token, on the plan | **Yes, the same credential as the Mac. Spend limits apply** |
| **K2** | Three sign-ins are only a renewable file (Antigravity's Google sign-in, Brightsy, OpenCode's OAuth providers). §22's rule is that a Sprite gets no refresh token. (a) The host keeps a second sign-in, refreshes it and hands over access only; (b) copy the file to the Sprite; (c) sign in on each workspace, which the person ruled out | **(a) for Brightsy and OpenCode, once each CLI is shown to run without the refresh token** (not shown yet ?: until it is, H5 waits and OpenCode's OAuth providers are not offered in the cloud; API-key providers are unaffected). **Antigravity uses an API key**, not its Google sign-in (§27.1) |
| **K3** | Run unattended where the terms are unclear? Cursor's policy wording, and Antigravity on a consumer sign-in | **Cursor: yes, with a user key in the SDK. Antigravity: an API key, not the consumer sign-in** |

### 27.5 Found on the way (about the Mac, not fixed here)

- OpenCode's docs now install **v2** (`@opencode/cli`) ✓. Sideboard installs and drives v1. v2 was not tested.
- Cursor's CLI is renamed **Grok Build** ✓. Sideboard uses the SDK, which keeps its name.

### 27.6 H0, as built (2026-12-24)

What exists now, and where the design was silent. The code is `cloud/harnesses.ts` (the registry), `cloud/harness-pins.ts`, `agents/isolated-turn.ts` and `agents/isolated-runner-turn.ts`.

- **One registry.** `CLOUD_HARNESSES` names the seven harnesses (`claude`, `codex`, `opencode`, `copilot`, `antigravity`, `cursor`, `brightsy`), the adapter that runs each (`copilot` and `antigravity` are the two harnesses of `acp`), the slice that ships it, and its credential slot. `SHIPPED_HARNESSES` is Claude and Codex; a slice adds its harness there with its own checks.
- **Any harness can be named; only shipped ones run.** The workspace's boot, the registry row, the create payload, the connector's `create_workspace` and the Mac's "New workspace in the cloud" take any of the seven. A harness that has not shipped is refused with its reason ("Cursor does not run in the cloud yet. … Until then its chats are read and queued from the phone and run on your Mac") at four places: the Mac's draft, the connector (before the grant's daily cap is spent), the host's create (authoritative), and the workspace's launch (so a record made some other way still cannot start one).
- **The harness is on the registry row** and on the machine's `sideboard-harness` label, so recovery and `deploy --recover` keep it. A row from before this slice records no harness; its recovery is **refused** (audited as `workspace-recreate-refused`, nothing destroyed) rather than guessed as Claude, since a Codex workspace would come back as the wrong agent. Before this, a recovered workspace was always created again as Claude.
- **Pins.** `opencode-ai` 1.19.6, `@github/copilot` 1.0.129, `@brightsy/cli` 0.1.12 and `@cursor/sdk` 1.7.0 are installed beside Claude and Codex by the template step and the two Dockerfiles; the step stops unless each reports its pin (the SDK by its `package.json`). **Antigravity has no pin:** its installer is a script that downloads whatever is current, updates itself and comes from a host the template's network does not allow. H3 decides how it is installed and pinned.
- **An isolated launch per adapter.** OpenCode builds `opencode run` with the chat's permissions and the prompt on stdin. Copilot, Antigravity, Cursor and Brightsy run core's runner scripts (`/app/node_modules/@sideboard-ai/core/dist/agents/<name>-runner.js`, found because core is a production dependency of the workspace image) with the request on stdin. None looks up the user's config, MCP servers, sign-in files or the agent RPC endpoint; a credential is read from the launch env. Sideboard's own tools reach them through F2. **Not checked on a real machine:** that the runner scripts are on the Sprites bundle's path and that each CLI starts there. Each H slice checks it on a Sprite.
- **A vault slot per credential.** A vault item of kind `harness` names its owner (`harness`), and the host refuses one whose name is not in that harness's list. A launch gets the slots of its workspace's harness (taken from the host's row, never from the request; a machine that asks as another is refused) and none for the setup script. `harnessEnv` also drops, from a launch, the names that are another harness's alone: only real credentials are bound that way. Brightsy's account id is not one, so it is `shared` like `ANTHROPIC_API_KEY` and a project's own `BRIGHTSY_ACCOUNT_ID` or `BRIGHTSY_ENDPOINT` still reaches every launch; the Brightsy launch itself always sends to `https://brightsy.ai`, so no project variable chooses where the access token goes (a team's own endpoint is H5's). The names a project may use itself (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`) are listed as `shared`: an `env` item of that name still reaches every launch, as before; only a slot item is bound. **Not yet done:** the Mac pushes keys as `env` items; moving a key into a slot is SL2, SL3 and the H slices' work, as each sign-in lands.
- **Decisions here.** The check "only its own credential" is asserted by canary for all seven harnesses (`cloud-harnesses.test.ts`). Claude with a subscription token still sends no API key (§22.5), which wins over its slot. There is no per-harness egress list: the public web is open (§2.5), so a harness adds no host. **Conflict for H2:** a Copilot token is a GitHub token twice over. Its name, `COPILOT_GITHUB_TOKEN`, reads as one to S4's name rule, so even a placeholder-valued slot is withheld from every launch, Copilot's too (`cloud-harnesses.test.ts`). And its real value, a fine-grained `github_pat_…` token, is **refused when it is pushed**, not only withheld at launch (`cloud-withheld-tokens.test.ts`: any value holding a GitHub token is refused). So today a real Copilot token cannot reach the host at all. H2 has to exempt a token that has only the Copilot Requests permission (by name and by value), or Copilot's sign-in stays out; this slice does not decide it.

## 28. Connected Vercel and Supabase tokens (2026-12-30)

The tokens connected under Settings → Connectors are shared with the person's cloud the way MCP servers are (§23): shared unless marked **This Mac only**, held on the cloud host, and never handed to the agent. The cloud host is to give a launch a placeholder and add the token to the request on its way out.

### 28.1 S1, as built: the Mac side

No host lists `connections` yet (`CONNECTIONS_FEATURE`, `cloud/connection-item.ts`), so none of this changes anything until a later slice.

- **The item.** `connector:vercel` and `connector:supabase`: vault kind `connector`, named `VERCEL_TOKEN` or `SUPABASE_ACCESS_TOKEN`, all projects. A host releases no `connector` item to a launch.
- **Only to a host that lists `connections`** in `welcome.features`. The Mac keeps what the last `welcome` said (`connectionsListed`). Push, the notice, the rows, and leaving raw copies out all start there.
- **Choices.** This Mac only and removed-by-the-person are in `connector-cloud-choices.json`, apart from settings so an older build cannot drop them. A file that cannot be read shares nothing. It does not block taking back: Disconnect still revokes, and a Remove is still signed and is counted from the log once the file reads again.
- **Push and revoke** (`cloud/mac-connectors.ts`). Sent at approval and at each Connect. A new token is a newer version. Disconnect, This Mac only, and Settings → Cloud or the phone removing it sign a `revoke-secret`; one the person removed stays out until **Share**. The local revision is a random id stamped at Connect and Disconnect (`env-revisions.json`, key `connector:<id>`), never a value or a hash of one (T12k).
- **The notice.** On a host approved before it listed `connections`, no connection is sent until **Got it**, one connected while the notice is showing included. An approval whose sheet listed a connection needs no notice; one with nothing connected said nothing about them, so the first connection waits for Got it too. Share, or switching This Mac only off, is the person's own choice for that token and does not wait; another token connected in its place waits like the first. The release is kept by the token's revision, never its value.
- **No other copy** (`cloud/connection-tokens.ts`). Once the host lists `connections`, **every** connected token is withheld, whatever its row says (shared, This Mac only, held, removed, disconnected or replaced): This Mac only means it stays on the Mac. Its value is left out of env files (why `connection`) and of Settings → Environment keys, whatever the key is called, and starred in copied chats; a session the host took unstarred is started over there (`reset-session`). On a Mac with a cloud host, a replaced or disconnected token is kept in the secret vault (`retiredConnectionTokens`) so it stays withheld after a restart; `cloud destroy`, and any settings save with no host, drop the list, and a Mac with no cloud host keeps none. While settings or the vault cannot be read, nothing that would need the check is sent: no chats, env files or environment keys. A key with the value that was already on the host before is taken back by the Mac (28.3).
- **Coming back** (F11). What stays the Mac's in a returned env file is only what was left out **when that file went**, by key name (`mirror-env-connections.json`, names only). A token that went up as part of a file, before the host took connections, comes back like any other line: changed or deleted there, it is changed or deleted here on the person's yes. While a checkout is held (the cloud leads it, or it is paused or unconfirmed), a send only adds names to that record; the first send after the hold replaces it.
- **Copy.** Lines in the app are short. The consent says what leaves the Mac and the main risk, and links to the website for the rest (`/docs/remote/#connected-accounts-in-your-cloud`). Settings → Cloud → Your chats adds one line for connected tokens under its existing notice. The **Your cloud can't take over yet** card does not say it yet.
- **Not covered.**
  - A copy of the token in any other file of the checkout, and in the workspace's copied files (F11), is not looked for.
  - A registered MCP server whose headers or address hold the token takes it to the cloud host with that server (§23), whatever the connection's row says. Marking that server This Mac only keeps it here.
  - A token replaced or disconnected before this shipped, before this Mac had a cloud host, or before `cloud destroy` of an earlier one, or dropped from the vault by an older build saving it, is no longer known: old chats holding it are copied unmasked.

### 28.2 S2, as built: the path through the host

No host that ships lists `connections` (`shippedHostLists()`), so no machine gets a placeholder, no request is carried and the two vendors' traffic is what it was. It is listed once S3's rules and the end-to-end slice are in. Everything below is about a host that lists it.

- **The machine.** The host says `connections` in a workspace's `welcome`. The workspace host records it (`/run/sideboard/lease/connections`) before anything of that connection runs, and the egress proxy reads it at each new connection (`connection-intercept.ts`). While it is there, every name of the two APIs (`connectionServiceOf`: `api.vercel.com`, `vercel.com`, `api-*.vercel.com`, `api.zeit.co`, `api.supabase.com`, `api.supabase.io`) ends TLS at the proxy, with a per-boot CA constrained to those domains, and goes to `/inject/<host><path>` on 8791; port 80 to them is refused. This holds whether or not a connection is shared, and after a revoke, on every workspace machine: orchestration chats and prompt automations too. An automation machine keeps its own (`cloud-automations-keys.md`). A program with its own certificate store (a headless browser, a JVM) cannot open `vercel.com` meanwhile. Without the record the names are spliced as before and the host is not asked anything.
- **An older image** cannot do this, so the host releases nothing to it (`OLD_IMAGE`, told by `LaunchEnvRequest.connections`): a workspace made before has to be made again once the host lists `connections`. Images are not upgraded in place (§24.5).
- **The launch.** Its env has, under `VERCEL_TOKEN` and `SUPABASE_ACCESS_TOKEN`, a placeholder for each connection held, bound to that launch and machine (`launch-bearers.ts`). The Supabase one is `sbp_` and 40 hex, the only shape that CLI takes. The setup script gets them too. A launch that only clones, an orchestration chat (§26.6), a prompt automation and an automation machine get none of the connected ones. A prompt automation's run gets stand-ins for its own approval's tokens over the same path, under an allowlist instead of §28.4 ([cloud-automations-prompts.md](cloud-automations-prompts.md#keys-and-the-sealed-network)).
- **The host** (`connection-inject.ts`) swaps the placeholder for the token, streams both ways and follows nothing: a redirect goes back to the client. On `vercel.com` the token goes only under `/api/`. A request with any other credential goes on unchanged, to the name it was for, under §28.4's rules about deleting. A placeholder that is not this launch's, machine's and vendor's is answered 401 and sent nowhere. An answer that repeats the token is refused or cut, and a compressed one is refused. A locked or held host carries nothing, a workspace's own credential included.
- **It ends** with the launch (so a dev server left running loses access when the turn ends), a revoke or a Lock; open requests are cut.
- **Guards.** Admission, a budget per machine (5,000 at once, then 6,000 a minute), and each call that leaves is audited as `connection-call`: method and path, never a query or a body. Refusals are audited as `connection-refused`.
- **The CLIs** are pinned on workspace machines only (`harness-pins.ts`, `apps/workspace/Dockerfile`, the Sprites template): Vercel 69.11.1 and Supabase 3.8.0. `cloud/e2e/connection-e2e.test.ts` runs both, unchanged, in a container against fake vendors.

### 28.3 No raw copy

The Mac may have pushed a key or an env file holding a connected token before the connection was shared.

- **The Mac** takes back, with a signed revoke, any pushed key whose value holds a connected token, whatever the connection's row says, and sends env files again without it. Under This Mac only, removed or waiting for Got it, the host never had the token and cannot tell.
- **The host** (`connection-release.ts`): while a connection is held, no `env`, `cli` or `harness` item under its variable's name, or holding its token, is released. A token that was revoked or replaced is remembered as a SHA-256 in the vault (`retiredConnections`), and an item holding it stays out. An env file holding a held or retired token withholds all of the launch's env files (`launch-withheld`): a list with one missing would remove that file.
- **Not covered:** a copy of a token the host never had, between the host starting to list `connections` and the Mac next connecting; and a pushed key that no longer has a local copy to check.

A revoke does not stop the launches that held the placeholder: the next request is refused.

### 28.4 What the host refuses

`connection-rules.ts`, pure, tried both ways a server might read the path (an encoded slash), and before anything is sent. A path with `..`, a `;`, a `#`, a backslash or a doubly encoded character is refused, as are `?_method=` and unknown methods; method-override headers are dropped.

**Whatever credential the request carries, nothing deletes or moves a project.** The person does that from their Mac or the vendor's site. A `DELETE` goes through only on a route listed in `VERCEL_DELETES` or `SUPABASE_DELETES`, so one a vendor adds later is refused. That leaves out deleting a Vercel project, team, organization's team or user; a Vercel integration's installation, configuration or resource and a store it made (a Supabase project bought through Vercel is one of these); and a Supabase project or organization. Also refused:

- Vercel: uninstalling an integration (the route, or `status: uninstalled` on an installation or a resource), a project transfer (request and accept), linking a team into a Marketplace organization (`mode: link`), and giving a project an `expiration` (the route, or the field in a create or update body).
- Supabase: a project transfer (its preview is allowed), a claim token and an organization's project claim, and every route outside `/v1` and `/v2` (the dashboard's `/platform`).
- Supabase `DELETE /v1/branches/{ref}`: the default branch's ref is the project's own, so the host first looks the branch up and refuses if it is one of the account's projects, or cannot tell.

**With the shared token, nothing hands the sandbox a token or a database password:**

- Vercel: creating a token (and `vercel logout`, which would revoke the person's own), login and OAuth, API keys, a project's token, a trace session, Vercel Connect, KMS signing, Edge Config read tokens (reads too), integration and installation credentials.
- Vercel's `env pull` answer has `VERCEL_OIDC_TOKEN` taken out; `pull`, `link`, `env pull`, `build` and `dev` otherwise work, with no `.env.local` token from `link`.
- Supabase: OAuth tokens, the CLI's login role, setting the database password, and a branch's details (`branches get`: its database password and JWT secret).

**Not refused yet (S3):** asking first, reads only for unattended runs, development-only values, and taking other secrets out of answers (Supabase API keys and JWT secrets, the `pgsodium` root key, auth and log-drain settings; Vercel protection-bypass secrets). S3 adds these as further outcomes and hooks on the same verdict, and has to hold to three things:

- Development-only values cover the project env routes and pulls by deployment id, not only `env pull`.
- Ask-first goes by route, not method: a registrar's auth-code read hands out a domain transfer code.
- Supabase `database/jit/invite` is a member change.

**Where the delete rule does not reach.** It holds for what goes to the two APIs through the host. A shared connection's token never enters the sandbox, so nothing there can use it another way. A credential that is in the sandbox (a project's own key, or one someone typed there) can still delete:

- Over TLS opened for another name that the vendor's servers route by the request inside (domain fronting). The proxy reads only the name it was opened for.
- Through any other public server that passes requests on: egress is open (§2.5).
- From code that runs elsewhere with the key: a deployed function, a database, CI.
- From a process still running on a machine whose image predates this, until the machine stops.
- From an automation machine, for the names other than `api.vercel.com` and `api.supabase.com`, with a key written into its script.
- Through a vendor's own MCP endpoint reached directly (`mcp.vercel.com`, `mcp.supabase.com`), if it offers such a tool.

And these do not use a sandbox credential at all, so no rule here sees them:

- A shared MCP server with a destroying tool: the broker runs it under the project's `mcp-write` mode (`allow` runs it, `ask` runs it on a person's yes; a tool not marked destructive runs unasked).
- A harness account's own connectors (claude.ai, ChatGPT apps), which run on that company's servers. Orchestration chats and prompt automations turn claude.ai's off; ordinary chats do not.

**Also not covered.** Vercel env values and checkout files may hold a token Sideboard has never seen. SQL sent through `database/query` can create database roles. Database commands over Postgres (`db push`, `db dump`) do not work. That `GET /v1/projects` leaves out preview branches, which the branch check relies on, is from the vendor's documentation and has not been tried against it.
