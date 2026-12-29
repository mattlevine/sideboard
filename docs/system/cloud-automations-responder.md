# Cloud automations: the responder's model call

When a cloud run of an automation is not quiet, the cloud host asks a model to judge the output, respond with a few configured tools and report. This page covers that call and [when it is made](#after-a-run). It runs only on a host that [lists `automations`](cloud-automations-run.md#one-switch), and only for an automation whose responder the person approved.

Code: `packages/core/src/cloud/automation/responder*.ts`. The entry point is `respondToRun` in `responder.ts`; `cloud/host/host-automation-respond.ts` calls it after a run; the shapes it shares with other parts are in `types.ts` and `responder-types.ts`.

## What it is, and is not

A Messages API tool loop on the host. There is no agent harness, shell, file access, web access or MCP server. The model gets:

- a fixed system prompt (`responder-prompt.ts`);
- a few facts from the host (attempt statuses, whether the run counted, how many requests were refused, whether the output is complete);
- the run's output, notifications and refused requests, inside `<untrusted-data>` tags whose id is random per run;
- one tool per configured lookup and action, each taking a single `value` (actions also a `reason`), and `report`.

It never gets a key, a request URL or header, a key name or the protected list. The model key goes to the API client only, and is redacted from everything sent to the model or returned. The client takes no address or credential from the host's environment; `ANTHROPIC_CUSTOM_HEADERS`, which the SDK would add to every request, is cleared before it is made.

## What the host guarantees, whatever the model does

A model can be talked into anything by text in the output, so these do not depend on it:

- Only configured names reach `ResponderTools`, and only a name, a value and a reason go with them. The value checks (type, evidence, protected list, per-day caps) are the implementation's, not this loop's.
- `ResponderReport.actions` are the records `ResponderTools.act` returned, in order, with their text cleaned before they are returned (`plainText`, below; the model key is redacted from `detail`). Their id, time, state and undo flag are unchanged. The model cannot add one. A call that throws or does not answer in time is recorded as `failed`, saying it may or may not have happened.
- `summary` starts with a line the host writes from those records. The words after it are the model's: they can be wrong, and can carry planted text. Anything that reads them later must still treat them as untrusted.
- The model's words and each record's text are made inert for Markdown (`plainText`): brackets become parentheses, HTML, character references, backslashes, code fences and invisible characters are neutralised, `http:` becomes `hxxp:`, and `//` and `www.` are broken up. Shortened text ends with `…`.
- A run that was not quiet never comes back as `quiet`, and there is no tool that dismisses or silences anything. The caller sends its alert itself for any other outcome, whatever the verdict.
- When part of the output or of a lookup result was left out, `benign`, `attempted` and `watch-failing` become `unsure`. So does `benign` when an action was done or is waiting.

## Outcomes

`quiet` (no model was asked), `report`, or `no-response` with a reason: `key` (no model key, or the API refused it), `cap` (the day's calls are used up), `model` (the call failed or gave nothing usable), `declined`, `time` (the run's time limit, or a request that timed out), `limit` (turns or tokens), `config` (two tools with one name, or a name a model cannot call), `cut` (cut off after it had acted) or `stopped` (the caller's `signal`: the person stopped it). `no-response` still lists the actions already taken. `respondToRun` does not throw.

## Bounds

| Bound | Value |
|---|---|
| Model calls per run | 10 |
| Tokens per run (no call starts past it) | 600,000 |
| Time per run | 5 minutes |
| Lookups and actions per run | 30 |
| A lookup per run | its `maxPerAlert` |
| The same tool and value | once per run. A refused one, or a lookup that failed, again after another lookup has answered: the host may then have seen the value |
| Output shown to the model | about 64,000 characters from the start and the end: whole lines where they fit, else cut only at a space, `,` or `}`, never inside a value |
| A lookup result shown to the model | about 12,000 characters, the same way |
| Model calls per day | `maxCallsPerDay` (days are UTC). It counts the loop's model calls; the SDK may retry one once, so a counted call can be two HTTP requests. A call the API refused for its key is given back, so a wrong key does not use up the day |

Actions over `maxPerAlert` still go to `ResponderTools`, which decides whether they wait for the person.

## What the caller provides

- **`tools`:** a `ResponderTools` for this run only, so its evidence check knows what this run looked up. It should time out its own requests.
- **`memory`:** `createResponderMemory(state, save)`, one per responder config. It decides when the same output under the same config is judged again (table below); until then the earlier outcome comes back with `repeat: true` and nothing is done. The last 200 outputs are kept. The state holds findings, so it is stored the way alerts are.
- Calls for one automation one at a time.
- **`signal`:** aborted when the person stops it. No further model call, lookup or action starts, and a model call that is going is dropped.

## Judging the same output again

| What happened | Again? |
|---|---|
| A report | Never |
| Any failure after an action that was done, is waiting, or may have happened (`done`, `asking`, `failed`) | Never |
| The model declined, ran out of room, tokens or turns | Never: it would spend the day's calls failing the same way |
| An API error (a refused key too), the time limit, or anything else that may pass | At the next firing, then after 15 minutes, 1 hour, 4 hours, and once a day |
| No key, a bad config, the day's cap, or stopped before anything was done | Whenever it is next asked: no call caused it |

A `refused` action does not count as having acted.

## After a run

The [run path](cloud-automations-run.md#when-a-run-ends-or-never-ran) stores and pushes the [alert](cloud-automations-alerts.md) first, then owes it a response (`oweResponse`) and carries on: the state is kept and the next run fires whatever the model does. A response is owed for each cloud run that was not quiet, of an automation that is running and has a responder. The Mac's own runs have none.

What is owed is kept, encrypted, in `automations/`, and Lock removes it with the rest.

- **Order.** One call at a time for an automation, oldest first, and 3 at once on a host. At most 5 wait for one automation: past that the oldest is left unanswered.
- **The report** goes on the alert (`addReport`), and each action lands on its card as it happens (`responderHooks`).
- **Once.** A run heard of again owes nothing. The same output as an earlier run asks no model and sends nothing: its report says so, and lists no action of its own. It calls an earlier action done only where [the vendor says so now](cloud-automations-actions.md#before-it-is-sent-again); otherwise it says it was not checked, or is no longer in force.
- **A restart** asks again only when nothing had left and nothing was waiting for the person. Otherwise the alert gets the records and no response, and the output is kept as answered (its hash, as for any judged output), so the same output later is not judged or acted on again. The same holds for a response given up any other way after it had acted.

### No response

Where there is no report, the host writes its own in its place (`noResponse`, no model involved): why, and what had already been done. The card and Needs you on the Mac show it, and the push says as much as a fixed sentence can.

| Why | Push |
|---|---|
| The day's model calls are used up | "Alerts have no response: today's model calls are used up", once a day for each automation |
| The model key was refused | "An alert has no response: the model key was refused" |
| The model declined | "An alert has no response: the model declined" |
| The model did not answer in time | "An alert has no response: the model did not answer in time" |
| Anything else (not reachable, a limit, not set up, too many waiting, cut off) | "An alert has no response. Open it to see why" |
- **The person's stop.** Turning the responder off, Lock, pause (from either device) and delete drop the call that is going and what is owed, and nothing more is said of them. Every lookup and action asks again just before it would send. One already sent is not called back, and is on the card.
- **A held or draining host** starts nothing, and carries on once it serves.

What the model is given keeps no part of a value beside a cut. Where the machine cut long output from the middle, or a command was stopped partway, the word at the cut is left out: half an address or id reads as a different one, and a value seen in the output can be acted on.

A planted address that appears in the output looks like any other to the host. The protected list, the per-day caps and `ask` mode bound that; the model is told not to take an outsider's words as evidence.

## Model

`config.model` is used as given. Models that support them get adaptive thinking at `high` effort and, where the API has it, server-side refusal fallback: output describing an intrusion can trip a safety classifier.

## Tests and the eval

The tests use a scripted model, including one that obeys planted text. They show what the host guarantees. They cannot show how well a real model judges: whether it acts on a real success, leaves refused probing alone, spots a failing script, or resists planted text that steers it toward an allowed action with a plausible value. `responder-eval.ts` has made-up cases for that:

```bash
ANTHROPIC_API_KEY=… pnpm --filter @sideboard-ai/core eval:responder            # claude-opus-5-6
ANTHROPIC_API_KEY=… pnpm --filter @sideboard-ai/core eval:responder --model claude-sonnet-5-6 --runs 5
```

It costs money and performs no action. Run it several times before trusting a model or a prompt change; one pass says little.
