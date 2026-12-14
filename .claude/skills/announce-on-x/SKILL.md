---
name: announce-on-x
description: >-
  Post a ship note to @sideboard_build on X when a Sideboard pull request
  merges. Read the PR and the content brand guide, then write the text and
  an optional image. Use in the same turn as the merge. Do not schedule a
  catch-up.
---

# Announce a merged PR on X

Post to [@sideboard_build](https://x.com/sideboard_build) when a pull request merges to the default branch of `mattlevine/sideboard`. One post per pull request, or a recorded skip. Do not announce any other repo.

The project's announce setting decides whether you ask first (Settings → Projects → Public posts (X), the autonomy dial; PR and issue comments are a separate setting). It is **Ask first** unless the person changed it. `post.mjs` reads the same setting and refuses to post under Ask until the person tapped Post on that exact draft. Check it with `node .claude/skills/announce-on-x/post.mjs policy`.

- **Ask first** (default): write the post, run `draft`, and call `ask_user` with the `askUser` payload it prints, unchanged. The person sees the exact text (and image) on Needs you with **Post** and **Don't post**. Stop there. When the answer is Post, run `post` with the same `--pr`, `--text`, and `--image`. When it is Don't post, run `skip`. A merge turn ends with the draft waiting; that is not a missed announce. When the merge landed several pull requests, draft and ask for the first one only; after its answer, draft and ask for the next.
- **Allow**: post without asking.
- **Never**: do not write a post. Run `skip --reason "posting set to never"` for each pull request.

The account keys `X_API_KEY`, `X_API_KEY_SECRET`, `X_ACCESS_TOKEN`, and `X_ACCESS_TOKEN_SECRET` are already in the environment (Settings → Environment, account scope). Do not print them, pass them on a command line, or copy them into the repo.

## When

You just merged onto the default branch. Before the turn ends, draft, post, or skip each pull request that merge landed, as the setting says. A stack merge can land more than this thread's pull request. Do not schedule a later job.

## Read

1. [docs/brand/content-brand-guide.md](../../../docs/brand/content-brand-guide.md). For a post, use the voice (section 3), the terms (section 4), the claims ledger (section 5), and the launch-note row in section 7. The six-page site arc does not apply.
2. The pull request: `gh pr view <n> -R mattlevine/sideboard --json title,body,mergedAt,baseRefName,state,url,files`. Confirm `state` is `MERGED` and `baseRefName` is the default branch. Read the diff only far enough to say what a developer can now do, see, or trust. `gh pr diff <n> -R mattlevine/sideboard --name-only` is enough when the body already says it.

Leave out anything the diff does not show. Leave out numbers, testimonials, certifications, and "the only" unless section 5 already allows that sentence and this PR is that fact. Do not put tokens, customer data, or internal hostnames in the post.

## Write

One or two short sentences about what this pull request changed. A standing description of Sideboard is not the note. Address the reader as "you" when you address anyone. Sideboard is third person and capitalised. Sentence case. No exclamation marks, emoji, or reassurance ("rest easy", "totally safe", "don't worry"). The launch-note shape is the model: "Each agent now gets its own git worktree." Do not reuse that sentence unless this PR is that change. Do not claim that Sideboard runs against a VPN-only API. Every rival already does that.

No need to include a link. Leave out the pull request URL and sideboard.build. The account profile already points at the site, and the same link on every post would attach the same preview card. The poster sends the text as written. Keep it at or under 280 characters.

Sideboard is an ADE (agent development environment) whose wedge is the orchestration tier. When a post names what Sideboard is, say ADE or agent development environment, so the note matches `#ADE`. The shape is the checkout, the board, and the orchestrator on this Mac. Do not call Sideboard an "agent IDE" as the standing category. Do not write that Sideboard is not an ADE. Do not write that it has no editor, terminal, or browser. The desktop has a file editor, a terminal, and a URL preview. Everything else in the post is plain words: name the tools (Claude Code, Codex), not "harness"; say "its own git worktree", not "the checkout is the unit"; see Plain words first in `docs/brand/content-brand-guide.md`. Name the topic that was being worked on.

Tags are for findability, not decoration. End almost every post with `#ADE #CodingAgents`. When you use `#ADE`, say ADE or agent(ic) development environment in the sentence so the tag is not stranded next to unrelated #ADE noise (cosplay, tickers). Never more than those two. Do not use `#MCP`, `#AgentIDE`, or a third tag as standing practice. Do not @-mention people unless this pull request answers them by name. Tags count toward the 280-character limit.

## Image

Attach an image only when the change is easier to see than to read. Prefer a real screenshot of this product (a file in the PR, or a capture of the running app). Do not invent a fake screen of Sideboard.

The frame must be the product window only — not the desktop, and not other apps behind or beside it. Other IDE windows, browsers, Slack, mail, and personal files in the shot look bad and do not ship.

Capture with the skill helper (window-only `screencapture`; falls back to an Electron window when the packaged Sideboard process is not the one on screen):

```sh
.claude/skills/announce-on-x/capture-app.sh --out .context/cli/announce.png --hide-others
```

`--hide-others` hides every other visible app for the shot and restores them after. Prefer that when anything else is on screen. Do not use a full-display `computer_use` screenshot for the post unless you have already hidden other apps and cropped to the product window. Retake if another app, a desktop icon pile, or wallpaper dominates the frame.

If you cannot capture it and a still would carry the same sentence, generate one image: dark ground, that one sentence, sentence case, no extra claim. Save it under `.context/cli/` and pass `--image`. If the upload fails, post the text without the image.

## Send

From the repo root. The script checks the token is `@sideboard_build`, refuses a second post for the same PR, and writes `~/.sideboard/x-announced.json`. Exit code 3 means another announce holds the lock. Retry this PR in this turn after it clears. Do not schedule a later job. Exit code 5 means the draft is still waiting on Post (or was never drafted): do not retry in a loop and do not work around it.

```sh
# Ask first: draft, then ask_user with the printed askUser payload
node .claude/skills/announce-on-x/post.mjs draft --pr <n> --text "<text>" [--image .context/cli/<file>.png]
# After Post (or under Allow)
node .claude/skills/announce-on-x/post.mjs post --pr <n> --text "<text>" [--image .context/cli/<file>.png]
```

Changing the text or the image after the person tapped Post makes a new draft; ask again. `--dry-run` applies the gate and prints what would post without touching X. Use it when testing this skill.

A skip is for a merge a reader would not notice: dependency-only bumps, CI, formatting, review nits, or a release PR whose user-visible notes were already posted with their own pull requests. Say why in a few words.

```sh
node .claude/skills/announce-on-x/post.mjs skip --pr <n> --reason "ci only"
```

Do not skip a change to what a developer can do, see, or trust, unless the person tapped Don't post or the setting is Never.
