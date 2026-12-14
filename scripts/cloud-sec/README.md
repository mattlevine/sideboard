# Cloud security checks

The acceptance checks for the self-hosted cloud stack ([docs/system/self-hosted-cloud.md](../../docs/system/self-hosted-cloud.md) §16). Each slice adds the scripts it owns here.

- `checks.mjs`: runs the tests tagged `(check N)` in their title and prints a markdown table, one row per checklist item, for the PR body. A tag with a scope (`(check 22, relay half)`, `(check 24, log level)`) marks a part of the check; the row reads "pass (partial)" until a test covers the whole check.

- `mitm-relay.mjs`: the man-in-the-middle relay as its own process (checks 1, 8); `kill -USR2` writes its capture and a heap snapshot for canary searches.
- `e2e.sh`: builds the cloud host image and runs every check, including the Docker run (CI job `cloud-sec`).
- `packages/core/src/cloud/testing/demo-main.ts` (bundle it like the MITM): a local relay and cloud host that leave `deploy`'s state in the dev app's cloud dir, for looking at Needs you and Settings → Cloud. Not a check. A dev build keeps its cloud state under its own store (`.sideboard/dev-app-data/cloud`), never `~/.sideboard/cloud`.

Secrets in these checks are canaries (`SBX_CANARY_<random>`), never real credentials, so a leak is found by searching for them. Nothing here deploys to Fly or to a relay; the person runs every real deploy.
