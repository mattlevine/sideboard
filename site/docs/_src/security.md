# Security

## Reporting a vulnerability

Please **do not** post a public issue for security reports.

Email [support@sideboard.build](mailto:support@sideboard.build) privately with:

- Description of the issue
- Steps to reproduce
- Affected versions if known
- Impact assessment (e.g. remote code via MCP, land bypass, credential leak)

We will acknowledge and work on a fix. Please give a reasonable window before public disclosure.

## Design notes

- Landing and purge are intentionally human-gated (no MCP land/purge; no `--yes` on `land` in v1). Agents merge, post, and add images to a pull request when their prompt or your words say to. Images that leave the Mac are cropped to the app window, never the full display.
- Agents run with the permissions of your local user account, on this Mac’s network. Treat inbound remote prompts as untrusted.
- The phone app reaches this machine through a relay. Message text is encrypted between the phone and this Mac; the relay forwards ciphertext. The default is Sideboard’s relay. You can [run your own](/docs/relay/); that process is the relay, not the website. Push messages are not supported on a custom relay. Pair it in Settings → Remote. Repos, secrets, and VPN-only endpoints stay on the Mac.
- Linear / AbleTime (Settings → Issues), GitHub PAT (Settings → Git), and optional Vercel / Supabase tokens and MCP server values (Settings → Connectors) live in the Mac vault.
- Optional cloud bridges should be enabled only when you intend remote control of this machine. A connected phone keeps the Mac awake (`caffeinate -dimsu`; the lid can close on power, and may still sleep on battery).

See [Support](/support/) for non-security help.
