# Prompt automations in the person's cloud

**Listed, and off for every automation.** A shipped host lists `prompt-automations` (`PROMPT_AUTOMATIONS_FEATURE`) where it can run them, so the switch shows; nothing about an automation is sent until the person turns it on ([Going live](#going-live)). The cloud host's side, the workspace's and the Mac's are built ([The cloud host](#the-cloud-host), [In the workspace](#in-the-workspace), [cloud-automations-mac.md](cloud-automations-mac.md)). Every approval arms after its [trial run](#the-trial-run).

Command automations can already run in the person's cloud ([cloud-automations-sandbox.md](cloud-automations-sandbox.md)). This is the same choice for prompt automations: the switch **Continue in cloud when the Mac is closed** (`cloud/automation/cloud-switch.ts`), off by default, on both kinds. The cloud is the backup: the Mac runs an automation while it can.

## Decisions

- **One claim layer for both kinds.** Who fires an occurrence is decided as in [cloud-automations-claims.md](cloud-automations-claims.md). The layer sees a `ClaimedAutomation` (`id`, `when`, `safeToRunTwice`, `runLimitMs`). A command grant is one as it stands. `claimedPrompt` makes one from a prompt spec: never safe to run twice, and `promptRunLimitMs`: 60 minutes, or 15 for a schedule that can fire again within the hour.
- **A prompt run is an ordinary cloud chat**, not a sandbox run. It gets its own messages, store and history; only the claims are shared.
- **The switch is the approval.** The Mac signs a `PromptAutomationSpec` for one host with its device key, as for a command grant. A change to anything in it waits for the person. No agent tool or CLI command can sign.
- **What the switch shows proves nothing.** `isCloudSwitchOn` is for display only: it does not check the record's `seal` or its signature, so an edited record reads as on. Sending takes `cloudApprovalSealMatches` on the `seal`, then `verifyGrant` or `verifyPromptSpec`.
- **A spec fits one frame.** Its prompt and attachments travel whole in the `prompt-run` operation, and a workspace drops a frame over 1 MiB. `parsePromptSpec` refuses more than `PROMPT_CONTENT_BYTES_MAX` (768 KiB) of them, measured as they are encoded (`promptContentBytes`), not in characters.
- **Every run is a workspace of kind `automation`, with a shell.** A project adds its checkout, GitHub and the cloud keys the spec names. With none there is no repository, no GitHub and no key, not the shared ones either (`hasNoRepo`, `launch-release.ts`). Any agent the cloud runs may run an open one; a sealed one takes Claude or Codex (`SEALABLE_HARNESSES`).
- **The spec says what the run uses** (`uses`, [below](#what-a-run-uses)), and carries `v: 2`. A spec of another version is refused.
- **Every run is held to the takeover limits** (`takeoverLimits`, `cloud/host/machine-registry.ts`), as a workspace taken over from a silent Mac is.
- **No device can make one.** `promptAutomation` on a create and the `automation` kind are dropped or refused from a device; only the host's own claim sets them.

## What a run uses

The Mac works this out ([cloud-automations-inventory.md](cloud-automations-inventory.md), `RunInventory`, `TakeInventory`) and shows it once, as the approval ([cloud-automations-mac.md](cloud-automations-mac.md)). `RunUses` is part of the signed spec. `parseRunUses` takes it on every side.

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

- **A sealed run** (`isSealedRun`) reaches only its sites, its connections' vendor hosts and what its agent and GitHub need: no web tools, no GitHub writes, no HTML artifacts, no remote images ([Keys and the sealed network](#keys-and-the-sealed-network); remote images are not built).
- **An open run holds nothing that reads data** (`readsData`): no connection, project key or MCP server. The parser refuses the mix.
- **Database queries are pre-approved.** A run nobody watches may send an `sql` query only when the signed spec carries it, word for word (`queryAllowed`). The Mac is to read them from the approved source without running it, so one sent only when something is found is covered, and to show them with the rest; where it cannot read one, it says so (`RunInventory.notCovered`) and the cloud refuses that query. Nothing the run does adds one. A script that writes the date, or anything else that changes, into a query sends a text nobody approved: the database has to work it out (`now()`). Logs and metrics are bound by `limits`, not by their text.
- **One machine is sealed or open for good** (`PromptAutomationRef.sealed`): a change makes a new workspace.

The host holds a run to its connections, `limits` and `queries` and a sealed one to its network ([Keys and the sealed network](#keys-and-the-sealed-network)). A run's workspace is released only the project keys its spec names and offered only the shared MCP servers in `mcp` ([The cloud host](#the-cloud-host)).

## A Mac that does not claim them

An app from before this, or one downgraded to it, runs a switched-on schedule and claims nothing, so the host must not run it too.

- A Mac that claims prompt automations says `prompts: true` on every claim, beat and stop. `MacAutomationBeat` does that when its claim source has `claimsPrompts`.
- The host fires a prompt automation only if the last message it took from a Mac said so, and no connected owner Mac has yet to say it (an older app with no command automations never speaks).
- What it does not fire waits. An occurrence more than 2 minutes late moves to the next once the Mac is known to be old: its message did not say so, or one has been connected and silent about it for 2 minutes. So nothing is repeated when the Mac is updated, and a Mac that has only just connected costs nothing.
- A Mac that said so and then closed is the case the switch is for: the cloud fires.

## A host restart during a run

A command's run ends with the host process, so its claim ends as not counted. A prompt's turn goes on in its workspace, so the claim is kept: the claim layer calls `resume(occurrence, run)` with the claim's run id, and the run ends when that promise settles (or at the run limit). Nothing else of that automation fires meanwhile.

While the host cannot tell yet (locked, not serving, or its workspaces not ready), `resume` **throws**: the claim stays pending and it is asked again. A returned promise that rejects ends the run as failed and frees the claim, so `resume` is not an `async` function. If the claim runs out before the host could follow the run, `ended` stops its machine, and the next firing waits for that, so `reset` does not stash under a turn still going.

Before the claim layer counts the time limit against a run it is not following, it asks `finished(occurrence, run)` whether the journal already says how the turn ended. A host that restarted and waited past the limit for a device records the run as it went, not as timed out. The end is not recorded from the journal alone: `finished` settles only once what the run left has been taken, so a run whose command failed does not count, and the claim gets a new limit to be told in. While the host cannot take it (locked, not serving, workspaces not ready) `finished` throws and the claim stays.

## What is where

| File (`packages/core/src/`) | Holds |
|---|---|
| `cloud/automation/prompt-types.ts` | Spec, signed approval, upload commands, host row, Mac and host records, feature name, limits |
| `cloud/automation/prompt-spec.ts` | `parsePromptSpec`, sign and verify, `promptVersionOf`, `promptRunLimitMs`, `claimedPrompt`, `parsePromptCommand` |
| `cloud/automation/run-uses.ts`, `run-uses-spec.ts`, `secret-paths.ts` | What a run uses, the Mac inventory's shape, the parsers of both uses and files, and the files never named |
| `cloud/workspace/run-folder-wire.ts` | A run's files to the workspace (`run-files`) and its state back (`run-return`), in parts |
| `cloud/workspace/run-folder*.ts`, `run-trace.ts` | Laying a run's files out in the workspace and taking them back ([A run's folder](#a-runs-folder)) |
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
| `cloud/host/host-prompt-automation-report.ts`, `-post.ts` | What a run left, told as alerts; its post to the chat that stands in |
| `cloud/host/host-prompt-automation-workspace.ts` | The one workspace per automation: found, made, retired |
| `cloud/host/host-prompt-automation-trial.ts` | The trial run: what it is sent, what it gathers, and how it is judged |
| `cloud/host/host-prompt-automation-sign-in.ts` | A firing needs its agent's sign-in |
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
- **What is claimed** (`cloud/automation/mac-prompt-source.ts`): an enabled schedule whose `PromptCloudRecord` (`store/schedule-prompt-cloud.ts`, `automation-prompt-cloud.json`) has a `hostSpec`. The sync writes `hostSpec` from the host's rows, only for one that is `ready`, not paused, and matches the spec's hash. `recordedCloudAutomations` sets `claimsPrompts`, so the host fires only for a Mac that asks. The sync (`mac-prompt-sync.ts`) calls `rememberPromptRows` with the host's rows after each pass.

**Project:** `ScheduledTask.projectPath`, a registered project's path, or null (`store/schedule-project.ts`). `scheduleProjectPath` gives what a cloud run would check out: the chat's project for a chat target. The app's field (`AutomationProject.tsx`) shows only when the host lists `prompt-automations`; MCP `create_schedule` / `update_schedule` take `project`, and the CLI `schedule add --project`. It does not change the run on the Mac.

A claim on the Mac exists only in the desktop app. `run_schedule` from an agent's MCP process, `sideboard schedule run` and the timers of `sideboard serve` have no gate, so they do not fire a prompt automation the cloud can run (`heldForCloud`). A command automation needs the seal key to run, so those processes never run one.

## In the workspace

Built (`cloud/workspace/`): the image says it runs the `automation` kind, takes a `prompt-run` operation only from `PROMPT_RUN_PRINCIPAL`, and takes and returns a run's files ([below](#a-runs-folder)).

| File | Does |
|---|---|
| `prompt-run.ts` | The operation; the run on its queued message, then on its turn; `promptRun` on the event that ends it; `automation_cannot_run` |
| `reset-checkout.ts` | Back to the default branch before a run |
| `run-folder.ts` | The host process's side: `run-files`, `run-return`, and what a run's turn starts with |
| `run-folder-root.ts`, `-home.ts`, `-sys.ts`, `-job.ts` | Root's side: the mounts, owners and records |
| `run-folder-command.ts`, `run-trace.ts` | The approved command, and which files a run did not find |
| `mac-path.ts` | The link from the Mac's checkout path, made by root at boot (both supervisors) |

- **One run is one turn.** A follow-up in the same chat is no run. If the runner continues a crashed turn by itself, the run has already failed: a crashed turn does not count. That follow-up is still unwatched: it is told so, and what holds for the run's environment and checkout holds for it.
- **A file never sent is not sent here.** A carried chat brings the files in the Mac's composer. A turn takes only what its message was sent with; those stay in the composer and go home with the chat.
- **A run id runs once**, whatever operation carries it. The same operation id sent again, also after either side restarts, is answered from its receipt on the volume (a refusal included); another operation id for a run already taken answers `applied` with `already`.
- **The reset happens inside the run's turn**, in setup's queue, not while the operation is handled: a first run waits for the clone and setup, and Stop still works. A reset that fails ends the run with the reason, and the agent is not started. The host's own follow-up to that turn (the runner's retry or crash-continue, which answers no message) resets first too, so it cannot start on an earlier run's files. A message the person sends afterwards is theirs and runs on the files as they are.
- **The kept checkout is not trusted.** An earlier run's agent had a shell in it. The reset makes `.git` again: no setting, hook, exclude or attributes file, index flag, shallow mark, replaced ref or remote of the old one is read, and commits, tags and stashes are fetched out of it, so no object is used under a name its content does not have. The remote is set from the workspace's repository, and the agent's own git settings are not read. A `commondir` file is removed, so nothing is read from where it points. A submodule's folder is compared using a repository made then, which borrows the submodule's objects and reads its index, so `git status` obeys no setting of the old one. Each submodule repository's settings are cleared before its commits are listed, and a link or a `commondir` file among them keeps the old `.git` whole.
- **No uncommitted work or commit is lost.** Modified, staged and untracked files are stashed; with no commit checked out (a new branch with none, or a ref that cannot be read) they are stashed against the default branch. A commit only that checkout holds gets a `sideboard/kept-…` branch. What a stash cannot hold, or a tool would run or obey unasked (ignored `.claude/`, `.codex/`, `.mcp.json`, `.envrc` and the like, an untracked `.gitignore`, a submodule's files, a repository inside the checkout), is moved to `.sideboard-left/<time>/` in the agent's home. So is the whole old `.git` when something in it cannot be carried over: a ref or object that does not fetch, or a submodule commit no remote of it has. Submodule folders are emptied, one with nothing uncommitted without keeping it, and setup runs again. **The last two such folders are kept**; older ones are deleted. A folder left without write permission is given it back first, so it cannot stop the reset.
- **What is not kept:** the repository's local git settings and hooks, commits only a reflog holds, Git LFS's local objects, and edits to the paths the last run's folder laid.
- **Other ignored files stay** (dependencies, build output), so they are carried between runs. A run whose command starts in, or reads from, the checkout moves all of them aside, deletes `node_modules`, and runs setup again.
- **Only an automation's own workspace is reset**, only when asked, and only when it has a repository. A `prompt-run` into a person's workspace runs on the files as they are.
- **Refused while another chat there is working**, when it would reset: the files would move under it.
- **A new run chat is `startedBy: person`**: they signed its words. An existing chat keeps its settings.
- **A machine that stops mid-run** says so when it starts again (`workspace-store.ts`), with the run's end.
- **A run gets only keys confirmed cloud-only**, in an automation's own workspace on any host (`launch-release.ts`), and none of the account's claude.ai connectors. `leave_note_for_mac` refuses in an automation workspace.
- **No Vercel or Supabase token in a run's environment**, only a stand-in for each connection its approval names ([Keys and the sealed network](#keys-and-the-sealed-network)). A project's own `VERCEL_TOKEN` or `SUPABASE_ACCESS_TOKEN` is not released to a run either; for a run sent into a person's workspace, which gets that workspace's keys, the workspace takes them out (`cloud-spawn.ts`).
- **No env files in an automation's workspace** (`host-workspaces.ts`): a mirrored `.env` would pass none of those rules.

## A run's folder

A `prompt-run` may name the files of its run (`bundle`), sent before it as `run-files`. Only an automation's own workspace takes them.

**Order:** end what the last run left, take its mounts down, reset the checkout, run setup, lay the files, run the approved command, run the agent's turn, collect.

- **Mac paths.** Root makes the Mac's home folder at its own path, mounts a new home there and the checkout at the project's path. `HOME` is that folder, so `~` and every path in the job mean what they mean on the Mac. The turn starts in the run's `folder`, which need not be a git repository (Codex is started with `--skip-git-repo-check`).
- **A new home each run.** Only chat transcripts come with it, so no setting, memory, shell file or program an earlier turn wrote is there. Startup files in the volume's home, and what the agent or the command left in shared folders such as `/tmp`, are removed as their owner, after write permission is given back to the folders.
- **What setup installs from.** Where the approved command runs in the checkout, the reset removes ignored files and setup runs again, so everything in the volume's home but the chats' transcripts and what was handed over goes first, package stores and caches with it. Otherwise an earlier agent could change, through a store, what the command runs. Such a run downloads its dependencies each time.
- **Read-only and writable.** Source and instruction files are root's, in sticky folders root holds, so the agent cannot change, rename or replace them. State files are the agent's, or the command's user's when the run has a command. A link in the repository where a folder is needed refuses the run. Root takes one level at a time and never acts by path on anything another user can still swap: an agent's process left running cannot turn a mode or owner change, or a mount, onto a file of the machine's.
- **State inside the checkout** is what the Mac sends. The next reset puts those paths back first, so it is not stashed as the run's work.
- **Root's record, not the run's.** Root does this work through one `sudo` rule (`run-folder.js`, the job on stdin) and believes only the record in its own folder. It mounts again after the machine restarts. A lay that fails, or is cut off, is cleared before the next run, whether or not that run has files.
- **The approved command** runs before the turn as its own user (`sideboard-run`), without a shell, with the attempts and state rules a command automation has on the Mac. It runs once. Its output is given to the agent. The host may add only this machine's trusted CAs, git settings and the connections' stand-ins to its environment: root starts the tracer with it. The workspace's firewall gives that user the agent's ways out of the machine and no other loopback service.
- **`run-return`** gives the state files only of a turn that counted, and with a command only when the command counted too; otherwise `state` is null. It is all of the state files or none. It also gives the command's record, what the run posted, the turn's last words (`reply`, where they are something to tell), up to 100 paths under the Mac's home that the command or the run's turn looked for and did not find (leaving out what shells, git, package managers and the agents ask for on their own, among them Claude's copies of `.claude.json` and git's `HEAD`: `run-trace.ts`), and `problem`: why the state of a run that counted was not collected. The command's record is written as soon as the command has run, and a post is kept as it is made, so both can be had from a turn that is still going or never ends, with or without an approved command. That is when a run cut off at its time limit is asked. They come from `strace`, so a volume it cannot run on takes no files. The paths were written beside the run and are only names to show. The host asks as the turn ends and gives each part 30 seconds, so a run is collected once and an ask meanwhile waits for that collection. In the image, the largest case (both traces past what is read, the state at its limit) took about 4 seconds on one CPU and 9 on half of one.
- **A sealed run** turns off web search and fetch in Claude Code and web search in Codex, and refuses `present_artifact`. Another agent is refused: its web tools are not turned off. A workspace is sealed or open as its boot says, and refuses files of the other kind.

## Going live

In this order:

1. **Release the desktop app** (`/release`). The release publishes the cloud host and workspace bundles as well as the app.
2. **Deploy the relay** ([deploy.md](deploy.md)). Runs and their pushes work through the relay as it was, but the relay serves the public site, and the approval screen's **What this does** opens a section of it that is published only by a deploy. The same deploy carries any relay change not yet live. There is no separate site deploy.
3. **`sideboard cloud upgrade`**, from a Mac on that release. It moves the cloud host to the release and builds the new workspace and automation templates from the release's bundles. It needs no Docker unless `SIDEBOARD_SPRITES_BUNDLE` or `SIDEBOARD_SPRITES_HOST_BUNDLE` points at a bundle built from source. The host must be a Sprites one with cloud workspaces; if the upgrade says cloud automations were not set up, run it again before going on.
4. **Check the phone** has cloud alerts on and that Settings → Cloud shows the agent signed in.
5. **Switch one automation on**, read the screen, approve, and wait for the trial run to pass. Every other automation stays as it was.

### What only real hardware and real vendors can show

Everything here is tested against stand-ins (`cloud/cloud-prompt-first-cut.test.ts` from end to end: real relay, host, Sprites pool, workspace host, egress proxy, run folder and phone session; fake Sprites, vendors and Expo; a stand-in agent). Not yet seen:

- **A real Sprite**: the root `sudo` rule, the bind mounts and `strace` (`checkTrace` traces as the agent, but only a real machine shows that it and the turns can), a restart dropping the mounts, and how long a wake, the reset and setup take inside a run's time limit.
- **A sealed run there**: the Sprite's network policy with the link to the host under it, the model gate with a signed-in Claude or Codex, and DNS and TLS through the egress proxy as the approved command's own user.
- **The real vendors**: the `vercel` and `supabase` CLIs against the real APIs, a metrics or log query naming more than one project ([Keys and the sealed network](#keys-and-the-sealed-network)), and the read-only wrapper on a query against the person's own database.
- **A real agent's trial**: whether it calls `automation_trial_found` honestly, and does the job's own steps. With no approved command nothing else checks what it did.
- **A real phone and a closed lid**: the push arriving, and the Mac handing over by sleeping rather than quitting.

## The trial run

An approval arms only after one run in the cloud showed it can do the job.

**The message** (`PromptTrialCommand`, sent in `automation-part` as the other prompt commands are):

```
{ cmd: 'prompt-trial', id, specHash, approvedAt }
```

The reply is the automation's `HostPromptRow`. **The result** is that row's `trial` (`PromptTrial`): `specHash`, `approvedAt`, `state` (`running`, `passed`, `failed`), `at`, `found` (`exercised`, `not-exercised`), `why` and `report`. Every row carries `trial`, `null` before one; a row without the field means the host makes none, and the Mac leaves the automation paused. The Mac asks once for each approval, looks every 15 seconds while one is owed, and shows `why`. A failed trial waits for the person to approve again.

**One trial for each approval.** The host takes `prompt-trial` only for the spec and approval it holds. Asked again, it answers with the one it has. A new approval or `prompt-remove` ends a trial going and drops its result; no `prompt-put` of the same approval, `prompt-pause` or other upload stops it. A phone's pause stops one going and holds back one not started. Lock and the automations' budget stop its machine as they stop a run's. A workspace whose create answers after its trial ended, or after the approval changed, is not taken for that trial's.

**What runs** (`host-prompt-automation-trial.ts`): one firing as any other, so the same workspace, files, limits, seal, connections, project keys and MCP servers, with the approved command run for real. It differs in the `prompt-run` payload: `trial: true`, a `trial-` run id, the cheapest model of the approved agent (Claude `haiku`, Codex `gpt-5.6-luna`, another agent the approved model) and no effort. It takes one of the run places and is paid from the automations' budget. A trial is given no chat to post to. The host takes back from it only what the trial's result needs (below), so it keeps no result, sends none of its posts, also after it runs past its time, and raises no alert or push for what it says.

**What the host and the workspace hold back:**

| | In a trial |
|---|---|
| Claims, run history, alerts, pushes | None. A missing sign-in fails the trial and asks for nothing |
| A rejected sign-in | The trial fails. No card, no push |
| State | Not kept. The host asks `run-return` only for the command's record and the paths not found |
| Questions | Each `ask_user` and permission request is refused at once, and noted |
| `notify_orchestrator` | Refused |
| GitHub | Read only at the host, also for an open run (which still reads any repository its runs can) |
| A shared MCP server's write | Refused, with no approval card |
| Vercel and Supabase | Reads only, as for every run |
| The Mac | Brings no chat home from it |

**Not held back by anything:** an HTTP request that writes, made by the command or the agent to a site the run may reach (any site in an open run, an approved one in a sealed run). The agent is told to send nothing; the approved command is not told anything, so a command that posts, posts. It runs in a trial anyway: the person approved that command, and a trial without it shows little. The person is told so. The review dialog and the automation's status say the trial runs the command once, as a real run would, and the result's `why` and `report.command` say what happened (`your command ran once, as a real run would`; the count of tries where there were more; `may have run` where no record came back).

**Whether the found path was tried.** `exercised` needs the run to say it took that path (`automation_trial_found` with `tried: true`), and, where the spec has a command, the command to have found something too. The command cannot be fed made-up data, so a quiet one is `not-exercised`: the turn is still told to take the agent's part of the path on a finding it labels `MADE UP`, and `why` says that was all. Where the agent says it did not try it, `why` keeps the reason it gave. What the agent did stays the model's own account.

**Passed or failed.** It fails where the turn did not count (`automation_cannot_run` included; a turn that failed says its error in `why`), the workspace did not mark its end as a trial's (an older image), the approved command did not succeed, a Vercel or Supabase request was refused (a script may read a refusal as nothing found), a sign-in is missing, or the host restarted during it twice. A restarted host stops the machine of a trial it was making and makes it once more; until then the saved record keeps GitHub and MCP writes refused there (`trialHolds`).

**Reported without failing it**, in `why` and `report`: other refusals (GitHub, MCP, a sealed run's network, a withheld key), the paths looked for and not found, and that it asked for the person. `report.queries` counts the approved queries, those sent to the database, those it answered, and the queries refused, each query by its project and text. Refusals are collected as the host records or refuses them, up to 200 in a trial; the audit log is not read back, which would load all of it. One the machine had not sent up when the turn ended is not in it.

## The cloud host

Reached where the host lists both features (`CloudHostOptions.lists`).

- **Listed.** `shippedHostLists()` has `prompt-automations` beside `automations`. `serve` drops both on a host deployed without the automations' template and token, and `connections` is not listed.
- **A command automation under the same id.** A prompt approval, paused or not, gives way to a command grant the host holds under its id (the Mac removes a grant once its schedule is no longer a command). The row says `it is a command automation now`.
- **Switched off during a run.** `holds` stays true until the run's end has been told, so it goes to the prompt side.
- **Workspace shape.** `workspaceShape` (`host-prompt-automation-workspace.ts`) is the one place a run's kind and repository are chosen.
- **Ready.** A spec can run when this Mac signed it for this host, the host has a workspace pool, its agent has shipped, it starts a new chat each time, it has a clock trigger, the host holds the set of files it was approved with and a token for each connection, and a sealed one's agent is Claude or Codex. Each of these is reported in `missing` and never fires. A missing sign-in does not make it unready: the firing fails and says to sign in.
- **What it keeps.** Beside the approval, in the command automations' encrypted store and gone with Lock: the set of source files, the state set (as a command automation's: from the Mac or the cloud, numbered) and the connections' tokens. `prompt-remove` deletes them; how new the newest approval and set were is kept.
- **A new approval** (`prompt-put`) carries the signed spec, the signed set of source files, every file and the tokens. All of it is checked before anything is written: both signatures, that neither is older than one already taken, `runFilesProblem`, the set made for this spec and these source files (`promptVersionOf`), and a token for each connection. Where it names the same state files, the host keeps its own state; otherwise the Mac's files are where the cloud starts.
- **Until the Mac sends one**, the approval held runs, with its files. `prompt-version` brings new source files under it, and one signed for a changed spec is refused.
- **The rest of what the Mac sends.** `prompt-state`: its state after a run that counted (a newer cloud state stays). `prompt-took`: it wrote a cloud state. `prompt-seen`: the version of the files it has. `prompt-keys`: tokens, where `runKeysProblem` is null for the held spec. `automation-state` reads the state set back.
- **A token is read only through `keyValue`**: named by the approval, the approval ready to run (not paused, except for its own trial run; and not one a command automation has taken the id of), the host serving. No token is sent to a workspace ([Keys and the sealed network](#keys-and-the-sealed-network)).
- **One firing.** The run takes one of the four places command runs share, reads the automations' budget, finds or makes the workspace, wakes it, and forwards `prompt-run`. The operation's id comes from the claim's run id, so a resend after a lost answer is one run. The chat is `auto_<run id>`.
- **The run's files.** A spec with a folder, a command or any file: the host sends them as `run-files` before `prompt-run`, which names their `runDigest`, and the workspace must answer with that digest. The workspace lays them out ([A run's folder](#a-runs-folder)).
- **State comes back** from a run that counted (with a command, one whose command succeeded), under the approval it was sent under. The host asks `run-return` before it stops the machine, and keeps it as the cloud's next state set, unless the Mac replaced the set during the run. A return it cannot keep raises a `did not keep its state` alert and changes nothing of the run.
- **What the run found** is told and posted from the same return ([What a run tells](#what-a-run-tells)).
- **Only what the approval lists.** A run's workspace gets the sign-in, GitHub as any workspace does, the project keys named in `projectKeys` and the shared MCP servers in `mcp`. With the approval gone, or naming another project: no key and no server.
- **A restart.** What a firing needs to be followed is written down, encrypted: its run id, the time it ends, the workspace it was sent to, the approval it was sent under and the digest of the files it was sent. `resume` wakes the workspace, sends the same operation again (its receipt runs it once) and waits for the turn's event. A refusal ends the run with its reason: the workspace keeps it against the operation id, so asking again gets the same answer. A workspace with no receipt for the operation is sent the files again first, and only if they still make the same digest. A run that never reached a workspace is started. One whose automation was paused since, or whose approval changed, is stopped and nothing is sent.
- **No overlap.** A kept workspace that still has a turn going is left alone, and the firing fails. A machine being stopped after an abandoned run is waited for first.
- **Time limit.** The host ends a run a minute before its claim would. With a question open in **this run's chat** it records `it is still waiting for your answer`, leaves the machine to be answered, and raises no failure alert. Otherwise it stops the machine. An earlier run's unanswered question says nothing of a later one.
- **Questions** asked in a run workspace push, except a trial's.
- **A run that did not count** raises an alert at once, with the reason: its chat on the Mac has no alert of its own. One alert for each automation and reason, so a short schedule does not fill the queue, raised again each day it goes on: a little short of 24 hours after the last, so a daily run that fails slightly earlier than the day before is not skipped. Where the turn failed, the reason is `the turn ended failed: ` and the turn's own error (`promptRun.error`): what the harness said, with the launch's secrets and anything shaped like a key masked, on one line, at most 500 characters (`runError`). A run's error lines are masked as they leave the CLI, before anything cuts them, and the reply the host fetches (`run.reply`) is masked the same way. The launch's secrets are every value it was given, however short, but a flag or a port under a name that says nothing of a secret (`isRunSecret`). A reason in words from the workspace (`promptRun.cannot` or `.error`) is one reason however it is put, and never changes the kind of alert. A budget refusal from the host raises the `stopped` alert instead, once a day. A run nobody can account for is told as a command's is.
- **One workspace per automation**, named `<stack>-ws-w-autoruns-<id>` on Sprites. It is replaced when the project, agent, permissions or release change. Deleting the automation, or replacing its workspace, archives one that has chats (a Mac keeps the copy first) and deletes one that never did.
- **Its own money and room** (`pool-runs.ts`). A run workspace is paid from the automations' monthly budget. It does not count against the workspaces' `max_running`, `max_machines`, machine-hours or spend limits, and their budget stops pass it by. The automations' budget stop ends every run and stops its machines, and no other. Lock stops both kinds.
- **Held turn events.** `promptRun.cannot` is a model's words and `promptRun.error` may quote them, so the journal keeps only `promptRun.run` and, when the run could not do its work, fixed words that say so; the host reads the reason from the event before it is journaled.

## What a run tells

The owner is told from what the machine recorded, so an agent that says nothing hides nothing. What the agent does say at the end is told too, unless the run is quiet or already pushed. The alerts are in [cloud-automations-alerts.md](cloud-automations-alerts.md#prompt-runs).

- **The approved command's record.** Output that is not quiet (the rule a command automation has, `OK` being quiet) is an alert, is pushed and, where the run posts to a chat, is posted, whatever the agent said or did not. A command that did not succeed, or did not run, makes the run a failed one, also where the turn counted. A run cut off by its time limit, or by a machine gone quiet, is still asked for the record, and its post is sent once it is stopped (not waited for, as after a restart).
- **`send_to_chat` in the run.** A spec with `postsTo` gives the run's turn `send_to_chat` and `send_to_peer` for that one chat, named in `prompt-run`. What they send is kept on the turn and returned by `run-return`. No other chat is reachable.
- **The chat a post goes to.** The cloud does not have the Mac's chat, so the first post makes a chat of its own in the run's workspace, titled `<title> (cloud)`, whose first words say so. Every later post goes to the same chat (`resp_…`); one that was archived is replaced. It is a turn with the run's files and read-only access, the target chat's model where it is the run's agent, no reset and no new state. It runs inside the firing, within its time limit; one that fails, or does not end in time, is said (`its post was not answered`) and changes nothing of the run.

## Keys and the sealed network

Reached only where the host lists `prompt-automations`. It needs no `connections` listing: a run's tokens are its approval's own.

### A run's vendor requests

The path is the connections' ([§28.2](self-hosted-cloud.md#282-s2-as-built-the-path-through-the-host)): the launch's env has a stand-in under `VERCEL_TOKEN` or `SUPABASE_ACCESS_TOKEN` for each connection the approval names, the egress proxy ends TLS for the vendors' names, and the request comes to the host, which adds the token. The approved command and the agent get the same stand-in; a setup or clone launch gets none. A workspace whose image cannot seal is released nothing for a sealed run.

**No project key carries a run token.** A key whose value holds a token the host keeps for any automation's runs is withheld from every launch in a run's workspace, setup included, whatever the key is called. A token since replaced or removed stays withheld only while the host keeps its hash: it keeps the last 100 such hashes, across all automations.

The host (`host-prompt-automation-keys.ts`) checks that the stand-in is this launch's and machine's, that the launch is the run going on, and that the approval is still ready (a trial's may be paused); counts the request against the run's limit; and sends it only if `judgeRunRequest` (`host-prompt-automation-rules.ts`) expressly allows it. **Everything else is refused**, whatever the vendor's own token could do, and so is any request with another credential. Nothing is followed, a compressed request or answer is refused, and an answer that repeats the token is refused or cut. Calls are audited as `run-key-call`: method and path, never a query or a body.

The limit is for one firing (the answer to its post has an allowance of its own), and a launch counts against the firing it started under for as long as it lasts, also after the host drops the firing's record (a run past its time with a question unanswered). A turn started with no firing behind it, the person writing in the run's chat, has an allowance of its own.

| Vendor | Allowed |
|---|---|
| Vercel | Reads of the approved projects' deployments, logs and metrics, the rules a command automation's script has ([cloud-automations-keys.md](cloud-automations-keys.md)) plus the three shapes the `vercel` CLI sends for logs and a deployment. A metrics or log query over the whole team (`--all` sends no projects) is sent over the approved projects only, unless the limits say `allProjects`; an `owner` scope, which is the team whatever it lists, needs `allProjects`. A team or deployment record is cut to what the CLI reads of it |
| Supabase | `POST …/database/query` with an approved query, and analytics log reads (`logs`, `logs.all`) within the limits |

**`--all` reads the confirmed projects, not the team.** The host adds them to the query in the shape `--project` sends (CLI 69.11.1, captured against a stand-in API with a day's window and 1,000 rows). The CLI still prints “all projects”, so the approval has to name the projects. **Not measured against Vercel:** that it filters a query naming more than one project. Command automations are unchanged: theirs covers the whole team, and their dialog says so.

**A query cannot write** (`query-statement.ts`). The vendor's `read_only` flag alone leaves the transaction writable, so the host sends `set transaction read only;`, then a guard that fails the request unless that holds and strings are read the way the host read them, then the approved text, as one request and so one transaction. An approved query is one statement that begins with `select`, `with`, `values`, `table`, `show` or `explain` (`cloudQueryProblem`): the transaction cannot then be made writable again, and nothing follows the query to run outside it. Tried on Postgres 15 and `postgres-meta`: rows come back, and writes through a statement, a function, a CTE and `nextval` fail. A read-only transaction still lets a function the query calls act outside the database (`http`, `dblink`, ending a session, `notify`): the person approves the text that calls it. A command automation's queries are not sent this way.

### A sealed run

Three layers, so that nothing rests on the agent doing as it is told:

- **In the machine**, the egress proxy (`sni-proxy.ts`) reaches only the approved sites, by HTTPS; the model, through `model-gate.ts`; GitHub and the connections' vendors, through the host; and MCP. Any other name is refused before it is looked up, since a name can itself carry data.
- **Outside the machine**, the Sprite's network policy allows the same names and denies the rest (`workspacePolicy`). **Not measured on a real Sprite.**
- **At the host**, GitHub is read only (`github/sealed.ts`, which also holds every trial run): the run's own repository by git fetch, API reads, GraphQL queries, and downloads of files and archives. No push, write or mutation (by the parsed operation, not the text), no other repository's release asset, and none of GitHub's names that fetch for the caller (`camo`).

**The model is a way out too.** Its API can search and fetch on its own side and take content by address. The gate ends TLS for the model's names and sends on only what a turn sends: the client's own tools (also where a message or an input item declares one), the kinds of content and input it lists, content that is in the request, on the endpoints a turn uses, with the sign-in the launch was given (kept as hashes), so nothing goes to another account. The judged JSON is what is sent. A CLI version that adds a field or an endpoint is refused until the gate takes it, and a refused field ends the turn with a 403, so `cloud-model-gate-cli.test.ts` runs the pinned `claude` through the gate against a local stand-in model (CI's `session-resume` job). The CLI keeps the API's real name there: it sends some fields only to it (`diagnostics`). Codex was tried offline against a stand-in when the gate was built, and CI does not check it. The CLI's other calls (its settings and telemetry) are refused and it goes on without them; a trial's report can list them among its refusals, as `model: …`. Sign-in refresh is not carried: a launch has to start with a token that outlasts it.

The Claude or Codex sign-in stays readable in the run.

### Later

- **Posting to the chat itself**, carried to the cloud, and **remote images** in a sealed run's chat.
- **A run already going on the Mac** continuing in the cloud, chat-bound automations (a run sent into a person's workspace has that workspace's keys and servers, so these need their own narrowing), data files, orchestration tools and the ticket trigger.
