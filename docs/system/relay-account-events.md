# The relay's account events and phone notices

Code: `relay/account-events.ts`, `relay/cloud-push.ts` (`accountEvent`, `dropRemoved`, `notice`), `relay/account-notice-counts.ts`, `relay/cloud-hub.ts` (`announceRemoval`).

## Events

Each is one log line, `account event: <name> account=… device=… provider=… reason=… ip=…`, with only the fields it has.

| Name | When | Fields |
|---|---|---|
| `sign_in` | A git-host sign-in succeeded | account, provider |
| `credential_created` | That sign-in made a new Mac credential (each one does) | account |
| `provider_attached` | A provider the account did not have was added to it, by linking or a verified email match. A second login at the same provider is not one; Entire's regions are one provider | account, provider |
| `mac_registered` | A Mac registered for the first time | account, device |
| `mac_forgotten` | A Mac was removed from the account (`POST /remote/macs/forget`) | account, device |
| `phone_paired` | A pairing code gave a phone its session token | account, device (the Mac) |
| `phone_unregistered` | A phone's `push_register` left it with alerts from none of the account's Macs | account |
| `cloud_phone_removed` | A phone with cloud alerts on was removed from the cloud host (a stored log entry, not a Lock) | account, device |
| `cloud_phone_replaced` | A `cloud_push_register` gave a cloud registration another token, leaving the old one without that host's alerts | account, device |
| `cloud_alerts_off` | A `cloud_push_register` turned a cloud host's alerts off for a phone | account, device |
| `cloud_enrolled` | A cloud host spent its enrollment token | account, device |
| `cloud_locked` | A Lock entry was stored for a cloud host | account, device |
| `cloud_forgotten` | A cloud host left the account. `reason`: `account` (`POST /remote/cloud/forget`), `lock` (`cloud_forget`), `relay` (a connected host whose row is gone) | account, device, reason |
| `cloud_watch_cleared` | A host said to stop expecting check-ins, while the relay was. Recorded before any notice is queued | account, device, reason=`host` |
| `cloud_watch_ended` | A silent host got its last missed-check-in push | account, device |

Ids only: no token, email, name or label. A value that is not shaped like an id is written as `invalid`. The Expo tokens a notice needs travel beside the event and are never logged or kept with it.

## Two settings, both off

| Environment | With `1` |
|---|---|
| `SIDEBOARD_RELAY_STORE_EVENTS` | Events are also kept in the `account_events` table of the accounts database for 30 days. At most 200 per account and event in a day |
| `SIDEBOARD_RELAY_EVENT_IPS` | The client's address is added to the log line, and to the row when storing is on |

The table exists either way and is purged hourly, so rows kept earlier still expire after storing is turned off. Deleting an account deletes its rows. Turning either setting on for Sideboard's relay needs the privacy page to say so first.

The addresses are those `relayClientIp` sees ([self-hosted-relay.md](../self-hosted-relay.md): behind your own proxy, `SIDEBOARD_RELAY_TRUST_PROXY=1`).

## Account notices

The relay tells the account's phones when something new gets access to the account, or a phone stops getting alerts. There is no setting, and no app or host has to be updated: the push has the shape of a cloud push ([cloud-push.md](cloud-push.md)), a fixed title and sentence with a random id. No email, name, id of the account or address is in it.

| Event | Phones are told | Sent when |
|---|---|---|
| `credential_created` | "New sign-in on your account" | Every git-host sign-in, the first on a new Mac included |
| `provider_attached` | "A sign-in method was added to your account" | With the sign-in's own notice |
| `mac_registered` | "A Mac was added to your account" | A Mac the account did not have |
| `phone_paired` | "A phone was paired with your account" | Each pairing, a second one by the same phone too |
| `mac_forgotten` | "A Mac was removed from your account" | Only if a phone had alerts on for that Mac |
| `phone_unregistered` | "A phone stopped getting alerts from your Macs" | Turned off, unpaired, or its pairing replaced by another phone's. Its cloud alerts may go on |
| `cloud_alerts_off` | "A phone stopped getting cloud alerts" | Its Mac alerts may go on |
| `cloud_phone_removed` | "A phone was removed from your cloud host" | Only if it had cloud alerts on |
| `cloud_phone_replaced` | "A phone’s cloud alerts were moved" | A phone's push token changed, a reinstall included |

- **Who.** Every phone with alerts on for one of the account's Macs or cloud hosts, **read as the event is recorded**. A phone that pairs registers for alerts afterwards, so it is not among them, and what is registered or dropped later changes nothing that is queued. A removed Mac's phones are read before their rows go, and are told, and so is the token a moved cloud registration left. A phone that turned alerts off or was removed is not told of its own going. The new token of a moved registration is not told.
- **Once for one action.** Turning everything off drops the Mac alerts and then the cloud ones, as two messages. Within 10 minutes of the Mac notice, the cloud one for the same phone, still without Mac alerts, says nothing (kept in memory). In the other order both are said.
- **A new account is quiet.** No phone has alerts on when it first signs in, registers its first Mac and pairs its first phone.
- **Limits.** Per account and sentence: 2 in 15 minutes and 6 a day (`ACCOUNT_LIMIT`). One over the limit is not sent later. An event with no phone to tell uses none of it, and one with many counts once.
- **What limiting keeps** (`account_notice_counts`): the account id, which sentence and when, for 24 hours, whether or not events are stored. It is purged on the relay's 30-second sweep and deleted with the account.
- **Delivery** is the queue the host notices use (`cloud_notices`): one row for each 100 phones (Expo's limit for a request), every phone included, each kept until Expo takes it, not sent once a day old, deleted with the account.
- **Not told**, because nothing new is registered with the relay or the relay cannot tell it apart: a reconnect or resume; a saved credential or session token used from another device; `cloud_attach`; a cloud host enrolled (`cloud_enrolled`); a device added to a cloud host, or its first registration for cloud alerts; a Slack workspace or a Slack listener connected; an AI assistant approved on a Mac or cloud host.

## What a Mac starts with

A Mac the account store has only now enrolled has no phones. Deleting an account drops its Macs' push registrations, a new device row clears any left under that id, and the running relay forgets the pairing it held in memory for it.

## A cloud host that leaves

The relay tells the account's phones: those with alerts on for one of its Macs, and those enrolled on the host with cloud alerts on. It does this before the forget, which drops the host's own phone list. There is no setting. A phone with alerts off has given the relay no push token and is not told.

The notice is kept (`cloud_notices`) until Expo takes it, tried each minute, so it survives a redeploy. It is not sent once it is a day old. Deleting the account deletes its queued notices and the tokens in them. A failure to queue it is logged and never stops the forget. Push failures are logged in fixed words: Expo's own message can name a phone's token.

A connected host whose account was deleted is dropped with no notice and no event.

| What ends the watch for missed check-ins | Phones are told |
|---|---|
| `POST /remote/cloud/forget` | "A cloud host was removed from your account" |
| `cloud_forget` (Lock) | The same |
| The hub's sweep finds a connected host whose row is gone | The same |
| `cloud_deadline` with `within: null`, check-in on time | No. A host says this each time its last watched automation is paused or removed, which the person did |
| The same, check-in already overdue | "Your cloud stopped expecting automation checks after missing one". At most 1 per 15 minutes and 6 per day |
| Fourteen missed-check-in pushes sent | No more. They had fourteen |
| Account deletion (`revokeAccount`) | No. The account and its phones go with it |

The watch ending on a `null` and its `watch_ended` notice are one transaction. If the notice cannot be queued, the watch stays and the host's next `null`, a minute later, tries again (and records `cloud_watch_cleared` again).

## A Lock with no forget

A stored Lock entry stops the host's own pushes, `missed` included: no phone is enrolled on a locked host. Lock normally has the relay forget the host seconds later. If that never arrives, the host stays on the account, so two minutes after the entry is stored the account's phones get "Your cloud was locked and has stopped sending alerts", once a day at most. A forget in the meantime drops it.
