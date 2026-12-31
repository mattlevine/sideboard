# What a prompt automation uses

The person does not describe an automation as files and limits: the Mac works it out and shows it once, as the approval ([cloud-automations-prompts.md](cloud-automations-prompts.md#what-a-run-uses)). `takeInventory(scheduleId, answers?)` (`cloud/automation/inventory/take-inventory.ts`) returns a `RunInventory`, with `asks`, `unchecked` and `outsideInstructions` beside it. The approval screen calls it ([cloud-automations-mac.md](cloud-automations-mac.md)), once the person has been told what is sent. It sends nothing to the cloud; its model is sent the prompt, commands and code. It reads the job's code as text and runs none of it.

**The line it holds:** the automation's own folder and what the job actually uses, one file at a time. No folder is ever listed, because the folders beside a job's own can hold private material.

## Method

| Step | File | What |
|---|---|---|
| Past runs | `past-runs.ts` | Commands, files, tools, MCP servers and messages sent, from the kept run chats of runs on this Mac (a cloud run's chat holds words only), and from the turns that answered what a run posted to another chat. A reply is the turn whose message is the very text a run sent, at that time. No other turn of that chat is read. Sites, MCP servers and the web come from the runs themselves, never a reply |
| Follow | `follow-files.ts`, `prompt-names.ts`, `source-*.ts`, `shell-words.ts` | What the scripts its runs start import, open, write and start in turn (Python, JavaScript and TypeScript, shell), their key names, sites, programs and queries. A script only a reply ran is listed, not followed |
| Instructions | `take-inventory.ts` | The agent's instruction file, those where the job runs, `MEMORY.md` there, what they `@`-import, and skills past runs used |
| Proposal | `agent-pass.ts` | `claude -p` with no tools, no MCP, no settings and no saved session, in an empty folder: keep or set aside each file, with a reason |
| Gate | `file-gate.ts` | What may be listed, whoever proposed it |

A job with no past run cannot be switched on, and neither can one the proposal did not finish for.

## What may be listed

- One existing file under home: never a folder, pattern, link or hard link (`readNamedFile`), nothing from Sideboard's data folders.
- Not refused by path (`secret-paths.ts`); such a file is never opened.
- No key in it (`secret-content.ts`): known shapes, `password = "…"` spellings, and any value this Mac holds as a key.
- Within 50 files, 5 MB read and 5 MB written. A file that is left out takes none of it.
- At most 50 Vercel projects; more is a blocker and the person chooses, never a silent cut.
- A file the job writes is state only if it holds data. Code, instructions and `.md` stay read-only and are said so.
- A file the checkout brings is not listed: tracked, and the same as `origin/HEAD`.
- **The job's own folder is where the script its runs start first is**, not one it changes to, nor one a later step is in. Outside it a file is taken only when a past run used it, or the job's code opens, loads or starts it. What is merely named there is reported.
- A script is the job's program when a run started it, the prompt gives its command or says to run it, or followed code starts it. A file the prompt says not to read is left out unless the code opens it.

A refused file the job cannot run without is a blocker; any other is in `cannotFollow`.

## What the proposal may do

It is a model reading files that a stranger may have written into, so code bounds it. A file only seen in passing (read or written in a past run, or spelled and not opened) goes only when the model says to keep it; silence, or a model that did not finish, leaves it out. It cannot set aside what the prompt says to run, or the code opens, writes, loads or starts, or an instruction file. Each one left out is shown. It may add only a file of the job's folder whose name the job's words or code spell. It is shown the prompt, the commands and the code the job runs, with anything shaped like a key taken out.

## What the person is asked

`asks` holds what the files cannot say; taking the inventory again with `answers` fills it in.

| Ask | When | Answer |
|---|---|---|
| `vercel` | No team and project id in code, prompt, commands, or a `.vercel/project.json` or `repo.json` link of the job's folders (read for the ids, not sent); or the job tells the CLI `--all`, or a team by name (`-S`, `--scope`) whose id it does not spell, which a link does not override. It carries `teamSlug`, `allProjects` and any ids found, so the person picks or confirms from the connected account and types nothing. The run reads only the projects chosen, `--all` included ([the host narrows it](cloud-automations-prompts.md#a-runs-vendor-requests)), and a run takes 50: any more are left out, with a note | `vercel` |
| `supabase-project` | A query's project is not named in the code | `supabaseProject` |
| `post-chat` | The job sends to a chat and no link, id or past send says which. A chat named only where the prompt says not to post is said, not set | `postChatId` |
| `functions` | Queries left out only for calling functions of the project's own | `functions` (names) |
| `unchecked` | A query of the job's would not be sent (below) | `accepted` (ids) |

`outsideInstructions` lists the instruction and memory files from outside the job's folder, so the screen shows them apart; `answers.without` removes any of them. The screen keeps the answers and passes them each time it takes the inventory.

## Queries the run would go without

A query the cloud would refuse loses whatever it checks, without a sign. So each one is in `unchecked` (and said in `notCovered`), shown apart from the notes, and the automation is blocked until the person accepts it: built while the code runs, not a read, calling a function not allowed, project unknown, over the cap, holding a key, sent by a shell command, written in the prompt, or written by the agent in past runs. The one note that needs no acceptance is a query no code uses. An `id` follows the statement that sends it, or the query's text, so an edit elsewhere does not ask again and a new one does.

## Keys

A command whose arguments may hold a key is not fixed, a query holding one is not listed, and `seen.reach` names queries by hash.

## Queries

Read as the exact text sent: literals, joined literals, constants of this file or an imported one, f-strings, templates, `.format`, `%` and `join` of a list written out or of a generator over one (with no condition, and not a set, whose order changes), once for each call of a helper and each item of a loop over a written-out list or dict. So one sent only on a finding is listed. Only a single statement that reads is listed: the Management API's `read_only` leaves the transaction writable. A query built while the job runs, a part of a longer text, one kept under a name nothing uses, a write, or one whose project cannot be told is in `notCovered`, and the cloud refuses it.

A query is listed only as it is sent. A parameter, loop item or name that is written again after it was given (`sql = sql + …`, `sql += …`, `sql = rewrite(sql)`, `body['query'] += …`, a list that is added to) is not told, whatever it first held; a trim that changes nothing is the exception (`source-values.ts`). Following files keeps the first value, so a tidied path still follows.

Supabase's log reads (`/analytics/endpoints/logs`) are SQL of its log store. The cloud bounds them by the limits and does not check them against the list, so they are neither listed nor reported (`source-logs.ts`): the call's own endpoint decides, and where a helper serves both, the tables read.

"Reads" is judged from the text, the way Postgres reads comments and quotes (`read-only-sql.ts`): one `select`, calling only built-in functions known to read. A project's own function may do anything, so a query that calls one is left out until the person allows that function by name.

## Re-check

`TakenInventory.seen` keeps a stamp of every file looked at, except those a run writes, and what the job's words and code reach. `inventoryStale` compares stamps and the prompt, schedule and project. `inventoryChanges` reads the files again with the person's answers, together with the ones the approval read (`seen.analyzed`, since past runs age out), asks no model, and returns what is reached now and was not: a file, instruction file, site, key, program, query, query the run would go without, Supabase project, Vercel id, team name or `--all`. A file the approval read that can no longer be read as code is returned too. Empty means an edit changed only contents, which follow without asking.

## What it can miss

It is a reader of text, not the program. A miss that leaves a file or query out is loud in the cloud only if the job fails on it, so the trial run before arming is still needed.

- A path, query or program computed while the job runs (a name from data, a date, an environment value), or reached through a library call that is not recognised as opening.
- Code in other languages, inline code (`python3 -c`, a here-document), and what an installed package or program reads for itself (its settings file, its sign-in). What a launcher such as `poetry run name` starts, when it names no script (reported).
- A value from the environment, a settings file, a class's own fields, or a loop over anything not written out. A script started under a name that cannot be told blocks.
- A query a shell script sends (`curl`), or one the code reads from a file (reported).
- A query or request body that a called function changes in place.
- A project table named like a log source (`edge_logs`), queried from a constant no readable call sends, in a job that also reads logs.
- A branch no past run took, when what it needs is not spelled in the code.
- A data file that code outside the job folder opens (reported in `cannotFollow`).
- A file a past run named by a shell variable or a pattern.
- Instructions loaded another way than the files above, and memory files `MEMORY.md` only links to.
- A key of a shape it does not know, under an ordinary name, that this Mac does not hold.

It can also list too much: a file a past run read once that the proposal kept. The approval shows every file with where it was seen.
