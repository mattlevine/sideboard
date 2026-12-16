# The Fly fixture's cloud host (scripts/cloud-sec/fly-fixture.sh; docs/system/self-hosted-cloud.md §16).
# Core's cloud host, pool and 8791 router from this commit, run by
# packages/core/src/cloud/testing/fly-fixture-host.ts with a loopback relay and
# an in-process owner. Canary secrets only. Build context is the monorepo root:
#   docker buildx build --platform linux/amd64 -f scripts/cloud-sec/fly-fixture/host.Dockerfile .
FROM public.ecr.aws/docker/library/node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@9.12.3 --activate
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/core/package.json packages/core/
COPY apps/cloud-host/package.json apps/cloud-host/
RUN pnpm install --frozen-lockfile --filter @sideboard-ai/cloud-host...
COPY packages/core packages/core
# Bundled inside core, so `ws` and the noble libraries resolve from core's node_modules.
RUN cd packages/core && pnpm exec tsup src/cloud/testing/fly-fixture-host.ts --format esm --out-dir fixture-dist --no-dts --silent
# Not NODE_ENV=production: the relay here is loopback-only and in-process (testing/cloud-stack.ts).
CMD ["node", "--no-warnings", "/app/packages/core/fixture-dist/fly-fixture-host.js"]
