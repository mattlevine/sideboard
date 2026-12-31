# Cloud automations: what a cloud run needs

A [command automation](safety.md#command-automations-only-the-person-says-what-runs) can also run on the person's own cloud host. This part is the approval, the upload and the host's copy; [running it](cloud-automations-run.md) has its own page.

**Nothing shows until the host says it can.** The host lists `automations` in `features` of its sealed `welcome`, and only when [the switch](cloud-automations-run.md#one-switch) is on for that host. Without it the Mac sends nothing and there is no **Cloud runs** section.

## What the person approves

Cloud runs are a section on a saved command automation. The person names the files, types the limits and each key's expiry date, ticks or leaves "safe to run twice", and confirms a native dialog that lists all of it.

The grant (`cloud/automation/types.ts`) is the automation as saved (name, schedule, chat, command, folder, variables, key names, time limit, state files) plus the source files and limits. It does not cover file contents: an edit to a named file is sent without asking. A cron or weekly schedule is sent with the Mac's time zone at approval ([why](cloud-automations-claims.md#time-zones)). Anything else waits for a new approval: another file, command, variable, key, vendor project or chat. A Vercel limit names its team and each project the script may look up or filter by; a query over the whole team still covers every project in it, and the dialog says so. “Every project” (`allProjects`) is for a [prompt automation's limits](cloud-automations-prompts.md#keys-and-the-sealed-network) only: a command grant that carries it is refused. A variable named after a vendor key (`SUPABASE_ACCESS_TOKEN`, `VERCEL_TOKEN`) is refused: variables are sent and shown as they are, and the host [refuses such a run](cloud-automations-keys.md).

The chat is where the Mac's own runs send their output. What the cloud ran is [show only](cloud-automations-alerts.md#the-mac-when-it-is-back): it waits in Needs you and starts no turn, and the approval dialog says so.

- **Files** are named one by one, by full path, under the home folder. Refused: a folder, a pattern, a symlink or a path through one, a hard link, anything in a credential or autorun folder (`.ssh`, `.aws`, `.gnupg`, `.git`, `.sideboard`, keychains, launch agents), and Sideboard's data folders. Nothing is listed or searched, so a file beside a named one is never read.
- **State files** are [written back to the Mac](cloud-automations-state.md), so they hold data only ([what that allows](cloud-automations-state.md#what-may-be-a-state-file)): not executable, and never also a source file. They must exist before approval.
- **Keys** are the automation's own, and only `SUPABASE_ACCESS_TOKEN` and `VERCEL_TOKEN`: the host has no rule for any other. Each needs its vendor's limits and an expiry date.
- **Caps:** 50 files of each kind, 5 MB of sources, 5 MB of state, a 10 minute time limit, at most one run every 5 minutes.
- **Expiry:** from 14 days before a key's date, Needs you and a notification say so, until the cloud is locked or removed.

## Only the app approves

The approval is signed with the Mac's device key for one cloud host, and sealed with the key the desktop app alone holds. No agent tool, agent RPC method or CLI command loads that key, so none can make an approval this Mac will send. The record (`automation-cloud.json`) is checked on every pass: an edited approval sends nothing and pauses the host's copy. Only the Mac that set up the cloud is offered the dialog.

**An older approval never comes back.** An old copy of the record still carries a valid signature and seal, so the host decides: for each automation it keeps when the newest approval it took was made, and when the newest set was signed, and for the responder when its newest approval or turn-off was made. A remove records its own time. An approval from before either is refused, and so is any set not signed later than the last, so an upload sent twice does nothing. These times are in `automation-floor.json`, outside what **Lock** wipes. The host sends the newest of them with its list, and the Mac signs an approval, a set or a stop with the later of its clock and just past that time, so a clock that was ahead and then put right does not get new ones refused. The record keeps when its last approval was signed, through a stop, and the next approval or remove is signed later than that too: the host may never have had it. Only the Mac that set up the cloud asks for the list. It approves nothing before it has that time, and does not send again what the host refused as old.

The host can check only the device signature. A process that can read this Mac's device key could talk to the host as this Mac. That is the cloud's existing trust in a paired device ([self-hosted-cloud.md](self-hosted-cloud.md)).

Stopping cloud runs needs no approval. Neither does pausing: turning the automation off pauses the cloud copy. An edit made outside Sideboard can pause it, and only a row the person saved resumes it. A quit sends a pause, a delete or a stop that has not gone yet.

The Mac removes the host's copy, keys included, of any automation it has no record of, so a lost or unreadable record file cannot strand one. Only the copy of Sideboard that approved does this (`automationsHome` in the cloud state names its app data folder): a second one on the same Mac, such as a development build, has no records and leaves the host alone. Stop, pause and delete of an automation on record do not depend on that path.

## Upload and new versions

The Mac sends over its pinned end-to-end session with the host (`automation-part`, `automation-list`), in parts that share the mirror's relay pacing. Only the owner Mac may; a phone is refused.

A **version** is the hash of the grant and the source files' contents. The Mac looks every 2 seconds.

- A changed set is signed and sent once it has been unchanged for 10 seconds. A file dated ahead of the clock is timed from when the Mac first saw it. A new approval also waits for a run on this Mac to end, since it reads the state files.
- Its hash goes at once. On sleep or quit, a set that is not still yet sends only that. Either way the host knows it is **behind**: the version it holds is not the Mac's.
- A named file that cannot be read for 10 seconds is reported as `unreadable`, so the copy shows as behind.
- The state files go with a new approval, and [after each Mac run that counted](cloud-automations-state.md). A new approval for the same file list keeps the host's set.
- Key values are sent when they change, and once per app start. The Mac writes no hash of them.

## What Cloud runs says

The words under **Cloud runs** (`cloud/automation/mac-status.ts`). The host sends how each approved automation is doing with its [alert list](cloud-automations-alerts.md) (`states`), so they are at most one look old.

| Says | When |
|------|------|
| Waiting on this Mac too | The cloud did not answer a [claim](cloud-automations-claims.md) and the firing was held here |
| This Mac cannot reach your cloud | No session, or the host is off the relay. Then, by whether it was ever ready there and is safe to run twice: it runs here, may run on both, or may wait |
| Paused, behind, not ready | The Mac's own view of the upload |
| Sent, not yet run | The cloud holds what the Mac has and has not run these files |
| Last version failed | Its test run did not pass, or its real runs were refused: with whether an earlier one still runs |
| Its last cloud run did not succeed | The newest run under this approval did not count |
| Ready | The files passed their test and the newest run worked |

The responder reads **Not working** after its model key was refused, until the model answers or it is approved again. A host that was not given what automations need shows nothing about them on the Mac; `sideboard cloud status` says why.

## The host's copy

`/data/automations/`, each record AES-256-GCM under its own key and bound to its file name. **Lock** and a wipe delete it, all but the times above. The host takes an upload only when the owner Mac signed both the grant and the set, the files are exactly the approved ones and the version matches their contents. It releases no key unless it is serving and the automation is ready.

Later parts read it through `automationStore(host)` in `cloud/host/host-automation-store.ts`:

| Call | Gives |
|------|-------|
| `list()` | the grants that are ready |
| `bundle(id)` | the current version with the latest state, no key values |
| `keyValue(id, name)` | one approved key, or null |
| `keepRun(bundle, result)` | after a run: records its source files and keeps a counted run's [state](cloud-automations-state.md) |
| `putState(id, files)` | keeps a state set: exactly the approved state files |

## Not here yet

- A pause from the phone. The host's `paused` is the Mac's wish and the Mac sets it back, so a phone pause needs its own flag.

## Tests

`cloud/automation/cloud-runs.test.ts` and `cloud-runs-review.test.ts` (old records, replays, lost records, quit) run the Mac's sync against a real relay and host with stand-in scripts and canary keys.
