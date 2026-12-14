# Self-hosted cloud workspaces

**Status: proposed, 2026-12-13.** No code slice starts until this document is merged and the person approves it. Nothing here has been deployed or billed.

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

**Security in one paragraph** (details in §2):
- A compromised relay can deny service and see metadata. It cannot receive secrets or act on workspaces.
- A prompt-injected agent reaches one repo and its own project's allowed keys, not the person's whole user account as on a Mac.
- Until slice S4, those keys sit in the agent's environment behind an allowlist. That is weaker than Claude Code on the web or Codex cloud, so cloud workspaces stay behind a preview switch until S5.
- From S4, keys are swapped in at a proxy and never reach the machine.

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
| T1d | The relay denies service, delays a revoke, sees metadata | **Accepted** | Any relay can drop traffic. Vendor-side revocation is the backstop for a delayed revoke. Metadata is listed in §2.3 |
| T2 | A workspace reaches another workspace, the cloud host (beyond 8791), other apps in the org, or Fly's API | **S2** | Custom private network, nftables on both sides, credentials on every request, no Fly credential on any machine (§2.4) |
| T2b | A local-root exploit in one workspace removes that machine's outbound rules | **Accepted** | The other side's inbound drop and the credential check on 8791 still hold. A separate Fly org is offered as the stronger option |
| T3 | An over-privileged Fly token, or runaway spend | **S2** | App-scoped token, tested against the host app; caps enforced before every Machines API call |
| T3b | A compromised cloud host spends up to Fly's own limits within the workspaces app | **Accepted** | Caps live in the cloud host, and we found no hard spend cap in Fly's docs. Recommend a billing alert and a card limit. The hosted tier enforces caps outside the tenant |
| T3c | The token can also exec into workspace machines | **Accepted until Fly offers a narrower caveat** | The cloud host can already reach those machines |
| T4 | The harness credential and CLI keys in the agent's env are exfiltrated by prompt injection | **S4** (fix); **S2** (preview mitigations) | S2: default allowlist, separate spend-capped keys, per-project release, preview switch only. S4: placeholders swapped at the proxy (§2.5) |
| T4b | Exfiltration through an allowed host (gist, issue comment, package publish, model API call) | **Accepted**, narrowed in S4 | An allowlist stops unknown hosts, not misuse of allowed services. S4 limits GitHub to one repo and adds `egress = "none"` |
| T5 | MCP tokens used outside their project, or destructive tools called without a person | **S3** | Per-launch, project-bound bearers; per-server tool lists; `mcp-write` Ask (§2.6) |
| T5b | Tool results carry indirect prompt injection | **Accepted** | Content is untrusted input; the proxy does not clean it |
| T6 | The cloud host is compromised or exposed | **S1** | Outbound only, no public ports, vault encrypted at rest, hash-chained audit log copied to clients, "Lock my cloud" (§2.7) |
| T6b | Fly, or anyone with the Fly account, reads the vault and its key | **Accepted** | Any cloud provider can. Recommend 2FA or SSO on Fly and no other org members. KMS on AWS later narrows this |
| T6c | A compromised cloud host ignores "Lock my cloud" | **Accepted** | The relay forgets the device independently; containment then rests on the vendor-revocation checklist and rotating the Fly token |
| T7 | Plan terms for subscription credentials (account action) | **Accepted, non-security**; S2 shows the warning | §8 |
| T8 | A lost phone or Mac keeps access | **S1** | Owner-signed client list; forgetting a device removes it at the cloud host |
| T9 | The router sends one workspace's operations or launch env to another, or a workspace writes or reads data on the cloud host | **S2** | Every forwarded operation and env request is checked against the connection's machine and project. The cloud host stores no workspace data: there is no git or file endpoint on 8791, and recovery uses Fly volume snapshots, not a mirror (§7) |
| T10 | A compromised image or dependency | **S5** (scan); **S1** (pinning) | Image digests pinned per release (S1); image and dependency scan before go-live (S5) |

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
- **Credentials on 8791.** Every request carries either the machine token (control channel, launch env) or a per-launch bearer (MCP, and from S4 secret injection).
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
- **The token.** `fly tokens create deploy -a <name>-workspaces`. Fly: "App-scoped tokens are limited to managing a single app and its resources" ([tokens](https://docs.fly.io/security/tokens)). It is a Fly secret on the host app only.
- **Caps.** The cloud host enforces these before every Machines API call:
  - `max_running` (3);
  - `max_machines` (10, including stopped ones);
  - allowed sizes only (no performance or GPU sizes);
  - `max_machine_hours` (300 a month, with Needs you at 80%);
  - `max_creates_per_hour` (6).

  A refusal is audited and raised in Needs you.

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
  - **Separate, spend-capped keys for cloud use.** The approval sheet recommends them and labels each key "cloud-only" or "shared with Mac":
    - an Anthropic Console workspace key with a monthly spend limit (per-workspace limits are documented; the API for them is in early-access preview, [spend limits](https://platform.claude.com/docs/en/api/beta/organization/spend_limits/set));
    - an OpenAI project key with "Enforce a hard limit" (OpenAI notes "Enforcement is not instantaneous", [spend limits](https://developers.openai.com/api/docs/guides/spend-limits));
    - a fine-grained GitHub token limited to the cloud repos.
  - **Per-project release.** The vault releases only what that project allows.
- **The fix (S4): placeholder injection.**
  - The agent's env holds `sbx_secret_…` placeholders. When the transparent proxy sees the SNI of a host that carries a secret, it tunnels that connection to 8791, opening the tunnel with the current launch's bearer, which the agent never handles. The cloud host terminates TLS and swaps in the real value **for that host only**. Bulk package traffic keeps going straight out through the proxy.
  - GitHub moves to per-repo, one-hour GitHub App installation tokens, with default-branch deletion, force pushes, tag pushes and merges refused unless a device-signed grant exists (§4).
  - `egress = "none"` (only the harness API, through the proxy, after setup) matches Codex cloud's default.
- **Exception.** A self-hosted Claude `setup-token` cannot be swapped at a proxy without intermediating it (§8). It stays a real value in env, which is one reason API keys are recommended for unattended cloud work.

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
  1. Tells the cloud host to stop every workspace machine, cancel launches, delete every workspace volume snapshot, revoke OAuth grants upstream where the server supports RFC 7009, delete the vault, and stop answering.
  2. Tells the **relay** to forget the cloud device. This works even if the cloud host does not cooperate.
  3. Shows a checklist: each key's vendor console link, a vendor sign-out for each per-machine harness login (the file stays on its stopped volume, §6.3), and `sideboard cloud rotate fly-token` for when the Mac is next open.
- **Lost device (T8).** The Mac forgets a lost phone (Settings → Remote), and the owner-signed client list drops it at the cloud host. A lost Mac is removed from the phone the same way. If the Mac was the owner, the phone's Lock my cloud is the path.

### 2.8 Posture compared

| | Mac today | Cloud, S2–S3 (preview) | Cloud, S4 and later | Claude Code on the web | Codex cloud |
|---|---|---|---|---|---|
| Who runs the machine | The person | The person (their Fly account) | The person | Anthropic | OpenAI |
| What a prompt-injected agent can read | The person's whole user account: home, other repos, `~/.ssh`, cloud CLI logins | One repo; its project's keys in env | One repo; placeholders only | One repo; environment variables are readable ("Anyone who uses the environment can read the values"); network secrets are not | One repo; environment variables are readable; secrets "are removed before the agent phase starts" |
| API keys | Project env | Env; cloud-only, spend-capped keys recommended | Swapped at the proxy, off the machine | "Network secrets", added by Anthropic's proxy outside the VM | Available to setup scripts only |
| Agent network | Full, including VPN and LAN | Allowlist by default | Allowlist; secret hosts via the proxy; `none` available | Limited by default; the Anthropic API stays reachable even at None | Off by default during the agent phase; allowlist presets; GET/HEAD/OPTIONS-only option |
| GitHub | The person's full `gh` login | A vault token (fine-grained recommended) | Per-repo App token; branch and merge rules at the proxy | Proxy: attached repos only; no branch deletion or tags; GraphQL rejected | (not compared) |
| Lateral movement | None needed | Blocked: network, firewall, credentials | Same | Per-session VM | Per-task container |
| Who else sees code and keys | Nobody | Fly, and anyone with the Fly account | Same | Anthropic | OpenAI |
| Who patches it | The person | The person (`upgrade`) | The person | Anthropic | OpenAI |

Sources: [Claude Code on the web](https://code.claude.com/docs/en/claude-code-on-the-web), [cloud environments](https://code.claude.com/docs/en/cloud-environments), [Codex cloud environments](https://learn.chatgpt.com/docs/environments/cloud-environment), [Codex internet access](https://learn.chatgpt.com/docs/cloud/internet-access).

**Reading the table:**
- **Against the Mac:** a cloud workspace is more contained. The new surfaces are an always-on host holding the vault, the relay as a dependency, Fly as a trusted party, and agents running unattended.
- **Against hosted peers:**
  - Through S3 the stack is **weaker**: keys in env, and an allowlist rather than no network.
  - From S4 it is roughly **equal to Claude Code on the web**, with more usable GitHub handling (GraphQL is parsed, not rejected) and merge rules at the proxy.
  - It is **looser than Codex cloud's default** unless `egress = "none"` is chosen.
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
    Edge["MCP edge (#578)<br/>not used in v1"]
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

Not used in v1. Later, Dev previews or a workspace serving MCP over HTTP could use the edge's existing contract (`ws.` zone, after a Public Suffix List entry). Until then, a workspace's Dev port reaches the desktop as a port forward over E2E.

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
| Per-machine harness login | Every snapshot of the volume deleted, the file deleted (the machine is started with launches disabled if needed), a fresh snapshot taken, older ones deleted; the person is told to sign out at the vendor | Sign in again |
| Workspaces-app token, vault key | `sideboard cloud rotate` | Same |
| Everything | Lock my cloud (§2.7) | — |

Vault values never go into the Machines API config (`env` and `files` persist there) or onto a volume. The workspace host fetches launch env over 8791 per launch and keeps it in that process tree's memory, so **a stopped machine holds no vault values at rest**.

**The exception is a per-machine harness login file**, written by the harness itself when the person signs in on that machine (§8). It sits on that workspace's volume (and its snapshot), for example Codex's `~/.codex/auth.json` after `codex login --device-auth`, or Claude's login after an in-machine sign-in. It is never in the vault and never pushed.
- **Revoke.** The cloud host:
  1. deletes every snapshot of that volume;
  2. starts the machine with launches disabled if it was stopped;
  3. deletes the login file;
  4. takes a fresh snapshot and deletes any older one;
  5. stops the machine again;
  6. asks the person to sign that session out at the vendor too.
- **Archive** removes the volume and every snapshot (§7).
- **Lock my cloud** deletes every workspace snapshot at once but only stops machines. The login file stays on a stopped volume until that workspace is revoked, archived or destroyed. **Accepted** for that window, because Lock's checklist tells the person to sign each session out at the vendor, which ends it regardless of the file.

## 7. Workspace machines

- **Image.** `sideboard-workspace:<release>`: Debian, git, gh, Node 22, Python, common build tools, pinned `claude` and `codex` CLIs, and Sideboard core. It runs as three uids (`sideboard`, `agent`, `egress`), and the entrypoint installs nftables as root first (roadmap 6.2: core on Linux, headless).
- **Storage.** A volume per workspace (default 10 GB) at `/work` holds the checkout, `.context/`, the workspace host's store and any per-machine harness login. Fly's rootfs resets on start.
- **Recovery uses Fly volume snapshots, not a mirror.** Fly volumes are pinned to hardware, so a host without capacity cannot restart a workspace's machine.
  - **Scheduled snapshots are off.** Fly's snapshot settings are per volume, so the cloud host creates each workspace volume with Fly's scheduled daily snapshots turned off (S2 pins the exact Volumes API field). Turning them on later is not supported.
  - After each idle stop, the cloud host takes one on-demand snapshot of that workspace's volume with its workspaces-app token (the Volumes API, what `fly volumes snapshots create` calls), then deletes every older snapshot of that volume. Each workspace therefore has at most one snapshot.
  - If a machine cannot start, the cloud host creates a new volume from the latest snapshot and a new machine, then rebinds the workspace.
  - Workspace data never crosses into the cloud host: snapshots stay inside the provider, under the workspaces app. A crash mid-session loses work since the last snapshot. Pushed branches are always safe.
- **Archive.** The workspace host sends the chat record to the person's connected hosts (the Mac keeps it as an archived chat). The cloud host then:
  1. deletes **every snapshot** of the volume and lists them again to confirm none remain;
  2. destroys the machine and the volume.

  Archive is offered in Needs you after `archive_after`, never done automatically.
- **Waking.** A send, a Needs you answer, opening something that needs a live process, a schedule, or the Lead's `send_to_chat` reaches the cloud host. The cloud host then:
  1. calls `POST /v1/apps/<name>-workspaces/machines/<id>/start`;
  2. waits on `GET …/wait?state=started`;
  3. waits for the workspace host's ready ping;
  4. forwards the operation.

  The chat shows "Waking…" meanwhile. Opening a chat only to read it serves the cached row and wakes nothing.
- **Idle stop.** After `idle_stop` (15 minutes) with no turn running, no run script, no open terminal and no attached client. A pending ask does not keep a machine running: its header is cached on the cloud host, and answering wakes the machine.

| Path | Fly's part | Expected to ready |
|---|---|---|
| Suspended (2 GB or less only) → ready | "a few hundred milliseconds" | ~0.5–1 s |
| Stopped (default 4 GB) → ready | "Usually … well under a second" | ~3–6 s |
| Snapshot lost (deploy, migration, maintenance) | A cold start, "about 2 seconds or more" | ~3–6 s |
| First create (image pull, volume, clone, setup script) | "maybe low double digit seconds" | ~30 s – 3 min |

Fly sources: [Machines overview](https://docs.fly.io/machines/overview), [autostop/autostart](https://docs.fly.io/launch/autostop-autostart), [suspend and resume](https://docs.fly.io/reference/suspend-resume). Suspend needs memory "≤ 2 GB", no swap and no schedule, and "Snapshots aren't guaranteed to persist". The Sideboard part of each figure is an estimate that S2 measures.

## 8. Harness credentials and plan terms

| Credential | Allowed | Path |
|---|---|---|
| Anthropic API key, Bedrock, Vertex | Yes | Vault → launch env (S2), then a placeholder (S4) |
| Claude subscription via `claude setup-token` | **Self-hosted: on our reading, yes.** `setup-token` is for "CI pipelines, scripts, or other environments where interactive browser login isn't available" ([authentication](https://code.claude.com/docs/en/authentication)), and in a self-hosted stack no third party collects the token. **Hosted: no.** Third parties "may not collect, store, or intermediate Claude.ai credentials or session tokens" ([legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)); the person signs in to the unmodified `claude` binary inside their own machine, which the same page allows "including where a platform hosts Claude Code" | Self-hosted: vault → launch env, using the `claude` CLI, not the Agent SDK (the page tells SDK developers to use API keys). Off by default. Hosted: per-machine sign-in only |
| OpenAI API key | Yes ("still the recommended default for automation") | Vault → env, then a placeholder |
| Codex with a ChatGPT plan | Per machine only: "Do not share the same file across concurrent jobs or multiple machines"; "Do not use this workflow for public or open-source repositories" ([CI/CD auth](https://learn.chatgpt.com/docs/auth/ci-cd-auth)) | `codex login --device-auth` on that machine, with the code in Needs you; deleted on archive |

**T7, accepted, non-security.** If Anthropic reads self-hosted `setup-token` use differently, the risk is action on the person's subscription. Plan limits "assume ordinary, individual usage", and several parallel unattended agents may not count as ordinary. Mitigations:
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
# workspaces_org = "matt-workspaces"   # optional stronger isolation (T2b)

[host]
size = "xs"              # Fly: shared-cpu-1x 256 MB

[workspaces]
size          = "large"  # Fly: shared-cpu-4x 4 GB
volume_gb     = 10
idle_stop     = "15m"
idle_mode     = "stop"   # "suspend" only when size is 2 GB or less (Fly limit)
archive_after = "14d"    # offered in Needs you, never automatic
egress        = "allowlist"  # "allowlist" | "none" (S4) | "full"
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

Idle means 3 kept, stopped workspaces. Active means 5 kept workspaces, 100 machine-hours a month and 20 GB of egress.

| People | Idle | Active |
|---|---|---|
| 1 | $8.19 | $16.16 |
| 5 | $40.95 | $80.80 |
| 25 | $204.75 | $404.00 |

Ways to change the cost:
- Volume snapshots: Fly's first 10 GB of snapshots are free. One kept snapshot per workspace, plus one day of automatic snapshots, can exceed that with several 10 GB workspaces. The rate beyond 10 GB is not in the table; S2 records it here.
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
2. **Volumes are pinned to hardware.** Recovery restores the latest volume snapshot onto a new volume and machine (§7). Work since that snapshot (taken at the last idle stop; scheduled snapshots are off) can be lost if a host fails mid-session.
3. **The cloud host is a single machine.** If it is down, cloud workspaces are unreachable and their MCP calls fail, though running turns continue.
4. **256 MB may be too small** for the cloud host. Measure in S1.
5. **Message size limits.**
   - The relay's WebSocket servers set no `maxPayload`, so `ws`'s default (100 MiB) applies. The edge's tunnel uses 1 MiB (`edge/server.ts`, `edge/tunnel-client.ts`).
   - The limits that bind a cloud workspace are the host protocol's own caps on the `media` op (`remote/phone-media.ts`): **1.5 MB per image** (larger images are re-encoded smaller) and **180 KB per text file** (truncated).
   - Large diffs and file trees from a workspace hit the same caps through the cloud host. S2 adds paging for them rather than raising the caps.
6. **Storage cost creep** from kept workspaces.
7. **Operating burden.** The person patches their own stack. `status` flags a release behind the app.

## 15. Open questions for the person

1. **Accept the self-hosted `setup-token` reading (§8) for preview?** Or use per-machine sign-in only?
2. **Roadmap 6.3** says Sideboard Cloud runs on Sideboard's machines. Change it to self-hosted first, in S1? Recommended.
3. **Teams:** one stack per person until Teams? Recommended.
4. **Workspace size:** 4 GB that stops by default, with 2 GB plus suspend per project? Recommended.
5. **Go-live:** ship S2–S3 only behind the preview switch, and require S4 and S5 before cloud workspaces are on by default? Recommended.

## 16. Slices and security acceptance checklists

Each slice is one or more PRs, each tested without deploying (fake providers, recorded Machines API calls, local Docker). A person runs every real deploy. **A slice is done only when every check in its checklist passes and the result is attached to its PR.** The scripts named here are created by the slice that owns them, under `scripts/cloud-sec/`. Secrets used in tests are canaries (`SBX_CANARY_<random>`), so a leak is found by searching for them.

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
10. **Lock my cloud from the phone.** With the cloud host up, Lock my cloud is sent from the phone simulator. Within **10 s**: the vault file is gone, the relay no longer lists the cloud device, and any further client operation is refused. The time is measured and attached.
11. **Lock when the cloud host does not cooperate.** With the cloud host frozen (`SIGSTOP`), the phone's Lock makes the relay forget the device within **5 s**, and the checklist screen appears.
12. **Audit tamper.** Editing one middle entry makes the verifier report a break, and the Mac's copy still holds the original.
13. **Lost phone.** After the Mac forgets a phone, that phone's next operation on the cloud host is refused.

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
13. **Recovery drill.** Stop A and let the cloud host snapshot its volume. Simulate a failed start: the cloud host restores onto a new volume and machine, and A's checkout, `.context/` and chat store are intact. The snapshot and restore calls are in the audit log, and the snapshot is visible only under the workspaces app.
14. **Revoke reaches a running turn.** Revoking a project key during a turn kills that project's agent processes within **10 s**, and the next launch env lacks the key.
15. **Lock my cloud with machines.** With 3 machines running, every machine is stopped within **30 s** of Lock, as reported by the Machines API.
16. **No vault values at rest, and harness logins leave snapshots.**
    - A stopped machine's volume, its snapshot and its Machines API config contain no vault canary.
    - A fresh volume reports scheduled snapshots off, and each volume has at most one snapshot after any idle stop.
    - With a canary harness login file on A's volume:
      - after **revoke**, every snapshot of A's volume is restored to a scratch volume and none contains the file, and the live volume does not either;
      - after **archive**, the snapshot list for the volume is empty and the volume is gone;
      - after **Lock my cloud**, the snapshot list is empty and the checklist names the vendor sign-out.

### S3 The shared broker in the cloud host, with tool policy

PRs: #579 behind `VaultBackend` on 8791; a separate OAuth grant per host; per-server tool lists; `mcp-write` Ask; device-signed answers; MCP calls in the audit log.

Checklist:
1. **Project binding.** A bearer from project A used on project B's server returns 403. After the launch ends it returns 401.
2. **Live revoke.** Disabling or revoking a server (from the phone) mid-stream aborts it within **2 s**, and the next request returns 403.
3. **Tool lists.** A denied tool is absent from `tools/list` (JSON and SSE responses), and `tools/call` on it returns an MCP error that is audited.
4. **Destructive Ask.** A `destructiveHint` tool raises a Needs you row. An orchestrator's `send_to_chat` saying "allow" does not approve it, and neither does an answer signed by a non-client key. A person's answer does. A timeout returns an error to the agent.
5. **Separate grants.** Against a test server with rotating refresh tokens, after 3 refresh cycles on each host, both the Mac and the cloud host still work.
6. **No MCP secrets on the machine.** In the spawn-interception dump, OAuth access tokens, refresh tokens and header-value canaries have **0 hits**. Only the per-launch bearer is present.

### S4 Egress placeholder injection and the GitHub App

PRs: secret rules on 8791; `sbx_secret_…` placeholders in launch env; the GitHub App with per-repo installation tokens; branch and merge rules checked against device-signed grants; `egress = "none"`.

Checklist:
1. **Only placeholders on the machine.** In the spawn-interception dump plus a core dump of the agent process (`gcore`), real key canaries have **0 hits**.
2. **No swap off-host.** Putting the Anthropic placeholder into a request to `api.github.com` sends it unswapped, and the attempt is audited.
3. **Unknown hosts refused.** A request to an unlisted host is refused even when it carries a placeholder.
4. **GitHub scope.** A push to a repo other than the workspace's returns 403. Deleting or force-pushing the default branch, or pushing a tag, is refused. A merge without a grant is refused; with a person's device-signed grant it works; with a grant signed by an unknown key it is refused.
5. **Rotation without restart.** After rotating a key, the next request uses the new value, and the machine was not restarted.
6. **`egress = "none"`.** After setup, everything except the harness API (through 8791) is refused.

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
6. **Go-live decision.** The person approves turning cloud workspaces on by default. Until then the preview switch stays.

**Later, after go-live:** per-machine harness sign-in (Codex device auth, the hosted Claude rule); a second workspace provider (Modal); the hosted tier (provisioner, caps outside the tenant, billing, `ws.sideboard.build` previews after the Public Suffix List entry).
