# Cloud security checks

The acceptance checks for the self-hosted cloud stack ([docs/system/self-hosted-cloud.md](../../docs/system/self-hosted-cloud.md) §16). Each slice adds the scripts it owns here.

- `checks.mjs`: runs the tests tagged `(check N)` in their title and prints a markdown table, one row per checklist item, for the PR body. A tag with a scope (`(check 22, relay half)`, `(check 24, log level)`) marks a part of the check; the row reads "pass (partial)" until a test covers the whole check.

- `mitm-relay.mjs`: the man-in-the-middle relay as its own process (checks 1, 8); `kill -USR2` writes its capture and a heap snapshot for canary searches.
- `e2e.sh`: builds the cloud host image and runs every check, including the Docker run (CI job `cloud-sec`).
- `fly-fixture.sh up|run|down|all`: the disposable Fly fixture for the Fly halves of S2 (§16, "S2 on the Fly fixture"). `up` prints the estimate and makes the stack: a fixture host (`testing/fly-fixture-host.ts`, built by `fly-fixture/host.Dockerfile`), the workspaces app on its own network, and a probe app. `run` runs `fly-fixture-checks.mjs` inside the machines through the Machines API `exec`. `down` prints the cost (`fly-fixture/cost.mjs`), removes every `sbfx-` app and fails unless none is left. `all` runs `down` from a trap. Results and tokens (0600) stay under `.context/cloud-sec/fly-fixture/`. `FLY_FIXTURE_STANDINS=1` turns on the stand-ins for the three failures the fixture found (an IPv6 neighbor-discovery allowance, events read 50 at a time, one more running slot), never the product.
- `packages/core/src/cloud/testing/demo-main.ts` (bundle it like the MITM): a local relay and cloud host that leave `deploy`'s state in the dev app's cloud dir, for looking at Needs you and Settings → Cloud. Not a check. A dev build keeps its cloud state under its own store (`.sideboard/dev-app-data/cloud`), never `~/.sideboard/cloud`.

Secrets in these checks are canaries (`SBX_CANARY_<random>`), never real credentials, so a leak is found by searching for them. Nothing here deploys to a relay. Only `fly-fixture.sh` touches Fly, and only its own disposable `sbfx-` apps, when the person runs or approves it.
