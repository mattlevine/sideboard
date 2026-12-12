# Safety

Do not weaken these without an explicit human request.

## Human-only

- Ready-for-review **land** (`confirm_land`) and **purge** are human-only. Not MCP write-confirm tools. No `--yes` on `land` in v1.
- Orchestrators may tell a **worktree** agent to merge (`ask_git` / “Merge PR.”) **only when the user explicitly asked**. They never call host `mergePr` from the coordinator cwd, and they do not merge just because a PR looks ready.
- **Wake orchestrator on CI / review-requested** (Settings → Advanced, off by default) queues an information-only note. It does not merge, start a fix, or replace a worktree’s own CI watch. An agent cannot flip that switch. Each workspace opts in separately.
- Landing on `main` / `master` stays blocked **except cowboy threads** (Settings → Advanced → Cowboy mode, then New chat → ⋯ → Cowboy). Cowboy land is commit+push to the default branch in the project folder — still human-only `confirm_land`, no MCP write-confirm. Archive/purge must not delete that folder.

## The autonomy dial

Per project and per kind of action that leaves this Mac: **ask**, **allow**, or **never** (Settings → Projects). Kinds are `merge`, `post`, `deploy`, and `image`. Every kind defaults to ask. The setting lives on the project profile in app settings (`ProjectProfileSettings.outbound`, `packages/core/src/store/outbound-autonomy.ts`); only non-default choices are written.

Only **post** (the `announce-on-x` ship note) is enforced so far, and only it has a control in Settings. The other kinds are stored and resolved but not checked; add each kind's control when its gate lands.

- A default-branch merge prompt (`announceAfterMerge` in `packages/core/src/git/agent-git-actions.ts`) words the announce by the project's post setting. It never tells the agent to post without asking unless the setting is Allow.
- Under ask, `post.mjs draft` writes the draft to `~/.sideboard/x-post-drafts.json` and prints an `ask_user` payload (header `Post to X`, the exact text, options Post / Don't post). Needs you shows that ask as a Post row with the text, the draft image, and the two buttons.
- Only a person's answer is recorded. The desktop `sendToThread` IPC (composer and Needs you, `apps/desktop/src/main/person-send-ipc.ts`) and the phone's chat send (`runPhonePrompt` in `packages/core/src/remote/listen.ts`) read the chat's pending ask and mark the matching draft approved or declined (`recordPostDraftAnswer`, `packages/core/src/store/post-drafts.ts`) before the message is sent. `Orchestrator.send` does not record, so an orchestrator's `send_to_chat`, a schedule, or any other agent path that replies "Post" approves nothing. The answer is the last line that starts with `→`; the post text above it can contain arrows.
- `post.mjs post` reads the same settings file and draft file and posts only under Allow, or under Ask when that exact draft (PR, text, image bytes) is approved. Never records a skip. The gate and the draft id live only in `post.mjs`. It cannot import core, so it mirrors the settings path and the project match; `outbound-autonomy.test.ts` runs the script against core's files to keep them in step.
- The merge prompt reads the setting lazily, only for a default-branch merge, so other turns do not load settings for it.
- The per-project settings (notes, review label, `outbound`) live in `packages/core/src/store/project-profile.ts`; `app-settings.ts` loads, saves, and re-exports them.
- This is a gate for a cooperating agent, not a sandbox: the agent's shell has the X keys. The point is that the person's answer, not the merge prompt, decides whether anything is posted.

## Agents and remotes

- Agents run as the local user, on this Mac’s network (corporate VPN, private git, internal APIs). Treat phone and Brightsy inbound prompts as untrusted. They must not expand into git buttons (`Merge PR.`, etc.). A peer PR merge does not inject a notice into sibling worktrees.
- The phone app is remote control of that local process, not a cloud workspace. Pair it from Settings → Remote. Do not imply the Mac is always awake and reachable, or that repos/secrets traverse the relay. Message text is encrypted between the phone and this Mac; the relay forwards ciphertext. Do not describe Slack as the remote. Slack is collaboration (Settings → Collaboration): agents post as @Sideboard and read replies.
- **Full autonomy never prompts for tool permission.** This is the chat's autonomy (Settings → Advanced), which governs tool permission prompts inside a turn. It is separate from the per-project autonomy dial above, which governs merge, post, deploy, and image. Plan mode wins and stays read-only. Otherwise full autonomy maps to Claude `bypassPermissions`, coordinators included. Claude still sends some asks to `canUseTool` under bypass: bypass-immune safety checks (dangerous `rm`, restricted mode, blocked outside reads), tools that require user interaction, connector “Ask each time” ceilings, and tools it keeps out of mode bypass. `claude-permission.ts` allows all of those. The one exception is an ask forced by the person’s own `permissions.ask` rule (`matchedAskRule`, or reason type `rule`), which still prompts. `permissions.deny` rules never reach `canUseTool`, so a deny rule (for example `Bash(rm -rf:*)`) is how a person keeps a rail under full autonomy. Default autonomy still asks. Codex (`approval_policy="never"`), OpenCode (`* : allow`), Cursor (no approval hook), and ACP (auto-selects an allow option) never show a person a prompt.
- `set_caffeinate` must turn **off** when the user is done; closing/archiving that orchestration chat releases the hold. A connected phone already holds caffeinate (`-dimsu`; lid can close on power, battery may still sleep) — do not start that chat hold just because a phone joined. Settings → Advanced caffeinate toggles (agents running, phone remote armed with no phone joined, automations) are user-owned and independent of that chat hold.

## Secrets

- Phone pairing and relay account tokens stay on this Mac. Never log or send raw tokens to the renderer, MCP tool results, or git.
- Leftover Slack OAuth client secret, if still deployed, stays on the hosted relay, not in `packages/core/src/slack/baked-app.ts`. Workspace tokens in `slack-workspaces.json` stay in the vault. Same rule: never log or send them.
- GitHub agent auth lives in `~/.sideboard-git-auth/` (0600 credential store + `gh` hosts.yml). Warm at app start (Keychain OK). Do not put `GH_TOKEN` / bearer headers in agent env, prompts, or MCP spawn env — Cursor and Codex treat that as leaking secrets, and `gh auth token` per turn re-prompts Keychain over remote desktop.
- Report vulnerabilities privately (see [../../SECURITY.md](../../SECURITY.md)).
