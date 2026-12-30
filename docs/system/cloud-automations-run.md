# Cloud automations: one firing, joined up

How a claim becomes a run and a run becomes a record. The parts are in
[grant](cloud-automations-grant.md), [claims](cloud-automations-claims.md),
[sandbox](cloud-automations-sandbox.md) and [keys](cloud-automations-keys.md).

**On** for a cloud host deployed or upgraded with what a run needs ([the switch](#one-switch)). Tested against fake vendors and a fake platform, not yet on a real Sprite.

## One switch

`CloudHostOptions.lists` names `automations`, or nothing of this runs: no
message is answered, no machine is made, no key is lent, and `deploy` builds no
template, token or grant for it. A release takes `shippedHostLists()`, which
names it, and `prompt-automations` with it
([cloud-automations-prompts.md](cloud-automations-prompts.md)). `serve --cloud` leaves both out on a host that was not deployed with
the automation template, its token and the Sprites host and fork tokens (a
Machines stack, or a template that failed to build), and that host shows
nothing either (`cloud/host/serve-cloud.ts`).

A client learns it from `features` in the sealed `welcome`, and nowhere else.
Older apps ignore the field, so they still connect. The signed handshake
features do not change.

## The path

| Step | What happens | Code |
|---|---|---|
| Claim | The host leads and the occurrence falls due | `host-automation-lead.ts` |
| Store | The approved files and latest state; an automation that is paused or not ready is left out | `host-automation-store.ts` |
| Version | A version not run before is tested first | `host-automation-version.ts` |
| Keys | Placeholders for this run | `automation-inject.ts` |
| Machine | Forked or reused, pinned, handed the request | `host-automation-run.ts`, `host-automation-machines.ts` |
| Vendor | The script calls a vendor name; the machine's proxy sends it to the host, which adds the key | `workspace/automation-keys.ts` |
| Result | Recorded, state kept, then told | `host-automation-results.ts` |

`host-automation-path.ts` joins them, started by `startSpritesPool`.

## The machine's link to the host

A run that holds a vendor key needs two things a workspace has, and gets neither
from the workspaces:

- **A link grant of its own**, `<stack>-link-auto`, from the automations' label
  to the host's `link` service. `deploy` makes it with the automation template
  and removes it without one.
- **A pin for this run only.** Before the request is written, the host has the
  machine make a key and a machine token in memory
  (`automation-run.js --pin <sprite>`) and pins them. The pin is forgotten when
  the run ends, and nothing of it is on disk. A machine pinned this way reaches
  `/inject/<vendor>` and nothing else on the router.

In the machine, the vendor names point at a proxy on a loopback address of its
own, which ends TLS with a CA made for the run. Every other name is refused
there. With a vendor key and no link or pin, the run does not start.

## Stopping

- **Pause, delete, a new approval:** the command that arrives stops the run; a
  delete also destroys the machine.
- **Lock** and the automations' budget stop every automation machine.
- **A stop counts for the whole firing**, one that lands between a version's test
  run and its real run, or while a run is shutting down, included.
- **A key is read for each request**, so an automation that is paused, removed
  or locked away gets no further one.
- **25 minutes.** The host stops the run 15 seconds short of the claim's limit,
  test run included, so the record says what stopped it.
- A machine left running by an earlier run is stopped before another starts. At
  most four automations run at once; the rest wait.

## New versions

The first run of a version of the source files is a test: its state is thrown
away, and the queries it sends are recorded. A real run may send those and no
others. A version that fails its test leaves the last good one running, and is
tried again an hour later. One whose real runs are refused three times in a row
gives way to the one before. With no good version the run does not count, and
says why.

So the first firing of a version runs the script **twice**: once to see what it
asks, once for real. A change to the approval starts again.

## When a run ends, or never ran

The host does three things, in this order:

1. writes down what ended, encrypted;
2. stores a cloud run's [alert](cloud-automations-alerts.md) and history row,
   which pushes it, owes a run that was not quiet the
   [responder's call](cloud-automations-responder.md#after-a-run) without waiting
   for it, then calls `CloudHostOptions.onRunEnded` if whoever started the host
   set one;
3. once that has succeeded, tells the state store of a cloud run
   ([`keepRun`](cloud-automations-state.md): the source files of the version that
   ran, and a counted run's state).

State saved before the alert would let the Mac take the run as reported when no
alert exists. So a handler that throws is asked again at the next tick, and no
state is kept meanwhile; a restart at any point carries on from the record. A
run that fires in between starts from the older state and may report the same
again, which is the way round to be wrong.

```ts
onRunEnded?: (end: {
  grant: AutomationGrant;
  occurrence: { id: string; due: number };   // a run by hand: when it ended
  result: AutomationRunResult | null;        // null: it never ran, or nobody can say
  reason: string | null;                     // why it did not count, or why its state is not kept
  by: 'mac' | 'cloud';
  outcome: 'counted' | 'failed' | 'unknown';
}) => void | Promise<void>;
```

It is called from one place, **at least once**: a host that stops between the
call and writing that it succeeded calls again. A counted run whose state cannot
be kept (a state file the run removed, among others) has a `reason` from the
first call; one the state store finds only afterwards is told a second time
with it. `serve --cloud` sets none: alerts do not go through it.

## The Mac's side

What the Mac claims comes from its own record, not from the host, so it is right
with the host out of reach: each automation the host last said was ready and not
paused (`hostGrant` in `automation-cloud.json`), that is still enabled here. A
stop the host has not heard keeps the automation on the list, since the host may
still fire it. On quit a pending remove is sent before the Mac says it stopped,
so the cloud does not fire what was just deleted.

## Tests

`cloud/automation/run-path.test.ts` runs one firing through a real relay, host
and router with the fake Sprites API and fake vendors: the Mac approves and
quits, the host claims, and the machine's own code runs the script, whose vendor
request comes back through the host. The key is nowhere in what the machine was
sent, printed or wrote.

## Only a real Sprite can show

Beyond the [sandbox's](cloud-automations-sandbox.md#only-a-real-sprite-can-show)
and the [keys'](cloud-automations-keys.md#checked-and-not) lists:

- that the automations' link grant resolves
  `link--<stack>-host--default.sprite.internal` from a machine with that label,
  and that the fence lets the proxy (root) reach it and the run not;
- that `127.10.0.1:443` can be bound and `/etc/hosts` overrides the vendor names;
- that the platform's CA and the run's own are both accepted where the platform
  ends TLS;
- that a later exec sees the `/dev/shm` pin folder the runner reads.

## Not here yet

- The person seeing a new version's queries before they are pinned.
- Testing a version when its files arrive: it happens at the next firing, so
  the [notice](cloud-automations-alerts.md#the-watch) that one did not work
  waits for that too.
