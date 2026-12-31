# What a prompt automation uses

The person does not describe an automation as files and limits: the Mac works it out and shows it once, as the approval ([cloud-automations-prompts.md](cloud-automations-prompts.md#what-a-run-uses)). `takeInventory(scheduleId)` (`cloud/automation/inventory/take-inventory.ts`) returns a `RunInventory`. **Nothing calls it yet**, and it sends nothing. It reads the job's code as text and runs none of it.

**The line it holds:** nothing is listed but single files the job was seen to use, or its own code opens or loads. No folder is ever listed, because the folders beside a job's own can hold private material.

## Method

| Step | File | What |
|---|---|---|
| Past runs | `past-runs.ts` | Commands, files, tools, MCP servers and messages sent, from the kept run chats, and from the turns that answered what a run posted to another chat. A reply is the turn whose message is the very text a run sent, at that time. No other turn of that chat is read. Sites, MCP servers and the web come from the runs themselves, never a reply |
| Follow | `follow-files.ts`, `source-*.ts`, `shell-words.ts` | What the scripts its runs start import, open and write (Python, JavaScript and TypeScript, shell), their key names, sites, programs and queries. A script only a reply ran is listed, not followed |
| Instructions | `take-inventory.ts` | The agent's instruction file, those where the job runs, `MEMORY.md` there, what they `@`-import, and skills past runs used |
| Proposal | `agent-pass.ts` | `claude -p` with no tools, no MCP and no settings, in an empty folder: keep or set aside each file, with a reason |
| Gate | `file-gate.ts` | What may be listed, whoever proposed it |

A job with no past run cannot be switched on, and neither can one the proposal did not finish for.

## What may be listed

- One existing file under home: never a folder, pattern, link or hard link (`readNamedFile`), nothing from Sideboard's data folders.
- Not refused by path (`secret-paths.ts`); such a file is never opened.
- No key in it (`secret-content.ts`): known shapes, `password = "…"` spellings, and any value this Mac holds as a key.
- Within 50 files, 5 MB read and 5 MB written.
- A file the job writes is state only if it holds data. Code, instructions and `.md` stay read-only and are said so.
- A file the checkout brings is not listed: tracked, and the same as `origin/HEAD`.
- **The job's folders are those of the scripts its runs start**, not one it changes to before starting them. Outside them a file is taken only when the job's own code opens or imports it, or a run used it. Code out there is followed only to what it loads; what else it names is reported, not collected.

A refused file the job cannot run without is a blocker; any other is in `cannotFollow`.

## What the proposal may do

It is a model reading files that a stranger may have written into, so code bounds it. It may set aside only a file seen in past runs or merely spelled in the code (never one the prompt names, or the code opens, writes or imports), and each one set aside is shown. It may add only a file of the job folder whose name the job's words or code spell. It is shown the prompt, the commands and the code the job runs, with anything shaped like a key taken out.

## Queries

Read as the exact text sent: literals, joined literals, constants, f-strings and templates of constants, and helpers that pass the query on, across files. So one sent only on a finding is listed. Only a single statement that reads is listed: the Management API's `read_only` leaves the transaction writable. A query built while the job runs, a part of a longer text, one kept under a name nothing uses, a write, or one whose project cannot be told is in `notCovered`, and the cloud refuses it.

"Reads" is judged from the text, the way Postgres reads comments and quotes (`read-only-sql.ts`): one `select`, calling only built-in functions known to read. A project's own function may do anything, so a query that calls one is left out.

## Re-check

`TakenInventory.seen` keeps a stamp of every file looked at, and what the job's words and code reach. `inventoryStale` compares stamps and the prompt, schedule and project. `inventoryChanges` reads the files again, asks no model, and returns what is reached now and was not: a file, instruction file, site, key, program, query, Supabase project or Vercel id. Empty means an edit changed only contents, which follow without asking.

## What it can miss

It is a reader of text, not the program. A miss that leaves a file or query out is loud in the cloud only if the job fails on it, so the trial run before arming is still needed.

- A path, query or program computed while the job runs (a name from data, a date, an environment value), or reached through a library call that is not recognised as opening.
- Code in other languages, inline code (`python3 -c`, a here-document), and what an installed package or program reads for itself (its settings file, its sign-in). What a launcher such as `poetry run name` starts, when it names no script (reported).
- A query a shell script sends (`curl`), or one the code reads from a file (reported).
- A branch no past run took, when what it needs is not spelled in the code.
- A data file that code outside the job folder opens (reported in `cannotFollow`).
- A file a past run named by a shell variable or a pattern.
- Instructions loaded another way than the files above, and memory files `MEMORY.md` only links to.
- A key of a shape it does not know, under an ordinary name, that this Mac does not hold.

It can also list too much: a file a past run read once that the proposal kept. The approval shows every file with where it was seen.
