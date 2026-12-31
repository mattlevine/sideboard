# Remote integrations

Desktop Settings splits connections by job. The phone app is remote control. Linear, AbleTime, and GitHub Issues are issue tracking. Cursor Origin and Entire are git hosts, not GitHub issue sources. Entire’s tickets are Trails. Vercel and Supabase are optional project services; other services (PostHog, Sentry, …) are registered MCP servers. Git hosts (GitHub, Cursor, and Entire) are their own panels under Settings → Git, the same way each agent has its own options.

| Panel | What |
|-------|------|
| **Settings → Agents** | Default agent / model / effort, default orchestrator agent / model / effort, then harness setup |
| **Settings → Git** | GitHub (`gh` / SSH / PAT), Cursor (`origin` login), and Entire (`entire login`) for this Mac and worktree agents |
| **Settings → Issues** | Issue source, Linear, AbleTime |
| **Settings → Remote** | This Mac’s name, phone relay, phone sign-in, pairing code, and the Macs on this account. Forget one to free its slot. Slack uses the Mac name. Slack sign-in and Listen stay on Sideboard’s Slack relay. |
| **Settings → Collaboration** | Slack. Add via browser once per team so agents can post as @Sideboard and read the reply. |
| **Settings → Connectors** | Vercel and Supabase tokens; **Install CLI** when `vercel` / `supabase` is missing; **MCP servers** for everything else |

Connections are owned by Sideboard, not per-agent MCP. Vercel and Supabase tokens inject env into worktree agents; prefer official CLIs (`vercel`, `supabase`). PostHog, Sentry, and other services are registered MCP servers ([Agents → Connectors](/docs/agents/#connectors-mcp-servers)). Write CLI dumps to `.context/cli/` (not `.context/attachments/`) and read a slice. Do not add vendor MCPs.

## Connected accounts in your cloud

For the optional cloud preview in your own Fly account. Once your cloud host supports it, the Vercel and Supabase tokens you connect are shared with it, like your MCP servers. Nothing is sent before you approve the host or press **Got it**.

- **What leaves the Mac:** the token. Your cloud host keeps it and does not give it to a workspace. Cloud agents can use your account without seeing the token.
- **Main risk:** whoever controls the host or your Fly account can read it.
- **Other copies:** it is left out of env files and Settings → Environment, and starred out of copied chats.
- **Projects:** your cloud refuses to delete or move one. Do that on your Mac or the vendor’s site. It guards a workspace’s usual calls, not every way to use a key you put there. Make workspaces created earlier again.
- **This Mac only,** on Settings → Connectors, keeps one here and takes it back from your cloud. Disconnect does the same.
- **Not covered:** a token you write into an MCP server’s settings goes with that server. A copy in any other file of your checkout, or in the files copied with a workspace, is not looked for. A token you replaced or disconnected before you had a cloud host, or before you destroyed one, is not starred in old chats.

## Phone

Your lead agent is first in the phone’s Orchestration list, with its role under it. Tap **+** (Ask the Lead) to send it a goal; the first goal creates the lead if you don’t have one yet. The lead keeps its role and memory on the Mac.

The phone app is remote control for the **local** orchestrator. Agents, worktrees, and repos stay on this Mac. Message text is encrypted between the phone and this Mac; the relay at `/remote` forwards ciphertext. The default is `relay.sideboard.build`. To run your own, see [Run your own relay](/docs/relay/) — that service is the relay only, not this website. Push messages are not supported on a custom relay. A connected phone keeps the Mac awake (`caffeinate -dimsu`; the lid can close on power, and may still sleep on battery). **Settings → Advanced → Caffeinate while the phone remote is armed** also holds that wake while the remote is running and no phone has joined. `set_caffeinate` from the orchestration chat is a separate hold. Quit the window and leave `sideboard serve` running to keep the relay (it exits if the app is already the host). `sideboard serve --lan` prints `ws://<lan-ip>:<port>/remote` for the phone’s Relay field. A blocked chat shows **Needs you** and the reason.

**Settings → Remote** signs this Mac in with GitHub, Cursor, or Entire, then shows a pairing QR code. Each registered project keeps its own origin, so the repos on this Mac do not have to share a git host. Settings → Git → GitHub is where this Mac’s `gh`, SSH, or PAT credentials live. Settings → Git → Cursor is the Origin CLI login for Cursor repos. Settings → Git → Entire is the Entire CLI login; those repos use Trails instead of pull requests. Scan that code in the Sideboard phone app. Paste the line under the code if you can’t scan. The phone lists every Mac it has paired, using the name from Settings → Remote, and you choose which desktop to open. Replies stream while the agent writes, with the desktop’s markdown, code colors, and diagrams. The open workspace has Chat, All files, Changes, Checks, and Review. Opening a file from Changes shows the same unified diff as the desktop. Files you open stay on a row underneath. All files filters the worktree, and selecting text in a file adds that range to the chat. Tapping a file path or an artifact opens it on the phone. Send `stop` to cancel a turn. `ask_user` options show up as buttons.

## Slack

With Slack Listen on, your direct messages to Sideboard reach your lead and receive a reply in Slack. Channel mentions use a separate chat.

Slack is collaboration, not remote control. From **Settings → Collaboration → Add via browser**, install the Sideboard app into one workspace. Click it again for another team. That install is how the team signs in. Slack issues the bot token during the install. To reconnect a team, disconnect it and add it via browser again. Agents post as **@Sideboard** (a PR to review, for example) and read the reply. Name this Mac on Settings → Remote. The relay address there is for the phone. Slack sign-in and Listen stay on Sideboard’s Slack relay. See [Slack](/slack/).

Product questions: [Support](/support/), or the community Slack at [sideboard-ai.slack.com](https://sideboard-ai.slack.com).

See [Agents](/docs/agents/).
