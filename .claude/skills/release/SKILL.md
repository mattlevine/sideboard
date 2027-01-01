---
name: release
description: >-
  Cut a Sideboard version. Default: bump, README/changelog, commit, merge,
  then push/retarget the `v*` tag so `.github/workflows/release.yml` publishes
  the signed Mac desktop. npm publishing requires an explicit tag annotation. Do not pack
  Electron in a worktree turn. Use for electron release, desktop release,
  pnpm release, or “I’ll publish npms.”
---

# Release

Shared version lives in four `package.json` files (root, `apps/desktop`, `packages/cli`, `packages/core`).

**The Release Action runs when a `v*` tag is pushed to origin.** That is the default path. Do not pack Electron in a worktree turn. A human at a real terminal may still run `pnpm release patch mac` locally.

Long waits (Actions watch, Fly deploy, optional local pack) use [`.claude/skills/long-running/SKILL.md`](../long-running/SKILL.md) (`/long-running`). Do not ask the human to poll.

## What “create a new release” means

These phrases are the **same default** — do not ask which one they meant:

- create a new release
- create an electron release / desktop release

Do **all** of the following:

1. **Electron** — bump, then let `.github/workflows/release.yml` pack/sign/publish the Apple Silicon dmg+zip (`electron-updater` `latest-mac.yml`) when the `v*` tag is pushed.
2. **CLI** — the same tag runs CLI checks. To publish `@sideboard-ai/core` + `@sideboard-ai/cli` via OIDC when the person explicitly asks, set the tag annotation to `Sideboard vX.Y.Z [publish npm]`. The job skips versions already on npm.
3. **README** — Desktop download URL for `vX.Y.Z`.
4. **Marketing** — update `site/` (and `site/docs/`) when the public story changed (install, Slack, features). Homepage download buttons already point at `/releases/latest`; still refresh copy/screenshots if this cut warrants it.
5. **Changelog** — move `[Unreleased]` into `## [X.Y.Z] - YYYY-MM-DD`.
6. **Commit + push** — Release commit, retarget `vX.Y.Z`, open or update the thread PR against **origin**.
7. **Relay deploy, only with a yes.** If this cut changed `site/`, `apps/relay/` or `packages/core/src/relay/` (the relay’s own code), it includes a Fly deploy of the relay+site (step 11). Say that the release includes it, and get the person’s yes for that step before running it. A yes to the release is not a yes to the deploy. Skip Fly when those trees are untouched.

Merge the PR only when asked. Do not publish npm unless they explicitly said **publish npm** or **full release including npm**. Do not post to X (see step 12).

## Worktree agents

The Action starts when the **`v*` tag is pushed** (or moved) to origin. Do not start a local Mac pack. Do not run foreground `pnpm release`.

1. Merge `origin/main`.
2. Land feature work. Write `CHANGELOG.md` `[Unreleased]` for what is shipping.
3. Bump versions **only** (skip if `package.json` is already the new version):

   ```bash
   node apps/desktop/scripts/release.js patch mac bump-only
   ```

   Signing env (`apps/desktop/.env`) is not required for this path.
4. Point README Desktop download at:

   `https://sideboard-downloads.t3.tigrisfiles.io/Sideboard-latest-arm64.dmg`

5. Update `site/` if the public story changed. Move `[Unreleased]` notes into `## [X.Y.Z] - YYYY-MM-DD`.
6. Commit (`Release vX.Y.Z`).
7. Open or update the thread PR against **origin**. Merge when asked (or when this turn is a Merge PR / “commit push and merge”).
8. After the Release commit is on `origin/main`, **retarget** the version tag onto that commit. A tag left on an older SHA packs the old tree. Force-push **only** that version tag — never `main` / `master`.

   ```bash
   git fetch origin
   git tag -a "vX.Y.Z" -m "Sideboard vX.Y.Z" origin/main -f
   git push origin "refs/tags/vX.Y.Z" --force
   ```

   That push is what starts `.github/workflows/release.yml`. There is no **Run workflow** button.
9. **Watch Actions yourself** (`/long-running`). Do not ask the human to poll.

   ```bash
   RUN=$(gh run list --workflow=release.yml --limit 1 --json databaseId,headBranch --jq '.[0].databaseId')
   node scripts/detached-job.cjs start gha-release -- node scripts/watch-gha-run.cjs "$RUN"
   ```

   Do **not** `gh run watch`. It reprints the full TTY every 3 seconds and stalls the log pane. `watch-gha-run.cjs` polls `gh run view` and prints only when jobs/steps change.

   `present_artifact` `type=log` `artifact_id=gha-release` with `content=delta` only. CI on the same commit title is **not** a second Release — only the tag workflow publishes.
10. On desktop job **heap OOM** or **`SecKeychainUnlock` / `set-key-partition-list`**: fix `release.yml` (heap → `NODE_OPTIONS`; keychain → import-cert step, do not pass `CSC_LINK` into electron-builder), land that on main, retarget the **same** `vX.Y.Z` (do not bump). `publish-npm.js` skips versions already on npm. This is not the Apple Developer agreement prompt (that fails at notarization).
11. **Relay deploy, only with a yes.** When `site/`, `apps/relay/` or `packages/core/src/relay/` changed in this cut, tell the person the release includes a relay deploy (which of those trees changed, and that it replaces the running relay) and ask them for this step. Run it only after their yes. Without one, stop here and report that the relay is not deployed.

    ```bash
    node scripts/detached-job.cjs start fly-deploy -- fly deploy --config apps/relay/fly.toml --dockerfile apps/relay/Dockerfile .
    node scripts/detached-job.cjs wait fly-deploy
    ```

    From the monorepo root (Docker context is `.`). `present_artifact` `type=log` `artifact_id=fly-deploy` with `delta`. Details: [docs/system/deploy.md](../../../docs/system/deploy.md).

    The Fly app id is `sideboard-relay` (the relay for the phone, the marketing site and Slack collaboration). It replaced `sideboard-slack-relay` on 2026-12-15; Fly cannot rename apps, so that was a migration ([deploy.md](../../../docs/system/deploy.md)). Do not deploy to `sideboard-slack-relay`, and do not create another relay app.

12. **Candidate post (optional, never sent).** When this cut has a change a developer would notice, draft one post that covers the notable user-visible changes in it, following [announce-on-x](../announce-on-x/SKILL.md) (voice, claims, window-only image). Run it with `--dry-run --pr <release PR>`, show the text in chat, and stop. Post only if the person approves it. Skip this step when nothing in the cut is visible to a user.

Human at a real terminal: `pnpm release patch mac` is still fine for the Electron half; they still publish npm themselves unless they asked otherwise.

## Phone (when they asked for a phone release)

The iOS app is `apps/mobile` (Expo). A desktop `v*` tag does not build it. After the release commit is the tree you want in the binary, start one production build and let EAS submit it to App Store Connect. `eas.json` `production` auto-increments the iOS build number (`appVersionSource: remote`) and submits with App Store Connect app `6820766038`. Do not start a second build for the same cut. `eas whoami` must already be `matthewklevine`.

Every `eas.json` profile pins `ios.image` to an Xcode 27 image. App Store Connect requires the iOS 27 SDK starting April 2027 (ITMS-90725). The Expo SDK 57 default (`auto` / `sdk-57`) is Xcode 26.6. Building with Xcode 27 on SDK 57 needs `expo-build-properties` `ios.enableSceneSupport: true` (in `app.json`). Without it, the app does not launch on iOS 27. When you move to an Expo SDK whose `sdk-*` image already ships Xcode 27, drop the pin and that plugin option together.

The Apple Push Notifications key already exists on the Expo project (production builds since 2026-11-26 ship `expo-notifications`), so use the detached command at the end of this section. Only if that key is revoked or missing, run the build interactively: do not pass `--non-interactive` and do not detach it, because EAS has to ask and the Apple login needs a person at the terminal. From `apps/mobile`, run:

```bash
npx eas-cli build --platform ios --profile production --auto-submit
```

Answer yes to both: set up Push Notifications for this project, and generate a new Apple Push Notifications service key. The Apple account has to be an Account Holder or Admin for `cloud.sideboard.mobile`. EAS stores the key on the Expo project. The relay never sees it.

With the key in place, phone builds detach and stay non-interactive. Run this from the repo root:

```bash
node scripts/detached-job.cjs start eas-ios -- bash -lc 'cd apps/mobile && npx eas-cli build --platform ios --profile production --non-interactive --auto-submit --wait'
```

## `@cursor/sdk` (user-installed)

Sideboard does not pack `@cursor/sdk`. Users install it with Settings → Agents → Cursor → Install (`npm i -g @cursor/sdk`) so agents can update it without a new Sideboard build.

`stage-cursor-runtime.js` copies the runner plus `execa` / `smol-toml` from `packages/core/package.json` (same as `stage-sideboard-mcp.js`). Do not add `@cursor/sdk` to the root package or to core production dependencies. See `docs/system/conventions.md` (Desktop pack in a Sideboard worktree).

Signing/notarization for the **local** pack reads `apps/desktop/.env` (`CSC_*`, `APPLE_*`). `GH_TOKEN` comes from that file or `gh auth token`.

## GitHub Actions (`release.yml`)

There is no **Run workflow** / `workflow_dispatch`. The workflow runs only when a **`v*` tag is pushed** to **origin** (`mattlevine/sideboard`):

```yaml
on:
  push:
    tags:
      - 'v*'
```

That is why step 8 retargets `vX.Y.Z` onto the Release commit on `origin/main`. A tag that still points at an old SHA will run Actions against that old tree.

Three jobs, all on the same tag push:

| Job | Runner | What it does |
|---|---|---|
| `release-cli` | `ubuntu-latest` | Builds and tests the CLI. The annotation `Sideboard vX.Y.Z [publish npm]` opts in to **npm trusted publishing (OIDC)**. |
| `release-desktop-mac` | `macos-latest` | Import Developer ID into a runner keychain, Vite + stage Node/MCP/Cursor runtime and `speech-dictate.app`, then `electron-builder --mac --publish always` without `CSC_LINK` (GitHub Release + `latest-mac.yml`). If the ~250MB zip 500s on `uploads.github.com` (`Error saving asset`), the same step retries that file (and `latest-mac.yml`) with `gh release upload`. Job `timeout-minutes: 50` (signed step 45) so a wedged notarize/dmg does not sit for the 6h default. |
| `publish-downloads` | `ubuntu-latest` | After the Mac job, copies those assets to the public Tigris bucket (`download.sideboard.build`) via `scripts/publish-tigris.sh`. Needs repo secrets `TIGRIS_ACCESS_KEY_ID` and `TIGRIS_SECRET_ACCESS_KEY`. Also writes `Sideboard-latest-arm64.dmg` and removes versioned objects older than the previous version (an edge can serve the old feed for minutes after a publish). New builds check `https://download.sideboard.build` (generic, first `build.publish` entry). GitHub Releases stay in `build.publish` so copies that shipped with the GitHub feed can still update. |

`release-cli` uses `permissions: id-token: write`. Do **not** gate it on `if: secrets.NPM_TOKEN` — GitHub rejects the `secrets` context in `if` (`Unrecognized named-value: 'secrets'`). Do **not** set `NODE_AUTH_TOKEN` or `setup-node` `registry-url` on that job; both skip the OIDC exchange. Trusted publisher on npmjs.com: `mattlevine/sideboard`, workflow file `.github/workflows/release.yml`, **no Environment name**. The `NPM_TOKEN` repo secret is unused for this job.

`release-desktop-mac` signs/notarizes only when repo secrets `MAC_CSC_LINK`, `MAC_CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, and `APPLE_TEAM_ID` are set. The job imports the `.p12` into a runner keychain and **unsets** `CSC_LINK` before `electron-builder` (electron-builder#10066: `set-key-partition-list` uses the p12 password, which macOS 26.6 rejects). If `MAC_CSC_LINK` is empty, it still packs and uploads with `-c.mac.identity=null` (unsigned; no auto-update). The job sets `NODE_OPTIONS=--max-old-space-size=8192` so `electron-vite` does not OOM on the hosted runner.

Do **not** treat a `SecKeychainUnlock: The user name or passphrase you entered is not correct` failure as an Apple Developer Program agreement problem. Agreement / paid-account lapses fail later in **notarization** (`notarytool` / “you must first sign the relevant contracts”). The keychain error is local to the runner and is the #10066 path — keep the import-then-auto-discover workaround until a published `electron-builder` includes the fix.

CI (`ci.yml` on PR / `main` push) only tests. GitHub titles those runs with the commit message, so they look like extra Release jobs — they are not.

To fire Actions on current `origin/main` without a new local pack (human asked to run the workflow):

```bash
git fetch origin
git tag -a "vX.Y.Z" -m "Sideboard vX.Y.Z" -f
git push origin "refs/tags/vX.Y.Z" --force
```

Use the version in `package.json`. Force-push **only** that version tag. Watch **Actions → Release**.

Pushing `.github/workflows/*.yml` needs the GitHub `workflow` OAuth scope (`gh auth refresh -s workflow`). A token without it is rejected (`refusing to allow an OAuth App to create or update workflow`).

## npm publish (only when asked)

```bash
pnpm release patch npm
# or, versions already bumped:
node scripts/publish-npm.js
```

`publish-npm.js --dry-run` builds and pretends to publish — useful to verify, not a substitute for the human’s real publish.

## Full release including npm (only when asked)

```bash
pnpm release          # patch, desktop + npm publish
pnpm release minor
```

Worktree agents push the `v*` tag with the annotation `Sideboard vX.Y.Z [publish npm]` and watch Actions. Do not run the combined foreground `pnpm release` from a chat turn.

## Do not

- Treat “create a new release” as docs-only or as “ask whether they also want Electron.”
- Publish npm on the default release phrase.
- Use the worktree nickname as the PR or release title.
- Push to `upstream` or merge locally into the main checkout.
- Commit `apps/desktop/.env` or `apps/desktop/release/`.
- Force-push `main` / `master`.
- Pack Electron locally in a worktree turn, or restart a job because the user asked “status?”.
- Expect Actions → Release to have a **Run workflow** button. Trigger it by pushing a `v*` tag.
- Ask the human to poll a long job.
