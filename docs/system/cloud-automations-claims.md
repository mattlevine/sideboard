# Cloud automations: who fires each occurrence

A command automation that is ready for the cloud has two places it could run:
the owner Mac and the self-hosted cloud. This is how each firing happens once,
on one side. It covers command automations only.

**Gate.** Nothing here runs unless the cloud host lists the `automations`
feature ([one switch](cloud-automations-run.md#one-switch)). The list travels in
the sealed `welcome` message, not in the signed `ready`, so an older app ignores
it. An automation
that is not ready for the cloud fires as it always has: no message, no wait.

## Words

- **Occurrence:** one automation at one due time, `(id, due)`.
- **Claim:** the right to fire one occurrence, held by one side until a stated
  time. A claim made by the host is on disk before anything starts.

## Rules

- **The host is the only source of due times.** It tells the Mac "due in N".
  The Mac echoes the host's `due` only to name the occurrence; the two clocks
  are never compared.
- **The Mac has first claim while the host hears it.** It asks before firing,
  Run now included, and waits at most 15 seconds, at launch and after a wake
  too.
  - Granted: it fires. Already claimed: it does not.
  - **One run id per occurrence.** Asking again after a lost answer is the same
    run, so a run the Mac starts later is the one the host already holds. A Mac
    still asking two minutes after the grant has lost it to the cloud.
  - A sleep since the claim began, told or not, starts nothing: the Mac asks
    again after it wakes.
  - A pause or delete during the wait starts nothing, and the Mac closes the
    claim (the host records that firing as failed), so the cloud does not run
    it instead.
  - No answer (a host in hold counts as none): an automation ticked "safe to
    run twice" fires. Any other fires only if the Mac *knows* the cloud never
    took over, and otherwise is held and asked for again every 30 seconds.
  - Held is said: **Run now** answers that it did not run and why, and Cloud
    runs reads **Waiting on this Mac too** until the cloud answers.
- **Knows** means all of: the last answer said the Mac leads; the Mac has not
  slept, quit or restarted since; the relay reported the host gone within five
  minutes of that answer; and the occurrence was not already overdue enough
  for the host to have claimed it as missed.
- **The host claims at the due time once the Mac is silent**, and keeps doing
  so, relay or no relay, until the Mac is heard again. Silence is counted only
  while the host is connected to the relay.
- **A heard Mac that claims nothing** for two minutes, counted while connected,
  loses that occurrence: the host fires it and records that the Mac missed it.
  The two minutes run from the due time, or from when the previous claim ended
  if that was later, so a long run does not cost the Mac the next one.
- **No overlap, one catch-up, no back-off.** One live claim per automation.
  Occurrences missed while nothing could fire run once, not once each. Fires
  are at least five minutes apart. A failing run does not slow the schedule.

- **A host that was off the relay does not guess.** If it was not yet leading
  when it lost the relay, what fell due meanwhile may have run on a Mac it
  could not hear. Unless the automation is ticked safe to run twice, it skips
  that occurrence and records it as unknown, with an alert.

## Time zones

A cron or weekly time means the Mac's time, and the host runs in its own zone.
**Every clock schedule in a grant names its IANA zone** (`when.tz`). The host
never computes one without it, or with a zone it does not know: it fires nothing
for that grant, audits `automation-no-time-zone`, and answers the Mac's claims
as for an automation it does not have.

`AutomationGrant` is the shared contract and does not change, so **whoever
approves a grant fills the zone**: pass it through `zonedGrant` (exported from
core) before it is hashed, and send the same grant to the host and to
`setCloudAutomationSource`. The zone is the Mac's at approval; a Mac that moves
keeps the approved one until the grant is approved again.

## Times

| What | Time |
|---|---|
| Silence before the cloud leads | 5 min |
| After a sleep or restart notice | 2 min |
| After a quit notice | at once |
| Heard Mac has not claimed a due occurrence | 2 min |
| A granted claim no beat lists is dropped, after the Mac last asked | 1 min |
| Run limit, either side | 25 min |
| Automation beat | 15 s |
| Wait for a claim's answer | 15 s |

They are in `packages/core/src/cloud/automation/wire.ts`.

## When the two sides cannot talk

| Situation | Ticked safe to run twice | Not ticked |
|---|---|---|
| Both up and talking | once, Mac | once, Mac |
| Mac asleep, quit or off; host serving | once, cloud | once, cloud |
| Host away and the Mac knows the cloud never took over | once, Mac | once, Mac |
| Host firing and the Mac cannot tell (host alone lost the relay after taking over, or the Mac's own path broke) | **twice** | once, cloud |
| Host not firing and the Mac cannot tell | once, Mac | **not at all** |
| Host alone off the relay before it led, then back with the Mac silent | once | the cloud skips it and alerts |
| Relay down, then the Mac off before the cloud took over | not at all | not at all |
| Cloud took over, then the relay went down with the Mac off | once, cloud | once, cloud |
| Restarted host in hold, Mac off | not at all | not at all |

## When a run counts, and runs with no result

A run counts when its last attempt exited 0. A cloud run with a refused request
does not count.

A claim ends with a result, or without one:

- **The claimant restarted or went silent.** Nobody can say whether it ran.
  Ticked: the next occurrence covers it, and a one-time job runs again. Not
  ticked: recorded failed, with an alert.
- **The run limit.** Recorded failed, and the next occurrence is free. The Mac
  ends its own hung command; a Mac run whose claim ended while it slept is
  ended on wake, not resumed.
- **A grant no beat lists** a minute later was never started (its answer was
  lost): the host drops the claim and fires the occurrence.

## Where it lives

| What | Where |
|---|---|
| Frozen types shared with the other slices | `cloud/automation/types.ts` |
| Messages and times | `cloud/automation/wire.ts` |
| Mac: beat, claims, what it knows | `cloud/automation/mac-beat.ts`, `mac-wiring.ts` |
| The zone of a clock schedule | `cloud/automation/schedule-zone.ts` |
| Mac: runs not yet acknowledged, `automation-runs.json` | `cloud/automation/mac-ledger.ts` |
| Host: due times and claims, `automation-claims.json` | `cloud/host/host-automation-lead.ts`, `host-automation-wiring.ts` |
| The gate the command runner asks | `orchestrator/schedule-gate.ts` |

The Mac's beat is separate from the lead beat: it runs when anything is ready
for the cloud, mirrored workspaces or not, lists every run the Mac started, and
goes at once when a run starts. A quit ends the Mac's running commands before
telling the host.

Messages are `automation-claim`, `automation-beat` and `automation-stopped`,
accepted from the owner Mac only. Each carries the app run and a sequence
number, and its answer's type names both.

## What runs a claim

[The run path](cloud-automations-run.md). The claims see it as
`HostAutomations`: `store.list()` returns only what should fire, ready and not
paused; `run(occurrence)` runs it and stops its own work at the run limit;
`ended` reports each firing. The Mac's list comes from
`setCloudAutomationSource`, and must agree with the host's: the gate applies
only to what it names.

## Not covered by tests

Sleep and wake timing on real hardware, how quickly the relay reports a real
host offline, the Electron quit path, and a real host machine restarting.
