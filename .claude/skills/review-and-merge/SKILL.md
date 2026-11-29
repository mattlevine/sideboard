---
name: review-and-merge
description: >-
  Review this PR (or worktree), fix blocking review findings and nits,
  push, then merge once every blocker is gone. Use when the user asks to
  review and merge, land with fixes, address review comments then merge,
  or clear nits and ship. Do not merge while a blocker or a required
  check you could not clear remains.
---

# Review and merge

End-to-end land: review this pull request, fix what should be fixed, push, then merge once every blocker is gone. Invoking this skill authorizes merge **only** under that cleared-blockers condition. It is not a blank check to merge a still-blocked PR. Do the full loop without waiting for a second “please merge” when the gate below is met.

This is not the Review button. [`.claude/skills/review/SKILL.md`](../review/SKILL.md) (`/review`) recommends Approve / Approve with nits / Request changes / Needs more information, then **stops**. Use this skill when the user already asked to land the PR.

Findings bar (correctness, risk, tests, scope; blocking vs nit): that review skill. Do not copy it here.

## 1. Orient

Identify the PR for this worktree (`gh pr view -R mattlevine/sideboard`, or the Sideboard PR already on the turn). Stay on that branch. Fixes land there. If no open PR exists for this branch, stop and say so. Do not open one from this skill.

Fetch review threads and comments from humans and bots. Prefer GraphQL review threads (`isResolved`) over REST `/pulls/{n}/comments` (no resolved flag).

Write bulky `gh api` JSON to `.context/cli/` and read a slice. Never dump it into chat.

```bash
gh api graphql -f query='
query($owner:String!,$name:String!,$n:Int!) {
  repository(owner:$owner, name:$name) {
    pullRequest(number:$n) {
      reviewDecision
      reviews(first: 20) {
        nodes { author { login } state body submittedAt }
      }
      reviewThreads(first: 50) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isResolved
          isOutdated
          path
          comments(first: 20) {
            nodes { author { login } body url createdAt }
          }
        }
      }
    }
  }
}' -F owner=mattlevine -F name=sideboard -F n=<n> \
  > .context/cli/review-and-merge-threads.json
```

Paginate while `pageInfo.hasNextPage`. Keep threads where `isResolved == false`. Also read Sideboard `diff-comment` attachments when the user left line comments on the diff.

## 2. Review

Apply the readiness bar in [`.claude/skills/review/SKILL.md`](../review/SKILL.md). Write a short **Recommendation** in chat — exactly one of Approve, Approve with nits, Request changes, Needs more information — and why, in 1–3 sentences.

Then keep going. A blocker you can fix is not a stop. Stop before the fix pass only when:

- the recommendation is **Needs more information**, or
- a true blocker you cannot fix alone is already clear (missing secrets, a product or security decision, failing CI you cannot unblock).

Do not submit a GitHub review that requests changes for issues you are about to fix. Do not `ask_user` when you can fix and the merge gate will be met. The gate in §5 still applies after the fix pass.

## 3. Address

Fix **blocking** findings and **nits** from your own review, unresolved GitHub review threads, and `diff-comment` attachments.

Triage each note the same way as [`.claude/skills/bugbot-follow-ups/SKILL.md`](../bugbot-follow-ups/SKILL.md):

- **Already fixed** — skip.
- **Human dismissed** — skip (won’t-fix, false positive, or “fixed in #N”).
- **Wrong, or style-only rigor the file does not have** — skip. Bots are not always right.
- **Accept** — still wrong, discrete, and the author would fix it.

Commit and push on this branch (`git push -u origin HEAD`). Commit only the review fixes. If the worktree also holds unrelated dirty changes, stop and name them. Do not merge that state. Do not force-push `main` / `master`.

When the user named a CI or review goal (green checks, Greptile, or another bot score), enter the watch-fix-push loop in `/long-running`. Detach `gh pr checks --watch -R mattlevine/sideboard` and loop `wait_for_job` until it finishes. Do not ask the human to poll. Read that reviewer’s latest comment and unresolved threads, fix what you accept, push, and wait for the refresh. Cap about 5 iterations, then report leftovers. Do not invent a vendor trigger.

## 4. Re-check

After the pushes, confirm every blocker is gone. Resolve each review thread you fixed:

```bash
gh api graphql -f query='
mutation($id:ID!) {
  resolveReviewThread(input: {threadId: $id}) { thread { isResolved } }
}' -f id=<thread-id>
```

Leave skipped threads unresolved. Do not leave the PR in a request-changes state you could have cleared.

If any blocking finding is still open, or required checks still fail for a reason you could not clear, stop. Do not merge. Reply with **Request changes** or **Needs more information** and name what is still blocking. Nits that remain are not blockers. Once blockers are gone, optional polish can ship.

## 5. Merge

**Merge gate (hard rule).** Merge only when the applied fixes removed **all blockers** and required checks are passing. If any blocking finding remains after the fix pass, or CI / required checks still fail for a reason you could not clear, do not merge. Stop with **Request changes** or **Needs more information** and say what is still blocking.

Nits alone must not block merge once blockers are gone. Optional polish can ship with **Approve with nits**.

If checks are still running, wait with `/long-running` before merging. Then apply the gate again.

- A stack (`gh stack view` shows one): `gh stack merge`.
- Otherwise the repo default: mark a draft ready if GitHub requires it (`gh pr ready -R mattlevine/sideboard`), then `gh pr merge --squash --delete-branch=false -R mattlevine/sideboard`.

Confirm `gh pr view` reports `MERGED`.

Do not merge when a blocker remains, when Needs more information remains, or when a product or security decision still needs a human. Do not pass `--admin` to get past the gate. Do not force-push to `main`. Do not merge locally into the main checkout.

In the same turn the merge lands on the default branch, follow [`.claude/skills/announce-on-x/SKILL.md`](../announce-on-x/SKILL.md) (`/announce-on-x`). Post or skip each pull request that merge landed. Do not schedule a catch-up.

## Do not

- Treat this as the Review button. `/review` stops after the recommendation.
- Open a second PR for the fixes.
- `ask_user` after the recommendation when you can fix and merge.
- Merge a PR that still has a blocker, or failing required checks you could not clear. Nits are not blockers.
- Merge from a dirty unrelated worktree state.
- Dump thread JSON into chat.
