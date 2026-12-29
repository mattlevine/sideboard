# Phone pushes from the cloud host

The cloud host alerts its owner's phone with the Mac off. First cloud slice of F17 (automations in your cloud). Code: `relay/cloud-push.ts`, `cloud/host/host-push.ts`, `apps/mobile/push.ts` and `push-plan.ts`. Rules of the stack: [self-hosted-cloud.md](self-hosted-cloud.md).

## What is sent

A fixed title (`Sideboard`), one of two fixed sentences, and a random id. No name, host label, finding or count goes through Expo or Apple. The host sends the relay only `{ kind, id }`; the relay writes the sentence. An ask goes as `ask` so it has its own limit, and reads as `needs_you` on the phone.

| Kind | Sentence | When |
|---|---|---|
| `needs_you` | Your cloud needs you | A card the host raises is new: a budget or cap notice, a sign-in, a merge or MCP write, a consent. Once per card |
| `waiting` | Your cloud is waiting. Open Sideboard to resume | A bound host still in hold 2 minutes after start, then daily |

A cloud turn's own question does not push.

With the app open the phone still shows a cloud alert, with sound (`notificationHandler` in `push-plan.ts`). A Mac's chat alert stays hidden. No phone screen lists the host's budget or cap notices yet; that has to land before the iOS build that gets these pushes.

## How a phone is bound

A phone does not pair with a cloud host at the relay: it reaches one with a Mac pairing's session token, which says only the account. So the phone sends `cloud_push_register` with its Expo token, **signed with the key the cloud host enrolled**, plus a session token. The relay checks the signature against its copy of the revocation log and stores one row per enrolled key. No running host is needed.

- Every send filters on the keys enrolled **now**. Removing the phone, Lock, forgetting the host and deleting the account each stop it.
- The phone's Mac alert switches apply: with every Mac muted or unpaired it turns cloud alerts off. Off needs only the signature.
- A registration names one cloud device, and a host's push goes to its own device id only. Another account's host reaches none of these phones.

## Delivery

- The host keeps a new card's push on disk (`pushes.json`: ids only) until the relay answers, and resends with the same id after a reconnect or restart. The relay remembers an answered id for 30 days.
- An id counts as sent only once Expo has answered. A relay that stops mid-send forgets it when it starts again, so the host's resend goes out. An alert can then arrive twice; it is not dropped.
- If Expo takes nothing, the relay frees the id and the host asks again in 10 minutes.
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

## Later

A push when the host misses a promised check-in is the relay's to send: `CloudPush.send` takes a device, a kind and an id, and needs no host connected. It will need its own kind and sentence, and deadlines kept in the relay database.
