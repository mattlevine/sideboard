# Prompt automations: the owner Mac

The Mac side of **Continue in cloud when the Mac is closed** for a prompt automation: the approval, what is sent and kept current, and what comes home. The shared contract is [cloud-automations-prompts.md](cloud-automations-prompts.md); how the Mac works out what a run uses is [cloud-automations-inventory.md](cloud-automations-inventory.md). **Nothing is switched on:** every part below does nothing, and no screen shows the switch, until the host lists `prompt-automations`.

## Where it is

| File (`packages/core/src/cloud/automation/`) | Holds |
|---|---|
| `mac-prompt-approval.ts` | The approval screen's content, the Mac's own checks, the signature, switching off |
| `account-lookup.ts` | Team and project names from the connected Vercel and Supabase accounts |
| `mac-prompt-spec.ts` | The spec made from the automation, and what differs from the approved one |
| `mac-prompt-sync.ts` | The upload, and everything sent after it |
| `mac-run-files.ts` | Reading a run's files as they are sent |
| `mac-run-chats.ts` | Chats of cloud runs, on the Mac |
| `mac-prompts.ts` | Puts these together, and the words under the switch |

The window: `ContinueInCloud.tsx` and `ContinueReview.tsx`, over `cloud-prompt-ipc.ts` (`apps/desktop`). Types: `ipc/cloud-prompt-types.ts`.

## Approving

- **Told before anything is sent.** Preparing the list has a model on the Mac read the job ([the inventory](cloud-automations-inventory.md)): Claude, whatever agent the job uses. The switch and **Review and approve again** say so in one line, and nothing is sent until the person presses Continue. Nothing goes to the cloud until they approve the list.
- **The person describes nothing.** The inventory finds what a run uses; the screen shows all of it once. The person is asked only what the files cannot say. A Vercel team named by the job, and "all projects" of a team, are resolved from the connected account; no id is typed. A team-wide query is sent for the listed projects only ([the host adds them](cloud-automations-prompts.md#a-runs-vendor-requests); that Vercel filters on more than one is not measured), and the screen says which projects. No more projects can be picked than a run takes, so what is checked is what is signed. Supabase projects the code names are shown as fixed; a project is picked only for a query whose code names none, and a pick never adds to the ones it names.
- **Blocked** while anything on the inventory's list blocks it, and by: an agent the cloud does not run, a chat-bound or ticket-assigned automation, a home folder outside `/Users`, a connection that is missing, set to This Mac only or removed from the cloud, a secret in the prompt or an attachment, or files the upload would refuse.
- **Only Sideboard.app signs.** Approve asks again in a native dialog, built from what would be signed, which no computer-use click answers. The record is sealed with the command automations' key, which no agent tool, MCP server or CLI command loads. The seal covers the signature and what later edits are judged against (`sealedText`). `approval-only-in-app.test.ts` keeps that true.
- **What was read is what is signed.** A change to the automation or any looked-at file between the screen and Approve refuses it.
- **Switching off** needs no confirmation. The next pass sends `prompt-remove`, which deletes the host's copy and tokens.

## Sending and keeping current

Nothing is sent without a sealed approval signed for this host, by this copy of Sideboard. The record is `PromptCloudRecord` (`store/schedule-prompt-cloud.ts`).

| Change on the Mac | What happens |
|---|---|
| An approved file's contents, still for 10 seconds, reaching nothing new | `prompt-version` |
| A file that now reaches further (a query, site, file, key, team) | Nothing is sent; the screen lists it and waits for the person |
| The automation itself: name, schedule, prompt, attachments, agent, settings | The same. This covers an agent's edit |
| The automation turned off | `prompt-pause` |
| A token rotated | `prompt-keys` |
| A token disconnected, set to This Mac only or removed | `prompt-pause`, and the screen says why |
| The vault or settings cannot be read | Nothing: that is not a disconnect |
| The automation deleted | `prompt-remove` |
| The schedules file, or a row of it, cannot be read | Nothing: that is not a deletion (`listSchedulesStrict`). The file is also replaced in one step, so another process never reads half of it |
| The host does not say what a phone paused | Nothing that would clear that pause is sent: no `prompt-put`, no `prompt-pause` |

The cloud keeps running what was approved until the person approves again. An edited file, and a state file, is checked for keys before it is sent. The record and the connections are read again right before each upload and before a pause is lifted, so switching off during a pass stops it, and a pause is never lifted while the connections cannot be read.

**What an edit is judged against** is the approval's own inputs, not the history as it stands: `seen.analyzed` keeps the files read as code, the ones the job starts, the folder and the instruction files, and each check reads them again. Past runs age out (ten runs are listed, five quiet chats kept), so without that an edited file could be read by nothing and pass as reaching nothing new. A file the approval read that can no longer be read as code waits for the person too.

**Claimed before it is armed.** The Mac writes the spec into its record (`hostSpec`) before it sends the unpause, so it claims each firing from the moment the cloud may run it, also where the host's answer is lost.

A pause is lifted only on the host's copy of the approval the checks are of, by its time and spec hash: an earlier one, with its own permissions, stays as it is until the new upload replaces it.

A new approval goes up **paused**. The Mac asks for one [trial run](cloud-automations-prompts.md#the-trial-run) and lifts the pause only when that approval's run passed.

## What comes home

- **State** round-trips as a command automation's ([cloud-automations-state.md](cloud-automations-state.md)), before the Mac runs it (after the claim on the host, before the Mac's own) and on each pass. A cloud state is written only once that run's alerts and chat are here.
- **Chats**, as records: a new Global chat holding the run's words, under the cloud chat's id. Nothing is queued and no turn starts. The words are made inert (`inert`): nothing that reads as an image is left, and every code fence is tildes with the language `text`, so no image loads and no document, diagram or artifact opens, on the Mac or the phone. The history ends with a warning that it is text from a run that read data.
- **Which:** a run with something to say (anything but `OK`, an error, a document) keeps its chat; of the quiet ones, only those in the last five. A quiet one is archived, so History keeps five, **also where the automation keeps its own chats open** (`archiveChat: false`): otherwise every quiet cloud run would stay in the sidebar. Each gets a run row marked **Cloud**, counted in the run limit.
- **The chat a run's posts go to** (`resp_…`) grows: what is new of it comes home each time, onto the same Global chat. A later workspace's chat has the same id and none of the earlier one's words, so what has come is kept for each workspace, and the words are put in the order they were said. It is never a quiet run and gets no run row.
- **A retired workspace** (the automation was replaced, moved or deleted) is read from the copy kept of it (`<cloud folder>/archive/`), and its automation is not all home until that copy is here. A copy is opened until its chats are here and not again: `automation-run-copies.json` holds, by file and file time, whose each one is and whether it is dealt with.
- **A stopped workspace** keeps only the newest page of a chat, and is not woken for the rest. The end of a long run comes home with a line saying so, and state follows. One the person archived on the phone and that cannot be read does not hold state back.
- **A question** a cloud run asked shows in Needs you as a notice. It is answered on the phone: this Mac cannot answer it.
- **Never the checkout.** A run's workspace is not adopted as a chat or an agent (`cloud-adopt.ts`, `cloud-led-adopt.ts`), and a return from it carries the chat only (`noCheckout`, `workspace/handover.ts`), so the files a run was given never come back as changes.

## Firing once

The desktop asks the claim layer before it fires ([cloud-automations-prompts.md](cloud-automations-prompts.md#mac-firing)). A process without it (`sideboard serve` timers, MCP `run_schedule`, `sideboard schedule run`) **does not fire** a prompt automation the cloud can run (`heldForCloud`, `orchestrator/schedule-gated.ts`). A command automation needs the seal key to run at all, so those processes never run one.

A pause from the phone turns the automation off on the Mac, and the Mac reads the host's pauses before it says anything about pauses itself. It then says the pause as its own, which takes over a phone's pause the host has listed to it, so turning it on again on the Mac holds. One made after the Mac looked stays, through a pause and a `prompt-put` alike, until the Mac has seen it. Alerts of a prompt automation's runs are saved on the Mac as a command automation's are.

## Before switch-on

- The host makes [trial runs](cloud-automations-prompts.md#the-trial-run). A trial's chat never comes to the Mac, from a live workspace or a retired one's copy.
- A **command** automation's host record still lets a paused upload drop a phone's pause made between the Mac's read and the send. A prompt automation's does not.
- Approving **again** reads the history as it stands. Cloud run chats take places among the five History keeps, so once a job's own run chats are gone the screen says to run it on this Mac first. Automatic updates are not affected (`seen.analyzed`).
