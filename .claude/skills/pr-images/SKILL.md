---
name: pr-images
description: >-
  Ask before any image leaves this Mac. Use when a screenshot, screen
  recording, GIF, crop, or any other image is about to be committed, or
  added to a pull request body, a pull request comment, or an issue comment.
---

# PR images

A screen capture can show private windows behind the app. A person approves every image before it is published.

1. Crop the image to the app window under test. Never use the full display. Get the window id with `osascript -l JavaScript .claude/skills/phone-screenshots/window-id.js <AppOrOwner>` (columns: id, width, height, x, y, pid), then run `screencapture -x -o -l <id> .context/cli/<name>.png`. That PNG is only that window, even when another window covers it. If a click or the frontmost state matters, bring that pid to the front first.
2. Call `ask_user` with a link to the exact image file, and the options "Add this image" and "Don't add".
3. Add the image only after "Add this image". "Don't add" or no answer means no image.
4. Ask once per image. An earlier yes does not cover a new or re-cropped image.
