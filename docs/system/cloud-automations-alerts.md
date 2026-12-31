# Cloud automations: alerts, history and a dead watch

What happens after an automation runs in the person's cloud (most of it is a command automation's; a prompt run's is [below](#prompt-runs)). All of it needs a host that [lists `automations`](cloud-automations-run.md#one-switch). Code: `cloud/host/host-automation-alerts.ts`, `host-alert-times.ts` (when a watch is due), `host-alert-store.ts`, `host-alert-ops.ts`, `relay/deadman.ts`, `cloud/client/alerts-client.ts`, `cloud/automation/mac-alerts.ts`, `alert-wire.ts`, `apps/mobile/phone-cloud-automations.ts`. Who fires what: [cloud-automations-claims.md](cloud-automations-claims.md). The pushes: [cloud-push.md](cloud-push.md).

## The host raises, not a model

A run that is not quiet becomes one stored alert per occurrence, pushed once with a fixed sentence, before any model reads it. A model's report and its actions are added to that alert afterwards. Where there is no report, the alert says [why](cloud-automations-responder.md#no-response) and the push is one of a few fixed sentences.

| Entry point | Who calls it |
|---|---|
| `onRunEnded(host, {grant, occurrence, result, reason, report?})` | The [run path](cloud-automations-run.md#when-a-run-ends-or-never-ran), for a cloud run, before its state is kept: a throw is retried. `result` null: it never ran, and `reason` says why. The same occurrence told again is ignored unless it has more to say (a result where there was none, or one that is not quiet after a quiet one). Nothing is pushed until the alert is saved, so a failing disk does not push on every try, and words written for a list that could not be saved are removed. Returns the alert's id |
| `onAutomationOutcome(host, outcome)` | The claims: a run that counted, on either side, and a lost run that may not be repeated. That word of a lost run is the only one the person gets, so one the list cannot take is kept (ids and times, `automation-lost.json`) and tried at each tick |
| `responderHooks(host, alertId)` | Give to `createResponder`: each new record lands on the card and pushes once, by record id. Refusals are not listed or pushed |
| `addReport(host, alertId, report or null)` | The [responder's call](cloud-automations-responder.md#after-a-run) |

## Prompt runs

Raised by `host-prompt-automation-report.ts` from what the run left, never from the agent's reply ([cloud-automations-prompts.md](cloud-automations-prompts.md#what-a-run-tells)). A question the run asks pushes as any cloud chat's does.

| Alert | When | Again |
|---|---|---|
| A finding | The command's output is not quiet, or the run posted to its chat | Each run |
| The run's last words | The run did not end quietly and nothing else of it was pushed, with or without an approved command | Each run |
| Its command failed | The approved command did not succeed. The run does not count, so no `did not run` alert is raised beside it | Once a day for the same output |
| Did not run | As above, and where the approved command never ran or its output could not be read | Once a day for the same reason |
| What it left could not be read | `run-return` failed, where it may have held what the turn's end does not tell (a post, a command's output, state, files not found) and nothing else of the run says so | Each run |
| Could not find files | The run looked under the Mac's home for paths that are not there | Daily, while it happens |
| Post not answered | The turn that answers a run's post failed or ran out of time | Daily, while it happens |

**Every finding reaches the phone** (owner decision). A run is quiet only by the rule that brings its chat home quietly (`quietRun`): its turn ended well, it presented nothing, and its whole reply is `OK`. Anything else it wrote counts, a sentence before a tool call too, so a job that should stay silent has to ask for a bare `OK`. The workspace judges it as the turn ends: the end event carries `loud` (`words` or `none`, absent when quiet), so the judgment does not depend on what comes back after, and `run-return` carries the words. A failed turn is told as a failure; its reply is told too only where it is more than `OK`. A run cut off before its turn ended has no last words and is told as a failure alone. The words are told only where the run pushed nothing else: not beside a finding, a post, missing files, unkept state or its own `did not run`. So a run that fails the same way each time and writes a reply pushes each time, though `did not run` is said once a day. A run the host stopped waiting on for an answer has had the question's push; what it says once answered is in its chat and has no push of its own.

**An unreadable return is not an empty one.** A run that posts, or keeps state, or runs a command leaves things only `run-return` holds. When it cannot be taken: a counted run with a command fails (`did not run`); one that keeps state says so (`did not keep its state`, daily); and any other that posts, or was given files, raises its own alert. Where a run posts, the state's daily alert does not stand in for it, since each lost post is its own finding. A run with no post, command, state or files stays silent when quiet: its turn's end already said so.

**Run history.** A run that found something (a finding, a failing command, its last words or an unreadable return) is not quiet there, and its row leads to the alert, whichever of the two was made first.

State not kept says why the workspace could not collect it. **Behind your Mac** also covers a prompt automation: after 5 minutes of the Mac having newer files than the host holds, or a change that waits for the person's approval (`prompt-seen` with `unapproved`). Stopped is the same watch: a run whose command failed does not count towards it.

## The watch

Looked at each minute while the host is serving. The host writes down when it last looked; after a start or a hold, and after any gap over five minutes, the time since is taken off each watch. Restarts alone take off nothing more, so they cannot keep a stopped watch quiet. A new schedule (a one-time job approved with another time) starts the watch again.

| Alert | When | Again |
|---|---|---|
| Stopped | Nothing counted for three intervals, 15 minutes at least (a one-time job: 15 minutes past due). At once when a run is refused for a budget or spend limit | Daily, until a run counts |
| Behind your Mac | The Mac's newest files have not arrived for 5 minutes | Daily, while behind |
| Behind your Mac | At once when the newest files are here and did not work: they failed their test run, or were refused and gave way to the version before | Daily, while behind |
| New version | A new version passed its test run and is what runs, under the same approval. Names the changed source files | Once per version |
| State not kept | A run counted and its state could not be kept, so the next starts from the older one. An ordinary alert, with why | Daily, while it happens |

A paused automation is not watched. New files are [tested at the next firing](cloud-automations-run.md#new-versions), so a new version is news only then, and the first version under an approval is not.

The budget refusal is recognised by the words of `reason`: a run's end has no code for it.

## A host that is gone

A dead host cannot push, so the relay does. A serving host with a watched automation tells the relay to expect it again within 15 minutes, each minute (`cloud_deadline`, to a relay that says `cloud-alerts`). Past that the relay pushes "Your cloud missed an automation check", then daily, at most 14 times. Deadlines are in the relay database, so a redeploy loses none; after a start an overdue one waits 5 minutes for its host. What ends this watch, and when the phones are told, is in [relay-account-events.md](relay-account-events.md#a-cloud-host-that-leaves). A held host says nothing about deadlines, so a held host is also reported this way, beside its own `waiting` push.

The Mac does not send deadlines. A Mac that is on and has not reached its cloud for 15 minutes shows its own notification, then daily. A wake starts those 15 minutes again. It says when automations may be [held on this Mac too](cloud-automations-claims.md), and nothing once the host is locked or removed.

## What a device may do

Messages are `automation-alerts`, `automation-alert` and `automation-alert-act`. The first two are reads any enrolled device may make (`resume` admission). Words travel only over the sealed session.

| Act | Rule |
|---|---|
| Dismiss | Hides one raise, on every device. A later raise of the same alert shows again |
| Pause | The host's own flag, not the Mac's paused wish: it stops the run. The Mac, on hearing of it, turns its local automation off, so only the Mac's Enable resumes it. A new approval does not lift it, and for a prompt automation the Mac's own pause takes it over only once the Mac has listed it |
| Approve, Undo | Signed by the device over the alert, record, host and time (10 minutes), checked against the keys enrolled now. Sent through `responderControls`, which applies the action's own checks |
| Delivered | The owner Mac only |

## The Mac, when it is back

**Show only** (decided 2026-12-29). Nothing from the cloud host starts an agent turn on the Mac: not a run's output, not a model's report, not an alert. The text is untrusted, and a chat cannot hold a message its agent will not read (a later turn, a fork or a handoff reads the transcript), so it never goes into a chat at all. The person reads it and decides what to do. A command automation run by the Mac still [starts its turn](cloud-automations-run.md) as before.

Only the copy of Sideboard that approved. An action added or changed with no report to carry it (the response was stopped, or it was approved or undone since) is saved as a report too. Each undelivered alert is saved as its own [report](../../packages/core/src/store/command-reports.ts) waiting in Needs you, under its automation: what was already done, then the report, then the output, each fenced as data. An action that is waiting, or can be undone, says that is done [on the phone](#the-phone): the Mac has no Approve or Undo. A model report that arrives later is a second one. The card shows the newest, **Kept output** shows the rest, and a Mac notification says they are there. `mac-alerts.ts` has no way to message a chat.

**Delivered means shown.** The saved report is the delivery: until it is saved nothing is marked, and it is tried again. What is shown is written on the Mac (`cloud-alerts.json`) before the host is told, so a lost reply does not show it twice. When writing that down fails, the report is not saved again (until Sideboard restarts, at most once more). Delivery is per raise: an alert raised again (state still not kept, or output for a run nobody could account for) is owed, and shown, again. One automation whose reports cannot be saved holds back only its own. `macCloudRuns(...).alerts.delivered(id)` shows what it can, asks the host and answers whether every alert the host holds for an automation, and its model report, is in Needs you (a finding as a report, the others as notices); false when the host cannot say. The cloud's [state](cloud-automations-state.md) is written to the Mac only after it. So beside the newest 100 the host always lists what the Mac has not had (up to 100, oldest first) and every stopped, behind and new-version alert.

Stopped, behind and new-version alerts show in Needs you with their words, and notify once per raise. Run history marks cloud runs **Cloud**.

## The phone

Each alert that is not dismissed is a card in Needs you (newest 20): the words as plain text, **Dismiss**, **Pause** while the automation runs in the cloud, and per action **Approve** (one that is asking) or **Undo**.

## Kept

On the host, encrypted like the rest of `automations/`, and removed by Lock: the newest 100 alerts per automation (and up to 500 more that the Mac has not had), 64 KB of output each, and 100 runs plus 100 runs that were not quiet per automation. Pushes, the relay and the audit log hold no words from a run.
