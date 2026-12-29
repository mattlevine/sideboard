# Responder actions on the cloud host

When an automation's cloud run is not quiet, a model may read the output and ask for a few narrow things. This is what the host lets it do. Every entry point needs the host to list `AUTOMATIONS_FEATURE` (`CloudHostOptions.lists`, [one switch](cloud-automations-run.md#one-switch)) and to be serving (not held, locked, draining or stopped). The person [sets it up and approves it on the Mac](cloud-automations-responder-setup.md), and the [model call](cloud-automations-responder.md#after-a-run) is made after the run. Approve and Undo are on the phone's [alert card](cloud-automations-alerts.md#what-a-device-may-do).

| File | What |
|---|---|
| `cloud/automation/types.ts`, `responder-types.ts` | The shared types |
| `cloud/automation/responder-values.ts` | Value types, evidence, protected list |
| `cloud/automation/responder-config.ts` | What a config must pass; `undoFind` |
| `cloud/automation/responder-request.ts` | Filling a fixed request and sending it |
| `cloud/automation/responder-templates.ts` | Vercel address block, Supabase account ban and read |
| `cloud/host/host-responder.ts` | `createResponder` (model), `responderControls` (person) |
| `cloud/host/host-responder-store.ts` | Responder keys and the action log, sealed |

## Two callers

- `createResponder(host, {config, keys, output, automationId, alert?, otherSecrets?})` returns `{tools, records()}`, or null when the responder is off. `tools` holds `lookup` and `act` and is all the model call is handed.
- `responderControls(host)` holds `approve(recordId)`, `undo(recordId)` and `records()`. **Its caller must have verified that the person asked**; it checks no signature itself.

## The model chooses a tool, a value and a reason

Everything else in a request is the person's. A check that fails means no request.

- **Type.** An address is one public IPv4 or IPv6 address: no range, zone or IPv4 written as IPv6. Private, loopback, link-local, carrier-grade NAT, multicast and reserved IPv4 ranges never pass, and of IPv6 only global unicast (`2000::/3`) does, whatever the protected list says. An account or key id is 6 to 128 of letters, digits, `_` and `-`, with a digit and no `--`.
- **Evidence.** The value is in the run's output as a whole token, in the same spelling, or in the answer to a lookup about a value that is in the output. One step: what a lookup about a looked-up value says is not evidence.
- **Protected.** The config's addresses and CIDR ranges, accounts and keys (each written as the id itself, or the config is refused; ids compare without case or dashes), the vendor ids of every automation's responder keys, and any value that is part of, or holds a piece of, a key the host holds. A list entry that cannot be read refuses every address.
- **Caps.** `maxPerAlert` and `maxPerDay` per action, and `maxPerAlert` per lookup, counted on the host's disk, so a restart does not reset them. Over a cap, and in `mode: ask`, the action waits for the person. At most 10 wait and 20 refusals are kept per alert. A second ask for something already waiting, or already asked in this run, sends nothing.
- **Sent before.** While a request for the same value is on its way, asking again (in any run, an IPv6 address in any spelling) returns that record. Once it has been sent and nothing says it is not in force (`done`, or sent with no answer), the host [asks the vendor](#before-it-is-sent-again) before it says anything or sends it again.

A lookup's answer can itself carry text an outsider wrote (a profile field, say). A value planted there passes evidence; the protected list, the caps and undo are what bound it.

## Before it is sent again

A block may have been removed by hand, and a request that timed out may have taken effect. So before the host reports an earlier send as in force, or sends the same thing again, it reads the vendor: the action's `inForce` request (still in force while the named field is a time to come), or else its `undoFind` (in force while an item matches). Both are `GET`, part of the config, and listed in the approval.

| The vendor says | What happens |
|---|---|
| In force | Nothing is sent. The earlier record is returned, saying it was checked. One that had no answer becomes `done` |
| Not there | The earlier record becomes `undone` (or stays `failed`), saying so. The new ask goes through mode and caps as usual |
| Nothing usable, or there is no read | Nothing is sent. The new ask waits for the person, saying it could not be checked |

Approve makes the same check, and sends nothing if the answer is "in force". An action with neither read cannot be checked, so every repeat of it waits for the person. The newest 3 earlier sends of a value are checked.

## Fixed requests

- HTTPS only, the host written out in lowercase ASCII and the path as it connects, public addresses only and pinned to what resolved (`publicOnlyFetch`). No redirect is followed. No format or default-ignorable character in a URL or description.
- At most 20 headers (names to 64 characters, values to 500); a body has no blank line, no run of 80 spaces and at most 100 lines, and an `undoFind` matches on at most 10 fields of 200 characters each, so the confirmation shows what follows.
- `{value}` sits in a path segment, a query value, or a string inside a JSON body. It cannot sit in the host, a header, a query name or a field name. In a string that also has spaces (SQL, a sentence) it must be written `'{value}'`.
- `{key}` goes in headers only. `{record}` is the host's id of the action. `{result.<field>}`, in an undo, is one plain field of a response.
- An action cannot be `DELETE` (its undo can: removing a block). A lookup is `GET` or `POST`; that it only reads is the person's choice of request.
- 20 seconds; 64 KB for a lookup, 1 MB for an action. A larger answer is thrown away whole, since a cut one could turn part of a value into another.
- One bad field refuses the whole config.

## Keys and the log

`responder-keys.json` and `responder-log.json` on the host's volume, sealed under the vault key, re-sealed by a vault-key rotation and wiped by Lock. A responder key is **not a vault item**, so no launch, machine or automation run can be given it. Keys (and any 12-character piece of one) and long vault values are removed from lookup answers and reasons, and a vendor's error text is not kept at all. A key echoed back encoded would not be recognised.

The log is written before a request leaves, an undo's too. An action whose answer never came, or was a redirect after a write, is `failed` with "it may still have happened", and counts toward the caps. `approve` passes mode and caps, not the protected list as it stands now, and not an action that changed since it was asked. Turning the responder off refuses every action still waiting, and a run from before it sends nothing more (those refusals are not reported through `onRecord`; `records()` shows them). It deletes the keys too, so an Undo asked afterwards says it cannot run and why, and sends nothing. An action whose undo needs only the value, or looks up the rest (`undoFind`), is undoable from the moment it leaves, answered or not.

`onRecord` is where the host's push for each record goes: [`responderHooks`](cloud-automations-alerts.md#the-host-raises-not-a-model) for a run, and the card's own Approve and Undo. For an undoable action it fires twice, as the request leaves and with the outcome, so a host that stops in between has already said so. An action that cannot be undone that way is reported once, when its answer comes.

## `undoFind`

`ResponderAction` has one request for an undo. Some APIs do not name what they created, so a config may add a `GET` that runs first: the one element of its `list` matching `where` supplies `{result.*}`. None or several means no undo request.

## The templates, and what is not verified

Neither has run against a real account.

- **Vercel block and unblock.** `PATCH /v1/security/firewall/config` with `ip.insert` / `ip.remove`. The draft the CLI stages is a different path (`/config/draft`, published by `…/draft/activate`), which the template never calls, so it should not publish anyone's pending changes. Vercel's [spec](https://openapi.vercel.sh) says the team-wide PATCH goes straight to live and keeps a pending draft, and says neither for the project one. Also unverified: that a token may make the change, that `notes` comes back as sent from `…/config/active` (the undo depends on it), and what a second rule for one address does. Publishing a draft made before a block may remove the block.
- **Supabase ban and unban.** `PUT /auth/v1/admin/users/{id}` with `ban_duration` `876000h` or `none` ([source](https://github.com/supabase/auth/blob/master/internal/api/admin.go)). A secret key goes in `apikey` alone ([keys](https://supabase.com/docs/guides/getting-started/api-keys)); the legacy `service_role` key also needs `Authorization`. A ban does not end an access token already issued, and the unban lifts any ban, an earlier one too.

- **Supabase account read.** `GET /auth/v1/admin/users/{id}`, the same key as the ban. Its answer holds text the account's user wrote.

Disabling an app's own API key has no template: write it as a request.
