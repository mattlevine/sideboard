# Prompt automations in the person's cloud

**Nothing is switched on:** no shipped host lists `prompt-automations` (`PROMPT_AUTOMATIONS_FEATURE`), so no Mac sends anything about a prompt automation and no screen shows the switch; the feature stays off until its last slice. The cloud host's side is built ([The cloud host](#the-cloud-host)). The Mac can fire and record one that is switched on (below); nothing can switch one on yet. The workspace's side is the contract below.

Command automations can already run in the person's cloud ([cloud-automations-sandbox.md](cloud-automations-sandbox.md)). This is the same choice for prompt automations: the switch **Continue in cloud when the Mac is closed** (`cloud/automation/cloud-switch.ts`), off by default, on both kinds. The cloud is the backup: the Mac runs an automation while it can.

## Decisions

- **One claim layer for both kinds.** Who fires an occurrence is decided as in [cloud-automations-claims.md](cloud-automations-claims.md). The layer sees a `ClaimedAutomation` (`id`, `when`, `safeToRunTwice`, `runLimitMs`). A command grant is one as it stands. `claimedPrompt` makes one from a prompt spec: never safe to run twice, and 60 minutes instead of 25.
- **A prompt run is an ordinary cloud chat**, not a sandbox run. It gets its own messages, store and history; only the claims are shared.
- **The switch is the approval.** The Mac signs a `PromptAutomationSpec` for one host with its device key, as for a command grant. A change to anything in it waits for the person. No agent tool or CLI command can sign.
- **What the switch shows proves nothing.** `isCloudSwitchOn` is for display only: it does not check the record's `seal` or its signature, so an edited record reads as on. Sending takes `cloudApprovalSealMatches` on the `seal`, then `verifyGrant` or `verifyPromptSpec`.
- **A spec fits one frame.** Its prompt and attachments travel whole in the `prompt-run` operation, and a workspace drops a frame over 1 MiB. `parsePromptSpec` refuses more than `PROMPT_CONTENT_BYTES_MAX` (768 KiB) of them, measured as they are encoded (`promptContentBytes`), not in characters.
- **With a project** the run is a workspace of kind `automation`: a checkout, a shell and that project's cloud keys. **Without one** it is an `orchestration` chat: no checkout, no shell, Claude only.
- **Every run is held to the takeover limits** (`takeoverLimits`, `cloud/host/machine-registry.ts`), as a workspace taken over from a silent Mac is.
- **No device can make one.** `promptAutomation` on a create and the `automation` kind are dropped or refused from a device; only the host's own claim sets them.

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
| `cloud/automation/prompt-spec.ts` | `parsePromptSpec`, sign and verify, `claimedPrompt`, `parsePromptCommand` |
| `cloud/automation/cloud-switch.ts` | The label, and `isCloudSwitchOn(record)`. An existing command approval reads as on |
| `cloud/automation/types.ts` | `ClaimedAutomation` |
| `cloud/workspace/wire.ts` | `WorkspaceKind`, `hasNoCheckout`, `PromptAutomationRef` on the boot |
| `cloud/workspace/prompt-run-wire.ts` | The `prompt-run` operation and `promptRunEndOf` |
| `cloud/host/host-automation-wiring.ts` | `HostPromptAutomations`, the host's side of the claims |
| `cloud/host/host-prompt-automation-store.ts` | The host's approvals, encrypted beside the command automations; uploads, pauses, what is missing |
| `cloud/host/host-prompt-automation-run.ts` | One firing: the workspace, the `prompt-run`, how it ends, what stops it |
| `cloud/host/host-prompt-automation-workspace.ts` | The one workspace per automation: found, made, retired |
| `cloud/host/pool-runs.ts` | What the workspace pool does differently for a run's machine |

Ask `hasNoCheckout(kind)`, never whether there is a kind: an `automation` workspace has a repository, keys and GitHub.

## Mac: firing

`orchestrator/schedule-runner.ts` asks `scheduleGate(id)` as the command runner does. One with no gate (every one that is switched off) fires and is recorded as before, when its prompt is queued. A ticket-assigned one is never asked about.

- **Timer:** `dueAt`, with **no back-off** after failures, as a command automation has none. Held back on the Mac, the cloud would take the occurrence for one the Mac missed. Three failures in a row still show in Needs you.
- **Before firing:** `claim`. `run`: fire. `skip`: the next time moves past the occurrence, with no run row (`skipScheduleRun`). `waiting`: nothing fires, and Run now says why. Turned off or deleted while it asked: the claim closes and nothing runs.
- **Sent to wait** behind a turn already open in its chat (`followUp: 'queue'`), never joined onto its message: the run is found by its own message, and a joined one keeps the earlier time.
- **Recorded when the turn ends** (`orchestrator/schedule-outcome.ts`). Until then the run row has `running` (on disk) and History says **Running**. `done(true)` only for a turn that ended normally: a failed, stopped or removed one is a failed run with its reason. A crash continue, a job continue, a session-limit retry or a move to another account or agent keeps the same run open. A message the person sends into the turn takes it over, which counts. Archiving the chat mid-turn stops it; a one-off that archives itself for finishing is read first. A Stop on an earlier turn only parks a queued run, which stays open.
- **A turn end this process did not see** (a restart, a queued prompt the person removed) is settled by a sweep every minute. A restart closes the claim through the gate's own ledger (`unknown`), so only the Mac's run row is left to settle. A run another live process holds is left to it for an hour (a run's limit), in case its process id was reused.
- A chat the cloud already runs, or an outside agent's inbox, has no turn on this Mac: recorded when queued.
- `run.ended` is ignored: a turn is never stopped for it.
- A claim that moves a firing time calls `changed` (`cloud/automation/mac-wiring.ts`), which arms both kinds.
- **What is claimed** (`cloud/automation/mac-prompt-source.ts`): an enabled schedule whose `PromptCloudRecord` (`store/schedule-prompt-cloud.ts`, `automation-prompt-cloud.json`) has a `hostSpec`. The sync writes `hostSpec` from the host's rows, only for one that is `ready`, not paused, and matches the spec's hash. `recordedCloudAutomations` sets `claimsPrompts`, so the host fires only for a Mac that asks. Nothing writes an approval yet; whoever does calls `rememberPromptRows` with the host's rows after a command too.

**Project:** `ScheduledTask.projectPath`, a registered project's path, or null (`store/schedule-project.ts`). `scheduleProjectPath` gives what a cloud run would check out: the chat's project for a chat target. The app's field (`AutomationProject.tsx`) shows only when the host lists `prompt-automations`; MCP `create_schedule` / `update_schedule` take `project`, and the CLI `schedule add --project`. It does not change the run on the Mac.

A claim on the Mac exists only in the desktop app. `run_schedule` from an agent's MCP process, `sideboard schedule run` and the timers of `sideboard serve` fire with no gate, so whoever adds the approval must hold or route those for a switched-on one. `sideboard serve` runs command automations with no gate too.

## Seams

### Workspace side

- Add `automation` to `WORKSPACE_SPEAKS.features` once the image handles it. Until then the host releases nothing to it.
- Take the `prompt-run` operation (`PromptRunPayload`), only from `PROMPT_RUN_PRINCIPAL`, with a receipt like any operation. `reset`: stash and return to the default branch first. Then the new chat takes the model, effort, fast and plan settings, and the text is sent.
- When that chat's turn ends, add `promptRun: { run, cannot? }` to the body of its `turn` event. `cannot` is what the `automation_cannot_run(reason)` tool was given.
- `boot.promptAutomation` says to offer that tool (also in an orchestration chat), and `macPath` says what to link to the checkout.

## The cloud host

Built, and reached where the host lists both features (`CloudHostOptions.lists`; tests set it).

- **Not listed yet.** `shippedHostLists()` leaves `prompt-automations` out, so no shipped host takes an upload or fires one. The last slice adds it.
- **A command automation under the same id.** A prompt approval, paused or not, gives way to a command grant the host holds under its id (the Mac removes a grant once its schedule is no longer a command). The row says `it is a command automation now`.
- **Switched off during a run.** `holds` stays true until the run's end has been told, so it goes to the prompt side.
- **Workspace shape.** `workspaceShape` (`host-prompt-automation-workspace.ts`) is the one place a run's kind and repository are chosen. Every prompt automation is to get a shell later: a run with no project is then of kind `automation`, not an orchestration machine.
- **Ready.** A spec can run when this Mac signed it for this host, the host has a workspace pool, its agent has shipped, it starts a new chat each time and it has a clock trigger. A chat it continues and the ticket trigger are reported in `missing` and never fire. A missing sign-in does not make it unready: the firing fails and says to sign in.
- **One firing.** The run takes one of the four places command runs share, reads the automations' budget, finds or makes the workspace, wakes it, and forwards `prompt-run`. The operation's id comes from the claim's run id, so a resend after a lost answer is one run. The chat is `auto_<run id>`.
- **A restart.** What a firing needs to be followed is written down, encrypted: its run id, the time it ends, the workspace it was sent to and the approval it was sent under. `resume` wakes the workspace, sends the same operation again (its receipt runs it once) and waits for the turn's event. A refusal ends the run with its reason: the workspace keeps it against the operation id, so asking again gets the same answer. A run that never reached a workspace is started. One whose automation was paused since, or whose approval changed, is stopped and nothing is sent.
- **No overlap.** A kept workspace that still has a turn going is left alone, and the firing fails. A machine being stopped after an abandoned run is waited for first.
- **Time limit.** The host ends a run a minute before its claim would. With a question open in **this run's chat** it records `it is still waiting for your answer`, leaves the machine to be answered, and raises no failure alert. Otherwise it stops the machine. An earlier run's unanswered question says nothing of a later one.
- **Questions** asked in a run workspace push.
- **A run that did not count** raises an alert at once, with the reason: its chat on the Mac has no alert of its own. One alert for each automation and reason, raised again daily while it goes on, so a short schedule does not fill the queue. A reason in the model's words (`promptRun.cannot`) is one reason however it is put, and never changes the kind of alert. A budget refusal from the host raises the `stopped` alert instead, once a day. A run nobody can account for is told as a command's is.
- **One workspace per automation**, named `<stack>-ws-w-autoruns-<id>` on Sprites. It is replaced when the project, agent, permissions or release change. Deleting the automation, or replacing its workspace, archives one that has chats (a Mac keeps the copy first) and deletes one that never did.
- **Its own money and room** (`pool-runs.ts`). A run workspace is paid from the automations' monthly budget. It does not count against the workspaces' `max_running`, `max_machines`, machine-hours or spend limits, and their budget stops pass it by. The automations' budget stop ends every run and stops its machines, and no other. Lock stops both kinds.
- **Held turn events.** `promptRun.cannot` is a model's words, so the journal keeps only `promptRun.run` and, when the run could not do its work, fixed words that say so; the host reads the reason from the event before it is journaled.

### Later

- **Approval and the way home** (Mac): `PromptCloudRecord` in a file of its own, the upload, and what the Mac does with a row that has `promptAutomation`. Until then, such a row is a cloud workspace like any other to the Mac. A host without `prompt-automations` lists no rows, so the Mac claims none. The upload turns `scheduleProjectPath` into `PromptProject`. `prompt-remove` archives the workspace, so chats that should stay reachable there go home first.
- **A run already going on the Mac** continuing in the cloud, chat-bound automations, data files, orchestration tools and the ticket trigger.
