# Prompt automations in the person's cloud

**The contract and the workspace side are built. Nothing is switched on:** no host lists `prompt-automations` (`PROMPT_AUTOMATIONS_FEATURE`), so no Mac sends anything about a prompt automation and no screen shows the switch.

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

### Mac: firing

- Ask `scheduleGate(id)` (`orchestrator/schedule-gate.ts`) as the command runner does: the timer uses `dueAt`; before firing, `claim(id, { manual })`. `run`: fire. `skip`: move past the occurrence, it was the cloud's. Neither: not now, ask again. `waiting`: the cloud did not answer.
- Call `run.done(counted)` when the **turn** ends, not when the prompt is queued.
- Do **not** stop a Mac turn on `run.ended`. It ends the claim, and a turn is never killed for it.
- A claim that moves a firing time calls `changed` in `cloud/automation/mac-wiring.ts`, which arms command automations only. It must arm prompt timers too.
- Store the project as `ScheduledTask.projectPath: string | null`, a registered repository's path. The upload turns it into `PromptProject`.
- A switched-off automation has no gate and fires as before.

## In the workspace

Built (`cloud/workspace/`): the image says it runs the `automation` kind, and takes a `prompt-run` operation only from `PROMPT_RUN_PRINCIPAL`.

| File | Does |
|---|---|
| `prompt-run.ts` | The operation; the run on its queued message, then on its turn; `promptRun` on the event that ends it; `automation_cannot_run` |
| `reset-checkout.ts` | Back to the default branch before a run |
| `mac-path.ts` | The link from the Mac's checkout path, made by root at boot (both supervisors) |

- **One run is one turn.** A follow-up in the same chat is no run. If the runner continues a crashed turn by itself, the run has already failed: a crashed turn does not count.
- **A run id runs once**, whatever operation carries it. A repeat answers `applied` with `already`.
- **The reset happens inside the run's turn**, in setup's queue, not while the operation is handled: a first run waits for the clone and setup, and Stop still works. A reset that fails ends the run with the reason, and the agent is not started. The host's own follow-up to that turn (the runner's retry or crash-continue, which answers no message) resets first too, so it cannot start on an earlier run's files. A message the person sends afterwards is theirs and runs on the files as they are.
- **Nothing is thrown away.** Uncommitted and untracked files are stashed, a commit that only that checkout holds gets a `sideboard/kept-…` branch, and ignored files stay.
- **Only an automation's own workspace is reset**, and only when asked. A `prompt-run` into a person's workspace runs on the files as they are.
- **Refused while another chat there is working**, when it would reset: the files would move under it.
- **A new run chat is `startedBy: person`**: they signed its words. An existing chat keeps its settings.
- **A machine that stops mid-run** says so when it starts again (`workspace-store.ts`), with the run's end.
- **A run gets only keys confirmed cloud-only**, on any host (`launch-release.ts`), and none of the account's claude.ai connectors. `leave_note_for_mac` refuses in an automation workspace.

### Cloud host

- Give `HostAutomations.prompts` a `HostPromptAutomations`: `holds`, `list` (`claimedPrompt` of each spec that can run), `run`, `ended`. `run` resolves when the run counts and throws the reason when it does not.
- Create with `pool.create(opId, { promptAutomation, kind, … })`: `kind: 'automation'` with a project, `'orchestration'` without. One workspace per automation, kept.
- Forward a `prompt-run` operation to it and read its end with `promptRunEndOf` from the journaled events. A budget stop, a lost machine and the run limit end a run with no such event. A `refused` receipt is a run that did not start; a retry uses a new operation id and the same run id.
- The harness, autonomy, project and Mac path are the workspace's, from its create. A change to one in a new approval needs a new workspace.
- An image from before this kind refuses `prompt-run` in an orchestration chat (which it would otherwise start), and gets no launch for an `automation` row.
- Upload commands arrive in `automation-part` messages beside the command ones: branch on `isPromptCommand` before the command store, and add `prompts: HostPromptRow[]` to `automation-rows`.
- Still to do there: alerts read `automationStore(host).watched()`, which knows command automations only; the automations' budget and names go by the machine's name; a question from a cloud turn does not push.

### Later

- **Approval and the way home** (Mac): `PromptCloudRecord` in a file of its own, the upload, and what the Mac does with a row that has `promptAutomation`. Until then, such a row is a cloud workspace like any other to the Mac, and its return carries files: a chat-only return needs `noCheckout` for the kind in `cloud/workspace/handover.ts`. The Mac's claim source (`setCloudAutomationSource`) lists prompt automations only while the host lists `prompt-automations`.
- **A run already going on the Mac** continuing in the cloud, chat-bound automations, data files, orchestration tools and the ticket trigger.
