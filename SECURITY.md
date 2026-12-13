# Security Policy

## Supported versions

Sideboard is pre-1.0. Security fixes land on `main` and tagged releases when published.

## Reporting a vulnerability

Please **do not** open a public GitHub issue for security reports.

Email <a href="mailto:support@sideboard.build">support@sideboard.build</a> privately (or use GitHub Security Advisories on this repository when enabled) with:

- Description of the issue
- Steps to reproduce
- Affected versions / commit if known
- Impact assessment (e.g. remote code via MCP, land bypass, credential leak)

We will acknowledge and work on a fix. Please give a reasonable window before public disclosure.

## Design notes

- Landing (`confirm_land`) and purge are intentionally human-gated (no MCP `confirm_land` / purge; no `--yes` on `land` in v1). Merges, posts to X, and images on a pull request ask first by default (Settings → Projects): the agent drafts the exact action and waits on Needs you. A merge you ask for yourself goes straight through.
- Agents run with the permissions of your local user account, on this Mac’s network. Treat inbound remote prompts as untrusted.
- The phone app reaches this machine through a relay. Message text is encrypted between the phone and this Mac; the relay forwards ciphertext and sees a routing token. Pair it from Settings → Remote. Repos, secrets, and VPN-only endpoints stay on the Mac. Linear / AbleTime (Settings → Issues), GitHub PAT (Settings → Git), and optional Vercel / Supabase tokens and MCP server values (Settings → Connectors) live in the Mac vault. Optional cloud bridges (including Brightsy desktop tasks) should be enabled only when you intend remote control of this machine. A connected phone keeps the Mac awake (`caffeinate -dimsu`; the lid can close on power, and may still sleep on battery).
