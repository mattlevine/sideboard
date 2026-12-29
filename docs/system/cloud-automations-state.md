# Cloud automations: state

A [command automation](safety.md#command-automations-only-the-person-says-what-runs) remembers what it has seen in its state files. With cloud runs, whichever side runs next must start from what the other saw, or the same things are reported twice. None of this happens without a host that [lists automations](cloud-automations-run.md#one-switch).

The state files move together, as one set of at most 5 MB. Sideboard cannot read their meaning, so it replaces the whole set and combines nothing.

## Mac to cloud

After a Mac run that **counted** (the last attempt exited 0) and whose output is delivered, the Mac sends the set (`state`). A run that did not count, or an edit by hand, sends nothing. Unsent, it is kept in `automation-state.json` and goes at the next chance, never while a run is going or a copy of the state is waiting to be put back.

The host takes it in place of its own, unless the cloud saved one after that Mac run ended. The Mac says how long ago the run was, so the two clocks are never compared.

## Cloud to Mac

The host records, with its set:

- **What the cloud started from:** the set the Mac last sent, or last took.
- **Which source files** every cloud run since then used.

[The run path](cloud-automations-run.md#when-a-run-ends-or-never-ran) calls `keepRun(bundle, result)` for every cloud run that gave a result, after the run's end has been handled: its alert is stored in the cloud before its state is saved, so state the Mac takes was always reported. The responder's call does not hold it up. It records the source files, and keeps the state of a counted run: all of the approved files or none. A run whose set the Mac replaced while it went changes nothing. `putState` with no word of the source files makes a set the Mac never writes.

Before the Mac runs the automation, and when it comes back, it:

1. Asks whether the cloud's alerts for it are delivered (`alertsDelivered`, answered by the Mac's [alerts](cloud-automations-alerts.md), which first shows in Needs you what it can). **Until that answers yes, nothing is read or written.**
2. Reads the set (`automation-state`, in parts) and asks again, so the answer covers every run that made it.
3. Writes it, only if all of this holds:
   - the automation still names exactly the approved state files;
   - every cloud run since the start used the source files the Mac has now;
   - every state file on the Mac is as the cloud started from, is there, is a plain file named by its own path (no link, no hard link) and is not executable;
   - what arrives is exactly those files, data only, within 5 MB.
4. Tells the host (`took`), so the cloud's next run starts from it.

Writing: each file goes beside its own and is renamed over it, keeping the cloud's modification time and the Mac's permissions. No folder or file is created that was not there. Nothing waits between the last check and the last rename, so no run starts in between. The old set is held as for a run, so a crash partway puts it back at the next launch. The names of the files being written are noted first (`automation-state.json`), and ones a hard stop left behind (`.sideboard-cloud-…`) are removed at the next start.

A run about to start waits at most 30 seconds for all this. Whatever happens, it then runs, on the Mac's own state.

**When nothing is written** the Cloud runs section says why, and the Mac's next counted run replaces the cloud's set. The cost of that is a repeat: a finding the cloud already raised may be raised again. Undelivered alerts stay on the host.

## What may be a state file

The bytes come from a cloud run and land in a folder a script imports from and agents may read, so the rule is a list of what is allowed (`cloud/automation/state-file-rule.ts`), the same on the Mac, the host and in the run's machine:

- a name ending `.json`, `.jsonl`, `.ndjson`, `.txt`, `.csv`, `.tsv`, `.log`, `.dat`, `.state`, `.cursor`, `.seen`, `.last`, `.db`, `.sqlite` or `.sqlite3`, or with no dot at all;
- not a name a tool reads as settings or instructions (`package.json`, `settings.json`, `mcp.json`, `config`, `Makefile`, …, with or without a leading dot);
- not in a folder that agents, editors or package managers run things from (`.claude`, `.vscode`, `.github`, `node_modules`, …);
- never starting `#!`.

**Accepted:** the rule limits what a file can be, not what it says. A cloud host someone has taken over could write a set that keeps the Mac quiet about something.

## Tests

`cloud/automation/state-back.test.ts` runs the Mac's sync and command runner against a real relay and host with a stand-in script; `state-file-rule.test.ts` covers the names.
