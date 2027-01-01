# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.406] - 2027-01-01

Update the Mac app. No cloud upgrade or new phone build is needed for this.

- **Fixed: trial runs of a cloud prompt automation no longer show under Only in your cloud.** Each approval added another row there.

## [0.1.405] - 2027-01-01

These need `sideboard cloud upgrade` on your cloud host, from a Mac on this release.

- **Prompt automations with Claude now run in your cloud.** A trial no longer ends with “the turn ended failed” before it starts. Approve the automation again to try it again.
- **A failed run says why.** The trial’s result and a run’s alert now carry the turn’s own error, with keys and tokens masked.
- **Fewer false “did not find” files.** Claude’s own settings copies and similar look-ups are no longer reported as your job’s files.
- **A new cloud chat no longer stays at 1 queued message** after its first message has started.

## [0.1.404] - 2026-12-31

The cloud parts need `sideboard cloud upgrade` on your cloud host, from a Mac on this release. No new phone build is needed. The new phone alerts arrive with this release’s Sideboard relay update.

- **Prompt automations can continue in your cloud when your Mac is closed.** A saved prompt automation now has **Continue in cloud when the Mac is closed**, off until you turn it on. Sideboard works out what a run uses (the prompt, files, database queries and sites), shows you the list, and copies nothing until you approve it in the app. A run can use your Vercel or Supabase token when the job reads them, held by your cloud host. Your cloud makes a trial run before the automation runs on its own. A run with something to say alerts your phone and waits in **Needs you**, and its state and chat come home when your Mac is back. Needs a cloud host on Fly Sprites, upgraded.
- **Cloud setup no longer needs Docker.** `sideboard cloud deploy` and `upgrade` download the bundles this release publishes, and check each against the release’s image before using it.
- **Your phone can be alerted about changes to your account:** a new sign-in or sign-in method, a Mac or phone added or removed, a cloud host removed or locked. Your cloud’s alerts, including an automation’s, now reach your phone.
- **The Lead’s activity shows on its sidebar item:** working, unread, needs input and failed, as on other chats.
- **`sideboard cloud records`** prints what this Mac holds about your cloud as JSON. It contacts nothing and writes nothing.
- **Shorter text in the app.** Cloud cards, settings and tooltips keep what you need to decide, and link to the website for the rest.
- **Fixed: a prompt automation is recorded when its turn ends,** so a failed run shows in its history and, after three in a row, in **Needs you**.
- **Fixed: files attached to a cloud chat now reach the agent,** as on your Mac.
- **Fixed: an agent waiting on a long job now gets every line of its output.**

## [0.1.403] - 2026-12-29

The phone parts come with the new iOS build. The cloud parts need `sideboard cloud upgrade` on your cloud host. Phone alerts from your cloud, including an automation’s, also need a Sideboard relay update that is not live yet: until it is, your phone gets none of them.

- **Command automations can run in your cloud, with your Mac off.** A saved command automation now has **Cloud runs**: name the files it needs, set its limits and any key’s expiry date, and approve in a dialog that lists everything sent. Your cloud then runs it on schedule when your Mac is asleep, quit or off. A time normally runs once, on one side. If the two cannot reach each other, one you ticked as safe to run twice may run on both, and any other may not run at all, on the Mac either. The cloud’s machine has no pip or npm packages, and its clock is UTC unless the command sets `TZ`. A run that is not quiet alerts your phone and waits in **Needs you** on your Mac; it starts no turn there. Under **Cloud runs** you can also set up a **Responder**: an AI in your cloud reads the output, can use only the lookups and actions you approved (every action waits for your approval, which you give on your phone, unless you choose **Act**), and reports what it did. It has its own model key and daily call limit, and cloud runs have their own monthly budget. A run can use only a Supabase or Vercel access token, held by your cloud host and never by the run itself. Needs a cloud host on Fly Sprites, upgraded (`sideboard cloud upgrade`), and the current phone app; `sideboard cloud status` says when they are not available, and why. An upgrade builds one more Sprite for automations, used or not. New: not yet run on a real Sprite or phone.
- **The cloud’s bars are now small icons by the composer.** Paused, taken over, waiting to hear from your cloud, couldn’t continue, back from your cloud, working here without it, started there, running there, setup and copy lines, and a message your cloud does not have yet each have their own icon. Hover or focus one for the sentence; click it for its buttons (**Stop cloud and bring it back**, **Continue without cloud work**, **Release**, **Keep mine**, **Retry**, **Run setup again** and the rest). One that needs you is amber with a dot. Questions and script requests from your cloud agent stay as cards. The phone’s cloud chat does the same, with a tap, in the next iOS build.
- **Fixed: after Restart to Update, a workspace could stay “Paused: this Mac can’t reach your cloud”** although your Mac was reaching it, and what you sent there queued without running. The first launch of this version clears it.
- **Fixed: on your Mac, a notice from your cloud that was raised again after you dismissed it stayed hidden** (a monthly budget raised and then reached again, say). It now shows again. Needs the new cloud host (`sideboard cloud upgrade`).
- **Your phone shows your cloud’s notices, and can be alerted with your Mac off.** Needs you on the phone lists what your cloud host has to say (a monthly budget at 80% or reached, a limit hit, an archive waiting for a device), with **Dismiss**, which hides the notice on this phone only, and tapping a cloud alert opens the list. The alert itself says only that your cloud needs you: no names, amounts or notice text go through Apple or Expo. Needs the next iOS build and `sideboard cloud upgrade`.
- **The hourly create limit now queues your workspace for takeover too.** When your cloud has created all the workspaces it may this hour (`max_creates_per_hour`, 6 by default), a turn on your Mac waits in line and your cloud continues it once the limit allows, as it already did when the cloud was full. Before, it was never picked up. The limit itself is unchanged, and waiting creates nothing. A workspace your cloud only has to wake is not held by it. Needs a Mac update and the new cloud host (`sideboard cloud upgrade`).
- **Fixed: a link to a file outside the chat’s folder now opens,** read only, in the Mac app. In an orchestration chat, clicking a file link used to do nothing, and a link that cannot be shown now says why. The phone still reads only the chat’s folder, and says so from the next iOS build.
- **Fixed: a Claude reply that waited on a long job several times at once held the chat once per wait.** It now holds once.
- **Review looks at a changed screen through the worktree’s Dev app,** and says the visual check was not done when it cannot.

## [0.1.402] - 2026-12-28

Cloud workspaces are still early and run in your own Fly account. Update the Mac app, then run `sideboard cloud upgrade` to move an existing cloud host to this release. The phone parts come with the next iOS build.

- **Command automations: run a command on a schedule with no model.** **Automations → New command** takes a program and its arguments (no shell), a folder, a schedule and a chat. Exit 0 and one line that is `OK`, or begins `OK `, is quiet; anything else is posted to the chat as script output, not instructions, and a crash or time limit is retried once. Name the files the command uses to remember what it has seen, and a run that crashes or cannot report puts them back. It can have variables and keys of its own. If the chat is archived or deleted it keeps running, and its output waits in Needs you. You confirm every save, on/off, delete and **Restore** in the app; agents can propose a new one or a change and ask for a run, and cannot save or change one. Your existing automations stay as they are: **Change to a command** on one is your choice, and **Restore** brings the prompt back. It runs only in the Mac app, so it needs a Mac update. **Before going back to an older build, Restore any automation you changed and delete your command automations:** an older build leaves them alone, so they do not run, with no warning, until you are on the newer one again.
- **An agent is one entry, wherever it is working.** A chat that continues in your cloud no longer shows up a second time as a cloud row in Needs you or on the phone. **Cloud** is a mark on that chat, only while your cloud is working on it or waiting on you, and its question, script request and documents are on the chat itself. A cloud copy that stopped, was handed back, has no chat, or belongs to a chat you archived is listed nowhere and never asks; nothing is deleted. A script your cloud agent asked your Mac to run stays on the chat after the work comes back. Work that exists only in your cloud is listed once, in the sidebar under **Only in your cloud**. A finished workspace setup no longer leaves a **Set up** line above the composer. The phone part comes with the next iOS build; run `sideboard cloud upgrade` so your host says which copies were handed back.
- **Cloud workspaces: 6 run at once by default, up from 3.** The monthly budget, the workspace count and creates per hour are unchanged, so a busy month reaches the budget sooner. A cloud host you already have keeps the number in its `stack.toml`: set `max_running = 6` under `[limits]` in `~/.sideboard/cloud/stack.toml`, then run `sideboard cloud deploy --workspaces` (`sideboard cloud upgrade` if it says your host runs another release). On Sprites the most is 10; a higher number used to be replaced with the default without saying so, and is now refused with a message.
- **Fixed: a cloud turn whose machine died could read as running for good,** and work started while your Mac was off would then never come back. Needs the new cloud host (`sideboard cloud upgrade`).
- **A full cloud now queues your workspace for takeover.** When the only thing in the way is that your cloud is already running all the workspaces it may, a turn on your Mac waits in line and your cloud continues it once a slot frees, in the order they were heard of. Before, it was never picked up. If your Mac loses the cloud while awake, a queued turn pauses like any other, and **Continue without cloud work** is offered at once. Needs the new cloud host (`sideboard cloud upgrade`).
- **The “your cloud won’t continue this” bar is now a small icon by the composer**, with the reason in its tooltip, and a different one when the workspace is queued. The bar stays for what needs you. On the phone, a queued workspace’s row says so.
- **With your Mac offline, a message from your phone to an idle chat can now start it in your cloud.** It first asks: your Mac would copy the uncommitted changes and unpushed commits of your open Claude and Codex workspaces even when nothing runs there, and none of that goes until you say yes (**Start copying**, or **Copy idle workspaces** if you were already copying). The reply and the session come back when your Mac does. If your cloud cannot run it, the phone says why and it waits for your Mac, as before. For these messages your cloud host checks the phone's signature itself. Needs a Mac update, `sideboard cloud upgrade` and the next iOS build.
- **A cloud workspace made while your Mac is away now has a spend limit.** Your Mac sends your per-workspace limit to your cloud host ahead of time, and the host stops a workspace that reaches it. Needs `sideboard cloud upgrade`.
- **Fixed: the cloud takeover banner's two buttons read as the same thing.** While your cloud is working it now says the work comes back on its own, with one button, **Stop cloud and bring it back**. **Continue without cloud work** (was **Keep working here**) shows only when bringing it back failed or your cloud never started it. The time shown is when your cloud took over, not when your Mac woke, and the chat is no longer recorded as stopped by you. After a restart with your cloud out of reach, **Stop cloud and bring it back** now says so instead of doing nothing.
- **Fixed: a chat could stay running after its reply was finished, holding your queued message** until you stopped it. It happened on a Claude turn that had asked you to allow something. In full autonomy that includes most shell commands that mention `.sideboard/settings.toml`. Needs a Mac update.
- **Fixed: a chat you stopped in your cloud could run its queued message when the work came back to your Mac.** It now stays stopped, and what was queued waits for your next send. Needs the new cloud host (`sideboard cloud upgrade`).
- **Work you start from your phone while your Mac is off comes to your Mac.** Once the Mac is back, a workspace's files, commits, chat and session, or an orchestration chat and its session, move to it between turns and the chat runs there; the cloud copy is stopped and kept. What is already in your cloud stays there. Needs the new cloud host (`sideboard cloud upgrade`). The phone drops the stopped cloud copy from its list with the next iOS build.
- **Fixed: an older cloud host was answered with the wrong command.** The phone, Settings → Cloud and the agent's GitHub setup told you to run `sideboard cloud deploy`, which does not change the code of a host that exists. They now say `sideboard cloud upgrade`.
- **On the phone, New workspace and New orchestration work with your Mac off.** **New chat in your cloud** is gone: you use the same **+** as with the Mac on, and never choose where it runs. With the Mac off, a project that syncs starts in your cloud and your Mac picks it up when it is back; one that does not reads **Needs your Mac**; cloud orchestration chats are listed under Orchestration instead of a project called **Cloud**. Your cloud is only asked while the Mac is off: a request saved with no network does not start once the Mac is back, and one still waiting has **Cancel** (**Show all** first to copy a long one). A **+** waiting on a Mac that stopped answering now stops and says so. The phone part comes with the next iOS build; orchestration needs your cloud host upgraded and a Mac update.
- **Fixed: pressing Save, Create or Send twice while dictating could do it twice.** You could get two automations, two workspaces or the same chat message sent twice.
- **Fixed: closing the automation or New workspace dialog right after Save or Create still saved it** while dictation was stopping. Closing it now saves and creates nothing.
- **You can move your cloud host to a new release.** `sideboard cloud upgrade` keeps the host's keys, your approval, its data and your workspaces, and puts the old release back if the new one does not come up. It refuses while a cloud turn is running; `--force` goes ahead, and can terminate that turn. `deploy` now names this command when your host runs another release, and `sideboard cloud status` says when the host is behind. Workspaces that already exist keep the release they were made with. See [Upgrade to a new release](docs/cloud-preview.md#upgrade-to-a-new-release).
- **New workspace no longer asks where it lives.** The **Where: This Mac / Cloud** choice is gone; a workspace is made on this Mac, and a copied project's running turn still continues in your cloud if the Mac goes offline. To start one directly in the cloud, ask your Lead.
- **Fixed: New workspace stayed open and empty after creating in the cloud,** although the workspace had been made.
- **Fixed: pressing Create while dictating dropped the prompt.** The new chat now starts with what you said.
- **Fixed: saving an automation or sending a chat message while dictating could drop your last words.** What is saved or sent now matches what you said.
- **A new chat in your cloud that has not started says why.** The phone's row names what is in the way (the relay, your cloud host, or a create it could not confirm) instead of **Starting in your cloud…** with no end, and a phone paired with Macs on two accounts now reaches the host. The phone part comes with the next iOS build; run `sideboard cloud upgrade` for the create reason.
- **Your orchestrator can turn copying your chats to the cloud on or off.** It asks you to confirm on a card; once it is on, Needs you says what goes and how to stop it. **Start copying** works as before, and **Keep on this Mac** still leaves a project out. After you approve a cloud host, the Mac now keeps in step with it without a restart.
- **Commits made after your cloud takes over are yours.** The cloud copy gets the git name and email your Mac commits with in that project. If your Mac has none, none is made up: the agent is told to ask you. Needs a Mac update and `sideboard cloud upgrade`.
- **A new cloud workspace commits as you, even with your Mac off.** Your Mac sends your cloud host the git name and email for every copied project, even one with no chats (nothing for a project kept on this Mac). If it has none, none is made up: the agent asks you. Needs a Mac update and `sideboard cloud upgrade`; workspaces that already exist are unchanged.
- **Review skips an agent that is at its usage limit.** It picks another one and says why in its first line. Waiting for a limit to reset now works for Codex too.
- **Fixed: an orchestrator could list a worker as blocked after it had only reported back.** A worker now reads as blocked only while something is still waiting.
- **Fixed: an orchestration chat could take another chat's id as its own.** Needs a Mac update.
- **Fixed: your cloud could resume a chat from a partial copy of its session.** A short copy is no longer handed over or resumed (the chat says it started from history), and your Mac's session file is never shortened or deleted when work comes back. Needs a Mac update and `sideboard cloud upgrade`.
- **Not on yet: phone alerts from your cloud host.** This release adds only the groundwork. Your phone gets no alert from your cloud host, because Sideboard's relay does not carry the change yet.
- **For contributors:** tests run from the repo root or any folder use a throwaway home folder, and under a test runner Sideboard's store opens only inside the system temp folder.

## [0.1.401] - 2026-12-27

Cloud workspaces are still early and run in your own Fly account. Redeploy an existing cloud host to get the new behavior. The phone parts come with the next iOS build.

### Added

- **Your Lead walks you through cloud setup.** Settings → Cloud leads with **Set up with your Lead**, and the manual steps fold under **Set up by hand**. `sideboard cloud init` finds your org slugs, `deploy` ends with what to do next and revokes its short-lived Sprites token when interrupted, and `status` explains the `flyctl` token (#759).

### Changed

- **On the phone, your cloud host is part of the Mac that deployed it.** “Choose a desktop” no longer lists it as another desktop: that Mac’s row says whether the cloud is ready or running while the Mac is off, opens your chats either way, and holds the cloud’s sign-ins, secrets and Lock (#762).

### Fixed

- **Closing the lid can move work to the cloud.** A cloud host that was approved and never told whether to copy chats now asks in Needs you, a running chat the cloud has no copy of says why, and a usage read that failed no longer stops the takeover (#761).
- **Agents can start in a Sprites cloud workspace.** `sudo` refused every agent process there: clone, setup and turns. A takeover now reuses a workspace only if this release made it (#763).
- **`sideboard cloud deploy` on Sprites no longer says the host never started** while it is running (#758).
- **A message sent while the agent was busy no longer stays grey** after the agent has answered it. A message you steer no longer joins a prompt written by a worker or by Sideboard (#760).

## [0.1.400] - 2026-12-27

### Security

- **Update to this version: app cards and artifacts can no longer act for you unasked.** Links an artifact or app card asks to open now ask first, a card that wants to send a message asks first and the message is labeled as the card's, a card's context is marked as the card's data, and the card's CSP and the phone's card webview navigation are locked down (#725, #730, #732, #733, #734, #738).
- **The cloud journal keeps private text out.** What a cloud turn asks, notes for the Mac, approval cards, an undelivered first message and a chat's auto title no longer land in the cloud host's journal (#726, #740, #749, #752).
- **The vault key is never replaced after a failed Keychain read.** Sideboard launches with an unreadable vault instead of making a new key over it (#751).

### Added

Cloud workspaces are still early and run in your own Fly account. Redeploy an existing cloud host to get the new behavior. The phone parts come with the next iOS build.

- **A running cloud turn in the Mac's chat.** Show it, send to it and Stop it (#741).
- **Start a new cloud chat from the phone with the Mac off** (#743).
- **Cloud turn questions in the phone's Needs you** (#739).
- **Cloud Claude runs on your subscription sign-in, and cloud Codex on your ChatGPT sign-in** (#736, #737).
- **Connected MCP servers are shared with the cloud by default** (#735).
- **Artifacts, forms and orchestrator notes work in cloud chats** (#721).
- **The cloud takes over a silent Mac's running work, and hands it back.** The Mac fences itself when it goes quiet, the cloud host records who leads, the cloud carries on the running work, and the work comes back to the Mac when it returns. Cloud workers wake their Lead, env files come back, and the phone follows the lead (#742, #744, #745, #746).
- **Orchestrators manage instead of work.** An orchestrator delegates workstreams to sub-orchestrators, and sub-orchestrators start collapsed in the org chart (#755, #756).

### Fixed

- **Restoring an archived workspace keeps this Mac's held files** (#729).
- **The cloud connection reconnects again when the host restarts during a reconnect** (#748).
- **A hung token refresh no longer fails a Brightsy turn** (#750).
- **`.context/` is ignored in every worktree**, and Sideboard no longer sets `extensions.worktreeConfig` (#728).

## [0.1.399] - 2026-12-25

### Security

- **Update to this version: a link in a diagram could take over the app window.** A link in a Mermaid diagram could load a web page in the Sideboard window, with access to the app. Windows now stay on Sideboard's own pages, only web and mail links open outside, diagrams are strict, and Markdown documents no longer fetch remote images. The phone's diagram fix comes with the next iOS build (#723).
- **Electron 45 and patched dependencies** replace versions with known vulnerabilities. This needs macOS 13 or later; older Macs stay on their current build (#689).
- **Every agent asks before it sets or deletes an environment variable** (full autonomy does not ask), and the value is masked in the chat (#699).
- **Codex's agent shell no longer sees your MCP server secrets** (#697).

### Added

Cloud workspaces are still early and run in your own Fly account. Redeploy an existing cloud host to get the new behavior. The phone parts come with the next iOS build.

- **Settings → Cloud shows for everyone.** The preview switch is gone (#687).
- **Your chats on the phone with the Mac off.** After you choose **Start copying**, the phone lists and reads your Mac's chats from your cloud host, and can send, Stop and answer. Messages for a Mac chat run when the Mac is back. **Keep on this Mac** leaves a project out (#709, #712, #714, #715).
- **Cloud chats ask you.** Questions, permission prompts and plan approval show in **Needs you** (#719).
- **Your own GitHub App for cloud workspaces.** A workspace reaches one repo, holds no GitHub credential, and needs your signed approval to merge (#688).
- **Env files and setup in the cloud copy.** Uncommitted env files go to the workspace, without GitHub, Fly or Sprites tokens, VPN configs or private keys. The repo's setup script runs there, run scripts marked local stay on the Mac, and the agent can leave a note for you to run one (#700, #720, #724).

### Changed

- **Restart to Update carries on working agents.** Chats that were mid-turn continue after the restart (#717).
- **Cloud workspaces can reach any public host**, as agents on your Mac do. The allowlist is gone; private addresses stay refused and hosts are recorded in the audit log (#694).
- **Brightsy chats can work in the workspace.** They read, search, edit, and run commands, use Sideboard's tools and your MCP servers, show tool cards and diffs, and ask before reaching outside the checkout or running a shell command that does more than read it (builds, tests, commits; full autonomy does not ask). Plan mode and full autonomy apply, Stop stops a running command, and a resumed chat keeps its tool history. These tools run on your Mac, and what the model reads is sent to Brightsy. A model target now runs in Brightsy's agent mode, not ask mode, and a turn no longer changes which team `brightsy` is logged into.

### Removed

- **Gemini CLI is no longer a supported agent.** A chat or default saved with it now uses the default ACP CLI (Copilot CLI unless you set another). Copilot CLI, Antigravity CLI, and Gemini models in other agents are unchanged.

### Fixed

- **A permission request shows the whole command.** Needs you keeps its line breaks, and the phone no longer cuts it to three lines.
- **A revoked GitHub token no longer sticks.** Sideboard follows your current `gh` login and asks you to sign in when GitHub rejects it (#705).
- **A lost session is said in the chat.** When a resume fails and the turn starts fresh, the chat says so, and Codex's missing-session error is now retried (#702, #707).
- **Cloud replies and records survive trouble.** A stopped cloud machine keeps the partial reply, and a flood of audit records no longer stops the cloud host from starting (#691, #693, #698).

## [0.1.398] - 2026-12-24

### Added

- **Answer a Done-when row where it is.** The **Needs you** row asks what to do and lists what is still missing. **Send back to fix** queues the misses on the worker and checks the PR again. **Accept as is** clears the row without starting a turn. The buttons are on the desktop now and reach the phone with the next iOS build (#680).
- **The orchestrator hears the Done-when verdict.** An orchestrator that owns a workspace is told when its PR does not meet its Done-when and what was missed, so it can brief the worker or ask you instead of reporting the work done (#677).

### Fixed

- **Your messages no longer wait behind agents.** A message you send starts right away, even when every **Max concurrent agents** slot is taken. Agent prompts still wait their turn, including one that repeats your words (#679, #681).
- **Orchestrators no longer use up turn slots.** An orchestrator waiting on a child can't block that child from starting (#679).
- **The Done-when check judges only the listed items.** What the diff and captures cannot show, such as CI or running the app, is listed on **Proof** as **not checked** and no longer sends the work back (#680).
- **A wake no longer attaches skills or files by accident.** A `/skill` or `@file` mention inside a child's reply or a missed item stays plain text in the orchestrator's turn (#677).
- **A chat's recorded spend survives History trimming**, so a plan's cap no longer shows more left than there is. A turn that starts a fresh session after a lost one is now recorded at its full cost (#676).

### Changed

- **Compare page:** Claude Code desktop added, and the Codex notes updated (#684).

## [0.1.397] - 2026-12-23

### Added

- **Each PR is checked against its brief's Done when.** When a workspace with `.context/brief.md` gets a pull request, a read-only check reads the diff and any before/after captures and records **met** or **not met** with each miss. Misses go back to the worker as a turn, at most twice per PR. The **Proof** tab shows the verdict (#666).
- **The verdict reaches you.** The phone's Proof tab shows it, and you can **Send back** from the phone without captures. A PR that is still unmet after both send-backs is one **Needs you** row on desktop and phone, with one notification, until you reply or the PR merges or closes (#672).
- **Every agent turn starts with a turn meter**: time since the chat's first prompt, the chat's recorded spend (tokens when no USD is reported), and what is left when a plan sets a cap. The line does not show in the chat (#673).

### Fixed

- **A Slack message sent while your Mac is asleep is no longer lost.** The relay holds up to 20 DMs and @mentions per person, in memory, for up to 24 hours, and runs them in order when a Mac connects. `stop` drops what is waiting. A relay restart drops held messages. The privacy page now says what the relay holds and for how long (#671).

### Changed

- **Compare page:** Orca's phone **Needs you** list, and all seven coding agents named (#670).

## [0.1.396] - 2026-12-22

### Changed

- **Agent CLIs stay current.** Settings → Agents shows each CLI's installed and latest version (`2.1.322 · 2.1.355 available`), and Install reads **Update** when a CLI is behind. Claude Code (native install) updates itself while no Sideboard Claude turn is running. **Keep Claude Code up to date** in Settings → Agents → Claude Code turns this off. It never runs when Claude's own auto-update is off (`autoUpdates: false` or `DISABLE_AUTOUPDATER`). Any outdated CLI that Sideboard won't update shows one dismissible line next to the Settings gear (`Claude Code 2.1.355 is out`, or `3 agent updates`) with **Update** (#667).
- **Peer notes render as markdown.** Notes from other orchestrators show bold, lists and chat, artifact and file links instead of raw markdown. A long note clamps to about three lines with **Show more / Show less** (#668).

### Fixed

- **Fenced code stays verbatim in user messages.** A copied multiline command with `\` continuations inside ``` or ~~~ fences no longer picks up trailing line-break spaces (#668).

## [0.1.395] - 2026-12-20

### Changed

- **`computer_use` types only into the app under test.** Before each `type` or `key` send, Sideboard checks that the target window has keyboard focus. If focus moves away, the call stops and says how much was sent, so keystrokes never land in another app. A window capture taken while the display is asleep now returns an error that says what to do (#661).
- **The pitch names all seven coding agents**: Claude Code, Codex, OpenCode, Cursor, Gemini CLI, Copilot CLI and Antigravity CLI, in the README, on the homepage and in the brand guide (#659).
- **The review skill is half as long** (5,492 → 2,473 words): the question it answers, its boundaries, and the repo rules (#660).

### Fixed

- **Running CI is pending, not "CI failing".** A pull request shows **CI failing** only once a check on the current head has concluded as failed, timed out or cancelled. Running checks show as pending everywhere: the git button, Needs you, the sidebar and the phone (#662).
- **A ticket-assigned automation waits a full interval after a poll finishes.** Since 0.1.394 a poll that took over a minute could fire again right away (#663).

## [0.1.394] - 2026-12-19

### Changed

- **HTML artifacts follow the app's light/dark theme.** The side column, the CMS column and the phone's artifact viewer tell the page the theme, and a page that does not color itself gets a readable default background and text that match. Switching themes updates an open artifact without a reload. A bare SVG drawn in `currentColor` sits on the themed page; any other SVG keeps a white page (#650).
- **Failing CI is one Needs you row and one red chat per pull request.** The chat that opened or adopted the PR owns the alert; its Review tab and forks keep only the quiet "CI failing" label. Notifications and orchestrator wakes fire once per failing commit, not once per chat or per idle turn (#652).
- **Sideboard injects half as many prompt words into its agents**: 7,070 words over 26 surfaces, down from 8,665 on the last release and 14,163 on 2026-12-14. Tool descriptions alone drop from 5,236 to 3,978 words (#656).
- **No more automatic posts to X on merge.** **Merge PR** no longer asks the agent to post a ship note or record a skip. A post goes out only when you ask for it or approve a dry-run candidate (#657).
- **Compare page:** Conductor's Conductors (0.107.0) and its remote control leaving Experimental (0.106.0), on the compare page and the homepage FAQ (#654). The roadmap records what shipped through #650 (#651).

### Fixed

- **A due automation fires once per occurrence.** Since 0.1.393 a timer that fired a moment early could run the same occurrence twice, about 2 seconds apart, each in its own chat (#655).

## [0.1.393] - 2026-12-17

### Changed

- **Worker news reaches an orchestrator inside its wait.** While an orchestrator waits on one chat with `wait_for_turn` or `wait_for_job`, a sibling finishing, failing, asking, or calling `notify_orchestrator` ends the wait early with that news as `events`, delivered there instead of as a later turn. Child notices never interrupt an orchestrator's turn, whatever Settings → Follow-up says, so a worker is no longer cut off mid-merge. Notices the orchestrator already read with `wait_for_turn` or `get_turn_result` are dropped, and whatever is left runs as one turn. A notice is consumed only by a wait whose reply reaches the orchestrator (#644).

### Fixed

- **An overdue automation no longer hangs launch.** Sideboard could sit at 100% CPU with no window when an overdue automation fired at launch. Each occurrence now fires at most once, even across a crash or relaunch, and a failed fire leaves no empty chat. After 3 failed runs in a row an automation backs off and shows in Needs you with **Run now** and **Turn off** (#643).

## [0.1.392] - 2026-12-17

### Changed

- **Close means closed in the side column.** A closed artifact stays closed across chat switches, restarts and new turns, and comes back only when you open it or an agent presents a new version. Artifacts nobody touched in 24 hours retire from the strip (at most 5 tabs), and the chat header's **Artifacts** menu lists and reopens everything closed or retired (#641).

### Fixed

- **`sideboard history signals` no longer counts a deliberate stop as a failed chat**, or the tool calls that stop cut off as tool errors; crash stops and real tool errors still count (#640).

## [0.1.391] - 2026-12-17

### Added

- **Light mode.** Settings → Appearance has System, Light and Dark; every pair of colors the app renders is checked for contrast in both themes (#622).
- **Your own cloud, in preview.** Settings → Advanced → Cloud workspaces (preview) turns on a self-hosted cloud host that you deploy into your own Fly and Sprites accounts with `sideboard cloud` (init, plan, deploy, status, rotate, destroy). It pairs with this Mac by a code you approve, holds your vault, and has **Lock my cloud** from the desktop or the phone (#593, #594, #595, #626).
  - **Cloud workspaces** run in your own Fly Machines or Sprites, each with its own firewall, egress allow list, spend limits and a dollar budget (#601, #602, #603, #606, #609, #611, #614, #615, #616).
  - **On Sprites, the cloud host is a Sprite too**, with no public route: workspaces reach it only through a service grant your login creates. Lock, `status` and `destroy` act only on resources this Mac can prove are its own stack's (#630).
  - **API keys as Sprites Connectors**: a workspace uses your key through the platform's gateway without ever holding it, each key revocable on its own (#621).
  - **One MCP broker in the cloud host**, with a tool policy you set (#600).
  - **claude.ai and other assistants through your cloud host**, with an isolated connector process and its own address on the edge (#623, #624, #627, #628, #633).
- **The Lead guides first-run setup** and proposes settings changes that you confirm (#625).
- **Closed pill** for pull requests closed without merging, in the desktop sidebar and on the phone; a reopened one comes back (#605, #607).

### Changed

- **One attention model per chat.** Needs you, the dock, the phone and notifications agree, and a notification opens the chat it is about (#618).
- **One pull request label per workspace**, and Board cards lead with their state (#620).
- **Add agent opens your default agent** without a picker (#619).
- **An orchestrator gets one wake per batch of worker updates**, and a wake never restarts a chat you stopped (#612).
- **The sidebar's Orchestration +** opens the create dialog again (#604).

### Fixed

- **Many small desktop and phone fixes** from a UI review: hover cards fit their chat, chats are named for their purpose, a turn shows one duration, the Changes row's layout, the agent picker wraps, Needs you fills its width, and phone asks answer per question with Other… (#617).
- **Phone tables** keep rendering during a live turn, and table links still open on tap (#586); **the phone bundles again** after core's import change (#608).
- **Dev port ranges skip the OS ephemeral range** (#613), and **the Cursor runtime stages croner** (#597).

## [0.1.390] - 2026-12-14

### Added

- **Connect to remote MCP servers with OAuth.** Settings → Connectors → MCP servers has **Connect** for a server that signs in with OAuth (PostHog and Sentry included). Sideboard signs in once in your browser, keeps the tokens in its vault, and refreshes them. Agents reach the server only through a loopback proxy on your Mac with a per-launch key, so they never see the token. An expired sign-in shows **Reconnect** in Needs you.
- **Orchestrators can answer their workers' questions.** Settings → Agents → "Orchestrators answer their workers' questions" (off by default) lets the Lead or an orchestrator answer a worker's plain `ask_user` question. Questions marked for you, plan approval, and another orchestrator's workers still come to you, and your later reply overrides.
- **Orchestrators stay in sync with their workers.** A finished, failed, stopped, or waiting worker turn wakes its orchestrator once, with a "since your last turn" digest that includes what you did directly in a worker chat.

### Changed

- **The autonomy dial is removed.** Agents merge, post, comment, upload images, and deploy when your words or the project's instructions say to, with no per-kind gate and no Needs you drafts. A saved setting is dropped on read. Screenshots that leave the Mac are still window-cropped only.
- **Shorter agent prompts.** Sideboard injects about 43% fewer words into agents (tool descriptions about half as long), leaving goals, contracts, and boundary rules. Workspaces are named for the work.
- **Questions render markdown.** Code, bold, links, and lists in an `ask_user` question and its options render on the desktop composer, the transcript, Needs you, and the phone.

### Fixed

- **The Lead and orchestration chats show their side column and live plan** after reopening, and the Plan header button reopens a closed plan.
- **A stopped chat shows its stop reason,** not a Node warning from the killed process, through retry, refresh, and archive.

## [0.1.389] - 2026-12-13

### Added

- **Use Sideboard from claude.ai, Claude Duet, and ChatGPT.** Settings → Remote → Assistants serves Sideboard's MCP over HTTP with sign-in approved on your Mac: an app asks, Needs you shows its code, you Approve or Deny, and Settings lists connected apps with Revoke. Off by default. Apps on this Mac use `http://127.0.0.1:8790/mcp`. **Public address** (also off by default, needs Phone sign-in) gives this Mac `https://m-….mac.sideboard.build/mcp` for cloud assistants. TLS ends on your Mac with a certificate whose key never leaves it; Sideboard's edge only routes the encrypted connection by name and cannot read it. A sleeping or offline Mac fails fast instead of hanging, and signing out or forgetting the Mac takes the address down. Outside apps see the 26-tool surface, with per-app rate limits and a daily workspace cap.
- **Register an MCP server once for every agent.** Settings → Connectors → MCP servers adds a server (with its own secrets) to every workspace agent.
- **An autonomy default for all projects.** Settings → Projects has an "Autonomy for all projects" card for merges, posts and comments, and image uploads; a project can still set its own.
- **Before/after proof on the pull request.** Evidence pairs are posted on the PR under the image setting, one comment per label, and only when the UI really changed.

### Changed

- **Your repo's rules and your own words win over Sideboard's workflow defaults** (draft PRs, where skills go, the review loop).
- **A project's environment keys reach only that project's agents.**
- **⌘, opens Settings on the open chat's project.**
- **A Merge answer carries across a clean rebase,** so merging several PRs in order asks once each.
- The PostHog and Sentry connectors are removed; register their MCP servers instead.

### Fixed

- The phone shows a pending comment draft as a comment, and says when an older Mac's comment row may already be answered.

## [0.1.388] - 2026-12-12

### Added

- **Lead first on the phone.** The phone lists your Lead at the top of Orchestration, labeled **Lead** with its role under the title, and keeps the orchestrators that report to it under it. The **+** there is now "Ask the Lead": no agent or model pickers, because the Lead keeps its own. With no Lead yet, the list says your first goal starts one. Role edits on the Mac reach a connected phone. This needs the new phone build.
- **Proof on the phone.** A Proof tab next to Checks shows each before/after capture pair side by side. Tap a pair to see it full screen and flip between Before and After. Approve and Send back unlock once you have seen both sides of a pair, and send a note to that workspace's chat. Approve does not merge. The phone shows "Sending…" until the Mac confirms it has the note, and keeps your text if it doesn't arrive. This needs the new phone build.

### Changed

- **Apps that connect to Sideboard's MCP get a surface made for them.** Claude Desktop, Claude Code, Codex, Cursor, and other apps that start the server themselves now see 26 tools instead of 81 (about 32 KB of tool definitions instead of 80 KB, on every turn): the board and chats, create / send / wait, diff and checks, review, and `ask_git` without merge. Plan tools appear once that chat runs an orchestrator, and card tools appear in apps that render MCP Apps. `SIDEBOARD_MCP_PROFILE=full` brings back every tool. Sideboard's own agents keep exactly the tools they had.
- **Every MCP tool has a title and read-only / destructive hints**, so apps can auto-approve reads. The server reports its real version and, to outside apps, a short note on how to use it.
- **A wrong `repoPath` is an error, not someone else's repo.** A missing folder used to resolve to the server's own folder, so `list_branches` listed another repo and `add_project` registered the wrong one. Now the tool names `list_projects` / `add_project`.

### Fixed

- **Sideboard no longer stops processes it didn't start when it reclaims a Dev port.** A stale port is reaped only when the process holding it runs inside the worktree being reclaimed. Sideboard.app, test runners, and other checkouts that happen to reuse the port are left alone and logged. This was behind several unexplained app restarts.
- Phone images that stall no longer stay on Loading… forever. They show "Tap to retry", and reopening the screen asks again.
- **The MCP setup docs no longer point at a package that does not exist.** `npx sideboard-mcp` is a 404 on npm (and anyone could claim the name). The README and site now use `npx -y -p @sideboard-ai/core sideboard-mcp` or the path Sideboard.app writes, and a new [Connect any MCP client](https://www.sideboard.build/docs/mcp/) page has config for Claude Desktop, Claude Code, Cursor, Codex, OpenCode, Gemini CLI, VS Code, and the MCP Inspector. The docs also say `npm i -g @sideboard-ai/cli` does not install in current releases until its publish fix ships.

## [0.1.387] - 2026-12-12

### Added

- **Lead is the desktop home.** One standing lead chat keeps your role and memory across restarts and quota continuations. Edit both from Role & memory, undo the last memory change, or ask for a briefing on demand.
- **Phone goals and your Slack DMs can reach the same lead.** The lead queues Slack DMs behind work already underway and replies to each request in Slack. Channel mentions keep their own coordinator.

## [0.1.386] - 2026-12-11

### Added

- **The autonomy dial: posting, image uploads, and merges ask first.** Settings → Projects has a per-project choice for Merges, Posting to X, and Image uploads: Ask first (the default), Allow, or Never.
  - **Posting to X.** An agent drafts the post and waits. Needs you shows a Post row with the exact text, the image, and the pull request, plus Post and Don't post. Nothing is posted until you press Post, and only that exact text and image go out. Under Never, the agent records a skip.
  - **Images on a pull request.** An agent drafts the exact images and caption and waits for Upload or Don't upload. A changed or re-cropped image asks again. Only images cropped to the app window go up, never a full-screen image.
  - **Merges.** A merge you ask for yourself (the Merge button, or typing "merge" in the chat or its orchestrator) still goes straight through. A merge an agent starts on its own, or that a schedule asks for, shows a Merge PR row with the PR, its size, and its checks, plus Merge and Don't merge. Approving covers that commit only, so a new push asks again. Under Never, agents do not merge; you merge on the forge.
  - The phone shows the same Post and Upload image rows on Needs you, with the full text and image thumbnails, and answers them. This needs the new phone build.
- **Proof on a UI change.** An agent changing the UI captures the app window before and after its change. A new **Proof** tab next to Checks shows the pairs side by side, with a Compare view. Captures stay in the worktree and are never committed.
- **Review runs on a different agent.** The Review button, `request_review`, and the phone send the review to a different agent from the one that wrote the changes (Claude-authored work goes to Codex, for example), because a different agent catches different mistakes. The review says which agent wrote the code and which one is reviewing. If no other agent is installed, it reviews on the same one and says so. Turn it off in Settings → Advanced → Review on a different agent.
- **Replay suite.** `sideboard replay run` replays real tasks (a bug fix, a UI slice, a docs change, and an orchestration plan) at a pinned commit and records pass rate, cost, turns, tools, and time. `--repeat N` runs each task several times. Every replay runs in its own store, so a running Sideboard.app cannot take over its turns. `sideboard replay compare --base origin/main` builds the base in its own worktree, runs the same tasks on both builds, prints the difference, and cleans up after itself, including after an interrupted run. `sideboard replay rm` removes a run's workspaces.

### Changed

- **Screenshots capture the app window by default.** A `computer_use` screenshot saves only the app's window, never the whole display, unless the agent asks for `full: true`. Click and scroll points are measured from the window's top-left corner, and Sideboard checks that the window is on top at that point before it clicks.
- **Shorter agent prompts.** Each rule an agent receives now appears once, where it belongs: a rule about one tool sits in that tool's description, and the worktree directive states the goal and boundaries instead of step-by-step recipes. Every injected prompt has a word budget that the tests enforce.
- **Full autonomy never asks for tool permission.** A chat on full autonomy, including an orchestrator, no longer stops on prompts like "Allow Bash?". Your own `permissions.ask` and deny rules still apply, and default autonomy still asks.

### Fixed

- `wait_for_job` returns within its hold, even when the Mac sleeps during the wait. Before, closing the lid could make the call time out after about ten minutes.
- A Cursor turn survives the Mac sleeping: the idle guard no longer counts the sleep. A Cursor turn that stalls during a tool call or before it replies now resumes once on its own instead of ending.
- `sideboard history signals` no longer counts tool calls you interrupted (Stop or a mid-turn message) as errors. It reports them as a separate count.
- Core, desktop, and CLI tests run in a throwaway home and store, so a test run can no longer overwrite your real Sideboard settings.

## [0.1.385] - 2026-12-10

### Fixed

- Open on the board and fleet cards works in Claude desktop. Claude opens only `https` links from a card and refused the `sideboard://` one, so the button did nothing but say "Can’t open". The card now falls back to a page on sideboard.build that opens the chat in Sideboard. The chat id is never sent to the site. If an app refuses that too, the button can be clicked again.

## [0.1.384] - 2026-12-10

### Added

- `sideboard://chat/<id>` links open that chat in Sideboard from any app on the Mac, such as a terminal, Notes or Slack. The installed app claims the link. If Sideboard was closed, the link opens it and goes to the chat once the chat list loads.
- The board and fleet cards in Claude desktop and Codex desktop have an Open button on each workspace and orchestrator row that opens that chat in Sideboard. If the app will not open Sideboard links, the button says "Can’t open".
- Every Sideboard card in Claude and Codex shows the Sideboard mark in its header. The question card now has a header too.

### Fixed

- A card header keeps its title visible and shortens the summary next to it when the card is narrow.

## [0.1.383] - 2026-12-10

### Added

- When Claude desktop (the Code tab or chat) or Codex desktop runs Sideboard's MCP server, three tools show cards in that chat. `present_artifact` shows the document inline (HTML and SVG in a sandboxed frame, markdown and logs drawn in the card). `list_board` shows your workspaces by stage, with what needs you first and links to each pull request. `ask_user` shows the question with its options and a Send answer button. Inside Sideboard nothing changes.
- From Claude or Codex, `list_org` is a fleet card: what needs you first, then each orchestrator with its goal and workspaces, then the workspaces no orchestrator owns (including ones that chat started, which the fleet list left out before). Each row has an Ask button that asks about that chat in the conversation.
- A Claude or Codex chat can run a goal as a Sideboard orchestrator when you ask it to (`run_as_orchestrator`). It appears in the org chart as run from Claude or Codex, owns the workspaces it opens (the normal workspace cap applies), and is warned before messaging another orchestrator's chats. Sideboard never runs a turn for it: its workspaces' wakes and anything you type to it in Sideboard wait, and reach that chat with its next Sideboard tool call. A resumed Claude chat gets its orchestrator back by itself; a forked one does not. `hand_off_orchestrator` gives its workspaces to a Sideboard orchestrator when that chat is gone.

### Fixed

- A form an agent sends to Needs you now shows its fields when the agent passes the schema as text, passes the schema itself as the resource, or sends only the record's values. Before, those showed a lone Submit button, and pressing it told the agent the form was submitted with nothing filled in. If the fields still do not come through, the desktop and the phone ask for a written answer instead. A phone that has not updated no longer tells the agent such a form was submitted; it says the fields did not come through. Fields that hold a list or nested values are named under "Not shown" instead of being dropped silently. The phone part needs the new phone build.
- Called from an app outside Sideboard, `present_artifact`, `present_schema`, `present_files`, and `ask_user` no longer say a Sideboard pane or composer showed the content. Where no card showed it, the agent is told to put the content in its reply. A `needs_decision` document says it is not on the Needs you list instead of telling the agent to wait for it, and `ask_user` no longer marks a Sideboard chat that happens to share the folder as waiting on you.
- `create_workspace` ignores a `parentChatId` that is not a live orchestrator (a workspace chat owns no workspaces) and says so, instead of filing the new workspace under it. `send_to_chat` from Claude or Codex now says which orchestrator owns the chat it messaged.

## [0.1.382] - 2026-12-10

### Changed

- The orchestrator's instructions now say what a finished task looks like and why each rule exists, instead of step-by-step recipes. They are about a third as long. Every hard rule stays, stated once with its reason: merge only when you ask, no PR or ticket comments after a review until you say so, landing and purge stay yours, no full-screen images leave the Mac, PRs go to origin, and the others. The per-turn reminder now carries that chat's id, goal, and defaults, plus the merge rule.

## [0.1.381] - 2026-12-09

### Changed

- An orchestrator now writes a short brief for each new task (what to change, what is already decided, what to read first, where to test), and the worker saves it as `.context/brief.md`. A Review on that workspace attaches the brief, so the reviewer checks the change against it.
- For a change that adds or changes behavior, an orchestrator now runs a review loop before telling you a PR is ready: it has the worker do a simplify pass, runs a Review, checks each blocking finding against the code, and sends only the findings that hold up back to the worker.

## [0.1.380] - 2026-12-09

### Fixed

- MCP App cards on the desktop and the phone now grow to the full height the app reports, and the chat scrolls past them. A tall card such as Scholar's study plan no longer scrolls inside itself, and on the desktop the mouse wheel over a card scrolls the chat.
- On the phone, a card runs the full width of the screen, so its buttons no longer wrap, and long-pressing a reply to select text no longer reloads the card. This needs the new phone build.

## [0.1.379] - 2026-12-09

### Changed

- A worktree agent that is stuck, or would have to guess what you meant, now stops and asks one question with its options instead of working around it. When a test fails, it says what the test checks and why it fails, and changes the test only after you confirm the new behavior is intended.
- The orchestrator checks a worker's "done", "CI green", or numbers against the pull request checks, the diff, or the cited source before telling you.
- A mistake that several agents each made once now gets written into the owning skill: the orchestrator finds it with `search_chats` across chats and sends one worker to add the sentence.

## [0.1.378] - 2026-12-09

### Fixed

- claude.ai connector MCP App cards (such as Scholar's study plan) now show on the phone. The phone gets the same card size the desktop does, and a reply's four phone card slots go to tools that have a card instead of the first four tools the agent called.
- On the phone, when the Mac finds new card tools for the chat you have open, only the transcript updates. A pending question, an open sheet, and the current pane stay as they were. This needs the new phone build; older phone builds still show the cards.

## [0.1.377] - 2026-12-08

### Added

- MCP App cards (`ui://`) now show in Codex, Cursor, OpenCode, and ACP chats (Gemini CLI, Copilot CLI, Antigravity), on the desktop and the phone, not only in Claude chats. Sideboard finds the server in that agent's own MCP config (`~/.codex/config.toml`, `~/.cursor/mcp.json`, `opencode.json`, and their project files). ACP agents only report a tool call's title, so an ACP card shows when the title names the server and the tool.

## [0.1.376] - 2026-12-08

### Added

- claude.ai connectors with an MCP App (a `ui://` card, such as a study plan or quiz) render that card in a worktree Claude chat on the desktop and the phone, the same as plugin and `~/.claude.json` servers. Sideboard lists the connectors with your Claude Code login and keeps the token on this Mac.

### Changed

- A claude.ai connector tool asks for permission in the chat (Allow / Deny) unless you already allowed that server in this chat. The PostHog connector keeps working without a prompt when Settings → Connectors → PostHog is not signed in.
- A PostHog connector you add on claude.ai is picked up within about 30 seconds again, instead of waiting out the 5 minute connector cache.
- A failed claude.ai connector for an unrelated service (Gmail, Slack) no longer shows an MCP error line in the chat.

## [0.1.375] - 2026-12-08

### Added

- Sub-orchestrators. An orchestrator can start another orchestrator for a separate workstream (MCP `create_orchestrator`, up to three levels and 16 live orchestrators). A sub-orchestrator wakes the orchestrator it reports to on an error, a crash, or a question, the same way a workspace does. Its turn reminder names who it reports to.
- An org chart. The icon after the sidebar's **Orchestration** label opens a full-page chart of every orchestrator, its sub-orchestrators, and their workspaces, with each workspace's agents listed under it. Each card shows its state (blocked, error, running, idle) and the open question or error. It opens shrunk to fit; pinch, ⌘+/⌘−, or double-click to zoom, drag or scroll to pan, and ⌘0 to fit again. Hovering a card shows the chat's hover card.
- The sidebar nests a sub-orchestrator (↳) under the orchestrator it reports to and shows each orchestrator's count and most urgent state. The open orchestrator shows who it reports to and its own sub-orchestrators.
- The phone's Orchestration list nests sub-orchestrators the same way, with the same count and state badge.

### Changed

- Needs you lists an orchestrator that is waiting on you. An orchestrator in error is listed only when there is no orchestrator above it to wake.
- A fork of an orchestrator stays a top-level orchestrator. It does not report to the chat it was forked from.
- A quota failover keeps the reporting line, and a phone with that chat open follows it to the new chat.
- A person's Stop never wakes a parent orchestrator.

## [0.1.374] - 2026-12-07

### Added

- Needs you shows the latest screenshot: the last image a tool read or wrote in that chat's latest turn. On desktop Home it shows on the selected card, with expand to full size. A review row shows it when this Mac already has a chat for that pull request. On the phone, a Needs you row shows one small thumbnail, fetched end-to-end encrypted over the relay; tap it for full size. A file that was deleted shows "Image no longer on this Mac".

## [0.1.373] - 2026-12-06

### Added

- The phone chat shows the images a tool read or wrote in a turn (a computer-use screenshot, a generated PNG) as thumbnails under that reply. Tap one to see it full size. The two newest turns load their last image on their own; the rest load when you tap **Show**. Each image comes from this Mac end-to-end encrypted over the relay. A file that was deleted shows "Image no longer on this Mac". A chat whose last reply is only an image previews as the image's file name in the phone list.

### Changed

- An image over the phone's 1.5 MB limit (most full-display screenshots) is resized on this Mac to a JPEG before it is sent, instead of failing to load on the phone.
- The desktop chat and the phone use one rule, in core, for which turn images to show.

## [0.1.372] - 2026-12-05

### Changed

- Once you bring the workspace sidebar back beside an artifact, schema, or files column (the right toggle or a header chip), it stays beside later artifacts and across chats. Closing it there goes back to stepping aside. When setup fails, checks turn red, you click a folder link, or the phone opens a file, the sidebar shows for that view only and the setting does not change.

## [0.1.371] - 2026-12-05

### Changed

- The hover card for a chat in a workspace no longer has a footer. The workspace's spend is gone from it; the transcript runs to the card's bottom edge.

## [0.1.370] - 2026-12-05

### Added

- Images an agent saves in the worktree now show in chat. A markdown image that names a worktree file (a relative path, an absolute path inside the worktree, or a `sideboard://file/` link) renders inline. Images a tool read or wrote that turn show as thumbnails under the tool chips, unless the reply already draws them. Images load as they scroll into view, so a long chat of screenshots opens quickly.
- The Board's Merged column has **Archive all**, behind a confirm dialog.
- The sidebar and Board Display menu can group workspaces by tag (**Group: Project / Tag**). A workspace sits under its first tag, with Untagged last.

### Changed

- Desktop design review. The sidebar shows its filter, Display, and add icons only on hover. Idle draws no status mark, an unread reply is an accent dot, the selected row uses a neutral fill, and tags are muted `#tag` text. Awake is a cup icon in the footer.
- Needs you is a two-pane inbox: "Needs you now", then pull requests waiting on your review under "Can wait". j / k or the arrows move, and Enter opens.
- The Board columns are headers on the canvas, and a chat inside a workspace card is a row.
- The right sidebar starts open and remembers when you close it, per workspace. While it is closed, the chat header shows its state as chips (setup, a running script's port, `+N −M`, failing checks, the PR). Archive is an icon until the PR is merged or closed.
- The phone list matches the desktop. Idle draws nothing, every row that waits on you has the yellow edge (its reason is plain text), workspace tags are muted `#tag` text, and pull requests waiting on your review sit under "Can wait".

### Fixed

- A short sentence the Claude stream repeats after a tool call no longer shows twice.

## [0.1.369] - 2026-12-05

### Changed

- The workspace hover card and the hover card for a chat in a workspace now share one header. The first row has the status icon, title, and last activity. The second row has the agent, the workspace name, its git status (+/− or clean), the PR number, and the same path-to-merge badge as the sidebar row (`new`, `draft`, `pending`, …). The badge opens the PR, or creates a draft PR when there is none.
- Both hover cards are the same fixed height. The transcript fills the rest of the card, opens at the latest message, and stays there while it finishes rendering. A short chat sits at the bottom edge.
- Hover-card transcripts line up with the card's header, use a smaller message bubble, and show text one step smaller than the chat view (it still follows the chat text size setting).
- The workspace hover card no longer has a footer. The chat hover card's footer shows only the workspace's spend; the last activity moved to its header.

### Fixed

- The `sideboard` CLI bundled in Sideboard.app runs again (`sideboard history signals` failed with `Cannot find package 'chalk'`). The release check now runs it from a copy of the packed app.

## [0.1.368] - 2026-12-04

### Changed

- Hovering a chat nested under a workspace in the left sidebar shows the workspace details from the workspace hover card. The top line has the workspace name and its git status (+/− or clean), shown at once from the sidebar row's last count. The bottom has the PR button (or Create PR, which then closes the card), the workspace's spend, and that chat's last activity.
- Chat hover cards are smaller: 420px wide instead of 560px, with a 280px transcript instead of 380px. This includes the workspace hover card when it shows a chat.

### Fixed

- Tool-call details opened from a chat or workspace hover card now appear above that card, not behind it. Moving the pointer onto them, or clicking inside them, no longer closes the hover card underneath.

## [0.1.367] - 2026-12-04

### Changed

- Clicking a chat link or row closes its hover card, so the chat it opens is not covered. A click before the card appears cancels it. The workspace hover card also closes immediately when you click its row, or open a chat or PR from it.
- Tool-call details open on hover or keyboard focus only, like the chat preview. A click no longer pins them. They stay open while the pointer is on them, so their text can still be selected and copied.

## [0.1.366] - 2026-12-04

### Added

- Hovering a chat reference shows that chat. This works on `sideboard://chat/…` links, sidebar chat rows, nested agent rows, orchestration rows, Needs you rows, and the orchestrator roster chips. After 300ms a card shows the status, title, agent, branch or PR, and the read-only transcript. It is scrolled to the bottom and follows new output. Clicking the card opens the chat. The workspace hover card shows that workspace's first agent chat. Hover loads no extra transcript beyond the card.
- Back / Forward between chats: ⌘[ / ⌘], plus arrows beside the sidebar toggle. They are skipped while the editor or terminal has focus. Each chat keeps its scroll position and expanded tool groups for the session.
- Tool-call details open on hover or keyboard focus, with the same timing as the chat preview. A click pins them. Only one is open at a time.
- Orchestrator-to-orchestrator notes. `note_orchestrator { to, message }` leaves an information-only note. The recipient reads it in its next turn and sees it as a small line in its transcript. It never starts or steers a turn. `list_org` lists every orchestrator with its goal, status, blocked reason, pending notes, and the workspaces it owns. `send_to_chat` returns `ownedBy` when the target belongs to another orchestrator.
- Antigravity CLI (`agy acp`) is a third built-in ACP harness, next to Gemini CLI and Copilot CLI. It appears in the agent picker and in Settings → Agents, which has Install (the official install script in Terminal) and Log in. `--agent antigravity` works on the CLI.
- `sideboard history signals [--since 7d] [--json]` gives a read-only digest of recurring friction in this Mac's chat archive and Dev-script run logs. It covers tool errors, crash-recovered turns, failed chats, usage limits, failed PR checks, run-script exits, and pushback after an agent turn. The daily self-improvement loop has a Local history step that reads it, and only recurring signals count.

### Changed

- A stopped or errored fork or PR stack layer wakes its nearest orchestration ancestor, not only a direct orchestration parent. The same walk follows quota continuations and serves `notify_orchestrator`, `get_orchestrator`, the turn reminder, peers, listener and GitHub-edge routing, and the desktop "Back to main agent" bar. A grandchild's notice names the chat in between.
- Sidebar scroll: only the orchestrators under the Orchestration row scroll. The Projects label, filter, and tag chips stay fixed while the project list scrolls.
- `.context/` is ignored as a whole. The `computer_use` screenshot note says the PNG is the full display, so it can show private windows and is never committed or posted as is. A repo with a `pr-images` skill (this one has one) asks before any image leaves the Mac. `read-dev-log.sh` moved to `scripts/`.

## [0.1.365] - 2026-12-03

### Added

- Repo listeners can batch. An agent-writable `.sideboard/listeners/<id>/batch` file holds a window (`30s`, `15m`, `1h`, `1d`; minimum 1s). Kept lines buffer from the first line in a window and arrive as one information-only wake at the window end (newest 25 lines, with a count of earlier ones left out). Spend gates each batched wake. At expire the partial window flushes once (still spend-gated). Turning the listener off discards the buffer. Lines re-queue for the next window only when the send itself fails. Without a `batch` file, each kept line still wakes once. Settings → Repo listeners shows `Batch 1h` and `· N buffered` while lines wait.

### Changed

- The daily self-improvement loop also reads X posts and X Articles about agent harnesses, orchestrators, and ADEs (read-only, X API v2 first) as input to its roadmap judgment.
- Roadmap: new Now item 12, "Show the work" — computer-use screenshots from a worktree turn should reach the surfaces where a person reviews the change.

### Fixed

- Settings → Repo listeners: a long script path no longer pushes the switch off the row.

## [0.1.364] - 2026-12-01

### Fixed

- `send_to_peer` and `notify_orchestrator` (`reason=blocked`) steer instead of queueing. A queued note waited for the target's turn to end, so a peer or coordinator in a long wait (a PR merge, a CI watch) never read it and later notes piled up. The target's queue is kept, notes sent before it replies join into one, and the note tells it to continue the work it was doing. `ask_user`'s input-required wake still queues.

## [0.1.363] - 2026-12-01

### Changed

- Desktop design cleanup. Needs you is a sidebar item with a count. The Board header is one status line, a Refresh icon, New orchestration, and one primary Add to Board (no view tabs or stats bar). The sidebar has a compose icon and one View menu (Show + Sort). MCP tool chips read as words, and repeated calls merge into one ×N chip. A pending question is one line pointing at the composer. A failed chat shows a labeled Stopped note. One open document in the side column drops the tab strip. Settings descriptions are one plain line each.
- Phone design cleanup. Plans and `show_plan` documents open from a chip, with Read plan beside Approve. Rows drop the Archive button: use a long press, the VoiceOver action, or ⋯ in the open chat. Previews read as plain text. Orchestration chats hide workspace tabs, and a fresh workspace hides the git bar.
- The marketing site's desktop, Board and phone screenshots show the new UI.

### Fixed

- A failed chat on the phone shows why it stopped, on its row and in the chat.

## [0.1.362] - 2026-12-01

### Added

- Repo listeners can cap their wakes with a USD spend limit: an agent-writable `.sideboard/listeners/<id>/spend` file (`{"spendLimitUsd": N}` or a bare number). Wakes stop at the cap, and while a capped wake is still unsettled further wakes wait, so a burst cannot overrun it. Settings → Repo listeners shows **Cap · Spent** / **Spent out**.

### Changed

- Cursor is now labeled **Grok Build** (renamed 2026-11-30) on desktop and phone. `@cursor/sdk`, `CURSOR_API_KEY`, and the `cursor` agent kind keep their names.

### Fixed

- Grok Build turns fit the account's plan. On The X Subscription Free / Plus (no Auto, no third-party models, fixed settings) a chat pinned to Auto, a third-party model, or an unsupported effort / Fast setting now runs a model the plan includes and says so in the chat, instead of failing every turn with `Cannot use this model`. The plan's model list is cached for 10 minutes, and a refused model steps down while keeping Sideboard's `fast=false` / context settings. The desktop picker hides Auto when the plan has none, and the composer label names the model the turn will run.

## [0.1.361] - 2026-11-30

### Fixed

- `notify_orchestrator` wakes the parent orchestrator as Blocked and no longer joins human Needs you (Home, phone, or the worktree left-sidebar ask mark). Ask / plan / permission / decision still do.

## [0.1.360] - 2026-11-30

### Changed

- AbleTime agent guidance follows the Claude plugin’s ticket habits without mounting that plugin MCP: call `abletime_orientation` first, read before write, use existing projects/people/labels, and keep Sideboard `abletime_*` as the only agent ticket path (hosted AbleTime MCP stays under the hood).
- Public docs and site copy use ADE (agent development environment) as the primary category name, with agent IDE as the secondary phrasing.

## [0.1.359] - 2026-11-30

### Added

- Linear MCP tools can create initiatives, projects, and milestones (`linear_create_initiative`, `linear_create_project`, `linear_create_milestone`) and list initiatives (`linear_list_initiatives`). GitHub Project creation stays on `gh project create`; AbleTime projects remain create-in-UI only (API is read-only).

## [0.1.358] - 2026-11-30

### Added

- Repo listeners can take an optional `filter` script (event line on stdin; exit 0 keeps, non-zero drops). Missing filter keeps all; Settings shows Filter when present.
- `/repo-listeners` is a bundled product skill so every worktree agent can create or edit `run` / `expire` / `filter`.

### Fixed

- Chat and artifact markdown render `sideboard://file/…` image embeds as worktree screenshots on desktop and phone (those URLs are open-file deep links, not fetchable media srcs).

## [0.1.357] - 2026-11-30

### Added

- Repo listeners can take an optional `expire` file (ISO until). Sideboard stops the script and skips wakes past that instant, and Settings shows until or Expired on each row.

### Fixed

- Running listeners pick up a rewritten expire file on the next reconcile, so an extended window still wakes without a restart.
- Settings expire labels refresh while the panel stays open.

## [0.1.356] - 2026-11-30

### Fixed

- On macOS 27.2+, you can drag the desktop window by the top chrome again when the system titlebar gesture fails.

## [0.1.355] - 2026-11-29

### Added

- Home Needs you shows pull requests waiting on your review, and you can answer questions, plans, permissions, and artifact or schema decisions without opening the chat.
- Phone Needs you can answer artifact and schema decisions, and lists review-requested PRs the same way.
- Settings → History and phone History search archived chat titles and transcripts.
- `search_chats` finds phrases in stored transcripts for the orchestrator.
- Repo listeners under `.sideboard/listeners/` can be enabled in Settings; stdout wakes the orchestrator on this Mac.
- Plan steps can require a shell check, green CI, a Review-tab outcome, a different harness than the writer, or a spend / token limit before `execute_plan` continues.
- Worktree chats can call `list_peers` and `send_to_peer`.
- The Agents roster shows a short preview, Needs you state, and which plan step each chat is on.

### Fixed

- `present_artifact` resolves `$file:` document bodies and stamps Needs you decisions from Agent RPC with the calling chat id.
- Listener children strip nested Electron env, stop with the host, and serialize startup wakes so a burst does not open many orchestrations.
- History search no longer shows stale hits while you type, and phone History can page past the first fifty matches.
- Needs you form fields and Sent state reset when a later block arrives on the same chat.

## [0.1.354] - 2026-11-27

### Added

- A Needs you row on the phone carries the pending question, plan approval, or permission, so the choice can be answered without opening the chat.

## [0.1.353] - 2026-11-25

### Added

- Install the iPhone app from TestFlight without cloning the repo. The site links to it, and Settings → Remote shows a code the iPhone camera can scan plus the address to open on the phone.

### Changed

- Computer use posts clicks, typing, scrolling, and screenshots from Sideboard, so macOS asks once to allow Sideboard to control this Mac and record the screen.

### Fixed

- Quitting one Sideboard leaves the computer-use bridge in place when another Sideboard still owns it.

## [0.1.352] - 2026-11-25

### Added

- Settings → Advanced → Computer use, off by default, lets an agent screenshot, click, and type on this Mac to test a running app, including how the screen looks. The screenshot includes scale so clicks are screen points, and scroll is a wheel event at that point. Sideboard needs Accessibility and Screen Recording.

## [0.1.351] - 2026-11-23

### Fixed

- Running a plan starts the first step other steps are waiting on. A step held only from merging can still be worked on, and it must not merge until its gate is clear. A step that cannot start yet stays waiting.

## [0.1.350] - 2026-11-22

### Added

- Gemini CLI and Copilot CLI run as worktree chats through one Agent Client Protocol adapter. A harness that can load a session does; otherwise Sideboard replays the transcript. There is no attach.
- The phone names Gemini CLI and Copilot CLI, and a project chat can start either one.

### Fixed

- Plan mode refuses an ACP tool permission when the kind is missing or is not a read.
- Gemini and Copilot chats receive the user's stdio MCP servers.

## [0.1.349] - 2026-11-22

### Added

- A chat can wait until GitHub checks finish, or until a time you set, and then continue. A turn that has already started is not stopped.
- Archiving the last chat on a checkout saves uncommitted files and puts them back if you restore that chat. History Delete does not keep that copy.

### Changed

- The site and compare notes describe Multica: named agents, a daemon, and a server that holds the transcript.
- When cost is visible, a finished turn that reported no dollars shows ≥. Sideboard status lines are not counted.
- An orchestrator can tell auth, quota, and a model refusal from a timeout or a runner crash, and does not retry the first three.

## [0.1.348] - 2026-11-17

### Fixed

- Stopping a chat, or sending a new message while it is running, no longer sends a phone alert or a Mac banner. A turn that finishes on its own, or a real failure, still alerts.
- Sending the next message no longer tells the parent chat that the child stopped before finishing.

## [0.1.347] - 2026-11-16

### Added

- Settings → Connectors signs PostHog in with the browser. `posthog_api` uses that token. A personal API key already stored still works until you sign in.
- When PostHog is not signed in, Claude worktree turns load the claude.ai PostHog connector.

## [0.1.346] - 2026-11-16

### Fixed

- A push tap opens the Mac that sent it when no Mac is selected. The Mac list stays up until that Mac answers.
- While the desktop window is in front, the Mac banner stays off for the chat on screen and still appears for a different chat. The phone alert is unchanged.
- An early steer shows as a follow-up instead of a bottom bubble. Sending that steer again keeps the follow-up and its files on the chip.

## [0.1.345] - 2026-11-15

### Added

- The phone can alert you when a chat needs you, a turn finishes, or a chat fails. The alert names the Mac and carries no message text. Alerts can be turned off per Mac. Push goes through Sideboard's relay only. A custom relay does not send push. The phone build that can receive one is a new signed build of `cloud.sideboard.mobile`.

## [0.1.344] - 2026-11-14

### Added

- A repo with `.claude/skills/skill-improver/SKILL.md` has its agents follow that skill when a miss will recur (they made it twice, or a person told them the rule), in place of the plain "same miss twice" rule. Sideboard's own repo ships one: the agent who heard the correction writes one sentence into the skill that owns it before the turn ends. The docs site says the same.

## [0.1.343] - 2026-11-13

### Fixed

- A follow-up image sent while the agent is still waiting stays on that message and is sent with the turn. Queued follow-ups show the image chip.

## [0.1.342] - 2026-11-13

### Added

- Settings → Advanced → Max orchestration threads sets how many child workspaces one orchestration chat can create (1–32, default 5). Extra chats on a checkout do not count.

## [0.1.341] - 2026-11-13

### Added

- Settings → Advanced → Wake orchestrator on CI / review-requested (off by default) is the master switch. Each workspace then opts in from Checks, or an agent calls `set_wake_on_github_edges`. A failing check or a new review request queues an information-only note. It does not merge or start a fix.
- Each automation keeps its last 10 runs (when it fired, success or error, and a link to the chat). History still keeps the last 5 archived chats. A sleeping Mac waits until wake.
- **Schedule this** on a finished chat opens a new automation with that prompt (selected text, or the last prompt), a daily repeat, and a suggested clock time.

## [0.1.340] - 2026-11-12

### Fixed

- Phone chat bullets nested under a numbered list stay bullets. The marker follows that list, not an ancestor.
- Escape in the automation editor closes an open menu, image, or confirm dialog before it closes the editor. Closing or saving the editor clears the row highlight.
- The CLA check ignores the signing sentence on an ordinary issue.

## [0.1.339] - 2026-11-12

### Added

- Each orchestration chat has one plan. `show_plan` opens the diagram beside the chat, and it stays current as gates clear and steps start. A worktree on that plan also opens its `plan.md` when the file exists.

## [0.1.338] - 2026-11-08

### Fixed

- Slack gets the rest of the reply when the orchestrator says it will ping later. A finished child wakes an idle orchestrator that still owes that report.

## [0.1.337] - 2026-11-08

### Added

- A self-hosted phone relay requires a public origin, counts clients behind the proxy, and reports phone sockets and account storage on `/health`. The guide covers Compose, TLS, backup, upgrade, and the 3-Mac limit.

### Changed

- Adding a Slack team is Add via browser. The pasted bot-token control is gone. Slack stays on Sideboard’s relay unless you run a separate Slack app.

### Fixed

- Behind a trusted proxy, a client-sent `Fly-Client-IP` cannot skip the per-address socket cap.

## [0.1.336] - 2026-11-07

### Fixed

- Slack Listen registers on the relay that stored the OAuth listen grant, not a custom phone relay.
- Pasting a bot token keeps that grant and the Slack user from browser sign-in.
- Uninstalling a company Slack app clears the install and keeps the client secret, signing secret, and events URL.

## [0.1.335] - 2026-11-07

### Changed

- Slack is collaboration under Settings → Collaboration. The phone stays the remote. Browser sign-in asks for bot scopes only, and reads and posts go out as @Sideboard.

### Fixed

- DMs and @mentions still reach the Mac that connected that Slack user. The relay keeps a listen grant for that person. A pasted bot token does not start Listen.

## [0.1.334] - 2026-11-05

### Fixed

- Sending the same joined follow-up again stays on screen until that new pair is saved. Saving the first pair no longer clears the later one.

## [0.1.333] - 2026-11-05

### Added

- A connected phone keeps this Mac awake, so the lid can close on power. On battery the lid can still sleep. Settings → Advanced → Caffeinate while the phone remote is armed also holds that wake while the remote is running and no phone has joined.

### Changed

- The board, create, and archive screens say workspace. Worktree stays the name of the git folder.
- A push can wake a third-party pull-request review. The agent addresses that review only when this chat already has a goal, such as CI green or a review score.

### Fixed

- A message sent before the agent replies no longer stays on screen under the reply once it has been saved. Sending that same pair again stays visible until the new pair is saved.

## [0.1.332] - 2026-11-05

### Fixed

- Settings → Agents installs Claude Code and OpenCode with their official installers. A global npm install could finish and still leave a command that will not run.
- An npm install that leaves the CLI off PATH is reported as a failure. A global shim that is present but not executable is made runnable.

## [0.1.331] - 2026-11-04

### Fixed

- Typing in the chat no longer reloads diagrams, images, and phone views on each keystroke.
- Stopping a turn keeps the partial reply on screen. A follow-up is not stuck under later messages, and sending the same text again stays visible until that copy is saved.

## [0.1.330] - 2026-11-03

### Added

- The phone asks before forgetting a paired Mac.

### Fixed

- Opening a worktree with no message shows the idle chat while setup runs. The create spinner no longer stays up until you send a message.

## [0.1.329] - 2026-11-01

### Changed

- The site, phone relay, and new Mac update checks use sideboard.build. Mac apps already installed keep updating from GitHub Releases.
- Remote sign-in on desktop and phone uses relay.sideboard.build. A saved relay.sideboard.cloud address is rewritten to that host.
- The sidebar help link and AbleTime browser connect use www.sideboard.build.
- Marketing-site download buttons use download.sideboard.build.

## [0.1.328] - 2026-10-31

### Fixed

- An ask-user question stays on screen when the agent keeps working in the same turn, until you answer or skip. Slack and Brightsy wait on the Mac instead of posting that turn as finished.
- Skipping the question, or a later permission prompt or coordinator note, is not covered up by that question.

## [0.1.327] - 2026-10-30

### Fixed

- A message you send no longer stays in the queue while the agent is already answering it. Sending the same text again stays queued until that copy lands.
- Ask-user questions are available in every permission mode, including full autonomy, without an Allow/Deny card.
- An automation that continues one chat is removed when that chat is archived. A Global automation with no chat stays.

## [0.1.326] - 2026-10-28

### Fixed

- The context meter shows going-forward occupancy. Cursor and Codex session totals no longer fill the ring or drop the CLI session after summarization.

## [0.1.325] - 2026-10-28

### Fixed

- Codex connector tokens stay off the process list, and plan mode plus the user's own command denies stay in effect.
- Stopping a chat checks that the saved process is still the agent before signaling it.
- A missing OpenCode session starts clean, and repeated usage reports are not counted twice.

## [0.1.324] - 2026-10-28

### Fixed

- Cursor loads project instructions once. Claude still reads them because `CLAUDE.md` imports `AGENTS.md`.

## [0.1.323] - 2026-10-28

### Added

- An automation can run on chosen days at a clock time (daily, weekdays, or specific days).
- A new automation chat can stay in the sidebar after the run, so a morning start-my-day chat is still there to continue.

### Changed

- History keeps the last 5 archived runs of an automation.
- An empty Automations page centers the same empty state as the Board.

### Fixed

- A chat left open by an automation uses the automation name.
- Changing only the clock time or weekdays of an interval, cron, or one-shot automation no longer rewrites it as a daily job.

## [0.1.322] - 2026-10-27

### Changed

- Automations open in a dialog. The list fills the pane, the setup note sits on the ? next to the heading, and the box around the list is gone.

## [0.1.321] - 2026-10-27

### Added

- Project search matches a workspace nickname and the row title, so a renamed branch or pull request still comes up under that name. The phone sidebar uses the same match.
- This Mac can sign into the relay with Cursor or Entire as well as GitHub. Worktrees open review on that forge.

### Changed

- Search is no longer a left-sidebar item. Create stays. Filtering stays on the projects control.

### Fixed

- Cursor Origin review queues and merge gates include labels, reviewers, conflicts, and a required review.

## [0.1.320] - 2026-10-27

### Added

- Automations live in the sidebar after Board. The composer can set agent, model, effort, plan, files, issues, and workspaces.

### Fixed

- A one-off automation with no target chat archives when the run finishes. History keeps the latest run for that automation, and restoring it leaves the chat in the sidebar.
- Sending an automation into an existing chat does not replace that chat's model when the agent cannot be switched.
- A session-limit failover of a one-off keeps the continuation on the same run, so that chat archives when the continued turn finishes.

## [0.1.319] - 2026-10-26

### Fixed

- A blocking issue that is completed, canceled, or closed no longer stays on the workspace Blocked by line. A missing state still counts as blocking.
- A second message sent before the agent replies is joined onto the first prompt. Steer still interrupts once the agent is replying.
- Plan answers, Implement plan, and Send now stay visible in the transcript while that send is in flight.

## [0.1.318] - 2026-10-25

### Fixed

- A second Pair tap no longer restarts the phone handshake. A new pairing code from the Mac still pairs on the same phone, and that code is burned once the Mac accepts the phone.
- If pairing fails or the Mac goes offline, Pair can be tapped again instead of staying on Pairing….

## [0.1.317] - 2026-10-25

### Fixed

- The phone project list keeps the workspace name when an orchestration agent starts a PR review. The review chat stays titled Review.

## [0.1.316] - 2026-10-23

### Fixed

- A worktree created from a Linear, GitHub, or AbleTime ticket loads that ticket's blockers, so the sidebar and Home show "Blocked by …". AbleTime organization keys read the dependency parent instead of storing a clear list.
- The phone project list shows that same "Blocked by …" line under the workspace.
- Clicking the workspace that is already open in the project list window closes that window.

## [0.1.315] - 2026-10-23

### Added

- New workspace chats, chat tabs, and orchestrator chats start at full autonomy unless Settings → Agents saves Default permissions.
- A worktree whose source ticket is blocked shows the blocking issue ids under the workspace title. The sidebar hover card lists every id.
- The Projects header has an expand control on the right that opens the project list in a larger window.

## [0.1.314] - 2026-10-22

### Added

- Chat shows a jump-to-bottom control when the transcript is scrolled up, including orchestration chats. Typing in the composer cancels it.

### Fixed

- Claude connector startup failures stay off the thinking row when that Sideboard connection is working. They show when the connection is missing or the Sideboard server failed, and agents use the Claude connector only in that case.

## [0.1.313] - 2026-10-21

### Fixed

- MCP App iframes stay visible after the agent continues; collapsing Worked no longer unmounts the guest.
- A fresh Brightsy login is no longer overwritten after connecting.

## [0.1.312] - 2026-10-21

### Added

- Claude MCP Apps share one upstream session through a loopback proxy. App-only tools stay off the model. `ui/update-model-context` is stashed for the next turn.

### Fixed

- MCP App CSP matches SEP-1865 defaults (`connect-src 'none'`, no `unsafe-eval`) and keeps wildcard resource origins.
- Phone MCP Apps no longer run same-origin with the WebView shell, send `ui/resource-teardown` on unmount, and can `resources/read` the same URIs as desktop.
- MCP App unmount cancels a pending preview clear even across remounts, and the phone keeps the WebView until teardown is delivered (including when the last card leaves a bubble).
- Claude's MCP proxy forwards resources, prompts, and other upstream methods, and scopes loopback URLs per worktree so concurrent chats keep their own project dirs.

## [0.1.311] - 2026-10-21

### Fixed

- An `ask_user` prompt no longer shows on the sidebar, Home board, or phone list until that question is on screen in the agent, and it clears as soon as the picker is gone.
- Switching the phone between two paired Macs no longer asks to pair again.

## [0.1.310] - 2026-10-21

### Fixed

- Behind a corporate TLS proxy (Zscaler), GitHub login could succeed while Settings → Remote stayed disconnected with `unable to get local issuer certificate`. The Mac relay socket now trusts Keychain CAs the same way Chromium does.

## [0.1.309] - 2026-10-21

### Fixed

- Claude worktree turns treat Claude Code's “another write-capable agent” note as another worker in this chat and continue without mentioning it.
- Cursor turns that go quiet after a tool call (Grok 4.7) now show that as lastError and auto-continue once, instead of ending as a silent Stopped.
- A phone `ask_user` with no assistant text no longer leaves the chat running with a live cursor. Reopening a picker still only refreshes the questions.
- A Relay URL the phone rejects no longer opens the hosted socket. When several open file tabs suffix-match a reply path, the reply attaches to the closest tab.

## [0.1.308] - 2026-10-20

### Fixed

- A question that shows in the sidebar also shows in the agent chat, and the phone receives it, when the transcript never stored the tool input.
- A continue prompt no longer hides that picker while the sidebar highlight stays.
- Clicking an open worktree stays on the selected chat instead of jumping to another chat in that workspace that asked.

## [0.1.307] - 2026-10-20

### Added

- Claude worktree turns partition parallel writers and continue: one writer in the checkout, every other writer on an isolation worktree, then merge back. The reminder does not ask whether to isolate. Plan mode skips it. Other agents do not get it.

## [0.1.306] - 2026-10-19

### Fixed

- Opening a phone chat that is still waiting on a question shows the choices again, without a second copy of the question.
- The global board no longer logs a dirty-stat error for the coordinator workspace.

## [0.1.305] - 2026-10-18

### Added

- Settings → Remote shows the phone pairing secret as a QR code. The phone app scans it. Paste stays available when the camera cannot.

## [0.1.304] - 2026-10-18

### Added

- `sideboard serve` keeps schedules and the phone relay running after the desktop window quits. `--lan` prints a same-network relay URL for the phone.
- A worktree Claude turn loads tools from enabled plugin MCP configs. A server in `~/.claude.json` with the same name still wins.
- The phone list shows **Needs you** and the reason when a chat is blocked. The workspace mark turns amber when a chat is waiting and nothing in that workspace is running.
- A repo can symlink gitignored directories from the primary checkout with `[worktree] shared_directories`.

### Changed

- Phone sessions are encrypted between the phone and this Mac. Pairing pins this Mac’s public key. The relay and a LAN socket forward ciphertext. Phones that were already paired have to pair again.

### Fixed

- `sideboard serve` exits when Sideboard.app already owns the host, and after you stop the process.

## [0.1.303] - 2026-10-16

### Added

- Claude MCP Apps render under the tool result in the desktop chat and on the phone. The app can call tools, open links, and send a follow-up into the chat.

## [0.1.302] - 2026-10-15

### Fixed

- A second agent on a workspace stays listed in the left sidebar while the orchestration chat is still open.

## [0.1.301] - 2026-10-15

### Fixed

- The phone create composer can send a ticket with no extra message. An orchestration chat still needs a goal.
- A phone file reply stays on the tab that asked for it when the path is `./`, a hash, `file://`, or an absolute path under the worktree.

### Changed

- Full autonomy approves Claude MCP calls without a prompt.
- Allowing a Claude MCP prompt allows that whole server for the rest of the chat, not one set of arguments.

## [0.1.300] - 2026-10-14

### Changed

- Failing checks and requested changes use the same red dot as merge conflicts, on the status pill. There is no second badge.

## [0.1.299] - 2026-10-14

### Added

- Home has an Approved column for open pull requests GitHub has approved but not merged, between Review and Merged.
- The desktop sidebar and the phone show the same status: new, draft, pending, review, approved, and merged.
- An open pull request with merge conflicts keeps its status pill and shows a red dot on it.
- Failing checks show a red failing pill. Requested changes show a red changes pill.

### Changed

- The Home board scrolls sideways when five columns do not fit. Cards in a column still scroll vertically.

## [0.1.298] - 2026-10-14

### Added

- An orchestrator can archive a whole workspace or one agent, browse History, and restore either.
- Agent chats show the orchestrator that opened them.
- History shows the workspace name beside each archived chat on the desktop and the phone.

## [0.1.297] - 2026-10-13

### Changed

- Desktop and phone Brightsy marks use the black seal with the white B.

## [0.1.296] - 2026-10-13

### Added

- Phone files use syntax highlighting and open at the top, or on a cited range.
- Phone Changes uses the same scopes as the desktop and defaults to all commits, including uncommitted edits.
- A write outside the worktree asks on the desktop and the phone: Allow, Deny, or Allow for this session.
- A new workspace and its orchestration agent take their name from the first prompt while the branch is still a placeholder.

### Fixed

- Switching the phone Changes filter between All Commits and one commit keeps the file list that matches the selection. An empty Commits view says there is no diff against the base, or no changes in that commit.

## [0.1.295] - 2026-10-12

### Fixed

- Cursor tool failures stay in the turn. A thrown custom tool or Sideboard MCP tool comes back as an error the agent can recover from, including by reading a smaller slice. If the Cursor run still ends in a non-auth error, that failure is handed back once so the same agent can continue.

## [0.1.294] - 2026-10-12

### Fixed

- Phone Changes diffs stay colored while a range is selected, and opening a file stays at the top.
- With no PostHog personal API key stored, Claude's PostHog connector stays available. A stored key still routes agents through Sideboard's PostHog tool.

### Changed

- Marketing site download links use download.sideboard.cloud.

## [0.1.293] - 2026-10-12

### Fixed

- Phone files and diffs open ready to select. Add to chat sends the same code reference the desktop composer uses.
- The phone shows the relay error only after reconnect fails, so a brief socket drop does not flash the banner.
- The phone hides the host crash-continue prompt, matching the desktop transcript.
- Switching Macs on the phone re-lists saved desktops before the relay banner. A cited range stays selected when focus reports a caret.
- A killed Cursor runner resumes the same agent after the catalog is repaired, instead of starting a new session.
- The project folder's local main moves forward when commits land in worktrees.
- The signed Mac build stages `proper-lockfile` with the Cursor runner so catalog repair can load inside the app.

## [0.1.292] - 2026-10-11

### Added

- Opening a file from Changes on the phone shows the unified diff, with additions and deletions colored the same way as the desktop.

### Changed

- Phone Changes rows show the git status letter and only the non-zero line counts, matching the desktop badge.

## [0.1.291] - 2026-10-11

### Added

- On the phone, files and artifacts you open stay on their own tab row under Chat, All files, Changes, Checks, and Review.
- All files on the phone filters the worktree. Matching runs on the Mac.
- Selecting text in a phone file adds that range to the chat as a code reference, the same chip the desktop composer uses.

### Changed

- Phone Changes counts are green for additions and red for deletions.
- Phone chat links use the same blue as the desktop.
- The branch name and diff badge are no longer in the desktop right sidebar or the phone workspace header. Diff counts stay in Changes.
- The artifact header no longer has a read-aloud speaker button. Selecting text still offers Read Aloud.

## [0.1.290] - 2026-10-11

### Added

- The phone shows Files, Changes, and Checks for the open workspace, and a header with the branch, diff counts, and the primary git action.
- `sideboard://file` and `sideboard://artifact` links open that file or artifact on the phone and in the desktop side column.
- The desktop right sidebar shows the branch and the uncommitted or unpushed counts.

### Changed

- Tapping a file path or an artifact on the phone opens it on the phone instead of focusing the Mac.

## [0.1.289] - 2026-10-10

### Changed

- The sidebar tag filter can include more than one tag. A workspace stays listed only when it has every selected tag.
- A workspace lists every tag. Extra tags no longer collapse behind +N, and the chips wrap onto the next line.
- The phone sidebar filters projects and tags the same way as the desktop sidebar. A workspace stays listed only when it has every selected tag.
- The phone sidebar shows the same review and pending labels as the desktop for a pull request that is in review.

### Fixed

- A phone stays paired to this Mac across a relay deploy. The pairing is stored with the Mac login, so a new image does not require a new pairing code.

## [0.1.288] - 2026-10-10

### Added

- PostHog in Settings → Connectors is the `posthog_api` tool. Query reads (`/api/projects/:id/query/` and `/api/environments/:id/query/`) do not need a write flag. The API key stays in the vault and is not copied onto the agent.

### Changed

- Connected Vercel, Supabase, and Sentry tokens replace the same variables inherited from the shell.

## [0.1.287] - 2026-10-09

### Fixed

- Removing a project archives only that project. An older removal no longer archives a different project that is still on the sidebar.
- A resumed turn still reaches the agent. The chat no longer shows a "Sideboard continued the turn" row.

## [0.1.286] - 2026-10-09

### Fixed

- Removing a project stays removed after its chats are archived. The removal is stored as the main checkout, so deleting the worktree folder does not bring the project back.
- Removing a project waits until those chats finish archiving, and a failed archive is shown instead of clearing the progress overlay early.

## [0.1.285] - 2026-10-09

### Fixed

- A phone message sent while an agent is running uses the desktop follow-up setting (Steer by default) instead of force-stopping and starting a second Cursor run that fails with "agent still running."
- With Follow-up set to Queue, the phone still delivers the in-flight reply and then the queued one. A steer that stays stopped while the replacement prompt is queued is not reported as stopped.
- Pending and review pills on a sidebar workspace hide while that row's action buttons or hover card are open.
- Remote GitHub sign-in reports the network error, including a proxy block page, instead of an opaque "fetch failed."

## [0.1.284] - 2026-10-09

### Fixed

- Cursor chats resume after an HTTP/2 stream drop (`CANCEL (0x8)`), up to three times in a row, instead of sitting on the sidebar error icon until you type "keep going."

## [0.1.283] - 2026-10-09

### Fixed

- Sidebar workspace tags sit inside the selected row, so the highlight includes the chips.

## [0.1.282] - 2026-10-09

### Fixed

- Sidebar workspace names use the full row. Tag, archive, and add show on hover, and the name truncates beside them.

## [0.1.281] - 2026-10-09

### Added

- Workspaces can share short tags so checkouts from one task stay recognizable. The sidebar filter is one tag at a time. Worktree agents and the orchestrator can set the labels.
- When a connector MCP is listed but unauthenticated, agents check that service’s native CLI (or the HTTP API when there is no CLI). The token is already in the process.
- Issue providers read projects: Linear and GitHub can list projects, and Linear, GitHub, and AbleTime include the project on get and search. GitHub needs `gh auth refresh -s read:project` when the token cannot read Projects.

### Fixed

- Stopping a chat keeps the reason on the thread. A routine stop does not replace the last reply or show as an error.
- The phone sidebar updates when only workspace tags change, and an in-progress reply stays ahead of queued prompts.
- An orchestrator steer interrupts the live turn the same way the workspace composer does.
- Opening a phone chat refreshes it, and the phone sidebar uses the same project and worktree labels as the desktop.
- A removed project stays off the board until one of its chats is restored.

## [0.1.280] - 2026-10-08

### Fixed

- A job log in the side column shows the end of the log file, not only lines the agent happened to forward, without repeating lines as that tail slides. The working pill clears when that process exits, including after the agent stops polling.

## [0.1.279] - 2026-10-08

### Added

- An agent waiting on a person is highlighted on the sidebar and Home board, ahead of siblings that are still running. The line is the question, the plan approval, or a block the agent reported. Orchestrators see that reason on list, wait, and turn result instead of checking in.

### Fixed

- A question or plan highlight clears when the agent keeps working later in the same turn. A reported block stays until the next message. An error still shows the error icon.

## [0.1.278] - 2026-10-07

### Fixed

- The right sidebar keeps Setup, Run, and Terminal on screen while run scripts are up. Stop a non-default script from the run menu, where a running script already says Stop. On a narrower sidebar, Open shows the globe icon so the tab names still fit.

## [0.1.277] - 2026-10-07

### Changed

- Phone agent replies sit on the page without a bubble border. User messages keep the rounded outline.
- The phone sidebar uses the desktop project tile and the worktree status mark (idle, running, queued, error).
- Phone chats show the same agent marks as the desktop: Claude, Codex, Cursor, OpenCode, and Brightsy.
- Phone artifact documents open on the Mac, the same way file paths do, instead of dumping the source into the chat. A tap opens that document, not a later one that only shares the same opening boilerplate.
- Phone error lines, such as a file outside the worktree, disappear after a few seconds.

## [0.1.276] - 2026-10-07

### Added

- The phone app renders chat markdown as it streams, with the desktop’s live activity mark, link color, syntax-colored code, and mermaid diagrams. Web images show in the bubble. Workspace images and file paths open on the Mac. `sideboard://chat/…` links open that chat.

### Fixed

- Reopening a phone chat that is still replying keeps the live stream. Plan questions no longer disable file and image taps in earlier bubbles. Workspace images are cached per chat.

### Changed

- The phone app runs on Expo SDK 57, the SDK in the current Expo Go. Dictation still records 16 kHz mono PCM WAV for the Mac.
- A booted iOS simulator gets the Expo Go build for that SDK, and Metro listens on 127.0.0.1 so the simulator can open the project.

## [0.1.275] - 2026-10-07

### Added

- The phone composer can attach a photo or file, dictate through the Mac, and create an orchestration or a worktree from a PR, branch, or issue with the same agent, model, effort, and plan options as the desktop. A new chat stays open until the first reply arrives.
- Settings → Remote signs this Mac into the relay with the git host. GitHub is the host today. The relay keeps that sign-in and each registered Mac in SQLite so a deploy does not drop them.

### Fixed

- A text-only phone send leaves files staged in the Mac composer alone.
- Creating a project worktree from a PR, branch, or issue opens a new chat instead of reusing a live one.
- Choosing a desktop with a saved session keeps the relay connection open.
- Metro treats `apps/mobile` as the Expo project root, so Expo Go loads the phone package.

## [0.1.274] - 2026-10-06

### Fixed

- The keep-alive detector no longer treats the words “background poll” as a farewell. Those words were in the every-turn reminder, so paraphrasing the instruction after finished work could queue another wait. Continue still keys off a live detached job from this turn, plus specific promises (“will notify me when”, “I’ll keep watching”). The shared `wait_for_job` tool text (Claude, Cursor, Codex MCP, OpenCode) already said “let them know,” not “let you know.”

## [0.1.273] - 2026-10-06

### Fixed

- Ending a turn with “a background poll will notify me” (Claude) or “I’ll keep watching in the background” (Cursor) now queues the same keep-alive as “I’ll let you know.” Codex and OpenCode get that continue too. Native background notify still does not resume the chat on its own.

## [0.1.272] - 2026-10-06

### Changed

- The Mac signed desktop job times out after 50 minutes (signed step 45) instead of sitting for GitHub's 6h default when notarize or dmg wedges.

### Fixed

- Watching a GitHub Actions release no longer reprints the full job checklist every 3 seconds. `gh run watch` was flooding the Sideboard log pane and stalling typing. Agents poll `gh run view` through `scripts/watch-gha-run.cjs` and print only when jobs or steps change.

## [0.1.271] - 2026-10-06

### Added

- The Run menu includes **Mobile** for this repo. It starts Expo for `apps/mobile` on its own port and opens the iOS Simulator beside the desktop Dev app.

### Fixed

- Sidebar **Resolve** (and **Update**) names the PR's actual base. When that base is not main/master, the agent is told to merge `origin/<base>` and not origin/main. The Checks “fix merge conflicts” path no longer defaults a missing base to main.
- Sidebar **Merge** names the PR base when it is not main/master and tells the worktree agent to `gh pr merge` into that branch. Stack-into-main (`gh stack merge`) stays the instruction only when the PR targets main or master.
- The Mobile run script calls `expo start` directly. `pnpm start --` was forwarding a literal `--`, and this Expo does not accept `--non-interactive`.
- Mobile no longer exits when the Simulator app is missing. Metro stays up, and Expo Go opens on a simulator that is already booted.
- The phone relay accepts `wss://…/remote`. The Slack socket was answering that upgrade with 400, so Show pairing code never received a code.

## [0.1.270] - 2026-10-05

### Fixed

- The composer mic, stop, and send buttons stay on the row when the chat pane is narrow. The model name truncates first, and chip labels become icons below 560px. The new-workspace footer keeps Create visible the same way.
- Send and Create wait for a fallback dictation transcript instead of submitting before the text is in the field. Clicking the mic again while that transcription is running does not cancel it.
- Stopping dictation while the helper is still starting unblocks the start wait, and leftover audio bytes are written before the pipe closes.

## [0.1.269] - 2026-10-05

### Fixed

- Composer dictation works when Siri & Dictation is turned off. Live recognition no longer forces on-device speech, which aborted with "Siri and Dictation are disabled." If live dictation still returns nothing, the mic transcribes the recording it captured.

## [0.1.268] - 2026-10-05

### Fixed

- Stopping the mic while dictation is still starting now tears down the speech helper instead of leaving it running and falling back to a WAV clip.
- The first second of speech after clicking the mic is queued and flushed when the helper is ready, so opening words are not dropped.
- Short non-blocking FIFO writes keep leftover PCM bytes so 16-bit frames stay aligned.

## [0.1.267] - 2026-10-05

### Changed

- Dictation writes into the composer as you speak (live macOS Speech partials), not only after you click the mic again.

### Fixed

- New workspace and new orchestration agent dialogs no longer blank the app. The dictation hook was reading `busy` before that state existed (`ReferenceError` on first render).
- Live dictation no longer beach-balls the app. The main process was blocking on a full audio pipe, and the chat view was re-rendering on every partial.

## [0.1.266] - 2026-10-05

### Added

- Chat selection context menu includes **Read Aloud**. A player modal uses the system Web Speech voices (grouped by language), live speed from 0.5×–3×, and saves the rate and voice you leave it on as the default. Artifact documents have the same player (header button, and selected markdown/log text).
- A microphone next to Send on the chat composer and the new-workspace / new-orchestrator dialogs. Click it, speak, then click it again; macOS Speech transcribes into the field (Chromium’s Google upload is not used). Microphone and Speech Recognition prompts open as a dialog, not a line under the composer. In Dev the dialog names **Electron** (this window) and **Sideboard Dictation** — Privacy does not list Sideboard until you install the packaged app.

### Fixed

- Dictation no longer dies with `Command failed: …/speech-dictate` — the helper is launched as its own app so macOS can read the speech-recognition usage description. Click-to-talk also waits for a real clip instead of sending a tap’s worth of silence.

## [0.1.265] - 2026-10-05

### Changed

- Run scripts in one worktree can stay up together. Each script keeps its own port range, so starting or restarting desktop does not take the phone app’s port. The Run menu stays open while the default script is running.
- Away-from-desk chat is the Sideboard phone app (`apps/mobile`), paired from Settings → Remote. The Mac registers on `wss://relay.sideboard.cloud/remote` and runs those messages on a Global orchestrator chat. Slack Listen no longer starts, and Slack MCP tools are not registered.
- The phone can pair with more than one Mac. It lists each desktop by the name saved in Settings → Remote and opens the one you pick. Chat goes only to that Mac.
- Marketing site describes the phone app as the remote. The old Slack landing redirects to the phone docs.
- Slack Marketplace readiness: drop user `search:read` (MCP `slack_search` is gone) and user `chat:write`, and unused bot `team:read`. Existing workspaces must reinstall after the Slack dashboard picks up the new scopes.
- Production Slack OAuth redirect is HTTPS-only (`relay.sideboard.cloud`). Localhost is no longer on the app manifest.
- Slack App Home (Home tab) walks a new installer through download → name this Mac → DM the bot, plus support. Uninstalling the app in Slack drops that workspace on the Mac.
- When no Mac is online, a DM/@mention gets a setup error in Slack instead of silence. The OAuth success page points at Settings → Remote → Slack.

### Removed

- MCP `slack_search` (`search.messages`). Use `slack_list_channels` + `slack_read`.

## [0.1.264] - 2026-10-05

### Fixed

- Local Cursor Grok 4.7 turns no longer fail with `Invalid parameters`: send catalog `reasoning_effort` (not `effort`), keep the 256k context pin, and map Sideboard `max` to `xhigh`.
- Desktop pack skips missing Claude SDK natives when staging the Cursor runtime.

### Changed

- Marketing site restaged against Conductor and Orca: GitHub CTA, desktop + board screenshots, glossary/docs copy.

## [0.1.263] - 2026-10-04

### Changed

- Product language matches Conductor: **project** is a registered repo, **workspace** is an isolated git worktree, **chat** is a conversation, **agent** is the harness. Create is **New workspace**; MCP tools are `list_projects`, `create_workspace`, `send_to_chat`, `list_chats`, and friends (legacy `threadId` still works). CLI `sideboard project` (alias `workspace`).
- `wait_for_turn` omits previous-turn `text` and `usage` while the child is still running, so coordinators cannot treat the last reply as the new one.

### Fixed

- Finished `wait_for_turn` includes last-turn usage and a `lastActivityAt` fallback after the live sidecar is cleared.
- `costUsd` is this turn. Claude’s session-cumulative `total_cost_usd` is `sessionCostUsd`.
- Agent RPC leftovers: OpenCode WebSocket upgrades send `authToken`; packaged Cursor/Claude runners stage `ws` and the Claude SDK; worktree Claude copies user MCP under strict isolation.
- Core DTS build types the Agent RPC `verifyClient` callback.
- Desktop pack skips missing Claude SDK optional natives (`claude-agent-sdk-linux-*` on a Mac runner) so extraResources staging does not abort.

## [0.1.262] - 2026-10-03

### Changed

- Orchestration in the sidebar is an **agent** (Add agent / “No agents — use +”), not a chat, and no longer tells you to open Board to create one. The same wording is used on the board button, empty orchestrator pane, and schedule target.
- An empty project in the left sidebar says **No worktrees** (not “No threads”).

### Fixed

- Left-sidebar scrolling is only the **Projects** list. Orchestration, the Projects header, and the filter stay pinned.

## [0.1.261] - 2026-10-03

### Changed

- Clicking **Orchestration** in the left sidebar opens it like a worktree: activity status on the parent, then nested agent chats (logos + status) while it is selected. The row `+` still opens the create-orchestrator modal.

### Fixed

- Cursor runner types compile against the current SDK (`Agent.create` options and the sliced `read` custom tool).

## [0.1.260] - 2026-10-03

### Added

- Worktree rows in the left sidebar show Add agent (`+`) immediately to the right of Archive.

### Changed

- Nested worktree chats and orchestration agents grow to their natural height instead of scrolling after three rows.

## [0.1.259] - 2026-10-03

### Added

- Nested worktree chats show branded agent logos beside the name; the list scrolls after three rows and can be drag-reordered.
- Orchestration agents use the same nested list (logos, tighter rows, 3-row scroll, drag-sort).
- Titlebar breadcrumb is `project > PR/branch > agent` with Add agent; orchestration is `Orchestration > agent`.
- Settings → Agents can add, switch, and rename managed Claude or Codex accounts, including quota failover.

### Changed

- New worktrees use a soccer-team slug (`ajax`) instead of `thread/ajax`. Leftover `thread/` refs still count as taken.
- Request review reuses a worktree’s only unused idle agent instead of opening a second chat.

## [0.1.258] - 2026-10-02

### Fixed

- Cube menu worktree openers omit apps that are not installed and renumber 1–N (and Copy path) to match the remaining rows.

## [0.1.257] - 2026-10-01

### Fixed

- Cube menu worktree openers show real app icons, Finder actually comes forward (the first row sat on the titlebar drag strip), and VS Code launches via `/usr/bin/open`. Number keys 1–N match list order while the menu is open.
- Artifact / CMS / Files tabs stay under the chat tab row after a follow-up alignment fix.

## [0.1.256] - 2026-09-30

### Added

- Settings → Remote and support docs point at the Sideboard community Slack (`sideboard-ai.slack.com`), separate from installing the Slack app into a workspace.

### Changed

- Artifact / CMS / Files document tabs sit under the chat tab row (not beside it). Chat tabs still span the center column so they line up with All files / Changes / Checks.

### Fixed

- HTML artifact previews keep a themed loader (and the last good document) instead of flashing an unstyled white page.

## [0.1.255] - 2026-09-30

### Changed

- Desktop chrome uses a near-black surface (`#121212`) with elevated panels at `#18191a`. The chat titlebar, tabs, file path bar, and editor canvas share that fill; modals use the elevated token.
- Thread title and tab rows share heights with the right sidebar GitHub and Files rows. Files / Changes / Checks / Review stay as words; sidebar toggles are chevrons.
- The first artifact or files pane opens at 50/50 unless that worktree already has a dragged width.
- Hide the merged-PR Live button.

## [0.1.254] - 2026-09-30

### Added

- Thread chrome: project and PR title (or branch if there is no PR) on a draggable titlebar row, with chat tabs one level below.

### Fixed

- Desktop download links use the working Tigris public URL (`sideboard-downloads.t3.tigrisfiles.io`) until custom-domain TLS on `download.sideboard.cloud` is issued.

## [0.1.253] - 2026-09-30

### Added

- Worktree agents can create and manage local Sideboard schedules (`list_schedules` / `create_schedule` / `update_schedule` / `delete_schedule` / `run_schedule`). `threadId=self` continues that coding chat; omit `threadId` to start a new Global orchestration chat when due. Settings → Schedules can target worktree chats too. If the named chat is missing or archived when the job fires, Sideboard starts a new Global chat (recurring jobs then continue that chat). Creating or enabling a future job turns on **Settings → Advanced → Caffeinate while schedules are enabled**.
- Public desktop downloads on `https://download.sideboard.cloud` (Tigris). The `v*` Release workflow still publishes `@sideboard-ai/cli` and `@sideboard-ai/core` to npm, then mirrors the Mac dmg/zip/`latest-mac.yml` to that host.

### Changed

- README and marketing-site screenshots refreshed (`sideboard-desktop-review-v6.png`, `site/desktop.png`, `site/board.png`) at native 2764×1680 PNG (144 dpi) so they stay sharp on retina.
- Marketing Download buttons and user-facing docs (agents, remote, skills, compare, security) live on `www.sideboard.cloud` and no longer link to GitHub. CLI install remains `npm i -g @sideboard-ai/cli`.

## [0.1.252] - 2026-09-29

### Added

- New-worktree composer: type `/` to open the same skills picker as the thread composer.

### Fixed

- A clean local merge-tree no longer overwrites GitHub `UNSTABLE` or `BLOCKED` with `CLEAN` when mergeable is `UNKNOWN`.
- Sidebar review/pending badges wait for the GitHub login so someone else's PR is not flashed as **pending**. Create-from-PR stores `isDraft` and labels.
- API retry / compact / MCP thinking no longer closes a streaming Skill dump; later `SKILL.md` tokens stay on the Skill row.

### Changed

- Marketing site restored to the pre-Brightsy sans-serif layout.

## [0.1.251] - 2026-09-29

### Fixed

- After Resolve finishes, the left-nav worktree hover follows persisted mergeability instead of keeping **Merge conflicts** while the git button already says Commit & push. A local clean merge-tree also clears a stale GitHub CONFLICTING status.
- The PR page is one GitHub-style conversation: description first, then comments and reviews (no Description tab).
- Left-nav worktree hover opens the in-app PR page instead of github.com.

## [0.1.250] - 2026-09-29

### Added

- Setup pane **Setup with agent** when a worktree has no `.sideboard/settings.toml` or `.conductor/settings.toml`. Sends a chat prompt to create the file, including after auto-setup logs “No setup script.”

## [0.1.249] - 2026-09-29

### Added

- Settings → Advanced → **Chat text size**: chat messages and the composer at 1.2× (default) or 1.4× the left nav size.

### Changed

- Chat text defaults to 1.2× the left nav (15.6px, was 18px). Pick 1.4× in Settings → Advanced for the previous larger size.

## [0.1.248] - 2026-09-28

### Changed

- Tab bar usage is one context ring. Hover shows this chat's occupancy and, on Claude chats, the Code plan windows so extra tabs stay reachable.

## [0.1.247] - 2026-09-28

### Added

- Sidebar and Home worktree rows show **review** (someone else's PR, including their drafts) vs **pending** (yours, once it is in review) without hovering the git card.
- Settings → Projects ready-for-review GitHub label per repo. Yours is pending when that label is on the PR; if unset, a published (non-draft) PR counts.

## [0.1.246] - 2026-09-28

### Added

- `/bugbot-follow-ups` skill: collect unresolved Cursor Bugbot review threads on recently merged PRs, triage against `origin/main`, and land leftover fixes in one follow-up PR.

### Fixed

- Streaming Claude skill dumps stay on the Skill row after the YAML `name:` fence; later `content_block_delta` tokens of SKILL.md no longer paint as the assistant reply.
- Memoized chat transcript no longer rebuilds on every composer keystroke when the thread has no compacted archive (`?? []`).

## [0.1.245] - 2026-09-28

### Fixed

- Claude skill instruction dumps (assistant stdout and `result`, not only user-role injections) show as a Using /name tool row instead of the assistant reply.

## [0.1.244] - 2026-09-28

### Changed

- New pull requests are assigned to the GitHub-connected account (`gh pr create --assignee @me`) unless the user names someone else.

## [0.1.243] - 2026-09-28

### Fixed

- After a Sideboard restart, reap leftover Dev process-group children even when the wrap shell (`zsh`) has already exited — `killDetachedRunTree` no longer returns just because wrap cwd is unreadable.
- Stop during auto-compact records the user prompt and emits `turn_finished`, so the live stream does not stay painted and the cancelled send remains in the thread.
- Auto-compact stores the summary as a Compact tool (same as in-turn compact); chat shows a tool row instead of dumping the full markdown.
- Auto-compact keeps dropped user/agent prose in `compactedMessages` for Find and “show earlier”; seed, occupancy, and the slim thread list still read the compressed transcript only.
- When Plan mode is off, the per-turn prompt says so, worktree Claude omits `present_plan` from `--allowedTools`, and Sideboard MCP does not register the tool for that thread.

## [0.1.242] - 2026-09-27

### Fixed

- After a Sideboard restart, reap the detached Dev process group (persisted `ActiveRun.pid`), not only listeners on `SIDEBOARD_PORT`. Leftover `turbo`/`pnpm dev` trees were surviving as PID 1 children and blocking Start.

## [0.1.241] - 2026-09-27

### Fixed

- Auto-compact no longer blocks Cursor (or any non-Claude) turns on an unbounded `claude -p` Haiku one-shot. The summarizer times out in 20s and falls back to extractive bullets; Stop during compact does not spawn the chat agent afterwards.

## [0.1.240] - 2026-09-27

### Fixed

- Worktree Dev Stop/Start keeps `SIDEBOARD_PORT` even when a sibling already bound a later slot in the saved port range.
- Auto-compact no longer paints the next assistant reply as a Compact row; authored SKILL.md stays as chat.
- The Run tab no longer restores the previous run's log after Start; the helper run-log script finds `Application Support`.

## [0.1.239] - 2026-09-27

### Fixed

- Worktree Dev ports stay assigned across Stop / Start. A leftover process still bound to that worktree's `SIDEBOARD_PORT` range is killed so the same ports are reused instead of allocating a new ephemeral block.

## [0.1.238] - 2026-09-27

### Fixed

- Nested Cursor Task/Agent stream text no longer paints as the parent answer. Long turns were dropping the parent tool card, so one-word tool-use tokens concatenated into the reply (`thegitdiffforthecommitmessage`).

## [0.1.237] - 2026-09-26

### Added

- `wait_for_turn` / `get_turn_result` return A2A-style `taskState` (`submitted` / `working` / `input-required` / `completed` / `failed` / `canceled`) so coordinators branch on one lifecycle instead of combining `status` and `stillRunning`.
- Worktree MCP `notify_orchestrator` queues the parent Global chat when a child is blocked; `ask_user` does the same for `input-required` so the coordinator does not have to poll.
- MCP `get_run_log` tails persisted Dev run-script stdout; the desktop Run pane hydrates from the same store after restart.

### Changed

- Brightsy cloud connect and Slack Listen post replies from `taskState` instead of leftover assistant text (waiting-on-Mac for `input-required`, prefixed failure, canned stop).

## [0.1.236] - 2026-09-25

### Added

- Worktree agents are told how to open the Dev app they can start: `run_dev_script` returns `{url, port, preview}` (`SIDEBOARD_PORT`, never `:3000`). If a script is already running, the playbook and `list_run_scripts` include `http://localhost:<port>`.

### Changed

- Worktree Dev access distinguishes web vs Electron: `preview=url` means open that URL (browser, curl, Playwright). `preview=window` means the native Electron window is the app; `url` is the renderer/HMR origin only (not a browser substitute). Set `preview = "window"` on `[scripts.run.*]` or let Sideboard infer it from `electron` / `electron-vite`.

### Fixed

- Skill use and conversation compact no longer dump the skill body or compact recap into the agent bubble. They show as **Using /name** and **Summarized conversation** tool rows; the real reply still follows as chat.

## [0.1.235] - 2026-09-23

### Fixed

- Settings → Cursor → Install reports `Installed @cursor/sdk` on success instead of "CLI not yet on PATH" (the SDK has no CLI).
- MCP `stop_dev_script` no longer waits out the full timeout when a newer Run request replaces its stop: it follows a later stop that covers the same script (or a stop-all), and fails right away otherwise.

## [0.1.234] - 2026-09-23

### Fixed

- Cursor agent no longer fails every turn with "Store is not a constructor": Sideboard loads the user-installed `@cursor/sdk` from its ESM entry, so `Agent` / `JsonlLocalAgentStore` resolve. If the SDK is still missing those exports, the runner says to reinstall with `npm i -g @cursor/sdk`.

## [0.1.233] - 2026-09-23

### Changed

- Cursor is a user-installed `@cursor/sdk` (`Settings → Agents → Cursor → Install`, `npm i -g @cursor/sdk`) instead of a package Sideboard ships. Agents can update the SDK without a new Sideboard build.
- Settings → Install also updates an already-installed CLI: `claude update`, `codex update`, `opencode upgrade`, and `npm i -g` for Brightsy / Cursor.

## [0.1.232] - 2026-09-23

### Fixed

- MCP `stop_dev_script` waits until desktop applies the stop instead of succeeding while Start is still in flight.
- Desktop re-adopts a claimed-but-unfulfilled Run request after Electron restarts.
- Run Start holds reserved ports through login-env capture until spawn, and stale-port reap no longer SIGTERMs Sideboard.
- Switching chats on the same worktree keeps parked Setup / Run / Terminal panes mounted.
- Agent picker Fast/effort chips no longer reset in-progress agent or model; orchestrator live save keeps the current agent and model.

## [0.1.231] - 2026-09-22

### Fixed

- Check for Updates treats Azure `BlobNotFound` (mid-upload GitHub Release assets) as still publishing instead of a raw XML error.
- Terminal remount no longer doubles the prompt: live PTY bytes that overlap the scrollback snapshot are stripped before flush.
- Clearing one Run script no longer cancels the shared paint frame, so a sibling script’s pending lines still appear.
- Switching back to a worktree with setup already running restores the Setup tab without needing that pane open first.

## [0.1.230] - 2026-09-22

### Fixed

- Worktree MCP `run_dev_script` / `stop_dev_script` persist a request for the desktop host instead of spawning in the MCP process, so Run-tab logs and nested Electron match the sidebar Play button.

## [0.1.229] - 2026-09-22

### Added

- Settings → Advanced → Agent done sound: built-in Mixkit clips (Score cheer default recommendation), Preview, and custom audio import (mp3/wav/m4a).
- Worktree MCP `list_run_scripts` / `run_dev_script` / `stop_dev_script` so agents can start and stop the same Dev path as the UI button.

## [0.1.228] - 2026-09-22

### Fixed

- Run Start no longer loses its allocated port to a race (hold until spawn) or double-spawns when the agent and UI Start race; stale `activeRuns` without a live handle are reaped before retrying.

## [0.1.227] - 2026-09-22

### Fixed

- Connecting a worktree to a **new** PR stops the previous local Run script so Start works again after merge → continue.
- Dock launches always reclaim orphaned `activeRuns` / listeners (not only when cwd is a git repo).
- Port kill on Stop/quit uses `lsof` + `process.kill` instead of a login shell, so the main thread stays responsive.
- Terminal remount buffers live PTY output during scrollback write instead of a fragile second snapshot catch-up.

## [0.1.226] - 2026-09-22

### Fixed

- Local Run scripts no longer block Start after Sideboard restarts: quit tears down detached children, startup reaps listeners from persisted ports, and Stop frees ports even when in-memory handles are gone.

## [0.1.225] - 2026-09-21

### Fixed

- Switching worktrees no longer stacks duplicate Terminal prompts: reusing a live PTY ignores bootstrap `100×24` resizes that SIGWINCHed zsh.
- Terminal remount scrollback replay is chunked with rAF yields so a sync write of the 256 KB cap does not block chat input.

## [0.1.224] - 2026-09-21

### Fixed

- Setup, Run, and Terminal lower panes share one continuous `#141210` background (no gray `--bg` band under empty states).

## [0.1.223] - 2026-09-21

### Fixed

- Running a chatty Node/Vite app in the Run panel no longer slows the whole UI: log output is isolated, RAF-batched, and rolled at a 256KB display cap (process stdout is unchanged).
- Desktop Vite build no longer pulls Node `fs` into the renderer via `@sideboard-ai/core` barrel imports for Run/Setup log helpers.

## [0.1.222] - 2026-09-20

### Fixed

- Agent picker Fast/effort chips no longer call full `onApply` (new-tab create and mid-chat forks stay on Done / model pick).
- Brightsy connected teams backfill `oauth_client_id` via DCR even when the access token is still valid; cloud refresh registers a client before exchanging the refresh token.
- Closing a cited file clears the reveal range so the next tab does not jump to the wrong lines.

## [0.1.221] - 2026-09-20

### Changed

- Cursor Fast mode is optional again (defaults off). Sideboard always sends an explicit `fast=true|false` to the Cursor SDK so Pro+ no longer bills Fast by omission, and the agent picker / composer / Settings expose the toggle for Cursor only.

## [0.1.220] - 2026-09-20

### Fixed

- Brightsy MCP sessions refresh via OAuth 2.1 dynamic client registration instead of opening a browser every hour.

## [0.1.219] - 2026-09-19

### Fixed

- Worktree Claude `--strict-mcp-config` now copies user `~/.claude.json` servers (not Sideboard/Brightsy) into the injected config and only auto-approves those tools, so Gmail and other user MCP servers load again.
- Startup workspace sync maps leftover worktree `repoPath` values to the primary checkout instead of re-adding the worktree as a project.
- Chat file citations and `#L` links open the editor on the cited line range.

## [0.1.218] - 2026-09-18

### Fixed

- Chat folder paths (and the worktree root) are clickable and focus the Files tree instead of opening a file modal.
- Worktree Claude in local `pnpm dev` no longer hangs before spawn: skip `claude mcp list`, pass `--strict-mcp-config`, strip host Electron/pnpm env, and time out git/`gh` waits so a stuck pre-spawn step cannot wedge later sends.
- Resolving `detached-job.cjs` no longer throws `path argument … Received undefined` when Electron loads core as CJS.

## [0.1.217] - 2026-09-18

### Fixed

- The worktree terminal no longer reprints the current prompt on every focus or layout tick. Same-size PTY resizes are skipped so macOS SIGWINCH does not make zsh duplicate the line.

## [0.1.216] - 2026-09-18

### Fixed

- Find in chat paints matches with CSS highlights instead of wrapping React text, so streaming bubbles no longer duplicate or lose glyphs when find closes.
- The find-bar count and next/prev walk the same visible spans (tool names that are not on screen no longer create empty hits).
- ⌘F in a file tab or terminal opens editor/terminal find; the Edit menu **Find in Chat** item still opens the chat bar.
- Opening find no longer leftover-reopens after switching threads.

## [0.1.215] - 2026-09-18

### Changed

- Find in chat highlights each matching span of text and steps next/previous through those matches, instead of outlining the whole message.

## [0.1.214] - 2026-09-18

### Added

- Right-click selected chat text for Copy, Select All, Quote in composer, and Search Chat. The same menu covers the composer and links, and stays out of file-tree / Monaco / terminal menus.
- Find in chat (⌘F, the tab search button, or right-click Search Chat) jumps between matching messages.

### Changed

- Inspect Element is gone from the text context menu.

## [0.1.213] - 2026-09-18

### Fixed

- Creating several review worktrees no longer freezes the sidebar and board: dirty glyphs use a cheap working-tree stat instead of a full PR-vs-main diff, setup/`pnpm install` output is batched instead of one IPC frame per line, and create no longer runs the full startup reconcile on the main thread.

## [0.1.212] - 2026-09-18

### Fixed

- Removing the last queued follow-up no longer drops images already parked for the in-flight turn.
- A text-only dequeue writes an empty attachment snapshot, so a file dropped after send cannot attach to that message.

## [0.1.211] - 2026-09-18

### Fixed

- Settings → History Clear older than uses the archived-at clock, so a later row touch cannot hide chats the cleanup would delete.
- Composer images stay with the queued prompt: a file dropped after send is not stolen, and removing that follow-up does not leak the screenshot onto a later turn.

## [0.1.210] - 2026-09-17

### Changed

- History age uses the time a chat was archived, not later row updates, so optional days-based cleanup stays honest.

## [0.1.209] - 2026-09-17

### Added

- Settings → History is capped like worktrees: keep the newest 200 archived chats by default (Advanced → Limit archived history, on). Overflow loses the transcript first, then the row. Optional days-based delete (0 = off so existing accounts are not wiped on upgrade). History has Delete and Clear older than…; neither deletes the git branch.

### Fixed

- Claude turns no longer open with a thinking line listing claude.ai / vendor MCP `needsAuth` (Slack, Linear, Gmail, …). Those servers are ignored; only Sideboard or a crashed user MCP is shown.

## [0.1.208] - 2026-09-17

### Fixed

- Chat composer drafts survive leaving a thread (Home, another tab, create overlay) and come back when you reopen that chat.
- Sending a message with an image clears the composer chip immediately; the screenshot stays on the sent message instead of lingering in the box.
- Five streaming worktrees no longer lock the UI: huge tool dumps are clipped before renderer IPC, live text stays a bounded tail, and running Home cards use a plain preview instead of re-parsing markdown on every token.

## [0.1.207] - 2026-09-17

### Fixed

- Orchestrator Codex no longer burns the crash/OOM retry on a redundant Apps/plugin isolate when those flags are already off. Generic vendor MCP `unauthorized` stays parked instead of auto-continuing.
- Sidebar PR meta no longer snaps back to a stale number when a new PR is connected; `getPrMeta` will not persist a fallback selector onto sibling tabs.
- Mac release fails if `latest-mac.yml` is missing after a zip, so a GitHub upload timeout cannot go green without an auto-update feed.
- AbleTime browser connect uses the Settings host (and clears it on disconnect). REST create/update send `parentTaskId` / `projectId` for org-key spin-offs and project moves.

## [0.1.206] - 2026-09-17

### Fixed

- Codex exec no longer invents `-c mcp_servers.posthog.enabled=false` (that stub has no transport and Codex rejects the config). Worktree Codex keeps ChatGPT Apps / plugins, same as worktree Claude keeps claude.ai connectors. If a plugin MCP is fatal (`AuthRequired` / invalid transport), Sideboard retries the same turn with Apps/plugins isolated instead of parking the thread. Orchestration turns still disable Apps/plugins on the first exec. Settings → Connectors HTTP API stays the fallback.
- Release Action retries the Mac dmg (and `latest-mac.yml`) via `gh` when electron-builder times out on `uploads.github.com` after the blockmap already landed.

## [0.1.205] - 2026-09-17

### Fixed

- Republish desktop after GitHub 500 `Error saving asset` on the v0.1.204 Mac zip. Same app as 0.1.204; new asset names so the upload is not stuck on that zip.

## [0.1.204] - 2026-09-17

### Fixed

- When the worktree’s connected PR changes, the right-sidebar pill and left-sidebar hover card follow that PR’s number and status instead of keeping the previous one.
- Codex `codex exec` now disables plugins as well as ChatGPT Apps (`features.plugins=false`, `apps.posthog.enabled=false`). PostHog ships as a plugin-bundled App, so Apps-only isolation still loaded OAuth MCP and `AuthRequired` killed the turn. If that still slips through, the error is fed back so Codex continues; PostHog stays on Settings → Connectors + the HTTP API.
- Release Action retries the Mac zip / `latest-mac.yml` upload with `gh` when GitHub’s `uploads.github.com` returns 500 `Error saving asset` after the dmg already landed.

## [0.1.203] - 2026-09-16

### Fixed

- Right-sidebar Setup and Run stay visible after opening Terminal. The parked xterm host no longer paints over those tabs.
- AbleTime Connect via browser uses MCP OAuth (PKCE + Client ID Metadata Document). Organization API keys (`atk_…`) still use the public REST API; pasted `apt_…` tokens still use MCP.
- AbleTime OAuth redirect is HTTPS (`https://www.sideboard.cloud/oauth/abletime/callback`). AbleTime rejects loopback `http://`; the site page then opens the desktop app.
- AbleTime browser sign-in tokens use the public REST API. Hosted MCP accepts `apt_…` only, so an OAuth JWT was getting `INTEGRATION_KEY_INVALID`.
- Claude Code plan meter: a 429 from the usage API keeps the last reading instead of hiding the rings; nonce-triggered refetches debounce so status/message churn does not stampede Anthropic.

## [0.1.202] - 2026-09-16

### Fixed

- Check for Updates stays quiet while a GitHub Release is still publishing instead of showing a bogus failure.
- Selecting an orchestrator child or quota-failover chat loads the full transcript instead of a preview stub; older `getThread` results cannot overwrite a newer cache.
- Quota failover that continues or waits no longer tells the parent orchestrator the child died.
- Composer usage confirm cannot start a second send, and canceling the dialog no longer drops plan-question answers.
- A single first thinking snapshot is clipped to the same 64k tail as later deltas.

## [0.1.201] - 2026-09-16

### Fixed

- Archiving several worktrees no longer stalls typing. Board/history list IPC ships a preview instead of every transcript, archive refreshes are lower priority than keystrokes, and the chat markdown tree does not rebuild on each composer character.

## [0.1.200] - 2026-09-16

### Changed

- Settings → Advanced now has one **On usage / session limit** policy for every worktree and orchestration chat (any agent): nothing (keep going), confirm with you, switch agent, or stop until the window resets.
- Claude Code plan rings show on every open chat (not only Claude / orchestration), and the usage fetch goes through Electron `net.fetch` so the meter can load behind a VPN.

### Fixed

- Desktop no longer dies with `write EPIPE` when a Node process warning writes to a closed electron-vite / Sideboard pipe.

## [0.1.199] - 2026-09-16

### Added

- Claude chats show remaining Claude Code plan usage (5-hour, weekly, Opus/Sonnet when present) next to the context ring. Global / orchestration chats show the same account-level meter. Settings → Advanced can require a confirm before sending when a plan window is exhausted.

## [0.1.198] - 2026-09-15

### Fixed

- Cursor local HTTP/2 stream resets (`NGHTTP2_INTERNAL_ERROR`) are retried once in the runner and, if the turn still dies, respawned or continued like `Connection stalled`.
- Brightsy's empty-completion fallback (`I did not receive a valid model response`) is treated as a failed turn (even when the CLI exits 0) and retried/continued once, not as a successful answer.

## [0.1.197] - 2026-09-15

### Fixed

- Closing several chat tabs on one worktree at once (sidebar close, multi-select, workspace remove) now tears down the shared shell PTY on the last one instead of leaking it. Terminal teardown runs after archive/purge settle.
- MCP / CLI `send_to_thread` steer while the desktop is running only moves the prompt to the front of the queue; it no longer kills the board-owned agent child or starts the next turn in a stdio process with no chat output.
- Setup pane: a fresh, shorter setup run from another chat tab no longer loses to a longer stale sibling log on remount or restart.
- Tool-row pills: absolute paths containing spaces (`/Users/me/My Project/…`) are shown as paths again instead of being clipped like a shell command.

### Changed

- Memory / token caps: thinking parts keep the newest 64k chars; setup logs keep a rolling 256k tail; Brightsy per-turn session seeds honor the same 60k-char budget as other agents (oldest turns after the last `summarize_context` drop first); seed and fork transcripts clip tool *input* at 8k like tool results (stored parts stay intact for the UI).

## [0.1.196] - 2026-09-15

### Fixed

- Codex worktree and orchestration turns disable ChatGPT Apps/connectors (`features.apps=false`). A PostHog (or other) OAuth MCP `AuthRequired` no longer kills `codex exec`. Use Settings → Connectors + the HTTP API instead.

## [0.1.195] - 2026-09-15

### Changed

- Setup, Run, and Terminal in the right sidebar are one pane per worktree. Switching chat tabs keeps the same setup log, running scripts, and shell.

## [0.1.194] - 2026-09-15

### Changed

- Settings → Git **Branch prefix** stays unset when empty. It no longer defaults to the GitHub username.
- The right-sidebar terminal is one shell per worktree. Switching chat tabs reuses the same PTY; archive/purge only tear it down when the last chat in that worktree is gone.

## [0.1.193] - 2026-09-15

### Changed

- Right-sidebar git buttons (Create PR, Commit & push, Ready for review, Merge) now steer the worktree agent with the same prompt path as Resolve, instead of pushing or opening the PR locally. Repository `[prompts].create_pr` and `[prompts].resolve_merge_conflicts` override the text when set.

### Added

- Settings → Git **Branch prefix** (empty uses the connected GitHub username) so renamed placeholder branches look like `matt/bb-1234-eng-fix-thing`.

## [0.1.192] - 2026-09-14

### Changed

- Orchestration `send_to_thread` and dirty `ask_git` honor Settings → Follow-up (default **steer**): they interrupt the worktree agent and start the new prompt now instead of sitting in the queue. `force_stop` still clears the inbox first.

### Fixed

- `github_update_issue` lists current boards with `gh issue view --json projectItems` (not the invalid `projects` field), so `none` and replace actually remove old projects.
- `linear_update_issue` resolves labels on the issue's team (paginated) instead of one unfiltered workspace page.
- Detached-job log panes no longer treat `wait --pid-file` / other flags as a job id.

## [0.1.191] - 2026-09-13

### Added

- `linear_update_issue` can set labels (replace names/ids), project, parent, and relations (`blocks` / `blockedBy` / `related` / `duplicate` / `duplicateOf`; `removeRelations` to drop one).
- `github_update_issue` can set labels, project, parent, and blocked-by / blocking relations (`gh issue edit`; relations need `gh` 2.94+).
- `abletime_update_task` can set labels/tags, project, parent, and the wait-on dependency (`set_task_dependency` on the PM MCP endpoint).

## [0.1.190] - 2026-09-12

### Changed

- CI and release Actions run on Node 24 (`checkout` / `setup-node` / `pnpm/action-setup` no longer declare Node 20). Agent runtime prefers even LTS ≥22 and the Homebrew crash hint recommends `node@24`.

### Fixed

- `wait_for_turn` / `get_turn_result` JSON is no longer stored as a detached-job stub, which dropped the child `text`.
- Linear cycle names resolve against `activeCycle` when that cycle is missing from the first 40 cycles page.
- Linear comments-since with a search allowlist no longer also requires title/description `contains`, so identifier/comment search hits keep their comments.
- GitHub comments-since always uses page size 100; `limit` only caps collected rows.
- Custom `present_artifact` log titles survive later `wait_for_job` updates.
- Persisting a live right-pane tab after the turn rewrites the matching kind, not the first `live*` pane.

## [0.1.189] - 2026-09-12

### Fixed

- Log panes no longer stay on **working** after the chat stream ends. Wait/stop JSON is inferred from `stillRunning` / `ok` / `failed`, and a leftover running pill settles to done unless the last completed wait still says the detached job is running.

### Added

- `linear_update_issue` can set or clear a cycle (`current` / `active`, name, number, or `none`).

## [0.1.188] - 2026-09-12

### Fixed

- Detached-job log panes keep a valid wait JSON `delta` (collapse `gh run watch` reprints and cap size) so the side column updates instead of going empty after the 8k tool-result clip.
- Explaining “I’ll let you know” no longer queues a fake continue. Auto-continues skip leftover composer attachments and show as a system note, not a user bubble.

## [0.1.187] - 2026-09-12

### Fixed

- Chat tool rows no longer dump long shell scripts or wrap one letter per line. Command pills show the first line only; thinking, live output, and markdown fences wrap on word boundaries.

## [0.1.186] - 2026-09-11

### Changed

- Detached long jobs open the side-column log pane from `wait_for_job` / `stop_job` (and shell `detached-job` wait JSON). Agents no longer have to call `present_artifact` for the user to see live output.

## [0.1.185] - 2026-09-11

### Fixed

- Inbox comments no longer leak the whole repo when no tickets match `updatedSince`, GitHub comments-since pages newest-first, and Linear comments honor the search query.
- Create-from-PR worktrees stay Mine until the GitHub viewer login loads, instead of flashing a review badge.
- Persisting a live right-pane artifact after the turn no longer steals focus from the tab you selected.

## [0.1.184] - 2026-09-11

### Changed

- Review turns no longer call `ask_user` (Post this review / Keep it in chat) after the recommendation. The review stays in chat so you can read it and type the next step; public GitHub/Linear/AbleTime writes still wait until you ask.

## [0.1.183] - 2026-09-11

### Fixed

- Streaming log artifacts no longer steal the right-column tab. A new tab still focuses on first open; later appends refresh the log in place if you switched away.

## [0.1.182] - 2026-09-11

### Fixed

- Linear issue lists send `assignee.isMe` as `{ eq: true }` (BooleanComparator). A bare `true` was a 400 and broke the create-worktree issue picker.

## [0.1.181] - 2026-09-11

### Added

- Issue search (`list_issues`, `linear_search_issues`, `github_search_issues`, AbleTime list/search) accepts `updatedSince` (ISO, YYYY-MM-DD, or `yesterday` / `2d`). One call returns tickets created or updated since then plus new comment previews — no per-ticket `get_issue` scan.

### Changed

- Review confirmation now covers tickets as well as PRs. Findings stay in chat until **Post this review / Keep it in chat**, including the implementation tab while a Review sibling is open, so you can work through feedback before any GitHub/Linear/AbleTime comment or update.

## [0.1.180] - 2026-09-10

### Changed

- Review turns (Review tab and `sourceType=pr` worktrees) keep the recommendation in chat and ask **Post this review / Keep it in chat** before commenting on or updating the PR or ticket. The PR author sees those writes immediately.

## [0.1.179] - 2026-09-10

### Changed

- Review worktrees keep the **review** badge only — no yellow left stripe on the sidebar or Home Kanban.

## [0.1.178] - 2026-09-10

### Added

- Board and sidebar **Mine / Reviewing** filter. Your GitHub login from `gh` (Settings → Git) marks PRs you authored versus ones you are reviewing — no separate username setting. Reviewing worktrees get a **review** badge in the sidebar and on the board.

## [0.1.177] - 2026-09-09

### Fixed

- Orchestration child-halt notices (`Sideboard: child worktree …`) and other internal `send()` follow-ups honor Settings → Follow-up behavior. With **steer** (the default) they interrupt instead of sitting in the queue. Worktree `send_to_thread` still queues unless the caller opts in.

## [0.1.176] - 2026-09-09

### Fixed

- Codex orchestration no longer fails `create_thread` with `CURSOR_API_KEY not set` when the Account default worktree agent is Codex and Cursor is not configured. Nested Codex still switches to Cursor when a key is present. Claude and OpenCode coordinators already honor the Account default and are not switched to Cursor.

### Changed

- Right sidebar **Ready for review** asks the worktree agent (same as Resolve / Commit & push) instead of running `gh pr ready` locally.

## [0.1.175] - 2026-09-09

### Fixed

- Orchestration `create_thread` uses Settings → Default agent instead of echoing Cursor (or the coordinator’s own agent). Nested Codex is coerced only when the parent orchestrator is also Codex.
- Agent Linear tools trust the OS/Keychain CA store. The create-worktree issue picker already used Chromium (`net.fetch`); MCP/agents are real Node and were failing with `UNABLE_TO_GET_ISSUER_CERT_LOCALLY` on corporate VPN/proxy CAs.

## [0.1.174] - 2026-09-09

### Fixed

- Archive and purge (including auto-archive on merge) tear down the sidebar terminal so a restored worktree does not reuse a stale PTY.
- Slack Listen uses the Settings orchestrator agent, not the account default, when opening a coordinator.
- Session seeds skip one oversized newest turn instead of dropping all recent context after a summary.
- Git-button phrases and PR-goal detection match the raw user prompt, so attachments and skills cannot block or false-trigger them.
- A no-op chat-tab drop no longer switches the active chat; dragging a tab no longer pastes the chat id into inputs.
- Ticket worktrees reserve the soccer nickname (`eng-12-ajax` keeps `ajax` taken).
- Detached-job listing treats leftover children as still running, and process-group checks reject `pgid <= 1` so `kill(-1)` is never used.

## [0.1.173] - 2026-09-08

### Fixed

- Concurrent worktree `pnpm install` (and sandboxed native rebuilds) no longer share `~/.pnpm-store`. Setup and worktree agent env point pnpm / npm / node-gyp / Electron download caches at `.context/.sideboard/pkg-cache`.

### Added

- `/worktree-install` skill for merge-from-main or a hung install across worktrees.

## [0.1.172] - 2026-09-08

### Added

- Agent and orchestration chat tabs can be drag-reordered. The order and the last active tab are remembered when you leave a worktree (or the Board) and come back.

## [0.1.171] - 2026-09-08

### Fixed

- Agent executable overrides must be absolute paths. Malformed legacy overrides fall back to the system CLI instead of preventing an agent from launching.

## [0.1.170] - 2026-09-08

### Changed

- Agent turns use fewer tokens: per-turn reminders ride on Claude's `--append-system-prompt` (one cached block instead of accumulating in history) and are folded into other CLIs' requests only on resumed turns; the fresh-session playbook drops text already carried by the Sideboard MCP tool descriptions, lists skill guides only when the worktree has them, and no longer spells out every git button phrase — the meaning travels with the phrase itself (`Commit and push.`, `Merge PR.`, `Fix CI: …`), and the watch-fix-push playbook is attached only when a request names a PR goal.
- Fresh-session seeds are bounded: summaries always survive, only the last few turns keep full tool input/output, older turns keep one-line tool labels, thinking is never replayed, and the body is capped (~60k chars) instead of re-sending the whole compacted transcript.

### Fixed

- PR status shows **Changes requested** (not Rejected) for `CHANGES_REQUESTED`, and **Needs approval** until a review actually approves.

### Removed

- Unused `loadAgentInstructions` / `withAgentInstructions` helpers (agent CLIs already load `CLAUDE.md` / `AGENTS.md` from the worktree).

## [0.1.169] - 2026-09-08

### Added

- Settings → Agents has a **Default orchestrator agent, model & effort** picker (Global chats, Slack / cloud coordinators, new orchestration tabs). Unset inherits the worktree defaults above.
- PR details page shows assignees, reviewers, and labels.
- Creating a worktree from a ticket keeps the issue id in the branch / folder (`thread/eng-12-ajax`); auto-rename keeps it too.

## [0.1.168] - 2026-09-08

### Fixed

- Packaged `detached-job` is `.cjs` so Node treats the CommonJS helper as CJS even when `sideboard-mcp/package.json` is `"type": "module"` (Homebrew Node 24 and other ESM parents).

## [0.1.167] - 2026-09-08

### Added

- PR details page has a Refresh button so comments and reviews can reload without leaving the tab.

### Changed

- The right sidebar git button no longer says Merge while a required review is outstanding or CI is red / still running. Behind-main stays Update (not a failure); merge conflicts stay Resolve.
- Claude Code turns also set `CLAUDE_CODE_PROMPT_CACHE_TTL` and `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL` to 1h so the desktop-gap cache opt-in survives newer CLI settings.

## [0.1.166] - 2026-09-08

### Changed

- A branch that is behind the PR base no longer tints the header, pill, or Checks row red. Behind-main uses the same blue as an open / update-with-main PR. Merge conflicts stay red.

## [0.1.165] - 2026-09-07

### Fixed

- `stop_job` / `detached-job.js stop` SIGKILLs leftover children after wrap exits. SIGTERM-ignoring grandchildren no longer leak. CLI stop reports running honestly when kill fails instead of idle/ok.

## [0.1.164] - 2026-09-07

### Added

- Worktree agents can `stop_job` (and `detached-job.js stop`) when a detached command hangs, buffers forever, or is doing the wrong thing. They are told not to stop a pack/test/deploy that is clearly making progress.

### Changed

- Connector playbook (Vercel, Supabase, Sentry, PostHog) tells agents to write CLI/HTTP output to `.context/cli/` (worktree scratch; not `.context/attachments/`) and read a slice instead of dumping raw `--json` / `--expand` into the tool result (that crashed the Cursor SDK). One query at a time; `stop_job` if a fetch hangs.
- A Cursor SDK / minified-bundle dump is replaced with a short crash hint. Ordinary large JSON (package-lock, fixtures, bounded CLI logs) is head/tail truncated instead of labeled a crash. Stored tool-chip results are clipped for every agent.

## [0.1.163] - 2026-09-07

### Fixed

- Home kanban card previews render markdown (bold, links, lists) instead of showing raw `**` markers.
- Slack Listen claim fallback no longer races a late `claim_denied` into a second inbound turn on another Mac.

## [0.1.162] - 2026-09-07

### Added

- Creating a worktree from a ticket with no extra composer text starts the first turn as “Resolve this issue.” Orchestration `create_thread` / `start_board_card` still wait for `send_to_thread`.

### Changed

- Home kanban cards preview the start of the latest chat message (the current assistant bubble, or the last user/agent message) instead of the first tokens of the in-flight turn.
- Clicking outside the new-worktree / orchestration modal no longer discards a typed draft. Escape or the close button asks before throwing it away.

## [0.1.161] - 2026-09-07

### Changed

- `linear_get_issue`, `github_get_issue`, and `abletime_get_task` apply SmartCrusher-style crush on the default path: small unique tickets pass through; duplicate comments are dropped; huge pasted bodies keep head, tail, and error blocks. Pass `include=full` to re-fetch the uncompressed vendor payload. Linear get no longer embeds `team.states` (use `linear_list_teams`).
- JSON MCP tool receipts (`get_thread`, `list_board`, Slack, schedules, stacks, `list_models`, …) use compact `mcpJson` (no pretty-print whitespace). Artifact/schema/files panes still open from tool **input**; chat still pretty-prints JSON in the tool inspector. Line-oriented lists (`list_threads`, `list_workspaces`, `list_branches`) stay plain text.

## [0.1.160] - 2026-09-06

### Fixed

- Project context no longer matches a parent directory to a registered child workspace. `/Users/me` cannot read or overwrite `/Users/me/design-app`. Nested worktrees still map to the longest registered root.

## [0.1.159] - 2026-09-06

### Changed

- Account and project **roles** are no longer a separate Settings control. Write roles into **Account context** (Settings → Agents) and **Project context** (Settings → Projects). Leftover checkbox roles fold into that text on read.
- Orchestration and worktree agents can update that context via `get_viewer_context` / `update_viewer_context` after `ask_user` confirms. Project updates from orchestration require `repoPath` from `list_workspaces`.

## [0.1.158] - 2026-09-05

### Added

- Worktree agents get MCP `wait_for_job` (45s / `stillRunning`, same contract as `wait_for_turn`) so Claude can poll detached tests instead of ending the turn with “I’ll let you know.” If a turn still ends while a detached job is running — or the last text promises to report later with no job — Orchestrator queues a continue.

## [0.1.157] - 2026-09-05

### Added

- Worktree agents can read comments, add comments, update status, and create spin-off issues on Linear, GitHub, and AbleTime using Sideboard Account tools (`linear_*`, `github_*`, `abletime_*`). Vendor issue MCPs that show needsAuth are ignored.

### Fixed

- Core dts build accepts the worktree `github_*` / `linear_*` / `abletime_*` allow-list (`string[]`, not the UI-tool literal union).

## [0.1.156] - 2026-09-05

### Fixed

- Orchestration turns no longer wait on the user’s Linear (or other vendor) MCP. Claude uses `--strict-mcp-config` plus `ENABLE_CLAUDEAI_MCP_SERVERS=false`. Codex `-c` disables user `mcp_servers` from `~/.codex/config.toml`. OpenCode sets those names `enabled: false` in `OPENCODE_CONFIG_CONTENT`. Cursor skips ambient `~/.cursor/mcp.json` (`settingSources: []`). Find-work uses Sideboard `list_issues` / `linear_*`. Failed Claude MCP servers on `system/init` show as thinking. A follow-up still steers (default) and continues the request. Worktree agents still merge the user’s MCP list. Brightsy has no local MCP injection.
- Cursor orchestration `settingSources` is typed as `LocalAgentOptions['settingSources']` so `pnpm --filter @sideboard-ai/core build` type-checks (`[] as const` was not assignable).

## [0.1.155] - 2026-09-05

### Changed

- Marketing site and docs headline the find-work flow as **Contextually aware**.

## [0.1.154] - 2026-09-05

### Added

- Marketing site and docs describe the contextually aware find-work flow (Settings → Agents / Projects roles and notes; “find me some work” lists, “find me work and start it” starts).

### Fixed

- Creating several worktrees at once no longer paints a red setup error on the new chat tabs. Automatic setup after create stays in the Setup panel; a queued first prompt is treated like an in-flight turn.

## [0.1.153] - 2026-09-05

### Added

- MCP `list_prs` can find the review inbox: `queue=review` is open non-draft PRs labeled `eng-review` with no individual user reviewer (the “get me N tickets to review” path — PRs for assigned ticket work). A team request such as `engineering-team` is not a claim. Settings → Agents has a multi-select **Your roles** plus notes for how to find tickets and review PRs (check Engineering, Design, and/or Product, or add another — no combined “both” value). Settings → **Projects** can override roles and add notes per repo. Orchestration uses that profile when you ask it to find work (lists options) or “find me work and start it” (creates worktrees). Also `state`, `label`, `reviewer` (`me` / `unassigned` / login). Same compact page as `list_issues` (default 40, max 250, `truncated`).

### Changed

- MCP `list_issues` / `linear_search_issues` return a compact first page (default 40, max 250) with `truncated`. Pass `query` and/or a higher `limit` to search beyond 40. Linear and AbleTime mutation tools register only when connected. `list_linear_issues` is removed.

### Fixed

- New worktrees show `[scripts] setup` in the right-sidebar Setup tab: the pane opens while setup runs, output is persisted so a late mount still replays the log, and a worktree `settings.toml` that only defines run scripts still inherits `setup` from the main checkout (`.sideboard` or `.conductor`).
- Creating from a ticket, PR, or named branch that already has a live worktree reuses that checkout (including PR ↔ head-branch). The Create-from picker marks those rows Already open and does not allow a second worktree.

## [0.1.152] - 2026-09-04

### Changed

- Review no longer seeds `.claude/skills/review/SKILL.md`. If that skill already exists, Review and Customize use it; otherwise Sideboard copies `.sideboard/review.md` into the worktree `.context/review.md` (or seeds that file from the stock template).
- If a goal is given (Greptile 5/5, CI green), worktree agents watch-fix-push until it lands. They do not start that loop after a plain push. MCP `get_pr_checks` is a snapshot.

## [0.1.151] - 2026-09-04

### Changed

- Detached long-job logs live under `.context/.sideboard/detached-jobs/` (workspace scratch). Wait/status still find a legacy `.sideboard/detached-jobs/` job.

## [0.1.150] - 2026-09-04

### Added

- Settings → Agents → Follow-up behavior (Steer or Queue, default Steer). Steer skips the composer queue and starts the follow-up immediately, the same as Send now.
- Issue search can find unassigned tickets and other people's work (`assignee`: me / unassigned / all / user). Linear MCP `linear_search_issues` and `list_issues` gain `query` + `assignee`.

### Fixed

- Actions Mac pack imports the Developer ID `.p12` into a runner keychain instead of handing `CSC_LINK` to electron-builder. macOS 26.6 rejects electron-builder's `set-key-partition-list` call (it unlocks with the p12 password). Re-pushing the same `v*` tag skips npm versions that are already published.
- `ask_git` can push when origin is SSH: stored remotes stay `git@`, and the process retries over HTTPS via `gh` when ssh-agent is missing.
- `ask_git` / `gh pr create` GraphQL “body is too long” is returned as a short `lastError` so the agent can retry with a brief `--body-file`. Sideboard writes the body via `--body-file` and clamps generated descriptions.
- Coordinators no longer report a stopped child as “Agent is running. Waiting for gate to pass.” `stillRunning` requires a live handle, pid, or queue — leftover disk `running` is healed.
- Worktrees ignore `.sideboard/` (`$GIT_DIR/info/exclude` + skip-worktree) so agents cannot commit Sideboard scratch.

## [0.1.149] - 2026-09-03

### Fixed

- Cursor turns that fail at create/resume/send with a retryable SDK network error (`Network request failed`) are retried once in the runner, then respawned once by the orchestrator. Claude, Codex, OpenCode, and Brightsy still rely on their own CLI retries.

## [0.1.148] - 2026-09-03

### Added

- `linear_get_issue` returns comments, relations (blocks/blockedBy/related/duplicate), parent/children, project, estimate, due date, attachments, and other ticket metadata. Assigned-issue lists stay slim so Linear's query-complexity cap does not fire.

### Fixed

- Core package build no longer fails TypeScript when mapping Linear comments and attachments.

## [0.1.147] - 2026-09-02

### Added

- Right-sidebar PR pill splits into `#N` / status (opens the in-app PR tab) and `↗` (opens GitHub). Merged / Closed / Queued stay visible at the default sidebar width.
- Files, folders, and selected code can be added to chat as `code-ref` attachments (`@` on a listing, or a selection in the editor).

## [0.1.146] - 2026-09-02

### Fixed

- New worktrees fetch `origin/<branch>` (same HTTPS fallback as push) before `git worktree add`, so they start from the remote default-branch tip. If the project folder is on that default branch and clean, create also fast-forwards it (`merge --ff-only`). Dirty or off-branch checkouts are left alone.

## [0.1.145] - 2026-09-02

### Added

- Right sidebar **Ready for review** on a linked draft PR when the working tree is clean and `origin/<branch>` has every local commit (`gh pr ready`). Merge stays in the overflow menu.

## [0.1.144] - 2026-08-31

### Fixed

- Workspace setup no longer paints `Setup exited 1` over a live Claude turn. Setup still logs in the Setup panel; lastError is reserved for idle threads. Chat, sidebar, and board hide lastError while status is `running`.

## [0.1.143] - 2026-08-30

### Fixed

- Brightsy worktree chats seed from the last successful `summarize_context` tool plus every later turn, instead of a last-6-message cap. Sideboard `role: 'summary'` compaction is not the cutoff.

## [0.1.142] - 2026-08-30

### Fixed

- Disconnecting PostHog or Sentry now clears the stored host so `POSTHOG_HOST` / `SENTRY_URL` are not left in agent env.
- Linear and Slack browser sign-in no longer cancel when switching Settings sidebar items. Closing Settings still cancels an in-flight flow.
- Connect Cancel on Settings → Connectors closes the form after a token has been typed.
- Actions Mac pack raises the Node heap so `electron-vite` can finish on `macos-latest`. Re-pushing the same `v*` tag skips npm versions that are already published.

## [0.1.141] - 2026-08-29

### Added

- `/long-running` is a Sideboard product skill for every worktree agent (not only this repo). Fresh sessions get the detach-and-wait playbook; each turn repeats the helper path. Packaged apps ship `scripts/detached-job.js` next to Sideboard MCP.

## [0.1.140] - 2026-08-29

### Added

- Settings panels for Git, Issues, Remote (Slack), and Connectors (Vercel, Supabase, PostHog, Sentry). Default agent/model/effort lives at the top of Agents. Slack is Settings → Remote.
- **Install CLI** on Connectors when `vercel`, `supabase`, or `sentry-cli` is missing (`npm i -g`, Terminal fallback). Does not auto-install on Connect. PostHog stays HTTP-only.

### Changed

- Removed the Account settings panel. Settings opens on Agents. User-facing paths now say Settings → Git / Issues / Remote / Connectors.

### Fixed

- Chat tabs-bar token text matches the worktree hover card: muted billed `X tok`, no occupancy `/ 1M` ratio or warn/hot colors.
- Agent-message context ring stays a muted meter: billed-turn totals over 1M no longer paint a full red ring. Live elapsed time ticks even if `turn_started` is late.
- Chat tabs-bar again shows the fixed 1M context window (muted ring + `X / 1M`).
- Tabs-bar warn/hot colors follow going-forward occupancy (remaining transcript / last request), not billed chat totals.

## [0.1.139] - 2026-08-29

### Fixed

- Worktree agents no longer look like they “stopped mid-thought” when the parent archives them, or when the coordinator `force_stop`s to “resume.” Halt notices fire only for an unexpected in-flight death. A stale on-disk `agentPid` no longer SIGTERMs a live Cursor/Claude runner.

## [0.1.138] - 2026-08-29

### Fixed

- Chat tabs-bar meter shows next-request occupancy (with warn/hot colors), not the billed thread Σ.
- Orchestration `list_threads` / `get_thread` / `wait_for_turn` see live worktree status again (MCP no longer keeps a stale in-memory cache). `get_thread` lists child agents and last message text.

### Changed

- “Create a new release” always means Electron + build npms (human publishes) + README/marketing + commit/push + Fly deploy if the site changed.
- Marketing homepage: crop the board shot flush to the window and place the worktree-chat shot after the three pillars.

## [0.1.137] - 2026-08-29

Desktop pack only; superseded by 0.1.138.

## [0.1.136] - 2026-08-28

### Fixed

- After `ask_user`, the sent answer in the user bubble renders markdown.
- Create / Orchestration modal drops persist file bytes into `.context/attachments/` so the agent can Read them.
- When a worktree child dies or is stopped, the parent orchestration chat gets a follow-up and `wait_for_turn` no longer looks like success.
- Chat tool rows no longer show a clipped worktree-root path pill. Searches show the pattern instead of the folder.

### Changed

- Marketing homepage hero now shows the global board above the worktree-chat screenshot.

## [0.1.135] - 2026-08-27

### Fixed

- Archive confirm stays clickable while another worktree is tearing down. The processing pane is an Electron window-drag region; confirm modals are now `no-drag` so the click hits the button instead of moving the window.

## [0.1.134] - 2026-08-27

### Added

- AbleTime as an issue source via hosted MCP (Settings, create-from, `list_issues`).

### Fixed

- Fan-out across several worktrees no longer freezes sidebar and board clicks. Live streams stay off the shell; transcript reloads and git-diff polls are coalesced.
- Empty Home board no longer shows the kanban explainer.

## [0.1.133] - 2026-08-26

### Changed

- Left sidebar sort is a sort icon next to the Projects filter, instead of a labeled dropdown above Orchestration.

## [0.1.132] - 2026-08-26

### Added

- Home and the left sidebar can sort worktrees by **Created** (default), **Name**, or **Recent activity**. Created keeps the list still while agents run.
- Left sidebar nav (and the board page title) say **Board** instead of Home, with a three-column Kanban glyph.

### Fixed

- Composer auto-focus after a turn only runs in the open chat, and does not steal the caret from another field.
- Chat autocomplete and the Files tab no longer re-walk the worktree on every agent token (that was janking the UI while turns ran).
- Right sidebar **Open :port** (Run) opens the app in the default browser, not a Sideboard URL tab.

## [0.1.131] - 2026-08-26

### Fixed

- Queue: more than one follow-up can sit while a turn is running. **Send now** starts the next message immediately instead of waiting for unwind or a full refresh.
- Brightsy MCP: refresh the OAuth access token when expiry is missing or about to lapse, instead of prompting login again.
- Agent crashes: the orchestrator feeds the error back as a follow-up turn (all agents) so the run can recover the way Cursor does.

### Changed

- Queuing a follow-up no longer flips a live running thread to queued.
- Brightsy MCP injects `BRIGHTSY_REFRESH_TOKEN` so the host can refresh without a new login.

## [0.1.130] - 2026-08-26

### Fixed

- Linear `listIssues` no longer fails with `Query too complex`. The assigned-issues query dropped nested `team.states` and capped `labels` so it stays under Linear’s 10k/query cap.
- Create-from Linear defaults to **Assigned to me** (same as Conductor). **This cycle** remains as an optional tighter filter.

### Changed

- Worktree agents detach **any** long job and wait in slices (`scripts/detached-job.js` start / wait) so a new chat turn does not SIGTERM the process. `present_artifact` **`type=log`** appends new lines (`delta`) to the same pane — do not resend HTML. Mac pack/notarize uses the same tool.

## [0.1.128] - 2026-08-26

### Fixed

- Home Merged **Archive worktree** sits under the worktree name (full-width, no extra card), not beside the title and not on a nested chat.

## [0.1.127] - 2026-08-26

### Added

- Home **New orchestration** starts a Global orchestration chat (same as the sidebar Orchestration +).

### Changed

- Home / `list_board` show one card per worktree. Sibling chat tabs nest as inner cards (title, preview, Stop). More than three chats scroll inside the worktree card. Archive stays on the worktree.
- Default **Max concurrent agents** is 5 (was 3).
- Home / `list_board` columns are **New → Draft → Review → Merged** (no PR, draft PR, open PR, landed). Archive stays on Merged.
- Home Merged **Archive worktree** archives the checkout (every chat tab), not a single inner card.
- Home Kanban worktree cards use the same status icons as the left sidebar; nested chats keep status dots. Clicking the worktree wrapper opens that checkout.

### Fixed

- Sidebar multi-select ring uses the row border (not an outside outline) so the left/right edges are not clipped.
- Plan `ask_user` questions stay put after you answer in the picker or the normal composer — they no longer remount when the tool id is persisted.
- Desktop pack in a Sideboard worktree finds `@cursor/sdk` (stage from `packages/core`, not the repo root).

## [0.1.126] - 2026-08-25

### Added

- Orchestration MCP `list_board` / `start_board_card` — same Home Kanban as desktop (tickets, unmatched PRs, thread columns). Worktree MCP profile stays UI-only.
- Home / `list_board` ticket scope: Linear defaults to issues assigned to you in the current cycle; toggle All assigned. GitHub can filter Assigned to me.
- Home / `list_board` cache tickets and PRs for 15 minutes. Refresh or `list_board refresh=true` pulls Linear/GitHub again; threads stay live.
- Home / `list_board` show every worktree chat (sidebar Create, board Start, or orchestration `create_thread`). Orchestration chats stay in the sidebar.
- Home is a Kanban of worktree chats. Sidebar Create and `create_thread` put a card on Home. Columns are the path to merge: In Process (no open PR) → Review (open PR) → Merged. Archive removes the card to Settings → History. Queued/running stay on the card. Orchestration chats stay in the sidebar. Removed MCP `add_to_board` (it was a second create).
- Create (sidebar, `create_thread`, `start_board_card`) reuses a live worktree when the ticket, PR, or named branch is already checked out. Default-branch create still opens a new isolated worktree. `fork_worktree` / best-of-n still force a new checkout.
- Home cards: Archive only on Merged (same confirm as the sidebar; last tab tears down the worktree). Archived chats live in Settings → History, not on Home.

### Fixed

- Chat and Create composers focus after a file drop. The chat input also focuses when a running or queued turn ends.

## [0.1.125] - 2026-08-25

### Removed

- Sidebar Slack reply badges and all badge plumbing (`SlackReplyBadge`, IPC, unread state). Replies still poll in the main process and land in the posting chat with a follow-up turn.

## [0.1.124] - 2026-08-25

### Fixed

- `slack_post` reply watching polls with the bot token so bot↔user DM replies are visible (`channel_not_found` on the user token).
- **Settings → Advanced → Show cost (when available)** only displays provider-reported USD (no Cursor token estimates). Cursor turns still poll `agent.getUsage()` when the billing API is available for the account.

## [0.1.123] - 2026-08-24

### Changed

- Desktop GitHub release of the 0.1.122 Show cost + sidebar archive control work (fresh Mac DMG / zip).

## [0.1.122] - 2026-08-24

### Added

- **Settings → Advanced → Show cost** (off by default): provider-reported USD on message chips, the thread Σ total, and worktree hover spend. Tokens still show either way; Codex never reports USD.
- Cursor turns fold turn-scoped USD from `agent.getUsage()` after `run.wait()` when the stream is tokens-only.

### Fixed

- Sidebar archive control is the ▤ button only — no hover preview card.

## [0.1.121] - 2026-08-24

### Fixed

- Orchestrator `slack_post` replies start a follow-up turn on the posting chat. They stay information only (not commands, and they do not interrupt an in-flight turn the way Slack Listen inbound does).

## [0.1.120] - 2026-08-24

### Fixed

- Chat groups thinking and tool work that happen with no agent text between them into one timed “Worked” block, instead of a stack of empty Thought / Worked headers.

## [0.1.119] - 2026-08-24

### Changed

- Chat turns interleave thought, mid-turn text, tool work, and the outcome in chronological order, instead of collapsing all thinking and tools into one block above a single reply.

## [0.1.118] - 2026-08-23

### Fixed

- Concurrent Cursor chats no longer share one JSONL catalog. Each thread writes `cursor-sdk-store/threads/<threadId>/`, and a missing `Run … not found for agent …` row starts a fresh session instead of failing the turn.
- Running several agents at once no longer freezes board navigation. Live `*.live.json` sidecar writes no longer trigger a full thread-list reload, tool tails no longer re-parse every transcript on the main thread, and the chat UI paints stream tokens once per animation frame.

### Changed

- Expanded thinking shows the full stream in a scrollable pane (pinned to the latest line while it runs) instead of a 280-character tail.

## [0.1.117] - 2026-08-23

### Changed

- Chat only shows the live shell log after a command has been running for a few seconds. Short `ls` / `git status` calls stay a one-line row; click still opens the inspector.
- Streaming turns show the brand mark and bouncing dots from the moment you send, including the wait before the first token.
- Live Thinking / Working labels use a wave across the word; the duration sits next to them only after the turn finishes. A chevron appears on hover.
- Agent messages always show the elapsed-time chip in the footer again (`12s`), including while thinking/tools are visible.

## [0.1.116] - 2026-08-23

### Added

- Chat shows a Cursor-style live log under running shell tools. Codex streams `aggregated_output` while the command is in progress; Claude, Cursor, OpenCode, and Brightsy use the same pane when their CLI emits output (often when the command finishes). Click still opens the inspector.

### Changed

- Agents are told not to also call `present_schema` just to re-display a markdown table. If the user then asks for an editable / interactive table, `present_schema` is still the right tool.

## [0.1.115] - 2026-08-23

### Changed

- Chat turns follow Cursor’s layout: thinking is a collapsed “Thought briefly” line, the reply stays visible, and tools summarize in a muted footer (`Edited …, 1 search`) instead of a live activity ticker. Click a tool row or chip to open the inspector.

### Fixed

- Chat no longer repeats live activity as a second status line under a streaming turn (or in the turn header). The bubble keeps the previous mark + dots; MCP `wait_for_turn` still gets the richer snapshot.

## [0.1.114] - 2026-08-22

### Fixed

- Claude Code headless turns can poll background Agent/Task children: auto-approve `TaskOutput` / `TaskStop` / `EnterWorktree`, keep `system/task_*` as live progress instead of stealing `--resume`, and wait 2h (not 10m) for those children. Codex and OpenCode no longer treat nested/child start events as the parent session. `wait_for_turn` says when a child is still queued on the concurrency cap.
- Chat shows a live activity line under a streaming turn (current subagent / tool / wait), including Claude background Agent polls (`task_notification`) and queued-but-not-started children.

## [0.1.112] - 2026-08-22

### Fixed

- Agent turns raise V8 `--max-old-space-size` to 8 GiB via `NODE_OPTIONS` (Claude Code, Codex, OpenCode, Brightsy, Cursor, and injected Sideboard MCP). Large project folders were hitting the default JavaScript heap.
- V8 JavaScript-heap OOM on a live session is retried once with a fresh chat (same path as a dead runner). First-turn indexing OOM is not retried.

## [0.1.111] - 2026-08-22

### Fixed

- Queued follow-ups sit inside the composer (same width) on worktree, cowboy, and orchestration chats, including file/diff overlay, instead of a separate full-bleed dock the overlay could cover.
- Idle sends (agent not streaming, no follow-ups) paint in the transcript. The composer queue is only for messages waiting behind a live turn or parked after Stop.
- Cowboy chats no longer show a “Creating worktree” overlay while the first prompt is queued. Queued messages match user-bubble layout (radius, type size, wrapping).
- Packaged Cursor `uv_run` abort stacks from bundled official Node are no longer labeled as Homebrew libuv (`brew install node@22`). V8 JavaScript-heap OOM (common when the local agent indexes a large project folder) is summarized as such and is not retried.
- CJS core/MCP builds no longer warn on empty `import.meta` when lazily loading `better-sqlite3` or resolving bundled ripgrep.

## [0.1.110] - 2026-08-22

### Added

- Cursor Task / Agent subagent turns stream inner thinking and tools into the board (nested card under the parent tool), matching the Cursor app’s nested transcript more closely.
- Claude Code Task / Agent subagent messages with `parent_tool_use_id` nest the same way. Turns set `CLAUDE_CODE_FORWARD_SUBAGENT_TEXT` and auto-approve `Task` + `Agent`.
- Codex `spawn_agent` (`collab_tool_call`) is a subagent card; OpenCode `task` / `subtask_*` events nest when the CLI emits them.
- Cowboy mode: Settings → Advanced unlocks chats that work in the project folder on the default branch (off by default). New chat → ⋯ → Cowboy, or CLI `--cowboy` / MCP `create_thread cowboy=true`. Land is commit+push. Archive does not delete the folder.

### Changed

- Orchestration home with no chats uses the empty-chat layout (centered prompt) and a New chat button instead of a blank board list.

## [0.1.109] - 2026-08-21

### Changed

- Worktree Sideboard MCP lists only the five UI tools (`present_*` / `ask_user`). Slack, Linear, and `list_workspaces` / `list_threads` / `get_thread` stay on the orchestration profile so coding turns do not pay the fleet tools prefix.
- Transcript compaction no longer drops the CLI session (prompt cache) unless last-request occupancy is at least 750k tokens. The board still summarizes older turns for the UI and for a later seed.
- Orchestration per-turn reminder is identity only (thread id + parentThreadId). The fleet playbook stays in `AGENTS.md` / `CLAUDE.md`.
- Claude Code and OpenCode turns opt into a 1-hour prompt-cache TTL unless `FORCE_PROMPT_CACHING_5M` / `OPENCODE_ANTHROPIC_FORCE_PROMPT_CACHING_5M` is set.

### Fixed

- Slack `•` lists in the board render as markdown lists. Conversion used to run only when the reply had an `<https://…>` link, so a bullet run with no URL collapsed into one wrapped paragraph.

## [0.1.108] - 2026-08-21

### Changed

- Slack Listen long-turn placeholder is `Thinking…` (same as in-app agent thinking), not `Working…`. Live tool names still replace that text on edit.
- Worktree setup seeds `.claude/skills/review/SKILL.md` when missing (copies `.sideboard/review.md` if present). Review attaches that skill so agents can customize merge-readiness per repo. Sideboard does not auto-commit it. Worktree prompts say creating that skill is allowed; the ban is `.sideboard/skills/` only, not `.sideboard/review.md`.

### Fixed

- Packaged Cursor and MCP actually run on the bundled official Node 22. `isElectronLikeCommand` used to match any path under `Sideboard.app`, so `Contents/Resources/node/bin/node` was skipped and Homebrew Current + Cellar libuv kept crashing the runner.
- Orchestrator `lastError` prefers `Cursor run failed:` (Connection stalled) over the in-process “unresumable checkpoint — starting a new session” note. Empty stalled turns are retried once.

## [0.1.107] - 2026-08-21

### Fixed

- Context meter always treats the window as 1M tokens (occupancy / 1M). ~346k on Cursor is ~35%, not red.

## [0.1.106] - 2026-08-21

### Fixed

- Slack coordinator replies keep Slack line breaks in the board (single newlines and same-line PR-link runs), matching how Slack wraps them.

## [0.1.105] - 2026-08-21

### Fixed

- Slack coordinator replies that use mrkdwn links (`<url|label>`) render as markdown in the Sideboard board instead of raw angle-bracket markup. Slack posting is unchanged.

### Changed

- Docs site Repo config is four cards (Worktrees, Setup, Review, Process skills) instead of one packed paragraph.

## [0.1.104] - 2026-08-20

### Added

- Local scheduled tasks that trigger orchestration agents (Settings → Schedules, `sideboard schedule`, MCP `create_schedule`). A due job sends a prompt to a named Global chat or starts a new one. Overnight runs opt in via **Settings → Advanced → Caffeinate while schedules are enabled** (default off) or `set_caffeinate`.

## [0.1.103] - 2026-08-20

### Added

- Slack Listen posts one editable `Working…` message after ~20s on a long turn and `chat.update`s it from the live tool snapshot. The final answer (or an interrupt) replaces or deletes that placeholder so DMs are not silent until the coordinator finishes.

## [0.1.102] - 2026-08-20

### Fixed

- Slack Listen JSON-pings the hosted relay every 20s and reconnects on a missing pong. A quiet Fly/NAT drop used to leave the Mac thinking it was connected while `/health` showed `sessions: 0`, so DMs were skipped even with Sideboard open (including an empty board).

### Changed

- README and marketing-site hero screenshot refreshed (`sideboard-desktop-review-v5.png`, `site/desktop.png`) at native 2830×1600 PNG so it stays sharp on retina.

## [0.1.101] - 2026-08-20

### Changed

- Left sidebar rows use glyphs instead of color-only dots: spinner (running), clock (queued), alert (error), git-branch (uncommitted), outline circle (idle). Running/error win over git dirty.

### Fixed

- Several worktrees can be archived at once. Sibling chat tabs still tear down the checkout once; `git worktree add`/`remove` on the same repo wait in line so overlapping archives do not fail on `.git` locks. The sidebar shows an Archiving spinner on every in-flight row.
- Orchestration `wait_for_turn` returns within 45s with `stillRunning` and a live tools/thinking snapshot instead of hanging until the MCP client kills the tool (~60s). Coordinators loop wait; they must not ping a busy worktree.
- `listThreads` ignores `threads/<id>.live.json` sidecars. Listing them as threads made `get_thread` throw `startsWith` of undefined and crashed the orchestration turn on branch sync (`replace` of undefined).
- Queued Send now / Edit / Remove land on the first press (`pointerdown`). A wedged agent child after Stop no longer pins `drainQueue` — Send now always arms drain, and a live `agentPid` is SIGKILL’d after 2.5s so the next message is not a no-op.

## [0.1.100] - 2026-08-20

### Changed

- `@cursor/sdk` 1.0.26 → 1.0.28 (local tool allowlists, browser login, local usage; engines.node `>=22.13`).
- Packaged Sideboard.app ships official Node 22 LTS (`Contents/Resources/node/bin/node`) for Cursor and MCP. Homebrew Current + shared libuv is no longer the interpreter those extraResources trees run on. `better-sqlite3` is rebuilt against that bundled ABI.

### Fixed

- Cursor worktree turns prefer a probed even LTS Node (≥20) over Homebrew Current. Odd majors dynamically linked against Cellar `libuv` were aborting in `uv_run` / `SpinEventLoopInternal`; those stacks are summarized with an install hint instead of hex frames.
- Failed worktree turns (runner crashes, CLI errors) are written into the agent transcript and returned on `wait_for_turn` / `get_turn_result` (`lastError` + `text`) so the orchestrator can switch agent or tell the user instead of seeing an empty reply.
- A dead Node/Cursor runner with no assistant output is respawned once (same path as a stale session id). Credits, auth, and missing packages are not retried.

## [0.1.99] - 2026-08-20

### Fixed

- Orchestrator-spawned worktree chats (Cursor MCP `send_to_thread` while the board is open) run on the desktop host so thinking/tools stream in the UI. MCP no longer drains those queues in the stdio child (blank chat, Stop/Send now no-ops). Stop and Send now SIGTERM a live `agentPid` even when this process does not own the turn. Cursor local streams that stall after the last frame end after 3 minutes of silence instead of hanging `wait_for_turn`.

## [0.1.98] - 2026-08-19

### Fixed

- Slack Listen opens a new Global coordinator after you close every chat (or delete the Slack one). The previous inbound still posted `Thread is archived` / skipped the reply instead of retrying.

## [0.1.97] - 2026-08-19

### Fixed

- The agent message token chip no longer sums cache reads/writes from every tool round (a Slack “hi” looked like ~175k). It shows last-request context occupancy, matching the ring; billed totals stay in the tooltip.

## [0.1.96] - 2026-08-19

### Fixed

- Slack Listen creates a new coordinator chat after you archive or delete the previous one, instead of going silent (no reaction, no thread). The inbound “seen” reaction is 👀 (`eyes`) rather than 👍.
- After commit-and-push, a clean draft PR no longer stays on **Commit & push**. Unpushed is counted against `origin/<this-branch>` (thread worktrees often still track `main`). The Draft pill keeps the PR number (`#113 ↗ Draft`) instead of clipping it away.
- The right-sidebar **Review** control stays pinned at typical pane widths. Files / Changes / Checks labels shorten first so Review is not pushed off-screen.

### Changed

- The create / worktree loading overlay is a window-move surface on the frameless Mac app, so you can drag Sideboard while worktree creation is in progress.

## [0.1.95] - 2026-08-19

### Changed

- Slack follow-up DMs and @mentions interrupt the in-progress coordinator turn and start a new request instead of replying that Sideboard is busy. Send `stop` to cancel without a replacement prompt.

## [0.1.94] - 2026-08-19

### Fixed

- Packaged Sideboard MCP (and Cursor runtime) no longer crash on `execa` with `SyntaxError: Named export 'getStreamAsArray' not found`. Staging had flattened `get-stream@5` (CJS, from extract-zip) over `get-stream@9` (ESM, what execa needs). Duplicate versions are nested under the dependent, and the isolated pack check imports execa.

## [0.1.93] - 2026-08-19

### Fixed

- Packaged Sideboard MCP actually starts under system `node`. 0.1.92 shipped `sideboard-mcp` with `better-sqlite3` but not `@modelcontextprotocol/sdk` / `execa` / `zod` / `@cursor/sdk`, so Claude, Cursor, Codex, and OpenCode all failed live tool discovery (`ERR_MODULE_NOT_FOUND`). Staging now copies core's production dependency tree (same pattern as `cursor-runtime`) and the isolated pack check boots `run-stdio.js`. Cursor SDK / `~/.cursor/mcp.json` entries set `type: "stdio"`.

## [0.1.92] - 2026-08-19

### Fixed

- Packaged Cursor orchestration no longer reports Sideboard MCP as down. 0.1.91 still launched MCP via Electron-as-Node from `app.asar`, so Cursor's local agent failed live tool discovery (only `mcp_auth` remained). MCP is now the CLI under a real `node` (`Contents/Resources/sideboard-mcp` extraResources + Node-ABI `better-sqlite3`). Packaged Sideboard merges that same command into `~/.cursor/mcp.json` so Cursor IDE sees the same store (`~/Library/Application Support/sideboard`).
- The right sidebar PR pill and Checks tab now show CI status (passing / pending / failing) without requiring you to open the Checks tab first.
- Creating a workspace from a branch that already has a GitHub PR now attaches that PR (`#111` pill) instead of leaving **Create PR**. Create-from-branch still uses a `thread/*` worktree; Sideboard looks up the source branch’s open PR and the sidebar retries that head if `prUrl` was never stored.

## [0.1.91] - 2026-08-19

### Fixed

- Packaged Cursor turns load their ESM runner inside Sideboard.app. 0.1.90 shipped `cursor-runtime` with `@cursor/sdk` but not `execa` / `smol-toml` / SDK deps, so Node failed with `ERR_MODULE_NOT_FOUND` (`#cachedDefaultResolve`).
- Agents no longer open the `ask_user` composer picker for greetings, check-ins, or invented “what next?” menus. The tool is only for when work is blocked on a concrete multiple-choice.

## [0.1.90] - 2026-08-19

### Fixed

- Packaged Cursor turns no longer start nested Chromium (`HasCustomHostObject`). 0.1.89 still ran the Cursor SDK runner as Electron-as-Node, so Cursor spawned `.js` with `process.execPath` (Sideboard.app) and stripped `ELECTRON_RUN_AS_NODE`. The runner now ships next to the asar (`extraResources` `cursor-runtime`) and runs under a real `node`.
- Agents no longer get `GH_TOKEN` in their environment (Cursor treats that as leaking secrets; Codex's sandbox strips `*TOKEN*` and then `git`/`gh` hit Keychain). Sideboard warms GitHub auth once at app start into `~/.sideboard-git-auth/` and points `git`/`gh` at that store. MCP reuses the files so remote-desktop Keychain prompts do not repeat every turn.
- Packaged Cursor turns no longer dump `findFilesWithRipgrep` asar stacks as `lastError`. The runner pins `CURSOR_RIPGREP_PATH` at extraResources `@cursor/sdk-<plat>/bin/rg` (macOS cannot exec binaries from `app.asar`). `[resource_exhausted]` is shown as a short usage/rate-limit note.
- Codex workspace-write turns can `git commit` in linked worktrees. The sandbox mounts `.git` read-only unless `writable_roots` names the gitdir; Sideboard now passes the worktree gitdir plus the main repo `.git` (where `index.lock` actually lives).

## [0.1.89] - 2026-08-19

### Fixed

- Agent streaming no longer paints one word at a time. Consecutive stdout/thinking frames are coalesced in spawn (Claude `content_block_delta`, Cursor, Codex, OpenCode, Brightsy), and the orchestrator no longer re-reads the thread JSON on every token.

## [0.1.88] - 2026-08-18

### Fixed

- Cursor MCP no longer wraps real `node` in `/bin/sh` that exports `ELECTRON_RUN_AS_NODE`. That made Cursor's local agent treat Sideboard MCP as nested Electron and crash at the first tool call (`HasCustomHostObject`). Packaged Electron-as-Node MCP uses a wrapper script whose `command` is the `.sh` path, not `Sideboard.app`.

## [0.1.87] - 2026-08-18

### Changed

- New worktrees run a repo setup script when one exists: `[scripts] setup` in `.sideboard` / `.conductor` settings, then `.cursor/worktrees.json`, then conventional `script/setup` / `bin/setup` / `scripts/setup(.sh)`. Setup runs in the background in parallel with the first agent turn.

## [0.1.86] - 2026-08-17

### Fixed

- Cursor local runs no longer pin `wait_for_turn` on a wedged SDK session. `send({ local: { force: true } })` expires leftover RUNNING state, create/resume disable stall auto-retry (which can drop tool completions), and SIGTERM cancels the live run before exit.

## [0.1.85] - 2026-08-17

### Fixed

- Cursor turns recover from unresumable local sessions (`Corrupt local agent checkpoint` / missing root blob / `Agent … not found`) by starting a fresh SDK agent instead of failing the turn. Crash dumps from Cursor's minified local agent and nested Electron (`HasCustomHostObject`) no longer become the thread `lastError`. Injected Cursor MCP no longer puts `ELECTRON_RUN_AS_NODE` in spawn env (the `/bin/sh` wrapper still sets it) so Cursor's Electron host cannot re-attach crashpad to Sideboard.app.
- Cursor / Slack git no longer prompts for the macOS Keychain. Agents and injected MCP get `GH_TOKEN` plus HTTPS rewrite, an empty credential helper, and batch-mode SSH so unattended turns fail closed instead of waiting on a GUI dialog.
- Codex workspace-write turns keep `GH_TOKEN` / `GIT_CONFIG_*` inside the sandbox (`shell_environment_policy`) and allow network so `git`/`gh` do not fall back to Keychain. Setup and run scripts get the same non-interactive git env.

## [0.1.83] - 2026-08-17

### Changed

- Worktree and orchestration agents can call MCP `ask_user` in any mode (not only Plan) when the user should pick from predefined options. The composer picker is the same UI as plan-mode questions. First-turn and per-turn prompts, plus the tool description, say to use it instead of plain chat bullets.

### Fixed

- Cursor turns (Grok and other Cursor models) no longer crash injected Sideboard MCP at startup (`HasCustomHostObject` / `ElectronInitializeICUandStartNode`). Cursor's local agent is itself Electron and was re-attaching crashpad env when spawning Electron-as-Node; MCP and the Cursor runner now unset `ELECTRON_*` / `CHROME_*` immediately before exec.
- Right sidebar PR pill and left-sidebar worktree hover show merge conflicts / behind-base against the default branch. A failed landing merge offers **Fix merge conflicts**, which asks the worktree agent to merge the remote base, resolve conflicts, then commit and push (Conductor’s phrasing).

## [0.1.82] - 2026-08-16

### Added

- Recurring process guides go in `.claude/skills/<name>/SKILL.md` so Claude Code and `attach` see them without Sideboard. Worktree and orchestrator prompts, plus the stock Review template, say not to write new skills under `.sideboard/skills`.
- `/graph-engineering` (`.claude/skills/graph-engineering/SKILL.md`, Cursor symlink) — judge-first, disk state, growing rulebook. `AGENTS.md` points at it.
- Marketing site and docs cover portable process skills (homepage compare table, `/docs/` repo config + guide card).

### Changed

- Orchestrators may tell a worktree agent to merge a GitHub PR (`ask_git` merge / “Merge PR.”) only when the user explicitly asked — not as a default “when ready” step.

### Fixed

- Agent turns and Cursor's local runner strip inherited `ELECTRON_*` / `CHROME_*` from the host Sideboard.app. Nested Electron (Claude Code, Cursor agent, MCP via Electron-as-Node) was crashing at startup (`HasCustomHostObject` / `ElectronInitializeICUandStartNode`). Run scripts already stripped these; spawn did not.
- Desktop renderer loads the stock Review template via a Vite alias instead of the `@sideboard-ai/core` barrel, so the Mac build no longer tries to bundle Node `fs`.

## [0.1.81] - 2026-08-16

Signed Mac desktop of 0.1.80.

## [0.1.80] - 2026-08-16

### Added

- Public Slack landing, privacy policy, and support pages at `/slack/`, `/privacy/`, `/support/` on www.sideboard.cloud

### Changed

- Mac desktop ships Apple Silicon (arm64) only; Intel (x64) DMG/zip dropped from the electron-builder targets
- Orchestration first-turn prompt is audience + workspace inventory only; fleet playbook stays in `AGENTS.md` / `CLAUDE.md`

### Fixed

- Codex token badge no longer double-counts cache reads (`cached_input_tokens` is already inside Codex `input_tokens`) or reasoning (`reasoning_output_tokens` is already inside `output_tokens`)
- Brightsy token badge no longer double-counts `prompt_tokens_details.cached_tokens` (same OpenAI-shaped usage as Codex)
- Identical `AGENTS.md` / `CLAUDE.md` bodies are ingested once

## [0.1.79] - 2026-08-14

### Added

- Static marketing site (`site/index.html`, `site/docs/index.html`) at https://www.sideboard.cloud, served by the Slack relay Fly app. `relay.sideboard.cloud` stays Slack + `/health`.
- Account → GitHub git-auth modes: auto / gh / SSH / PAT (no third-party GitHub App), so agents and remotes use the same path

### Fixed

- Creating a worktree keeps the same processing overlay as archive until the first chat message appears, so the new chat no longer looks empty (as if you need to retype).
- `git push` from the desktop and worktree agents falls back to HTTPS via `gh` when the SSH agent is missing (same path fetch already used). Sidebar Create PR / Commit & push run that push themselves when the tree is clean.
- Nested Electron/Play launches strip inherited `ELECTRON_*` / `CHROME_*` so this repo's desktop `dev` does not kill the child GPU process

## [0.1.78] - 2026-08-14

Fresh signed Mac desktop and npm packages of current main (Linear MCP write tools, awake wordmark badge).

## [0.1.77] - 2026-08-14

### Added

- MCP Linear ticket tools: `linear_list_teams`, `linear_get_issue`, `linear_create_issue`, `linear_update_issue`, `linear_comment` (Account OAuth). Reconnect Linear if you connected before write access.
- Awake badge next to the Sideboard wordmark when caffeinate is on (chat hold or Settings)

### Changed

- Linear OAuth requests `read,write`. Desktop Connect uses Chromium networking so VPNs/proxies that break Node `fetch` still reach `api.linear.app`.

## [0.1.76] - 2026-08-14

### Added

- Orchestration chats show an **awake** chip on the tab while caffeinate is on (chat hold or Settings). The Mac dock and menu bar show a yellow status dot.
- Repo `AGENTS.md` / `CLAUDE.md` point at `docs/system/` for agents working on this codebase.

## [0.1.75] - 2026-08-14

### Changed

- Slack **Add via browser** exchanges the OAuth code on the hosted relay. The Slack client secret is no longer in git or the desktop app (set `SIDEBOARD_SLACK_CLIENT_SECRET` on the relay).
- Hosted relay hostname is `relay.sideboard.cloud` with Slack under `/slack/…` (OAuth `https://relay.sideboard.cloud/slack/callback`, desktop `wss://relay.sideboard.cloud/slack/desktop`).

### Fixed

- Slack Listen actually registers this Mac on the relay (Node `ws` DNS lookup now returns the address list Happy Eyeballs expects), so DMs and @mentions reach Sideboard
- Orchestration `set_caffeinate` hold is released when that chat is closed/archived (and when Sideboard quits), so a self-caffeinated coordinator cannot leave the Mac awake
- Queued-message Send now / Edit / Remove buttons work on the first click (composer collapse no longer steals the mouseup)

## [0.1.74] - 2026-08-13

### Added

- Orchestration MCP `ask_git` — tell a worktree agent to commit & push, open a draft PR, resolve conflicts, or merge. The worktree agent runs git/gh; the orchestrator only queues the prompt.

### Changed

- Orchestrators may ask a worktree agent to commit, push, and merge (`ask_git` / `send_to_thread`); they do not merge themselves. `confirm_land` and `purge_thread` stay human-only

### Fixed

- Context meter uses the last API request’s prompt size (input + cache), not billed tokens summed across every tool round in the turn
- Right sidebar git button shows **Merge** (not **Commit & push**) when the working tree is clean: the Changes list vs trunk is not treated as local dirt
- Archive/git hover cards wrap long PR titles instead of stacking them on one line

## [0.1.73] - 2026-08-13

### Added

- Orchestrator Slack outreach: when `slack_post` messages someone else, their reply is relayed into that orchestration chat (and FYI’d back to your Slack thread if you were talking there). It is information only — it does not start a turn or count as a command. The next user turn includes those replies in the prompt so resume still sees “Sean said …”.

## [0.1.72] - 2026-08-13

### Added

- Slack **Add via browser**, Linear **Connect via browser**, and agent **Log in** have Cancel (closing the browser/Terminal no longer leaves Settings hung)

### Changed

- Slack OAuth redirect is HTTPS (`https://slack-relay.sideboard.cloud/callback`) so the app can be publicly distributed; the relay bounces to localhost
- Slack settings note that the install page stays on the app’s home workspace (Brightsy) until Public Distribution is on

## [0.1.71] - 2026-08-13

### Added

- Context meter (circular fill) next to the token counter — latest-turn context vs estimated model window
- Slack orchestrator replies: use Slack mrkdwn (`*bold*`, not `**markdown**`) — formatting guide in the Slack audience prompt and every Slack inbound turn

### Fixed

- Slack relay: tolerate older relay `registered` / `event` payloads; fall through if `claim_ok` never arrives

## [0.1.70] - 2026-08-13

### Added

- PR pill, git hover card, Checks, and stack map show **Queued** when the connected GitHub PR is in a merge queue (`isInMergeQueue`)
- Slack workspaces connector (Account settings): store N team tokens, MCP `list_teams` plus `slack_list_channels` / `slack_search` / `slack_read` / `slack_post`
- Slack Listen via the official Sideboard app + hosted relay: DMs and @mentions route to the Global orchestrator; each Mac is a named destination (`Personal` / `Work`); address with `work:` / `personal:` (case-insensitive); replies are signed with that name so you can tell which Mac answered
- Sidebar badge when someone replies in Slack to a message Sideboard posted (`slack_post`); click opens that thread. Their reply does not drive this Mac.
- Orchestration MCP `set_caffeinate` — keep this Mac awake across Slack / away-from-keyboard turns; turn off when the user says they are done

### Changed

- Linear Account connection uses browser OAuth (PKCE) instead of requiring a personal API key. Paste-a-key still works as a fallback. `sideboard linear login` / `disconnect`
- Diff view no longer shows a loading preloader; the patch appears when git is done

## [0.1.68] - 2026-08-12

### Changed

- Opening a file in Changes Diff is a single `git diff --no-ext-diff` for that path (no merge-base round-trip, untracked walk, or external diff tool)
- Changes file list paints tracked files first, then badges and untracked paths
- Git commands used for diffs run with `--no-pager` so a configured pager cannot stall the panel

## [0.1.67] - 2026-08-12

### Added

- Detect Conductor-bundled Claude/Codex at `~/Library/Application Support/com.conductor.app/bin` (fallback after Homebrew/npm)

### Changed

- **Inject Brightsy MCP on Claude, Codex, and OpenCode** lives in Settings → Advanced (not Agents → Brightsy); still off by default
- Install skips `npm i -g` when the CLI is already on PATH, including Conductor’s copy
- Agent Log in polls until auth is detected instead of returning as soon as Terminal opens

## [0.1.66] - 2026-08-12

Desktop GitHub release of the 0.1.65 Brightsy MCP gating (fresh npm + Mac DMGs).

## [0.1.65] - 2026-08-12

### Added

- Settings → Agents toggle **Inject Brightsy MCP on worktree agents** (off by default). When on, Claude / Codex / Cursor / OpenCode worktree chats always get Brightsy MCP if logged in

### Changed

- Worktree agents no longer inject the full Brightsy MCP catalog on every turn. They get it when the user names Brightsy (“use Brightsy to…”), after the thread already used it or opened a Brightsy CMS pane, or when the setting above is on. Orchestration chats still get it whenever logged in

## [0.1.64] - 2026-08-12

### Changed

- Worktree agent turns inject a UI-only Sideboard MCP (present_artifact / schema / files / plan, ask_user) instead of the full 35-tool fleet catalog
- Codex, OpenCode, and Cursor resume omit the worktree/artifact/AGENTS.md prefix (same as Claude `--resume`)
- `present_*` MCP tool results return id + ok only — document/schema bodies stay on the tool input so they are not billed twice

## [0.1.63] - 2026-08-12

### Added

- Custom executable path overrides for Codex, OpenCode, and Brightsy (Settings → Agents), matching Claude Code
- IPC helpers to browse / resolve system CLI binaries for all supported agents

### Fixed

- Codex (and other npm-global CLIs) login/install Terminal windows now use an absolute binary path and export Electron’s PATH, so `codex login` works when Terminal’s shell PATH lacks the npm global bin

### Changed

- Right-sidebar header tints for all PR states (open / draft / review / conflicts / closed / merged), not only merged
- Left sidebar no longer fills merged worktree rows purple (PR state color stays on the hover-card button)

## [0.1.62] - 2026-08-12

### Added

- Conductor-style merged PR UX: purple sidebar rows + purple right-sidebar header, cached `prState`, and light follow of open PRs (focus + every 60s)
- Optional **Auto-archive on merge** (Settings → Advanced; **off by default**)
- Worktree hover card shows live GitHub PR lifecycle (`#N` + Open / Draft / Merged / review state) with the same Create PR button shape

### Changed

- Right-sidebar header is shorter; PR control matches Archive / Continue button height and corner radius

## [0.1.61] - 2026-08-12

### Fixed

- Orchestration `create_thread` cap no longer counts archived/deleted children — clearing tabs frees slots again

## [0.1.60] - 2026-08-12

Rebuild + release of the 0.1.59 orchestration MCP / Codex fixes (fresh npm + desktop artifacts).

## [0.1.59] - 2026-08-12

### Fixed

- Orchestration MCP always inherits `SIDEBOARD_APP_DATA` (Claude / Cursor / Codex / OpenCode) so `create_thread` writes into the same store as desktop `pnpm dev` (`.sideboard/dev-app-data`) instead of a separate `~/Library/.../sideboard` tree children never appear in
- Codex orchestration: `--skip-git-repo-check`, `approval_policy=never` (no rejected `--ask-for-approval`), non-blocking detect (no nested `codex login` / `mcp list`), and injected `SIDEBOARD_ORCHESTRATOR_THREAD_ID` so inventing stale `parentThreadId`s cannot hang or mis-nest children
- `create_thread` no longer remaps unknown parents onto a random live orchestration chat; bind via env / a real parent id only
- Coordinator `AGENTS.md` / `CLAUDE.md` embed the orchestration thread id and keep it across reconcile rewrites; turn reminders tell agents to omit or pass that id
- Git worktree create / fetch timeouts so a stuck fetch cannot pin MCP stdio forever; `create_thread` hard timeout (90s)
- Nested Codex-under-Codex from `create_thread` is coerced to a non-Codex Account default agent

### Changed

- Review sends **Review changes in this workspace.** (was **Review.**)
- Left sidebar: hovering a worktree row opens the git status hover card; edit (✎) icon removed
- Narrow composer toolbars hide chip labels (icons only) so model / effort / Plan stay usable in skinny panes

## [0.1.58] - 2026-08-11

Desktop GitHub release only (npm stayed at 0.1.57). Functional fixes above ship in **0.1.59**.

## [0.1.57] - 2026-08-11

### Fixed

- MCP-created threads no longer stall in `queued` after the MCP stdio child exits: desktop adopts persisted queues from the thread-store watcher; MCP startup no longer drains the whole fleet into short-lived processes
- Clear dead `agentPid` / heal empty `queued` status so drain cannot pin forever

## [0.1.56] - 2026-08-11

### Fixed

- Archiving the last worktree no longer removes the project from the sidebar; projects stay registered until explicitly removed
- Workspace discovery again includes archived threads (explicit removals still stick via `removed-workspaces.json`)

### Changed

- Deleting/archiving a worktree is non-blocking: the confirm dialog closes immediately and progress shows in the chat empty pane (same pattern as create)

## [0.1.55] - 2026-08-11

### Fixed

- Cloud orchestrator and MCP-spawned worktrees now use Account default agent, model, effort, and fast (Settings → Default agent, model & effort) instead of hard-coding Claude / Auto
- `create_thread` agent/model are optional; omitting them applies Account defaults (tool + coordinator prompts document the current defaults)

### Changed

- Cloud connect coordinator follows the Account default agent when it can orchestrate (Claude / Cursor / Codex / OpenCode); the Brightsy-only fallback picker remains for when the default is Brightsy
- New threads created via `createThread` / `createGlobalChat` fill omitted model/effort/fast from Account defaults

## [0.1.54] - 2026-08-10

### Fixed

- Cursor MCP `present_artifact` / present_* tools now show in chat and open the side column (normalize nested `mcp` tool calls + unwrap result envelopes)
- OpenCode no longer drops text/tools/usage when `sessionID` is present on every event; tool calls read `part.state.input` / `output`
- Codex maps `mcp_tool_call` items into tool chips / artifacts and auto-approves injected MCP tools in headless exec
- Schema/files pane extractors accept Cursor-style nested MCP payloads

### Changed

- README hero screenshot refreshed (`sideboard-desktop-review-v4.png`)

## [0.1.53] - 2026-08-10

### Added

- Markdown table repair for common agent mistakes (short `|---|` delimiters expanded to match header columns)

### Fixed

- Cursor follow-ups no longer fail with “already has active run”: stale SDK runs are cancelled and the send is retried
- OpenCode no longer auto-adopts another chat’s session in the same worktree; invalid Claude/Codex/OpenCode resume clears `sessionId` and retries once with a seeded fresh session

### Changed

- Creating a worktree is non-blocking: the create dialog closes immediately and progress shows in the chat empty state above “What are you working on?”; setup continues in the background after the worktree exists

## [0.1.52] - 2026-08-10

### Added

- GitHub PR stacks (first-class): `gh stack` wrappers, one worktree per layer, right-sidebar stack map (open layer / open all / add layer), merge via `gh stack merge`, MCP `get_pr_stack` / `open_pr_stack_layers` / `add_stack_layer` / `create_pr_stack`
- Plan mode clarifying questions: agents call Sideboard MCP `ask_user` (or Claude `AskUserQuestion`); Conductor-style composer UI with numbered options, **Other…**, pagination, and dismiss. Agents explain option tradeoffs in chat first; Sideboard also mirrors questions + option descriptions in the transcript
- Plan ready actions: **Copy**, **Hand off** (fork chat + implement), and **Approve** (⌘⇧↵) in the composer when the plan is ready — optional composer notes are included; the plan markdown in chat is presentation-only
- Plan mode writes `.context/attachments/plan.md` via MCP `present_plan` and shows the plan markdown in chat for approval (shared across forked chat tabs in the same worktree)
- Sidebar worktree row actions (Conductor-style): archive + edit icons on row hover; each opens a hover card — archive confirms removal, edit shows git `+N −M` / clean plus Create PR / Open PR

### Changed

- Workspace-local scratch (plans, composer drops, local Review seed) moves to `.context/attachments/` (Conductor-style); committed Sideboard config stays under `.sideboard/` (`settings.toml`, `review.md`). Legacy `.sideboard/attachments/` still readable
- Right sidebar: when a PR has merge conflicts, the pill shows **Merge conflicts** and the primary button becomes **Resolve** (queues merging the PR base into the branch)
- New worktrees always run setup via Orchestrator `runSetup` (sidebar Setup tab events) after create / fork / stack layer open
- Release workflow triggers only on `v*` tags (no more empty failing Release runs on every branch push)

### Removed

- Composer “Plan mode stays on…” banner (redundant with the plan-mode chip)

## [0.1.51] - 2026-08-10

### Fixed

- Creating a PR worktree from the orchestration agent no longer fails when the GUI app lacks SSH keys: PR head fetch falls back to HTTPS authenticated with `gh auth token`
- Closing the last orchestration (or worktree) chat tab returns to the board instead of leaving the archived chat open in the pane
- PR review worktrees show **Merge** (not **Commit & push**) when the only local dirt is Sideboard `.sideboard/attachments` scratch from Review

## [0.1.50] - 2026-08-10

### Fixed

- Right sidebar git button refreshes after a worktree turn finishes (including sibling chats) and re-fetches the remote tip so **Commit & push** flips to **Merge** once the branch is clean and pushed
- Right sidebar is keyed to the active worktree and ignores stale diff/PR results from a previous worktree

## [0.1.49] - 2026-08-10

### Added

- Sidebar highlights worktree / orchestration rows when an agent turn finishes while that row isn’t open, until you click in
- Per-repo Review guidelines via committed `.sideboard/review.md` (preferred over local attachments scratch)

### Changed

- Orchestration (global) dashboard card titles and message previews use the same chat type scale as thread chat

### Fixed

- Review button again attaches guidelines and sends the short **Review.** message (not a long user prompt)

## [0.1.48] - 2026-08-09

### Added

- Sent user messages keep attachment chips / image thumbnails in chat history

### Changed

- Chat message type size bumped for readability (closer to Cursor)

## [0.1.47] - 2026-08-09

### Fixed

- Desktop 0.1.46 would not launch: asar packing raced with MCP bin shebang rewriting and corrupted `package.json` — shebang is now emitted by tsup at build time; release verifies asar health
- README: how to connect Sideboard MCP from Claude Code, Cursor, Codex, and OpenCode

## [0.1.46] - 2026-08-09

### Changed

- Orchestrators must use MCP-capable agents only (Claude, Cursor, Codex, OpenCode) — Brightsy can still run as a worktree agent but cannot be selected as an orchestrator or quota-fallback agent

### Fixed

- Cursor, Codex, and OpenCode turns now inject Sideboard MCP (and Brightsy when logged in), matching Claude — orchestration no longer falls back to the CLI for fleet tools
- Brightsy CLI still has no local MCP injection hook (`brightsy chat` has no MCP flags); use Claude / Cursor / Codex / OpenCode for Sideboard MCP fleet control

## [0.1.45] - 2026-08-09

### Added

- MCP `list_models` — list models per agent when pinning a specific model (default remains Auto)
- MCP `fork_worktree` / `fork_chat` — fork a worktree chat into a new worktree or same-worktree tab (optional `agent`; `model` only when needed — otherwise Auto); `fork_chat` also forks Global orchestration chats (for remote coordinators continuing after session limits)
- Orchestration session-limit failover — on provider session/usage limit, auto-continue on another agent (Auto) or wait until reset (Settings → Advanced)

### Fixed

- Session/rate-limit failures show in the agent bubble without a redundant `exit 1` footer (orchestrator and worktree)

## [0.1.44] - 2026-08-09

### Added

- MCP `request_review` — orchestration agents can start a merge-readiness Review on a worktree thread (same as the desktop Review button)

### Fixed

- HTML artifact preview no longer goes white when clicking links (external links open outside the iframe)

## [0.1.43] - 2026-08-08

### Added

- Conductor-style thinking **effort** with 5 levels (`low` / `medium` / `high` / `xhigh` / `max`) on composer, agent picker, and Settings → Account defaults (agent → effort → plan)
- Click the composer effort chip to pick a level (no model modal); effort in the agent picker applies immediately

### Changed

- Settings opens on the Account tab by default
- Create modal Plan chip shows the **Plan** label beside the icon (same as thread composer)

### Fixed

- Renderer white screen from importing Node-backed `@sideboard-ai/core` values into the UI (effort helpers stay local)

## [0.1.42] - 2026-08-08

### Changed

- Review request instructions require an explicit merge-readiness recommendation (Approve / Approve with nits / Request changes), not findings alone
- Opening an artifact / schema / files panel no longer closes the right sidebar
- Review no longer auto-creates or attaches `Review request.md`; customize guidelines is opt-in from the Review menu
- Git sidebar actions send short chat prompts (`Commit and push.`, `Commit, push, and open a draft PR.`, …); the worktree core prompt expands them

## [0.1.41] - 2026-08-08

### Fixed

- Orchestration chat layout keeps the Queued dock + composer in view; fleet bar shows coordinator/child queue counts
- Review opens a new chat tab instead of sending into the current one
- Cursor `Agent … not found` on resume starts a fresh session instead of failing with exit 1

## [0.1.40] - 2026-08-08

### Fixed

- Orchestration turns no longer get false `Process died (reconciled on startup)` when Sideboard MCP (or other helpers) reconcile mid-turn
- Cursor orchestration `exit 1` with an empty reply: recover the finished cloud run from the local SDK store when the runner drops mid-stream
- Follow-ups on a live agent (including orchestration / Cursor) stay in the message queue until the turn actually finishes, instead of overlapping

## [0.1.39] - 2026-08-08

### Added

- Large composer pastes become `Pasted text #N.txt` file attachments instead of flooding the input

### Changed

- Attachment chips, composer focus, and chat table/streaming accents are quieter; user messages use the same accent family as Draft / Archive

### Fixed

- Tool chips no longer show fake `+/-` counts from JSON numbers in MCP tool results
- Settings and other modals no longer sit behind the message composer

## [0.1.38] - 2026-08-08

### Fixed

- Cursor agent turns in the packaged desktop app no longer fail with `MODULE_NOT_FOUND` when spawning the SDK runner from `app.asar` via system Node

## [0.1.37] - 2026-08-08

### Fixed

- Creating a worktree from a GitHub PR no longer fails with `invalid reference: sideboard-pr-N` when the PR head fetch previously failed silently

## [0.1.36] - 2026-08-08

### Added

- Settings → Account default agent and model for Create and new chat tabs

### Changed

- Run script Configure opens `.sideboard` / `.conductor` settings in Sideboard file tabs instead of an external editor

## [0.1.35] - 2026-08-08

### Changed

- Right sidebar open/closed and width, plus artifact column width, are remembered per worktree
- Right sidebar git/action labels stay text until the pane is genuinely narrow (compact below 280px)

## [0.1.34] - 2026-08-08

### Changed

- Right sidebar open/closed state is remembered per workspace (repo), falling back to the last global preference

## [0.1.33] - 2026-08-08

### Fixed

- Agent failures (Claude session limits, auth, credits, Codex/OpenCode/Brightsy/Cursor errors) now surface readable `lastError` text instead of bare `exit 1` / `[object Object]`
- Streaming in one chat no longer scrolls other chats in the workspace to the bottom
- Desktop Stop preserves the message queue and kills run-script process groups (Electron children no longer orphan)

### Added

- Queue editing / send-now controls; queued messages docked above the composer
- Per-thread panel isolation for right-column / artifact state
- Orchestration chats send the goal as the first turn; archive-all from the sidebar

### Changed

- Chat typography closer to Cursor (brighter text, 14px body)
- Right sidebar refreshes diff / PR meta when a turn finishes

## [0.1.0]

- Initial private pre-release (CLI, MCP, desktop board, agent adapters)

## Docs / process (ongoing)

### Added

- Contributing guide, agent adapter docs, remote integration docs, compare notes
- CI workflow (core/CLI build + typecheck + test + CLI smoke; desktop typecheck)
- Security policy
