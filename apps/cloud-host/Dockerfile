# Self-hosted cloud host (docs/system/self-hosted-cloud.md). Build context is
# the monorepo root:
#   docker build -f apps/cloud-host/Dockerfile -t sideboard-cloud-host .
# The base image is pinned by digest (T10). The process runs as an unprivileged
# user, keeps its state on the /data volume, and listens on no port: its only
# connection is outbound to the relay. There is no EXPOSE on purpose.
FROM public.ecr.aws/docker/library/node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS build
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@9.12.3 --activate

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/core/package.json packages/core/
COPY apps/cloud-host/package.json apps/cloud-host/
RUN pnpm install --frozen-lockfile --filter @sideboard-ai/cloud-host...

COPY packages/core packages/core
COPY apps/cloud-host apps/cloud-host
RUN pnpm --filter @sideboard-ai/core build && pnpm --filter @sideboard-ai/cloud-host build \
 && pnpm --filter @sideboard-ai/cloud-host deploy --prod /out

FROM public.ecr.aws/docker/library/node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS runtime
ENV NODE_ENV=production
ENV SIDEBOARD_CLOUD_DATA_DIR=/data
RUN groupadd --system --gid 10001 sideboard \
 && useradd --system --uid 10001 --gid sideboard --home-dir /data --shell /usr/sbin/nologin sideboard \
 && mkdir -p /data && chown sideboard:sideboard /data && chmod 0700 /data
COPY --from=build /out /app
WORKDIR /app
USER sideboard
VOLUME ["/data"]
CMD ["node", "--no-warnings", "dist/index.js"]
