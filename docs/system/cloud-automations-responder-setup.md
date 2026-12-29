# Cloud automations: setting up the responder

The responder is an AI in the person's cloud that may respond when an automation's cloud run is not quiet. This is how the person configures it on the Mac, approves it, and how the config and keys reach the cloud host. Nothing shows, calls a model or acts unless the host [lists `automations`](cloud-automations-run.md#one-switch) and the person approves ([what a cloud run needs](cloud-automations-grant.md)). What the host lets an action or lookup do is in [responder actions](cloud-automations-actions.md), and when the model is asked in [after a run](cloud-automations-responder.md#after-a-run).

## What the person sets

A **Responder** part under **Cloud runs**, once cloud runs are approved. Off until they approve it.

| Setting | Rule |
|---|---|
| Model and calls a day | A Claude model id; 1 to 500 calls |
| Mode | **Ask** (every action waits for Approve) or **Act**. Ask until the person picks Act |
| Actions and lookups | Ready-made (Vercel firewall block, Supabase account ban, Supabase account read), or a request written out. Each has its caps |
| Never act on | Addresses or CIDR ranges, account ids, key ids; up to 500 of each. An entry that could protect nothing is refused |
| Keys | The model key and each key a tool names, each with an expiry date and, optionally, the vendor's id of it, as a strict key id, so it is never acted on |

The person types every key. The model key is kept as `ANTHROPIC_API_KEY` among the responder's keys, and no tool may name it or be given its value. These keys are not the automation's: a command never gets them, on the Mac or in the cloud. A key value found written into a request or the protected list is refused, and so is a vendor id that is or holds any of the keys, since a vendor id is kept and shown as written. The Mac and the host both check. Setting or changing a vendor id needs that key's value typed again, so a new key pasted as the id is never kept just because the value was left blank.

A request has to read as what it does. A URL's host is a lowercase ASCII name (or bracketed IPv6 address), written as it connects: no capital (an `I` reads as an `l`), look-alike letter, `%2e`, other kind of full stop or shortened address. Its path is written as it connects too: no `.` or `..` segment in any spelling, and anything outside ASCII percent-encoded. URLs and descriptions hold no format or default-ignorable character. So that nothing is pushed out of sight in the confirmation, a request has at most 20 headers, a header name 64 characters and a value 500, a body has no blank line, no run of 80 spaces and at most 100 lines, and the read before an Undo matches on at most 10 fields of 200 characters each.

A form is read back out of the approved config. A tool shows as ready-made only when the template makes exactly that tool.

## Approval

The person approves in a native dialog that names the automation and lists the mode, every request in full, which item of a read Undo then acts on, the protected list and the key names. No computer-use click answers it. The Mac signs the setup (config, key names, vendor ids) with its device key for one cloud host and seals the signature and the keys with the key only the desktop app holds, so **no agent tool, agent RPC method, CLI command or file edit can approve or widen it**. `automation-responder.json` holds the approval and expiry dates; `responder-secrets.json` holds the keys, encrypted like connector tokens. An edited record or a swapped key sends nothing, the host keeps what the person last approved, and the keys have to be typed again. The limit is the same as for cloud runs: a process that can read this Mac's device key could talk to the host as this Mac.

**An older approval never comes back.** The host keeps, per automation, when the newest approval it took was made (`responder-floor.json`, outside what Lock wipes). Anything older is refused, and so is the last one again once it is turned off.

**Turning it off** needs no approval. This Mac's copy of the keys goes at once and the host's with the next pass, so Undo stops working for what it did: undo that at the vendor. The keys are not kept longer for Undo's sake. Instead the person is asked first, in a native dialog that lists what the host says is still in force (at most 20, and how many more), or says the host could not be asked. Stop cloud runs asks the same. Deleting the automation and Lock do not list them. When the host hears it, a run already going sends nothing more and cannot write its config back, and every action still waiting is refused for good. The time it was turned off goes, signed, with each later approval, so a host that never heard the turn-off applies it before taking the new one. Stopping or removing the automation's cloud runs turns it off too, and the Mac turns off any responder on the host that it has no record of.

## Upload and the host's copy

The commands (`responder-put`, `responder-off`) go in the automation's own `automation-part` messages over the pinned session, in the same pass as the automation sync, and only from the owner Mac. `automation-rows` also carries `responders`. The host takes a setup only for an automation it holds, signed by the owner Mac, with every field checked again.

The signed setup and its config are in the responder's sealed log, the keys in `responder-keys.json`. Neither is a vault item or part of the automation's copy, so **nothing a run's machine is built from has them**. Lock wipes both.

**A new config replaces the old at once**, so an entry that is newly protected applies to actions already waiting. A run that is already going can only be narrowed by it: an action or lookup that changed or went is refused, protected entries from both apply, a newly added vendor id is not acted on, and Ask wins over Act. Once a setup is approved, nothing else writes the config.

## For the code that runs it

`responderFor(host, automationId)` in `cloud/host/host-responder-setup.ts` returns `{config, apiKey, keys}` (the tools' keys, without the model key), or null when the host is not serving, the responder is off, or something is missing. Pass the automation's own key values to `createResponder` as `otherSecrets`.

## Not here yet

- A warning on the phone for an expiring key: Needs you and a notification on the Mac say so from 14 days before.

## Not verified

The templates have not run against a real account. No real model key, vendor key or cloud host has been used. The dialog has not been answered by a person.

## Tests

`cloud/automation/responder-upload.test.ts` runs the Mac's approval and sync against a real relay and host with canary keys. `responder-setup.test.ts` covers the checks, and `CloudResponder.test.tsx` the form.
