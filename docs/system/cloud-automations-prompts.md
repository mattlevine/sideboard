# Prompt automations in the person's cloud

**Nothing is switched on:** no host lists `prompt-automations` (`PROMPT_AUTOMATIONS_FEATURE`), so no Mac sends anything about a prompt automation and no screen shows the switch. The Mac can fire and record one that is switched on (below); nothing can switch one on yet.

Command automations can already run in the person's cloud ([cloud-automations-sandbox.md](cloud-automations-sandbox.md)). This is the same choice for prompt automations: the switch **Continue in cloud when the Mac is closed** (`cloud/automation/cloud-switch.ts`), off by default, on both kinds. The cloud is the backup: the Mac runs an automation while it can.

## Decisions

- **One claim layer for both kinds.** Who fires an occurrence is decided as in [cloud-automations-claims.md](cloud-automations-claims.md). The layer sees a `ClaimedAutomation` (`id`, `when`, `safeToRunTwice`, `runLimitMs`). A command grant is one as it stands. `claimedPrompt` makes one from a prompt spec: never safe to run twice, and 60 minutes instead of 25.
- **A prompt run is an ordinary cloud chat**, not a sandbox run. It gets its own messages, store and history; only the claims are shared.
- **The switch is the approval.** The Mac signs a `PromptAutomationSpec` for one host with its device key, as for a command grant. A change to anything in it waits for the person. No agent tool or CLI command can sign.
- **With a project** the run is a workspace of kind `automation`: a checkout, a shell and that project's cloud keys. **Without one** it is an `orchestration` chat: no checkout, no shell, Claude only.
- **Every run is held to the takeover limits** (`takeoverLimits`, `cloud/host/machine-registry.ts`), as a workspace taken over from a silent Mac is.
- **No device can make one.** `promptAutomation` on a create and the `automation` kind are dropped or refused from a device; only the host's own claim sets them.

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

## Seams

## Mac: firing

`orchestrator/schedule-runner.ts` asks `scheduleGate(id)` as the command runner does. One with no gate (every one that is switched off) fires and is recorded as before, when its prompt is queued. A ticket-assigned one is never asked about.

- **Timer:** `dueAt`, with **no back-off** after failures, as a command automation has none. Held back on the Mac, the cloud would take the occurrence for one the Mac missed. Three failures in a row still show in Needs you.
- **Before firing:** `claim`. `run`: fire. `skip`: the next time moves past the occurrence, with no run row (`skipScheduleRun`). `waiting`: nothing fires, and Run now says why. Turned off or deleted while it asked: the claim closes and nothing runs.
- **Recorded when the turn ends** (`orchestrator/schedule-outcome.ts`). Until then the run row has `running` (on disk) and History says **Running**. `done(true)` only for a turn that ended normally: a failed, stopped or removed one is a failed run with its reason. A crash continue, a job continue, a session-limit retry or a move to another account or agent keeps the same run open. A message the person sends into the turn takes it over, which counts.
- **A turn end this process did not see** (a restart, a queued prompt the person removed) is settled by a sweep every minute. A restart closes the claim through the gate's own ledger (`unknown`), so only the Mac's run row is left to settle.
- A chat the cloud already runs, or an outside agent's inbox, has no turn on this Mac: recorded when queued.
- `run.ended` is ignored: a turn is never stopped for it.
- A claim that moves a firing time calls `changed` (`cloud/automation/mac-wiring.ts`), which arms both kinds.

**Project:** `ScheduledTask.projectPath`, a registered project's path, or null (`store/schedule-project.ts`). `scheduleProjectPath` gives what a cloud run would check out: the chat's project for a chat target. The app's field (`AutomationProject.tsx`) shows only when the host lists `prompt-automations`; MCP `create_schedule` / `update_schedule` take `project`, and the CLI `schedule add --project`. It does not change the run on the Mac.

A claim on the Mac exists only in the desktop app. `run_schedule` from an agent's MCP process or `sideboard schedule run` fires with no gate, so whoever adds the approval record must send those through the app for a switched-on one.

## Seams

### Workspace side

- Add `automation` to `WORKSPACE_SPEAKS.features` once the image handles it. Until then the host releases nothing to it.
- Take the `prompt-run` operation (`PromptRunPayload`), only from `PROMPT_RUN_PRINCIPAL`, with a receipt like any operation. `reset`: stash and return to the default branch first. Then the new chat takes the model, effort, fast and plan settings, and the text is sent.
- When that chat's turn ends, add `promptRun: { run, cannot? }` to the body of its `turn` event. `cannot` is what the `automation_cannot_run(reason)` tool was given.
- `boot.promptAutomation` says to offer that tool (also in an orchestration chat), and `macPath` says what to link to the checkout.

### Cloud host

- Give `HostAutomations.prompts` a `HostPromptAutomations`: `holds`, `list` (`claimedPrompt` of each spec that can run), `run`, `ended`. `run` resolves when the run counts and throws the reason when it does not.
- Create with `pool.create(opId, { promptAutomation, kind, … })`: `kind: 'automation'` with a project, `'orchestration'` without. One workspace per automation, kept.
- Forward a `prompt-run` operation to it and read its end with `promptRunEndOf` from the journaled events. A budget stop, a lost machine and the run limit end a run with no such event.
- Upload commands arrive in `automation-part` messages beside the command ones: branch on `isPromptCommand` before the command store, and add `prompts: HostPromptRow[]` to `automation-rows`.
- Still to do there: alerts read `automationStore(host).watched()`, which knows command automations only; the automations' budget and names go by the machine's name; a question from a cloud turn does not push.

### Later

- **Approval and the way home** (Mac): `PromptCloudRecord` in a file of its own, the upload, and what the Mac does with a row that has `promptAutomation`. Until then, such a row is a cloud workspace like any other to the Mac. The Mac's claim source (`setCloudAutomationSource`) lists prompt automations only while the host lists `prompt-automations`. The upload turns `scheduleProjectPath` into `PromptProject`.
- **A run already going on the Mac** continuing in the cloud, chat-bound automations, data files, orchestration tools and the ticket trigger.
