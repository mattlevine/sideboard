# Prompt automations in the person's cloud

**Nothing is switched on:** no shipped host lists `prompt-automations` (`PROMPT_AUTOMATIONS_FEATURE`), so no Mac sends anything about a prompt automation and no screen shows the switch; the feature stays off until its last slice. The cloud host's side and the workspace's are built ([The cloud host](#the-cloud-host), [In the workspace](#in-the-workspace)). The Mac can fire and record one that is switched on (below); nothing can switch one on yet.

Command automations can already run in the person's cloud ([cloud-automations-sandbox.md](cloud-automations-sandbox.md)). This is the same choice for prompt automations: the switch **Continue in cloud when the Mac is closed** (`cloud/automation/cloud-switch.ts`), off by default, on both kinds. The cloud is the backup: the Mac runs an automation while it can.

## Decisions

- **One claim layer for both kinds.** Who fires an occurrence is decided as in [cloud-automations-claims.md](cloud-automations-claims.md). The layer sees a `ClaimedAutomation` (`id`, `when`, `safeToRunTwice`, `runLimitMs`). A command grant is one as it stands. `claimedPrompt` makes one from a prompt spec: never safe to run twice, and `promptRunLimitMs`: 60 minutes, or 15 for a schedule that can fire again within the hour.
- **A prompt run is an ordinary cloud chat**, not a sandbox run. It gets its own messages, store and history; only the claims are shared.
- **The switch is the approval.** The Mac signs a `PromptAutomationSpec` for one host with its device key, as for a command grant. A change to anything in it waits for the person. No agent tool or CLI command can sign.
- **What the switch shows proves nothing.** `isCloudSwitchOn` is for display only: it does not check the record's `seal` or its signature, so an edited record reads as on. Sending takes `cloudApprovalSealMatches` on the `seal`, then `verifyGrant` or `verifyPromptSpec`.
- **A spec fits one frame.** Its prompt and attachments travel whole in the `prompt-run` operation, and a workspace drops a frame over 1 MiB. `parsePromptSpec` refuses more than `PROMPT_CONTENT_BYTES_MAX` (768 KiB) of them, measured as they are encoded (`promptContentBytes`), not in characters.
- **Every run is a workspace of kind `automation`, with a shell.** A project adds its checkout, GitHub and the cloud keys the spec names. With none there is no repository, no GitHub and no key, not the shared ones either (`hasNoRepo`, `launch-release.ts`). Any agent the cloud runs may run either.
- **The spec says what the run uses** (`uses`, [below](#what-a-run-uses)), and carries `v: 2`. A spec of another version is refused.
- **Every run is held to the takeover limits** (`takeoverLimits`, `cloud/host/machine-registry.ts`), as a workspace taken over from a silent Mac is.
- **No device can make one.** `promptAutomation` on a create and the `automation` kind are dropped or refused from a device; only the host's own claim sets them.

## What a run uses

The Mac is to work this out and show it once, as the approval (`RunInventory`, `TakeInventory`); nothing does yet. `RunUses` is part of the signed spec. `parseRunUses` takes it on every side.

| Field | What |
|---|---|
| `folder` | Where the run starts, at its Mac path |
| `source`, `instructions` | Files it reads, read-only; `instructions` are the agent's instruction and memory files |
| `state` | Files it writes, data only (`state-file-rule.ts`); they come back to the Mac |
| `limits` | The connections it uses (`vercel`, `supabase`) and what each may be asked, as a command grant's |
| `queries` | Every database query it may send, in the exact text: at most 100, 8,000 characters each and 100,000 together, with no hidden characters |
| `projectKeys` | The project's cloud keys it gets, by name. Never a connection's token, GitHub's or an agent's own |
| `mcp`, `tools` | Shared MCP servers by id; programs it needs |
| `network` | `sealed` with the sites it may reach, or `open` |
| `command` | A program the job always runs |
| `postsTo` | The Mac chat it posts to, and the agent for a cloud chat that stands in for it |

Files are single files under the Mac's home folder (`named-files.ts`), at most 50 together and 5 MB each for source and state. A path spelled as a folder is refused; the parser reads no disk, so a folder spelled like a file is the Mac's to refuse when it reads it (`readNamedFile`). Nor may a run name a file of keys or a sign-in, to read or to write (`secret-paths.ts`): `.env` files (also `prod.env` and the like), key, secrets and service-account files, the tools' sign-in folders, anything in `~/.claude` or `~/.codex` that is not an instruction or memory file, and `~/Library` outside synced documents, Sideboard's own app data with it. A command automation's files are checked as before.

A site is a public host name; private names, GitHub, the connections' vendors and the agents' vendors are never listed.

- **A sealed run** (`isSealedRun`) is to reach only its sites, its connections' vendor hosts and what its agent and GitHub need: no web tools, no GitHub writes, no HTML artifacts, no remote images.
- **An open run holds nothing that reads data** (`readsData`): no connection, project key or MCP server. The parser refuses the mix.
- **Database queries are pre-approved.** A run nobody watches may send an `sql` query only when the signed spec carries it, word for word (`queryAllowed`). The Mac is to read them from the approved source without running it, so one sent only when something is found is covered, and to show them with the rest; where it cannot read one, it says so (`RunInventory.notCovered`) and the cloud refuses that query. Nothing the run does adds one. A script that writes the date, or anything else that changes, into a query sends a text nobody approved: the database has to work it out (`now()`). Logs and metrics are bound by `limits`, not by their text.
- **One machine is sealed or open for good** (`PromptAutomationRef.sealed`): a change makes a new workspace.

Nothing enforces the sealed rules or the query list yet, so the host does not run a spec that needs them (below). A run's workspace is released only the project keys its spec names and offered only the shared MCP servers in `mcp` ([The cloud host](#the-cloud-host)).

## A Mac that does not claim them

An app from before this, or one downgraded to it, runs a switched-on schedule and claims nothing, so the host must not run it too.

- A Mac that claims prompt automations says `prompts: true` on every claim, beat and stop. `MacAutomationBeat` does that when its claim source has `claimsPrompts`.
- The host fires a prompt automation only if the last message it took from a Mac said so, and no connected owner Mac has yet to say it (an older app with no command automations never speaks).
- What it does not fire waits. An occurrence more than 2 minutes late moves to the next once the Mac is known to be old: its message did not say so, or one has been connected and silent about it for 2 minutes. So nothing is repeated when the Mac is updated, and a Mac that has only just connected costs nothing.
- A Mac that said so and then closed is the case the switch is for: the cloud fires.

## A host restart during a run

A command's run ends with the host process, so its claim ends as not counted. A prompt's turn goes on in its workspace, so the claim is kept: the claim layer calls `resume(occurrence, run)` with the claim's run id, and the run ends when that promise settles (or at the run limit). Nothing else of that automation fires meanwhile.

While the host cannot tell yet (locked, not serving, or its workspaces not ready), `resume` **throws**: the claim stays pending and it is asked again. A returned promise that rejects ends the run as failed and frees the claim, so `resume` is not an `async` function. If the claim runs out before the host could follow the run, `ended` stops its machine, and the next firing waits for that, so `reset` does not stash under a turn still going.

Before the claim layer counts the time limit against a run it is not following, it asks `finished(occurrence, run)` whether the journal already says how the turn ended. A host that restarted and waited past the limit for a device records the run as it went, not as timed out.

## What is where

| File (`packages/core/src/`) | Holds |
|---|---|
| `cloud/automation/prompt-types.ts` | Spec, signed approval, upload commands, host row, Mac and host records, feature name, limits |
| `cloud/automation/prompt-spec.ts` | `parsePromptSpec`, sign and verify, `promptVersionOf`, `promptRunLimitMs`, `claimedPrompt`, `parsePromptCommand` |
| `cloud/automation/run-uses.ts`, `run-uses-spec.ts`, `secret-paths.ts` | What a run uses, the Mac inventory's shape, the parsers of both uses and files, and the files never named |
| `cloud/workspace/run-folder-wire.ts` | A run's files to the workspace (`run-files`) and its state back (`run-return`), in parts |
| `cloud/automation/cloud-switch.ts` | The label, and `isCloudSwitchOn(record)`. An existing command approval reads as on |
| `cloud/automation/types.ts` | `ClaimedAutomation` |
| `cloud/workspace/wire.ts` | `WorkspaceKind`, `hasNoCheckout`, `PromptAutomationRef` on the boot |
| `cloud/workspace/prompt-run-wire.ts` | The `prompt-run` operation and `promptRunEndOf` |
| `cloud/host/host-automation-wiring.ts` | `HostPromptAutomations`, the host's side of the claims |
| `cloud/host/host-prompt-automation-store.ts` | The host's approvals, encrypted beside the command automations; uploads, pauses, what is missing |
| `cloud/host/host-prompt-automation-files.ts` | An approval's source files, state set and tokens; the bundle made of them; the state a run returns |
| `cloud/host/host-prompt-automation-folder.ts` | `run-files` to the run's workspace and `run-return` back |
| `cloud/host/host-prompt-automation-release.ts` | The project keys and MCP servers a run's workspace may have |
| `cloud/host/host-prompt-automation-run.ts` | One firing: the workspace, the `prompt-run`, how it ends, what stops it |
| `cloud/host/host-prompt-automation-workspace.ts` | The one workspace per automation: found, made, retired |
| `cloud/host/pool-runs.ts` | What the workspace pool does differently for a run's machine |

Ask `hasNoCheckout(kind)`, never whether there is a kind: an `automation` workspace has a repository, keys and GitHub.

## Mac: firing

`orchestrator/schedule-runner.ts` asks `scheduleGate(id)` as the command runner does. One with no gate (every one that is switched off) fires without asking, and keeps its follow-up behavior in a chat with a turn open. A ticket-assigned one is never asked about.

- **Timer:** `dueAt`, with **no back-off** after failures, as a command automation has none. Held back on the Mac, the cloud would take the occurrence for one the Mac missed. Three failures in a row still show in Needs you.
- **Before firing:** `claim`. `run`: fire. `skip`: the next time moves past the occurrence, with no run row (`skipScheduleRun`). `waiting`: nothing fires, and Run now says why. Turned off or deleted while it asked: the claim closes and nothing runs.
- **Sent to wait** behind a turn already open in its chat (`followUp: 'queue'`), never joined onto its message: the run is found by its own message, and a joined one keeps the earlier time.
- **Recorded when the turn ends**, as every prompt automation is ([Run results](architecture.md#run-results)). `done(true)` only for a run that counts. A restart closes the claim through the gate's own ledger (`unknown`), so only the Mac's run row is left to settle. A run another live process holds is left to it for an hour (the longest a claim lasts), in case its process id was reused.
- `run.ended` is ignored: a turn is never stopped for it.
- A claim that moves a firing time calls `changed` (`cloud/automation/mac-wiring.ts`), which arms both kinds.
- **What is claimed** (`cloud/automation/mac-prompt-source.ts`): an enabled schedule whose `PromptCloudRecord` (`store/schedule-prompt-cloud.ts`, `automation-prompt-cloud.json`) has a `hostSpec`. The sync writes `hostSpec` from the host's rows, only for one that is `ready`, not paused, and matches the spec's hash. `recordedCloudAutomations` sets `claimsPrompts`, so the host fires only for a Mac that asks. Nothing writes an approval yet; whoever does calls `rememberPromptRows` with the host's rows after a command too.

**Project:** `ScheduledTask.projectPath`, a registered project's path, or null (`store/schedule-project.ts`). `scheduleProjectPath` gives what a cloud run would check out: the chat's project for a chat target. The app's field (`AutomationProject.tsx`) shows only when the host lists `prompt-automations`; MCP `create_schedule` / `update_schedule` take `project`, and the CLI `schedule add --project`. It does not change the run on the Mac.

A claim on the Mac exists only in the desktop app. `run_schedule` from an agent's MCP process, `sideboard schedule run` and the timers of `sideboard serve` fire with no gate, so whoever adds the approval must hold or route those for a switched-on one. `sideboard serve` runs command automations with no gate too.

## In the workspace

Built (`cloud/workspace/`): the image says it runs the `automation` kind, and takes a `prompt-run` operation only from `PROMPT_RUN_PRINCIPAL`. Nothing lays a run's files out or returns them yet: it ignores `run-files` and `run-return`, and refuses a `prompt-run` that names a `bundle`.

| File | Does |
|---|---|
| `prompt-run.ts` | The operation; the run on its queued message, then on its turn; `promptRun` on the event that ends it; `automation_cannot_run` |
| `reset-checkout.ts` | Back to the default branch before a run |
| `mac-path.ts` | The link from the Mac's checkout path, made by root at boot (both supervisors) |

- **One run is one turn.** A follow-up in the same chat is no run. If the runner continues a crashed turn by itself, the run has already failed: a crashed turn does not count. That follow-up is still unwatched: it is told so, and what holds for the run's environment and checkout holds for it.
- **A file never sent is not sent here.** A carried chat brings the files in the Mac's composer. A turn takes only what its message was sent with; those stay in the composer and go home with the chat.
- **A run id runs once**, whatever operation carries it. The same operation id sent again, also after either side restarts, is answered from its receipt on the volume (a refusal included); another operation id for a run already taken answers `applied` with `already`.
- **The reset happens inside the run's turn**, in setup's queue, not while the operation is handled: a first run waits for the clone and setup, and Stop still works. A reset that fails ends the run with the reason, and the agent is not started. The host's own follow-up to that turn (the runner's retry or crash-continue, which answers no message) resets first too, so it cannot start on an earlier run's files. A message the person sends afterwards is theirs and runs on the files as they are.
- **Nothing is thrown away.** Uncommitted and untracked files are stashed, a commit that only that checkout holds gets a `sideboard/kept-…` branch, and ignored files stay.
- **The reset is not a clean checkout.** An earlier run's agent had a shell there, and a file marked skip-worktree, one listed in `.git/info/exclude` or a rewritten remote URL outlives the reset. Nothing may be trusted because it ran.
- **Only an automation's own workspace is reset**, only when asked, and only when it has a repository. A `prompt-run` into a person's workspace runs on the files as they are.
- **Refused while another chat there is working**, when it would reset: the files would move under it.
- **A new run chat is `startedBy: person`**: they signed its words. An existing chat keeps its settings.
- **A machine that stops mid-run** says so when it starts again (`workspace-store.ts`), with the run's end.
- **A run gets only keys confirmed cloud-only**, in an automation's own workspace on any host (`launch-release.ts`), and none of the account's claude.ai connectors. `leave_note_for_mac` refuses in an automation workspace.
- **No Vercel or Supabase token in a run's environment.** The host releases neither `VERCEL_TOKEN` nor `SUPABASE_ACCESS_TOKEN` to an automation's workspace; for a run sent into a person's workspace, which gets that workspace's keys, the workspace takes them out (`cloud-spawn.ts`).
- **No env files in an automation's workspace** (`host-workspaces.ts`): a mirrored `.env` would pass none of those rules.

## The cloud host

Built, and reached where the host lists both features (`CloudHostOptions.lists`; tests set it).

- **Not listed yet.** `shippedHostLists()` leaves `prompt-automations` out, so no shipped host takes an upload or fires one. The last slice adds it.
- **A command automation under the same id.** A prompt approval, paused or not, gives way to a command grant the host holds under its id (the Mac removes a grant once its schedule is no longer a command). The row says `it is a command automation now`.
- **Switched off during a run.** `holds` stays true until the run's end has been told, so it goes to the prompt side.
- **Workspace shape.** `workspaceShape` (`host-prompt-automation-workspace.ts`) is the one place a run's kind and repository are chosen.
- **Ready.** A spec can run when this Mac signed it for this host, the host has a workspace pool, its agent has shipped, it starts a new chat each time, it has a clock trigger, the host holds the set of files it was approved with and a token for each connection, and it uses nothing the host cannot give yet: no connection, project key, MCP server, command, chat to post to or sealed network. Each of these is reported in `missing` and never fires. A missing sign-in does not make it unready: the firing fails and says to sign in.
- **What it keeps.** Beside the approval, in the command automations' encrypted store and gone with Lock: the set of source files, the state set (as a command automation's: from the Mac or the cloud, numbered) and the connections' tokens. `prompt-remove` deletes them; how new the newest approval and set were is kept.
- **A new approval** (`prompt-put`) carries the signed spec, the signed set of source files, every file and the tokens. All of it is checked before anything is written: both signatures, that neither is older than one already taken, `runFilesProblem`, the set made for this spec and these source files (`promptVersionOf`), and a token for each connection. Where it names the same state files, the host keeps its own state; otherwise the Mac's files are where the cloud starts.
- **Until the Mac sends one**, the approval held runs, with its files. `prompt-version` brings new source files under it, and one signed for a changed spec is refused.
- **The rest of what the Mac sends.** `prompt-state`: its state after a run that counted (a newer cloud state stays). `prompt-took`: it wrote a cloud state. `prompt-seen`: the version of the files it has. `prompt-keys`: tokens, where `runKeysProblem` is null for the held spec. `automation-state` reads the state set back.
- **A token is read only through `keyValue`**: named by the approval, not paused, the host serving. Nothing calls it yet, and no token is sent to a workspace.
- **One firing.** The run takes one of the four places command runs share, reads the automations' budget, finds or makes the workspace, wakes it, and forwards `prompt-run`. The operation's id comes from the claim's run id, so a resend after a lost answer is one run. The chat is `auto_<run id>`.
- **The run's files.** A spec with a folder, a command or any file: the host sends them as `run-files` before `prompt-run`, which names their `runDigest`, and the workspace must answer with that digest. A workspace takes none yet (above), so such a firing fails there.
- **State comes back** from a run that counted (with a command, one whose command succeeded), under the approval it was sent under. The host asks `run-return` before it stops the machine, and keeps it as the cloud's next state set, unless the Mac replaced the set during the run. A return it cannot keep raises a `did not keep its state` alert and changes nothing of the run.
- **Only what the approval lists.** A run's workspace gets the sign-in, GitHub as any workspace does, the project keys named in `projectKeys` and the shared MCP servers in `mcp`. With the approval gone, or naming another project: no key and no server.
- **A restart.** What a firing needs to be followed is written down, encrypted: its run id, the time it ends, the workspace it was sent to, the approval it was sent under and the digest of the files it was sent. `resume` wakes the workspace, sends the same operation again (its receipt runs it once) and waits for the turn's event. A refusal ends the run with its reason: the workspace keeps it against the operation id, so asking again gets the same answer. A workspace with no receipt for the operation is sent the files again first, and only if they still make the same digest. A run that never reached a workspace is started. One whose automation was paused since, or whose approval changed, is stopped and nothing is sent.
- **No overlap.** A kept workspace that still has a turn going is left alone, and the firing fails. A machine being stopped after an abandoned run is waited for first.
- **Time limit.** The host ends a run a minute before its claim would. With a question open in **this run's chat** it records `it is still waiting for your answer`, leaves the machine to be answered, and raises no failure alert. Otherwise it stops the machine. An earlier run's unanswered question says nothing of a later one.
- **Questions** asked in a run workspace push.
- **A run that did not count** raises an alert at once, with the reason: its chat on the Mac has no alert of its own. One alert for each automation and reason, so a short schedule does not fill the queue, raised again each day it goes on: a little short of 24 hours after the last, so a daily run that fails slightly earlier than the day before is not skipped. A reason in the model's words (`promptRun.cannot`) is one reason however it is put, and never changes the kind of alert. A budget refusal from the host raises the `stopped` alert instead, once a day. A run nobody can account for is told as a command's is.
- **One workspace per automation**, named `<stack>-ws-w-autoruns-<id>` on Sprites. It is replaced when the project, agent, permissions or release change. Deleting the automation, or replacing its workspace, archives one that has chats (a Mac keeps the copy first) and deletes one that never did.
- **Its own money and room** (`pool-runs.ts`). A run workspace is paid from the automations' monthly budget. It does not count against the workspaces' `max_running`, `max_machines`, machine-hours or spend limits, and their budget stops pass it by. The automations' budget stop ends every run and stops its machines, and no other. Lock stops both kinds.
- **Held turn events.** `promptRun.cannot` is a model's words, so the journal keeps only `promptRun.run` and, when the run could not do its work, fixed words that say so; the host reads the reason from the event before it is journaled.

### Later

- **A run's folder** (workspace): take `run-files` (`parseRunBundle`) and answer with the bundle's `runDigest`, lay source read-only and state writable at their Mac paths after any reset, apply `sealed` from the boot, answer `run-return` with the state of a turn that counted and the paths that were missing. Files for a run it has already taken change nothing. It runs `command` as its own user, and not on code an earlier agent could have changed.
- **Keys and limits** (host proxy): the connections' tokens stay with the host (`keyValue`), the sealed rules, and each run's requests held to `limits` and, for database queries, to the spec's `queries` (`queryAllowed`). Each part that is built comes out of what makes a spec not ready.
- **Inventory** (Mac): a `TakeInventory`. It reads each query as the exact text the source sends and lists the rest in `notCovered`. A source edit that changes them is a changed spec, which waits for the person, so it is not sent as a new version under the old one. A trial run before arming exercises what only happens when something is found, on made-up data, or says it did not. It also has to keep secrets out of the files it proposes: the parser goes by the path, so a key in a file with an ordinary name passes it.
- **Approval and the way home** (Mac): `PromptCloudRecord` in a file of its own, the upload, and what the Mac does with a row that has `promptAutomation`. Until then, such a row is a cloud workspace like any other to the Mac, and its return carries files: a chat-only return needs `noCheckout` for the kind in `cloud/workspace/handover.ts`. A host without `prompt-automations` lists no rows, so the Mac claims none. The upload turns `scheduleProjectPath` into `PromptProject`, and sends `prompt-seen` for the files the Mac has. Nothing yet keeps a return's `missing` paths or its command's record, or raises an alert for files that are behind the Mac's. `prompt-remove` archives the workspace, so chats that should stay reachable there go home first.
- **A run already going on the Mac** continuing in the cloud, chat-bound automations (a run sent into a person's workspace has that workspace's keys and servers, so these need their own narrowing), data files, orchestration tools and the ticket trigger.
