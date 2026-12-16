# Try the cloud preview

Cloud workspaces run agents on your own cloud host, in your own Fly account, so they keep working when your Mac is closed. This is a **preview**. Read [What the preview does not protect yet](#what-the-preview-does-not-protect-yet) before you put a key in it.

The design, threat model and checklists are in [system/self-hosted-cloud.md](system/self-hosted-cloud.md). Workspaces run on [Fly Sprites](https://docs.fly.io/sprites/) (§21).

## What you need

- **A Fly account, logged in on this Mac.** Install `flyctl`, then run `fly auth login`. A dedicated Fly org for the stack is recommended: `init` warns if you use `personal`, because a stolen host token could reach that org's private network.
- **Sprites on that Fly account**, and your **Sprites org slug**. It is not always the Fly org name. It is shown in the Sprites dashboard.
- **Sideboard signed in under Settings → Remote.** The cloud host enrolls on that account and talks to your devices through its relay, end to end encrypted.
- **The `sideboard` CLI:** `npm i -g @sideboard-ai/cli`, at the same version as Sideboard.app.
- **A spend-capped Anthropic API key used only for the cloud.** Make a separate key in an Anthropic Console workspace with a monthly limit. Do not reuse the key this Mac uses. Signing in with a Claude plan inside a cloud workspace is not supported. An OpenAI project key with a hard limit works the same way for Codex.
- **A fine-grained GitHub token for the repos you want in the cloud**, if those repos are private.
- **Docker**, while the preview builds its own workspace bundle (below).

## Turn it on

Settings → Advanced → **Cloud workspaces (preview)**. It is off by default. Turning it on adds **Settings → Cloud**, and **Where: This Mac / Cloud** in New workspace (under ⋯). Turning it off hides them again. Nothing is deployed until you run the commands below.

## Deploy

1. **Put the cloud key in Sideboard.** Settings → Environment: add `ANTHROPIC_API_KEY` with the cloud-only key, for all projects or for one project.
2. **Build the workspace bundle** from a Sideboard checkout at your release's tag. Releases do not publish it yet:

   ```bash
   docker buildx build --platform linux/amd64 --load --target build -f apps/workspace/Dockerfile -t sideboard-workspace-build .
   docker run --rm --platform linux/amd64 sideboard-workspace-build tar -czf - -C /out . > ~/sideboard-workspace-bundle.tgz
   export SIDEBOARD_SPRITES_BUNDLE=~/sideboard-workspace-bundle.tgz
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

   It creates the cloud host on its own private network, enrolls it on your relay, and prints `Approve when your Mac shows XXXX-XXXX-XXXX-XXXX`. Then it waits for you.
5. **Approve on this Mac.** Needs you shows **Approve your cloud host**, with the same code. Approve is enabled only when the key the relay delivered equals, byte for byte, the key `deploy` read through Fly. A phone cannot be the first approver.
   - The sheet lists your Settings → Environment keys and MCP servers. Everything is off. Check `ANTHROPIC_API_KEY`. On Sprites it goes to a Sprites Connector, never into a workspace: the workspace gets a placeholder, and Fly's gateway adds the key on the way to Anthropic.
   - Another key you check goes to the cloud host's vault. Mark it **Cloud-only key** only if this Mac does not use the same key. During the preview, a workspace gets only cloud-only keys.
6. **`deploy` finishes on its own.** After the approval it builds the workspace template from your bundle, mints the stack's Sprites tokens, and gives them to the host. If you approve after it stopped waiting, or approve a new key later, run `sideboard cloud deploy --workspaces` again.

`sideboard cloud status` shows health, the code, the relay state and any problem.

## Create a cloud workspace

New workspace → ⋯ → **Where: Cloud**. Pick a branch or a pull request that is pushed to GitHub, write the first message, and Create. The workspace is a fresh clone on your cloud host. Nothing local goes with it: no uncommitted changes, attachments, chats or env. Claude or Codex only.

It shows under **Cloud workspaces** in Needs you. Its questions and approvals wait there and on your phone. It stops when idle.

The Lead can create one too, with `create_workspace` and `host: "cloud"`.

## What to expect

- **Cost.** The host is about $2.34 a month. A sleeping workspace costs about $0.28 a month, and an awake one about $0.03–$0.08 an hour. Each workspace has a $20 spend limit, and the stack a $30 monthly budget (`stack.toml`). A new workspace's limit is set at the Mac's next sync.
- **Egress is an allowlist.** Workspaces reach GitHub, the model APIs and package registries, not the whole internet.
- **Merges wait for you.** A merge, a post, or an MCP call that changes data needs your signed answer, from this Mac or your phone.

## Lock and destroy

- **Lock my cloud** (Settings → Remote → Cloud, or the phone) is the emergency stop. The host stops every workspace, deletes its checkpoints and its vault, and stops answering. The Mac deletes the stack's Connectors and revokes its Sprites tokens. Lock is final: afterwards, destroy and deploy again.
- **`sideboard cloud destroy`** (in a terminal, type the stack name) deletes the Sprites, Connectors and tokens, then the host's Fly app, and makes the relay forget the cloud device.
- **Revoke the cloud key at Anthropic** after either. Revoking at the vendor is what makes a leaked key useless.

## What the preview does not protect yet

- **A key in the vault is in the agent's environment.** A prompt injection can read it. That is why only cloud-only, spend-capped keys reach a workspace, and why the Anthropic and OpenAI keys go to Connectors instead. Swapping every secret outside the workspace comes later (S4).
- **A compromised host can spend money** up to the Sprites tokens' create budget and the spend limits, and a workspace made since the last Mac sync has no limit yet.
- **No snapshots and no suspend.** A workspace stops instead, and its disk keeps only what was pushed or committed.
- **Repo content is untrusted input.** A README or a PR comment can try to steer the agent. Egress rules, cloud-only keys and signed approvals limit what that can do.
- **Sprites 2 is outside Fly's SOC 2 report** today.

## Before a real deploy

- **Releases up to 0.1.390 have no cloud host image.** The release workflow publishes `ghcr.io/mattlevine/sideboard-cloud-host` and `sideboard-workspace` from the next release on, and each package must be made public once in GitHub. Until then `deploy` stops with "No cloud host image for release …".
- `deploy` pins the image by digest. `gh attestation verify oci://<image>@<digest> --repo mattlevine/sideboard` checks that this repository's release workflow built it.
