---
name: pr-images
description: >-
  Crop and upload images for a pull request. Use when a screenshot, screen
  recording, GIF, crop, or any other image is about to be committed, or
  added to a pull request body, a pull request comment, or an issue comment.
---

# PR images

A screen capture can show private windows behind the app, and this repo is public. Only window crops leave this Mac.

1. Crop the image to the app window under test. Never use the full display. Get the window id with `osascript -l JavaScript .claude/skills/phone-screenshots/window-id.js <owner>` (columns: id, width, height, x, y, pid). `<owner>` is the exact process name, not the product name: `Electron` for a dev Electron app (the default), `Simulator` for the phone. Only on-screen windows are listed, so a minimized window or one on another Space prints nothing. Then run `mkdir -p .context/cli && screencapture -x -o -l <id> .context/cli/<name>.png`. That PNG is only that window, even when another window covers it. If a click or the frontmost state matters, raise only your own pid first, and stop your Dev app (`stop_dev_script`) whenever you are not using it: other worktrees demo their own Electron Dev apps, and an idle window of yours takes the front from theirs.
2. Add images to a pull request only with `upload.mjs`. It pushes them to the `sideboard-pr-images` branch on origin and comments on the pull request with the caption. Only window-cropped images from step 1 go there; the repo never takes a full-screen image, and a push stays in git history. Do not paste an image into a body, comment, or issue another way.
3. Before/after is only for an update that changes the UI: never capture the same unchanged surface twice to make a pair. On a UI change with `computer_use capture` evidence, run `evidence` before the pull request is marked ready. It puts each label's newest before/after pair in one comment, side by side (a new pair for that label edits the same comment in place, never a second one). A pair missing a side, or whose after looks the same as its before (no pixel change beyond a blinking caret), is skipped with a message. It reads only `.context/evidence/` (or `--dir` under `.context/cli/`) and refuses a whole-display image.

```sh
node .claude/skills/pr-images/upload.mjs upload --pr <n> --caption "<what it shows>" --image .context/cli/<file>.png [--image ...]
node .claude/skills/pr-images/upload.mjs evidence --pr <n> [--label <label>] [--dry-run]
```

Images must be inside this checkout (`.context/cli/` is ignored by git). `upload` and `evidence` both refuse an image the size of a whole display, or one whose size they cannot read. `--dry-run` prints what would be uploaded without touching GitHub. Use it when testing this skill.
