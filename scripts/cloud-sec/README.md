# Cloud security checks

The acceptance checks for the self-hosted cloud stack ([docs/system/self-hosted-cloud.md](../../docs/system/self-hosted-cloud.md) §16). Each slice adds the scripts it owns here.

- `checks.mjs`: runs the tests tagged `(check N)` in their title and prints a markdown table, one row per checklist item, for the PR body. A tag with a scope (`(check 22, relay half)`, `(check 24, log level)`) marks a part of the check; the row reads "pass (partial)" until a test covers the whole check.

Secrets in these checks are canaries (`SBX_CANARY_<random>`), never real credentials, so a leak is found by searching for them. Nothing here deploys to Fly or to a relay; the person runs every real deploy.
