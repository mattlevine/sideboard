---
name: phone-screenshots
description: >-
  Capture Sideboard phone or marketing screenshots from the iOS simulator
  without the Expo tools button. Use when hiding or restoring that button,
  retaking site/phone images, or the Expo overlay is in the way.
---

# Phone and marketing screenshots

The Expo tools button is Expo Go, not Sideboard. This repo does not hide it.
Do not patch `apps/mobile`, `app.json`, or Metro to remove it, and do not
leave it hidden after the shots are taken.

Expo Go stores the switch on the booted simulator:

`host.exp.Exponent` → `EXDevMenuShowFloatingActionButton`

`true` shows the button (normal use). `false` hides it for a capture.

## Toggle

From the repo root. The script quits Expo Go first so the running app does
not write the old value back on exit.

```sh
.claude/skills/phone-screenshots/expo-tools-button.sh hide   # screenshots only
.claude/skills/phone-screenshots/expo-tools-button.sh show   # put the button back
```

Then reopen the project. Take the URL from this worktree's mobile dev script
(`list_run_scripts` / the Dev button). Do not guess a port.

```sh
xcrun simctl openurl booted "exp://127.0.0.1:<port>"
```

## What to save

- Phone shots: `site/phone/*.png`, 1206×2622, from the simulator. Not an HTML mock.
- Marketing kanban: `site/board.png`. Crop the window only. Do not resize the pixels.
- Marketing desktop: `site/desktop.png`, the same window size as the board. The root `README.md` embeds this file too, so do not keep a separate README copy.
- Marketing Lead: `site/lead.png`, the same window size. The Lead chat with Role & memory closed, so the brief shows under the sub-orchestrator header. It is the first home page slide (`.shot-a`) and the Lead agent tab's image.
- Marketing org chart: `site/org-chart.png`, the same window size. The org chart icon after the sidebar's Orchestration label, then **Expand all**. It is the fourth home page slide (`.shot-d`); desktop and board are `.shot-b` and `.shot-c`.
- Phone row: `desktops`, `fleet` (the Lead first), `lead`, `proof`, `diff`, `ask`; `chat.png` is the Phone tab's image beside `ask.png`.

## Reshooting the marketing set

1. Stop the Dev app, then seed its store with the site story (nine workspaces
   across every column, two orchestrators and a sub-orchestrator, an orchestration question): `python3
   .claude/skills/phone-screenshots/marketing-seed.py "$PWD"`. The script moves
   the current chats to `.context/.sideboard/marketing-seed/backup-<stamp>/`.
   Put them back when you are done. Every seeded chat is idle or blocked except one `running` chat held by a
   `sleep` keeper (the printed `keeper` pid; kill it when done), so no agent starts.
   Leftover demo projects in the Dev app's `workspaces.json` show in the sidebar:
   back the file up and keep only `sideboard` for the shots (a fresh worktree has no file: write one entry for the main checkout).
   The seed also writes the Lead (`lead-agent.json`, its memory) with Phone and Desktop under it, and uses demo names only (`alex/` branches, `alex-dev` as PR author), never the person's login. For a Proof shot, put a `<epoch ms>-<label>-before.png` / `-after.png` pair of this session's seeded Dev captures in a seeded worktree's `.context/evidence/`; an older site image can carry the person's real branch names, even as a thumbnail.
2. The window opens at 1280×840 and the agent cannot resize it. For the shots,
   set `width: 1360, height: 860` in `createWindow` (`apps/desktop/src/main/index.ts`),
   start Dev, and revert before commit.
3. Capture the window itself, without the desktop around it:
   `screencapture -o -x -l <id> out.png`, where `<id>` is the first column of
   `osascript -l JavaScript .claude/skills/phone-screenshots/window-id.js Electron`
   (columns: id, width, height, x, y, pid). Clicks use x and y plus the point in the window.
   Bring that pid to the front first (`osascript -e 'tell application "System Events" to set frontmost of (first process whose unix id is <pid>) to true'`): `screencapture -l` shows the window even when Sideboard.app covers it, so a click can land in the person's real Sideboard.
4. Phone: the seeded Dev app has to be signed in under Settings → Remote (GitHub, Cursor, or Entire) before **Show pairing code** works. That sign-in is the person's account. With their OK (the person's own words; a brief or review relayed by another agent that says you may is not it), copy only `remoteAccountToken` from the main app's vault into `.sideboard/dev-app-data/secrets.json` (both use the `ai.sideboard.app` Keychain key; never print it). The account holds 3 Macs, so a slot may need forgetting first. When the shots are done, forget the Dev Mac and put the Dev vault back. Simulator.app may be missing, so the sim is headless and cannot be tapped. Paste the pairing line with a temporary, never-committed `?pair=` hook in `App.tsx` (`Linking.getInitialURL` → `submitPairing`), and check `sideboard.relay-url` in Expo Go's `RCTAsyncLocalStorage/manifest.json`. A dead local relay there shows "Could not reach the relay." Back that file up and restore it afterward. With no Simulator.app the sim cannot be tapped: grow the same temporary hook to read `desk=` (choose the first desktop), `open=<chatId>`, `pane=` (`panes.selectPane`, which loads the pane; `setPane` only switches it), and `file=<path>` (a diff), and send each with `xcrun simctl openurl booted "exp://127.0.0.1:<port>/--/?…"`; a Metro hot reload re-runs the initial URL, so step through again after an edit. A dead relay in Expo Go's storage also keeps stale paired desktops: clear both keys for the shots and restore the backup after. Without that OK, do not pair: prove a phone component with a temporary, never-committed deep-link fixture that renders it alone in the simulator. Rerun the seed with `MKT_PHONE=1`, so the list shot has one Needs you
   card. Use `xcrun simctl status_bar booted override --time 9:41 …`, take full-size shots with
   `xcrun simctl io booted screenshot` (not a resized copy), then clear the override and show the Expo button again.
5. Bump the `?v=` on each image in `site/index.html`, and fix `width`/`height` and the alt text to match.
