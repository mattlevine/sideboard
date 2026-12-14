# Remote integrations

Desktop Settings splits connections by job. The phone app is remote control. Linear, AbleTime, and GitHub Issues are issue tracking. Cursor Origin and Entire are git hosts, not GitHub issue sources. Entire’s tickets are Trails. Vercel and Supabase are optional project services; other services (PostHog, Sentry, …) are registered MCP servers. Git hosts (GitHub, Cursor, and Entire) are their own panels under Settings → Git, the same way each agent has its own options.

| Panel | What |
|-------|------|
| **Settings → Agents** | Default agent / model / effort, default orchestrator agent / model / effort, then harness setup |
| **Settings → Git** | GitHub (`gh` / SSH / PAT), Cursor (`origin` login), and Entire (`entire login`) for this Mac and worktree agents |
| **Settings → Issues** | Issue source, Linear, AbleTime |
| **Settings → Remote** | This Mac’s name, phone relay, phone sign-in, pairing code. Slack uses the Mac name. Slack sign-in and Listen stay on Sideboard’s Slack relay. |
| **Settings → Collaboration** | Slack. Add via browser once per team so agents can post as @Sideboard and read the reply. |
| **Settings → Connectors** | Vercel and Supabase tokens; **Install CLI** when `vercel` / `supabase` is missing; **MCP servers** registered once for every workspace agent (All projects or one project) |

Connections are owned by Sideboard, not per-agent MCP. Vercel and Supabase tokens inject env into worktree agents; prefer official CLIs (`vercel`, `supabase`). PostHog and Sentry are registered MCP servers (their official hosted MCP with OAuth **Connect**, or a header token / stdio env). Write CLI dumps to `.context/cli/` (not `.context/attachments/`) and read a slice. Do not add vendor MCPs.

Same phone steps as the [README](../README.md#phone). Linear / AbleTime: [README — Linear](../README.md#linear) and [AbleTime](../README.md#abletime). Connectors: [README — Connectors](../README.md#connectors).

## Phone

The phone app is remote control for the **local** orchestrator. Agents, worktrees, and repos stay on this Mac. Message text is encrypted between the phone and this Mac; the relay at `/remote` forwards ciphertext. The default host is `relay.sideboard.build`. The relay does not host worktrees. A connected phone keeps the Mac awake (`caffeinate -dimsu`; the lid can close on power, and may still sleep on battery). **Settings → Advanced → Caffeinate while the phone remote is armed** also holds that wake while the remote is running and no phone has joined. `set_caffeinate` from the orchestration chat is a separate hold. Quit the window and leave `sideboard serve` running to keep the relay (it exits if the app is already the host). `sideboard serve --lan` prints `ws://<lan-ip>:<port>/remote` for the phone’s Relay field. A blocked chat shows **Needs you** and the reason.

**Settings → Remote** shows the relay address, Relay connected, this Mac’s name, and **Show pairing code**. Start `apps/mobile` from the Run menu (**Mobile**) or with `pnpm --filter @sideboard-ai/mobile start`, set the phone’s **Relay** field to the same address, then scan that QR code. Paste the line under the code if you can’t scan. The phone keeps every Mac it has paired and you choose which desktop to open. Send `stop` to cancel a turn. `ask_user` options render as buttons on the phone.

A URL saved in **Settings → Remote → Relay** is the phone relay this Mac uses. Leave it blank for Sideboard’s relay. The phone uses `/remote` on that host. Slack sign-in and Listen stay on Sideboard’s relay. `SIDEBOARD_REMOTE_RELAY_URL` applies only when that field is empty (default `wss://relay.sideboard.build/remote`). Push messages are not supported on a custom relay. Deploy steps: [self-hosted-relay.md](self-hosted-relay.md). That image is the relay only. It does not serve the marketing site.

## Slack

Slack is how agents notify teammates and read the reply. It is not the remote. **Settings → Collaboration → Add via browser** installs the Sideboard Slack app into one workspace. Click it again for another team. That install is how the team signs in. Slack issues the bot token during the install. To reconnect a team, disconnect it and add it via browser again. Posts go out as `@Sideboard`. Name this Mac on Settings → Remote; replies are prefixed with that name. The community workspace at [sideboard-ai.slack.com](https://sideboard-ai.slack.com) is for product questions, not the app in your team. Public page: [www.sideboard.build/slack/](https://www.sideboard.build/slack/).

## Related

- Root [README — Settings](../README.md#settings)
- Root [README — Phone](../README.md#phone)
- [Agent adapters](agent-adapters.md)
- [Compare](COMPARE.md)
