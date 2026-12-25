# Try the cloud preview

Cloud workspaces run agents on your own cloud host, in your own Fly account, so they keep working when your Mac is closed. This is a **preview**. Read [What the preview does not protect yet](#what-the-preview-does-not-protect-yet) before you put a key in it.

The design, threat model and checklists are in [system/self-hosted-cloud.md](system/self-hosted-cloud.md). Workspaces run on [Fly Sprites](https://docs.fly.io/sprites/) (§21).

## What you need

- **A Fly account, logged in on this Mac.** Install `flyctl`, then run `fly auth login`. A dedicated Fly org for the stack is recommended: `init` warns if you use `personal`, because a stolen host token could reach that org's private network.
- **Sprites on that Fly account**, and your **Sprites org slug**. It is not always the Fly org name. It is shown in the Sprites dashboard.
- **Sideboard signed in under Settings → Remote.** The cloud host enrolls on that account and talks to your devices through its relay, end to end encrypted.
- **The `sideboard` CLI, at the same version as Sideboard.app.** `npm i -g @sideboard-ai/cli` installs it, but npm can be behind the app (check `sideboard --version`). If it is, run the CLI from the same checkout you build the bundles from: `pnpm install`, `pnpm --filter "@sideboard-ai/cli..." build`, then `node packages/cli/dist/index.js cloud …` wherever this page says `sideboard cloud …`.
- **A spend-capped Anthropic API key used only for the cloud.** Make a separate key in an Anthropic Console workspace with a monthly limit. Do not reuse the key this Mac uses. Signing in with a Claude plan inside a cloud workspace is not supported. An OpenAI project key with a hard limit works the same way for Codex.
- **A fine-grained GitHub token for the repos you want in the cloud**, if those repos are private: only those repos, and only the permissions the work needs. See [What is enforced today](#what-is-enforced-today) for why branch protection matters.
- **Docker**, while the preview builds its own workspace and host bundles (below).

## Where it is in the app

There is nothing to turn on. **Settings → Cloud** is there for everyone, and says how to set a host up until you have one. **Where: This Mac / Cloud** appears in New workspace (under ⋯) once this Mac has approved a cloud host. A Mac with no cloud host does nothing for the cloud: no connection, no polling, no copies. Nothing is deployed until you run the commands below.

## Deploy

1. **Put the cloud keys in Sideboard.** Settings → Environment, as **account** keys (all projects), under these exact names:
   - `ANTHROPIC_API_KEY`: the cloud-only Anthropic key. On Sprites it becomes a Connector (step 5).
   - `GH_TOKEN`: the GitHub token, if the repos are private. The clone reads `GH_TOKEN` or `GITHUB_TOKEN`.

   **Not as project keys.** A project key is stored as `<PROJECT>_ANTHROPIC_API_KEY`, and it reaches the cloud under that name. So it is not turned into a Connector, the clone does not find a prefixed GitHub token, and the harness does not find a prefixed Anthropic key. Per-project keys come later.

   **While an account key is in Settings → Environment, every agent on this Mac gets it too.** A local Claude Code run bills the cloud key, and a local agent can read the GitHub token. Step 7 covers the trade-off.
2. **Build the workspace and host bundles** from a Sideboard checkout at your release's tag. Releases do not publish them yet. The cloud host runs on a Sprite too, from the second bundle:

   ```bash
   docker buildx build --platform linux/amd64 --load --target build -f apps/workspace/Dockerfile -t sideboard-workspace-build .
   docker run --rm --platform linux/amd64 sideboard-workspace-build tar -czf - -C /out . > ~/sideboard-workspace-bundle.tgz
   export SIDEBOARD_SPRITES_BUNDLE=~/sideboard-workspace-bundle.tgz
   docker buildx build --platform linux/amd64 --load --target build -f apps/cloud-host/Dockerfile -t sideboard-cloud-host-build .
   docker run --rm --platform linux/amd64 sideboard-cloud-host-build tar -czf - -C /out . > ~/sideboard-cloud-host-bundle.tgz
   export SIDEBOARD_SPRITES_HOST_BUNDLE=~/sideboard-cloud-host-bundle.tgz
   ```

3. **Write the stack file:**

   ```bash
   sideboard cloud init --name <name> --org <fly-org> --sprites-org <sprites-org>
   ```

   `<name>` is 3–22 lowercase letters, digits or dashes. It names `<name>-host` and every Sprite of the stack. This writes `~/.sideboard/cloud/stack.toml` and prints the plan and the estimate. `sideboard cloud plan` prints them again and changes nothing.

4. **Deploy, in a terminal** (agents cannot run it):

   ```bash
   sideboard cloud deploy --workspaces
   ```

   It creates the cloud host as a Sprite, `<name>-host`, with no route from the internet, enrolls it on your relay, and prints `Approve when your Mac shows XXXX-XXXX-XXXX-XXXX`. Then it waits for you. Your workspaces reach the host only through one Sprites service grant, which `deploy` creates.
5. **Approve on this Mac.** Needs you shows **Approve your cloud host**, with the same code. Approve is enabled only when the key the relay delivered equals, byte for byte, the key `deploy` read through the Sprites exec API. A phone cannot be the first approver.
   - The sheet lists your Settings → Environment keys and MCP servers. Everything is off. Check `ANTHROPIC_API_KEY`. It goes to a Sprites Connector, never into a workspace: the workspace gets a placeholder, and Fly's gateway adds the key on the way to Anthropic.
   - Check `GH_TOKEN` and mark it **Cloud-only key**. It goes to the cloud host's vault and is released into each workspace's environment. During the preview, a workspace gets only keys marked cloud-only.
6. **`deploy` finishes on its own.** After the approval it builds the workspace template from your bundle, mints the stack's Sprites tokens, and gives them to the host. If you approve after it stopped waiting, or approve a new key later, run `sideboard cloud deploy --workspaces` again.
7. **Know what stays in sync.** An approved key follows Settings → Environment: when you change its value here, the next sync updates the Connector in place or pushes a new vault version, without asking again.
   - **Keeping the keys here** means local agents get them too (above).
   - **Deleting them here** keeps the cloud's copies, still listed under Settings → Remote → Cloud, where Revoke works. But a key with the same name added here later, even a different one, goes to the cloud at the next sync without asking ([#629](https://github.com/mattlevine/sideboard/issues/629)). Delete one only if you won't reuse that name for another key, or revoke the cloud copy first.
   - **Revoking** a key under Settings → Remote → Cloud ends it in the cloud for good. A new value you add here under the same name, such as the replacement for a leaked token, stays on this Mac. It cannot reach the cloud yet ([#629](https://github.com/mattlevine/sideboard/issues/629)), so after you revoke and rotate a key, cloud workspaces lose that access until you destroy the stack and deploy again.

`sideboard cloud status` shows health, the code, the relay state and any problem.

## Create a cloud workspace

New workspace → ⋯ → **Where: Cloud**. Pick a **branch** that is pushed to GitHub, write the first message, and Create. The workspace is a fresh clone of that branch on your cloud host. Nothing local goes with it: no uncommitted changes, attachments, chats or env. Claude or Codex only.

- **A pull request starts from its head branch.** The host does not start from a PR itself yet (that is Fork to cloud, later). A PR from a fork is refused, because its branch is on the fork. The same name on your repo, often `main`, is other code.
- **Plan mode does not run in the cloud yet.** With Plan on, Create says so instead of starting a workspace that would edit files.
- **The agent has the permissions the same chat would have on this Mac.** Full autonomy runs without asking; Default permissions accepts edits and the tools this Mac pre-approves. The workspace keeps that mode. A workspace an assistant connector creates uses this Mac's default.
- **This Mac does not need the agent signed in.** The harness runs on the cloud host with the cloud keys.
- **Creating from this Mac sets the workspace's spend limit at once**, before its first turn. That needs your Fly login on this Mac. It sets the limit on the new workspace's own Sprite and checks that it took. If it could not, the notice says so: run `sideboard cloud status`. A workspace created from the phone gets its limit at the next `sideboard cloud status` or `deploy --workspaces`.

It shows under **Cloud workspaces** in Needs you. Its questions and approvals wait there and on your phone. It stops when idle.

The Lead can create one too, with `create_workspace`, `host: "cloud"` and a branch.

**MCP servers at `localhost` or on a private network stay on this Mac.** Only a server the internet can reach is offered for the cloud. If a server's name does not resolve, this Mac waits and sends it once it does.

## What to expect

- **Cost.** The host is a Sprite that never sleeps: about $12–16 a month, mostly the memory it uses ([§21.24](system/self-hosted-cloud.md)). A sleeping workspace costs about $0.28 a month, and an awake one about $0.03–$0.08 an hour. Each workspace's spend limit is $20, and the stack's monthly budget $30 (`stack.toml`). At 80% of the budget, Needs you shows a notice from your cloud (Dismiss hides it on this Mac). At 100% the host stops every running workspace until the month turns, and Needs you says so. A per-workspace spend limit is set only from the Mac (above).
- **Web access is open.** A cloud agent reaches any public website, as an agent on your Mac does, on ports 80 and 443 and by name (not by bare IP address). Read [what that exposes](#open-web-access).

## What is enforced today

- **The first approval comes from the Mac that deployed**, and only when the key matches byte for byte.
- **MCP calls that change data ask you**: a tool you marked destructive, or one its server flags as destructive. Your answer is signed by this Mac or your phone, and covers that exact call once. That holds only while the project's setting is **Ask me** (the default). A project set to **Allow without asking** runs those calls with no answer. A tool the server does not flag, and you did not mark, never asks. Settings → Cloud lists the servers, their tools and each project's setting.
- **GitHub is not gated yet.** A workspace holds the GitHub token you released, and anything that token can do, the agent can do without asking: push, open a pull request, merge. Signed merges come later (S4). Until then, keep the token to the cloud repos. Turn on branch protection that requires a review, so a merge to your default branch still needs a person.
- **The Anthropic and OpenAI keys never enter a workspace.** They are Connectors. Any other released key is in the agent's environment, where a prompt injection can read it.

## Open web access

Decided 2026-12-24: a cloud workspace can reach the public web by default.

**What that exposes.** Text the agent reads can carry instructions: a README, an issue, a pull request comment, a web page, a tool result. An agent that follows one can now send **anything it can read** to **any server on the internet**:

- every key released into the workspace, including the GitHub token and the values in the environment;
- any sign-in stored where the agent can read it;
- your code, and the chat.

No prompt asks you first, and the audit log shows the server's name, not what was sent. The Anthropic and OpenAI keys are Connectors and never enter the workspace, so they cannot be sent. Treat everything else in a cloud workspace as something that can leak: release only cloud-only keys you can revoke.

**What is still blocked**, in both modes:

- private, link-local, loopback and cloud metadata addresses, and your stack's private network, whatever name leads there (a public name that resolves to one is refused on every connection, and so is a redirect to one);
- private names such as `*.internal` and `*.local`;
- ports other than 80 and 443, UDP, and other DNS resolvers.

**What is recorded.** The cloud host's audit log gets each refusal, and each host outside the default list that a workspace reaches (once every 10 minutes for each host and port). Hosts on the default list, such as the model APIs and package registries, are not recorded.

**To limit a stack to a list**, set this in `~/.sideboard/cloud/stack.toml` and run `sideboard cloud deploy --workspaces`:

```toml
[workspaces]
egress       = "allowlist"           # GitHub, the model APIs, package registries and egress_allow
egress_allow = ["docs.example.com"]  # added to the list
```

A `stack.toml` written by an earlier release says `egress = "allowlist"`, and it keeps that until you change it to `"full"` and deploy again. A workspace keeps the setting it was created with, so make a new one after changing it.

## Lock and destroy

- **Lock my cloud** (Settings → Remote → Cloud, or the phone) is the emergency stop, and it is final: afterwards, destroy and deploy again.
  - **The host's half, at once:** it ends every launch, wipes its vault, and stops answering. For each running workspace it deletes checkpoints for up to 15 seconds, then stops the Sprite cold. Checkpoint deletion is best effort. A stopped workspace's checkpoints are left alone, because deleting them would wake it.
  - **The Mac's half:** it deletes the stack's Connectors and revokes its Sprites tokens. From the phone, that waits until this Mac next connects. Until then the host's Sprites tokens still work. If this Mac is away, revoke the org token named `sideboard <name> stack root` in the Sprites dashboard: that ends all of the stack's tokens.
  - **A cold stop keeps the disk.** The workspace's checkout, and anything the agent wrote under `/home`, stays on the stopped Sprite until it is destroyed.
- **`sideboard cloud destroy`** (in a terminal, type the stack name) destroys every Sprite of the stack, disks included. It deletes the Connectors, revokes the tokens, deletes the host's Fly app, and makes the relay forget the cloud device.
- **When to destroy, not just Lock:** when a workspace may have been steered by injected content, or a key may have leaked. Lock stops it; only destroy removes the disks.
- **Revoke the keys at the vendor** after either: the Anthropic key in the Anthropic Console, and the GitHub token on GitHub. Revoking at the vendor is what makes a leaked key useless.

## What the preview does not protect yet

- **A key in the vault is in the agent's environment.** A prompt injection can read it, the GitHub token included. Swapping every secret outside the workspace comes later (S4).
- **Keys are account-wide.** Every cloud workspace gets the same keys. Per-project keys in the cloud come later.
- **A compromised host can spend money** up to the Sprites tokens' create budget and the spend limits. A workspace it creates has no limit until the Mac's next `status` or deploy.
- **No suspend, and the disk persists.** A workspace stops cold when idle, which ends every process, but its disk keeps the checkout and anything written there.
- **Web access is open.** A planted instruction can send keys, sign-ins and code to any server ([above](#open-web-access)).
- **Repo content and web pages are untrusted input.** They can try to steer the agent. Connectors and the MCP ask limit what that can do. They do not limit where it sends what it reads, unless you set `egress = "allowlist"`. GitHub writes are not gated (above).
- **The web block on private addresses is not yet checked at Fly's own proxy on Sprites.** The workspace checks every address itself. On Sprites, Fly's proxy then looks the name up again, and Fly does not document what it does with a private answer.
- **Sprites 2 is outside Fly's SOC 2 report** today.

## Before a real deploy

- **Releases before 0.1.392 have no public cloud host image.** The release workflow publishes `ghcr.io/mattlevine/sideboard-cloud-host` and `sideboard-workspace`. For a release with none, `deploy` stops with "No cloud host image for release …".
- `deploy` pins the image by digest. `gh attestation verify oci://<image>@<digest> --repo mattlevine/sideboard` checks that this repository's release workflow built it.
