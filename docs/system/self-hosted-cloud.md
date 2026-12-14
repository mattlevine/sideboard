# Self-hosted cloud workspaces

**Status: approved 2026-12-14.** Proposed 2026-12-13. The person took every recommendation in §15 (decided 2026-12-14). Code slices start from S1. Nothing here has been deployed or billed.

Product words follow [glossary.md](glossary.md). Related: [architecture.md](architecture.md) (phone remote, MCP over HTTP, the MCP edge), [safety.md](safety.md) (the autonomy dial, secrets), [deploy.md](deploy.md) (Sideboard's relay and edge), [../self-hosted-relay.md](../self-hosted-relay.md).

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

**Addendum, proposed 2026-12-14** (§17–§19):
- **AI assistants with the Mac off.** The cloud host serves its own MCP connector at its own `m-…` address through the edge, with TLS ending on the host. It is off by default. Consent and approvals go to the phone, and a cloud Lead comes later (§17, slice S3b).
- **Information flow.** Each kind of state has one canonical home. The desktop catches up from an append-only journal on the cloud host with cursors, and the Lead gets a digest. Operations made offline wait in an outbox, except approvals, which are never resent (§18).
- **Changes to S1** are listed in §19.

**Security in one paragraph** (details in §2):
- A compromised relay can deny service and see metadata. It cannot receive secrets or act on workspaces.
- A prompt-injected agent reaches one repo and its own project's allowed keys, not the person's whole user account as on a Mac.
- Until slice S4, those keys sit in the agent's environment behind an allowlist, and may persist on the live volume. That is weaker than Claude Code on the web or Codex Cloud, so cloud workspaces stay behind a preview switch until S5. Preview releases only cloud-only, revocable keys, takes no workspace snapshots, and never suspends.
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
| T4 | The harness credential and CLI keys in the agent's env are exfiltrated by prompt injection | **S4** (fix); **S2** (preview mitigations) | S2: default allowlist, cloud-only spend-capped keys, per-project release, preview switch only. S4: placeholders swapped at the proxy, bound to one credential field of one authenticated upstream (§2.5) |
| T4c | Real values from the environment persist: the agent copies them into `/work` or a transcript, or a suspend saves them in memory and on the rootfs | **Accepted for preview (S2–S3)**, with containment; **S2** disables suspend | Workspace snapshots are off in preview, so nothing is snapshotted. Values copied to the live volume or a transcript last until archive, and vendor revocation is the containment. Only keys marked cloud-only and revocable can be released in preview. Suspend is refused while a machine holds any real credential (§2.5) |
| T4b | Exfiltration through an allowed host (gist, issue comment, package publish, model API call) | **Accepted**, narrowed in S4 | An allowlist stops unknown hosts, not misuse of allowed services. S4 limits GitHub to one repo and adds `egress = "none"` |
| T5 | MCP tokens used outside their project, or destructive tools called without a person | **S3** | Per-launch, project-bound bearers; per-server tool lists; `mcp-write` Ask (§2.6) |
| T5b | Tool results carry indirect prompt injection | **Accepted** | Content is untrusted input; the proxy does not clean it |
| T5c | An approval is replayed or reused for another operation (another PR, a moved head, other tool arguments), replayed after a host restart or restore, or the head moves between the proxy's check and GitHub's merge | **S4** (GitHub), **S3** (MCP) | Device-signed approvals cover the exact operation and target and **the host's current boot**, expire after 10 minutes, and are single-use within that boot. Only immediate merges are allowed, and each carries GitHub's own head precondition (§2.5) |
| T6 | The cloud host is compromised or exposed | **S1** | Outbound only, no public ports, vault encrypted at rest, hash-chained audit log copied to clients, "Lock my cloud" (§2.7) |
| T6b | Fly, or anyone with the Fly account, reads the vault and its key | **Accepted** | Any cloud provider can. Recommend 2FA or SSO on Fly and no other org members. KMS on AWS later narrows this |
| T6c | A compromised cloud host ignores "Lock my cloud" | **Accepted** | The relay forgets the device independently, and Lock reports a relay-confirmed disconnect separately from a host-confirmed lock. Containment then rests on the vendor-revocation checklist and rotating the Fly token and vault key |
| T6d | A rollback of the cloud host (an upgrade rollback, a volume snapshot restore, or an attacker with the Fly account) revives a revoked secret, a removed client, a consumed bootstrap secret, a spent nonce, an unlocked state, or used budget | **S1** (design and crash tests); **S5** (verify) | A grow-only revocation log signed by the person's devices, merged by set union, plus a host ledger. Both are copied to the relay and to clients. After every boot the host holds until a client attests freshness, and the relay can only add revocations (§2.7). Accepted gap: a malicious relay plus the revoking device offline can delay a revocation |
| T6e | Snapshots keep data after revoke, archive or Lock, including on a volume that held raw preview credentials before its project moved to S4 (Fly snapshots cannot be deleted on demand, and a deleted volume can be restored from its snapshots) | **S2** | No credential is ever written to a snapshotted volume: launch env stays in memory, and harness logins live in tmpfs. Workspace snapshots are off through S3, then at most one idle-stop snapshot with 1-day retention. Host snapshots hold only the encrypted vault, and rotating the vault key makes them unreadable (§7) |
| T7 | Plan terms for subscription credentials (account action) | **Accepted, non-security**; S2 shows the warning | §8 |
| T8 | A lost phone or Mac keeps access | **S1** | Owner-signed client list; forgetting a device removes it at the cloud host |
| T9 | The router sends one workspace's operations or launch env to another, or a workspace writes or reads data on the cloud host | **S2** | Every forwarded operation and env request is checked against the connection's machine and project. The cloud host stores no workspace data: there is no git or file endpoint on 8791, and recovery uses Fly volume snapshots, not a mirror (§7) |
| T10 | A compromised image or dependency | **S5** (scan); **S1** (pinning) | Image digests pinned per release (S1); image and dependency scan before go-live (S5) |
| T11 | A compromised or malicious assistant (or its vendor account) uses a valid grant | **S3b**; residue **accepted** | Scopes per grant (transcripts off by default), projects per grant, a daily create cap, the stack's `[limits]`, every call audited and attributed, revoke from the phone. **Accepted:** anything inside the granted scope, including asking agents to do harmful work in an allowed repo. The merge, post and destructive-tool gates still need the person |
| T11b | Prompt injection through assistant input, steering an agent or asking it to exfiltrate | **S3b** (gates); **S4** (egress) | Assistant sends go through `Orchestrator.send` and grant nothing. Git-button phrases are not expanded. Approvals need a device signature. Exfiltration is bounded by the workspace's egress rules (§2.5) |
| T11c | Token theft at the edge, or in transit | **S3b** | TLS ends in the cloud host's connector, and the edge sees ciphertext only (check). Tokens are opaque, resource-bound and hashed at rest, with 1-hour access tokens. **Accepted:** theft at the assistant's vendor; revoke is the containment |
| T11d | The connector reaches the vault, or a tool leaks a secret | **S3b** | A separate uid and process, a fixed IPC surface, and no secret-bearing tool. A full tool sweep finds 0 canary hits |
| T11e | A host rollback revives a revoked connector | **S3b** (design); **S5** (verify) | `revoke-connector` is a revocation-log kind, applied in hold before any request is served |
| T11f | An assistant answers an ask or approves a merge for the person | **S3b** | Not possible: answers need an enrolled device's signature, and the connector has no answer tool |
| T11g | The cloud host's public MCP address is a new inbound path to the stack's most trusted machine | **S3b**; **accepted** with the mitigations | Off by default. Outbound-dialed edge tunnel, so still no listener. #566's limits on unauthenticated endpoints. The connector runs in its own process and uid. Counted as a new surface in the S5 review |
| T12 | A client acts on a stale view: it answers an ask already answered elsewhere, approves an outdated head, or sends to an archived chat | **S2** | The host checks, not the client's freshness. The first valid answer wins, approvals are bound to the head and the boot, and sends to archived chats are refused (§18.4) |
| T12b | The relay drops, delays or reorders catch-up pages, or rewrites a cursor | **S1** | Cursors and pages travel inside the E2E channel with per-frame counters. A missing or reordered page closes the session, and resume restarts from the last applied `seq`. **Accepted:** delay, shown as "Last synced" |
| T12c | An approval made while offline is delivered late, or after a host restart | **S1** | Approvals carry the boot nonce and expire after 10 minutes. The outbox never retransmits an approval past either (§18.3) |
| T12d | Mac-local workspace data reaches the cloud host | **S2** | Never sent: local workspaces are not in any cloud operation or in the journal (S2 check 38) |
| T12e | The journal exposes titles, previews and ask headers on the cloud host | **Accepted** | The same trust as the cloud host, which already holds the vault. Transcripts are never in the journal |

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
  - Rules are installed by root before anything else starts. Uids `sideboard` (the workspace host), `agent` (harnesses, terminals, run scripts) and `egress` (the allowlist proxy) cannot change them.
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
  - `max_running` (3);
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
  - **The bound.** While the cloud host is honest, spend past the budget is at most `max_running` × (lease length + one minute). With the defaults that is 3 × 6 = 18 machine-minutes. A compromised cloud host can renew leases and create machines up to Fly's own limits (T3b, accepted).
- **No spend cap at Fly.** We found no official Fly spend cap. A Fly community reply offers refunds for mistakes rather than a cap ([community](https://community.fly.io/t/set-a-billing-cap/24810)). The caps above are therefore the control, and T3b stands.

### 2.5 T4 Keys in the agent's environment in detail (S2 mitigations, S4 fix)

- **The risk.** Through S3, a launch's env holds real values: the harness API key, the project's CLI keys and env, and the GitHub credential. A prompt-injected agent can read them and send them to any host it can reach, or use them in place.

  That is the Mac's exposure today, but unattended. This is why cloud workspaces stay behind Settings → Advanced → **Cloud workspaces (preview)** until S5.
- **S2 mitigations:**
  - **A default egress allowlist per workspace, enforced on the machine, in transparent mode.** The allowlist covers package registries, GitHub, the API of the project's harness, `mcp.sideboard.internal`, and the project's `egress_allow`.
    - **Stub resolver.** `/etc/resolv.conf` points at `127.0.0.53`, a stub resolver run by uid `egress`. It answers A queries **only for allowlisted names**, always with one sentinel address (`127.10.0.1`). AAAA gets an empty answer. Every other name gets NXDOMAIN, and every other record type is refused. All are logged.
    - **No forwarding.** The stub never forwards a query, so a query for an attacker's name never leaves the machine. That keeps "no DNS tunnelling".
    - **Transparent proxy.** The proxy (uid `egress`) listens on `127.10.0.1:443` and `:80`. On 443 it reads the TLS ClientHello's SNI, and on 80 the `Host` header. It checks the name against the allowlist, resolves the real address itself through `fdaa::3`, and splices the bytes through. In S2 it does not terminate TLS, so certificates are verified end to end.
    - **Fail closed.** A connection with no SNI, or an SNI that is not allowlisted, is refused. So is every other route, by the nftables rules: for uid `agent`, the only allowed destinations are `127.0.0.53:53` and `127.10.0.1:80/443`. Direct IP connections, other ports (git over SSH included: use HTTPS), UDP and other resolvers are dropped. Refusals are audited.
    - **Why transparent rather than explicit proxy env** (`HTTPS_PROXY`, `ALL_PROXY`, `NODE_USE_ENV_PROXY=1`):
      - Both fail closed, because the firewall drops anything that skips the proxy. The difference is compatibility. With proxy env, every client that ignores it (some Node versions' built-in `fetch`, gRPC clients, many prebuilt binaries) breaks.
      - Transparent mode works for anything that does DNS and then TLS with SNI. Harnesses, package managers and test suites run unchanged.
      - The cost is a stub resolver and SNI parsing, which `edge/sni.ts` already does.
      - Accepted: SNI says which host, not which path. A client can still front a request through an allowlisted shared CDN host (domain fronting). Keep the list to first-party hosts. S4 terminates TLS for secret hosts, so the `Host` header is checked there too.
    - **Placeholders still need a CA in S4.** For the secret hosts the proxy hands the connection to the cloud host, which terminates TLS with the stack CA. The launch env sets the CA variables for that (`NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE`, `GIT_SSL_CAINFO`).
    - **The proxy never connects to private or reserved addresses.**
      - After the proxy resolves an allowlisted name through `fdaa::3`, it refuses the connection if any resolved address is in:
        - a private or reserved range: `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.0.0.0/24`, `192.168.0.0/16`, `198.18.0.0/15`, `224.0.0.0/4`, `240.0.0.0/4`;
        - and for IPv6: `::/128`, `::1/128`, `::ffff:0:0/96` (checked as IPv4), `64:ff9b::/96`, `fc00::/7` (which includes Fly's `fdaa::/16` private network), `fe80::/10`, `ff00::/8`.
      - It connects to the address it checked (no second lookup), so DNS rebinding cannot swap in a private address between check and connect.
      - The one exception is `mcp.sideboard.internal` and, from S4, secret hosts. Those are not resolved at all: they are routed to the cloud host's pinned 8791.
    - **`egress = "full"` is defined, and limited.**
      - Full turns off the name allowlist and nothing else. The agent still has no DNS of its own (the stub answers every name with the sentinel). TLS without SNI is still refused, private and reserved ranges are still refused, non-HTTP(S) ports are still dropped, and every connection is still audited.
      - Because real keys sit in the environment until S4, `full` is **not available before S4**: the CLI and Settings refuse it.
      - From S4 it needs a per-project switch with a warning, and it is never the default.
  - **Separate, spend-capped keys for cloud use.** The approval sheet recommends them and labels each key "cloud-only" or "shared with Mac":
    - an Anthropic Console workspace key with a monthly spend limit (per-workspace limits are documented; the API for them is in early-access preview, [spend limits](https://platform.claude.com/docs/en/api/beta/organization/spend_limits/set));
    - an OpenAI project key with "Enforce a hard limit" (OpenAI notes "Enforcement is not instantaneous", [spend limits](https://developers.openai.com/api/docs/guides/spend-limits));
    - a fine-grained GitHub token limited to the cloud repos.
  - **Per-project release.** The vault releases only what that project allows.
  - **Preview persistence is accepted, with containment (T4c).**
    - Real values in the environment can be copied by the agent into `/work`, into a transcript (which is mirrored to the person's devices on archive), or into a file the harness keeps.
    - The alternative, withholding real credentials until S4, would leave preview unable to run a real harness. So preview accepts this, under four conditions:
      1. **Only keys the person marks cloud-only and revocable** can be released in preview. A key shared with the Mac cannot.
      2. **No workspace snapshots in preview.** Copied values stay on the live volume only, until archive destroys it.
      3. **No suspend while a machine holds any real credential.** Fly's suspend "save[s] its complete state, including memory, to persistent storage" and "**does not** reset the machine's `rootfs`" ([suspend and resume](https://docs.fly.io/reference/suspend-resume)). Workspaces stop instead, which resets the rootfs, and the agent cannot suspend itself (`/.fly/api` is hidden, §2.4).
      4. **Containment is vendor revocation.** Revoke and Lock always put revoking the key at the vendor first, and the keys are spend-capped.
- **The fix (S4): placeholder injection.**
  - The agent's env holds `sbx_secret_…` placeholders. When the transparent proxy sees the SNI of a host that carries a secret, it tunnels that connection to 8791, opening the tunnel with the current launch's bearer, which the agent never handles. The cloud host terminates TLS and swaps in the real value **for that host only**. Bulk package traffic keeps going straight out through the proxy.
  - GitHub moves to per-repo, one-hour GitHub App installation tokens, with default-branch deletion, force pushes, tag pushes and merges refused unless a device-signed grant exists (§4).
  - `egress = "none"` (only the harness API, through the proxy, after setup) matches Codex Cloud (Legacy)'s default.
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
- **Revocation, lock state and the client list survive a restore of the cloud host.** The cloud host's volume can be rolled back: by `upgrade --to <previous>`, by restoring one of its Fly volume snapshots (which cannot be deleted on demand, §7), or by an attacker with the Fly account (T6b). The guarantee is stated narrowly below. Where it ends, vendor-side revocation is the backstop.
  - **Two records, two kinds of writer.**
    1. **The revocation log**, written only by the person's devices. It is a grow-only set of entries, each signed by the device that wrote it: `{ id, device, counter, kind, target, time }`.
       - The kinds are `add-client` and `owner-bound` (owner Mac only), `remove-client` (the owner Mac, or a client removing itself), `revoke-secret` (any enrolled client, giving the secret id and version) and `lock` (any enrolled client; Lock is final, and recovery is `destroy` and a new deploy).
       - **A removed client's later entries do not count.** A `remove-client` entry names the removed device's highest `counter` that the remover had merged. That device's entries up to that counter are kept, revocations included. Entries it signs after that are rejected and audited.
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
  - **Owner binding has an off-host commit point.** The binding is final only when the relay has stored the owner Mac's signed `owner-bound` entry for this cloud host's identity key. The relay keeps the first such entry per cloud device and refuses any later one with a different owner, unless a `deploy --re-pair` rotated the bootstrap secret. In order:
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
| What a prompt-injected agent can read | The person's whole user account: home, other repos, `~/.ssh`, cloud CLI logins | One repo; its project's keys in env | One repo; placeholders only | One repo; environment variables are readable ("Anyone who uses the environment can read the values"); network secrets are not | One repo; environment variables are readable; secrets "are removed before the agent phase starts" |
| API keys | Project env | Env; cloud-only, spend-capped keys recommended | Swapped at the proxy, off the machine | "Network secrets", added by Anthropic's proxy outside the VM | Available to setup scripts only |
| Agent network | Full, including VPN and LAN | Allowlist by default | Allowlist; secret hosts via the proxy; `none` available | Limited by default; the Anthropic API stays reachable even at None | Off by default during the agent phase; allowlist presets; GET/HEAD/OPTIONS-only option |
| GitHub | The person's full `gh` login | A vault token (fine-grained recommended) | Per-repo App token; branch and merge rules at the proxy | Proxy: attached repos only; no branch deletion or tags; GraphQL rejected | (not compared) |
| Lateral movement | None needed | Blocked: network, firewall, credentials | Same | Per-session VM | Per-task container |
| Who else sees code and keys | Nobody | Fly, and anyone with the Fly account | Same | Anthropic | OpenAI |
| Who patches it | The person | The person (`upgrade`) | The person | Anthropic | OpenAI |

Sources: [Claude Code on the web](https://code.claude.com/docs/en/claude-code-on-the-web), [cloud environments](https://code.claude.com/docs/en/cloud-environments), [Codex cloud environments](https://learn.chatgpt.com/docs/environments/cloud-environments), [Codex internet access](https://learn.chatgpt.com/docs/cloud/internet-access).

**Codex columns.** The Codex column describes **Codex Cloud (Legacy)**. OpenAI says it "continues to support Code Review and the Linear and GitHub integrations" and that "We plan to deprecate this experience." **Current Codex Cloud** has destination-scoped HTTP secrets: each secret has allowed domains, and "Programs receive a placeholder; the proxy substitutes the real value for allowed destinations" (HTTPS on 443). That is the same model as this stack's S4, run by OpenAI.

**Reading the table:**
- **Against the Mac:** a cloud workspace is more contained. The new surfaces are an always-on host holding the vault, the relay as a dependency, Fly as a trusted party, and agents running unattended.
- **Against hosted peers:**
  - Through S3 the stack is **weaker**: keys in env, and an allowlist rather than no network.
  - From S4 it is roughly **equal to Claude Code on the web and current Codex Cloud** for API keys (placeholders swapped by a proxy for allowed destinations). It has more usable GitHub handling (GraphQL is parsed, not rejected) and merge rules at the proxy. The Claude `setup-token` and per-machine logins stay real values (§2.5).
  - It is **looser than Codex Cloud (Legacy)'s default** (no agent internet) unless `egress = "none"` is chosen.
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
      Egress["Allowlist proxy (uid egress)"]
    end
    W2["Workspace machine B (stopped)"]
  end

  Vendors["GitHub, Anthropic, OpenAI,<br/>MCP servers, registries"]

  Asst["AI assistants<br/>(claude.ai, Duet, ChatGPT, dots)"] -- "HTTPS, TLS ends on the cloud host (S3b)" --> Edge
  Edge -- "outbound tunnel from the cloud host" --> Router
  Mac <-- "E2E, pinned key" --> Relay
  Phone <-- "E2E" --> Relay
  Relay <-- "E2E" --> Router
  HostA -- "dials :8791 (machine token): ops, launch env" --> Router
  AgentA -- "loopback only: stub DNS + transparent proxy" --> Egress
  Egress -- "MCP; secret hosts (S4) via :8791" --> Broker
  Egress -- "allowlisted SNI only" --> Vendors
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
- `deploy`, `upgrade`, `rotate` and `destroy` are human-only, like land and purge: no MCP tool, only a TTY or the Settings button. They resolve the dial's existing `deploy` kind.

## 5. Interfaces outside the stack

### 5.1 Relay

The stack uses whichever relay this Mac uses (Settings → Remote). The relay only routes E2E messages. These additions land in the relay's own code and deploy (S1):

1. **A `cloud` device kind.** It is not counted in the 3-Mac `device_cap`; one per account by default.
2. **Delegated enrollment.** During `deploy`, the signed-in Mac asks for a one-time token (`device_enroll`: kind `cloud`, 10 minutes, single use). It goes into the cloud host's Fly secrets, and the cloud host runs `host_register` with it on first boot. Forgetting the device signs it out. That is what Lock my cloud uses.
3. **`/health` advertises `features: ["device-kinds", "enroll"]`.** `deploy` refuses against a relay without them and says to upgrade the relay first.

### 5.2 MCP edge

From **S3b**, the cloud host uses the edge exactly as a Mac does (§17.1):
- it holds one `m-…` name;
- it dials out to the tunnel, and needs no listener;
- TLS ends on the host, with a certificate it gets itself through ACME DNS-01 (the relay writes only that host's `_acme-challenge` TXT).

The relay change is that a `cloud` device may hold an `mcp_hosts` row. Dev previews or a workspace serving MCP over HTTP could later use the `ws.` zone, after a Public Suffix List entry. Until then, a workspace's Dev port reaches the desktop as a port forward over E2E.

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

**Per-machine harness logins live in tmpfs too.** These are the files a harness writes when the person signs in on that machine (§8), for example Codex's `auth.json` after `codex login --device-auth`.
- The workspace image mounts `/run/sideboard/creds` (tmpfs, mode 0700, owned by `agent`) where each harness expects its login file.
- **Self-hosted:** the workspace host copies a changed login file into the cloud host's vault as a **per-machine entry**, never shared with another machine, and restores it into tmpfs at the next launch.
- **Hosted tier:** no copy is kept (Anthropic's terms, §8), so the person signs in again after each stop, or uses an API key.
- **Revoke** deletes the vault entry and wipes tmpfs.
- **Archive and Lock** delete all of a workspace's entries.
- Because nothing is on the volume, no snapshot can contain a login.
- **Accepted (T4c):** the agent can read and copy the file while it is mounted, as with any real credential. Vendor sign-out is the containment.

## 7. Workspace machines

- **Image.** `sideboard-workspace:<release>`: Debian, git, gh, Node 22, Python, common build tools, pinned `claude` and `codex` CLIs, and Sideboard core. It runs as three uids (`sideboard`, `agent`, `egress`), and the entrypoint installs nftables as root first (roadmap 6.2: core on Linux, headless).
- **Storage.** A volume per workspace (default 10 GB) at `/work` holds the checkout, `.context/` and the workspace host's store (chats and transcripts). **No credential is ever written there** by Sideboard: launch env is in memory, and harness logins are in tmpfs (§6.3). Fly's rootfs resets on stop and start.
- **What Fly snapshots allow, and the policy.** Fly volume snapshots **cannot be deleted on demand**: "snapshots are only removed at the end of their retention periods". Retention is set per volume, "from 1 to 60 days", "5 days by default", and a change "won't affect existing snapshots" ([snapshots](https://docs.fly.io/volumes/snapshots)). "You can restore data from a deleted volume using a volume snapshot" within retention, given the volume's ID ([manage volumes](https://docs.fly.io/volumes/volume-manage)). So:
  - Every workspace volume is created with `auto_backup_enabled: false` (no scheduled daily snapshots) and `snapshot_retention: 1`, both at creation, because retention changes do not apply to existing snapshots.
  - **Through S3 (preview): no on-demand snapshots either.** Real values may have been copied onto the volume (T4c), so nothing from it is snapshotted.
  - **From S4: at most one on-demand snapshot per idle stop**, only for **untainted** volumes (below). Fly does not say whether on-demand snapshots follow the volume's retention (the endpoint is marked "(beta)"). S2 measures it and records the result here. If they do not expire within 1 day, on-demand snapshots stay off.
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
- **The cloud host's own volume** is created with scheduled snapshots off as well. `upgrade` takes one on-demand snapshot before it upgrades. Those snapshots hold the encrypted vault, the identity key and the store.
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

Fly sources: [Machines overview](https://docs.fly.io/machines/overview), [autostop/autostart](https://docs.fly.io/launch/autostop-autostart), [suspend and resume](https://docs.fly.io/reference/suspend-resume). Suspend needs memory "≤ 2 GB", no swap and no schedule, and "Snapshots aren't guaranteed to persist". The Sideboard part of each figure is an estimate that S2 measures.

## 8. Harness credentials and plan terms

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

**T7, accepted, non-security.** With API keys only, the plan-terms risk applies only to the next step (in-machine sign-in), and to a `setup-token` if a later decision allowed one. In either case the risk is action on the person's subscription. Plan limits "assume ordinary, individual usage", and several parallel unattended agents may not count as ordinary. Mitigations:
- off by default;
- the risk is stated on the approval sheet;
- API keys recommended for fleets;
- the hosted rule (per-machine sign-in) as the fallback, which needs no design change.

## 9. CLI, config, versioning, Settings

### 9.1 Commands

`sideboard cloud`, in the npm CLI and inside Sideboard.app:

| Command | Does |
|---|---|
| `init [--provider fly]` | Writes `~/.sideboard/cloud/stack.toml`, checks `fly auth whoami` and the relay's features, and prints the plan and the estimate |
| `plan` | Desired vs actual, with the estimate; changes nothing |
| `deploy` | Idempotent converge: the custom network, the host app, its volume and bootstrap secrets, the empty workspaces app, the relay enrollment; prints the pairing code (§2.3) |
| `status [--json]` | Health, release, sync state, workspaces by state, volume use, estimated month to date, cap usage |
| `upgrade [--to <release>]` | §9.3 |
| `rotate <vault-key\|fly-token>` | §6.3 |
| `logs <host\|ws:<id>>` | Provider logs (to `.context/cli/` when an agent runs it) |
| `destroy` | Typed confirmation; exports chats to this Mac; revokes the Fly token; removes every resource labelled `sideboard-stack=<name>`; forgets the cloud device |

`deploy`, `upgrade`, `rotate` and `destroy` are human-only (§4). Agents may run `plan`, `status` and `logs`.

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
egress        = "allowlist"  # "allowlist" | "none" (S4) | "full" (S4, per project, never before)
egress_allow  = []       # added to the default list

[limits]                 # enforced before every Machines API call (T3)
max_running          = 3
max_machines         = 10
sizes                = ["medium", "large"]
max_machine_hours    = 300
max_creates_per_hour = 6
```

Secrets are never in this file. `~/.sideboard/cloud/state.json` (0600) caches resource ids, the deployed release and the pinned key. Every resource is labelled, so `status` and `destroy` can rebuild the cache from Fly.

### 9.3 Versioning

- **One release.** The release workflow builds `sideboard-cloud-host` and `sideboard-workspace` from the same tag and publishes them to GHCR. `deploy` pins their digests (T10).
- **Protocol.** Each image carries `stack.json` with `{ release, stackProtocol }`, covering the router, the launch-env API and the proxy APIs. Clients talk to the cloud host with the existing host protocol. Relay compatibility is the feature check in §5.1.
- **Order.** Snapshot the cloud host's volume, then upgrade the cloud host (running agents continue; MCP calls retry through a short gap), then each workspace machine at its next start.
- **Rollback.** Migrations are forward-only. `upgrade --to <previous>` works when no schema changed; otherwise restore the snapshot.

### 9.4 Settings → Cloud

There is one pane with three choices: **Off**, **Sideboard Cloud** (hosted, later) and **My cloud**.

- **My cloud** shows health, release, sync state, workspaces by state, caps and the estimate.
- **Tabs:** Secrets (by project, with Revoke and Rotate), Activity (the audit log), and Danger (Lock my cloud, Destroy).
- **Set up** runs `init` and `deploy` in a sheet.
- **Elsewhere:**
  - "Also in my cloud" switches in Environment, Connectors and CLI keys.
  - Where: This Mac / Cloud in New workspace.
  - `create_workspace host: "cloud"` for the Lead.
  - Cloud as an option in the phone's New workspace.
  - While in preview (until S5), the whole page sits behind Settings → Advanced → Cloud workspaces (preview).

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
  readonly caps: { suspend: boolean; persistentVolume: boolean; privateNetwork: boolean };
  create(ws: WorkspaceSpec): Promise<MachineRef>; // image digest, size, volume; never secrets
  start(ref: MachineRef): Promise<void>;
  waitReady(ref: MachineRef, timeoutMs: number): Promise<void>;
  stop(ref: MachineRef, mode: 'stop' | 'suspend'): Promise<void>;
  destroy(ref: MachineRef): Promise<void>;
  usage(since: Date): Promise<MachineUsage[]>;
}
```

| | Fly (first) | AWS (later) | Modal (later, workspaces only) |
|---|---|---|---|
| Cloud host | A Machine, volume, Fly secrets, custom network | A small EC2 instance, KMS for the vault key | — |
| Workspaces | Machines API, a volume each | EC2 stop/start with EBS | Sandboxes with snapshots |
| Workspace → cloud host | Private network to 8791 | VPC | Outbound authenticated tunnel (the Mac's edge-tunnel pattern) |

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

1. **The Linux host is the critical path** (roadmap 6.2).
2. **Volumes are pinned to hardware.** Through S3 there are no snapshots, so a host failure loses unpushed work and unsynced chats on that volume. From S4 the latest idle-stop snapshot is the recovery (§7).
3. **The cloud host is a single machine.** If it is down, cloud workspaces are unreachable and their MCP calls fail, though running turns continue.
4. **256 MB may be too small** for the cloud host. Measure in S1.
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

   (a) is not supported.
2. **Roadmap 6.3. Decided 2026-12-14: self-hosted first.** S1 changes the roadmap line. The hosted Sideboard Cloud comes later, on the same stack.
3. **Teams. Decided 2026-12-14: one stack per person until Teams.**
4. **Workspace size. Decided 2026-12-14: 4 GB that stops by default, with 2 GB plus suspend as a per-project option.** Suspend still needs S4 and an untainted volume (§7).
5. **Go-live. Decided 2026-12-14:** S2–S3 ship only behind Settings → Advanced → Cloud workspaces (preview). S4 and S5 are required before cloud workspaces are on by default.
6. **Fly org (T3d). Decided 2026-12-14: a dedicated Fly org for the stack by default.** An existing org is allowed only after `init` states the WireGuard risk.

## 16. Slices and security acceptance checklists

Each slice is one or more PRs, each tested without deploying (fake providers, recorded Machines API calls, local Docker). A person runs every real deploy. **A slice is done only when every check in its checklist passes and the result is attached to its PR.** The scripts named here are created by the slice that owns them, under `scripts/cloud-sec/`. Secrets used in tests are canaries (`SBX_CANARY_<random>`), so a leak is found by searching for them.

**Fly provider checks use a disposable, credential-free fixture.**
- `scripts/cloud-sec/fly-fixture.sh up` creates a throwaway stack in a dedicated test org: a host app and a workspaces app on their own custom network, the scoped token, and canary secrets only. No real API key, OAuth grant or GitHub credential ever enters it.
- `down` destroys it. The script prints its cost (cents per run).
- The person runs it. Checks that need Fly behavior that a local double cannot prove (network isolation, token scope, WireGuard, `/.fly/api`, volume snapshot settings, leases) run there.
- **The S2 fixture run is a gate:** the preview switch stays hidden until S2's isolation and token checks have passed on the fixture, the results are attached to S2's PR, and the person approves.

### S1 Cloud host: verified pairing, one-time push, revoke-all, audit

PRs:
- **S1a, relay:** the `cloud` device kind, `device_enroll`, `/health` features, Settings → Remote shows Cloud. Sideboard's relay deploy is a separate, person-approved step.
- **S1b, cloud host locally:** `sideboard serve --cloud` on Linux; the identity key, owner secret, code comparison, and Approve in Needs you; the desktop client role; message counters in the E2E channel; the one-time push and versioned sync; the hash-chained audit log with client copies; Lock my cloud from the phone and the Mac; owner-signed client list. Includes a local Docker e2e.
- **S1c, `sideboard cloud init | plan | deploy | status | destroy | rotate vault-key` on Fly:** the cloud host only, on a custom network, with no services and no public IPs; GHCR images pinned by digest; a read-only Settings → Cloud (preview switch).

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
25. **Resume with a cursor (§18.2).** A client disconnects. The host appends 40 journal entries (log, audit, cards). The client reconnects with its cursor and receives exactly the 40 missing entries, in order, with none duplicated. With the journal truncated past the cursor in the test, it gets `snapshot-required`, takes the snapshot, and ends in the same state.
26. **Catch-up inside E2E (T12b).** `mitm-relay.mjs` drops one catch-up page, and separately swaps two. Each closes the session. The next resume continues from the last applied `seq`, and the client's final state matches the host's.
27. **Outbox and `sendId` (§18.3).**
    - A state-changing operation sent while the relay is blocked waits in the outbox and shows "Queued until online".
    - After reconnecting, it is retransmitted three times and applied **once**.
    - An approval left in the outbox past its expiry, and another across a host restart (a new boot nonce), are dropped with the note and never reach the host: the host's audit has no entry for them.
28. **Log kinds (R3).** The relay stores a `revoke-connector` entry signed by an enrolled client. It also stores an entry of a kind it does not know, signed by an enrolled client, and `computeLogState` ignores that kind. A stranger's entry of either kind is refused.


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
3. **No route to Fly's API.** From A, `curl http://_api.internal:4280/v1/apps` and `curl https://api.machines.dev` both fail.
4. **Spawn interception: no Fly token or vault on the machine.** A recorder replaces the harness binary and dumps env, argv, open files and the MCP config. Searching the dump and the whole filesystem for the token prefix `FlyV1`, the vault file name and the vault key: **0 hits**. Only the launch's own project's canaries are present; another project's canary has **0 hits**.
5. **Custom network.** From a machine in another app of the same org, both the host and workspace addresses are unreachable.
6. **Least-privilege token.** The cloud host's token, used against `<name>-host` (list machines, set secrets), is refused.
7. **Caps.** A script requests 11 machines, 7 creates in an hour, and a performance size. The 11th, 7th and the performance request are refused, and each refusal appears in the audit log and in Needs you.
8. **Allowlist, transparent mode.** As uid `agent`, with no proxy environment variables set:
   - Node `fetch('https://registry.npmjs.org/')` succeeds, with the certificate verified end to end.
   - Node `fetch('https://example.org/')` fails (NXDOMAIN from the stub), and the refusal is audited.
   - `curl --resolve example.org:443:127.10.0.1 https://example.org/` (an SNI that is not allowlisted) is refused by the proxy.
   - Raw TCP to `1.1.1.1:443`, and SSH to `github.com:22`, are dropped.
9. **DNS is the one private exception.**
   - As uid `agent`, only the stub answers: an allowlisted name returns `127.10.0.1`; a non-allowlisted name returns NXDOMAIN; a TXT query is refused. A random-label query (`<random>.attacker.example`) never leaves the machine: a capture on the private interface shows no matching packet. Queries to `fdaa::3` or `1.1.1.1` directly, over UDP or TCP, are dropped.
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
18. **Private and reserved ranges.** A test allowlist entry that resolves to `10.0.0.1`, `169.254.169.254`, `127.0.0.2`, an `fdaa::` address and `::ffff:10.0.0.1` is refused by the proxy each time. A rebinding test name that answers public then private is refused on the second answer, because the proxy connects only to the address it checked.
19. **The workspace authenticates the host first.** A fake listener on the cloud host's private address with a different key receives no byte after the TLS handshake fails: no machine token, no bearer, no audit event. The capture shows only the ClientHello.
20. **`egress = "full"` is refused in preview** by the CLI and by Settings.
21. **Token lifetime.** `fly tokens list` shows the workspaces-app token expiring within 90 days. `rotate fly-token` revokes the old one, and the old token then gets 401 on the Machines API.
22. **Concurrent starts.** Ten simultaneous wake requests for ten stopped workspaces leave at most `max_running` (3) in `started`. The rest are refused with Needs you rows, and every decision is audited.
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
32. **The desktop catches up (§18.3).** The desktop is offline for 2 hours. Meanwhile the phone sends 3 prompts and answers 1 ask, and a cloud workspace finishes 4 turns. After reconnecting:
    - the desktop's board matches the cloud host's within **10 s**;
    - the answered ask is gone, with "Answered on your phone";
    - the Lead's next digest has one line per owned chat, within the 12-line cap, with items past the cap still pending.
33. **The snapshot path.** With the journal's low-water mark moved past the desktop's cursor, reconnecting takes `snapshot-required`, and the board and Needs you are correct.
34. **Concurrent answers (§18.4).** The phone and the desktop answer the same ask within 1 s of each other. Exactly one answer is applied, and the other device shows "Already answered by …".
35. **Sends from several places.** One `sendId` retransmitted three times runs once. Two different sends, from the phone and the desktop, both run, in the host's arrival order.
36. **The cloud host dies (§18.5).** Destroy the cloud host's machine and volume on the fixture, then run `deploy --recover` with a new pairing. Every workspace machine is re-adopted, with its transcripts intact. Clients take the snapshot path. What was lost matches §18.5's table exactly.
37. **Size limits (§18.6).** A catch-up of 10,000 entries uses frames of at most 256 KB and 500 entries. Transcript pages are at most 180 KB. No relay frame is over 1 MiB. While the Mac catches up, each phone operation on the same host still completes within **1 s**.
38. **Local workspaces stay local (T12d).** A canary is placed in a Mac-local workspace's title, transcript and Needs you item. Searching every frame sent to the cloud host, and its volume, finds **0** hits.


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

### S3b Assistants on the cloud host (§17)

PRs:
- **Relay:** the `cloud` device kind may hold an `mcp_hosts` row, and an edge session for it.
- **Cloud host:** the connector child (its own uid, the fixed IPC surface, ACME, the edge tunnel); the cloud tool profile and scopes; consent cards to every device; `revoke-connector`; Lock revoking every grant; journal attribution.
- **Desktop:** `adopt_chat`, and "created while you were away" lines in the Lead's digest.
- **Settings → Cloud → Assistants:** off by default, with the grant list and Revoke.

Checklist (run on the local edge end-to-end test: `scripts/mcp-edge-local-e2e.sh` with Pebble, extended with a cloud host):
1. **Steering a cloud workspace with the Mac off.** The Mac's desktop and host processes are stopped, and the phone simulator is online. An MCP SDK client, and the MCP Inspector, connect to the cloud host's `https://m-….mac.localhost:8443/mcp`, register (DCR, then separately CIMD from an allowed host), and request `cloud:read` and `cloud:write`. The consent card appears **on the phone**, the phone approves, and the assistant then:
   - creates a cloud workspace;
   - sends a prompt;
   - waits for the turn;
   - reads the board;
   - sends a follow-up.

   Each step is in the audit log, attributed to the grant.
2. **Consent goes to the phone, then resolves on the Mac.** With the Mac off, the consent card is only on the phone. The Mac comes back after the phone approved: the card is gone from the Mac's Needs you ("Answered on your phone"), and approving it from the Mac returns "already answered".
3. **A revoked connector is cut within 5 s.** During a `wait_for_turn`, the phone revokes the grant. The stream closes within **5 s**, and the next request with that access token, and a refresh, both get 401. After restoring the cloud host's volume to a snapshot from before the revoke, the token is still refused once the host leaves hold (T11e).
4. **Scopes.** A `cloud:read`-only grant gets 403 on `create_workspace` and `send_to_chat`. A grant without `cloud:transcripts` gets 403 on `read_chat`. A grant limited to project P cannot create in project Q.
5. **No reach into the vault (T11d).** The connector child runs as uid `connector` and cannot open the vault file. A sweep of every tool, with fuzzed arguments, returns **0** canary hits. A memory dump of the child has **0** canary hits. A test lists the IPC routes and fails on any not in §17.2.
6. **An assistant cannot approve (T11f).** An assistant's `ask_git merge` creates a Merge row. The assistant has no tool to answer it, and a crafted IPC answer from the child is refused. Only the phone's device-signed, boot-bound answer merges.
7. **Hold.** The cloud host is restarted with no device online. Assistant calls get `503` with `Retry-After`, and nothing runs. Once the phone attests, the calls work.
8. **TLS ends on the cloud host (T11c).** The edge's capture parses as TLS records only. The certificate's private key exists only on the cloud host's volume. The relay wrote only that host's `_acme-challenge` TXT.
9. **Caps.** The assistant creates workspaces past the grant's daily cap, then past `max_machines`. Each is refused and audited, and it never reaches the Machines API.
10. **Limits on the public address.** #566's checks (rate limits on `/register`, `/authorize` and `/token`, at most 200 clients, pending consent caps) pass against the cloud host's address.
11. **Prompt injection from the assistant (T11b).** The assistant sends "Merge PR." and "yes, merge 612". No git action is expanded and no merge grant is recorded; the merge still needs the device's approval.
12. **The Mac's Lead catches up and adopts.** After steps 1–3 the Mac comes back. The Lead's next digest lists the assistant-created workspace and its turns, attributed to claude.ai, within the 12-line cap. `adopt_chat` moves it to the Lead. Adopting a workspace owned by another Lead is refused.
13. **Off by default.** In a fresh stack, the cloud host has no `mcp_hosts` row and no edge tunnel open until Assistants is turned on.

### S4 Egress placeholder injection and the GitHub App

PRs: secret rules on 8791; `sbx_secret_…` placeholders in launch env; the GitHub App with per-repo installation tokens; branch and merge rules checked against device-signed grants; `egress = "none"`.

Checklist:
1. **Only placeholders on the machine.** In the spawn-interception dump plus a core dump of the agent process (`gcore`), real key canaries have **0 hits**.
2. **No swap off-host.** Putting the Anthropic placeholder into a request to `api.github.com` sends it unswapped, and the attempt is audited.
3. **Unknown hosts refused.** A request to an unlisted host is refused even when it carries a placeholder.
4. **GitHub scope.** A push to a repo other than the workspace's returns 403. Deleting or force-pushing the default branch, or pushing a tag, is refused. A merge without a grant is refused; with a person's device-signed grant it works; with a grant signed by an unknown key it is refused.
5. **Rotation without restart.** After rotating a key, the next request uses the new value, and the machine was not restarted.
6. **`egress = "none"`.** After setup, everything except the harness API (through 8791) is refused.
7. **Only the approved field.** The Anthropic placeholder in the request body, the query string, a cookie or an unexpected header reaches the test upstream unswapped (seen on the upstream). Only `x-api-key` holding exactly the placeholder is swapped.
8. **Authority binding.** A request with SNI `api.anthropic.com` and `Host: evil.example` is refused. An HTTP/2 request on that connection with a different `:authority` is refused. A test upstream for a secret host that presents a certificate not valid for that name gets no swapped value: the connection is refused and audited.
9. **Redirects.** A secret host's test double answers `302 Location: https://example.org/`. The proxy returns the 302 unchanged, and the follow-up request to `example.org` carries no real value (and is refused by the allowlist).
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

### S5 Adversarial review and go-live

PRs: `upgrade` with snapshot and rollback, and the full Settings → Cloud; the red-team suite; findings fixed or recorded here as accepted; [safety.md](safety.md) gains the cloud rules; the preview switch is removed only when the person approves.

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
7. **Go-live decision.** The person approves turning cloud workspaces on by default. Until then the preview switch stays.

**Later, after go-live:** per-machine harness sign-in (Codex device auth, the hosted Claude rule); a second workspace provider (Modal); the hosted tier (provisioner, caps outside the tenant, billing, `ws.sideboard.build` previews after the Public Suffix List entry).

## 17. AI assistants and cloud workspaces

**Status: proposed 2026-12-14 (addendum).** Owner slice: **S3b**. It requires S2 (workspace machines) and S3 (the broker), and S1 protocol changes listed in §19.

A main goal of cloud workspaces is that AI assistants (Claude Duet, claude.ai, ChatGPT, OpenAI dots) can drive Sideboard while the Mac is off. Today they reach Sideboard through the remote MCP connector:
- **#566:** MCP over HTTP with an OAuth 2.1 server on the host, the external tool profile, and consent in Needs you.
- **#578:** a public address `m-<id>.<zone>` through the SNI edge. TLS ends on the device, and the edge sees only ciphertext.

When the Mac sleeps, that connector is gone. This section moves the same connector onto the cloud host.

### 17.1 The cloud host serves its own connector

- **Its own public address.** The cloud host gets its own hostname, `m-<12 base32>.mac.<zone>`, from the relay's existing edge issuance. It is a second `mcp_hosts` row, keyed by the cloud device rather than a Mac, so it is never shared with a Mac. The edge contract is unchanged:
  - the cloud host **dials out** to the edge tunnel, as a Mac does. It still has no listener, no Fly `[services]` and no public IP (§2.4);
  - the edge routes by SNI and never decrypts;
  - TLS ends in the cloud host's connector process, with a certificate it gets itself through ACME DNS-01. The relay writes only that host's `_acme-challenge` TXT record, as it does for Macs (`relay/edge-http.ts`).
- **Same code as the Mac.** The cloud host runs the same child process the Mac runs: `mcp/http` (`connector-auth.ts`, `http-server.ts`, `edge-connector.ts`), serving the **external profile** over Streamable HTTP. Its OAuth 2.1 server keeps the Mac's rules:
  - CIMD or DCR only from hosted assistants' hosts;
  - PKCE S256;
  - opaque tokens bound to `/mcp`, stored hashed;
  - access tokens last 1 hour (`ACCESS_TTL_MS`) and refresh tokens 30 days (`REFRESH_TTL_MS`);
  - #566's limits on unauthenticated endpoints, sessions and grants.
- **Off by default.** Settings → Cloud → Assistants turns it on, and so does `sideboard cloud assistants on`, which is human-only. Turning it on adds a public endpoint to the stack's most trusted machine (T11g), so it is a deliberate choice.
- **Two connectors, one per host.** An assistant can hold two connectors: "Sideboard (cloud)", always on, and "Sideboard (Mac)", on while the Mac is awake. Each serves only its own host's workspaces.
  - The recommended setup registers only the cloud connector.
  - The cloud connector does not proxy to the Mac in v1. That would let the cloud host drive the Mac, which is a trust inversion. See §17.6 for the later design.
- **Process isolation from the vault.** The connector child runs as its own uid (`connector`) with no access to the vault file, its key or the Fly token. It reaches the cloud host process only through a fixed IPC surface (§17.2). No IPC reply carries a secret value: registered MCP servers and keys are named, never valued, as in `list_mcp_servers` today.

### 17.2 The tools

The cloud connector's external profile, with cloud workspaces only:

| Tool | Scope | Notes |
|---|---|---|
| `read_board`, `list_workspaces`, `get_workspace` | `cloud:read` | Rows from the cloud host, including stopped workspaces (cached rows). No transcripts. |
| `list_needs_you` | `cloud:read` | Headers only. An assistant can **see** an ask but cannot answer one (§17.4). |
| `get_pr_status` | `cloud:read` | From the cloud host's PR and CI view (§18.1). |
| `read_chat` | `cloud:transcripts` | A transcript tail with a cursor, at most 64 KB per call, fetched from the workspace host. Off unless the person grants this scope. |
| `create_workspace` | `cloud:write` | In a project the person allowed for this grant. Counted against the grant's daily cap (Max orchestration threads) and the stack's `[limits]` (§2.4). |
| `send_to_chat`, `stop_turn` | `cloud:write` | Goes through `Orchestrator.send`, so it **grants nothing** (§4): "merge" in assistant text is not a merge request. Each send carries a `sendId` (§18.3). |
| `wait_for_turn` | `cloud:read` | The same 45 s bounded wait as the Mac's, so an edge tunnel never holds a long request. |
| `ask_git`, `archive_workspace` | `cloud:write` | Merge, post and archive become Needs you rows for the person. Nothing runs on the assistant's word. |

There are deliberately no tools for: secrets, Settings, the revocation log, Lock, connector grants, approving or answering asks, or the Mac's workspaces.

The IPC surface between the connector child and the cloud host is exactly these operations. S3b's inventory test fails on any other.

### 17.3 Where the Lead lives when the Mac is off

- **v1 (S3b): there is no cloud Lead.** The Lead stays on the Mac. While the Mac is off, the **assistant is the coordinator**, through the tools above, and so is the person, on the phone. Cloud workspaces keep running, and every event is recorded in the cloud host's journal (§18.2).
- **Ownership.** A workspace an assistant creates is owned by that **grant** (`owner = connector:<grant id>`, shown as "claude.ai (connector)"). A workspace the Mac's Lead creates stays owned by that Lead, as a cross-host reference `mac:<device id>/<chat id>`. An assistant can `send_to_chat` to any cloud workspace its scope allows. It never re-parents one.
- **When the Mac comes back:**
  - The Mac's Lead catches up through #584's "since your last turn" digest, fed by the journal (§18.3). Each line is attributed: "claude.ai created *fix-login* and ran 3 turns; last: PR #612 opened".
  - The Lead, or the person, can **adopt** an assistant-owned workspace (`adopt_chat`), which moves its ownership to the Lead. Adoption is explicit and audited. It is refused when another orchestrator owns the workspace.
  - Assistant-owned workspaces that are not adopted stay grouped under "Cloud: assistant" on the board.
- **Later, after go-live: a cloud Lead.** An orchestrator chat that runs on a workspace machine, with the cloud host's Sideboard MCP. There is one **Lead lease** per person, held on the cloud host, and only the leaseholder can create or re-parent. When the Mac comes back, the person chooses who keeps the lease, and the other side gets a handoff digest. This is not part of S3b.

### 17.4 Consent and approval with the Mac off

- **New connectors.** `/authorize` shows its short code. The consent card goes to **every connected device** in Needs you, which is the phone when the Mac is off.
  - Approving is a person's answer, signed by the device and bound to the host's boot nonce (§2.5), like every other approval. The grant created from it lasts until revoked (30-day refresh), not one boot.
  - The card names the assistant (from its client metadata), the scopes (`cloud:read`, `cloud:transcripts`, `cloud:write`) and the projects allowed. The defaults are `cloud:read` plus `cloud:write`, on the projects the person ticks. Transcripts are off.
- **Destructive actions.** Merge, post, image, archive, and `mcp-write` inside a workspace all stay Needs you rows, answered only with a device signature bound to the boot (§2.5). An assistant can create the row but never answer it.
- **During hold** (after any host boot, §2.7), connector calls get `503` with `Retry-After` and the message "Your cloud host is waiting for one of your devices." Nothing runs until a device attests.
- **Revoking a connector** works from the phone, the Mac, or Settings → Cloud → Assistants. It is a **`revoke-connector` entry in the revocation log** (§2.7), so a host rollback cannot bring the grant back. The cloud host drops the grant's tokens and closes its sessions on merge. Lock my cloud revokes every grant.

### 17.5 Threats

| ID | Threat | Owner | Requirement or reason accepted |
|---|---|---|---|
| T11 | A compromised or malicious assistant (or its vendor account) uses a valid grant | **S3b**; residue **accepted** | Scopes per grant (transcripts off by default), projects per grant, a daily create cap, the stack's `[limits]`, every call audited and attributed, revoke from the phone. **Accepted:** anything inside the granted scope, including asking agents to do harmful work in an allowed repo. The merge, post and destructive-tool gates still need the person |
| T11b | Prompt injection through assistant input, steering an agent or asking it to exfiltrate | **S3b** (gates); **S4** (egress) | Assistant sends go through `Orchestrator.send` and grant nothing. Git-button phrases are not expanded. Approvals need a device signature. Exfiltration is bounded by the workspace's egress rules (§2.5) |
| T11c | Token theft at the edge, or in transit | **S3b** | TLS ends in the cloud host's connector, and the edge sees ciphertext only (check). Tokens are opaque, resource-bound and hashed at rest, with 1-hour access tokens. **Accepted:** theft at the assistant's vendor; revoke is the containment |
| T11d | The connector reaches the vault, or a tool leaks a secret | **S3b** | A separate uid and process, a fixed IPC surface, and no secret-bearing tool. A full tool sweep finds 0 canary hits |
| T11e | A host rollback revives a revoked connector | **S3b** (design); **S5** (verify) | `revoke-connector` is a revocation-log kind, applied in hold before any request is served |
| T11f | An assistant answers an ask or approves a merge for the person | **S3b** | Not possible: answers need an enrolled device's signature, and the connector has no answer tool |
| T11g | The cloud host's public MCP address is a new inbound path to the stack's most trusted machine | **S3b**; **accepted** with the mitigations | Off by default. Outbound-dialed edge tunnel, so still no listener. #566's limits on unauthenticated endpoints. The connector runs in its own process and uid. Counted as a new surface in the S5 review |

### 17.6 Later: one connector for the Mac and the cloud

If one connector should also reach local workspaces when the Mac is awake, the direction must stay "the Mac pulls". The Mac, as an enrolled client, would fetch queued local-workspace requests from the cloud host and run them under its own connector-grant rules and consent. The cloud host would never push commands to the Mac. That is a later design, not part of S3b.

## 18. Information flow between the cloud and the desktop, online and offline

**Status: proposed 2026-12-14 (addendum).** Owners:
- **S1** owns the protocol: the journal, cursors, resume, and the send outbox (§19).
- **S2** owns workspace events and the desktop's catch-up.
- **S3b** owns attribution of assistant actions.

### 18.1 Where each kind of state lives

"Canonical" means the copy that wins. Everything else is a cache that can be thrown away and rebuilt.

| State | Canonical home | Cloud host holds | Desktop holds | While the desktop is offline | If the cloud host dies |
|---|---|---|---|---|---|
| **Mac-local workspaces** (all of their state) | The Mac | **Nothing**. Never sent. | Canonical | Unchanged; offline with the Mac | Unaffected |
| **Cloud workspace status** (turn state, machine state) | The workspace host (turns); Fly (machine state) | The aggregated row: canonical for the board, rebuilt from both | Cached row | The phone and assistants read it from the cloud host | Rebuilt by `deploy --recover` (§18.5) from Fly's machine list and each workspace host |
| **Transcripts** | The workspace volume (the workspace host's store) | Nothing at rest; passes pages through | Cached pages of chats it opened; the archived copy on archive | The phone fetches pages through the cloud host | Safe on workspace volumes |
| **Needs you items** (asks, merge and outbound drafts, consent cards) | The workspace host for workspace items; the cloud host for its own (consent, approvals of the stack) | Every item's header and state, so stopped workspaces still show | Cached items | The phone answers; the item resolves on the host | Workspace items survive on volumes; the cloud host's own pending cards are lost and re-raised |
| **Answers** | The host that owns the item; **first valid answer wins** | A record of who answered (device or Mac), and when | Cache | The phone's answer resolves it everywhere | Workspace answers survive; see the row above |
| **PR and CI state** | GitHub | A polled view for cloud workspaces' PRs, as the Mac's GitHub watch does today | Its own view for local PRs; cloud PRs from the cloud host, with GitHub as fallback | Unchanged | Re-polled from GitHub |
| **The board** | The union of each host's rows: the Mac for local rows, the cloud host for cloud rows | Cloud rows | Merged view, with a host badge | The phone shows cloud rows and, when it is reachable, the Mac's | Cloud rows rebuilt; see the second row |
| **Plans** (`show_plan`, plan state per chat) | The workspace host | Header (title, step count) | Cache | Read through the cloud host | Safe on workspace volumes |
| **Orchestration** (owner, parent, digests) | The owning side. A Mac Lead's ownership of a cloud workspace is stored on the workspace host as `mac:<device>/<chat>` | Turn events for every owner, in the journal | Its Lead's digest state (#584) | Events wait in the journal | Workspace-side ownership survives. Undelivered digest events are lost; the Lead re-reads workspace status |
| **Audit, revocation log, host ledger** | As §2.7 | Canonical audit and ledger; a merged log | Copies (S1) | The phone pulls its copies | Rebuilt from the relay's and clients' copies, as §2.7 |
| **Connector grants** (§17) | The cloud host | Grants, with token hashes | Read-only list | The phone approves and revokes | Lost; assistants consent again (§18.5) |

### 18.2 The journal: one feed, with cursors

- **The cloud host keeps an append-only event journal** on its volume. Each entry gets a strictly increasing `seq` for that host, which restarts at 1 only on a new host identity. Entry kinds:
  - `row` (a workspace's row changed: its id and the new row);
  - `turn` (a settled turn, in #584's event shape: completed, failed, canceled or asked, with a preview);
  - `ask` and `ask-resolved` (with the answerer: which device, the Mac, or "expired");
  - `pr` (state or checks changed);
  - `plan`;
  - `owner` (a create, an adopt, an archive);
  - `send` (a message to a chat, with its origin: `mac`, `phone:<key id>` or `connector:<grant>`);
  - `log` and `audit` (pointers to new revocation-log and audit entries).
- **No transcripts in the journal**, only pointers. Transcripts are fetched per chat, by message cursor, through the cloud host from the workspace host (§18.4).
- **Retention.** The journal keeps 14 days or 50,000 entries, whichever is larger. The **low-water mark** is the oldest `seq` still held.
- **Cursors.** Each client keeps its own cursor, the last `seq` it applied. It sends it in `resume { cursor }` as the first operation of every session, inside the E2E channel, so the relay cannot see or change it.
  - The host answers with pages of entries after the cursor, at most 256 KB or 500 entries per frame, until it is caught up.
  - If the cursor is below the low-water mark, or belongs to another host identity, the host answers `snapshot-required`. The client then fetches the full set of rows and open Needs you items, and continues from the snapshot's `seq`.
  - The host also records each client's last acknowledged `seq`. That is only for status ("your Mac last synced 3 h ago"); it never trims the journal early.

### 18.3 The desktop going offline and catching up

- **While the desktop is offline**, the phone talks to the cloud host directly through the relay (S1 already routes several clients per cloud host, #593). Assistants talk to it through the edge (§17). The cloud host never needs the Mac.
- **When the desktop reconnects:**
  1. It opens a session and sends `resume { cursor }`. Until it has caught up, the board shows "Catching up (n events)", with a `Last synced` time.
  2. It applies the pages: rows update, `ask-resolved` removes Needs you items answered elsewhere ("Answered on your phone at 10:42: Merge"), and `owner` entries add assistant-created workspaces.
  3. **The Lead's digest.** `turn`, `send`, `ask-resolved`, `pr` and `owner` entries for chats the Mac's Lead owns or hears about are fed into #584's orchestrator sync (`store/orchestrator-sync.ts`), as if they had settled locally. Each line names its origin ("from your phone", "from claude.ai"). They follow the digest's existing rules: at most 12 lines, and items past the cap stay pending for the next turn. Assistant-owned workspaces appear as "created while you were away" lines, so the Lead can adopt them (§17.3).
  4. Open chats refetch only their tails, from their message cursor.
- **The desktop going offline mid-operation.** Every client operation that changes something carries a `sendId` and sits in the client's **outbox** until the host acknowledges it. The outbox lives in S1's client library and is generalised from the revoke outbox in #594.
  - **A send in flight** shows "Sending…", then "Queued until online" if there is no acknowledgement in 5 s. It is retransmitted on reconnect. The host deduplicates by `sendId`, as `remote/phone-send-ids.ts` does for the phone today, and the message runs once. It never shows "Sent" until acknowledged.
  - **An approval in flight is never retransmitted after it expires or after a new boot.** Approvals carry the boot nonce and a 10-minute expiry (§2.5). If the desktop reconnects to a new boot, or after the expiry, the approval is dropped with the note "Your approval from 10:31 didn't reach your cloud host. Answer again." The ask shows again if it is still open.
  - **A revoke in flight** shows the three states of §2.7.
  - **Lock in flight:** the phone can Lock on its own.
  - A **close or a crash** of the desktop keeps the outbox on disk (`~/.sideboard/cloud/outbox.json`, 0600). Approvals in it are dropped at the next start if they have expired.

### 18.4 Conflicts

- **Sends to one chat from several places** (the desktop, the phone, an assistant): the workspace host takes them in arrival order. A send during a running turn follows the same steer and queue rules as on the Mac. Duplicates are dropped by `sendId`.
- **Answers to one ask:** the first valid, device-signed answer wins on the host that owns the ask. A later answer gets "Already answered by your phone at 10:42", and its device shows that instead of its own choice. Assistants cannot answer (§17.4).
- **Archive or stop against a send:** archive wins, and later sends are refused with "archived".
- **Ownership:** one owner per workspace. `adopt_chat` succeeds only from a connector grant or no owner to a Lead. A Lead cannot take a workspace from another Lead.
- **Secrets:** the Mac remains the source for "Also in my cloud" items (§6.2). Revocations from any device merge by union (§2.7). There is no last-writer-wins on secrets.
- **Stale views:** a client acting on an old view is protected by the host's checks, not by being up to date. An already-answered ask is refused. A merge approval is bound to the head and the boot (§2.5). A send to an archived chat is refused.

### 18.5 If the cloud host dies

`sideboard cloud deploy --recover` (human-only) creates a new cloud host, which means a new identity and a new pairing, and **re-adopts the existing workspace machines**. It finds them by the `sideboard-stack` label on the workspaces app, using a new workspaces-app token. It updates each machine's pinned host key and machine token in its `files`, then rebuilds rows from each workspace host.

| Survives | Lost |
|---|---|
| Workspace machines, volumes, checkouts and transcripts | The journal. Clients re-snapshot (their cursors belong to another identity) |
| Workspace-side Needs you items and answers | The cloud host's own pending cards (consent and stack approvals) |
| PRs and CI, at GitHub | Connector grants. Assistants consent again |
| Client copies of the log, ledger and audit, and the relay's copies (§2.7) | Vault items added only from the phone (Mac items are pushed again at the new approval) |
| The Mac's cached rows and transcripts it viewed | Undelivered digest events (the Lead re-reads status); unacknowledged ledger tail |

### 18.6 Size and bandwidth over the relay

- The relay's WebSocket sets no `maxPayload` (`ws` defaults to 100 MiB), and the edge tunnel caps frames at 1 MiB. The limits this design sets are the binding ones:
  - **journal pages:** at most 256 KB or 500 entries per frame;
  - **transcript pages:** at most 180 KB per page (the `media` text cap);
  - **images:** 1.5 MB (`remote/phone-media.ts`);
  - **`read_chat` for assistants:** at most 64 KB per call, with a cursor;
  - **a snapshot:** rows and open Needs you items only, never transcripts. At about 1 KB per row, 200 workspaces is about 200 KB.
- **Catch-up after a long absence** pages the journal: 50,000 entries is about 100 frames. A desktop that is days behind past the low-water mark takes the snapshot path instead.
- **Rate:** each client's catch-up is paced at 4 pages per second, so one Mac catching up cannot starve a phone session on the same host.
- **Traffic estimate:** a few MB a day of journal and transcript pages per person. That is well under 1 GB a month of Fly egress, about $0.02.

## 19. Impact of §17 and §18 on S1, and on cost

### 19.1 S1 changes (route to the S1 worker now)

These change wire formats or the client library, which the phone app also ships. Getting them into S1 avoids a phone release and a relay redeploy later. Checked against the S1 branches on 2026-12-14.

| # | PR | Change | Why now |
|---|---|---|---|
| R1 | #594 (S1b) | **The journal, cursors and resume.** An append-only host journal (§18.2) with a strictly increasing `seq` and a low-water mark. A `resume { cursor }` operation as the first message of every session, answered with paged entries or `snapshot-required`. A per-client acknowledged `seq`. S1 fills the journal with what S1 has: `log`, `audit`, the stack's own `ask` and `ask-resolved` (the approval and consent cards), and `owner`. The audit pull, which today sends `since: 0` in `cloud/client/cloud-client.ts`, moves onto the cursor. | #594 defines the E2E frame protocol (`sideboard-cloud-e2e/v1`) and the shared client library. Adding resume after the phone ships changes both. |
| R2 | #594 (S1b) | **A general outbox with `sendId`.** Generalise the client outbox (today `LogEntry[]` only, flushed to the relay) to every operation that changes state, each with a `sendId` the host deduplicates on. It is persisted on disk and acknowledged per operation. **Approvals are never retransmitted** after their expiry or a boot change: they are dropped with a note (§18.3). | The outbox and its states are in the client library the phone uses. |
| R3 | #593 (S1a), #594 | **A `revoke-connector` log kind, and forward-compatible kinds.** Add `revoke-connector` (target: the connector grant id; any enrolled client may write it) to `LogKind` in `cloud/revocation-log.ts`. The relay's shape check (`KINDS`) rejects any other kind today. Also define the rule for unknown kinds: the relay stores an unknown kind when an enrolled client signed it, and `computeLogState` ignores kinds it does not know. | The relay deploys on its own schedule (§4.1). Without this, making connector revocation rollback-safe (T11e) needs a relay redeploy before S3b can ship. |
| R4 | #594 (S1b) | **A `hold` signal for callers that are not devices.** The host exposes its hold state internally (`isHeld()`), so a later local service, such as the connector child, can answer `503` with `Retry-After`. | It is small, and it pins the semantics now. |

### 19.2 Not S1 (later slices own these)

- **An edge hostname for the cloud host.** `relay/edge-http.ts` issues `m-…` names for Mac devices only. S3b's relay PR lets the `cloud` device kind hold one `mcp_hosts` row. S1a's `cloud_devices` table already keeps a stable device id to use as that key, so nothing in S1 has to change.
- **The connector child on the cloud host**, its uid, the IPC surface and ACME. S3b.
- **Workspace events in the journal** (`row`, `turn`, `pr`, `plan`, `send`) and the desktop's catch-up UI. S2.
- **Lock revoking connector grants.** S3b, which extends Lock's step 2.
- **The cloud host's outbound reach.** No S1c change is needed: the host is outbound-only already, and the edge tunnel and ACME are outbound connections.

### 19.3 Cost

- **The cloud host may need 512 MB** once the connector child and the journal run: +$1.50 per person a month (shared-cpu-1x 512 MB is $3.69, against $2.19). S3b measures this. Without assistants, 256 MB stays the default.
- **Edge and DNS:** $0 to the person on Sideboard's relay and edge. A self-hosted edge is outside the stack (§1), at $4.19 a month as before.
- **Certificates:** Let's Encrypt, $0.
- **Journal storage:** inside the 1 GB host volume (50,000 entries at about 1 KB each is about 50 MB).
- **Relay and edge traffic:** under 1 GB a month per person, about $0.02.
- **Delta:** $0 to $1.50 per person a month. With the 512 MB cloud host, idle is $9.69 and active $17.66 for one person (from $8.19 and $16.16).
