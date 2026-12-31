# The relay's account events and host notices

Code: `relay/account-events.ts`, `relay/cloud-push.ts` (`notice`), `relay/cloud-hub.ts` (`announceRemoval`).

## Events

Each is one log line, `account event: <name> account=… device=… provider=… reason=… ip=…`, with only the fields it has.

| Name | When | Fields |
|---|---|---|
| `sign_in` | A git-host sign-in succeeded | account, provider |
| `credential_created` | That sign-in made a new Mac credential (each one does) | account |
| `provider_attached` | A provider the account had not used was added to it, by linking or a verified email match | account, provider |
| `mac_registered` | A Mac registered for the first time | account, device |
| `phone_paired` | A pairing code gave a phone its session token | account, device (the Mac) |
| `cloud_enrolled` | A cloud host spent its enrollment token | account, device |
| `cloud_forgotten` | A cloud host left the account. `reason`: `account` (`POST /remote/cloud/forget`), `lock` (`cloud_forget`), `relay` (a connected host whose row is gone) | account, device, reason |
| `cloud_watch_cleared` | A host said to stop expecting check-ins, while the relay was | account, device, reason=`host` |
| `cloud_watch_ended` | A silent host got its last missed-check-in push | account, device |

Ids only: no token, email, name or label. A value that is not shaped like an id is written as `invalid`.

## Two settings, both off

| Environment | With `1` |
|---|---|
| `SIDEBOARD_RELAY_STORE_EVENTS` | Events are also kept in the `account_events` table of the accounts database for 30 days. At most 200 per account and event in a day |
| `SIDEBOARD_RELAY_EVENT_IPS` | The client's address is added to the log line, and to the row when storing is on |

The table exists either way and is purged hourly, so rows kept earlier still expire after storing is turned off. Deleting an account deletes its rows. Turning either setting on for Sideboard's relay needs the privacy page to say so first.

The addresses are those `relayClientIp` sees ([self-hosted-relay.md](../self-hosted-relay.md): behind your own proxy, `SIDEBOARD_RELAY_TRUST_PROXY=1`).

## A cloud host that leaves

The relay tells the account's phones: those with alerts on for one of its Macs, and those enrolled on the host with cloud alerts on. It does this before the forget, which drops the host's own phone list. There is no setting. A phone with alerts off has given the relay no push token and is not told.

The notice is kept (`cloud_notices`) until Expo takes it, tried each minute for a day, so it survives a redeploy. A failure to queue it is logged and never stops the forget.

| What ends the watch for missed check-ins | Phones are told |
|---|---|
| `POST /remote/cloud/forget` | "A cloud host was removed from your account" |
| `cloud_forget` (Lock) | The same |
| The hub's sweep finds a connected host whose row is gone | The same |
| `cloud_deadline` with `within: null`, check-in on time | No. A host says this each time its last watched automation is paused or removed, which the person did |
| The same, check-in already overdue | "Your cloud stopped expecting automation checks after missing one". At most 1 per 15 minutes and 6 per day |
| Fourteen missed-check-in pushes sent | No more. They had fourteen |
| Account deletion (`revokeAccount`) | No. The account and its phones go with it |

A Lock entry that is stored without a `cloud_forget` leaves the host on the account, and its own pushes, `missed` included, stop: no phone is enrolled on a locked host.
