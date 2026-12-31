# Try the cloud preview

Cloud workspaces run agents on your own cloud host, in your own Fly account, so they keep working when your Mac is closed. This is a **preview**. Read [What the preview does not protect yet](#what-the-preview-does-not-protect-yet) before you put a key in it.

The design, threat model and checklists are in [system/self-hosted-cloud.md](system/self-hosted-cloud.md). Workspaces run on [Fly Sprites](https://docs.fly.io/sprites/) (§21).

## The short way: your Lead

**Settings → Cloud → Set up with your Lead.** The Lead does the steps it can: it finds your org slugs, builds the bundles if your release has none, writes the stack file and checks the result. It asks you for your logins, one `deploy` command to paste into a terminal, the approval and your sign-ins. The rest of this page is the same setup by hand, and the security limits, which apply either way.

## What you need

- **A Fly account, logged in on this Mac.** Install `flyctl`, then run `fly auth login`. A dedicated Fly org for the stack is recommended: `init` warns if you use `personal`, because a stolen host token could reach that org's private network.
- **Sprites on that Fly account**, and your **Sprites org slug**. It is not always the Fly org name, and `fly orgs list` shows `personal` for the personal org, which is not its slug. This prints it as `org.name`:

  ```bash
  fly sprites api -o <fly-org> /v1/sprites
  ```
- **Sideboard signed in under Settings → Remote.** The cloud host enrolls on that account and talks to your devices through its relay, end to end encrypted.
- **The `sideboard` CLI, at the same version as Sideboard.app.** The app ships one. Use it wherever this page says `sideboard`:

  ```bash
  alias sideboard='/Applications/Sideboard.app/Contents/Resources/node/bin/node /Applications/Sideboard.app/Contents/Resources/sideboard-mcp/cli-dist/index.js'
  ```

  `npm i -g @sideboard-ai/cli` also installs it, but npm can be behind the app (check `sideboard --version`).
- **A Claude subscription** (Pro, Max, Team or Enterprise). Cloud agents run Claude on it: you paste one `claude setup-token` into Settings → Cloud ([Sign in to Claude](#sign-in-to-claude)). No Anthropic API key is used.
- **For Codex, a ChatGPT plan.** Cloud agents run Codex on it: you sign in from Settings → Cloud ([Sign in to ChatGPT](#sign-in-to-chatgpt)). No OpenAI API key is used. The browser sign-in needs the `codex` CLI on this Mac; without it, use a code.
- **A GitHub account that can own an App** and install it on the repos you want in the cloud (for an organization's repos, the right to create an App in it). No GitHub token is needed. See [Connect GitHub](#connect-github).
- **Docker**, only if your release carries no bundles (0.1.403 and earlier) or you want to build them yourself ([Deploy](#deploy), step 1).

## Where it is in the app

There is nothing to turn on. **Settings → Cloud** is there for everyone, and says how to set a host up until you have one. New workspace looks the same with a host as without one: it always creates on this Mac. A Mac with no cloud host does nothing for the cloud: no connection, no polling, no copies. Nothing is deployed until you run the commands below.

## Deploy

1. **The workspace and host bundles come from the release.** Starting with the first release that carries them (after 0.1.403), each GitHub Release has `sideboard-workspace-bundle.tgz` and `sideboard-cloud-host-bundle.tgz`. `deploy` and `upgrade` download the ones for the release they are deploying, about 250 MB each, and use a download only if its sha256 matches the one recorded on that release's image on GHCR. There is nothing to do in this step.

   **To build them yourself**, for a release that carries none (0.1.403 and earlier) or to run your own build, work from a Sideboard checkout at your release's tag. The cloud host runs on a Sprite too, from the second bundle. A path you export wins over the download, and that file is used as it is, with no digest check:

   ```bash
   docker buildx build --platform linux/amd64 --load --target build -f apps/workspace/Dockerfile -t sideboard-workspace-build .
   docker run --rm --platform linux/amd64 sideboard-workspace-build tar -czf - -C /out . > ~/sideboard-workspace-bundle.tgz
   export SIDEBOARD_SPRITES_BUNDLE=~/sideboard-workspace-bundle.tgz
   docker buildx build --platform linux/amd64 --load --target build -f apps/cloud-host/Dockerfile -t sideboard-cloud-host-build .
   docker run --rm --platform linux/amd64 sideboard-cloud-host-build tar -czf - -C /out . > ~/sideboard-cloud-host-bundle.tgz
   export SIDEBOARD_SPRITES_HOST_BUNDLE=~/sideboard-cloud-host-bundle.tgz
   ```

2. **Write the stack file:**

   ```bash
   sideboard cloud init --name <name> --org <fly-org> --sprites-org <sprites-org>
   ```

   `<name>` is 3–22 lowercase letters, digits or dashes. It names `<name>-host` and every Sprite of the stack. If your Fly token has one org, you can leave out `--org`; `--org personal` works too. Without `--sprites-org`, `init` uses the Fly org's slug when Sprites accepts it. This writes `~/.sideboard/cloud/stack.toml` and prints the plan and the estimate. `sideboard cloud plan` prints them again and changes nothing.

3. **Deploy, in a terminal** (agents cannot run it):

   ```bash
   sideboard cloud deploy --workspaces
   ```

   It creates the cloud host as a Sprite, `<name>-host`, with no route from the internet, enrolls it on your relay, and prints `Approve when your Mac shows XXXX-XXXX-XXXX-XXXX`. Then it waits for you. Your workspaces reach the host only through one Sprites service grant, which `deploy` creates.
4. **Approve on this Mac.** Needs you shows **Approve your cloud host**, with the same code. Approve is enabled only when the key the relay delivered equals, byte for byte, the key `deploy` read through the Sprites exec API. A phone cannot be the first approver.
   - **Then start copying.** Needs you next shows **Your cloud can’t take over yet**, with what gets copied. Press **Start copying** (also in Settings → Cloud → Your chats in your cloud). Without it your phone sees no chat from the cloud, and a turn does not continue there when this Mac sleeps.
   - **Or ask your orchestrator** to turn copying on or off (since 2026-12-27). It asks you to confirm on a card, and once it is on, Needs you and a notification say what goes and how to stop it. A project set to **Keep on this Mac** is never sent either way.
   - The sheet lists your Settings → Environment keys and MCP servers. MCP servers are shared unless you check **This Mac only**. Keys are off. Claude and Codex need none of them: they run on your sign-ins. **Do not add a GitHub token.** One named or shaped like a GitHub token is never given to a workspace.
   - Any other key you check must be marked **Cloud-only key**. It goes to the cloud host's vault and is released into each workspace's environment. During the preview, a workspace gets only keys marked cloud-only.
5. **`deploy` finishes on its own.** After the approval it builds the workspace template from your bundle, mints the stack's Sprites tokens, and gives them to the host. It ends with **Deploy complete** and what to do next. If you approve after it stopped waiting, or approve a new key later, run `sideboard cloud deploy --workspaces` again. A `deploy` that fails or that you interrupt revokes the short-lived Sprites token it made for reaching the host.
6. **Know what stays in sync.** An approved key follows Settings → Environment: when you change its value here, the next sync updates the Connector in place or pushes a new vault version, without asking again.
   - **Keeping the keys here** means local agents get them too (above).
   - **Deleting them here** keeps the cloud's copies, still listed under Settings → Remote → Cloud, where Revoke works. But a key with the same name added here later, even a different one, goes to the cloud at the next sync without asking ([#629](https://github.com/mattlevine/sideboard/issues/629)). Delete one only if you won't reuse that name for another key, or revoke the cloud copy first.
   - **Revoking** a key under Settings → Remote → Cloud ends it in the cloud for good. A new value you add here under the same name, such as the replacement for a leaked key, stays on this Mac. It cannot reach the cloud yet ([#629](https://github.com/mattlevine/sideboard/issues/629)), so after you revoke and rotate a key, cloud workspaces lose that access until you destroy the stack and deploy again.

`sideboard cloud status` shows health, the code, the relay state and any problem. It also lists a Sprites token named `flyctl` if you have run `fly sprites …`: `fly` makes that one for itself from your login.

`sideboard cloud records` prints, as JSON, what this Mac already has: the cloud host's history (`--since <seq>` for entries after one), when it was last synced, and the hosts and devices this Mac knows of. It reads local files only and needs no sign-in. It exits 2, and `status` in the output says why, when the copy is missing, older than a day (`--max-age <hours>`), from an earlier cloud host or does not verify. For an earlier cloud host it names the devices but cannot say which were removed. The history syncs when Sideboard connects to your cloud host, so it can read as old while Sideboard has stayed connected. It does not print keys, tokens, error text or anything you wrote in a chat.

## Sign in to Claude

Claude in a cloud workspace runs on your own subscription. Once your cloud host is approved:

1. Run `claude setup-token` in a terminal on any computer, and finish the sign-in in the browser it opens.
2. Paste what it prints into **Settings → Cloud → Claude**, and press **Sign in**.

The token goes to your cloud host, which keeps it in its encrypted vault and gives it to a workspace at each launch of Claude. This Mac does not save it, and a workspace keeps it on no disk. It lasts a year.

**Without it, no Claude turn starts,** and **Needs you** asks for it. An API key does not stand in. If Claude rejects the token, the turn fails and Needs you asks for a new one.

**Revoke** (the same card) removes it from your cloud host and ends running Claude agents. A workspace that does not confirm within 30 seconds is stopped, and the result says so. Then also sign it out at claude.ai → Settings → Account. Whether that stops a copy already sent has not been tested.

**What to weigh.** An agent in a cloud workspace can read this token, as it can read your sign-in on your Mac. With [the web open](#open-web-access), a planted instruction could send it anywhere. It can only run models on your plan, and it lasts a year. Several agents running unattended may not count as ordinary use of your plan.

## Sign in to ChatGPT

Codex in a cloud workspace runs on your own ChatGPT plan. Once your cloud host is approved:

1. **Settings → Cloud → ChatGPT → Sign in to ChatGPT**, and finish the sign-in in the browser it opens. This is a login of its own for the cloud; your Mac's Codex login is not touched.
2. If the browser sign-in does not work, press **Use a code instead**: your cloud host asks OpenAI for a code, which shows in Needs you and on your phone. Your ChatGPT settings must allow device-code sign-in.

Your cloud host keeps the login in its encrypted vault and renews it. A workspace gets a copy that it cannot renew, held in memory.

**Without it, no Codex turn starts,** and **Needs you** asks for it. An API key does not stand in. If OpenAI ends the sign-in, Needs you asks for a new one.

**Revoke** (the same card) removes it from your cloud host and its workspaces, ends running Codex agents and signs the login out at OpenAI. If the sign-out cannot reach OpenAI, the login stays live: check chatgpt.com after a revoke. **Lock** deletes it from the host but does not sign it out: revoke first, or sign out at chatgpt.com.

**What to weigh.** An agent in a cloud workspace can read the access token, as it can read your sign-in on your Mac. With [the web open](#open-web-access), a planted instruction could send it anywhere, to be used until it expires (about ten days) or you revoke. Several agents running unattended may not count as ordinary use of your plan.

## Connect GitHub

Cloud agents reach GitHub through GitHub Apps that you own. Your own GitHub sign-in stays on this Mac.

A private App can be [installed only on the account that owns it](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/making-a-github-app-public-or-private), so you need **one App per owner**: one for your account, and one for each organization whose repos the cloud works on. Settings → Cloud → GitHub names every cloud repo that has no App, with a button that creates the right one.

You can also ask Sideboard to set this up: the orchestrator opens GitHub for you and checks each step, and you press **Create GitHub App** and **Install** in your browser. It never sees a key or a token. By hand:

1. **Settings → Cloud → GitHub → Create GitHub App.** Leave **Organization** blank if the repos are yours. For an organization's repos, type its name. GitHub lets you create it only if you may create Apps in that organization; otherwise ask an owner of it.
2. **On GitHub, press Create GitHub App.** GitHub already has the name and permissions filled in. Your browser may ask you to sign in first.
3. **GitHub then asks where to install it.** Choose **Only select repositories**, pick the repos the cloud works on, and press **Install**. To add one later, use **Choose repositories** on the same card.
4. **Protect your default branch** on GitHub, requiring a pull request and a review, and any other long-lived branch (a release or deploy branch). This covers what Sideboard cannot see, such as a CI job or a bot that merges by itself.

Each App's private key is made for your cloud host and stays there. A workspace gets a placeholder; the host swaps it for a one-hour token for that workspace's repo only.

**What a cloud agent can do with it:** clone, push branches, open and comment on pull requests and issues, and read checks. It can read other public repos, and write to none of them.

**What it cannot do:**

- Push to the default branch, delete or force-push it, or push a tag.
- Merge without you. A merge shows in **Needs you** on this Mac and your phone, with the repo, PR and commit. **Approve merge** covers that PR at that commit, once. After 10 minutes, or a new commit, it asks again.
- Turn on auto-merge or join a merge queue. Merge those yourself on GitHub.
- Change which branch a pull request merges into. It closes the pull request and opens another.
- Write the merge commit's title, message or author. GitHub writes them from the pull request and its commits.
- Push to a branch that pull requests merge into or have merged into, unless it is the branch the workspace was made on.
- Change `.github/workflows/`, approve a review, or publish a release.

A public repo reads without the App. Cloning a private repo, and any push, needs it.

**A GitHub token of yours is left out of what this Mac sends.** The Mac leaves out `GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`, `GITHUB_PAT*` and any value that looks like a GitHub token (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`), whatever the key is called, from the keys you choose, the keys released to a launch and a remote MCP server's URL and headers. It names what it left out, by name only, in the approval. Your own token would work against GitHub from a workspace: with [the web open](#open-web-access) an agent can send it to any other server and merge without your approval. On a Fly Machines stack it can also reach GitHub directly under another name that points at GitHub's servers. On Sprites, the default, Fly's proxy refused that request when tried on one Sprite (2026-12-25). A token you commit to the repo or type into a chat is not scanned, and gets that far. Only the App's own token never enters a workspace, and the cloud still refuses any token when a request names a GitHub host. One more effect: private GitHub Packages that your own token would install on the Mac do not install in the cloud.

**If you used an earlier preview with a `GH_TOKEN`:** revoke it under Settings → Remote → Cloud, and delete the token on GitHub.

**To disconnect,** use **Remove** beside the App, then delete it on GitHub (Settings → Developer settings → GitHub Apps, on the account or organization that owns it).

## Workspaces and your cloud

You do not choose where a workspace lives. **New workspace** creates it on this Mac, from the Mac or from your phone. Once you [start copying](#deploy), its project's chats are copied to your cloud, unless the project is set to **Keep on this Mac**.

**If this Mac goes offline while a Claude or Codex turn is running,** your cloud continues it in a fresh workspace on the same branch, with your files and the chat, and hands it back when the Mac returns. **A message from your phone to an idle chat starts its workspace in the cloud the same way,** once the Mac has been away for 5 minutes (2 after it sleeps, at once after a quit). So that it can, the uncommitted changes and unpushed commits of your Claude and Codex workspaces have to be copied to your cloud host even with nothing running (their env files already are). Nothing of that goes until you agree: **Start copying** says it, and if you were already copying, Needs you asks once (**Copy idle workspaces**); you can also say yes later in Settings → Cloud → Your chats in your cloud. It waits for this Mac when the cloud cannot run it, and your phone says why: another agent, no room or budget, no sign-in, files too large or holding a token, a chat in the project folder itself, or a message more than a day old. A workspace the cloud makes while your Mac is away is held to your per-workspace limit by your cloud host, and gets Fly's own cap when the Mac is back.

**Starting one directly in the cloud.** Ask your Lead, which can use `create_workspace` with `host: "cloud"` and a branch pushed to GitHub. The workspace is a fresh clone of that branch. Nothing local goes with it: no uncommitted changes, attachments, chats or env. A workspace the Lead starts this way runs Claude. For a pull request, the Lead passes its branch, not its number; one from a fork cannot start this way.

- **The agent has the permissions the same chat would have on this Mac.** Full autonomy runs without asking; Default permissions accepts edits and the tools this Mac pre-approves. The workspace keeps that mode. A workspace an assistant connector creates uses this Mac's default.
- **This Mac does not need the agent signed in.** The harness runs in the cloud on your cloud sign-ins.
- **Creating from this Mac sets the workspace's spend limit at once**, before its first turn. That needs your Fly login on this Mac. It sets the limit on the new workspace's own Sprite and checks that it took. If it could not, run `sideboard cloud status`. A workspace created from the phone gets its limit at the next `sideboard cloud status` or `deploy --workspaces`.

It shows under **Cloud workspaces** in Needs you. Its questions and approvals wait there and on your phone. It stops when idle.

**Your phone, with this Mac off.** Add it once: pair it (Settings → Remote), open this Mac on the phone, and tap **Add this phone**. It then lists your workspaces and chats with the Mac off, and keeps that list for when nothing answers.

- **New workspace and New orchestration work as they do with the Mac on.** A project whose chats are copied starts from a branch on GitHub, with Claude or Codex and a first message. This Mac picks it up when it is back.
- A project that is not copied (**Keep on this Mac**, or one the GitHub App does not reach) reads **Needs your Mac**.
- An orchestration chat started this way runs Claude. It can plan and search the web, but cannot open workspaces or reach your other chats.
- PRs, issues, attachments, Plan mode and dictation need this Mac.

**Your MCP servers are shared with your cloud.** The servers under Settings → Connectors → MCP servers, those you add later included, can be called from cloud workspaces, so a cloud agent can read whatever they read. It asks before a destructive call. Keys and sign-ins stay on the cloud host and never reach a workspace. A server that signs in opens the browser a second time, for the cloud's own sign-in; Skip it and Share later if you like.

- **This Mac only**, on a server's row or when you add it, keeps it here and takes back the cloud's copy.
- **A server you remove from the cloud**, on your phone or in Settings → Cloud, stays out until you press **Share** on its row (or check and uncheck **This Mac only**).
- **If your cloud host was approved before servers were shared**, the servers you already had are not sent until you press **Got it** on the notice in Needs you.
- **Needs sign-in for your cloud** means the cloud's sign-in stopped working. **Sign in**, on the row or in Needs you, opens the browser again. It shows once a cloud agent has tried the server.
- **Off in your cloud** means you switched it off in Settings → Cloud. Turn it back on there.
- **MCP servers at `localhost` or on a private network stay on this Mac**, as do local (stdio) servers and GitHub's. If a server's name does not resolve, this Mac waits and sends it once it does.

## Upgrade to a new release

`deploy` never changes the code of a host that exists. After you update Sideboard, move the host yourself:

1. **The bundles:** `upgrade` downloads the new release's own, as in [Deploy](#deploy), step 1. If you build them yourself, build both at the new release's tag and export both paths; if you exported the paths for an earlier release, unset them or rebuild. `upgrade` refuses a bundle built from another release.
2. **In a terminal** (agents cannot run it), with Sideboard open on this Mac:

   ```bash
   sideboard cloud upgrade
   ```

   It moves the host to the CLI's own release (`--to <release>` for another, never an older one). `sideboard cloud status` says when the host is behind. Settings → Cloud does not.

**It keeps** the host Sprite and its disk, so also its identity key, your vault and its key, your approval, the host's device on your relay, its data and your workspaces. Nothing is approved again.

**It interrupts:**

- The cloud host restarts, more than once, so phones and Macs lose it for a moment each time. A restarted host serves, and renews your workspaces, only once one of your devices has checked it: **keep Sideboard open until the command ends and a little after.**
- It **refuses while a cloud turn is running** or a workspace is being made, and names them. It asks again before every restart, so it can stop part way; run it again once the turn ends.
- **`--force` can terminate running turns.** A workspace runs on a 5-minute lease from your host. It stops itself, and everything running in it, if the new host turns it away (a workspace made before 0.1.400) or if the host stays away for 5 minutes, a failed or slow upgrade included. A turn that survives loses its MCP servers and GitHub pushes until its next turn, approvals waiting on the host are dropped, and a workspace being made may have to be made again. The same 5 minutes apply to any long outage of the host, with or without `--force`.

**Workspaces that already exist keep the release they were made with.** New ones use the new release. A workspace made before 0.1.400 speaks an older protocol, so a newer host turns it away. Its disk is kept.

**If it fails,** and the host does not come back, it puts the old release back, the settings of new workspaces included, and says so. Run the same command again. A run that was cut off part way is finished by the next one, also when it left the host stopped.

## What to expect

- **Cost.** The host is a Sprite that never sleeps: about $12–16 a month, mostly the memory it uses ([§21.24](system/self-hosted-cloud.md)). A sleeping workspace costs about $0.28 a month, and an awake one about $0.03–$0.08 an hour. Each workspace's spend limit is $20, and the stack's monthly budget $30 (`stack.toml`). At 80% of the budget, Needs you shows a notice from your cloud (Dismiss hides it on that Mac or phone; the phone lists notices from the next iOS build). At 100% the host stops every running workspace until the month turns, and Needs you says so. A per-workspace spend limit is set only from the Mac (above).
- **How many run at once.** 6 cloud workspaces, then the next waits. Change `max_running` under `[limits]` in `~/.sideboard/cloud/stack.toml` (1 to 10), then run `sideboard cloud deploy --workspaces`.
- **Web access is open.** A cloud agent reaches any public website, as an agent on your Mac does, over HTTP and HTTPS, by name, on ports 80 and 443. There is no allowlist. Read [what that exposes](#open-web-access).

## What is enforced today

- **The first approval comes from the Mac that deployed**, and only when the key matches byte for byte.
- **MCP calls that change data ask you**: a tool you marked destructive, or one its server flags as destructive. Your answer is signed by this Mac or your phone, and covers that exact call once. That holds only while the project's setting is **Ask me** (the default). A project set to **Allow without asking** runs those calls with no answer. A tool the server does not flag, and you did not mark, never asks. Settings → Cloud lists the servers, their tools and each project's setting.
- **GitHub is gated at the cloud host.** A workspace holds no GitHub token of the App's. With it, the workspace reaches its own repo only, and a merge needs your signed approval ([Connect GitHub](#connect-github)). Every refusal is in the cloud host's audit log; a flood of them is counted instead of listed. A token of your own is left out of what this Mac sends, but one you commit or type into a chat is not scanned and gets round this ([above](#connect-github)).
- **The audit log has a size limit.** The cloud host keeps the newest 128 MiB, several hundred thousand entries. Past that the oldest go, the log records how many and from when, and your Mac and phone keep what they had already pulled.
- **No refresh token enters a workspace.** A Claude `setup-token`, a ChatGPT access token and any released key are where the agent, and so a prompt injection, can read them.

## Open web access

Decided 2026-12-24: a cloud workspace can reach the public web by default.

**What that exposes.** Text the agent reads can carry instructions: a README, an issue, a pull request comment, a web page, a tool result. An agent that follows one can now send **anything it can read** to **any server on the internet**:

- every key released into the workspace, and the values in its environment;
- any sign-in stored where the agent can read it;
- your code, and the chat.

The GitHub App's token never enters a workspace, so it cannot be sent. A GitHub token of your own is left out of what this Mac sends. One that gets in another way (a committed file, a chat) can be sent to another server, which can use it to get round the [merge approval](#connect-github). On a Fly Machines stack it can also be used on GitHub directly, under another name for GitHub's servers; on Sprites, Fly's proxy refused that when tried on one Sprite.

**Fly and Sprites tokens are left out of what this Mac sends, and the cloud host refuses them.** The Fly and Sprites APIs are public hosts like any other now, and with such a token an agent could reach your cloud host, the keys it stores and your other workspaces. Left out: `FLY_API_TOKEN`, `FLY_ACCESS_TOKEN`, `SPRITES_TOKEN`, any name with `FLY` or `SPRITE` and `TOKEN` or `API_KEY` as whole parts (`FLY_API_TOKEN_STAGING`, `MY_FLY_TOKEN`, `FLY_API_KEY`), and any value that holds a long token starting `FlyV1`, `fm1_`, `fm2_` (also `fm2r_` and the like) or `fo1_`. The same name rule applies to GitHub (`MY_GITHUB_TOKEN`, `GITHUB_API_KEY`). A token cannot say which organization it is for, so one for another organization is left out too. The rest of your keys and `.env` files still go: the cloud agent can read them. The approval says which keys were left out, by name. A token that matches no name or shape, or sits in a source file, is not caught.

No prompt asks you first, and the audit log shows the server's name, not what was sent. The ChatGPT refresh token never enters the workspace, so it cannot be sent. Treat everything else in a cloud workspace, your sign-ins included, as something that can leak: release only cloud-only keys you can revoke.

**What is still blocked:**

- private, link-local, loopback and cloud metadata addresses, and your stack's private network, by the workspace's own proxy, whatever name leads there (a public name that resolves to one is refused on every connection, and so is a redirect to one). On Sprites, Fly's own resolver and proxy refuse private answers too: a name that answered public to the workspace and private to Fly's proxy was refused (measured on a real Sprite, 2026-12-25);
- private names such as `*.internal` and `*.local`;
- SSH (git over SSH included: use HTTPS), every port other than 80 and 443, UDP, other DNS resolvers, connections to a bare IP address, and TLS that names no host.

**What is recorded.** The cloud host's audit log gets every host a workspace reaches (once every 10 minutes for each host and port, so a package install does not flood it) and every refusal. It does not get paths or what was sent.

**Stacks set up by an earlier release.** `egress = "allowlist"` and `egress_allow` in `~/.sideboard/cloud/stack.toml` are ignored, and `plan` and `deploy` say so. The web opens for workspaces created once the cloud host and the workspace image run this release. A workspace created before that keeps the list it started with.

## Lock and destroy

- **Lock my cloud** (Settings → Remote → Cloud, or the phone) is the emergency stop, and it is final: afterwards, destroy and deploy again.
  - **The host's half, at once:** it ends every launch, wipes its vault, and stops answering. For each running workspace it deletes checkpoints for up to 15 seconds, then stops the Sprite cold. Checkpoint deletion is best effort. A stopped workspace's checkpoints are left alone, because deleting them would wake it.
  - **The Mac's half:** it deletes the stack's Connectors and revokes its Sprites tokens. From the phone, that waits until this Mac next connects. Until then the host's Sprites tokens still work. If this Mac is away, revoke the org token whose name starts with `sideboard <name> stack root` in the Sprites dashboard: that ends all of the stack's tokens.
  - **A cold stop keeps the disk.** The workspace's checkout, and anything the agent wrote under `/home`, stays on the stopped Sprite until it is destroyed.
- **`sideboard cloud destroy`** (in a terminal, type the stack name) destroys every Sprite of the stack, disks included. It deletes the Connectors, revokes the tokens, deletes the host's Fly app, and makes the relay forget the cloud device.
- **When to destroy, not just Lock:** when a workspace may have been steered by injected content, or a key may have leaked. Lock stops it; only destroy removes the disks.
- **Revoke at the vendor** after either: sign the Claude token out at claude.ai → Settings → Account, sign out at chatgpt.com, and delete the GitHub App on GitHub. Revoking at the vendor is what makes a leaked key useless.

## What the preview does not protect yet

- **A key in the vault is in the agent's environment.** A prompt injection can read it. GitHub is the exception. Swapping every other secret outside the workspace comes later (S4).
- **Keys are account-wide.** Every cloud workspace gets the same keys. Per-project keys in the cloud come later.
- **A compromised host can spend money** up to the Sprites tokens' create budget and the spend limits. A workspace it creates has no limit until the Mac's next `status` or deploy.
- **No suspend, and the disk persists.** A workspace stops cold when idle, which ends every process, but its disk keeps the checkout and anything written there.
- **Web access is open.** A planted instruction can send keys, sign-ins and code to any server ([above](#open-web-access)).
- **A token that matches no name or shape gets through.** GitHub, Fly and Sprites tokens are left out by name and by shape ([above](#open-web-access)). A custom-named token with no prefix, or one inside a source file or a chat, is not. A GitHub one merges without your approval, and a Fly or Sprites one reaches the cloud host and other workspaces.
- **Repo content and web pages are untrusted input.** They can try to steer the agent. Connectors, the MCP ask and the GitHub rules limit what that can do. They do not limit where it sends what it reads. It can still write branches, comments and issues on the workspace's repo.
- **Open web access on Sprites was measured on one throwaway Sprite, not on a whole stack.** The rule that opens Fly's network policy (`allow *`), the workspace's proxy and firewall, and Fly's refusal of private addresses were tried there on 2026-12-25 ([§21.5](system/self-hosted-cloud.md)). The full Sprites checklist has not been run again since the web was opened.
- **Sprites 2 is outside Fly's SOC 2 report** today.

## Before a real deploy

- **Releases before 0.1.392 have no public cloud host image.** The release workflow publishes `ghcr.io/mattlevine/sideboard-cloud-host` and `sideboard-workspace`. For a release with none, `deploy` stops with "No cloud host image for release …".
- `deploy` pins the image by digest. `gh attestation verify oci://<image>@<digest> --repo mattlevine/sideboard` checks that this repository's release workflow built it.
- **The downloaded bundles** are checked against the digest on the release's image, which is kept apart from the release's files: replacing a file on the release is not enough to get it deployed. The same release workflow writes both, so someone who controls that workflow or can push the images controls both. The workflow also attests each bundle: download one and run `gh attestation verify sideboard-cloud-host-bundle.tgz --repo mattlevine/sideboard`. `deploy` does not check the attestation.
