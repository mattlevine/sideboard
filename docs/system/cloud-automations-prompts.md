# Prompt automations in the person's cloud

**The contract, the workspace side and the Mac's firing are built. Nothing is switched on:** no host lists `prompt-automations` (`PROMPT_AUTOMATIONS_FEATURE`), so no Mac sends anything about a prompt automation and no screen shows the switch. The Mac can fire and record one that is switched on (below); nothing can switch one on yet.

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

## In the workspace

Built (`cloud/workspace/`): the image says it runs the `automation` kind, and takes a `prompt-run` operation only from `PROMPT_RUN_PRINCIPAL`.

| File | Does |
|---|---|
| `prompt-run.ts` | The operation; the run on its queued message, then on its turn; `promptRun` on the event that ends it; `automation_cannot_run` |
| `reset-checkout.ts` | Back to the default branch before a run |
| `mac-path.ts` | The link from the Mac's checkout path, made by root at boot (both supervisors) |

- **One run is one turn.** A follow-up in the same chat is no run. If the runner continues a crashed turn by itself, the run has already failed: a crashed turn does not count. That follow-up is still unwatched, so what holds for the run's environment and checkout holds for it.
- **A run id runs once**, whatever operation carries it. The same operation id sent again, also after either side restarts, is answered from its receipt on the volume (a refusal included); another operation id for a run already taken answers `applied` with `already`.
- **The reset happens inside the run's turn**, in setup's queue, not while the operation is handled: a first run waits for the clone and setup, and Stop still works. A reset that fails ends the run with the reason, and the agent is not started. The host's own follow-up to that turn (the runner's retry or crash-continue, which answers no message) resets first too, so it cannot start on an earlier run's files. A message the person sends afterwards is theirs and runs on the files as they are.
- **Nothing is thrown away.** Uncommitted and untracked files are stashed, a commit that only that checkout holds gets a `sideboard/kept-…` branch, and ignored files stay.
- **Only an automation's own workspace is reset**, only when asked, and only when it has a repository. A `prompt-run` into a person's workspace runs on the files as they are.
- **Refused while another chat there is working**, when it would reset: the files would move under it.
- **A new run chat is `startedBy: person`**: they signed its words. An existing chat keeps its settings.
- **A machine that stops mid-run** says so when it starts again (`workspace-store.ts`), with the run's end.
- **A run gets only keys confirmed cloud-only**, in an automation's own workspace on any host (`launch-release.ts`), and none of the account's claude.ai connectors. `leave_note_for_mac` refuses in an automation workspace.
- **No Vercel or Supabase token in a run's environment.** The host releases neither `VERCEL_TOKEN` nor `SUPABASE_ACCESS_TOKEN` to an automation's workspace; for a run sent into a person's workspace, which gets that workspace's keys, the workspace takes them out (`cloud-spawn.ts`).
- **No env files in an automation's workspace** (`host-workspaces.ts`): a mirrored `.env` would pass none of those rules.

## Seams

### Cloud host

- Give `HostAutomations.prompts` a `HostPromptAutomations`: `holds`, `list`, `run`, `resume`, `ended`. No change to the claim layer is needed.
  - `holds(id)`: every prompt automation the host has, ready or not. It routes `run`, `resume` and `ended`, so it must go on answering true for one that was switched off during a run.
  - `list()`: `claimedPrompt` of each spec that can run. If it throws, command automations carry on, prompt claims are kept, and no prompt claim is answered.
  - `run(occurrence, run)`: resolves when the run counts, throws the reason when it does not. `run` is the claim's run id, for `PromptRunPayload.run`.
  - `resume(occurrence, run)`: the same promise for a claim an earlier process made. Keep what finds the run's `turn` event by that id. A run id that never reached a workspace is yours to start or to reject. It must settle: reject if nothing is left to wait for.
  - `ended(outcome)`: every end, on either side. At the run limit the turn may still be going: stop it before the next firing, which `reset` would otherwise stash under.
- Create with `pool.create(opId, { promptAutomation, kind, … })`: `kind: 'automation'` with a project, `'orchestration'` without. One workspace per automation, kept.
- Forward a `prompt-run` operation to it and read its end with `promptRunEndOf` from the journaled events. A budget stop, a lost machine and the run limit end a run with no such event. A `refused` receipt is a run that did not start; a retry uses a new operation id and the same run id.
- The harness, autonomy, project and Mac path are the workspace's, from its create. A change to one in a new approval needs a new workspace.
- An image from before this kind refuses `prompt-run` in an orchestration chat (which it would otherwise start), and gets no launch for an `automation` row.
- Upload commands arrive in `automation-part` messages beside the command ones: branch on `isPromptCommand` before the command store, and add `prompts: HostPromptRow[]` to `automation-rows`.
- Still to do there: alerts read `automationStore(host).watched()`, which knows command automations only; the automations' budget and names go by the machine's name; a question from a cloud turn does not push.

### Later

- **Approval and the way home** (Mac): `PromptCloudRecord` in a file of its own, the upload, and what the Mac does with a row that has `promptAutomation`. Until then, such a row is a cloud workspace like any other to the Mac, and its return carries files: a chat-only return needs `noCheckout` for the kind in `cloud/workspace/handover.ts`. A host without `prompt-automations` lists no rows, so the Mac claims none. The upload turns `scheduleProjectPath` into `PromptProject`.
- **A run already going on the Mac** continuing in the cloud, chat-bound automations, data files, orchestration tools and the ticket trigger.
