# Phone pushes from the cloud host

The cloud host alerts its owner's phone with the Mac off. First cloud slice of F17 (automations in your cloud). Code: `relay/cloud-push.ts`, `cloud/host/host-push.ts`, `apps/mobile/push.ts`, `push-plan.ts` and `phone-cloud-alerts.ts`. Rules of the stack: [self-hosted-cloud.md](self-hosted-cloud.md).

## What is sent

A fixed title (`Sideboard`), a fixed sentence for its kind, and a random id. No name, host label, finding or count goes through Expo or Apple. The host sends the relay only `{ kind, id }`; the relay writes the sentence. An ask goes as `ask` so it has its own limit, and reads as `needs_you` on the phone.

| Kind | Sentence | When |
|---|---|---|
| `needs_you` | Your cloud needs you | A card the host raises is new: a budget or cap notice, a sign-in, a merge or MCP write, a consent. Once per card |
| `waiting` | Your cloud is waiting. Open Sideboard to resume | A bound host still in hold 2 minutes after start, then daily |
| `alert` | An automation has an alert | A cloud automation run that was not quiet ([cloud-automations-alerts.md](cloud-automations-alerts.md), as are the rows below) |
| `stopped` | An automation stopped running | Three intervals with nothing counted, or a budget refusal |
| `behind` | An automation in your cloud is behind your Mac | The Mac's newest files have not arrived |
| `version` | Your cloud is running a new version of an automation | The cloud took new files on its own |
| `action` | Your cloud has an action for you to check | A new action record |
| `unanswered` | An alert has no response | The model gave no report |
| `missed` | Your cloud missed an automation check | The relay's own, when a host's check-in is overdue |
| `removed` | A cloud host was removed from your account | The relay's own, when it forgets a host ([relay-account-events.md](relay-account-events.md)) |
| `watch_ended` | Your cloud stopped expecting automation checks after missing one | The relay's own, when a host ends an overdue watch |
| `locked` | Your cloud was locked and has stopped sending alerts | The relay's own, two minutes after a Lock it did not then forget the host for |
| `signed_in`, `provider_added`, `mac_added`, `mac_removed`, `phone_added`, `phone_off`, `cloud_phone_removed`, `cloud_phone_replaced`, `cloud_off` | A sentence about the account | The relay's own, for every account with alerts on, with or without a cloud host ([relay-account-events.md](relay-account-events.md#account-notices)) |

A cloud turn's own question does not push. The automation kinds need a relay that says `cloud-alerts`; to an older one the host sends `needs_you`. On the phone every kind opens as `needs_you` or `waiting`, so an app already installed takes them.

With the app open the phone still shows a cloud alert, with sound (`notificationHandler` in `push-plan.ts`). A Mac's chat alert stays hidden.

## What the phone shows

The push carries no words, so a tap opens the list and the words come over the sealed session with the host. A cold start lands on **Choose a desktop**, which lists the cloud's cards under the Macs; a chat or history goes back to the list, a cloud chat's sheet closes (what was typed and not sent is there when the chat opens again; a message on its way is kept only if it does not go), and a list already scrolled goes to the top.

Needs you lists the host's notices after everything that needs an answer (`phone-cloud-alerts.ts`): the title, "From your cloud host." (a budget or cap notice also says where the limits are, on the Mac), and **Dismiss**. Dismiss hides one on this phone only; the host keeps the card. An open notice keeps Needs you from reading "Nothing needs you".

Ids are reused: a budget raised and then reached again in the same month is `spend-100-<month>` again. So the host stamps each new raise of a notice in the card's `fields` (`raised`, random), keeps the stamp while the card is open and when a boot raises it again, and the phone dismisses the id with its stamp. A new raise shows even if the app was closed through the resolve and the raise. A host too old to stamp is dismissed by id, and the phone forgets that id only when it sees a list without it. The Mac dismisses the same way, by id and stamp.

An automation's alert maps to the same `PhoneCloudAlert` (`phone-cloud-automations.ts`):

| Field | What it is |
|---|---|
| `id`, `title`, `text` | The card |
| `items` | Optional: things that were done, one line each, each with its own buttons (an Undo) |
| `actions` | Optional: the card's own buttons (Approve, Pause) |
| `dismiss` | Optional: a Dismiss that tells the host, in place of hiding the card on this phone |

Each button has an `id`, a `label` and a `run` that returns `{ ok, message }`; the message shows under that button. Notices have no buttons of their own; automation alerts do. Those are not journal cards: the phone asks the host for them when it connects, every 5 seconds and on a pull, and after a button. Their words stay out of the push.

## What has to ship before an alert arrives

No setting or flag holds these alerts off. Each of these does, until it is done:

1. **The relay.** It advertises `cloud-push` to a host only once it runs this code. The code is in `packages/core/src/relay`, so a release that changed neither `site/` nor `apps/relay/` still needs the Fly deploy ([deploy.md](deploy.md)).
2. **The iOS build.** Only a build with the alert screen sends `cloud_push_register`.
3. **The cloud host.** 0.1.402 or later sends pushes; the release after it also stamps notices (`sideboard cloud upgrade`).

## How a phone is bound

A phone does not pair with a cloud host at the relay: it reaches one with a Mac pairing's session token, which says only the account. So the phone sends `cloud_push_register` with its Expo token, **signed with the key the cloud host enrolled**, plus a session token. The relay checks the signature against its copy of the revocation log and stores one row per enrolled key. No running host is needed.

- Every send filters on the keys enrolled **now**. Removing the phone, Lock, forgetting the host and deleting the account each stop it. The exceptions are the relay's own `removed` and `locked` notices ([relay-account-events.md](relay-account-events.md)).
- The phone's Mac alert switches apply: with every Mac muted or unpaired it turns cloud alerts off. Off needs only the signature.
- A registration names one cloud device, and a host's push goes to its own device id only. Another account's host reaches none of these phones.

## Delivery

- The host keeps a new card's push on disk (`pushes.json`: ids only) until the relay answers, and resends with the same id after a reconnect or restart. The relay remembers an answered id for 30 days.
- An id counts as sent only once Expo has answered. A relay that stops mid-send forgets it when it starts again, so the host's resend goes out. An alert can then arrive twice; it is not dropped.
- If Expo takes nothing, the relay frees the id and the host asks again in 10 minutes.
- Automation kinds are counted apart, each with its own limit (`CLOUD_PUSH_LIMITS`). `missed` is at most 1 per 15 minutes and 6 per day.
- Limits per cloud host: 10 per 10 minutes and 60 per day, counted apart for the host's notices (budget, cap, archive, sign-in) and for asks (MCP write, merge, consent), so asks cannot use up the notices' share. 1 `waiting` per 15 minutes, so a held host that restarts again says so within 25 minutes (the window plus the host's 10-minute retry). A limited push is asked again, not dropped.
- At most 16 phones per cloud host.

## Hold

Hold is unchanged: it releases no key and admits no operation from outside. `pushAllowed` (`cloud/host/host-admission.ts`) lets a held host ask only for `waiting`. Cards raised in hold wait for a device to attest.

## Versions

| | Old | New |
|---|---|---|
| Relay | Says no `cloud-push` in `registered`, so a new host sends nothing. A new phone's registration is refused on a socket of its own | Old hosts and phones send none of the new messages; Mac pushes are unchanged |
| Cloud host | No pushes | Needs `sideboard cloud upgrade` |
| Phone app | Never registers, so gets no cloud pushes | Needs a new build |

A self-hosted relay has no push: the phone registers only with Sideboard's relay.

## A host that misses its check-in

The relay sends `missed` itself: `CloudPush.send` takes a device, a kind and an id, and needs no host connected. Deadlines are kept in the relay database (`relay/deadman.ts`; [cloud-automations-alerts.md](cloud-automations-alerts.md)).
