# Dependency security

What the 2026-12-24 pass updated, what it left and why, and how to check again. The findings it started from are in the cloud security review (PR #686).

## Scan counts

Before is `main` at `a9184f36`; after is this change. The lockfile was scanned with OSV-Scanner 2.8.1 (counts are advisory groups), the images with Trivy 0.77.0 (counts are findings, one per package and advisory).

| Target | Critical | High | Medium | Low | Unknown | Total |
|---|---|---|---|---|---|---|
| Lockfile, before | 6 | 124 | 117 | 34 | 2 | 283 |
| Lockfile, after | 0 | 29 | 20 | 7 | 2 | 58 |
| `cloud-host`, before | 4 | 88 | 183 | 115 | 11 | 401 |
| `cloud-host`, after | 1 | 13 | 105 | 92 | 11 | 222 |
| `workspace`, before | 6 | 294 | 1080 | 1013 | 305 | 2698 |
| `workspace`, after | 3 | 251 | 1028 | 1000 | 305 | 2587 |
| `relay`, before | 10 | 152 | 231 | 112 | 10 | 515 |
| `relay`, after | 1 | 11 | 102 | 89 | 10 | 213 |
| `edge`, before | 10 | 152 | 231 | 112 | 10 | 515 |
| `edge`, after | 1 | 11 | 102 | 89 | 10 | 213 |

## Updated

**Desktop app**

- Electron 34.5.8 → 45.8.2. No open advisory. Supported majors at the time were 43, 44 and 45.
- electron-builder 25 → 26.18.0, electron-updater 6.8.11, `better-sqlite3` 11 → 13.2.0, bundled Node 22.23.2 → 22.24.0.

**Lockfile**

- Direct floors raised: `@modelcontextprotocol/sdk` 1.32, `ws` 8.23, `zod` 4.6, `smol-toml` 1.9, `mermaid` 11.17, `@tiptap/*` 3.30.5, `vite` 6.4.6, `vitest` 4.1 (drops `tinypool`), `@cursor/sdk` 1.7 (dev only; drops `undici` 5).
- Transitive packages moved inside their existing ranges, among them `cross-spawn`, `proxy-addr`, `tar`, `undici`, `node-forge`, `body-parser`, `fast-uri`, `@xmldom/xmldom`, `hono` and Mermaid's `dompurify` (not Monaco's copy, below).
- `punycode` is now declared by the phone app. `markdown-it` imports it without declaring it, and the old builder's tree had been supplying it.

**Cloud images**

- Every pinned base moved to the current `node:22-bookworm-slim` digest (Node 22.24.0), checked against ECR Public and Docker Hub.
- `workspace` keeps npm, which agents and run scripts need: npm 11.21.3, with its bundled `tar` moved to 7.5.24.
- `cloud-host`, `relay` and `edge` ship no package manager (npm, corepack, pnpm, yarn). Nothing on them runs one.
- `relay` and `edge` install production dependencies only, so the build tools no longer ship.

## Left, and what it exposes

| Package | Where | Why it stays | Exposure |
|---|---|---|---|
| DOMPurify 3.4.8 (10 advisories, 1 high) | **Desktop app**, a copy inside Monaco (`esm/vs/base/browser/dompurify/`) | Monaco imports its own copy. No Monaco release carries a fixed one: the newest, 0.58.0, has 3.4.17. | **Still shipped.** It sanitizes the Markdown the editor renders, such as hovers, which can quote the file being viewed. Going by the advisories, each needs an option Monaco does not set (`SAFE_FOR_TEMPLATES`, `IN_PLACE`, custom elements, XHTML parsing) or a call it does not make (`setConfig`, `clearConfig`), so none is known to be reachable. |
| `tar` 7.5.24 (21 high) | Build tools (`node-gyp`, `app-builder-lib`), and the npm inside `workspace` | Fixed only in 8.x, a major these callers do not take. npm 12 still bundles 7.x. | A hostile archive can escape the extract directory or stall the process. It is not in the desktop app. On a workspace, npm extracts what the agent installs, as `agent`, which can already run that package's install scripts. |
| `markdown-it` 10, `linkify-it` 2 (3 high) | Phone app | `react-native-markdown-display` 7.0.2 pins `markdown-it` 10 and is unmaintained. Forcing 14 under it is a major version it was never tested with. | **Reachable:** the phone chat turns on `linkify` and `typographer`. A very large crafted message can freeze the app. No data is exposed. The fix is a different Markdown renderer. |
| `domutils` 3 (2 high) | Phone app, under `react-native-svg` | `css-select` 5 pins `domutils` 3. | Slow or stalled rendering of a deeply nested SVG. |
| `uuid` 7 (1 high) | Expo's Xcode project writer | Major bump inside a build tool. | None found: the advisory needs a caller-supplied buffer with v3, v5 or v6, and it calls v4. |
| `zod` 3.25.76 (1 high) | `@expo/cli` only | Its own dependency. Everything that ships is on 4.6. | Developer machine, while running Expo. |
| `promzard` (1 high) | The npm inside `workspace` | No fixed release. | It runs only for `npm init`, on npm's own input. |

**What the lockfile scan cannot see.** It reads package versions, not code a package copies into itself, so it never looks at Monaco's DOMPurify. The `dompurify` 3.4.8 it reports is the dependency Monaco declares and never imports. An override there clears the report and changes nothing the app runs, so there is none.

**Debian packages.** Every critical and high OS finding left in the images has no fixed Debian package yet (`zlib1g`, `libc6`, `perl-base` and others; `workspace` has the most, from git, curl, Python and the build tools). Rebuild after Debian ships fixes, and bump the pinned digest.

**Not scanned by the table above.** pnpm 9.12.3 is still the build tool in CI and in image build stages, and has its own advisories; it no longer ships in an image. A Sprite's default image (its Node and npm) is Fly's, not one of these Dockerfiles.

## What Electron 45 changes for people

- **macOS 13 or later.** `latest-mac.yml` carries `minimumSystemVersion: 22.0.0` (set in `apps/desktop/scripts/after-pack.js`), so a Mac on macOS 12 is not offered the update.
- File and folder pickers start in Downloads instead of the last folder used.
- Notifications use macOS `UNNotification`: macOS may ask for permission again, and an unsigned build shows none.
- Dev builds need `install-electron` (the desktop `postinstall` runs it).

**Due before the next Electron major.** `safeStorage`'s synchronous methods are deprecated (removed in 46) and `BrowserView`, which the URL preview uses, is removed in 47. The main window has no `setWindowOpenHandler` or `will-navigate` guard; that predates this change and is worth adding.

## Checking again

```bash
docker run --rm -v "$PWD:/src:ro" ghcr.io/google/osv-scanner:v2.8.1 scan source --lockfile /src/pnpm-lock.yaml
docker build -f apps/relay/Dockerfile -t sideboard-relay:scan .
docker save sideboard-relay:scan -o /tmp/relay.tar
docker run --rm -v /tmp:/in:ro aquasec/trivy:0.77.0 image --scanners vuln --input /in/relay.tar
# Copies bundled inside another package, which the lockfile does not list:
pnpm --filter @sideboard-ai/desktop build
grep -rhoE "@license DOMPurify [0-9.]+" apps/desktop/out/renderer | sort -u
```

A packed app has no lockfile of its own: the MCP server and agent runners are copied from the pnpm store by `stage-sideboard-mcp.js` and `stage-cursor-runtime.js`, so the lockfile scan covers them. electron-builder 26 leaves such a folder's `node_modules` out unless it has its own `extraResources` entry; `after-pack.js` fails the pack when one is missing.
