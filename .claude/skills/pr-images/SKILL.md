---
name: pr-images
description: >-
  Ask before any image leaves this Mac. Use when a screenshot, screen
  recording, GIF, crop, or any other image is about to be committed, or
  added to a pull request body, a pull request comment, or an issue comment.
---

# PR images

A screen capture can show private windows behind the app, and this repo is public. The project's image setting decides whether the person approves each image first (Settings → Projects → Image uploads, the autonomy dial). It is **Ask first** unless the person changed it. `upload.mjs` reads the same setting and refuses to upload under Ask until the person tapped Upload on that exact draft. Check it with `node .claude/skills/pr-images/upload.mjs policy`.

1. Crop the image to the app window under test. Never use the full display. Get the window id with `osascript -l JavaScript .claude/skills/phone-screenshots/window-id.js <owner>` (columns: id, width, height, x, y, pid). `<owner>` is the exact process name, not the product name: `Electron` for a dev Electron app (the default), `Simulator` for the phone. Only on-screen windows are listed, so a minimized window or one on another Space prints nothing. Then run `mkdir -p .context/cli && screencapture -x -o -l <id> .context/cli/<name>.png`. That PNG is only that window, even when another window covers it. If a click or the frontmost state matters, bring that pid to the front first.
2. Add images to a pull request only with `upload.mjs`. It pushes them to the `sideboard-pr-images` branch on origin and comments on the pull request with the caption. Only window-cropped images from step 1 go there; the repo never takes a full-screen image, and a push stays in git history. Do not paste an image into a body, comment, or issue another way.
   - **Ask first** (default): run `draft` with the pull request, a one-line caption, and every image for that comment. Call `ask_user` with the `askUser` payload it prints, unchanged. The person sees the exact images and caption on Needs you with **Upload** and **Don't upload**. Stop there. When the answer is Upload, run `upload` with the same arguments. When it is Don't upload, run `skip`; the pull request goes out without the image.
   - **Allow**: run `upload` without asking.
   - **Never**: do not upload. The pull request goes out with text only.
3. A changed image, a re-crop, or a new caption is a new draft. Ask again. An earlier Upload does not cover it.
4. Before/after is only for a UI change that actually happened: never capture the same unchanged surface twice to make a pair. On a UI change with `computer_use capture` evidence, run `evidence` before the pull request is marked ready. It posts nothing when the branch changed no file under `apps/desktop/src/renderer/`, `apps/mobile/`, or `site/` against `--base` (default `origin/main`), and skips a pair whose two images are identical. It puts each label's newest before/after pair in one comment, side by side, through the same setting: under Ask it drafts each pair and prints one `askUser` per pair (call `ask_user` with each, unchanged), and running it again uploads the pairs the person approved. A pair missing a side is skipped with a message. It reads only `.context/evidence/` (or `--dir` under `.context/cli/`) and refuses a whole-display image.
5. To commit an image to the repo, draft and ask the same way, then `git add` it only when `check` prints `"action":"send"`.

```sh
node .claude/skills/pr-images/upload.mjs draft  --pr <n> --caption "<what it shows>" --image .context/cli/<file>.png [--image ...]
node .claude/skills/pr-images/upload.mjs upload --pr <n> --caption "<same>" --image .context/cli/<file>.png [--image ...]
node .claude/skills/pr-images/upload.mjs skip   --pr <n> --reason "person declined"
node .claude/skills/pr-images/upload.mjs evidence --pr <n> [--label <label>] [--dry-run]
```

Images must be inside this checkout (`.context/cli/` is ignored by git), so Needs you can show the exact file. Exit code 5 means the draft is still waiting on Upload (or was never drafted): do not retry in a loop and do not work around it. `--dry-run` applies the gate and prints what would be uploaded without touching GitHub. Use it when testing this skill.
