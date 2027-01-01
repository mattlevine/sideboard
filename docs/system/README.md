# Sideboard system docs

Canonical instructions for agents working **on this repository** (not for Sideboard’s in-app orchestrator). Read these before changing code.

| Doc | When |
|-----|------|
| [glossary.md](glossary.md) | Project, workspace, chat, agent (Conductor/Orca-aligned names) |
| [architecture.md](architecture.md) | Layout, packages, how the phone remote, MCP, and desktop fit, process skills |
| [agent-rpc.md](agent-rpc.md) | Agent WebSocket JSON-RPC (replacing MCP for harness hooks) |
| [attention.md](attention.md) | One attention state per chat (needs input, failed, ready for review, working, idle, done): definitions, glyphs, Needs you, notifications; the one pull request label (Pending is yours, Review is theirs) |
| [agent-orchestration.md](agent-orchestration.md) | `taskState`, `notify_orchestrator`, orchestration cap, plans, deferred Slack reports, why not A2A HTTP / Claude Agent Teams |
| [conventions.md](conventions.md) | Build, test, docs, release |
| [safety.md](safety.md) | Human-only land/purge, user-gated merge, secrets, remote control, settings the Lead changes (person-confirmed cards, audit) |
| [deploy.md](deploy.md) | Marketing site + relay on Fly |
| [relay-account-events.md](relay-account-events.md) | What the relay records about an account (off by default to store or keep addresses), and what phones are told: new access, a phone that stops getting alerts, a cloud host that leaves |
| [dependency-security.md](dependency-security.md) | Vulnerable dependencies: what was updated, what was left and why, and how to scan the lockfile and images |
| [self-hosted-cloud.md](self-hosted-cloud.md) | Self-hosted cloud workspaces (cloud host + workspace machines on Fly), approved 2026-12-14: threat model, decisions, slices with security checklists. §21 (proposed 2026-12-15): workspaces on Fly Sprites, with phase 0 evidence. §25–§26 (2026-12-24, design only): one workspace and chat, mirrored between the Mac and the cloud; the cloud leads only while the Mac is offline |
| [cloud-automations-grant.md](cloud-automations-grant.md) | Cloud runs of a command automation: the approval, what is sent, the host's copy |
| [cloud-automations-run.md](cloud-automations-run.md) | Cloud automations: how a claim becomes a run and a record, the one switch, the machine's link to the host, stopping, versions, and what happens when a run ends. Off |
| [cloud-automations-responder-setup.md](cloud-automations-responder-setup.md) | Cloud automations: how the person sets up and approves the responder on the Mac, and how its config and keys reach the host. Off |
| [cloud-automations-responder.md](cloud-automations-responder.md) | Cloud automations: the model call that judges a run’s output, what the host guarantees about it, its bounds, when it is made and stopped, and when the same output is judged again. Off |
| [cloud-automations-keys.md](cloud-automations-keys.md) | Cloud automations: the machine holds placeholders, what the host lets through to each vendor, what counts as refused, and the calls for code that runs one. Off |
| [cloud-automations-alerts.md](cloud-automations-alerts.md) | Cloud automations: alerts, run history, a watch that stopped, a host that is gone, what a phone may do, and delivery to the Mac |
| [cloud-push.md](cloud-push.md) | Phone pushes from the cloud host: what is sent, how a phone is bound to the host, delivery, hold, old and new versions |
| [cloud-automations-claims.md](cloud-automations-claims.md) | Cloud automations: whether the Mac or the cloud fires each occurrence, claims, takeover times, the run limit, and what happens when the two cannot talk |
| [cloud-security-review.md](cloud-security-review.md) | Local S5 cloud review, accepted risks, Docker evidence, scans and remaining live checks |
| [cloud-automations-sandbox.md](cloud-automations-sandbox.md) | Command automations in the person’s cloud (on for a host that lists the feature): one Sprite per automation, a firing, its own monthly budget |
| [cloud-automations-prompts.md](cloud-automations-prompts.md) | Prompt automations in the person’s cloud: the shared contract and the seams between the Mac, the host and the workspace. Listed; each automation off until switched on; go-live steps |
| [cloud-automations-inventory.md](cloud-automations-inventory.md) | Cloud automations: how the Mac works out what a prompt automation uses, what may be listed, and what it can miss |
| [cloud-automations-mac.md](cloud-automations-mac.md) | Prompt automations on the owner Mac: the approval, what is sent and kept current, results home, firing once. Off |
| [cloud-automations-state.md](cloud-automations-state.md) | Cloud automations: state files going to the cloud and back to the Mac, when the cloud’s set is written, and what may be a state file |
| [slack-marketplace.md](slack-marketplace.md) | Slack collaboration scopes and Marketplace checklist. The remote is still the phone |

Recurring multi-item / fan-out work: follow [`.claude/skills/graph-engineering/SKILL.md`](../../.claude/skills/graph-engineering/SKILL.md) (`/graph-engineering`). A miss that will recur (you made it twice, or a person told you the rule): [`.claude/skills/skill-improver/SKILL.md`](../../.claude/skills/skill-improver/SKILL.md) (`/skill-improver`) — one sentence in the skill that owns it, in this change. Agent host methods: [`.claude/skills/agent-rpc/SKILL.md`](../../.claude/skills/agent-rpc/SKILL.md) (`/agent-rpc`). Desktop / npm cuts: [`.claude/skills/release/SKILL.md`](../../.claude/skills/release/SKILL.md) (`/release`). Long jobs: `/long-running` (Sideboard product skill; this repo also has [`.claude/skills/long-running/SKILL.md`](../../.claude/skills/long-running/SKILL.md)). New process guides go in `.claude/skills/<name>/SKILL.md`, not `.sideboard/skills`.

Product / user docs (not required for every change):

- [../agent-adapters.md](../agent-adapters.md) — adding a coding agent
- [../remote-integrations.md](../remote-integrations.md) — Settings map, Slack listen / destinations, Linear, connectors
- [../self-hosted-relay.md](../self-hosted-relay.md) — deploy the phone relay only, then point the Mac and phone at it
- [../COMPARE.md](../COMPARE.md) — vs Conductor / other boards
- [../../README.md](../../README.md) — product overview, [process skills](../../README.md#process-skills), [automations](../../README.md#automations)
- [../../CONTRIBUTING.md](../../CONTRIBUTING.md) — PR checklist
